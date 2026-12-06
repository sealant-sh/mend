import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

import {
  AbortMultipartUploadCommand,
  CompleteMultipartUploadCommand,
  CopyObjectCommand,
  CreateMultipartUploadCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListMultipartUploadsCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
  UploadPartCommand,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import {
  Cause,
  Clock,
  type Config,
  Effect,
  Exit,
  Layer,
  Predicate,
  Schema,
  Semaphore,
} from "effect";
import * as Context from "effect/Context";

import { makeWriteOnceProbes, s3Name, s3Status } from "./blob-store-probes.ts";
import { envRecordConfig, storeRootConfig } from "./paths.ts";

/**
 * The capture store's object half (docs/adr/0002-session-capture-store.md "The capture store in
 * packages/store"): immutable, content-addressed blobs under `captures/<worktree>/<epoch>/…`,
 * `changes/<worktree>/<n>/…` and `projects/<project>/…`. Two implementations behind one port: a
 * directory (`local`, tests, the single-machine fallback) and any S3-compatible bucket (S3, R2,
 * Garage, Ceph RGW). Postgres holds every mutable pointer; nothing here is ever overwritten in
 * place by design — keys are digests, so a second write of a key carries the same bytes.
 */

export class BlobNotFoundError extends Schema.TaggedError<BlobNotFoundError>()(
  "BlobNotFoundError",
  { key: Schema.String },
) {}

export class BlobStoreError extends Schema.TaggedError<BlobStoreError>()("BlobStoreError", {
  operation: Schema.String,
  key: Schema.String,
  cause: Schema.Defect(),
}) {}

/** A body whose length is known up front — S3 `PutObject` needs it for a stream. */
export interface BlobBody {
  readonly stream: Readable;
  readonly length: number;
}

export interface BlobHead {
  readonly size: number;
  readonly etag: string | null;
}

export interface BlobEntry {
  readonly key: string;
  readonly size: number;
}

export type PresignMethod = "PUT" | "GET";

/** One uploaded part of a multipart upload, as the executor reports it back. */
export interface MultipartPart {
  /** 1-based. */
  readonly partNumber: number;
  /** The ETag the store answered the part's PUT with, quotes included as answered. */
  readonly etag: string;
}

/** A multipart upload the store still holds open. */
export interface MultipartUploadEntry {
  readonly key: string;
  readonly uploadId: string;
  /** When the upload was created; null when the store does not say. */
  readonly initiatedAt: Date | null;
}

/** `createMultipart`'s answer: an upload to fill, or the key already holds bytes. */
export type MultipartCreated =
  | { readonly kind: "created"; readonly uploadId: string }
  | { readonly kind: "exists" };

export class BlobStore extends Context.Service<
  BlobStore,
  {
    /**
     * Which store this is — `dir:<root>`, `s3:<endpoint>/<bucket>`. A proof a caller keeps about
     * a key's bytes (a pack whose chunks were read and hashed) is a proof about this store's
     * object, never another's (review 2026-09-28 (6) #9, cross-repo decision 19).
     */
    readonly identity: string;
    /**
     * Until when (ms since the epoch) the bytes under `key` could still be replaced by an upload
     * URL this store handed out: 0 on a store that refuses to replace an object (the directory
     * store; a bucket that answers a conditional PUT's `If-None-Match: *` with 412, as S3, R2 and
     * MinIO do); otherwise the expiry of the last PUT URL minted for `key`, and never earlier than
     * the longest a URL minted before this process started could live. A proof about `key`'s
     * bytes taken before that time may be about bytes that are no longer there.
     */
    readonly replaceableUntil: (key: string) => Effect.Effect<number>;
    /**
     * The part of `replaceableUntil` that stands for a URL a process before this one handed out
     * (ms since the epoch): when the last of those can no longer be used. 0 on a store that
     * refuses to replace an object. A seal does not wait it out when every such URL is on record
     * elsewhere (`sealStandingOf`); a proof this process took still does.
     */
    readonly startupUntil: Effect.Effect<number>;
    /**
     * Whether a PUT URL can be bound to its bytes, and needs to be: the store cannot refuse to
     * replace an object (`replaceableUntil` is not 0 for what it hands out), but it does check a
     * body against a signed `x-amz-checksum-sha256` and refuses other bytes (Garage, measured
     * v2.4.1, 2026-10-02). A URL presigned with `sha256` on such a store can only ever write the
     * bytes it was minted for, so it gives no authority to replace anything, and is not counted
     * by `replaceableUntil`. Measured once, on a probe key of its own, as the overwrite is.
     */
    readonly bindsBytes: Effect.Effect<boolean>;
    /**
     * Write `key`. With `ifAbsent`, an existing object is left alone and `written` is false —
     * atomic on the directory store and on S3 backends that honour `If-None-Match: *`; on a
     * backend without conditional writes (Garage) it is head-then-put, which is safe only
     * because keys are content-addressed.
     */
    readonly put: (
      key: string,
      body: Uint8Array | BlobBody,
      options?: { readonly ifAbsent?: boolean },
    ) => Effect.Effect<{ readonly written: boolean }, BlobStoreError>;
    readonly get: (key: string) => Effect.Effect<Uint8Array, BlobNotFoundError | BlobStoreError>;
    /**
     * `length` bytes of `key` from byte `start` (fewer when the object ends first): a pack's
     * trailing index without the pack (`captures.ts` `readPackIndexRemote`).
     */
    readonly getRange: (
      key: string,
      start: number,
      length: number,
    ) => Effect.Effect<Uint8Array, BlobNotFoundError | BlobStoreError>;
    /** Stream a large object (a harness-home transcript) instead of buffering it. */
    readonly getStream: (
      key: string,
    ) => Effect.Effect<Readable, BlobNotFoundError | BlobStoreError>;
    readonly head: (key: string) => Effect.Effect<BlobHead | null, BlobStoreError>;
    /** Every key under `prefix`, sorted; pagination is the implementation's. */
    readonly list: (prefix: string) => Effect.Effect<ReadonlyArray<BlobEntry>, BlobStoreError>;
    /**
     * A URL an executor can PUT to or GET from for `ttlSeconds` (a PUT's at most
     * `PUT_URL_TTL_MAX_SECONDS`), naming the host executors resolve (`MEND_BLOB_STORE_PUBLIC_URL`).
     * A PUT URL is write-once: S3 signs `If-None-Match: *` into it, so the upload must carry that
     * header and a bucket that honours it refuses to replace an object with a 412. The directory
     * store answers a `file://` URL — usable only by a process on this machine (the `local`
     * degenerate case) — over objects it publishes read-only.
     */
    readonly presign: (
      key: string,
      method: PresignMethod,
      ttlSeconds: number,
      /**
       * A PUT's exact byte count. S3 signs it into the URL (`X-Amz-SignedHeaders` includes
       * `content-length`), so the bucket refuses any other size; the directory store cannot bind.
       */
      contentLength?: number,
      /**
       * A PUT's bytes' SHA-256 (hex), on a store that `bindsBytes`: signed into the URL as
       * `x-amz-checksum-sha256`, which the upload must send and the store checks. Such a URL is
       * not counted by `replaceableUntil`.
       */
      sha256?: string,
    ) => Effect.Effect<string, BlobStoreError>;
    /** Server-side copy — promotion into `projects/<project>/…` never round-trips bytes. */
    readonly copy: (
      from: string,
      to: string,
    ) => Effect.Effect<void, BlobNotFoundError | BlobStoreError>;
    /** Retention's primitive; deleting a missing key is not an error. */
    readonly remove: (key: string) => Effect.Effect<void, BlobStoreError>;
    /**
     * Open a multipart upload for `key`: parts go up in parallel through `presignPart` URLs
     * and `completeMultipart` assembles them write-once (measured: one PUT stream to
     * Cloudflare peaks at 37–47 MB/s, four parts reach 64 MB/s). A key that already
     * holds bytes answers `exists` and opens nothing — S3's CreateMultipartUpload takes no
     * `If-None-Match`, so this is a HEAD; the complete is where the store enforces it.
     */
    readonly createMultipart: (key: string) => Effect.Effect<MultipartCreated, BlobStoreError>;
    /** A URL an executor can PUT part `partNumber` (1-based) of `uploadId` to for `ttlSeconds`. */
    readonly presignPart: (
      key: string,
      uploadId: string,
      partNumber: number,
      ttlSeconds: number,
      /** The part's exact byte count, signed like `presign`'s. */
      contentLength?: number,
    ) => Effect.Effect<string, BlobStoreError>;
    /**
     * Assemble the parts into `key` with `If-None-Match: *`: `written` is false when the key
     * already existed (the upload is then discarded). Garage accepts the header silently and
     * overwrites — harmless for a content-addressed key; R2 and S3 refuse with a 412.
     */
    readonly completeMultipart: (
      key: string,
      uploadId: string,
      parts: ReadonlyArray<MultipartPart>,
    ) => Effect.Effect<{ readonly written: boolean }, BlobStoreError>;
    /** Discard an open upload and its parts; an upload the store no longer knows is not an error. */
    readonly abortMultipart: (key: string, uploadId: string) => Effect.Effect<void, BlobStoreError>;
    /** Every open upload whose key starts with `prefix`, sorted by key — retention's orphan sweep. */
    readonly listMultipart: (
      prefix: string,
    ) => Effect.Effect<ReadonlyArray<MultipartUploadEntry>, BlobStoreError>;
  }
>()("@mend/store/BlobStore") {
  /** A store on the local filesystem under `root`. */
  static readonly layerFs = (root: string): Layer.Layer<BlobStore> =>
    Layer.succeed(BlobStore, makeFsBlobStore(root));

  /** A store in an S3-compatible bucket. */
  static readonly layerS3 = (options: S3BlobStoreOptions): Layer.Layer<BlobStore> =>
    Layer.effect(BlobStore, makeS3BlobStore(options));

  /** The configured store: `dir://` → the directory implementation, `s3://` → the bucket. */
  static readonly layer: Layer.Layer<BlobStore, never, BlobStoreConfig> = Layer.unwrap(
    Effect.gen(function* () {
      const config = yield* BlobStoreConfig;
      const target = config.target;
      return target.kind === "dir"
        ? BlobStore.layerFs(target.root)
        : BlobStore.layerS3({
            bucket: target.bucket,
            endpoint: target.endpoint,
            region: target.region,
            forcePathStyle: target.forcePathStyle,
            publicEndpoint: config.publicUrl,
          });
    }),
  );
}

// ─── Configuration ──────────────────────────────────────────────────────────

export type BlobStoreTarget =
  | { readonly kind: "dir"; readonly root: string }
  | {
      readonly kind: "s3";
      readonly bucket: string;
      readonly endpoint: string | undefined;
      readonly region: string;
      readonly forcePathStyle: boolean;
    };

export class BlobStoreConfig extends Context.Service<
  BlobStoreConfig,
  {
    readonly target: BlobStoreTarget;
    /** The S3 endpoint as executors reach it; presigned URLs are minted against it. */
    readonly publicUrl: string | undefined;
  }
>()("@mend/store/BlobStoreConfig") {
  static readonly layerFor = (
    target: BlobStoreTarget,
    publicUrl?: string,
  ): Layer.Layer<BlobStoreConfig> => Layer.succeed(BlobStoreConfig, { target, publicUrl });

  /** `MEND_BLOB_STORE*` and the store root, read through the current `ConfigProvider`. */
  static readonly layer: Layer.Layer<BlobStoreConfig, Config.ConfigError> = Layer.effect(
    BlobStoreConfig,
    Effect.gen(function* () {
      const env = yield* envRecordConfig(["MEND_BLOB_STORE", "MEND_BLOB_STORE_PUBLIC_URL"]);
      const storeRoot = yield* storeRootConfig;
      return resolveBlobStoreConfig({ ...env, MEND_STORE_ROOT: storeRoot });
    }),
  );
}

/**
 * Which S3 endpoint `BlobStore.presign` and `BlobStore.presignPart` sign URLs against:
 *
 * - `"public"` (default): `MEND_BLOB_STORE_PUBLIC_URL`, else `MEND_BLOB_STORE`'s endpoint (for
 *   remote executors such as Boat that dial the public HTTPS address directly).
 * - `"internal"`: `MEND_BLOB_STORE`'s own endpoint (such as `http://garage:3900`, or AWS S3 when
 *   unset), used by local executors dialing `capture.sock` so Mend relays straight to its internal
 *   store without hair-pinning through a public Funnel or reverse proxy.
 */
export type PresignEndpoint = "public" | "internal";

export const BlobStorePresignEndpoint: Context.Reference<PresignEndpoint> =
  Context.Reference<PresignEndpoint>("@mend/store/BlobStorePresignEndpoint", {
    defaultValue: () => "public",
  });

export class BlobStoreConfigError extends Error {
  override readonly name = "BlobStoreConfigError";
}

export interface BlobStoreEnvLike {
  readonly MEND_BLOB_STORE?: string | undefined;
  readonly MEND_BLOB_STORE_PUBLIC_URL?: string | undefined;
  /** The store root the layer resolved (`MEND_STORE_ROOT`, else `<mend home>/store`). */
  readonly MEND_STORE_ROOT?: string | undefined;
}

/**
 * `MEND_BLOB_STORE` is `dir://<absolute path>` or
 * `s3://<bucket>?endpoint=<url>&region=<name>&forcePathStyle=<bool>`; credentials come from the
 * usual `AWS_*` variables through the SDK's default chain. Unset = a directory beside the store
 * root (`<MEND_STORE_ROOT>/_blobs`), which is what `pnpm dev` without Docker gets.
 */
export const resolveBlobStoreConfig = (
  env: BlobStoreEnvLike,
): {
  readonly target: BlobStoreTarget;
  readonly publicUrl: string | undefined;
} => {
  const raw = env.MEND_BLOB_STORE?.trim();
  const publicRaw = env.MEND_BLOB_STORE_PUBLIC_URL?.trim();
  const publicUrl = publicRaw === undefined || publicRaw === "" ? undefined : publicRaw;
  if (publicUrl !== undefined) {
    let parsed: URL;
    try {
      parsed = new URL(publicUrl);
    } catch {
      throw new BlobStoreConfigError(`MEND_BLOB_STORE_PUBLIC_URL is not a URL: "${publicUrl}".`);
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new BlobStoreConfigError("MEND_BLOB_STORE_PUBLIC_URL must be http:// or https://.");
    }
  }
  if (raw === undefined || raw === "") {
    const storeRoot = env.MEND_STORE_ROOT;
    if (storeRoot === undefined || storeRoot === "") {
      throw new BlobStoreConfigError("A directory blob store needs the store root.");
    }
    return {
      target: { kind: "dir", root: path.join(storeRoot, "_blobs") },
      publicUrl,
    };
  }
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new BlobStoreConfigError(`MEND_BLOB_STORE is not a URL: "${raw}".`);
  }
  if (url.protocol === "dir:") {
    // `dir:///abs/path` parses with an empty host; `dir://relative` would put the first segment
    // in the host, which is never what anyone meant.
    if (url.host !== "" || !url.pathname.startsWith("/")) {
      throw new BlobStoreConfigError(
        `MEND_BLOB_STORE must be dir:///absolute/path for a directory store, got "${raw}".`,
      );
    }
    return {
      target: { kind: "dir", root: decodeURIComponent(url.pathname) },
      publicUrl,
    };
  }
  if (url.protocol === "s3:") {
    const bucket = url.host;
    if (bucket === "") throw new BlobStoreConfigError("MEND_BLOB_STORE s3:// needs a bucket.");
    const endpoint = url.searchParams.get("endpoint") ?? undefined;
    const region = url.searchParams.get("region") ?? "us-east-1";
    const fps = url.searchParams.get("forcePathStyle");
    const forcePathStyle = fps === null ? endpoint !== undefined : fps === "true" || fps === "1";
    return {
      target: { kind: "s3", bucket, endpoint, region, forcePathStyle },
      publicUrl,
    };
  }
  throw new BlobStoreConfigError(`MEND_BLOB_STORE must be dir:// or s3://, got "${raw}".`);
};

// ─── Shared ─────────────────────────────────────────────────────────────────

/**
 * The longest a PUT URL lives (`presign` clamps to it): what bounds how long after a URL was
 * minted — by this process or one before it — the object it names could be replaced on a bucket
 * that does not refuse an overwrite (`replaceableUntil`).
 */
export const PUT_URL_TTL_MAX_SECONDS = 15 * 60;

/**
 * How far behind this host's the bucket's clock may run (the channel's
 * `PUT_URL_CLOCK_MARGIN_SECONDS`), for the window after a start (`replaceableUntil`).
 */
const STARTUP_CLOCK_MARGIN_SECONDS = 5 * 60;

/** Published objects are read-only: a writer holding a `file://` URL cannot open one to rewrite it. */
const READ_ONLY = 0o444;

const KEY = /^[A-Za-z0-9][A-Za-z0-9._-]*(\/[A-Za-z0-9][A-Za-z0-9._-]*)*$/;

/** Keys are relative, slash-separated, and never climb: the directory store maps them to paths. */
export const isValidBlobKey = (key: string): boolean =>
  KEY.test(key) && !key.split("/").some((segment) => segment === "." || segment === "..");

const checkKey = (operation: string, key: string): Effect.Effect<void, BlobStoreError> =>
  isValidBlobKey(key)
    ? Effect.void
    : Effect.fail(
        new BlobStoreError({
          operation,
          key,
          cause: new Error(`invalid blob key "${key}"`),
        }),
      );

/** Upload ids travel back from the executor: one path segment, never a climb. */
const UPLOAD_ID = /^[A-Za-z0-9][A-Za-z0-9._~+=-]*$/;

const checkUploadId = (
  operation: string,
  key: string,
  uploadId: string,
): Effect.Effect<void, BlobStoreError> =>
  UPLOAD_ID.test(uploadId) && uploadId.length <= 1024
    ? Effect.void
    : Effect.fail(
        new BlobStoreError({
          operation,
          key,
          cause: new Error(`invalid multipart upload id "${uploadId}"`),
        }),
      );

const checkPartNumber = (
  operation: string,
  key: string,
  partNumber: number,
): Effect.Effect<void, BlobStoreError> =>
  Number.isInteger(partNumber) && partNumber >= 1 && partNumber <= 10_000
    ? Effect.void
    : Effect.fail(
        new BlobStoreError({
          operation,
          key,
          cause: new Error(`part number ${partNumber} is outside 1..10000`),
        }),
      );

/** Parts in ascending order, each number once — the store assembles in this order. */
const orderedParts = (
  operation: string,
  key: string,
  parts: ReadonlyArray<MultipartPart>,
): Effect.Effect<ReadonlyArray<MultipartPart>, BlobStoreError> => {
  const sorted = parts.toSorted((a, b) => a.partNumber - b.partNumber);
  const distinct = new Set(sorted.map((part) => part.partNumber)).size === sorted.length;
  return sorted.length > 0 && distinct && sorted.every((part) => part.etag !== "")
    ? Effect.forEach(sorted, (part) => checkPartNumber(operation, key, part.partNumber), {
        discard: true,
      }).pipe(Effect.as(sorted))
    : Effect.fail(
        new BlobStoreError({
          operation,
          key,
          cause: new Error("parts must be non-empty, distinct by number, each with an etag"),
        }),
      );
};

const collect = (stream: Readable): Promise<Uint8Array> =>
  new Promise((resolve, reject) => {
    const chunks: Array<Buffer> = [];
    stream.on("data", (chunk: Buffer | string) =>
      chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk),
    );
    stream.on("error", reject);
    stream.on("end", () => resolve(new Uint8Array(Buffer.concat(chunks))));
  });

// ─── Directory store ────────────────────────────────────────────────────────

/** Build the directory-backed service value; `root` is created on first use. */
export const makeFsBlobStore = (root: string): typeof BlobStore.Service => {
  const tmpDir = path.join(root, ".tmp");
  /** Open multipart uploads: `.multipart/<uploadId>/{meta.json, part-<n>}`. */
  const multipartDir = path.join(root, ".multipart");
  const objectPath = (key: string) => path.join(root, key);
  const uploadDir = (uploadId: string) => path.join(multipartDir, uploadId);
  const partPath = (uploadId: string, partNumber: number) =>
    path.join(uploadDir(uploadId), `part-${partNumber}`);
  const attempt = <A>(operation: string, key: string, run: () => Promise<A>) =>
    Effect.tryPromise({
      try: run,
      catch: (cause) => new BlobStoreError({ operation, key, cause }),
    });
  /**
   * Run `use`, then remove `target` (recursively) on every exit: success, failure, defect or
   * interruption. A removal that fails is reported beside the operation's own failure.
   */
  const removingAfter = <A, E>(
    operation: string,
    key: string,
    target: string,
    use: Effect.Effect<A, E>,
  ): Effect.Effect<A, E | BlobStoreError> =>
    Effect.acquireUseRelease(
      Effect.void,
      () => use,
      (_, exit) =>
        attempt(operation, key, () => fsp.rm(target, { recursive: true, force: true })).pipe(
          Effect.catch((error) =>
            Effect.failCause(
              Exit.isFailure(exit)
                ? Cause.combine(exit.cause, Cause.fail(error))
                : Cause.fail(error),
            ),
          ),
        ),
    );
  /** A fresh temporary path under `.tmp`, removed on every exit. */
  const withTmp = <A, E>(
    operation: string,
    key: string,
    use: (tmp: string) => Effect.Effect<A, E>,
  ): Effect.Effect<A, E | BlobStoreError> =>
    Effect.suspend(() => {
      const tmp = path.join(tmpDir, `${crypto.randomUUID()}.part`);
      return removingAfter(operation, key, tmp, use(tmp));
    });
  /** Publish `tmp` at `target` read-only: a link refuses an existing name, a rename replaces. */
  const publish = async (
    tmp: string,
    target: string,
    ifAbsent: boolean,
  ): Promise<{ readonly written: boolean }> => {
    await fsp.chmod(tmp, READ_ONLY);
    if (!ifAbsent) {
      await fsp.rename(tmp, target);
      return { written: true };
    }
    try {
      await fsp.link(tmp, target);
    } catch (error) {
      if (isErrno(error, "EEXIST")) return { written: false };
      throw error;
    }
    return { written: true };
  };

  const put = Effect.fnUntraced(function* (
    key: string,
    body: Uint8Array | BlobBody,
    options?: { readonly ifAbsent?: boolean },
  ) {
    yield* checkKey("put", key);
    const target = objectPath(key);
    return yield* withTmp("put", key, (tmp) =>
      Effect.gen(function* () {
        yield* attempt("put", key, async () => {
          await fsp.mkdir(tmpDir, { recursive: true });
          await fsp.mkdir(path.dirname(target), { recursive: true });
        });
        if (body instanceof Uint8Array) {
          yield* attempt("put", key, () => fsp.writeFile(tmp, body));
        } else {
          yield* Effect.callback<void, BlobStoreError>((resume, signal) => {
            const settled = pipeline(body.stream, fs.createWriteStream(tmp), {
              signal,
            }).then(
              () => resume(Effect.void),
              (cause) => resume(Effect.fail(new BlobStoreError({ operation: "put", key, cause }))),
            );
            // Interruption aborts the pipeline, then waits for its streams to close. Removing
            // the path sooner can race with the file stream's still-pending open.
            return Effect.promise(() => settled);
          });
        }
        // Publish atomically: rename replaces; link refuses an existing target (EEXIST).
        // Published read-only, so a file URL's holder cannot rewrite it (decision 19).
        return yield* attempt("put", key, () => publish(tmp, target, options?.ifAbsent === true));
      }),
    );
  });

  const get = Effect.fnUntraced(function* (key: string) {
    yield* checkKey("get", key);
    return yield* Effect.tryPromise({
      try: async () => new Uint8Array(await fsp.readFile(objectPath(key))),
      catch: (cause) =>
        isErrno(cause, "ENOENT")
          ? new BlobNotFoundError({ key })
          : new BlobStoreError({ operation: "get", key, cause }),
    });
  });

  const getRange = Effect.fnUntraced(function* (key: string, start: number, length: number) {
    yield* checkKey("getRange", key);
    const notFoundOr = (cause: unknown) =>
      isErrno(cause, "ENOENT")
        ? new BlobNotFoundError({ key })
        : new BlobStoreError({ operation: "getRange", key, cause });
    return yield* Effect.acquireUseRelease(
      Effect.tryPromise({
        try: () => fsp.open(objectPath(key), "r"),
        catch: notFoundOr,
      }),
      (handle) =>
        Effect.tryPromise({
          try: async () => {
            const size = (await handle.stat()).size;
            const from = Math.min(Math.max(0, start), size);
            const out = Buffer.alloc(Math.max(0, Math.min(length, size - from)));
            let at = 0;
            while (at < out.length) {
              const { bytesRead } = await handle.read(out, at, out.length - at, from + at);
              if (bytesRead === 0) break;
              at += bytesRead;
            }
            return new Uint8Array(out.buffer, out.byteOffset, at);
          },
          catch: notFoundOr,
        }),
      (handle) => Effect.promise(() => handle.close()),
    );
  });

  const getStream = Effect.fnUntraced(function* (key: string) {
    yield* checkKey("getStream", key);
    // Open first so a missing key fails here, not on the consumer's first read. The stream owns
    // the handle from here and closes it when it ends.
    const handle = yield* Effect.tryPromise({
      try: () => fsp.open(objectPath(key), "r"),
      catch: (cause) =>
        isErrno(cause, "ENOENT")
          ? new BlobNotFoundError({ key })
          : new BlobStoreError({ operation: "getStream", key, cause }),
    });
    return handle.createReadStream();
  });

  const head = Effect.fnUntraced(function* (key: string) {
    yield* checkKey("head", key);
    return yield* attempt("head", key, async (): Promise<BlobHead | null> => {
      try {
        const stat = await fsp.stat(objectPath(key));
        return stat.isFile() ? { size: stat.size, etag: null } : null;
      } catch (error) {
        if (isErrno(error, "ENOENT")) return null;
        throw error;
      }
    });
  });

  const list = Effect.fnUntraced(function* (prefix: string) {
    return yield* attempt("list", prefix, async (): Promise<ReadonlyArray<BlobEntry>> => {
      const out: Array<BlobEntry> = [];
      const walk = async (dir: string, rel: string): Promise<void> => {
        for (const entry of await fsp.readdir(dir, { withFileTypes: true })) {
          if (rel === "" && (entry.name === ".tmp" || entry.name === ".multipart")) continue;
          const key = rel === "" ? entry.name : `${rel}/${entry.name}`;
          if (entry.isDirectory()) {
            await walk(path.join(dir, entry.name), key);
          } else if (entry.isFile() && key.startsWith(prefix)) {
            out.push({
              key,
              size: (await fsp.stat(path.join(dir, entry.name))).size,
            });
          }
        }
      };
      try {
        await walk(root, "");
      } catch (error) {
        // A store nothing was ever written to has no root yet.
        if (isErrno(error, "ENOENT") && !(await pathExists(root))) return [];
        throw error;
      }
      return out.toSorted((a, b) => a.key.localeCompare(b.key));
    });
  });

  const presign = Effect.fnUntraced(function* (key: string) {
    yield* checkKey("presign", key);
    return `file://${objectPath(key)}`;
  });

  const copy = Effect.fnUntraced(function* (from: string, to: string) {
    yield* checkKey("copy", from);
    yield* checkKey("copy", to);
    yield* withTmp("copy", from, (tmp) =>
      Effect.tryPromise({
        try: async () => {
          await fsp.mkdir(tmpDir, { recursive: true });
          await fsp.mkdir(path.dirname(objectPath(to)), { recursive: true });
          await fsp.copyFile(objectPath(from), tmp);
          await fsp.chmod(tmp, READ_ONLY);
          await fsp.rename(tmp, objectPath(to));
        },
        catch: (cause) =>
          isErrno(cause, "ENOENT")
            ? new BlobNotFoundError({ key: from })
            : new BlobStoreError({ operation: "copy", key: from, cause }),
      }),
    );
  });

  const remove = Effect.fn("BlobStore.remove")(function* (key: string) {
    yield* checkKey("remove", key);
    yield* attempt("remove", key, () => fsp.rm(objectPath(key), { force: true }));
  });

  interface UploadMeta {
    readonly key: string;
    readonly initiatedAt: string;
  }
  const readMeta = async (uploadId: string): Promise<UploadMeta | null> => {
    try {
      const raw: unknown = JSON.parse(
        await fsp.readFile(path.join(uploadDir(uploadId), "meta.json"), "utf8"),
      );
      if (!Predicate.isObject(raw)) return null;
      const key = raw["key"];
      const initiatedAt = raw["initiatedAt"];
      return typeof key === "string" && typeof initiatedAt === "string"
        ? { key, initiatedAt }
        : null;
    } catch (error) {
      if (isErrno(error, "ENOENT")) return null;
      throw error;
    }
  };
  /** The upload must exist and belong to `key`: a part URL for another key's upload is refused. */
  const requireUpload = (operation: string, key: string, uploadId: string) =>
    Effect.gen(function* () {
      yield* checkKey(operation, key);
      yield* checkUploadId(operation, key, uploadId);
      const meta = yield* attempt(operation, key, () => readMeta(uploadId));
      if (meta === null || meta.key !== key) {
        return yield* new BlobStoreError({
          operation,
          key,
          cause: new Error(`no multipart upload "${uploadId}" for this key`),
        });
      }
      return meta;
    });

  const createMultipart = Effect.fn("BlobStore.createMultipart")(function* (key: string) {
    yield* checkKey("createMultipart", key);
    const initiatedAt = new Date(yield* Clock.currentTimeMillis).toISOString();
    return yield* attempt("createMultipart", key, async (): Promise<MultipartCreated> => {
      if (await pathExists(objectPath(key))) return { kind: "exists" };
      const uploadId = crypto.randomUUID();
      await fsp.mkdir(uploadDir(uploadId), { recursive: true });
      const meta: UploadMeta = { key, initiatedAt };
      await fsp.writeFile(path.join(uploadDir(uploadId), "meta.json"), JSON.stringify(meta));
      return { kind: "created", uploadId };
    });
  });

  const presignPart = Effect.fnUntraced(function* (
    key: string,
    uploadId: string,
    partNumber: number,
  ) {
    yield* requireUpload("presignPart", key, uploadId);
    yield* checkPartNumber("presignPart", key, partNumber);
    return `file://${partPath(uploadId, partNumber)}`;
  });

  const completeMultipart = Effect.fnUntraced(function* (
    key: string,
    uploadId: string,
    parts: ReadonlyArray<MultipartPart>,
  ) {
    yield* requireUpload("completeMultipart", key, uploadId);
    const ordered = yield* orderedParts("completeMultipart", key, parts);
    const target = objectPath(key);
    // Concatenate in part order into a temp file, then publish exactly as `put` does: `link`
    // refuses an existing target, which is the `If-None-Match: *` of a directory.
    // Completed or refused, the upload is consumed either way.
    return yield* removingAfter(
      "completeMultipart",
      key,
      uploadDir(uploadId),
      withTmp("completeMultipart", key, (tmp) =>
        attempt("completeMultipart", key, async () => {
          await fsp.mkdir(tmpDir, { recursive: true });
          await fsp.mkdir(path.dirname(target), { recursive: true });
          const out = await fsp.open(tmp, "w");
          try {
            for (const part of ordered) {
              const source = partPath(uploadId, part.partNumber);
              if (!(await pathExists(source))) {
                throw new Error(`part ${part.partNumber} was never uploaded`);
              }
              await out.writeFile(await fsp.readFile(source));
            }
          } finally {
            await out.close();
          }
          return publish(tmp, target, true);
        }),
      ),
    );
  });

  const abortMultipart = Effect.fnUntraced(function* (key: string, uploadId: string) {
    yield* checkKey("abortMultipart", key);
    yield* checkUploadId("abortMultipart", key, uploadId);
    yield* attempt("abortMultipart", key, async () => {
      const meta = await readMeta(uploadId);
      if (meta === null || meta.key !== key) return;
      await fsp.rm(uploadDir(uploadId), { recursive: true, force: true });
    });
  });

  const listMultipart = Effect.fnUntraced(function* (prefix: string) {
    return yield* attempt(
      "listMultipart",
      prefix,
      async (): Promise<ReadonlyArray<MultipartUploadEntry>> => {
        let entries: ReadonlyArray<fs.Dirent>;
        try {
          entries = await fsp.readdir(multipartDir, { withFileTypes: true });
        } catch (error) {
          if (isErrno(error, "ENOENT")) return [];
          throw error;
        }
        const out: Array<MultipartUploadEntry> = [];
        for (const entry of entries) {
          if (!entry.isDirectory()) continue;
          const meta = await readMeta(entry.name);
          if (meta === null || !meta.key.startsWith(prefix)) continue;
          const initiated = new Date(meta.initiatedAt);
          out.push({
            key: meta.key,
            uploadId: entry.name,
            initiatedAt: Number.isNaN(initiated.getTime()) ? null : initiated,
          });
        }
        return out.toSorted(
          (a, b) => a.key.localeCompare(b.key) || a.uploadId.localeCompare(b.uploadId),
        );
      },
    );
  });

  return {
    identity: `dir:${path.resolve(root)}`,
    // Every object is published by a link that refuses an existing name, read-only.
    replaceableUntil: () => Effect.succeed(0),
    startupUntil: Effect.succeed(0),
    // Nothing to bind: an object is never replaced here.
    bindsBytes: Effect.succeed(false),
    put,
    get,
    getRange,
    getStream,
    head,
    list,
    presign,
    copy,
    remove,
    createMultipart,
    presignPart,
    completeMultipart,
    abortMultipart,
    listMultipart,
  };
};

/** Whether something is at `candidate`, as `existsSync` answers, without blocking. */
const pathExists = (candidate: string): Promise<boolean> =>
  fsp.access(candidate).then(
    () => true,
    () => false,
  );

const isErrno = (error: unknown, code: string): boolean =>
  typeof error === "object" && error !== null && "code" in error && error.code === code;

// ─── S3 store ───────────────────────────────────────────────────────────────

export interface S3BlobStoreOptions {
  readonly bucket: string;
  readonly endpoint?: string | undefined;
  readonly region: string;
  readonly forcePathStyle: boolean;
  /** Endpoint executors resolve; presigned URLs are signed against a client pointed here. */
  readonly publicEndpoint?: string | undefined;
  /** Explicit credentials (tests); omitted = the SDK's default chain (`AWS_*`, profiles, IMDS). */
  readonly credentials?:
    | { readonly accessKeyId: string; readonly secretAccessKey: string }
    | undefined;
}

const isS3NotFound = (error: unknown) =>
  s3Status(error) === 404 || s3Name(error) === "NoSuchKey" || s3Name(error) === "NotFound";

const bodyOf = (body: Uint8Array | BlobBody) =>
  body instanceof Uint8Array
    ? { Body: body, ContentLength: body.byteLength }
    : { Body: body.stream, ContentLength: body.length };

/** Signing `content-length` makes a presigned upload good for exactly the declared size. */
const signedLength = (): Set<string> => new Set(["content-length"]);

/**
 * A PUT URL's signed headers: always `if-none-match`, `content-length` when declared, and
 * `x-amz-checksum-sha256` when the URL is bound to its bytes.
 */
const signedPutHeaders = (bound: boolean, checksum: boolean): Set<string> =>
  new Set([
    "if-none-match",
    ...(bound ? ["content-length"] : []),
    ...(checksum ? ["x-amz-checksum-sha256"] : []),
  ]);

/** A hex SHA-256 as the base64 `x-amz-checksum-sha256` carries; null when it is not one. */
const checksumOfHex = (hex: string): string | null =>
  /^[0-9a-f]{64}$/.test(hex) ? Buffer.from(hex, "hex").toString("base64") : null;

/** PUT URLs minted within this long are remembered by key (`replaceableUntil`). */
const MINTED_KEYS_REMEMBERED = 200_000;

/** The S3 client and bucket the multipart verbs run on, with the store's own reads they need. */
interface S3MultipartContext {
  readonly client: S3Client;
  readonly publicClient: S3Client;
  readonly bucket: string;
  readonly call: <A>(
    operation: string,
    key: string,
    thunk: () => Promise<A>,
  ) => Effect.Effect<A, BlobStoreError>;
  readonly head: (key: string) => Effect.Effect<BlobHead | null, BlobStoreError>;
  readonly probeRefusesOverwrite: Effect.Effect<boolean>;
}

/** The multipart verbs of the S3 store: create, presign a part, complete once, abort and list. */
const makeS3Multipart = ({
  client,
  publicClient,
  bucket,
  call,
  head,
  probeRefusesOverwrite,
}: S3MultipartContext) => {
  // Key → the lock its multipart completes take, and how many wait on it (`completeOnce`).
  const completing = new Map<string, { readonly lock: Semaphore.Semaphore; users: number }>();

  const createMultipart = Effect.fn("BlobStore.createMultipart")(function* (key: string) {
    yield* checkKey("createMultipart", key);
    // No conditional create exists in the S3 API; the HEAD keeps a second executor from filling
    // parts for bytes that are already there, and the complete stays the write-once gate.
    const existing = yield* head(key);
    if (existing !== null) return { kind: "exists" } satisfies MultipartCreated;
    const response = yield* call("createMultipart", key, () =>
      client.send(new CreateMultipartUploadCommand({ Bucket: bucket, Key: key })),
    );
    const uploadId = response.UploadId;
    if (uploadId === undefined || uploadId === "") {
      return yield* new BlobStoreError({
        operation: "createMultipart",
        key,
        cause: new Error("CreateMultipartUpload answered without an upload id"),
      });
    }
    return { kind: "created", uploadId } satisfies MultipartCreated;
  });

  const presignPart = Effect.fnUntraced(function* (
    key: string,
    uploadId: string,
    partNumber: number,
    ttlSeconds: number,
    contentLength?: number,
  ) {
    yield* checkKey("presignPart", key);
    yield* checkUploadId("presignPart", key, uploadId);
    yield* checkPartNumber("presignPart", key, partNumber);
    const signer = (yield* BlobStorePresignEndpoint) === "internal" ? client : publicClient;
    return yield* call("presignPart", key, () =>
      getSignedUrl(
        signer,
        new UploadPartCommand({
          Bucket: bucket,
          Key: key,
          UploadId: uploadId,
          PartNumber: partNumber,
          ...(contentLength === undefined ? {} : { ContentLength: contentLength }),
        }),
        {
          expiresIn: ttlSeconds,
          ...(contentLength === undefined ? {} : { signableHeaders: signedLength() }),
        },
      ),
    );
  });

  const abortMultipart = Effect.fnUntraced(function* (key: string, uploadId: string) {
    yield* checkKey("abortMultipart", key);
    yield* checkUploadId("abortMultipart", key, uploadId);
    yield* Effect.tryPromise({
      try: () =>
        client.send(
          new AbortMultipartUploadCommand({
            Bucket: bucket,
            Key: key,
            UploadId: uploadId,
          }),
        ),
      catch: (cause) => cause,
    }).pipe(
      Effect.asVoid,
      Effect.catch((cause) =>
        isS3NotFound(cause) || s3Name(cause) === "NoSuchUpload"
          ? Effect.void
          : Effect.fail(new BlobStoreError({ operation: "abortMultipart", key, cause })),
      ),
    );
  });

  const completeMultipart = Effect.fnUntraced(function* (
    key: string,
    uploadId: string,
    parts: ReadonlyArray<MultipartPart>,
  ) {
    yield* checkKey("completeMultipart", key);
    yield* checkUploadId("completeMultipart", key, uploadId);
    const ordered = yield* orderedParts("completeMultipart", key, parts);
    // A bucket that ignores `If-None-Match: *` (Garage) would assemble over existing bytes: there
    // the HEAD is the write-once check, and an existing key discards the upload. Completes of one
    // key run one at a time in this process, so two uploads of a key cannot both pass the HEAD
    // and the later replace the earlier: part URLs then give no authority to replace a stored
    // object (a completed upload's parts are refused, `NoSuchUpload`, measured on Garage v2.4.1).
    if (!(yield* probeRefusesOverwrite)) {
      return yield* completeOnce(key, uploadId, ordered);
    }
    return yield* completeConditional(key, uploadId, ordered);
  });

  const completeOnce = (
    key: string,
    uploadId: string,
    ordered: ReadonlyArray<MultipartPart>,
  ): Effect.Effect<{ readonly written: boolean }, BlobStoreError> => {
    const entry = completing.get(key) ?? {
      lock: Semaphore.makeUnsafe(1),
      users: 0,
    };
    entry.users += 1;
    completing.set(key, entry);
    return Effect.gen(function* () {
      if ((yield* head(key)) !== null) {
        yield* abortMultipart(key, uploadId).pipe(
          Effect.ignore({
            log: "Debug",
            message: "blob store: abort multipart failed; skipped",
          }),
        );
        return { written: false };
      }
      return yield* completeConditional(key, uploadId, ordered);
    }).pipe(
      Semaphore.withPermit(entry.lock),
      Effect.ensuring(
        Effect.sync(() => {
          entry.users -= 1;
          if (entry.users === 0 && completing.get(key) === entry) completing.delete(key);
        }),
      ),
    );
  };

  const completeConditional = Effect.fnUntraced(function* (
    key: string,
    uploadId: string,
    ordered: ReadonlyArray<MultipartPart>,
  ) {
    const outcome = yield* Effect.tryPromise({
      try: () =>
        client.send(
          new CompleteMultipartUploadCommand({
            Bucket: bucket,
            Key: key,
            UploadId: uploadId,
            IfNoneMatch: "*",
            MultipartUpload: {
              Parts: ordered.map((part) => ({
                PartNumber: part.partNumber,
                ETag: part.etag,
              })),
            },
          }),
        ),
      catch: (cause) => cause,
    }).pipe(
      Effect.map(() => ({ written: true })),
      Effect.catch((cause) =>
        s3Status(cause) === 412
          ? Effect.succeed({ written: false })
          : Effect.fail(
              new BlobStoreError({
                operation: "completeMultipart",
                key,
                cause,
              }),
            ),
      ),
    );
    // A refused complete leaves the upload open on S3; its parts are billed until aborted.
    if (!outcome.written)
      yield* abortMultipart(key, uploadId).pipe(
        Effect.ignore({
          log: "Debug",
          message: "blob store: abort multipart failed; skipped",
        }),
      );
    return outcome;
  });

  const listMultipart = Effect.fnUntraced(function* (prefix: string) {
    const out: Array<MultipartUploadEntry> = [];
    let keyMarker: string | undefined;
    let uploadIdMarker: string | undefined;
    do {
      const page = yield* call("listMultipart", prefix, () =>
        client.send(
          new ListMultipartUploadsCommand({
            Bucket: bucket,
            Prefix: prefix,
            KeyMarker: keyMarker,
            UploadIdMarker: uploadIdMarker,
          }),
        ),
      );
      for (const upload of page.Uploads ?? []) {
        if (upload.Key === undefined || upload.UploadId === undefined) continue;
        out.push({
          key: upload.Key,
          uploadId: upload.UploadId,
          initiatedAt: upload.Initiated ?? null,
        });
      }
      keyMarker = page.IsTruncated === true ? page.NextKeyMarker : undefined;
      uploadIdMarker = page.IsTruncated === true ? page.NextUploadIdMarker : undefined;
    } while (keyMarker !== undefined || uploadIdMarker !== undefined);
    return out.toSorted(
      (a, b) => a.key.localeCompare(b.key) || a.uploadId.localeCompare(b.uploadId),
    );
  });

  return {
    createMultipart,
    presignPart,
    abortMultipart,
    completeMultipart,
    listMultipart,
  };
};

/** Build the S3-backed service value over any S3-compatible endpoint. */

export const makeS3BlobStore = Effect.fnUntraced(function* (options: S3BlobStoreOptions) {
  const clientOptions = {
    region: options.region,
    forcePathStyle: options.forcePathStyle,
    // The SDK's default flexible checksums sign an empty-body CRC32 into presigned PUT URLs,
    // which every real upload then fails (measured against Garage); required-only keeps
    // presigning honest and matches what non-AWS backends implement.
    requestChecksumCalculation: "WHEN_REQUIRED" as const,
    responseChecksumValidation: "WHEN_REQUIRED" as const,
    ...(options.endpoint === undefined ? {} : { endpoint: options.endpoint }),
    ...(options.credentials === undefined ? {} : { credentials: options.credentials }),
  };
  const client = new S3Client(clientOptions);
  const publicClient =
    options.publicEndpoint === undefined
      ? client
      : new S3Client({ ...clientOptions, endpoint: options.publicEndpoint });
  const bucket = options.bucket;
  const call = <A>(operation: string, key: string, thunk: () => Promise<A>) =>
    Effect.tryPromise({
      try: thunk,
      catch: (cause) => new BlobStoreError({ operation, key, cause }),
    });

  // ── Write-once, as observed (cross-repo decision 19) ──
  // Whether the bucket refuses to replace an object under a conditional PUT is measured, never
  // assumed: S3, R2 and MinIO answer `If-None-Match: *` over an existing key with 412; Garage
  // (v2.4.1, measured 2026-09-28) accepts the header and replaces the bytes. Asked once, on a
  // probe key of its own, and remembered once answered; a probe that fails is asked again.
  const startedAtMs = yield* Clock.currentTimeMillis;
  const { probeRefusesOverwrite, probeBindsBytes } = makeWriteOnceProbes(client, bucket);

  // Key → until when a PUT URL minted for it lives.
  const minted = new Map<string, number>();
  const noteMinted = (key: string, untilMs: number, now: number) => {
    if (minted.size >= MINTED_KEYS_REMEMBERED) {
      for (const [known, until] of minted) if (until <= now) minted.delete(known);
      if (minted.size >= MINTED_KEYS_REMEMBERED) minted.clear();
    }
    minted.set(key, Math.max(untilMs, minted.get(key) ?? 0));
  };
  // A URL a process before this one minted lives by the bucket's clock: the longest life, plus
  // the clock margin.
  const startupWindowEnds =
    startedAtMs + (PUT_URL_TTL_MAX_SECONDS + STARTUP_CLOCK_MARGIN_SECONDS) * 1000;
  const startupUntil = probeRefusesOverwrite.pipe(
    Effect.map((refused) => (refused ? 0 : startupWindowEnds)),
  );
  const replaceableUntil = (key: string) =>
    probeRefusesOverwrite.pipe(
      Effect.map((refused) => (refused ? 0 : Math.max(minted.get(key) ?? 0, startupWindowEnds))),
    );

  const put = Effect.fnUntraced(function* (
    key: string,
    body: Uint8Array | BlobBody,
    putOptions?: { readonly ifAbsent?: boolean },
  ) {
    yield* checkKey("put", key);
    if (putOptions?.ifAbsent !== true) {
      yield* call("put", key, () =>
        client.send(new PutObjectCommand({ Bucket: bucket, Key: key, ...bodyOf(body) })),
      );
      return { written: true };
    }
    // Streams cannot be replayed after a refused conditional write, so buffer them once here:
    // `ifAbsent` callers pass small objects (manifests, dir objects) by contract.
    const bytes =
      body instanceof Uint8Array
        ? body
        : yield* Effect.tryPromise({
            try: () => collect(body.stream),
            catch: (cause) => new BlobStoreError({ operation: "put", key, cause }),
          });
    // HEAD first, then a conditional PUT. Backends with conditional writes (S3, R2) turn the
    // remaining race into a 412; Garage accepts `If-None-Match: *` silently (measured, v2.4.1),
    // so there the HEAD is the whole check — harmless, because a content-addressed key carries
    // the same bytes whoever wins.
    const existing = yield* head(key);
    if (existing !== null) return { written: false };
    return yield* Effect.tryPromise({
      try: () =>
        client.send(
          new PutObjectCommand({
            Bucket: bucket,
            Key: key,
            Body: bytes,
            ContentLength: bytes.byteLength,
            IfNoneMatch: "*",
          }),
        ),
      catch: (cause) => cause,
    }).pipe(
      Effect.map(() => ({ written: true })),
      Effect.catch((cause) =>
        s3Status(cause) === 412
          ? Effect.succeed({ written: false })
          : Effect.fail(new BlobStoreError({ operation: "put", key, cause })),
      ),
    );
  });

  const fetchBody = (operation: string, key: string) =>
    Effect.tryPromise({
      try: () => client.send(new GetObjectCommand({ Bucket: bucket, Key: key })),
      catch: (cause) =>
        isS3NotFound(cause)
          ? new BlobNotFoundError({ key })
          : new BlobStoreError({ operation, key, cause }),
    });

  const get = Effect.fnUntraced(function* (key: string) {
    yield* checkKey("get", key);
    const response = yield* fetchBody("get", key);
    const body = response.Body;
    if (body === undefined) return new Uint8Array();
    return yield* call("get", key, () => body.transformToByteArray());
  });

  const getRange = Effect.fnUntraced(function* (key: string, start: number, length: number) {
    yield* checkKey("getRange", key);
    if (length <= 0) return new Uint8Array();
    const from = Math.max(0, start);
    const refused = (cause: unknown): Effect.Effect<null, BlobNotFoundError | BlobStoreError> =>
      isS3NotFound(cause)
        ? Effect.fail(new BlobNotFoundError({ key }))
        : // 416: the range starts past the end — nothing there, as the directory store answers.
          s3Status(cause) === 416
          ? Effect.succeed(null)
          : Effect.fail(new BlobStoreError({ operation: "getRange", key, cause }));
    const body = yield* Effect.tryPromise({
      try: () =>
        client.send(
          new GetObjectCommand({
            Bucket: bucket,
            Key: key,
            Range: `bytes=${from}-${from + length - 1}`,
          }),
        ),
      catch: (cause) => cause,
    }).pipe(
      Effect.map((response) => response.Body ?? null),
      Effect.catch(refused),
    );
    if (body === null) return new Uint8Array();
    return yield* call("getRange", key, () => body.transformToByteArray());
  });

  const getStream = Effect.fnUntraced(function* (key: string) {
    yield* checkKey("getStream", key);
    const response = yield* fetchBody("getStream", key);
    const body = response.Body;
    if (body instanceof Readable) return body;
    if (body === undefined) return Readable.from([]);
    const bytes = yield* call("getStream", key, () => body.transformToByteArray());
    return Readable.from([Buffer.from(bytes)]);
  });

  const head = Effect.fnUntraced(function* (key: string) {
    yield* checkKey("head", key);
    return yield* Effect.tryPromise({
      try: () => client.send(new HeadObjectCommand({ Bucket: bucket, Key: key })),
      catch: (cause) => cause,
    }).pipe(
      Effect.map((response): BlobHead | null => ({
        size: response.ContentLength ?? 0,
        etag: response.ETag ?? null,
      })),
      Effect.catch((cause) =>
        isS3NotFound(cause)
          ? Effect.succeed(null)
          : Effect.fail(new BlobStoreError({ operation: "head", key, cause })),
      ),
    );
  });

  const list = Effect.fnUntraced(function* (prefix: string) {
    const out: Array<BlobEntry> = [];
    let token: string | undefined;
    do {
      const page = yield* call("list", prefix, () =>
        client.send(
          new ListObjectsV2Command({
            Bucket: bucket,
            Prefix: prefix,
            ContinuationToken: token,
          }),
        ),
      );
      for (const object of page.Contents ?? []) {
        if (object.Key !== undefined) out.push({ key: object.Key, size: object.Size ?? 0 });
      }
      token = page.IsTruncated === true ? page.NextContinuationToken : undefined;
    } while (token !== undefined);
    return out.toSorted((a, b) => a.key.localeCompare(b.key));
  });

  const presign = Effect.fnUntraced(function* (
    key: string,
    method: PresignMethod,
    ttlSeconds: number,
    contentLength?: number,
    sha256?: string,
  ) {
    yield* checkKey("presign", key);
    const signer = (yield* BlobStorePresignEndpoint) === "internal" ? client : publicClient;
    if (method === "GET") {
      return yield* call("presign", key, () =>
        getSignedUrl(signer, new GetObjectCommand({ Bucket: bucket, Key: key }), {
          expiresIn: ttlSeconds,
        }),
      );
    }
    // Write-once (cross-repo decision 19): `If-None-Match: *` is signed into every PUT URL, so
    // the upload must send it (sealantd always has) and a bucket that honours it answers an
    // existing key with 412 instead of replacing the bytes. A declared size is signed too.
    const bound = contentLength !== undefined;
    // Bound to its bytes only where the store checks them (`bindsBytes`): anywhere else the
    // checksum would be a header the store ignores, and the URL as free as any other.
    const checksum =
      sha256 === undefined || !(yield* probeBindsBytes) ? null : checksumOfHex(sha256);
    if (sha256 !== undefined && checksum === null && (yield* probeBindsBytes)) {
      return yield* new BlobStoreError({
        operation: "presign",
        key,
        cause: new Error("sha256 must be 64 lowercase hex characters"),
      });
    }
    const expiresIn = Math.min(Math.max(1, ttlSeconds), PUT_URL_TTL_MAX_SECONDS);
    const signed = signedPutHeaders(bound, checksum !== null);
    const url = yield* call("presign", key, () =>
      getSignedUrl(
        signer,
        new PutObjectCommand({
          Bucket: bucket,
          Key: key,
          IfNoneMatch: "*",
          ...(bound ? { ContentLength: contentLength } : {}),
          ...(checksum === null ? {} : { ChecksumSHA256: checksum }),
        }),
        // A signed header stays a header (the upload sends it), never a query parameter.
        { expiresIn, signableHeaders: signed, unhoistableHeaders: signed },
      ),
    );
    // A URL bound to its bytes can only write those bytes again: no authority to replace.
    if (checksum === null) {
      const now = yield* Clock.currentTimeMillis;
      noteMinted(key, now + expiresIn * 1000, now);
    }
    return url;
  });

  const copy = Effect.fnUntraced(function* (from: string, to: string) {
    yield* checkKey("copy", from);
    yield* checkKey("copy", to);
    yield* Effect.tryPromise({
      try: () =>
        client.send(
          new CopyObjectCommand({
            Bucket: bucket,
            Key: to,
            CopySource: `${bucket}/${from.split("/").map(encodeURIComponent).join("/")}`,
          }),
        ),
      catch: (cause) =>
        isS3NotFound(cause)
          ? new BlobNotFoundError({ key: from })
          : new BlobStoreError({ operation: "copy", key: from, cause }),
    });
  });

  const remove = Effect.fn("BlobStore.remove")(function* (key: string) {
    yield* checkKey("remove", key);
    yield* call("remove", key, () =>
      client.send(new DeleteObjectCommand({ Bucket: bucket, Key: key })),
    );
  });

  const { createMultipart, presignPart, abortMultipart, completeMultipart, listMultipart } =
    makeS3Multipart({
      client,
      publicClient,
      bucket,
      call,
      head,
      probeRefusesOverwrite,
    });

  return {
    identity: `s3:${options.endpoint ?? "aws"}/${bucket}`,
    replaceableUntil,
    startupUntil,
    bindsBytes: probeBindsBytes,
    put,
    get,
    getRange,
    getStream,
    head,
    list,
    presign,
    copy,
    remove,
    createMultipart,
    presignPart,
    completeMultipart,
    abortMultipart,
    listMultipart,
  } satisfies typeof BlobStore.Service;
});

/**
 * The host, port and scheme of the URLs this store presigns for executors, read off a URL the
 * SDK presigns with the very options `BlobStore.layerS3` mints them with (the public endpoint, else
 * the endpoint; the same region and path style), so what an executor's request names is what the
 * capture relay expects: a dotted bucket on AWS comes back path-style, a custom endpoint without
 * path style comes back `<bucket>.<endpoint>`. Null for a directory store, or one with no URL.
 */
export const presignedObjectOrigin = (
  config: {
    readonly target: BlobStoreTarget;
    readonly publicUrl: string | undefined;
  },
  audience: PresignEndpoint = "public",
): Effect.Effect<{
  readonly hostname: string;
  readonly port: number;
  readonly protocol: "http" | "https";
} | null> => {
  const target = config.target;
  if (target.kind !== "s3") return Effect.succeed(null);
  const endpoint =
    audience === "internal" ? target.endpoint : (config.publicUrl ?? target.endpoint);
  const client = new S3Client({
    region: target.region,
    forcePathStyle: target.forcePathStyle,
    requestChecksumCalculation: "WHEN_REQUIRED",
    responseChecksumValidation: "WHEN_REQUIRED",
    // Signing only: no request is sent, so no real credential is read.
    credentials: {
      accessKeyId: "presign-probe",
      secretAccessKey: "presign-probe",
    },
    ...(endpoint === undefined ? {} : { endpoint }),
  });
  return Effect.tryPromise({
    try: () =>
      getSignedUrl(client, new GetObjectCommand({ Bucket: target.bucket, Key: "presign-probe" }), {
        expiresIn: 60,
      }),
    catch: (cause) => new BlobStoreError({ operation: "presign", key: "presign-probe", cause }),
  }).pipe(
    Effect.map((signed) => {
      const url = new URL(signed);
      const protocol = url.protocol === "https:" ? ("https" as const) : ("http" as const);
      return {
        hostname: url.hostname.replace(/^\[|\]$/g, "").toLowerCase(),
        port: url.port === "" ? (protocol === "https" ? 443 : 80) : Number(url.port),
        protocol,
      };
    }),
    Effect.orElseSucceed(() => null),
    Effect.ensuring(Effect.sync(() => client.destroy())),
  );
};
