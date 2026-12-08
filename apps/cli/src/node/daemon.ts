import type { Duplex } from "node:stream";

import { Deferred, Duration, Effect, Exit, FiberSet, Redacted, Schema, Scope } from "effect";

import { redactNodeSecret, type StoredNodeConfig } from "./config.ts";
import { type DockerNodeRuntime, NodeRuntimeError } from "./docker-runtime.ts";
import { createLocalTicketRegistry } from "./loopback-grants.ts";
import { scopedNodeLoopbackServer } from "./loopback-server.ts";
import {
  decodeJsonPayload,
  decodeNodeFrame,
  encodeJsonPayload,
  encodeNodeFrame,
  NODE_MAX_FRAME_PAYLOAD_BYTES,
  NODE_MAX_WS_FRAME_BYTES,
  NODE_WS_CLOSE_REPLACED,
  NODE_WS_CLOSE_REVOKED,
  NODE_WS_SUBPROTOCOL,
  NodeControlOpenPayload,
  type NodeEventPayload,
  NodeForwardOpenPayload,
  type NodeFrame,
  NodeLocalTicketGrantParams,
  NodeLocalTicketRenewParams,
  NodeLocalTicketRevokeParams,
  NodeRpcRequestPayload,
  nodeWsUrlFor,
} from "./protocol.ts";
import {
  createNodeWebSocket,
  type NodeWsDialOptions,
  type NodeWsSocket,
  WS_READY_STATE_CONNECTING,
  WS_READY_STATE_OPEN,
} from "./ws-client.ts";

const STREAM_CHUNK_BYTES = 64 * 1024;
const MAX_PENDING_STREAM_BYTES = 2 * 1024 * 1024;
const WS_SEND_HIGH_WATER_BYTES = 1024 * 1024;

export interface NodeDaemonTiming {
  readonly handshakeTimeoutMs: number;
  readonly heartbeatIntervalMs: number;
  readonly initialBackoffMs: number;
  readonly maxBackoffMs: number;
  readonly healthyResetMs: number;
  readonly replacedHoldOffMs: number;
  readonly maxReplacedRetries: number;
}

export const DEFAULT_NODE_DAEMON_TIMING: NodeDaemonTiming = {
  handshakeTimeoutMs: 15_000,
  heartbeatIntervalMs: 20_000,
  initialBackoffMs: 1_000,
  maxBackoffMs: 30_000,
  healthyResetMs: 15_000,
  replacedHoldOffMs: 5_000,
  maxReplacedRetries: 3,
};

export interface NodeDaemonOptions {
  readonly config: StoredNodeConfig;
  readonly runtime: DockerNodeRuntime;
  /** Optional scoped state dir (`<stateDir>/n-<hash>`) enabling the `127.0.0.1` loopback server. */
  readonly loopbackStateDir?: string;
  readonly timing?: Partial<NodeDaemonTiming>;
  readonly log?: (line: string) => void;
  readonly logError?: (line: string) => void;
  /** Optional hook called after each connection opens (useful for tests/readiness). */
  readonly onConnected?: () => void;
  /** Optional custom WebSocket constructor for unit tests. */
  readonly createWebSocket?: (
    url: string,
    protocols: ReadonlyArray<string>,
    options: NodeWsDialOptions,
  ) => NodeWsSocket;
}

export type NodeDaemonOutcome =
  | { readonly outcome: "stopped" }
  | { readonly outcome: "revoked"; readonly code: number; readonly reason: string }
  | { readonly outcome: "replaced"; readonly code: number; readonly reason: string };

type ConnectOnceOutcome =
  | { readonly _tag: "revoked"; readonly code: number; readonly reason: string }
  | {
      readonly _tag: "replaced";
      readonly code: number;
      readonly reason: string;
      readonly connectedMs: number;
    }
  | {
      readonly _tag: "disconnected";
      readonly code: number;
      readonly reason: string;
      readonly connectedMs: number;
    };

interface ActiveLocalStream {
  readonly streamId: number;
  readonly kind: "control" | "forward";
  readonly scope: Scope.Closeable;
  socket: Duplex | null;
  pendingWrites: Array<Uint8Array>;
  pendingBytes: number;
  peerClosed: boolean;
  closed: boolean;
}

const toUint8Array = (raw: Buffer | ArrayBuffer | Array<Buffer>): Uint8Array => {
  if (Buffer.isBuffer(raw)) return new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
  if (Array.isArray(raw)) {
    const merged = Buffer.concat(raw);
    return new Uint8Array(merged.buffer, merged.byteOffset, merged.byteLength);
  }
  return new Uint8Array(raw);
};

const sendWsFrame = (ws: NodeWsSocket, frame: NodeFrame): Promise<boolean> =>
  new Promise((resolve) => {
    if (ws.readyState !== WS_READY_STATE_OPEN) {
      resolve(false);
      return;
    }
    let bytes: Uint8Array;
    try {
      bytes = encodeNodeFrame(frame);
    } catch {
      resolve(false);
      return;
    }
    try {
      ws.send(bytes, { binary: true }, (err) => {
        resolve(err === undefined || err === null);
      });
    } catch {
      resolve(false);
    }
  });

const decodeRpcRequest = Schema.decodeUnknownOption(NodeRpcRequestPayload);
const decodeLocalTicketGrant = Schema.decodeUnknownOption(NodeLocalTicketGrantParams);
const decodeLocalTicketRenew = Schema.decodeUnknownOption(NodeLocalTicketRenewParams);
const decodeLocalTicketRevoke = Schema.decodeUnknownOption(NodeLocalTicketRevokeParams);
const decodeControlOpen = Schema.decodeUnknownOption(NodeControlOpenPayload);
const decodeForwardOpen = Schema.decodeUnknownOption(NodeForwardOpenPayload);

const runOneConnection = (
  options: NodeDaemonOptions,
  timing: NodeDaemonTiming,
): Effect.Effect<ConnectOnceOutcome> =>
  Effect.scoped(
    Effect.gen(function* () {
      const wsUrl = nodeWsUrlFor(options.config.serverUrl, "/api/nodes/connect");
      const tokenValue = Redacted.value(options.config.nodeToken);
      const safeLog = (line: string) => options.log?.(redactNodeSecret(line, tokenValue));
      const safeErr = (line: string) => options.logError?.(redactNodeSecret(line, tokenValue));
      const wsFactory = options.createWebSocket ?? createNodeWebSocket;

      const dialed = yield* Effect.callback<
        | { readonly ok: true; readonly ws: NodeWsSocket }
        | {
            readonly ok: false;
            readonly revoked: boolean;
            readonly code: number;
            readonly reason: string;
          }
      >((resume) => {
        let settled = false;
        const finish = (
          result:
            | { readonly ok: true; readonly ws: NodeWsSocket }
            | {
                readonly ok: false;
                readonly revoked: boolean;
                readonly code: number;
                readonly reason: string;
              },
        ) => {
          if (settled) return;
          settled = true;
          resume(Effect.succeed(result));
        };

        const ws = wsFactory(wsUrl, [NODE_WS_SUBPROTOCOL], {
          headers: { authorization: `Bearer ${tokenValue}` },
          handshakeTimeout: timing.handshakeTimeoutMs,
          maxPayload: NODE_MAX_WS_FRAME_BYTES,
        });

        ws.once("open", () => {
          if (ws.protocol !== NODE_WS_SUBPROTOCOL) {
            ws.close(1002, "unexpected subprotocol");
            finish({
              ok: false,
              revoked: false,
              code: 1002,
              reason: `Server did not negotiate ${NODE_WS_SUBPROTOCOL}.`,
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
            if (bytes < 2048) {
              chunks.push(chunk.subarray(0, 2048 - bytes));
              bytes += chunk.length;
            }
          });
          res.on("end", () => {
            const body = Buffer.concat(chunks).toString("utf8").trim();
            finish({
              ok: false,
              revoked: status === 401 || status === 403,
              code: status,
              reason: body.length > 0 ? body : `Handshake refused (HTTP ${status}).`,
            });
          });
          res.on("error", () => {
            finish({
              ok: false,
              revoked: status === 401 || status === 403,
              code: status,
              reason: `Handshake refused (HTTP ${status}).`,
            });
          });
        });

        ws.once("error", (error) => {
          finish({
            ok: false,
            revoked: false,
            code: 1006,
            reason: error.message,
          });
        });

        return Effect.sync(() => {
          if (!settled) {
            settled = true;
            ws.terminate();
          }
        });
      });

      if (!dialed.ok) {
        if (dialed.revoked) {
          return {
            _tag: "revoked",
            code: dialed.code,
            reason: dialed.reason,
          } satisfies ConnectOnceOutcome;
        }
        return {
          _tag: "disconnected",
          code: dialed.code,
          reason: dialed.reason,
          connectedMs: 0,
        } satisfies ConnectOnceOutcome;
      }

      const ws = dialed.ws;
      const connectedAt = Date.now();
      const closedDeferred = yield* Deferred.make<{
        readonly code: number;
        readonly reason: string;
      }>();
      const fibers = yield* FiberSet.make<void, never>();
      const runFiber = yield* FiberSet.runtime(fibers)();
      const activeStreams = new Map<number, ActiveLocalStream>();
      let connectionClosed = false;

      const closeLocalStream = (entry: ActiveLocalStream, notifyPeer: boolean): void => {
        if (entry.closed) return;
        entry.closed = true;
        activeStreams.delete(entry.streamId);
        entry.pendingWrites = [];
        entry.pendingBytes = 0;
        const sock = entry.socket;
        entry.socket = null;
        if (sock !== null && !sock.destroyed) {
          sock.destroy();
        }
        runFiber(
          Scope.close(entry.scope, Exit.void).pipe(
            Effect.ignore({
              log: "Debug",
              message: "mend node: stream scope close failed",
            }),
          ),
        );
        if (notifyPeer && !connectionClosed && ws.readyState === WS_READY_STATE_OPEN) {
          const closeKind = entry.kind === "control" ? "control-close" : "forward-close";
          void sendWsFrame(ws, {
            kind: closeKind,
            streamId: entry.streamId,
            payload: new Uint8Array(0),
          });
        }
      };

      yield* Effect.addFinalizer(() =>
        Effect.gen(function* () {
          connectionClosed = true;
          for (const entry of Array.from(activeStreams.values())) {
            entry.closed = true;
            activeStreams.delete(entry.streamId);
            if (entry.socket !== null && !entry.socket.destroyed) entry.socket.destroy();
            yield* Scope.close(entry.scope, Exit.void).pipe(
              Effect.ignore({
                log: "Debug",
                message: "mend node: stream scope finalizer close failed",
              }),
            );
          }
          if (
            ws.readyState === WS_READY_STATE_OPEN ||
            ws.readyState === WS_READY_STATE_CONNECTING
          ) {
            ws.close(1000, "node shutdown");
          }
        }),
      );

      const sendEvent = (event: NodeEventPayload): Effect.Effect<void> =>
        Effect.tryPromise({
          try: () =>
            sendWsFrame(ws, {
              kind: "event",
              streamId: 0,
              payload: encodeJsonPayload(event),
            }),
          catch: () => undefined,
        }).pipe(
          Effect.asVoid,
          Effect.ignore({ log: "Debug", message: "mend node: event send failed" }),
        );

      const sendHeartbeat = Effect.gen(function* () {
        const capabilities = yield* options.runtime.probeCapabilities();
        yield* sendEvent({ type: "heartbeat", capabilities });
      });

      const attachSocketToStream = (entry: ActiveLocalStream, socket: Duplex): void => {
        if (entry.closed || connectionClosed) {
          if (!socket.destroyed) socket.destroy();
          return;
        }
        entry.socket = socket;
        const dataKind = entry.kind === "control" ? "control-data" : "forward-data";
        let drainTimer: ReturnType<typeof setInterval> | null = null;

        const clearDrain = () => {
          if (drainTimer !== null) {
            clearInterval(drainTimer);
            drainTimer = null;
          }
        };

        const flushPending = () => {
          for (const chunk of entry.pendingWrites) {
            if (entry.closed || socket.destroyed) return;
            socket.write(chunk);
          }
          entry.pendingWrites = [];
          entry.pendingBytes = 0;
          if (entry.peerClosed && !socket.destroyed) {
            socket.end();
          }
        };

        socket.on("data", (chunk: Buffer) => {
          if (entry.closed || connectionClosed) return;
          const bytes = new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength);
          for (let offset = 0; offset < bytes.byteLength; offset += STREAM_CHUNK_BYTES) {
            const slice = bytes.subarray(
              offset,
              Math.min(bytes.byteLength, offset + STREAM_CHUNK_BYTES),
            );
            void sendWsFrame(ws, { kind: dataKind, streamId: entry.streamId, payload: slice });
          }
          if (ws.bufferedAmount > WS_SEND_HIGH_WATER_BYTES && !socket.isPaused()) {
            socket.pause();
            if (drainTimer === null) {
              drainTimer = setInterval(() => {
                if (entry.closed || connectionClosed || socket.destroyed) {
                  clearDrain();
                  return;
                }
                if (ws.bufferedAmount <= WS_SEND_HIGH_WATER_BYTES / 2) {
                  clearDrain();
                  socket.resume();
                }
              }, 15);
            }
          }
        });

        socket.once("end", () => {
          clearDrain();
          closeLocalStream(entry, true);
        });
        socket.once("close", () => {
          clearDrain();
          closeLocalStream(entry, true);
        });
        socket.once("error", () => {
          clearDrain();
          closeLocalStream(entry, true);
        });

        flushPending();
      };

      const handleOpenStream = (kind: "control" | "forward", frame: NodeFrame): void => {
        if (activeStreams.has(frame.streamId)) {
          const existing = activeStreams.get(frame.streamId);
          if (existing !== undefined) closeLocalStream(existing, false);
        }

        let parsed: unknown;
        try {
          parsed = decodeJsonPayload(frame.payload);
        } catch {
          void sendWsFrame(ws, {
            kind: kind === "control" ? "control-close" : "forward-close",
            streamId: frame.streamId,
            payload: new Uint8Array(0),
          });
          return;
        }

        const openEffect: Effect.Effect<Duplex, NodeRuntimeError, Scope.Scope> | null =
          kind === "control"
            ? (() => {
                const decoded = decodeControlOpen(parsed);
                if (decoded._tag === "None") return null;
                return options.runtime.openControlSocket(decoded.value.resourceId);
              })()
            : (() => {
                const decoded = decodeForwardOpen(parsed);
                if (decoded._tag === "None") return null;
                return options.runtime.openForwardSocket({
                  resourceId: decoded.value.resourceId,
                  port: decoded.value.port,
                  ...(decoded.value.host === undefined ? {} : { host: decoded.value.host }),
                  protocol: decoded.value.protocol,
                });
              })();

        if (openEffect === null) {
          void sendWsFrame(ws, {
            kind: kind === "control" ? "control-close" : "forward-close",
            streamId: frame.streamId,
            payload: new Uint8Array(0),
          });
          return;
        }

        const streamScope = Scope.makeUnsafe();
        const entry: ActiveLocalStream = {
          streamId: frame.streamId,
          kind,
          scope: streamScope,
          socket: null,
          pendingWrites: [],
          pendingBytes: 0,
          peerClosed: false,
          closed: false,
        };
        activeStreams.set(frame.streamId, entry);

        runFiber(
          openEffect.pipe(
            Scope.provide(streamScope),
            Effect.matchEffect({
              onFailure: (error) =>
                Effect.sync(() => {
                  safeErr(`mend node: ${kind} stream ${frame.streamId} failed: ${error.message}`);
                  closeLocalStream(entry, true);
                }),
              onSuccess: (socket) =>
                Effect.sync(() => {
                  attachSocketToStream(entry, socket);
                }),
            }),
          ),
        );
      };

      // Per-connection in-memory local attach ticket registry & optional `127.0.0.1` loopback server.
      // Every pending grant and active loopback connection is wiped when this WSS scope closes.
      const localTickets = createLocalTicketRegistry();
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          localTickets.clearAll("wss-closed");
        }),
      );
      if (
        options.loopbackStateDir !== undefined &&
        options.runtime.locateLocalContainer !== undefined
      ) {
        const locateLocalContainer = options.runtime.locateLocalContainer;
        // Capture current Effect services once at fiber setup (Effect A22) for the loopback control callback.
        const loopbackServices = yield* Effect.context<never>();
        const runLoopbackSync = Effect.runSyncWith(loopbackServices);
        const runLoopbackPromise = Effect.runPromiseWith(loopbackServices);
        yield* scopedNodeLoopbackServer({
          nodeId: options.config.nodeId,
          serverUrl: options.config.serverUrl,
          scopedNodeStateDir: options.loopbackStateDir,
          registry: localTickets,
          control: {
            locateLocalContainer,
            openControlDuplex: async (resourceId) => {
              const scope = runLoopbackSync(Scope.make());
              try {
                const duplex = await runLoopbackPromise(
                  options.runtime.openControlSocket(resourceId).pipe(Scope.provide(scope)),
                );
                return {
                  duplex,
                  close: () => {
                    void runLoopbackPromise(Scope.close(scope, Exit.void)).catch(() => undefined);
                  },
                };
              } catch (error) {
                await runLoopbackPromise(Scope.close(scope, Exit.void)).catch(() => undefined);
                throw error;
              }
            },
          },
          log: safeLog,
          logError: safeErr,
        }).pipe(
          Effect.catch((error) =>
            Effect.sync(() => {
              safeErr(`mend node: loopback fast path unavailable: ${error.message}`);
            }),
          ),
        );
      }

      const handleLocalTicketRpc = (
        method: "local-ticket.grant" | "local-ticket.renew" | "local-ticket.revoke",
        params: Readonly<Record<string, unknown>> | undefined,
      ): Effect.Effect<unknown, NodeRuntimeError> =>
        Effect.try({
          try: () => {
            if (method === "local-ticket.grant") {
              const decoded = decodeLocalTicketGrant(params ?? {});
              if (decoded._tag === "None") {
                throw new NodeRuntimeError({
                  code: "invalid-request",
                  message: "Malformed local-ticket.grant parameters.",
                });
              }
              return localTickets.grant(decoded.value);
            }
            if (method === "local-ticket.renew") {
              const decoded = decodeLocalTicketRenew(params ?? {});
              if (decoded._tag === "None") {
                throw new NodeRuntimeError({
                  code: "invalid-request",
                  message: "Malformed local-ticket.renew parameters.",
                });
              }
              return localTickets.renew(decoded.value);
            }
            const decoded = decodeLocalTicketRevoke(params ?? {});
            if (decoded._tag === "None") {
              throw new NodeRuntimeError({
                code: "invalid-request",
                message: "Malformed local-ticket.revoke parameters.",
              });
            }
            return localTickets.revoke(decoded.value);
          },
          catch: (cause) =>
            cause instanceof NodeRuntimeError
              ? cause
              : new NodeRuntimeError({
                  code: "local-ticket-failed",
                  message: cause instanceof Error ? cause.message : String(cause),
                }),
        });

      const handleRpcFrame = (frame: NodeFrame): void => {
        let parsed: unknown;
        try {
          parsed = decodeJsonPayload(frame.payload);
        } catch {
          void sendWsFrame(ws, {
            kind: "rpc-response",
            streamId: frame.streamId,
            payload: encodeJsonPayload({
              ok: false,
              code: "invalid-json",
              message: "Malformed JSON in RPC request.",
            }),
          });
          return;
        }
        const decoded = decodeRpcRequest(parsed);
        if (decoded._tag === "None") {
          void sendWsFrame(ws, {
            kind: "rpc-response",
            streamId: frame.streamId,
            payload: encodeJsonPayload({
              ok: false,
              code: "invalid-request",
              message: "Malformed RPC request shape.",
            }),
          });
          return;
        }
        const req = decoded.value;
        const rpcEffect =
          req.method === "local-ticket.grant" ||
          req.method === "local-ticket.renew" ||
          req.method === "local-ticket.revoke"
            ? handleLocalTicketRpc(req.method, req.params)
            : options.runtime.handleRpc(req.method, req.params);
        runFiber(
          rpcEffect.pipe(
            Effect.matchEffect({
              onFailure: (error) =>
                Effect.promise(() =>
                  sendWsFrame(ws, {
                    kind: "rpc-response",
                    streamId: frame.streamId,
                    payload: encodeJsonPayload({
                      ok: false,
                      code: error.code,
                      message: redactNodeSecret(error.message, tokenValue),
                    }),
                  }),
                ).pipe(Effect.asVoid),
              onSuccess: (result) =>
                Effect.gen(function* () {
                  const encoded = encodeJsonPayload({ ok: true, result });
                  if (encoded.byteLength > NODE_MAX_FRAME_PAYLOAD_BYTES) {
                    yield* Effect.promise(() =>
                      sendWsFrame(ws, {
                        kind: "rpc-response",
                        streamId: frame.streamId,
                        payload: encodeJsonPayload({
                          ok: false,
                          code: "response-too-large",
                          message: "RPC response exceeded maximum frame size.",
                        }),
                      }),
                    );
                    return;
                  }
                  yield* Effect.promise(() =>
                    sendWsFrame(ws, {
                      kind: "rpc-response",
                      streamId: frame.streamId,
                      payload: encoded,
                    }),
                  );
                  if (req.method === "launch") {
                    const caps = yield* options.runtime.probeCapabilities();
                    yield* sendEvent({
                      type: "image-cache-updated",
                      cachedImageDigests: caps.cachedImageDigests,
                    });
                  }
                }),
            }),
          ),
        );
      };

      const onMessage = (raw: Buffer | ArrayBuffer | Array<Buffer>, isBinary: boolean) => {
        if (connectionClosed) return;
        if (!isBinary) {
          ws.close(1002, "binary frames required");
          return;
        }
        const bytes = toUint8Array(raw);
        const decoded = decodeNodeFrame(bytes);
        if (!decoded.ok) {
          ws.close(1002, decoded.error.reason);
          return;
        }
        const frame = decoded.frame;
        switch (frame.kind) {
          case "rpc-request":
            handleRpcFrame(frame);
            break;
          case "control-open":
            handleOpenStream("control", frame);
            break;
          case "forward-open":
            handleOpenStream("forward", frame);
            break;
          case "control-data":
          case "forward-data": {
            const entry = activeStreams.get(frame.streamId);
            if (entry === undefined || entry.closed) break;
            if (entry.socket !== null) {
              if (!entry.socket.destroyed) entry.socket.write(frame.payload);
            } else {
              if (entry.pendingBytes + frame.payload.byteLength > MAX_PENDING_STREAM_BYTES) {
                closeLocalStream(entry, true);
                break;
              }
              entry.pendingWrites.push(new Uint8Array(frame.payload));
              entry.pendingBytes += frame.payload.byteLength;
            }
            break;
          }
          case "control-close":
          case "forward-close": {
            const entry = activeStreams.get(frame.streamId);
            if (entry === undefined || entry.closed) break;
            entry.peerClosed = true;
            if (entry.socket !== null && !entry.socket.destroyed) {
              entry.socket.end();
              closeLocalStream(entry, false);
            } else if (entry.socket === null) {
              closeLocalStream(entry, false);
            }
            break;
          }
          case "resource-datagram":
            options.runtime.deliverResourceDatagram?.(frame.streamId, frame.payload);
            break;
          default:
            break;
        }
      };

      const onClose = (code: number, reason: Buffer) => {
        connectionClosed = true;
        Deferred.doneUnsafe(
          closedDeferred,
          Exit.succeed({ code, reason: reason.toString("utf8") }),
        );
      };

      const onError = (error: Error) => {
        safeErr(`mend node: connection error: ${error.message}`);
      };

      ws.on("message", onMessage);
      ws.once("close", onClose);
      ws.on("error", onError);
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          ws.off("message", onMessage);
          ws.off("close", onClose);
          ws.off("error", onError);
        }),
      );

      // Bind outbound WireGuard resource-tunnel datagrams to this live WSS connection.
      const detachResourceSender = options.runtime.attachResourceDatagramSender?.(
        (streamId, payload) => {
          if (
            connectionClosed ||
            ws.readyState !== WS_READY_STATE_OPEN ||
            ws.bufferedAmount > WS_SEND_HIGH_WATER_BYTES
          ) {
            return;
          }
          void sendWsFrame(ws, {
            kind: "resource-datagram",
            streamId,
            payload,
          });
        },
      );
      if (detachResourceSender !== undefined) {
        yield* Effect.addFinalizer(() => Effect.sync(detachResourceSender));
      }

      // Start container exit watcher, sidecar restart watcher, and immediate + periodic capability heartbeats.
      yield* options.runtime.watchExits((exitEvent) => {
        if (connectionClosed) return;
        runFiber(sendEvent(exitEvent));
      });
      if (options.runtime.watchSidecarRestarts !== undefined) {
        yield* options.runtime.watchSidecarRestarts();
      }
      yield* sendHeartbeat;
      yield* Effect.forkScoped(
        Effect.forever(
          Effect.sleep(Duration.millis(timing.heartbeatIntervalMs)).pipe(
            Effect.andThen(sendHeartbeat),
          ),
        ),
      );

      safeLog(
        `mend node: connected as ${options.config.nodeName} (${options.config.nodeId}) to ${options.config.serverUrl}`,
      );
      options.onConnected?.();

      const closed = yield* Deferred.await(closedDeferred);
      const connectedMs = Date.now() - connectedAt;
      if (closed.code === NODE_WS_CLOSE_REVOKED) {
        return {
          _tag: "revoked",
          code: closed.code,
          reason: closed.reason || "revoked by server",
        } satisfies ConnectOnceOutcome;
      }
      if (closed.code === NODE_WS_CLOSE_REPLACED) {
        return {
          _tag: "replaced",
          code: closed.code,
          reason: closed.reason || "replaced by another connection",
          connectedMs,
        } satisfies ConnectOnceOutcome;
      }
      return {
        _tag: "disconnected",
        code: closed.code,
        reason: closed.reason || "connection closed",
        connectedMs,
      } satisfies ConnectOnceOutcome;
    }),
  );

/**
 * Run the paired compute node daemon until revoked (`4001`/`401`), persistently replaced (`1012`),
 * or interrupted (`SIGINT`/`SIGTERM`). Local containers survive transient disconnects.
 */
export const runNodeDaemon = (options: NodeDaemonOptions): Effect.Effect<NodeDaemonOutcome> =>
  Effect.gen(function* () {
    const timing: NodeDaemonTiming = {
      ...DEFAULT_NODE_DAEMON_TIMING,
      ...options.timing,
    };
    const tokenValue = Redacted.value(options.config.nodeToken);
    const safeLog = (line: string) => options.log?.(redactNodeSecret(line, tokenValue));
    const safeErr = (line: string) => options.logError?.(redactNodeSecret(line, tokenValue));

    let backoffAttempt = 0;
    let consecutiveReplacements = 0;

    for (;;) {
      const outcome = yield* runOneConnection(options, timing);
      if (outcome._tag === "revoked") {
        safeErr(
          `mend node: revoked by server (${outcome.code}: ${outcome.reason}). Stopping managed containers and exiting.`,
        );
        const cleanupErrors = yield* options.runtime.stopAllManagedContainers();
        for (const err of cleanupErrors) {
          safeErr(`mend node: cleanup warning: ${err}`);
        }
        return {
          outcome: "revoked",
          code: outcome.code,
          reason: outcome.reason,
        } satisfies NodeDaemonOutcome;
      }

      if (outcome._tag === "replaced") {
        consecutiveReplacements =
          outcome.connectedMs >= timing.healthyResetMs ? 1 : consecutiveReplacements + 1;
        if (consecutiveReplacements >= timing.maxReplacedRetries) {
          safeErr(
            `mend node: replaced ${consecutiveReplacements} times in a row by another mend node process; stopping to avoid flapping.`,
          );
          return {
            outcome: "replaced",
            code: outcome.code,
            reason: outcome.reason,
          } satisfies NodeDaemonOutcome;
        }
        const waitMs = timing.replacedHoldOffMs * consecutiveReplacements;
        safeLog(
          `mend node: replaced by another connection (1012); waiting ${Math.ceil(waitMs / 1000)}s before retrying.`,
        );
        yield* Effect.sleep(Duration.millis(waitMs));
        continue;
      }

      consecutiveReplacements = 0;
      if (outcome.connectedMs >= timing.healthyResetMs) {
        backoffAttempt = 0;
      }
      const baseDelay = Math.min(
        timing.maxBackoffMs,
        timing.initialBackoffMs * 2 ** Math.min(backoffAttempt, 8),
      );
      const jitter = Math.floor(Math.random() * Math.max(1, Math.floor(baseDelay * 0.25)));
      const delayMs = Math.min(timing.maxBackoffMs, baseDelay + jitter);
      backoffAttempt += 1;
      safeLog(
        `mend node: disconnected (${outcome.code}: ${outcome.reason}); reconnecting in ${(delayMs / 1000).toFixed(1)}s.`,
      );
      yield* Effect.sleep(Duration.millis(delayMs));
    }
  });
