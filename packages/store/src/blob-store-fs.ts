import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as path from "node:path";
import { pipeline } from "node:stream/promises";

import { Cause, Clock, Effect, Exit, Predicate } from "effect";

import { type BlobProxySignerShape } from "./blob-proxy-signer.ts";
import {
  type BlobBody,
  type BlobEntry,
  type BlobHead,
  BlobNotFoundError,
  BlobStoreError,
  BlobStorePresignEndpoint,
  type BlobStoreShape,
  checkKey,
  checkPartNumber,
  checkUploadId,
  type MultipartCreated,
  type MultipartPart,
  type MultipartUploadEntry,
  orderedParts,
  type PresignMethod,
  READ_ONLY,
} from "./blob-store-model.ts";

/** `run` as an effect: a rejection is the store's error for `operation` on `key`. */
const attempt = <A>(operation: string, key: string, run: () => Promise<A>) =>
  Effect.tryPromise({
    try: run,
    catch: (cause) => new BlobStoreError({ operation, key, cause }),
  });

// ─── Directory store ────────────────────────────────────────────────────────

/** Open a blob file read-only without following symlinks. */
const openReadOnlyNoFollow = (filePath: string) =>
  fsp.open(filePath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));

/** Build the directory-backed service value; `root` is created on first use. */
export const makeFsBlobStore = (
  root: string,
  proxy?: BlobProxySignerShape | null,
): BlobStoreShape => {
  const tmpDir = path.join(root, ".tmp");
  /** Open multipart uploads: `.multipart/<uploadId>/{meta.json, part-<n>}`. */
  const multipartDir = path.join(root, ".multipart");
  const objectPath = (key: string) => path.join(root, key);
  /** Reject any pre-existing symlink along `key`'s segments beneath `root`. */
  const assertNoSymlinks = async (key: string): Promise<void> => {
    const segments = key.split("/");
    let cur = root;
    for (const seg of segments) {
      cur = path.join(cur, seg);
      try {
        const stat = await fsp.lstat(cur);
        if (stat.isSymbolicLink()) {
          throw Object.assign(new Error(`symlink refused beneath blob store root: ${seg}`), {
            code: "ELOOP",
          });
        }
      } catch (error) {
        if (isErrno(error, "ENOENT")) return;
        throw error;
      }
    }
  };
  const uploadDir = (uploadId: string) => path.join(multipartDir, uploadId);
  const partPath = (uploadId: string, partNumber: number) =>
    path.join(uploadDir(uploadId), `part-${partNumber}`);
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
          await assertNoSymlinks(key);
          await fsp.mkdir(tmpDir, { recursive: true });
          await fsp.mkdir(path.dirname(target), { recursive: true });
          await assertNoSymlinks(key);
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
      try: async () => {
        await assertNoSymlinks(key);
        const handle = await openReadOnlyNoFollow(objectPath(key));
        try {
          return new Uint8Array(await handle.readFile());
        } finally {
          await handle.close();
        }
      },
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
        try: async () => {
          await assertNoSymlinks(key);
          return await openReadOnlyNoFollow(objectPath(key));
        },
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
      try: async () => {
        await assertNoSymlinks(key);
        return await openReadOnlyNoFollow(objectPath(key));
      },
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
        await assertNoSymlinks(key);
        const stat = await fsp.lstat(objectPath(key));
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

  const presign = Effect.fnUntraced(function* (
    key: string,
    method: PresignMethod,
    ttlSeconds: number,
    contentLength?: number,
    sha256?: string,
  ) {
    yield* checkKey("presign", key);
    const endpoint = yield* BlobStorePresignEndpoint;
    if (endpoint === "public" && proxy !== undefined && proxy !== null) {
      return yield* proxy.signUrl({
        method,
        key,
        ttlSeconds,
        ...(contentLength === undefined ? {} : { contentLength }),
        ...(sha256 === undefined ? {} : { sha256 }),
      });
    }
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
    ttlSeconds: number,
    contentLength?: number,
  ) {
    yield* requireUpload("presignPart", key, uploadId);
    yield* checkPartNumber("presignPart", key, partNumber);
    const endpoint = yield* BlobStorePresignEndpoint;
    if (endpoint === "public" && proxy !== undefined && proxy !== null) {
      return yield* proxy.signUrl({
        method: "PUT",
        key,
        ttlSeconds,
        ...(contentLength === undefined ? {} : { contentLength }),
        multipart: { uploadId, partNumber },
      });
    }
    return `file://${partPath(uploadId, partNumber)}`;
  });

  const putPart = Effect.fnUntraced(function* (
    key: string,
    uploadId: string,
    partNumber: number,
    body: Uint8Array | BlobBody,
  ) {
    yield* requireUpload("putPart", key, uploadId);
    yield* checkPartNumber("putPart", key, partNumber);
    const target = partPath(uploadId, partNumber);
    return yield* withTmp("putPart", key, (tmp) =>
      Effect.gen(function* () {
        yield* attempt("putPart", key, async () => {
          await fsp.mkdir(tmpDir, { recursive: true });
          await fsp.mkdir(path.dirname(target), { recursive: true });
        });
        const hash = crypto.createHash("sha256");
        if (body instanceof Uint8Array) {
          hash.update(body);
          yield* attempt("putPart", key, () => fsp.writeFile(tmp, body));
        } else {
          yield* Effect.callback<void, BlobStoreError>((resume, signal) => {
            const writeStream = fs.createWriteStream(tmp);
            body.stream.on("data", (chunk: Buffer | Uint8Array) => {
              hash.update(chunk);
            });
            const settled = pipeline(body.stream, writeStream, { signal }).then(
              () => resume(Effect.void),
              (cause) =>
                resume(Effect.fail(new BlobStoreError({ operation: "putPart", key, cause }))),
            );
            return Effect.promise(() => settled);
          });
        }
        yield* attempt("putPart", key, async () => {
          await fsp.chmod(tmp, READ_ONLY);
          await fsp.rename(tmp, target);
        });
        return { etag: `"${hash.digest("hex")}"` };
      }),
    );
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
    putPart,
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
