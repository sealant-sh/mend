import { IncomingMessage, request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import type { Duplex } from "node:stream";

import { requestOpened } from "@mend/network/http-observation";
import { SealantEnv } from "@mend/sealant";
import { Context, Effect, Fiber, Layer, Queue, Result, Stream } from "effect";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import { Socket } from "effect/socket";
import { WebSocket } from "ws";

/** Pairing code exchange body cap (ADR 0030): a tiny JSON payload carrying the single-use code. */
export const NODE_EXCHANGE_MAX_BODY_BYTES = 4096;

/**
 * Maximum WebSocket frame size for the paired-node transport (`NODE_FRAME_HEADER_BYTES +
 * NODE_MAX_FRAME_PAYLOAD_BYTES` = 8 + 4 MiB in Sealant's node protocol).
 */
export const NODE_WS_MAX_FRAME_BYTES = 4 * 1024 * 1024 + 8;

/** Strict OCI image digest format accepted by the node image pull proxy. */
export const NODE_IMAGE_DIGEST_RE = /^sha256:[a-f0-9]{64}$/;

/** Required WebSocket subprotocol negotiated by `mend node up` and Sealant's `NodeWssHub`. */
export const NODE_WS_SUBPROTOCOL = "sealant.node.v1";

/** RFC 6455 §5.5.2: an unmasked server ping frame with empty payload. */
const WS_PING_FRAME = Uint8Array.of(0x89, 0x00);

const UPSTREAM_QUEUE_CAPACITY = 256;
const UPSTREAM_BACKPRESSURE_HIGH_WATER = 1024 * 1024;

/**
 * Non-blocking callback invoked when a paired node completes its `/api/nodes/connect` WSS
 * handshake so pending fence notices can be delivered immediately on wake-up (ADR 0030 §5.D).
 */
export const NodeConnectWakeup: Context.Reference<() => void> = Context.Reference<() => void>(
  "@mend/api/routes/node-transport/NodeConnectWakeup",
  { defaultValue: () => () => {} },
);

/** Timeouts and buffer bounds for the node HTTP/WS proxy; override in tests for fast runs. */
export interface NodeTransportTimingConfig {
  readonly handshakeTimeoutMs: number;
  readonly exchangeTimeoutMs: number;
  readonly imageHeaderTimeoutMs: number;
  readonly imageIdleTimeoutMs: number;
  readonly relayUploadIdleTimeoutMs: number;
  readonly wsPingEveryMs: number;
  readonly wsMaxMissedPings: number;
  readonly downstreamHighWaterBytes: number;
  readonly downstreamMaxBufferedBytes: number;
  readonly downstreamStallTimeoutMs: number;
}

export const DEFAULT_NODE_TRANSPORT_TIMING: NodeTransportTimingConfig = {
  handshakeTimeoutMs: 10_000,
  exchangeTimeoutMs: 15_000,
  imageHeaderTimeoutMs: 30_000,
  imageIdleTimeoutMs: 60_000,
  relayUploadIdleTimeoutMs: 60_000,
  wsPingEveryMs: 15_000,
  wsMaxMissedPings: 2,
  downstreamHighWaterBytes: 1024 * 1024,
  downstreamMaxBufferedBytes: 8 * 1024 * 1024,
  downstreamStallTimeoutMs: 30_000,
};

export const NodeTransportTiming: Context.Reference<NodeTransportTimingConfig> =
  Context.Reference<NodeTransportTimingConfig>("@mend/api-server/NodeTransportTiming", {
    defaultValue: () => DEFAULT_NODE_TRANSPORT_TIMING,
  });

/**
 * Internal targets for single-box paired-node capture channel and presigned object-store relays
 * (`/api/nodes/channel/*` and `/api/nodes/storage/*`, ADR 0030 Section 4.D). Absent/null targets
 * fail closed with 503.
 */
export interface NodeRelayTargetsConfig {
  /** Local loopback URL of `SessionChannelNetworkHost` (e.g. `http://127.0.0.1:3106`). */
  readonly sessionChannelBaseUrl: string | null;
  /** Internal URL of the configured S3/Garage bucket endpoint (e.g. `http://garage:3900`). */
  readonly storageBaseUrl: string | null;
  /** Exact `Host` header signed into presigned object URLs (e.g. `garage:3900`). */
  readonly storageHostHeader: string | null;
  /** Maximum streamed upload body size for channel/storage relay (defaults to 512 MiB). */
  readonly maxBodyBytes?: number;
}

export const DEFAULT_RELAY_MAX_BODY_BYTES = 512 * 1024 * 1024;

export const DEFAULT_NODE_RELAY_TARGETS: NodeRelayTargetsConfig = {
  sessionChannelBaseUrl: null,
  storageBaseUrl: null,
  storageHostHeader: null,
  maxBodyBytes: DEFAULT_RELAY_MAX_BODY_BYTES,
};

export const NodeRelayTargets: Context.Reference<NodeRelayTargetsConfig> =
  Context.Reference<NodeRelayTargetsConfig>("@mend/api-server/NodeRelayTargets", {
    defaultValue: () => DEFAULT_NODE_RELAY_TARGETS,
  });

const stripTrailingSlash = (url: string): string => url.replace(/\/+$/, "");

/** Convert an HTTP(S) Sealant base URL into its matching WS(S) origin. */
export const sealantWsUrlFor = (baseUrl: string, pathname: string): string => {
  const clean = stripTrailingSlash(baseUrl);
  if (clean.startsWith("https://")) return `wss://${clean.slice("https://".length)}${pathname}`;
  if (clean.startsWith("http://")) return `ws://${clean.slice("http://".length)}${pathname}`;
  return `${clean}${pathname}`;
};

/** Extract a non-empty `Authorization: Bearer <token>` header value, or null. */
export const bearerAuthorizationOf = (header: string | undefined): string | null => {
  if (header === undefined) return null;
  const trimmed = header.trim();
  if (!trimmed.toLowerCase().startsWith("bearer ")) return null;
  const token = trimmed.slice("bearer ".length).trim();
  return token.length === 0 ? null : `Bearer ${token}`;
};

/** Verify that `Sec-WebSocket-Protocol` selects `sealant.node.v1` as the negotiated subprotocol. */
export const hasNodeWsSubprotocol = (header: string | undefined): boolean => {
  if (header === undefined) return false;
  const protocols = header
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
  // Node's `ws` selects the first offered protocol by default, so require `sealant.node.v1` first.
  return protocols[0] === NODE_WS_SUBPROTOCOL;
};

/** Normalize a peer close code into an RFC 6455 code accepted by `ws.close` / `CloseEvent`. */
export const normalizeProxyCloseCode = (code: number): number => {
  if (
    code === 1000 ||
    code === 1001 ||
    code === 1008 ||
    code === 1009 ||
    code === 1011 ||
    code === 1012 ||
    (code >= 3000 && code <= 4999)
  ) {
    return code;
  }
  return 1011;
};

/** Underlying Node TCP socket of an upgraded HTTP request (for ping/pong liveness and backpressure). */
const upgradedSocketOf = (request: HttpServerRequest.HttpServerRequest): Duplex | null =>
  request.source instanceof IncomingMessage ? request.source.socket : null;

type UpstreamEvent =
  | { readonly _tag: "frame"; readonly data: string | Uint8Array; readonly bytes: number }
  | { readonly _tag: "close"; readonly code: number; readonly reason: string };

type DialUpstreamResult =
  | { readonly ok: true; readonly ws: WebSocket }
  | { readonly ok: false; readonly status: number; readonly message: string };

const dialUpstreamNodeWs = (
  url: string,
  authorization: string,
  handshakeTimeoutMs: number,
): Effect.Effect<DialUpstreamResult> =>
  Effect.callback<DialUpstreamResult>((resume) => {
    let settled = false;
    const finish = (result: DialUpstreamResult) => {
      if (settled) return;
      settled = true;
      resume(Effect.succeed(result));
    };

    const ws = new WebSocket(url, [NODE_WS_SUBPROTOCOL], {
      headers: { authorization },
      handshakeTimeout: handshakeTimeoutMs,
      maxPayload: NODE_WS_MAX_FRAME_BYTES,
    });

    ws.once("open", () => {
      if (ws.protocol !== NODE_WS_SUBPROTOCOL) {
        ws.close(1002, "unexpected subprotocol");
        finish({
          ok: false,
          status: 502,
          message: "Upstream node hub did not negotiate sealant.node.v1",
        });
        return;
      }
      finish({ ok: true, ws });
    });

    ws.once("unexpected-response", (_req, res) => {
      const status = res.statusCode ?? 502;
      const chunks: Array<Buffer> = [];
      let bytes = 0;
      res.on("data", (chunk: Buffer) => {
        if (bytes < 4096) {
          chunks.push(chunk.subarray(0, 4096 - bytes));
          bytes += chunk.length;
        }
      });
      res.on("end", () => {
        const body = Buffer.concat(chunks).toString("utf8").trim();
        finish({
          ok: false,
          status,
          message: body.length > 0 ? body : `Upstream node hub refused handshake (${status})`,
        });
      });
      res.on("error", () => {
        finish({ ok: false, status, message: `Upstream node hub refused handshake (${status})` });
      });
    });

    ws.once("error", (error) => {
      finish({
        ok: false,
        status: 502,
        message: `Could not reach Sealant node hub: ${error.message}`,
      });
    });

    return Effect.sync(() => {
      if (!settled) {
        settled = true;
        ws.terminate();
      }
    });
  });

/**
 * Read a request body incrementally, enforcing `maxBytes` as each chunk arrives so an oversized
 * chunked request is aborted immediately without buffering up to the server-wide body limit.
 */
const readBoundedBody = (
  request: HttpServerRequest.HttpServerRequest,
  maxBytes: number,
): Effect.Effect<Uint8Array | "too-large" | "read-error"> =>
  Effect.gen(function* () {
    const contentLengthHeader = request.headers["content-length"];
    if (contentLengthHeader !== undefined) {
      const declared = Number(contentLengthHeader);
      if (!Number.isFinite(declared) || declared < 0 || !Number.isInteger(declared)) {
        return "read-error" as const;
      }
      if (declared > maxBytes) return "too-large" as const;
    }

    if (request.source instanceof IncomingMessage) {
      const incoming = request.source;
      return yield* Effect.callback<Uint8Array | "too-large" | "read-error">((resume) => {
        const chunks: Array<Buffer> = [];
        let totalBytes = 0;
        let settled = false;

        const finish = (outcome: Uint8Array | "too-large" | "read-error") => {
          if (settled) return;
          settled = true;
          incoming.off("data", onData);
          incoming.off("end", onEnd);
          incoming.off("error", onError);
          incoming.off("aborted", onError);
          resume(Effect.succeed(outcome));
        };

        const onData = (chunk: Buffer | string) => {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          totalBytes += buf.byteLength;
          if (totalBytes > maxBytes) {
            // Pause without destroying the socket so the 413 response can still be written.
            incoming.pause();
            finish("too-large");
            return;
          }
          chunks.push(buf);
        };
        const onEnd = () => {
          const merged = Buffer.concat(chunks, totalBytes);
          finish(new Uint8Array(merged.buffer, merged.byteOffset, merged.byteLength));
        };
        const onError = () => finish("read-error");

        incoming.on("data", onData);
        incoming.once("end", onEnd);
        incoming.once("error", onError);
        incoming.once("aborted", onError);

        return Effect.sync(() => {
          if (!settled) {
            settled = true;
            incoming.off("data", onData);
            incoming.off("end", onEnd);
            incoming.off("error", onError);
            incoming.off("aborted", onError);
          }
        });
      });
    }

    const chunks: Array<Uint8Array> = [];
    let totalBytes = 0;
    const readResult = yield* Stream.runForEach(request.stream, (chunk) =>
      Effect.suspend(() => {
        totalBytes += chunk.byteLength;
        if (totalBytes > maxBytes) {
          return Effect.fail("too-large" as const);
        }
        chunks.push(chunk);
        return Effect.void;
      }),
    ).pipe(
      Effect.mapError((error) =>
        error === "too-large" ? ("too-large" as const) : ("read-error" as const),
      ),
      Effect.result,
    );

    if (Result.isFailure(readResult)) {
      return readResult.failure;
    }
    const merged = new Uint8Array(totalBytes);
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return merged;
  });

/**
 * Wrap a fetched `ReadableStream` with a per-chunk idle timeout so a long, steadily progressing
 * image pull completes while a stalled upstream aborts cleanly (destroying the downstream socket
 * rather than letting Node's error handler emit a deceptive clean chunked EOF).
 */
const withIdleStreamTimeout = (
  body: ReadableStream<Uint8Array>,
  controller: AbortController,
  idleTimeoutMs: number,
  downstreamSocket: Duplex | null,
): ReadableStream<Uint8Array> => {
  const reader = body.getReader();
  let activeTimer: ReturnType<typeof setTimeout> | null = null;

  const clearIdleTimer = () => {
    if (activeTimer !== null) {
      clearTimeout(activeTimer);
      activeTimer = null;
    }
  };

  return new ReadableStream<Uint8Array>({
    async pull(ctrl) {
      activeTimer = setTimeout(() => {
        activeTimer = null;
        controller.abort(new Error(`image pull stalled for ${idleTimeoutMs}ms`));
      }, idleTimeoutMs);
      try {
        const next = await reader.read();
        clearIdleTimer();
        if (next.done) {
          ctrl.close();
          return;
        }
        ctrl.enqueue(next.value);
      } catch (error) {
        clearIdleTimer();
        if (downstreamSocket !== null && !downstreamSocket.destroyed) {
          downstreamSocket.destroy(error instanceof Error ? error : new Error(String(error)));
        }
        ctrl.error(error);
      }
    },
    async cancel(reason) {
      clearIdleTimer();
      controller.abort(reason);
      await reader.cancel(reason).catch(() => undefined);
    },
  });
};

/** Wait for a Node Duplex send buffer to drain below `highWaterBytes`, bounded by `timeoutMs`. */
const awaitDownstreamDrain = (
  tcp: Duplex,
  highWaterBytes: number,
  maxBufferedBytes: number,
  timeoutMs: number,
): Effect.Effect<"drained" | "stalled"> =>
  Effect.callback<"drained" | "stalled">((resume) => {
    // Allow at least one legal max-size node frame (+ WS framing overhead) time to drain on a
    // slow link rather than killing a progressing connection immediately.
    const hardCap = Math.max(maxBufferedBytes, NODE_WS_MAX_FRAME_BYTES + 1024);
    if (tcp.destroyed || !tcp.writable || tcp.writableLength > hardCap) {
      resume(Effect.succeed("stalled"));
      return Effect.void;
    }
    if (tcp.writableLength <= highWaterBytes) {
      resume(Effect.succeed("drained"));
      return Effect.void;
    }

    let settled = false;
    const finish = (outcome: "drained" | "stalled") => {
      if (settled) return;
      settled = true;
      clearTimeout(stallTimer);
      clearInterval(checkInterval);
      tcp.off("drain", onDrain);
      tcp.off("close", onClosed);
      tcp.off("error", onClosed);
      resume(Effect.succeed(outcome));
    };

    const onDrain = () => {
      if (tcp.writableLength <= highWaterBytes) finish("drained");
    };
    const onClosed = () => finish("stalled");
    const stallTimer = setTimeout(() => finish("stalled"), timeoutMs);
    // Node only emits `drain` when a write returned `false`; poll lightly in case `ws.send`
    // buffered below Node's internal highWaterMark while above our proxy high-water mark.
    const checkInterval = setInterval(() => {
      if (tcp.destroyed || !tcp.writable || tcp.writableLength > hardCap) {
        finish("stalled");
      } else if (tcp.writableLength <= highWaterBytes) {
        finish("drained");
      }
    }, 10);

    tcp.on("drain", onDrain);
    tcp.once("close", onClosed);
    tcp.once("error", onClosed);

    return Effect.sync(() => {
      if (!settled) {
        settled = true;
        clearTimeout(stallTimer);
        clearInterval(checkInterval);
        tcp.off("drain", onDrain);
        tcp.off("close", onClosed);
        tcp.off("error", onClosed);
      }
    });
  });

const ALLOWED_CHANNEL_HEADERS = new Set([
  "authorization",
  "content-type",
  "content-length",
  "accept",
  "range",
  "if-none-match",
  "if-match",
  "mcp-session-id",
  "mcp-protocol-version",
  "last-event-id",
]);

const ALLOWED_STORAGE_HEADERS = new Set([
  "content-type",
  "content-length",
  "content-md5",
  "range",
  "if-none-match",
  "if-match",
  "x-amz-content-sha256",
  "x-amz-date",
  "x-amz-security-token",
  "x-amz-sdk-checksum-algorithm",
]);

const isAllowedStorageHeader = (lower: string): boolean =>
  ALLOWED_STORAGE_HEADERS.has(lower) || lower.startsWith("x-amz-checksum-");

const CHANNEL_PREFIX = "/api/nodes/channel";
const STORAGE_PREFIX = "/api/nodes/storage";
const CHANNEL_METHODS = new Set(["GET", "HEAD", "POST", "PUT", "DELETE"]);
const STORAGE_METHODS = new Set(["GET", "HEAD", "PUT"]);

const resolveScopedTarget = (
  requestUrl: string,
  prefix: string,
  targetBaseUrl: string,
): URL | null => {
  if (!requestUrl.startsWith("/") || requestUrl.startsWith("//") || requestUrl.includes("\\")) {
    return null;
  }
  // Inspect the raw path before WHATWG URL dot-segment collapsing so `/api/nodes/channel/%2e%2e/x`
  // or `/api/nodes/channel/../x` is rejected outright instead of silently collapsing.
  const rawPathOnly = requestUrl.split(/[?#]/, 1)[0] ?? "";
  if (rawPathOnly !== prefix && !rawPathOnly.startsWith(`${prefix}/`)) {
    return null;
  }
  const rawSuffixBeforeParse = rawPathOnly.slice(prefix.length) || "/";
  if (!rawSuffixBeforeParse.startsWith("/") || rawSuffixBeforeParse.startsWith("//")) return null;
  for (const segment of rawSuffixBeforeParse.split("/")) {
    let decoded = segment;
    try {
      decoded = decodeURIComponent(segment);
    } catch {
      return null;
    }
    if (decoded === ".." || decoded === "." || decoded.includes("/") || decoded.includes("\\")) {
      return null;
    }
  }
  const parsed = new URL(requestUrl, "http://mend.local");
  if (parsed.pathname !== prefix && !parsed.pathname.startsWith(`${prefix}/`)) {
    return null;
  }
  const suffix = parsed.pathname.slice(prefix.length) || "/";
  try {
    const base = new URL(targetBaseUrl);
    const basePath = base.pathname.replace(/\/+$/, "");
    const target = new URL(`${basePath}${suffix}${parsed.search}`, base.origin);
    if (target.origin !== base.origin) return null;
    if (
      basePath !== "" &&
      target.pathname !== basePath &&
      !target.pathname.startsWith(`${basePath}/`)
    ) {
      return null;
    }
    return target;
  } catch {
    return null;
  }
};

const pipeRawSockets = (a: Duplex, b: Duplex): void => {
  a.on("error", () => {
    if (!b.destroyed) b.destroy();
  });
  b.on("error", () => {
    if (!a.destroyed) a.destroy();
  });
  a.pipe(b);
  b.pipe(a);
};

const isUpgradeRequest = (request: HttpServerRequest.HttpServerRequest): boolean =>
  typeof request.headers["upgrade"] === "string" && request.headers["upgrade"].trim() !== "";

/**
 * Relay an HTTP `Upgrade: mend-git` tunnel on `/api/nodes/channel/git/transport` directly to the
 * local session channel host, preserving 101 Switching Protocols or HTTP refusal responses
 * (including `x-mend-refusal`).
 *
 * On `101`, we take over `clientSocket` directly and destroy it before resolving so
 * `NodeHttpServer`'s `nodeResponse()` skips HTTP writes. On non-101 refusals or errors, we return
 * a normal `HttpServerResponse` and let `NodeHttpServer` assign `socket` and write the HTTP
 * response cleanly.
 */
const relayChannelUpgrade = (
  request: HttpServerRequest.HttpServerRequest,
  targetUrl: URL,
  forwardHeaders: Record<string, string>,
  headerTimeoutMs: number,
): Effect.Effect<HttpServerResponse.HttpServerResponse> =>
  Effect.callback<HttpServerResponse.HttpServerResponse>((resume) => {
    const clientSocket = upgradedSocketOf(request);
    if (clientSocket === null || clientSocket.destroyed) {
      resume(
        Effect.succeed(
          HttpServerResponse.jsonUnsafe(
            { message: "Upgrade socket is not available." },
            { status: 400 },
          ),
        ),
      );
      return Effect.void;
    }

    const isHttps = targetUrl.protocol === "https:";
    const reqFn = isHttps ? httpsRequest : httpRequest;
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const clearTimer = () => {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
    };

    const finish = (response: HttpServerResponse.HttpServerResponse) => {
      if (settled) return;
      settled = true;
      clearTimer();
      resume(Effect.succeed(response));
    };

    const upstreamReq = reqFn({
      protocol: targetUrl.protocol,
      hostname: targetUrl.hostname,
      port: targetUrl.port || (isHttps ? 443 : 80),
      method: "GET",
      path: `${targetUrl.pathname}${targetUrl.search}`,
      headers: {
        ...forwardHeaders,
        connection: "Upgrade",
        upgrade: "mend-git",
      },
    });

    timer = setTimeout(() => {
      upstreamReq.destroy(new Error("upstream upgrade timeout"));
      finish(
        HttpServerResponse.jsonUnsafe(
          { message: "Timed out upgrading session channel tunnel." },
          { status: 504 },
        ),
      );
    }, headerTimeoutMs);

    upstreamReq.once("upgrade", (upstreamRes, upstreamSocket, upstreamHead) => {
      clearTimer();
      const status = upstreamRes.statusCode ?? 101;
      const statusMessage = upstreamRes.statusMessage ?? "Switching Protocols";
      let rawHeaders = "";
      for (let i = 0; i + 1 < upstreamRes.rawHeaders.length; i += 2) {
        const name = upstreamRes.rawHeaders[i] ?? "";
        const val = upstreamRes.rawHeaders[i + 1] ?? "";
        rawHeaders += `${name}: ${val}\r\n`;
      }
      clientSocket.write(`HTTP/1.1 ${String(status)} ${statusMessage}\r\n${rawHeaders}\r\n`);
      if (upstreamHead.length > 0) clientSocket.write(upstreamHead);
      pipeRawSockets(clientSocket, upstreamSocket);

      const done = () => {
        if (!clientSocket.destroyed) clientSocket.destroy();
        if (!upstreamSocket.destroyed) upstreamSocket.destroy();
        finish(HttpServerResponse.empty({ status: 101 }));
      };
      clientSocket.once("close", done);
      upstreamSocket.once("close", done);
    });

    upstreamReq.once("response", (upstreamRes) => {
      clearTimer();
      const headers = new Headers();
      for (const [key, val] of Object.entries(upstreamRes.headers)) {
        if (val === undefined) continue;
        const lower = key.toLowerCase();
        if (lower === "connection" || lower === "transfer-encoding" || lower === "keep-alive") {
          continue;
        }
        headers.set(key, Array.isArray(val) ? val.join(", ") : val);
      }
      const chunks: Array<Buffer> = [];
      let total = 0;
      upstreamRes.on("data", (chunk: Buffer) => {
        if (total < 64 * 1024) {
          chunks.push(chunk.subarray(0, 64 * 1024 - total));
          total += chunk.byteLength;
        }
      });
      upstreamRes.once("end", () => {
        const body = Buffer.concat(chunks);
        headers.set("connection", "close");
        finish(
          HttpServerResponse.fromWeb(
            new Response(body.byteLength > 0 ? body : null, {
              status: upstreamRes.statusCode ?? 502,
              headers,
            }),
          ),
        );
      });
      upstreamRes.once("error", () => {
        finish(
          HttpServerResponse.jsonUnsafe(
            { message: "Session channel upgrade response failed." },
            { status: 502 },
          ),
        );
      });
    });

    upstreamReq.once("error", () => {
      finish(
        HttpServerResponse.jsonUnsafe(
          { message: "Could not reach session channel for upgrade." },
          { status: 502 },
        ),
      );
    });

    const onClientAbort = () => {
      if (!settled) {
        upstreamReq.destroy();
        finish(HttpServerResponse.empty({ status: 499 }));
      }
    };
    clientSocket.once("close", onClientAbort);

    upstreamReq.end();

    return Effect.sync(() => {
      clientSocket.off("close", onClientAbort);
      if (!settled) {
        settled = true;
        clearTimer();
        upstreamReq.destroy();
      }
    });
  });

const streamRelayHttp = (
  request: HttpServerRequest.HttpServerRequest,
  targetUrl: URL,
  forwardHeaders: Record<string, string>,
  headerTimeoutMs: number,
  uploadIdleTimeoutMs: number,
  maxBodyBytes: number,
): Effect.Effect<HttpServerResponse.HttpServerResponse> =>
  Effect.callback<HttpServerResponse.HttpServerResponse>((resume) => {
    const declaredLength = request.headers["content-length"];
    if (declaredLength !== undefined) {
      const parsedLength = Number(declaredLength);
      if (!Number.isFinite(parsedLength) || parsedLength < 0 || !Number.isInteger(parsedLength)) {
        resume(
          Effect.succeed(
            HttpServerResponse.jsonUnsafe(
              { message: "Invalid Content-Length header." },
              { status: 400 },
            ),
          ),
        );
        return Effect.void;
      }
      if (parsedLength > maxBodyBytes) {
        resume(
          Effect.succeed(
            HttpServerResponse.jsonUnsafe(
              { message: `Request body exceeds ${String(maxBodyBytes)} bytes.` },
              { status: 413, headers: { connection: "close" } },
            ),
          ),
        );
        return Effect.void;
      }
    }

    const isHttps = targetUrl.protocol === "https:";
    const reqFn = isHttps ? httpsRequest : httpRequest;
    const clientSocket = upgradedSocketOf(request);
    let settled = false;
    let headerTimer: ReturnType<typeof setTimeout> | null = null;
    let uploadIdleTimer: ReturnType<typeof setTimeout> | null = null;
    let activeUpstreamRes: IncomingMessage | null = null;

    const clearTimers = () => {
      if (headerTimer !== null) {
        clearTimeout(headerTimer);
        headerTimer = null;
      }
      if (uploadIdleTimer !== null) {
        clearTimeout(uploadIdleTimer);
        uploadIdleTimer = null;
      }
    };

    const startHeaderTimer = () => {
      if (settled || headerTimer !== null) return;
      headerTimer = setTimeout(() => {
        headerTimer = null;
        upstreamReq.destroy(new Error("upstream relay header timeout"));
        finish(
          HttpServerResponse.jsonUnsafe(
            { message: "Timed out reaching upstream relay target." },
            { status: 504 },
          ),
        );
      }, headerTimeoutMs);
    };

    const resetUploadIdleTimer = () => {
      if (uploadIdleTimer !== null) clearTimeout(uploadIdleTimer);
      uploadIdleTimer = setTimeout(() => {
        uploadIdleTimer = null;
        upstreamReq.destroy(new Error("relay upload idle timeout"));
        finish(
          HttpServerResponse.jsonUnsafe(
            { message: "Timed out waiting for request body data." },
            { status: 408, headers: { connection: "close" } },
          ),
        );
      }, uploadIdleTimeoutMs);
    };

    const finish = (response: HttpServerResponse.HttpServerResponse) => {
      if (settled) return;
      settled = true;
      clearTimers();
      resume(Effect.succeed(response));
    };

    const upstreamReq = reqFn(
      {
        protocol: targetUrl.protocol,
        hostname: targetUrl.hostname,
        port: targetUrl.port || (isHttps ? 443 : 80),
        method: request.method,
        path: `${targetUrl.pathname}${targetUrl.search}`,
        headers: forwardHeaders,
      },
      (upstreamRes) => {
        clearTimers();
        activeUpstreamRes = upstreamRes;
        const headers = new Headers();
        for (const [key, val] of Object.entries(upstreamRes.headers)) {
          if (val === undefined) continue;
          const lower = key.toLowerCase();
          if (lower === "connection" || lower === "transfer-encoding" || lower === "keep-alive") {
            continue;
          }
          headers.set(key, Array.isArray(val) ? val.join(", ") : val);
        }
        const status = upstreamRes.statusCode ?? 502;
        const hasNoBody =
          request.method === "HEAD" || status === 204 || status === 205 || status === 304;
        if (hasNoBody) {
          upstreamRes.resume();
        }
        // Pause immediately and resume on `pull()` so a fast upstream never buffers unboundedly
        // ahead of a slow downstream reader.
        const body = hasNoBody
          ? null
          : new ReadableStream<Uint8Array>(
              {
                start(ctrl) {
                  upstreamRes.pause();
                  const onData = (chunk: Buffer | string) => {
                    const bytes = Buffer.isBuffer(chunk)
                      ? new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength)
                      : new TextEncoder().encode(chunk);
                    ctrl.enqueue(bytes);
                    if ((ctrl.desiredSize ?? 0) <= 0) {
                      upstreamRes.pause();
                    }
                  };
                  const onEnd = () => {
                    cleanup();
                    ctrl.close();
                  };
                  const onErr = (err: Error) => {
                    cleanup();
                    ctrl.error(err);
                  };
                  const onClientClose = () => {
                    cleanup();
                    upstreamRes.destroy();
                    upstreamReq.destroy();
                  };
                  const cleanup = () => {
                    upstreamRes.off("data", onData);
                    upstreamRes.off("end", onEnd);
                    upstreamRes.off("error", onErr);
                    clientSocket?.off("close", onClientClose);
                  };
                  upstreamRes.on("data", onData);
                  upstreamRes.once("end", onEnd);
                  upstreamRes.once("error", onErr);
                  clientSocket?.once("close", onClientClose);
                },
                pull() {
                  if (!upstreamRes.destroyed) upstreamRes.resume();
                },
                cancel() {
                  upstreamRes.destroy();
                  upstreamReq.destroy();
                },
              },
              new ByteLengthQueuingStrategy({ highWaterMark: 256 * 1024 }),
            );
        finish(
          HttpServerResponse.fromWeb(
            new Response(body, {
              status,
              headers,
            }),
          ),
        );
      },
    );

    upstreamReq.on("error", () => {
      finish(
        HttpServerResponse.jsonUnsafe(
          { message: "Could not reach upstream relay target." },
          { status: 502 },
        ),
      );
    });

    if (request.source instanceof IncomingMessage) {
      if (request.method === "GET" || request.method === "HEAD") {
        startHeaderTimer();
        upstreamReq.end();
      } else {
        const incoming = request.source;
        let uploadedBytes = 0;
        let uploadDone = false;

        const detachUpload = () => {
          incoming.off("data", onData);
          incoming.off("end", onEnd);
          incoming.off("error", onAbort);
          incoming.off("aborted", onAbort);
          upstreamReq.off("drain", onDrain);
        };

        const onDrain = () => {
          if (!uploadDone && !settled && !incoming.destroyed) {
            incoming.resume();
          }
        };

        const onData = (chunk: Buffer | string) => {
          if (settled || uploadDone) return;
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          uploadedBytes += buf.byteLength;
          if (uploadedBytes > maxBodyBytes) {
            uploadDone = true;
            detachUpload();
            incoming.pause();
            upstreamReq.destroy(new Error("relay upload exceeded body budget"));
            finish(
              HttpServerResponse.jsonUnsafe(
                { message: `Request body exceeds ${String(maxBodyBytes)} bytes.` },
                { status: 413, headers: { connection: "close" } },
              ),
            );
            return;
          }
          resetUploadIdleTimer();
          if (!upstreamReq.write(buf)) {
            incoming.pause();
          }
        };

        const onEnd = () => {
          if (uploadDone) return;
          uploadDone = true;
          detachUpload();
          if (uploadIdleTimer !== null) {
            clearTimeout(uploadIdleTimer);
            uploadIdleTimer = null;
          }
          // Start the response-header deadline ONLY once upload completes.
          startHeaderTimer();
          upstreamReq.end();
        };

        const onAbort = () => {
          if (uploadDone) return;
          uploadDone = true;
          detachUpload();
          clearTimers();
          upstreamReq.destroy(new Error("client aborted upload"));
          finish(
            HttpServerResponse.jsonUnsafe(
              { message: "Request body stream aborted." },
              { status: 400 },
            ),
          );
        };

        resetUploadIdleTimer();
        upstreamReq.on("drain", onDrain);
        incoming.on("data", onData);
        incoming.once("end", onEnd);
        incoming.once("error", onAbort);
        incoming.once("aborted", onAbort);
      }
    } else {
      startHeaderTimer();
      upstreamReq.end();
    }

    return Effect.sync(() => {
      if (!settled) {
        settled = true;
        clearTimers();
        upstreamReq.destroy();
        activeUpstreamRes?.destroy();
      }
    });
  });

/**
 * Unauthenticated / node-token-authenticated HTTP pass-through routes to Sealant's node control
 * plane (`ADR 0030`):
 *
 * - `POST /api/nodes/pairings/exchange`: single-use pairing code exchange (4 KiB incremental body
 *   cap, zero service key or caller credentials forwarded).
 * - `GET /api/nodes/images/:digest/manifest` and `GET /api/nodes/images/:digest/archive`:
 *   authenticated OCI image pull proxy forwarding ONLY the node's `Authorization: Bearer` token,
 *   with separate header-setup and per-chunk idle timeouts.
 *
 * Neither route EVER forwards `SealantEnv.serviceKey` — Sealant enforces node token identity
 * directly.
 */
export const NodeTransportRoutes = HttpRouter.use((router) =>
  Effect.gen(function* () {
    const sealant = yield* SealantEnv;
    const baseUrl = stripTrailingSlash(sealant.baseUrl);

    yield* router.add("POST", "/api/nodes/pairings/exchange", (request) =>
      Effect.gen(function* () {
        const timing = yield* NodeTransportTiming;
        const body = yield* readBoundedBody(request, NODE_EXCHANGE_MAX_BODY_BYTES);
        if (body === "too-large") {
          return HttpServerResponse.jsonUnsafe(
            { message: `Pairing exchange payload exceeds ${NODE_EXCHANGE_MAX_BODY_BYTES} bytes.` },
            { status: 413, headers: { connection: "close" } },
          );
        }
        if (body === "read-error") {
          return HttpServerResponse.jsonUnsafe(
            { message: "Invalid pairing exchange request body." },
            { status: 400 },
          );
        }

        const upstream = yield* Effect.tryPromise({
          try: () =>
            fetch(`${baseUrl}/v1/nodes/pairings/exchange`, {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: Buffer.from(body),
              signal: AbortSignal.timeout(timing.exchangeTimeoutMs),
            }),
          catch: (cause) => cause,
        }).pipe(Effect.result);

        if (Result.isFailure(upstream)) {
          return HttpServerResponse.jsonUnsafe(
            { message: "Could not reach Sealant pairing exchange endpoint." },
            { status: 502 },
          );
        }

        const responseBytes = yield* Effect.tryPromise({
          try: async () => new Uint8Array(await upstream.success.arrayBuffer()),
          catch: (cause) => cause,
        }).pipe(Effect.result);

        if (Result.isFailure(responseBytes)) {
          return HttpServerResponse.jsonUnsafe(
            { message: "Could not read Sealant pairing exchange response." },
            { status: 502 },
          );
        }

        const contentType =
          upstream.success.headers.get("content-type") ?? "application/json; charset=utf-8";
        return HttpServerResponse.uint8Array(responseBytes.success, {
          status: upstream.success.status,
          contentType,
          headers: { "cache-control": "no-store" },
        });
      }),
    );

    const registerImageRoute = (kind: "manifest" | "archive") =>
      router.add("GET", `/api/nodes/images/:digest/${kind}`, (request) =>
        Effect.gen(function* () {
          const timing = yield* NodeTransportTiming;
          const authorization = bearerAuthorizationOf(request.headers["authorization"]);
          if (authorization === null) {
            return HttpServerResponse.jsonUnsafe(
              { message: "Node bearer token required." },
              { status: 401 },
            );
          }

          const url = new URL(request.url, "http://mend.local");
          const parts = url.pathname.split("/");
          // /api/nodes/images/<digest>/<kind>
          const rawDigest = parts[4];
          const digest = rawDigest === undefined ? "" : decodeURIComponent(rawDigest);
          if (!NODE_IMAGE_DIGEST_RE.test(digest)) {
            return HttpServerResponse.jsonUnsafe(
              { message: "Image digest must be sha256:<64 lowercase hex characters>." },
              { status: 400 },
            );
          }

          const controller = new AbortController();
          const headerTimer = setTimeout(() => {
            controller.abort(new Error(`image ${kind} header timeout`));
          }, timing.imageHeaderTimeoutMs);

          const upstream = yield* Effect.tryPromise({
            try: () =>
              fetch(`${baseUrl}/v1/nodes/images/${encodeURIComponent(digest)}/${kind}`, {
                method: "GET",
                headers: { authorization },
                signal: controller.signal,
              }),
            catch: (cause) => cause,
          }).pipe(Effect.ensuring(Effect.sync(() => clearTimeout(headerTimer))), Effect.result);

          if (Result.isFailure(upstream)) {
            return HttpServerResponse.jsonUnsafe(
              { message: "Could not reach Sealant image proxy." },
              { status: 502 },
            );
          }

          const res = upstream.success;
          const headers = new Headers();
          const contentType = res.headers.get("content-type");
          if (contentType !== null) headers.set("content-type", contentType);
          const contentLength = res.headers.get("content-length");
          if (contentLength !== null) headers.set("content-length", contentLength);
          headers.set("cache-control", "private, no-store");
          headers.set("x-content-type-options", "nosniff");

          const body =
            res.body === null
              ? null
              : withIdleStreamTimeout(
                  res.body,
                  controller,
                  timing.imageIdleTimeoutMs,
                  upgradedSocketOf(request),
                );

          return HttpServerResponse.fromWeb(
            new Response(body, {
              status: res.status,
              headers,
            }),
          );
        }),
      );

    yield* registerImageRoute("manifest");
    yield* registerImageRoute("archive");

    // -------------------------------------------------------------------------
    // Paired-node single-box session-channel & presigned object-store relays
    // -------------------------------------------------------------------------
    const handleChannelRelay = (request: HttpServerRequest.HttpServerRequest) =>
      Effect.gen(function* () {
        if (!CHANNEL_METHODS.has(request.method)) {
          return HttpServerResponse.empty({ status: 405 });
        }
        const targets = yield* NodeRelayTargets;
        const timing = yield* NodeTransportTiming;
        if (targets.sessionChannelBaseUrl === null) {
          return HttpServerResponse.jsonUnsafe(
            { message: "Session channel relay is not configured on this server." },
            { status: 503 },
          );
        }
        const target = resolveScopedTarget(
          request.url,
          CHANNEL_PREFIX,
          targets.sessionChannelBaseUrl,
        );
        if (target === null) {
          return HttpServerResponse.jsonUnsafe({ message: "Invalid relay path." }, { status: 400 });
        }
        const headers: Record<string, string> = {};
        for (const [k, v] of Object.entries(request.headers)) {
          if (v === undefined) continue;
          const lower = k.toLowerCase();
          if (ALLOWED_CHANNEL_HEADERS.has(lower) || lower.startsWith("x-mend-")) {
            headers[lower] = v;
          }
        }
        const upgradeHeader = request.headers["upgrade"]?.trim().toLowerCase();
        if (request.method === "GET" && upgradeHeader === "mend-git") {
          const basePath = new URL(targets.sessionChannelBaseUrl).pathname.replace(/\/+$/, "");
          const expectedGitPath = `${basePath}/git/transport`;
          if (target.pathname !== expectedGitPath || target.search !== "") {
            return HttpServerResponse.jsonUnsafe(
              {
                message:
                  "Git tunnel upgrade is only permitted on /api/nodes/channel/git/transport.",
              },
              { status: 400, headers: { connection: "close" } },
            );
          }
          return yield* relayChannelUpgrade(request, target, headers, timing.imageHeaderTimeoutMs);
        }
        if (isUpgradeRequest(request)) {
          return HttpServerResponse.jsonUnsafe(
            { message: "Unsupported Upgrade protocol on session channel relay." },
            { status: 400, headers: { connection: "close" } },
          );
        }
        return yield* streamRelayHttp(
          request,
          target,
          headers,
          timing.imageHeaderTimeoutMs,
          timing.relayUploadIdleTimeoutMs,
          targets.maxBodyBytes ?? DEFAULT_RELAY_MAX_BODY_BYTES,
        );
      });

    const handleStorageRelay = (request: HttpServerRequest.HttpServerRequest) =>
      Effect.gen(function* () {
        if (!STORAGE_METHODS.has(request.method)) {
          return HttpServerResponse.empty({ status: 405 });
        }
        const targets = yield* NodeRelayTargets;
        const timing = yield* NodeTransportTiming;
        if (targets.storageBaseUrl === null || targets.storageHostHeader === null) {
          return HttpServerResponse.jsonUnsafe(
            { message: "Object storage relay is not configured on this server." },
            { status: 503 },
          );
        }
        const parsed = new URL(request.url, "http://mend.local");
        // Strictly allow only AWS SigV4 presigned requests (cryptographically verified by S3/Garage).
        if (!parsed.searchParams.has("X-Amz-Signature")) {
          return HttpServerResponse.jsonUnsafe(
            { message: "Presigned object signature required." },
            { status: 403 },
          );
        }
        const target = resolveScopedTarget(request.url, STORAGE_PREFIX, targets.storageBaseUrl);
        if (target === null) {
          return HttpServerResponse.jsonUnsafe({ message: "Invalid relay path." }, { status: 400 });
        }
        const headers: Record<string, string> = {
          host: targets.storageHostHeader,
        };
        for (const [k, v] of Object.entries(request.headers)) {
          if (v === undefined) continue;
          const lower = k.toLowerCase();
          if (isAllowedStorageHeader(lower)) {
            headers[lower] = v;
          }
        }
        return yield* streamRelayHttp(
          request,
          target,
          headers,
          timing.imageHeaderTimeoutMs,
          timing.relayUploadIdleTimeoutMs,
          targets.maxBodyBytes ?? DEFAULT_RELAY_MAX_BODY_BYTES,
        );
      });

    yield* router.add("*", "/api/nodes/channel/*", handleChannelRelay);
    yield* router.add("*", "/api/nodes/storage/*", handleStorageRelay);
  }),
).pipe(Layer.satisfiesSuccessType<never>(), Layer.satisfiesErrorType<never>());

/**
 * Authenticated WebSocket proxy for `GET /api/nodes/connect` -> Sealant's `/v1/nodes/connect`.
 * Mounted inside `WebSocketRoutes` under `upgradeRequired`. Forwards ONLY the node's
 * `Authorization: Bearer` header and `Sec-WebSocket-Protocol: sealant.node.v1` (NEVER
 * `SealantEnv.serviceKey`), preserves close codes (including `4001` revocation and `1012`
 * replacement), enforces the 4 MiB + 8B protocol frame cap, monitors downstream ping/pong
 * liveness so sleeping laptops go offline promptly, and bounds downstream buffered bytes.
 */
export const NodeWsProxyRoutes = HttpRouter.use((router) =>
  Effect.gen(function* () {
    const sealant = yield* SealantEnv;
    const upstreamWsUrl = sealantWsUrlFor(sealant.baseUrl, "/v1/nodes/connect");

    yield* router.add("GET", "/api/nodes/connect", (request) =>
      Effect.gen(function* () {
        const timing = yield* NodeTransportTiming;
        const authorization = bearerAuthorizationOf(request.headers["authorization"]);
        if (authorization === null) {
          return HttpServerResponse.jsonUnsafe(
            { message: "Node bearer token required." },
            { status: 401 },
          );
        }

        if (!hasNodeWsSubprotocol(request.headers["sec-websocket-protocol"])) {
          return HttpServerResponse.jsonUnsafe(
            { message: `WebSocket subprotocol ${NODE_WS_SUBPROTOCOL} is required.` },
            { status: 400 },
          );
        }

        const tcp = upgradedSocketOf(request);
        const dialed = yield* dialUpstreamNodeWs(
          upstreamWsUrl,
          authorization,
          timing.handshakeTimeoutMs,
        );
        if (!dialed.ok) {
          return HttpServerResponse.text(dialed.message, { status: dialed.status });
        }

        const upstream = dialed.ws;
        const onConnectWakeup = yield* NodeConnectWakeup;
        onConnectWakeup();

        yield* Effect.scoped(
          Effect.gen(function* () {
            yield* Effect.addFinalizer(() =>
              Effect.sync(() => {
                if (
                  upstream.readyState === WebSocket.OPEN ||
                  upstream.readyState === WebSocket.CONNECTING
                ) {
                  upstream.close(1001, "proxy closed");
                }
              }),
            );

            // Ordered FIFO queue from upstream Sealant WS to the client Effect Socket.
            // `queuedBytes` tracks buffered frame bytes across BOTH `fromUpstream` and
            // `pendingOverflow` so bursts cannot bypass the byte budget inside the 256-entry FIFO.
            const fromUpstream = yield* Queue.bounded<UpstreamEvent>(UPSTREAM_QUEUE_CAPACITY);
            const hardQueueBytes = Math.max(
              timing.downstreamMaxBufferedBytes * 2,
              NODE_WS_MAX_FRAME_BYTES * 2,
            );
            let upstreamEnded = false;
            let scopeClosed = false;
            let downstreamBackpressured = false;
            const pendingOverflow: Array<UpstreamEvent> = [];
            let queuedBytes = 0;
            let pumpingOverflow = false;
            let drainImmediate: ReturnType<typeof setImmediate> | null = null;
            let drainTimeout: ReturnType<typeof setTimeout> | null = null;

            const clearDrainTimers = () => {
              if (drainImmediate !== null) {
                clearImmediate(drainImmediate);
                drainImmediate = null;
              }
              if (drainTimeout !== null) {
                clearTimeout(drainTimeout);
                drainTimeout = null;
              }
            };

            const maybeResumeUpstream = () => {
              if (
                !scopeClosed &&
                !downstreamBackpressured &&
                pendingOverflow.length === 0 &&
                queuedBytes < timing.downstreamHighWaterBytes &&
                upstream.readyState === WebSocket.OPEN
              ) {
                upstream.resume();
              }
            };

            const scheduleOverflowDrain = () => {
              if (scopeClosed) return;
              drainImmediate = setImmediate(() => {
                drainImmediate = null;
                if (scopeClosed) return;
                while (pendingOverflow.length > 0) {
                  const head = pendingOverflow[0];
                  if (head === undefined) break;
                  if (!Queue.offerUnsafe(fromUpstream, head)) {
                    drainTimeout = setTimeout(() => {
                      drainTimeout = null;
                      scheduleOverflowDrain();
                    }, 5);
                    return;
                  }
                  pendingOverflow.shift();
                }
                pumpingOverflow = false;
                maybeResumeUpstream();
              });
            };

            const pushToQueue = (event: UpstreamEvent) => {
              if (scopeClosed) return;
              if (event._tag === "frame") queuedBytes += event.bytes;
              if (
                !downstreamBackpressured &&
                pendingOverflow.length === 0 &&
                Queue.offerUnsafe(fromUpstream, event)
              ) {
                if (
                  queuedBytes >= timing.downstreamHighWaterBytes &&
                  upstream.readyState === WebSocket.OPEN
                ) {
                  upstream.pause();
                }
                if (queuedBytes > hardQueueBytes) {
                  upstreamEnded = true;
                  upstream.close(1008, "downstream buffer exceeded");
                  if (tcp !== null && !tcp.destroyed) tcp.destroy();
                }
                return;
              }
              pendingOverflow.push(event);
              if (
                (pendingOverflow.length >= UPSTREAM_QUEUE_CAPACITY ||
                  queuedBytes >= timing.downstreamHighWaterBytes ||
                  downstreamBackpressured) &&
                upstream.readyState === WebSocket.OPEN
              ) {
                upstream.pause();
              }
              if (queuedBytes > hardQueueBytes) {
                upstreamEnded = true;
                upstream.close(1008, "downstream buffer exceeded");
                if (tcp !== null && !tcp.destroyed) tcp.destroy();
                return;
              }
              if (!pumpingOverflow) {
                pumpingOverflow = true;
                scheduleOverflowDrain();
              }
            };

            const onMessage = (raw: Buffer | ArrayBuffer | Array<Buffer>, isBinary: boolean) => {
              if (upstreamEnded) return;
              const buf = Buffer.isBuffer(raw)
                ? raw
                : Array.isArray(raw)
                  ? Buffer.concat(raw)
                  : Buffer.from(raw);
              pushToQueue({
                _tag: "frame",
                data: isBinary
                  ? new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength)
                  : buf.toString("utf8"),
                bytes: buf.byteLength,
              });
            };

            const onClose = (code: number, reason: Buffer) => {
              if (upstreamEnded) return;
              upstreamEnded = true;
              pushToQueue({
                _tag: "close",
                code: normalizeProxyCloseCode(code),
                reason: reason.toString("utf8").slice(0, 120),
              });
            };

            const onError = () => {
              if (upstreamEnded) return;
              upstreamEnded = true;
              pushToQueue({ _tag: "close", code: 1011, reason: "upstream node hub error" });
            };

            upstream.on("message", onMessage);
            upstream.on("close", onClose);
            upstream.on("error", onError);
            yield* Effect.addFinalizer(() =>
              Effect.sync(() => {
                scopeClosed = true;
                clearDrainTimers();
                upstream.off("message", onMessage);
                upstream.off("close", onClose);
                upstream.off("error", onError);
              }),
            );

            // Track any inbound byte from the downstream node (frames and RFC 6455 pongs alike).
            let heardFromClient = false;
            const onClientData = () => {
              heardFromClient = true;
            };
            if (tcp !== null) {
              tcp.on("data", onClientData);
              yield* Effect.addFinalizer(() =>
                Effect.sync(() => void tcp.off("data", onClientData)),
              );
            }

            const socket = yield* request.upgrade;
            const { write } = yield* socket.writer;
            const { pull } = yield* socket.reader;
            yield* requestOpened(101);

            const closeBoth = (code: number, reason: string) =>
              Effect.gen(function* () {
                if (
                  upstream.readyState === WebSocket.OPEN ||
                  upstream.readyState === WebSocket.CONNECTING
                ) {
                  upstream.close(code, reason);
                }
                yield* write(new Socket.CloseEvent(code, reason)).pipe(
                  Effect.ignore({
                    log: "Debug",
                    message: "node ws proxy: client close write failed; skipped",
                  }),
                );
                if (tcp !== null && !tcp.destroyed) tcp.destroy();
              });

            const upstreamToClient = yield* Effect.forkScoped(
              Effect.gen(function* () {
                for (;;) {
                  const event = yield* Queue.take(fromUpstream);
                  if (event._tag === "close") {
                    yield* write(new Socket.CloseEvent(event.code, event.reason)).pipe(
                      Effect.ignore({
                        log: "Debug",
                        message: "node ws proxy: client close write failed; skipped",
                      }),
                    );
                    return;
                  }
                  queuedBytes = Math.max(0, queuedBytes - event.bytes);
                  maybeResumeUpstream();
                  if (tcp !== null && tcp.writableLength > timing.downstreamHighWaterBytes) {
                    downstreamBackpressured = true;
                    if (upstream.readyState === WebSocket.OPEN) upstream.pause();
                    const drained = yield* awaitDownstreamDrain(
                      tcp,
                      timing.downstreamHighWaterBytes,
                      timing.downstreamMaxBufferedBytes,
                      timing.downstreamStallTimeoutMs,
                    );
                    if (drained === "stalled") {
                      yield* closeBoth(1001, "downstream client stalled");
                      return;
                    }
                    downstreamBackpressured = false;
                    maybeResumeUpstream();
                  }
                  yield* write(event.data);
                }
              }).pipe(
                Effect.ignore({
                  log: "Debug",
                  message: "node ws proxy: upstream-to-client pump ended",
                }),
              ),
            );

            const clientToUpstream = yield* Effect.forkScoped(
              Effect.gen(function* () {
                for (;;) {
                  const pulled = yield* pull;
                  for (const frame of pulled) {
                    const frameBytes =
                      typeof frame === "string"
                        ? Buffer.byteLength(frame, "utf8")
                        : frame.byteLength;
                    if (frameBytes > NODE_WS_MAX_FRAME_BYTES) {
                      yield* closeBoth(1009, "frame exceeds 4 MiB limit");
                      return;
                    }
                    if (upstream.readyState !== WebSocket.OPEN) return;
                    if (upstream.bufferedAmount > UPSTREAM_BACKPRESSURE_HIGH_WATER) {
                      yield* Effect.sleep("10 millis");
                    }
                    yield* Effect.callback<void, Error>((resume) => {
                      upstream.send(frame, (err) => {
                        if (err !== undefined && err !== null) resume(Effect.fail(err));
                        else resume(Effect.void);
                      });
                    });
                  }
                }
              }).pipe(
                Effect.catch((error) => {
                  const closeCode =
                    error instanceof Socket.SocketError && error.reason._tag === "SocketCloseError"
                      ? normalizeProxyCloseCode(error.reason.code)
                      : 1000;
                  return Effect.sync(() => {
                    if (upstream.readyState === WebSocket.OPEN) {
                      upstream.close(closeCode, "node disconnected");
                    }
                  });
                }),
                Effect.ignore({
                  log: "Debug",
                  message: "node ws proxy: client-to-upstream pump ended",
                }),
              ),
            );

            const downstreamLiveness = yield* Effect.forkScoped(
              tcp === null
                ? Effect.never
                : Effect.gen(function* () {
                    for (let missed = 0; missed < timing.wsMaxMissedPings; ) {
                      yield* Effect.sleep(`${timing.wsPingEveryMs} millis`);
                      if (heardFromClient) {
                        heardFromClient = false;
                        missed = 0;
                      } else {
                        missed += 1;
                        if (missed >= timing.wsMaxMissedPings) break;
                      }
                      if (!tcp.destroyed && tcp.writable) {
                        tcp.write(WS_PING_FRAME);
                      } else {
                        break;
                      }
                    }
                    yield* closeBoth(1001, "node stopped answering");
                  }),
            );

            // End when either pump finishes or the downstream node misses its liveness pings.
            yield* Effect.raceFirst(
              Effect.raceFirst(Fiber.join(upstreamToClient), Fiber.join(clientToUpstream)),
              Fiber.join(downstreamLiveness),
            );
          }),
        );

        return HttpServerResponse.empty({ status: 101 });
      }),
    );
  }),
).pipe(Layer.satisfiesSuccessType<never>(), Layer.satisfiesErrorType<never>());
