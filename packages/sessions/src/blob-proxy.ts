import * as crypto from "node:crypto";
import type * as http from "node:http";
import { PassThrough } from "node:stream";

import { type BlobProxySignerShape, type BlobStoreShape, BlobNotFoundError } from "@mend/store";
import { Effect } from "effect";

import { BOUND_SINGLE_PUT_MAX_BYTES } from "./capture-channel/policy.ts";
import type { ChannelRuntime } from "./session-channel.ts";

/**
 * Authenticated, single-object, expiry-signed `dir://` blob proxy route (`/blob/:token`, ADR 0030
 * Section 4.D).
 *
 * Served on `SessionChannelNetworkHost` ONLY when `MEND_BLOB_STORE` is `dir://` and a
 * `BlobProxySigner` is configured. Provides the exact single-object, write-once, size-bound,
 * expiry-enforced guarantees of S3 presigned URLs so paired personal compute nodes (`mend node`)
 * work on single-box `dir://` installs without S3/Garage or Boat.
 */

export const BLOB_PROXY_PREFIX = "/blob/";

/** Hard upper bound on a single proxied PUT body unless overridden in tests. */
export const DEFAULT_BLOB_PROXY_MAX_PUT_BYTES = BOUND_SINGLE_PUT_MAX_BYTES;

const respondJson = (
  response: http.ServerResponse,
  status: number,
  payload: { readonly message: string },
  closeAfter?: () => void,
): void => {
  if (response.headersSent) {
    response.destroy();
    return;
  }
  response.writeHead(status, {
    "content-type": "application/json",
    "cache-control": "private, no-store",
    "x-content-type-options": "nosniff",
    ...(closeAfter === undefined ? {} : { connection: "close" }),
  });
  response.end(JSON.stringify(payload), closeAfter);
};

/** Parse a single byte range header (`bytes=start-end` or `bytes=start-`). Null if invalid. */
export const parseSingleByteRange = (
  header: string | undefined,
  totalSize: number,
):
  | { readonly kind: "none" }
  | { readonly kind: "valid"; readonly start: number; readonly end: number }
  | { readonly kind: "unsatisfiable" } => {
  if (header === undefined || header.trim() === "") return { kind: "none" };
  const match = /^bytes=(\d+)-(\d*)$/.exec(header.trim());
  if (match === null) return { kind: "unsatisfiable" };
  const start = Number(match[1]);
  const endRaw = match[2];
  const end = endRaw === undefined || endRaw === "" ? totalSize - 1 : Number(endRaw);
  if (
    !Number.isInteger(start) ||
    !Number.isInteger(end) ||
    totalSize <= 0 ||
    start < 0 ||
    start >= totalSize ||
    end < start
  ) {
    return { kind: "unsatisfiable" };
  }
  return { kind: "valid", start, end: Math.min(end, totalSize - 1) };
};

export interface BlobProxyDeps {
  readonly blobs: BlobStoreShape;
  readonly signer: BlobProxySignerShape;
  readonly runtime: ChannelRuntime;
  readonly maxPutBytes?: number;
}

/** Extract the raw capability token from `/blob/<token>`, or null when the path does not match. */
export const blobProxyTokenFromPath = (pathname: string): string | null => {
  if (!pathname.startsWith(BLOB_PROXY_PREFIX)) return null;
  const token = pathname.slice(BLOB_PROXY_PREFIX.length);
  if (token === "" || token.includes("/")) return null;
  return token;
};

/**
 * Serve `GET /blob/:token` and `PUT /blob/:token` against `deps.blobs`, authorized solely by
 * the constant-time HMAC capability token verified by `deps.signer`. Tokens are never logged.
 */
export const handleBlobProxyRequest = async (
  request: http.IncomingMessage,
  response: http.ServerResponse,
  token: string,
  deps: BlobProxyDeps,
): Promise<void> => {
  const method = request.method ?? "";
  if (method !== "GET" && method !== "PUT") {
    request.resume();
    return respondJson(response, 405, { message: "blob proxy serves GET and PUT only" });
  }
  const verified = await deps.runtime.runPromise(deps.signer.verifyToken(token, method));
  if (!verified.ok) {
    request.resume();
    return respondJson(response, 403, {
      message:
        verified.reason === "expired"
          ? "blob proxy: URL has expired"
          : "blob proxy: URL token was not accepted",
    });
  }
  const { grant } = verified;
  if (method === "GET") {
    return handleBlobGet(request, response, grant.key, deps);
  }
  return handleBlobPut(request, response, grant, deps);
};

const handleBlobGet = async (
  request: http.IncomingMessage,
  response: http.ServerResponse,
  key: string,
  deps: BlobProxyDeps,
): Promise<void> => {
  const head = await deps.runtime.runPromise(deps.blobs.head(key).pipe(Effect.result));
  if (head._tag === "Failure") {
    return respondJson(response, 503, { message: "blob proxy: object store unavailable" });
  }
  if (head.success === null) {
    return respondJson(response, 404, { message: "blob proxy: object not found" });
  }
  const totalSize = head.success.size;
  const range = parseSingleByteRange(
    typeof request.headers["range"] === "string" ? request.headers["range"] : undefined,
    totalSize,
  );
  if (range.kind === "unsatisfiable") {
    response.writeHead(416, {
      "content-range": `bytes */${totalSize}`,
      "cache-control": "private, no-store",
      "x-content-type-options": "nosniff",
    });
    response.end();
    return;
  }
  if (range.kind === "valid") {
    const totalLength = range.end - range.start + 1;
    const RANGE_CHUNK_BYTES = 1024 * 1024;
    // Read the first slice before committing 206 headers so missing/unreadable objects still
    // answer cleanly with 404/503; stream larger ranges in bounded 1 MiB slices to avoid huge
    // full-range buffer allocations.
    const firstLen = Math.min(totalLength, RANGE_CHUNK_BYTES);
    const firstChunk = await deps.runtime.runPromise(
      deps.blobs.getRange(key, range.start, firstLen).pipe(Effect.result),
    );
    if (firstChunk._tag === "Failure") {
      return respondJson(response, firstChunk.failure instanceof BlobNotFoundError ? 404 : 503, {
        message:
          firstChunk.failure instanceof BlobNotFoundError
            ? "blob proxy: object not found"
            : "blob proxy: could not read range",
      });
    }
    response.writeHead(206, {
      "content-type": "application/octet-stream",
      "content-length": String(totalLength),
      "content-range": `bytes ${range.start}-${range.end}/${totalSize}`,
      "accept-ranges": "bytes",
      "cache-control": "private, no-store",
      "x-content-type-options": "nosniff",
    });
    const writeSlice = (buf: Uint8Array) =>
      new Promise<void>((resolve, reject) => {
        if (response.destroyed) {
          reject(new Error("response destroyed"));
          return;
        }
        if (response.write(buf)) {
          resolve();
          return;
        }
        const cleanup = () => {
          response.off("drain", onDrain);
          response.off("error", onError);
          response.off("close", onClose);
        };
        const onDrain = () => {
          cleanup();
          resolve();
        };
        const onError = (err: Error) => {
          cleanup();
          reject(err);
        };
        const onClose = () => {
          cleanup();
          reject(new Error("response closed"));
        };
        response.once("drain", onDrain);
        response.once("error", onError);
        response.once("close", onClose);
      });
    try {
      await writeSlice(firstChunk.success);
      let offset = range.start + firstChunk.success.byteLength;
      const stopAt = range.end + 1;
      while (offset < stopAt) {
        const sliceLen = Math.min(RANGE_CHUNK_BYTES, stopAt - offset);
        const next = await deps.runtime.runPromise(
          deps.blobs.getRange(key, offset, sliceLen).pipe(Effect.result),
        );
        if (next._tag === "Failure" || next.success.byteLength === 0) {
          response.destroy();
          return;
        }
        await writeSlice(next.success);
        offset += next.success.byteLength;
      }
      response.end();
    } catch {
      if (!response.destroyed) response.destroy();
    }
    return;
  }
  const streamResult = await deps.runtime.runPromise(deps.blobs.getStream(key).pipe(Effect.result));
  if (streamResult._tag === "Failure") {
    return respondJson(response, streamResult.failure instanceof BlobNotFoundError ? 404 : 503, {
      message:
        streamResult.failure instanceof BlobNotFoundError
          ? "blob proxy: object not found"
          : "blob proxy: could not stream object",
    });
  }
  const stream = streamResult.success;
  response.writeHead(200, {
    "content-type": "application/octet-stream",
    "content-length": String(totalSize),
    "accept-ranges": "bytes",
    "cache-control": "private, no-store",
    "x-content-type-options": "nosniff",
  });
  response.on("close", () => {
    if (!response.writableFinished) stream.destroy();
  });
  stream.on("error", () => response.destroy());
  stream.pipe(response);
};

class PutStreamRejection extends Error {
  readonly status: 400 | 413;
  constructor(status: 400 | 413, message: string) {
    super(message);
    this.status = status;
  }
}

const handleBlobPut = async (
  request: http.IncomingMessage,
  response: http.ServerResponse,
  grant: {
    readonly key: string;
    readonly contentLength?: number;
    readonly sha256?: string;
    readonly multipart?: { readonly uploadId: string; readonly partNumber: number };
  },
  deps: BlobProxyDeps,
): Promise<void> => {
  const maxPutBytes = deps.maxPutBytes ?? DEFAULT_BLOB_PROXY_MAX_PUT_BYTES;
  const effectiveCap =
    grant.contentLength === undefined ? maxPutBytes : Math.min(grant.contentLength, maxPutBytes);
  if (grant.contentLength !== undefined && grant.contentLength > maxPutBytes) {
    request.resume();
    return respondJson(response, 413, {
      message: `blob proxy: declared size ${grant.contentLength} exceeds cap ${maxPutBytes}`,
    });
  }
  const contentLengthHeader = request.headers["content-length"];
  let declaredHeaderLength: number | undefined;
  if (typeof contentLengthHeader === "string" && contentLengthHeader.trim() !== "") {
    if (!/^\d+$/.test(contentLengthHeader.trim())) {
      request.resume();
      return respondJson(response, 400, { message: "blob proxy: invalid Content-Length" });
    }
    declaredHeaderLength = Number(contentLengthHeader.trim());
    if (declaredHeaderLength > maxPutBytes) {
      request.resume();
      return respondJson(response, 413, {
        message: `blob proxy: Content-Length ${declaredHeaderLength} exceeds cap ${maxPutBytes}`,
      });
    }
    if (grant.contentLength !== undefined && declaredHeaderLength !== grant.contentLength) {
      request.resume();
      return respondJson(response, 400, {
        message: `blob proxy: Content-Length ${declaredHeaderLength} does not match signed length ${grant.contentLength}`,
      });
    }
  }
  // If `x-amz-checksum-sha256` was sent by sealantd alongside a signed sha256, verify it matches.
  const checksumHeader = request.headers["x-amz-checksum-sha256"];
  if (grant.sha256 !== undefined && typeof checksumHeader === "string") {
    const expectedBase64 = Buffer.from(grant.sha256, "hex").toString("base64");
    if (checksumHeader.trim() !== expectedBase64) {
      request.resume();
      return respondJson(response, 400, {
        message: "blob proxy: x-amz-checksum-sha256 does not match signed digest",
      });
    }
  }
  // Stream through a metered PassThrough so we enforce both the live byte cap and exact signed
  // length / SHA-256 BEFORE the write commits to the store.
  const metered = new PassThrough();
  // Prevent Node's unhandled-error throw if `failStream` destroys `metered` before `blobs.put`
  // attaches its pipeline error handler.
  metered.on("error", () => {});
  const hasher = grant.sha256 === undefined ? null : crypto.createHash("sha256");
  let received = 0;
  const streamState: { rejected: PutStreamRejection | null } = { rejected: null };
  const failStream = (error: PutStreamRejection) => {
    if (streamState.rejected !== null) return;
    streamState.rejected = error;
    request.pause();
    metered.destroy(error);
  };
  request.on("data", (chunk: Buffer) => {
    if (streamState.rejected !== null) return;
    received += chunk.length;
    if (received > effectiveCap) {
      const overCap = received > maxPutBytes;
      failStream(
        new PutStreamRejection(
          overCap ? 413 : 400,
          overCap
            ? `blob proxy: upload exceeded cap of ${maxPutBytes} bytes`
            : `blob proxy: upload exceeded signed length of ${grant.contentLength} bytes`,
        ),
      );
      return;
    }
    hasher?.update(chunk);
    if (!metered.write(chunk)) {
      request.pause();
      metered.once("drain", () => {
        if (streamState.rejected === null) request.resume();
      });
    }
  });
  request.on("end", () => {
    if (streamState.rejected !== null) return;
    if (grant.contentLength !== undefined && received !== grant.contentLength) {
      failStream(
        new PutStreamRejection(
          400,
          `blob proxy: received ${received} bytes, expected signed length ${grant.contentLength}`,
        ),
      );
      return;
    }
    if (declaredHeaderLength !== undefined && received !== declaredHeaderLength) {
      failStream(
        new PutStreamRejection(
          400,
          `blob proxy: received ${received} bytes, expected Content-Length ${declaredHeaderLength}`,
        ),
      );
      return;
    }
    if (hasher !== null && grant.sha256 !== undefined) {
      const actualHex = hasher.digest("hex");
      if (actualHex !== grant.sha256) {
        failStream(
          new PutStreamRejection(
            400,
            "blob proxy: uploaded bytes do not match signed sha256 digest",
          ),
        );
        return;
      }
    }
    metered.end();
  });
  request.on("error", (error) => {
    if (streamState.rejected === null) metered.destroy(error);
  });
  request.on("aborted", () => {
    if (streamState.rejected === null) {
      failStream(new PutStreamRejection(400, "blob proxy: upload aborted"));
    }
  });

  const body = {
    stream: metered,
    length: grant.contentLength ?? declaredHeaderLength ?? 0,
  };

  if (grant.multipart !== undefined) {
    if (deps.blobs.putPart === undefined) {
      metered.destroy();
      return respondJson(response, 501, {
        message: "blob proxy: multipart part uploads are not supported on this store",
      });
    }
    const { uploadId, partNumber } = grant.multipart;
    const partResult = await deps.runtime.runPromise(
      deps.blobs.putPart(grant.key, uploadId, partNumber, body).pipe(Effect.result),
    );
    if (streamState.rejected !== null) {
      return respondJson(
        response,
        streamState.rejected.status,
        { message: streamState.rejected.message },
        () => request.destroy(),
      );
    }
    if (partResult._tag === "Failure") {
      return respondJson(response, 409, {
        message: `blob proxy: part upload failed: ${String(partResult.failure.cause)}`,
      });
    }
    response.writeHead(200, {
      etag: partResult.success.etag,
      "cache-control": "private, no-store",
      "x-content-type-options": "nosniff",
    });
    response.end();
    return;
  }

  // Write-once object PUT (`ifAbsent: true`): matches S3 `If-None-Match: *` (412 if already exists).
  const putResult = await deps.runtime.runPromise(
    deps.blobs.put(grant.key, body, { ifAbsent: true }).pipe(Effect.result),
  );
  if (streamState.rejected !== null) {
    return respondJson(
      response,
      streamState.rejected.status,
      { message: streamState.rejected.message },
      () => request.destroy(),
    );
  }
  if (putResult._tag === "Failure") {
    return respondJson(response, 503, { message: "blob proxy: could not store object" });
  }
  if (!putResult.success.written) {
    return respondJson(response, 412, { message: "blob proxy: object already exists" });
  }
  response.writeHead(200, {
    "cache-control": "private, no-store",
    "x-content-type-options": "nosniff",
  });
  response.end();
};
