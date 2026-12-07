import { Readable } from "node:stream";

import { Effect, Schema } from "effect";
import * as Context from "effect/Context";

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

/** What every blob store answers, on a directory or in a bucket. */
export interface BlobStoreShape {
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
  readonly getStream: (key: string) => Effect.Effect<Readable, BlobNotFoundError | BlobStoreError>;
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
   * Write one part of an open multipart upload directly (used by the `dir://` blob proxy route).
   * Returns a quoted ETag matching what `completeMultipart` expects. Undefined on S3 stores.
   */
  readonly putPart?: (
    key: string,
    uploadId: string,
    partNumber: number,
    body: Uint8Array | BlobBody,
  ) => Effect.Effect<{ readonly etag: string }, BlobStoreError>;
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

export type BlobStoreTarget =
  | { readonly kind: "dir"; readonly root: string }
  | {
      readonly kind: "s3";
      readonly bucket: string;
      readonly endpoint: string | undefined;
      readonly region: string;
      readonly forcePathStyle: boolean;
    };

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
export const STARTUP_CLOCK_MARGIN_SECONDS = 5 * 60;

/** Published objects are read-only: a writer holding a `file://` URL cannot open one to rewrite it. */
export const READ_ONLY = 0o444;

export const KEY = /^[A-Za-z0-9][A-Za-z0-9._-]*(\/[A-Za-z0-9][A-Za-z0-9._-]*)*$/;

/** Keys are relative, slash-separated, and never climb: the directory store maps them to paths. */
export const isValidBlobKey = (key: string): boolean =>
  KEY.test(key) && !key.split("/").some((segment) => segment === "." || segment === "..");

export const checkKey = (operation: string, key: string): Effect.Effect<void, BlobStoreError> =>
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
export const UPLOAD_ID = /^[A-Za-z0-9][A-Za-z0-9._~+=-]*$/;

export const checkUploadId = (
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

export const checkPartNumber = (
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
export const orderedParts = (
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

export const collect = (stream: Readable): Promise<Uint8Array> =>
  new Promise((resolve, reject) => {
    const chunks: Array<Buffer> = [];
    stream.on("data", (chunk: Buffer | string) =>
      chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk),
    );
    stream.on("error", reject);
    stream.on("end", () => resolve(new Uint8Array(Buffer.concat(chunks))));
  });
