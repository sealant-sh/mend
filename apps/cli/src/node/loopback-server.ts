import { timingSafeEqual } from "node:crypto";
import * as http from "node:http";
import type { Duplex } from "node:stream";

import { SealantClient } from "@sealant/runtime-client";
import { Effect } from "effect";
import { WebSocket, WebSocketServer, createWebSocketStream, type RawData } from "ws";

import type { LocalTicketRegistry } from "./loopback-grants.ts";
import { attachLoopbackSshConnection, ensureLocalSshHostKey } from "./loopback-ssh.ts";
import {
  generateLoopbackProbeToken,
  removeLoopbackState,
  writeLoopbackState,
  type NodeLoopbackState,
} from "./loopback-state.ts";

export interface LoopbackWorkspaceControl {
  /** Locate a running owned local container for `runId` or `workspaceId`; null when absent. */
  readonly locateLocalContainer: (query: {
    readonly runId?: string;
    readonly workspaceId?: string;
  }) => Promise<{
    readonly resourceId: string;
    readonly runId: string;
    readonly customSshUser?: boolean;
  } | null>;
  /** Open a local Duplex directly to the container's `sealantd` control socket (or mTLS WSS). */
  readonly openControlDuplex: (
    resourceId: string,
  ) => Promise<{ readonly duplex: Duplex; readonly close: () => void }>;
}

export interface NodeLoopbackServerOptions {
  readonly nodeId: string;
  readonly serverUrl: string;
  readonly scopedNodeStateDir: string;
  readonly registry: LocalTicketRegistry;
  readonly control: LoopbackWorkspaceControl;
  readonly log?: (line: string) => void;
  readonly logError?: (line: string) => void;
}

export interface NodeLoopbackServer {
  readonly state: NodeLoopbackState;
  readonly close: () => Promise<void>;
}

const MAX_WS_PAYLOAD_BYTES = 4 * 1024 * 1024;
const PROBE_TOKEN_HEADER = "x-mend-probe-token";

const parsePortTarget = (target: string): number | null => {
  const match = /^port:([1-9][0-9]{0,4})$/.exec(target);
  if (match === null) return null;
  const port = Number(match[1]);
  return Number.isInteger(port) && port >= 1 && port <= 65_535 ? port : null;
};

const parseFromSequence = (raw: string | null): bigint => {
  if (raw === null || raw.trim() === "") return 0n;
  try {
    const parsed = BigInt(raw.trim());
    return parsed >= 0n ? parsed : 0n;
  } catch {
    return 0n;
  }
};

const parseResizeFrame = (
  text: string,
): { readonly cols: number; readonly rows: number } | null => {
  try {
    const parsed: unknown = JSON.parse(text);
    if (typeof parsed !== "object" || parsed === null) return null;
    if (Reflect.get(parsed, "t") !== "resize") return null;
    const cols = Reflect.get(parsed, "cols");
    const rows = Reflect.get(parsed, "rows");
    if (typeof cols !== "number" || typeof rows !== "number") return null;
    if (!Number.isInteger(cols) || !Number.isInteger(rows) || cols < 1 || rows < 1) return null;
    return { cols, rows };
  } catch {
    return null;
  }
};

const isEofTextFrame = (text: string): boolean => {
  try {
    const parsed: unknown = JSON.parse(text);
    return typeof parsed === "object" && parsed !== null && Reflect.get(parsed, "t") === "eof";
  } catch {
    return false;
  }
};

const rawDataToUtf8 = (raw: RawData): string => {
  if (Buffer.isBuffer(raw)) return raw.toString("utf8");
  if (Array.isArray(raw)) return Buffer.concat(raw).toString("utf8");
  return Buffer.from(raw).toString("utf8");
};

const tokenMatches = (expected: string, actual: string | undefined): boolean => {
  if (actual === undefined || actual.length === 0) return false;
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(actual, "utf8");
  return a.length === b.length && timingSafeEqual(a, b);
};

const rejectUpgrade = (socket: Duplex, status: number, message: string): void => {
  if (socket.destroyed) return;
  socket.write(
    `HTTP/1.1 ${String(status)} ${message}\r\nContent-Type: text/plain\r\nConnection: close\r\n\r\n${message}\n`,
  );
  socket.destroy();
};

/**
 * Start `mend node`'s local loopback fast-path server strictly bound to `127.0.0.1:0` (never
 * `0.0.0.0`, ADR 0030 §7 / SLNT-1587). Every WebSocket upgrade requires an unexpired, single-use
 * ticket granted over `NodeWssHub` and immediately tears down on ticket revocation or WSS close.
 */
export const startNodeLoopbackServer = async (
  options: NodeLoopbackServerOptions,
): Promise<NodeLoopbackServer> => {
  const probeToken = generateLoopbackProbeToken();
  const hostKeyPem = ensureLocalSshHostKey(options.scopedNodeStateDir);
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_WS_PAYLOAD_BYTES });
  const openSockets = new Set<WebSocket>();

  const httpServer = http.createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (req.method === "GET" && url.pathname === "/local-check") {
      const providedHeader = req.headers[PROBE_TOKEN_HEADER];
      const provided = Array.isArray(providedHeader) ? providedHeader[0] : providedHeader;
      if (!tokenMatches(probeToken, provided)) {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ local: false }));
        return;
      }
      const workspaceId = url.searchParams.get("workspaceId") ?? undefined;
      const runId = url.searchParams.get("runId") ?? undefined;
      const requestedKind = url.searchParams.get("kind") ?? undefined;
      if (workspaceId === undefined && runId === undefined) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ local: true, nodeId: options.nodeId }));
        return;
      }
      void options.control
        .locateLocalContainer({
          ...(workspaceId === undefined ? {} : { workspaceId }),
          ...(runId === undefined ? {} : { runId }),
        })
        .then(
          (found) => {
            if (res.writableEnded) return null;
            if (found === null) {
              res.writeHead(404, { "content-type": "application/json" });
              res.end(JSON.stringify({ local: false }));
              return null;
            }
            if (requestedKind === "ssh" && found.customSshUser === true) {
              // Fail closed on local SSH for workspaces with a custom per-person launcher Unix
              // identity (ADR 0016) so OpenSSH skips Match and uses the Mend server SSH gateway.
              res.writeHead(200, { "content-type": "application/json" });
              res.end(
                JSON.stringify({
                  local: false,
                  nodeId: options.nodeId,
                  reason: "custom-unix-identity",
                }),
              );
              return null;
            }
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({ local: true, nodeId: options.nodeId, runId: found.runId }));
            return null;
          },
          () => {
            if (res.writableEnded) return null;
            res.writeHead(500, { "content-type": "application/json" });
            res.end(JSON.stringify({ local: false }));
            return null;
          },
        );
      return;
    }

    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "not-found" }));
  });

  httpServer.on("upgrade", (req, socket, head) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const rawTicket = url.searchParams.get("ticket") ?? "";
    const pathname = url.pathname;
    const kind =
      pathname === "/tty"
        ? "tty"
        : pathname === "/service"
          ? "service"
          : pathname === "/ssh"
            ? "ssh"
            : null;
    if (kind === null) {
      rejectUpgrade(socket, 404, "Not Found");
      return;
    }

    let revokeCleanup: ((reason: string) => void) | null = null;
    let pendingRevokeReason: string | null = null;
    const consumed = options.registry.consume({
      rawTicket,
      kind,
      onRevoke: (reason) => {
        if (revokeCleanup !== null) {
          revokeCleanup(reason);
        } else {
          pendingRevokeReason = reason;
        }
      },
    });
    if (consumed === null) {
      rejectUpgrade(socket, 401, "Unauthorized");
      return;
    }

    void (async () => {
      let abortedBeforeUpgrade = false;
      const onSocketClose = () => {
        abortedBeforeUpgrade = true;
      };
      socket.once("close", onSocketClose);

      const failPreUpgrade = (status: number, reason: string) => {
        socket.off("close", onSocketClose);
        consumed.release();
        if (!socket.destroyed) rejectUpgrade(socket, status, reason);
      };

      if (kind === "tty") {
        const fromSequence = parseFromSequence(url.searchParams.get("from"));
        let controlHandle: { readonly duplex: Duplex; readonly close: () => void } | null = null;
        let client: SealantClient | null = null;
        let attachedChannel: import("@sealant/runtime-client").Channel | null = null;
        const releasePreUpgrade = () => {
          try {
            attachedChannel?.destroy();
          } catch {
            // ignore
          }
          try {
            client?.close();
          } catch {
            // ignore
          }
          try {
            controlHandle?.close();
          } catch {
            // ignore
          }
        };

        try {
          const located = await options.control.locateLocalContainer({
            runId: consumed.runId,
            workspaceId: consumed.workspaceId,
          });
          if (abortedBeforeUpgrade || pendingRevokeReason !== null) {
            failPreUpgrade(401, "Unauthorized");
            return;
          }
          if (located === null) {
            failPreUpgrade(404, "Not Found");
            return;
          }
          controlHandle = await options.control.openControlDuplex(located.resourceId);
          client = SealantClient.fromStream(controlHandle.duplex);
          const sessionId = await resolveDaemonPtySessionId({
            client,
            runId: consumed.runId,
            target: consumed.target,
            ...(consumed.sessionId === undefined ? {} : { sealantSessionId: consumed.sessionId }),
          });
          if (sessionId === null) {
            releasePreUpgrade();
            failPreUpgrade(404, "Not Found");
            return;
          }
          const { channel } = await client.attachSession(sessionId, { fromSequence });
          attachedChannel = channel;
          if (abortedBeforeUpgrade || pendingRevokeReason !== null) {
            releasePreUpgrade();
            failPreUpgrade(401, "Unauthorized");
            return;
          }
          socket.off("close", onSocketClose);
          const readyControl = controlHandle;
          const readyClient = client;
          const readyChannel = channel;
          wss.handleUpgrade(req, socket, head, (ws) => {
            openSockets.add(ws);
            let cleanedUp = false;
            const onDone = () => {
              if (cleanedUp) return;
              cleanedUp = true;
              openSockets.delete(ws);
              consumed.release();
            };
            const closeWs = (code: number, reason: string) => {
              if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
                ws.close(code, reason.slice(0, 120));
              }
              onDone();
            };
            revokeCleanup = (reason) => {
              readyChannel.destroy();
              closeWs(4001, reason);
            };
            if (pendingRevokeReason !== null) {
              readyChannel.destroy();
              closeWs(4001, pendingRevokeReason);
              return;
            }
            void bridgeReadyLoopbackTty({
              ws,
              controlHandle: readyControl,
              client: readyClient,
              sessionId,
              channel: readyChannel,
              onDone,
              ...(options.logError === undefined ? {} : { logError: options.logError }),
            });
          });
        } catch (error) {
          options.logError?.(
            `mend node: loopback tty pre-upgrade failed: ${error instanceof Error ? error.message : String(error)}`,
          );
          releasePreUpgrade();
          failPreUpgrade(502, "Bad Gateway");
        }
        return;
      }

      if (kind === "service") {
        const port = parsePortTarget(consumed.target);
        if (port === null) {
          failPreUpgrade(400, "Bad Request");
          return;
        }
        let controlHandle: { readonly duplex: Duplex; readonly close: () => void } | null = null;
        let client: SealantClient | null = null;
        let forwardChannel: import("@sealant/runtime-client").Channel | null = null;
        const releasePreUpgrade = () => {
          try {
            forwardChannel?.destroy();
          } catch {
            // ignore
          }
          try {
            client?.close();
          } catch {
            // ignore
          }
          try {
            controlHandle?.close();
          } catch {
            // ignore
          }
        };

        try {
          const located = await options.control.locateLocalContainer({
            runId: consumed.runId,
            workspaceId: consumed.workspaceId,
          });
          if (abortedBeforeUpgrade || pendingRevokeReason !== null) {
            failPreUpgrade(401, "Unauthorized");
            return;
          }
          if (located === null) {
            failPreUpgrade(404, "Not Found");
            return;
          }
          controlHandle = await options.control.openControlDuplex(located.resourceId);
          client = SealantClient.fromStream(controlHandle.duplex);
          let opened;
          try {
            opened = await client.openForward("127.0.0.1", port);
          } catch {
            // Mirror Mend's ForwardAdapter fallback: retry via container network address if loopback refused.
            opened = await client.openForward("docker", port);
          }
          forwardChannel = opened.channel;
          if (abortedBeforeUpgrade || pendingRevokeReason !== null) {
            releasePreUpgrade();
            failPreUpgrade(401, "Unauthorized");
            return;
          }
          socket.off("close", onSocketClose);
          const readyControl = controlHandle;
          const readyClient = client;
          const readyChannel = opened.channel;
          wss.handleUpgrade(req, socket, head, (ws) => {
            openSockets.add(ws);
            let cleanedUp = false;
            const onDone = () => {
              if (cleanedUp) return;
              cleanedUp = true;
              openSockets.delete(ws);
              consumed.release();
            };
            const closeWs = (code: number, reason: string) => {
              if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
                ws.close(code, reason.slice(0, 120));
              }
              onDone();
            };
            revokeCleanup = (reason) => {
              readyChannel.destroy();
              closeWs(4001, reason);
            };
            if (pendingRevokeReason !== null) {
              readyChannel.destroy();
              closeWs(4001, pendingRevokeReason);
              return;
            }
            void bridgeReadyLoopbackService({
              ws,
              controlHandle: readyControl,
              client: readyClient,
              channel: readyChannel,
              onDone,
              ...(options.logError === undefined ? {} : { logError: options.logError }),
            });
          });
        } catch (error) {
          options.logError?.(
            `mend node: loopback service pre-upgrade failed: ${error instanceof Error ? error.message : String(error)}`,
          );
          releasePreUpgrade();
          failPreUpgrade(502, "Bad Gateway");
        }
        return;
      }

      // kind === "ssh": verify local container exists before completing the WebSocket upgrade.
      try {
        const located = await options.control.locateLocalContainer({
          runId: consumed.runId,
          workspaceId: consumed.workspaceId,
        });
        if (abortedBeforeUpgrade || pendingRevokeReason !== null) {
          failPreUpgrade(401, "Unauthorized");
          return;
        }
        if (located === null) {
          failPreUpgrade(404, "Not Found");
          return;
        }
        socket.off("close", onSocketClose);
        wss.handleUpgrade(req, socket, head, (ws) => {
          openSockets.add(ws);
          let cleanedUp = false;
          const onDone = () => {
            if (cleanedUp) return;
            cleanedUp = true;
            openSockets.delete(ws);
            consumed.release();
          };
          const closeWs = (code: number, reason: string) => {
            if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
              ws.close(code, reason.slice(0, 120));
            }
            onDone();
          };
          const wsDuplex = createWebSocketStream(ws, { allowHalfOpen: false });
          const bridge = attachLoopbackSshConnection({
            transport: wsDuplex,
            hostKeyPem,
            ticket: consumed,
            openControlDuplex: () => options.control.openControlDuplex(located.resourceId),
            onEnded: onDone,
          });
          revokeCleanup = (reason) => {
            bridge.close(reason);
            closeWs(4001, reason);
          };
          if (pendingRevokeReason !== null) {
            bridge.close(pendingRevokeReason);
            closeWs(4001, pendingRevokeReason);
          }
        });
      } catch (error) {
        options.logError?.(
          `mend node: loopback ssh pre-upgrade failed: ${error instanceof Error ? error.message : String(error)}`,
        );
        failPreUpgrade(502, "Bad Gateway");
      }
    })();
  });

  await new Promise<void>((resolve, reject) => {
    const onError = (err: Error) => {
      httpServer.off("listening", onListening);
      reject(err);
    };
    const onListening = () => {
      httpServer.off("error", onError);
      resolve();
    };
    httpServer.once("error", onError);
    httpServer.once("listening", onListening);
    // Strict loopback bind ONLY — never 0.0.0.0.
    httpServer.listen(0, "127.0.0.1");
  });

  const addr = httpServer.address();
  if (addr === null || typeof addr === "string") {
    httpServer.close();
    throw new Error("Loopback server did not bind a TCP port on 127.0.0.1.");
  }

  const state: NodeLoopbackState = {
    version: 1,
    nodeId: options.nodeId,
    serverUrl: options.serverUrl.replace(/\/+$/, ""),
    host: "127.0.0.1",
    port: addr.port,
    pid: process.pid,
    probeToken,
    startedAt: new Date().toISOString(),
  };
  writeLoopbackState(options.scopedNodeStateDir, state);
  options.log?.(`mend node: loopback fast path listening on 127.0.0.1:${String(addr.port)}`);

  let closed = false;
  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    removeLoopbackState(options.scopedNodeStateDir, process.pid);
    options.registry.clearAll("loopback-shutdown");
    for (const ws of openSockets) {
      try {
        ws.close(1001, "node shutting down");
        ws.terminate();
      } catch {
        // ignore
      }
    }
    openSockets.clear();
    await new Promise<void>((resolve) => {
      wss.close(() => {
        httpServer.close(() => resolve());
      });
    });
  };

  return { state, close };
};

/**
 * Resolve the exact `sealantd` daemon PTY session id.
 * - For a named supporting shell (`target` starts with `"process:"`), require an exact match on
 *   `sealantSessionId` (sessionId or executionId) and NEVER fall back to the main agent PTY.
 * - For the main session PTY, match `sealantSessionId` or the session's `runId`.
 */
const resolveDaemonPtySessionId = async (input: {
  readonly client: SealantClient;
  readonly runId: string;
  readonly target: string;
  readonly sealantSessionId?: string;
}): Promise<string | null> => {
  const isNamedProcess = input.target.startsWith("process:");
  if (isNamedProcess) {
    if (input.sealantSessionId === undefined || input.sealantSessionId.length === 0) {
      return null;
    }
    try {
      const listed = await input.client.listSessions();
      const matched =
        listed.sessions.find((s) => s.sessionId === input.sealantSessionId)?.sessionId ??
        listed.sessions.find((s) => s.executionId === input.sealantSessionId)?.sessionId;
      return matched ?? null;
    } catch {
      return null;
    }
  }

  try {
    const listed = await input.client.listSessions();
    if (input.sealantSessionId !== undefined && input.sealantSessionId.length > 0) {
      const matched =
        listed.sessions.find((s) => s.sessionId === input.sealantSessionId)?.sessionId ??
        listed.sessions.find((s) => s.executionId === input.sealantSessionId)?.sessionId ??
        listed.sessions.find((s) => s.executionId === input.runId)?.sessionId;
      if (matched !== undefined && matched.length > 0) return matched;
      return input.sealantSessionId;
    }
    return (
      listed.sessions.find((s) => s.executionId === input.runId)?.sessionId ??
      listed.sessions[0]?.sessionId ??
      null
    );
  } catch {
    return input.sealantSessionId !== undefined && input.sealantSessionId.length > 0
      ? input.sealantSessionId
      : null;
  }
};

const bridgeReadyLoopbackTty = async (input: {
  readonly ws: WebSocket;
  readonly controlHandle: { readonly duplex: Duplex; readonly close: () => void };
  readonly client: SealantClient;
  readonly sessionId: string;
  readonly channel: import("@sealant/runtime-client").Channel;
  readonly onDone: () => void;
  readonly logError?: (line: string) => void;
}): Promise<void> => {
  let cleanedUp = false;
  const cleanup = () => {
    if (cleanedUp) return;
    cleanedUp = true;
    try {
      input.client.close();
    } catch {
      // ignore
    }
    try {
      input.controlHandle.close();
    } catch {
      // ignore
    }
    input.onDone();
  };

  input.ws.on("message", (raw: RawData, isBinary: boolean) => {
    if (isBinary) {
      const bytes = Buffer.isBuffer(raw)
        ? new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength)
        : Array.isArray(raw)
          ? new Uint8Array(Buffer.concat(raw))
          : new Uint8Array(raw);
      void input.client.writeSessionInput(input.sessionId, bytes).catch(() => undefined);
      return;
    }
    const text = rawDataToUtf8(raw);
    const resize = parseResizeFrame(text);
    if (resize !== null) {
      void input.client.resizePty(input.sessionId, resize.cols, resize.rows).catch(() => undefined);
    }
  });

  const onWsEnd = () => {
    try {
      input.channel.destroy();
    } catch {
      // ignore
    }
    cleanup();
  };
  input.ws.on("close", onWsEnd);
  input.ws.on("error", onWsEnd);

  try {
    for await (const chunk of input.channel) {
      if (input.ws.readyState !== WebSocket.OPEN) break;
      input.ws.send(chunk, { binary: true });
    }
    if (input.ws.readyState === WebSocket.OPEN) {
      const cause = input.channel.closeCause;
      const errored =
        cause?.kind === "error" ||
        (cause?.kind === "remote" && cause.end.error !== undefined && cause.end.error !== "");
      if (errored) {
        input.ws.close(1011, "local tty stream error");
      } else {
        input.ws.send(JSON.stringify({ t: "end" }));
        input.ws.close(1000, "pty ended");
      }
    }
  } catch (error) {
    input.logError?.(
      `mend node: loopback tty bridge failed: ${error instanceof Error ? error.message : String(error)}`,
    );
    if (input.ws.readyState === WebSocket.OPEN) {
      input.ws.close(1011, "local tty bridge failed");
    }
  } finally {
    cleanup();
  }
};

const bridgeReadyLoopbackService = async (input: {
  readonly ws: WebSocket;
  readonly controlHandle: { readonly duplex: Duplex; readonly close: () => void };
  readonly client: SealantClient;
  readonly channel: import("@sealant/runtime-client").Channel;
  readonly onDone: () => void;
  readonly logError?: (line: string) => void;
}): Promise<void> => {
  let cleanedUp = false;
  const cleanup = () => {
    if (cleanedUp) return;
    cleanedUp = true;
    try {
      input.client.close();
    } catch {
      // ignore
    }
    try {
      input.controlHandle.close();
    } catch {
      // ignore
    }
    input.onDone();
  };

  input.ws.on("message", (raw: RawData, isBinary: boolean) => {
    if (isBinary) {
      if (input.channel.isOutboundClosed) return;
      const bytes = Buffer.isBuffer(raw)
        ? new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength)
        : Array.isArray(raw)
          ? new Uint8Array(Buffer.concat(raw))
          : new Uint8Array(raw);
      try {
        input.channel.write(bytes);
      } catch {
        // ignore
      }
      return;
    }
    const text = rawDataToUtf8(raw);
    if (isEofTextFrame(text) && !input.channel.isOutboundClosed) {
      try {
        input.channel.end();
      } catch {
        // ignore
      }
    }
  });

  const onWsEnd = () => {
    try {
      input.channel.destroy();
    } catch {
      // ignore
    }
    cleanup();
  };
  input.ws.on("close", onWsEnd);
  input.ws.on("error", onWsEnd);

  try {
    for await (const chunk of input.channel) {
      if (input.ws.readyState !== WebSocket.OPEN) break;
      input.ws.send(chunk, { binary: true });
    }
    if (input.ws.readyState === WebSocket.OPEN) {
      const cause = input.channel.closeCause;
      const errored =
        cause?.kind === "error" ||
        (cause?.kind === "remote" && cause.end.error !== undefined && cause.end.error !== "");
      input.ws.close(
        errored ? 1011 : 1000,
        errored ? "local service transport error" : "forward ended",
      );
    }
  } catch (error) {
    input.logError?.(
      `mend node: loopback service forward failed: ${error instanceof Error ? error.message : String(error)}`,
    );
    if (input.ws.readyState === WebSocket.OPEN) {
      input.ws.close(1011, "local service forward failed");
    }
  } finally {
    cleanup();
  }
};

/** Effect-scoped lifecycle helper for `startNodeLoopbackServer`. */
export const scopedNodeLoopbackServer = (
  options: NodeLoopbackServerOptions,
): Effect.Effect<NodeLoopbackServer, Error, import("effect").Scope.Scope> =>
  Effect.acquireRelease(
    Effect.tryPromise({
      try: () => startNodeLoopbackServer(options),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    }),
    (server) => Effect.promise(() => server.close()),
  );
