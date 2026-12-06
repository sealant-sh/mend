import { Readable } from "node:stream";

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
import { Clock, Effect, Semaphore } from "effect";

import {
  type BlobBody,
  type BlobEntry,
  type BlobHead,
  BlobNotFoundError,
  BlobStoreError,
  type BlobStoreShape,
  type BlobStoreTarget,
  BlobStorePresignEndpoint,
  checkKey,
  checkPartNumber,
  checkUploadId,
  collect,
  type MultipartCreated,
  type MultipartPart,
  type MultipartUploadEntry,
  orderedParts,
  type PresignEndpoint,
  type PresignMethod,
  PUT_URL_TTL_MAX_SECONDS,
  STARTUP_CLOCK_MARGIN_SECONDS,
} from "./blob-store-model.ts";
import { makeWriteOnceProbes, s3Name, s3Status } from "./blob-store-probes.ts";

/** `run` as an effect: a rejection is the store's error for `operation` on `key`. */
const s3Call = <A>(operation: string, key: string, thunk: () => Promise<A>) =>
  Effect.tryPromise({
    try: thunk,
    catch: (cause) => new BlobStoreError({ operation, key, cause }),
  });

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

export const makeS3BlobStore: (options: S3BlobStoreOptions) => Effect.Effect<BlobStoreShape> =
  Effect.fnUntraced(function* (options: S3BlobStoreOptions) {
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
        yield* s3Call("put", key, () =>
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
      return yield* s3Call("get", key, () => body.transformToByteArray());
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
      return yield* s3Call("getRange", key, () => body.transformToByteArray());
    });

    const getStream = Effect.fnUntraced(function* (key: string) {
      yield* checkKey("getStream", key);
      const response = yield* fetchBody("getStream", key);
      const body = response.Body;
      if (body instanceof Readable) return body;
      if (body === undefined) return Readable.from([]);
      const bytes = yield* s3Call("getStream", key, () => body.transformToByteArray());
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
        const page = yield* s3Call("list", prefix, () =>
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
        return yield* s3Call("presign", key, () =>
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
      const url = yield* s3Call("presign", key, () =>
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
      yield* s3Call("remove", key, () =>
        client.send(new DeleteObjectCommand({ Bucket: bucket, Key: key })),
      );
    });

    const { createMultipart, presignPart, abortMultipart, completeMultipart, listMultipart } =
      makeS3Multipart({
        client,
        publicClient,
        bucket,
        call: s3Call,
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
    } satisfies BlobStoreShape;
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
