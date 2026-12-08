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
  }) => Promise<{ readonly resourceId: string; readonly runId: string } | null>;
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
        closeWs(4001, reason);
      };
      if (pendingRevokeReason !== null) {
        closeWs(4001, pendingRevokeReason);
        return;
      }

      if (kind === "tty") {
        const fromSequence = parseFromSequence(url.searchParams.get("from"));
        void handleLoopbackTty({
          ws,
          control: options.control,
          runId: consumed.runId,
          workspaceId: consumed.workspaceId,
          ...(consumed.sessionId === undefined ? {} : { sealantSessionId: consumed.sessionId }),
          fromSequence,
          onDone,
          ...(options.logError === undefined ? {} : { logError: options.logError }),
        });
        return;
      }

      if (kind === "service") {
        const port = parsePortTarget(consumed.target);
        if (port === null) {
          closeWs(1008, "invalid service target");
          return;
        }
        void handleLoopbackService({
          ws,
          control: options.control,
          runId: consumed.runId,
          workspaceId: consumed.workspaceId,
          port,
          onDone,
          ...(options.logError === undefined ? {} : { logError: options.logError }),
        });
        return;
      }

      // kind === "ssh": create WebSocket Duplex synchronously before any await so early client
      // SSH banners/KEX bytes are buffered cleanly in the Duplex readable buffer.
      const wsDuplex = createWebSocketStream(ws, { allowHalfOpen: false });
      void (async () => {
        try {
          const located = await options.control.locateLocalContainer({
            runId: consumed.runId,
            workspaceId: consumed.workspaceId,
          });
          if (located === null) {
            wsDuplex.destroy();
            closeWs(4404, "workspace not running locally");
            return;
          }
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
        } catch {
          closeWs(1011, "failed to bridge local SSH");
        }
      })();
    });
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

const MAX_EARLY_FRAMES = 64;

const handleLoopbackTty = async (input: {
  readonly ws: WebSocket;
  readonly control: LoopbackWorkspaceControl;
  readonly runId: string;
  readonly workspaceId: string;
  readonly sealantSessionId?: string;
  readonly fromSequence: bigint;
  readonly onDone: () => void;
  readonly logError?: (line: string) => void;
}): Promise<void> => {
  let controlHandle: { readonly duplex: Duplex; readonly close: () => void } | null = null;
  let client: SealantClient | null = null;
  let activeSessionId: string | null = null;
  let activeChannel: { readonly destroy: () => void } | null = null;
  let wsClosed = false;
  const earlyFrames: Array<{ readonly raw: RawData; readonly isBinary: boolean }> = [];

  const dispatchMessage = (raw: RawData, isBinary: boolean) => {
    if (client === null || activeSessionId === null) return;
    if (isBinary) {
      const bytes = Buffer.isBuffer(raw)
        ? new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength)
        : Array.isArray(raw)
          ? new Uint8Array(Buffer.concat(raw))
          : new Uint8Array(raw);
      void client.writeSessionInput(activeSessionId, bytes).catch(() => undefined);
      return;
    }
    const text = rawDataToUtf8(raw);
    const resize = parseResizeFrame(text);
    if (resize !== null) {
      void client.resizePty(activeSessionId, resize.cols, resize.rows).catch(() => undefined);
    }
  };

  // Register WS handlers synchronously before any await so early client resize/input frames
  // arriving immediately after WS open are never dropped.
  input.ws.on("message", (raw: RawData, isBinary: boolean) => {
    if (client !== null && activeSessionId !== null) {
      dispatchMessage(raw, isBinary);
    } else if (earlyFrames.length < MAX_EARLY_FRAMES) {
      earlyFrames.push({ raw, isBinary });
    }
  });

  const cleanup = () => {
    try {
      client?.close();
    } catch {
      // ignore
    }
    client = null;
    try {
      controlHandle?.close();
    } catch {
      // ignore
    }
    controlHandle = null;
    input.onDone();
  };

  const onWsEnd = () => {
    wsClosed = true;
    activeChannel?.destroy();
    cleanup();
  };
  input.ws.on("close", onWsEnd);
  input.ws.on("error", onWsEnd);

  try {
    const located = await input.control.locateLocalContainer({
      runId: input.runId,
      workspaceId: input.workspaceId,
    });
    if (wsClosed) return;
    if (located === null) {
      input.ws.close(4404, "workspace not running locally");
      cleanup();
      return;
    }
    controlHandle = await input.control.openControlDuplex(located.resourceId);
    if (wsClosed) return;
    client = SealantClient.fromStream(controlHandle.duplex);

    // Resolve the exact `sealantd` daemon PTY session id. Sealant's control plane opens every
    // interactive PTY with `executionId = runId`, whereas Mend's `sealantSessionId` may carry
    // either that `runId`, a direct daemon session id, or a Sealant `sess_*` id.
    let sessionId: string | undefined;
    try {
      const listed = await client.listSessions();
      if (input.sealantSessionId !== undefined && input.sealantSessionId.length > 0) {
        sessionId =
          listed.sessions.find((s) => s.sessionId === input.sealantSessionId)?.sessionId ??
          listed.sessions.find((s) => s.executionId === input.sealantSessionId)?.sessionId ??
          listed.sessions.find((s) => s.executionId === input.runId)?.sessionId;
      } else {
        sessionId =
          listed.sessions.find((s) => s.executionId === input.runId)?.sessionId ??
          listed.sessions[0]?.sessionId;
      }
    } catch {
      sessionId = input.sealantSessionId;
    }
    if (
      (sessionId === undefined || sessionId.length === 0) &&
      input.sealantSessionId !== undefined
    ) {
      sessionId = input.sealantSessionId;
    }
    if (wsClosed) return;
    if (sessionId === undefined || sessionId.length === 0) {
      input.ws.close(4404, "no active PTY session in workspace");
      cleanup();
      return;
    }

    const { channel } = await client.attachSession(sessionId, {
      fromSequence: input.fromSequence,
    });
    activeSessionId = sessionId;
    activeChannel = channel;
    if (wsClosed) {
      channel.destroy();
      return;
    }

    for (const frame of earlyFrames.splice(0)) {
      dispatchMessage(frame.raw, frame.isBinary);
    }

    for await (const chunk of channel) {
      if (input.ws.readyState !== WebSocket.OPEN) break;
      input.ws.send(chunk, { binary: true });
    }
    if (input.ws.readyState === WebSocket.OPEN) {
      input.ws.send(JSON.stringify({ t: "end" }));
      input.ws.close(1000, "pty ended");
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

const handleLoopbackService = async (input: {
  readonly ws: WebSocket;
  readonly control: LoopbackWorkspaceControl;
  readonly runId: string;
  readonly workspaceId: string;
  readonly port: number;
  readonly onDone: () => void;
  readonly logError?: (line: string) => void;
}): Promise<void> => {
  let controlHandle: { readonly duplex: Duplex; readonly close: () => void } | null = null;
  let client: SealantClient | null = null;
  let activeChannel: {
    readonly isOutboundClosed: boolean;
    readonly write: (chunk: Uint8Array) => void;
    readonly end: () => void;
    readonly destroy: () => void;
  } | null = null;
  let wsClosed = false;
  const earlyFrames: Array<{ readonly raw: RawData; readonly isBinary: boolean }> = [];

  const dispatchMessage = (raw: RawData, isBinary: boolean) => {
    const channel = activeChannel;
    if (channel === null) return;
    if (isBinary) {
      if (channel.isOutboundClosed) return;
      const bytes = Buffer.isBuffer(raw)
        ? new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength)
        : Array.isArray(raw)
          ? new Uint8Array(Buffer.concat(raw))
          : new Uint8Array(raw);
      try {
        channel.write(bytes);
      } catch {
        // ignore
      }
      return;
    }
    const text = rawDataToUtf8(raw);
    if (isEofTextFrame(text)) {
      channel.end();
    }
  };

  input.ws.on("message", (raw: RawData, isBinary: boolean) => {
    if (activeChannel !== null) {
      dispatchMessage(raw, isBinary);
    } else if (earlyFrames.length < MAX_EARLY_FRAMES) {
      earlyFrames.push({ raw, isBinary });
    }
  });

  const cleanup = () => {
    try {
      client?.close();
    } catch {
      // ignore
    }
    client = null;
    try {
      controlHandle?.close();
    } catch {
      // ignore
    }
    controlHandle = null;
    input.onDone();
  };

  const onWsEnd = () => {
    wsClosed = true;
    activeChannel?.destroy();
    cleanup();
  };
  input.ws.on("close", onWsEnd);
  input.ws.on("error", onWsEnd);

  try {
    const located = await input.control.locateLocalContainer({
      runId: input.runId,
      workspaceId: input.workspaceId,
    });
    if (wsClosed) return;
    if (located === null) {
      input.ws.close(4404, "workspace not running locally");
      cleanup();
      return;
    }
    controlHandle = await input.control.openControlDuplex(located.resourceId);
    if (wsClosed) return;
    client = SealantClient.fromStream(controlHandle.duplex);

    let opened;
    try {
      opened = await client.openForward("127.0.0.1", input.port);
    } catch {
      // Mirror Mend's ForwardAdapter fallback: retry via container network address if loopback refused.
      opened = await client.openForward("docker", input.port);
    }

    const { channel } = opened;
    activeChannel = channel;
    if (wsClosed) {
      channel.destroy();
      return;
    }

    for (const frame of earlyFrames.splice(0)) {
      dispatchMessage(frame.raw, frame.isBinary);
    }

    for await (const chunk of channel) {
      if (input.ws.readyState !== WebSocket.OPEN) break;
      input.ws.send(chunk, { binary: true });
    }
    if (input.ws.readyState === WebSocket.OPEN) {
      input.ws.close(1000, "forward ended");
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
