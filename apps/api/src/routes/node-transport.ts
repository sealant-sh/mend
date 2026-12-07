import { requestOpened } from "@mend/network/http-observation";
import { SealantEnv } from "@mend/sealant";
import { Effect, Fiber, Layer, Queue, Result } from "effect";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import { Socket } from "effect/socket";
import { WebSocket } from "ws";

/** Pairing code exchange body cap (ADR 0030): a tiny JSON payload carrying the single-use code. */
export const NODE_EXCHANGE_MAX_BODY_BYTES = 4096;

/** Strict OCI image digest format accepted by the node image pull proxy. */
export const NODE_IMAGE_DIGEST_RE = /^sha256:[a-f0-9]{64}$/;

/** Required WebSocket subprotocol negotiated by `mend node up` and Sealant's `NodeWssHub`. */
export const NODE_WS_SUBPROTOCOL = "sealant.node.v1";

const UPSTREAM_HANDSHAKE_TIMEOUT_MS = 10_000;
const UPSTREAM_EXCHANGE_TIMEOUT_MS = 15_000;
const UPSTREAM_IMAGE_TIMEOUT_MS = 60_000;
const UPSTREAM_QUEUE_CAPACITY = 256;
const UPSTREAM_BACKPRESSURE_HIGH_WATER = 1024 * 1024;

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

type UpstreamEvent =
  | { readonly _tag: "frame"; readonly data: string | Uint8Array }
  | { readonly _tag: "close"; readonly code: number; readonly reason: string };

type DialUpstreamResult =
  | { readonly ok: true; readonly ws: WebSocket }
  | { readonly ok: false; readonly status: number; readonly message: string };

const dialUpstreamNodeWs = (
  url: string,
  authorization: string,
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
      handshakeTimeout: UPSTREAM_HANDSHAKE_TIMEOUT_MS,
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
    const bytes = yield* request.arrayBuffer.pipe(
      Effect.map((buf) => new Uint8Array(buf)),
      Effect.catch(() => Effect.succeed("read-error" as const)),
    );
    if (bytes === "read-error") return "read-error" as const;
    if (bytes.byteLength > maxBytes) return "too-large" as const;
    return bytes;
  });

/**
 * Unauthenticated / node-token-authenticated HTTP pass-through routes to Sealant's node control
 * plane (`ADR 0030`):
 *
 * - `POST /api/nodes/pairings/exchange`: single-use pairing code exchange (4 KiB body cap, zero
 *   service key or caller credentials forwarded).
 * - `GET /api/nodes/images/:digest/manifest` and `GET /api/nodes/images/:digest/archive`:
 *   authenticated OCI image pull proxy forwarding ONLY the node's `Authorization: Bearer` token.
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
        const body = yield* readBoundedBody(request, NODE_EXCHANGE_MAX_BODY_BYTES);
        if (body === "too-large") {
          return HttpServerResponse.jsonUnsafe(
            { message: `Pairing exchange payload exceeds ${NODE_EXCHANGE_MAX_BODY_BYTES} bytes.` },
            { status: 413 },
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
              signal: AbortSignal.timeout(UPSTREAM_EXCHANGE_TIMEOUT_MS),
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

          const upstream = yield* Effect.tryPromise({
            try: () =>
              fetch(`${baseUrl}/v1/nodes/images/${encodeURIComponent(digest)}/${kind}`, {
                method: "GET",
                headers: { authorization },
                signal: AbortSignal.timeout(UPSTREAM_IMAGE_TIMEOUT_MS),
              }),
            catch: (cause) => cause,
          }).pipe(Effect.result);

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

          return HttpServerResponse.fromWeb(
            new Response(res.body, {
              status: res.status,
              headers,
            }),
          );
        }),
      );

    yield* registerImageRoute("manifest");
    yield* registerImageRoute("archive");
  }),
).pipe(Layer.satisfiesSuccessType<never>(), Layer.satisfiesErrorType<never>());

/**
 * Authenticated WebSocket proxy for `GET /api/nodes/connect` -> Sealant's `/v1/nodes/connect`.
 * Mounted inside `WebSocketRoutes` under `upgradeRequired`. Forwards ONLY the node's
 * `Authorization: Bearer` header and `Sec-WebSocket-Protocol: sealant.node.v1` (NEVER
 * `SealantEnv.serviceKey`), preserves close codes (including `4001` revocation and `1012`
 * replacement), and drains queued upstream frames in order before closing.
 */
export const NodeWsProxyRoutes = HttpRouter.use((router) =>
  Effect.gen(function* () {
    const sealant = yield* SealantEnv;
    const upstreamWsUrl = sealantWsUrlFor(sealant.baseUrl, "/v1/nodes/connect");

    yield* router.add("GET", "/api/nodes/connect", (request) =>
      Effect.gen(function* () {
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

        const dialed = yield* dialUpstreamNodeWs(upstreamWsUrl, authorization);
        if (!dialed.ok) {
          return HttpServerResponse.text(dialed.message, { status: dialed.status });
        }

        const upstream = dialed.ws;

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
            const fromUpstream = yield* Queue.bounded<UpstreamEvent>(UPSTREAM_QUEUE_CAPACITY);
            let upstreamEnded = false;
            let scopeClosed = false;
            const pendingOverflow: Array<UpstreamEvent> = [];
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
                if (!scopeClosed && upstream.readyState === WebSocket.OPEN) {
                  upstream.resume();
                }
              });
            };

            const pushToQueue = (event: UpstreamEvent) => {
              if (scopeClosed) return;
              if (pendingOverflow.length === 0 && Queue.offerUnsafe(fromUpstream, event)) {
                return;
              }
              pendingOverflow.push(event);
              if (
                pendingOverflow.length >= UPSTREAM_QUEUE_CAPACITY &&
                upstream.readyState === WebSocket.OPEN
              ) {
                upstream.pause();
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

            const socket = yield* request.upgrade;
            const { write } = yield* socket.writer;
            const { pull } = yield* socket.reader;
            yield* requestOpened(101);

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

            // End when either direction finishes; the scope finalizer cleans up the other.
            yield* Effect.raceFirst(Fiber.join(upstreamToClient), Fiber.join(clientToUpstream));
          }),
        );

        return HttpServerResponse.empty({ status: 101 });
      }),
    );
  }),
).pipe(Layer.satisfiesSuccessType<never>(), Layer.satisfiesErrorType<never>());
