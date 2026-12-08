import * as fs from "node:fs";
import * as http from "node:http";
import { createRequire } from "node:module";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";

import { Effect, Redacted } from "effect";
import { afterEach, describe, expect, it } from "vitest";

import type { StoredNodeConfig } from "./config.ts";
import { runNodeDaemon } from "./daemon.ts";
import { type DockerNodeRuntime, NodeRuntimeError } from "./docker-runtime.ts";
import {
  decodeJsonPayload,
  decodeNodeFrame,
  encodeJsonPayload,
  encodeNodeFrame,
  NODE_WS_CLOSE_REPLACED,
  NODE_WS_CLOSE_REVOKED,
  NODE_WS_SUBPROTOCOL,
  type NodeFrame,
} from "./protocol.ts";

interface TestWsClient {
  send(data: Uint8Array, options?: { readonly binary?: boolean }): void;
  close(code?: number, reason?: string): void;
  on(
    event: "message",
    listener: (data: Buffer | ArrayBuffer | Array<Buffer>, isBinary: boolean) => void,
  ): void;
}

interface TestWsServer {
  close(cb?: () => void): void;
  on(event: "connection", listener: (ws: TestWsClient, req: http.IncomingMessage) => void): void;
}

type WsServerCtor = new (options: {
  readonly server: http.Server;
  readonly path: string;
  readonly handleProtocols?: (protocols: Set<string>) => string | false;
}) => TestWsServer;

const require = createRequire(import.meta.url);
const isWsServerCtor = (value: unknown): value is WsServerCtor => typeof value === "function";

const loadWsServerCtor = (): WsServerCtor => {
  const loaded: unknown = require("ws");
  const candidate =
    (typeof loaded === "object" || typeof loaded === "function") &&
    loaded !== null &&
    "WebSocketServer" in loaded
      ? Reflect.get(loaded, "WebSocketServer")
      : undefined;
  if (!isWsServerCtor(candidate)) throw new Error("Missing WebSocketServer in ws");
  return candidate;
};

const cleanupTasks: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const fn of cleanupTasks.splice(0).toReversed()) {
    await fn();
  }
});

const startTestWsServer = async (
  onConnection: (ws: TestWsClient, req: http.IncomingMessage) => void,
): Promise<string> => {
  const server = http.createServer();
  const WsServer = loadWsServerCtor();
  const wss = new WsServer({
    server,
    path: "/api/nodes/connect",
    handleProtocols: (protocols) =>
      protocols.has(NODE_WS_SUBPROTOCOL) ? NODE_WS_SUBPROTOCOL : false,
  });
  wss.on("connection", onConnection);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("Expected TCP port");
  cleanupTasks.push(async () => {
    await new Promise<void>((resolve) => wss.close(() => resolve()));
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  return `http://127.0.0.1:${address.port}`;
};

const makeConfig = (serverUrl: string): StoredNodeConfig => ({
  version: 1,
  serverUrl,
  nodeId: "node_test_1",
  nodeName: "test-pc",
  organizationId: "org_1",
  nodeToken: Redacted.make("secret_node_token_for_daemon_tests"),
});

describe("mend node outbound WSS daemon", () => {
  it("authenticates, sends capabilities heartbeat, handles RPC + control stream, and stops cleanly on 4001 revocation without reconnecting", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mend-node-daemon-"));
    cleanupTasks.push(async () => {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });
    const sockPath = path.join(tmpDir, "control.sock");
    const echoServer = net.createServer((socket) => {
      socket.on("data", (chunk) => {
        socket.write(Buffer.concat([Buffer.from("echo:"), chunk]));
      });
    });
    await new Promise<void>((resolve) => echoServer.listen(sockPath, resolve));
    cleanupTasks.push(() => new Promise<void>((resolve) => echoServer.close(() => resolve())));

    let connections = 0;
    let sawAuthHeader = "";
    let sawHeartbeat = false;
    let sawRpcResult: unknown;
    let sawControlEcho = "";
    let stoppedManaged = 0;

    const serverUrl = await startTestWsServer((ws, req) => {
      connections += 1;
      sawAuthHeader = req.headers.authorization ?? "";
      ws.on("message", (raw, isBinary) => {
        if (!isBinary) return;
        const buf = Buffer.isBuffer(raw)
          ? new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength)
          : new Uint8Array(0);
        const decoded = decodeNodeFrame(buf);
        if (!decoded.ok) return;
        const frame: NodeFrame = decoded.frame;
        if (frame.kind === "event") {
          const event = decodeJsonPayload(frame.payload);
          const eventType =
            typeof event === "object" && event !== null && "type" in event
              ? Reflect.get(event, "type")
              : undefined;
          if (eventType === "heartbeat" && !sawHeartbeat) {
            sawHeartbeat = true;
            // Send one RPC request and open one control stream (with immediate data!).
            ws.send(
              encodeNodeFrame({
                kind: "rpc-request",
                streamId: 11,
                payload: encodeJsonPayload({ method: "inspect", params: { resourceId: "c1" } }),
              }),
              { binary: true },
            );
            ws.send(
              encodeNodeFrame({
                kind: "control-open",
                streamId: 22,
                payload: encodeJsonPayload({ resourceId: "c1", runId: "run_1" }),
              }),
              { binary: true },
            );
            ws.send(
              encodeNodeFrame({
                kind: "control-data",
                streamId: 22,
                payload: Buffer.from("ping-control", "utf8"),
              }),
              { binary: true },
            );
          }
        } else if (frame.kind === "rpc-response" && frame.streamId === 11) {
          sawRpcResult = decodeJsonPayload(frame.payload);
        } else if (frame.kind === "control-data" && frame.streamId === 22) {
          sawControlEcho += Buffer.from(frame.payload).toString("utf8");
          if (sawControlEcho === "echo:ping-control" && sawRpcResult !== undefined) {
            // Revoke the node with 4001 -> daemon must stop cleanly without reconnecting.
            ws.close(NODE_WS_CLOSE_REVOKED, "revoked in test");
          }
        }
      });
    });

    const runtime: DockerNodeRuntime = {
      probeCapabilities: () =>
        Effect.succeed({
          runtimes: ["docker"],
          os: "linux",
          arch: "amd64",
          cpuCount: 4,
          memoryBytes: 8_000_000_000,
          diskFreeBytes: 10_000_000_000,
          cachedImageDigests: [],
          nodeAgentVersion: "0.36.0",
        }),
      handleRpc: (method) =>
        method === "inspect"
          ? Effect.succeed({ state: "running", platformState: "running" })
          : Effect.fail(new NodeRuntimeError({ code: "bad", message: "bad" })),
      openControlSocket: () =>
        Effect.acquireRelease(
          Effect.callback<net.Socket, NodeRuntimeError>((resume) => {
            const sock = net.createConnection(sockPath);
            sock.once("connect", () => resume(Effect.succeed(sock)));
            sock.once("error", (err) =>
              resume(Effect.fail(new NodeRuntimeError({ code: "err", message: err.message }))),
            );
          }),
          (sock) => Effect.sync(() => void sock.destroy()),
        ),
      openForwardSocket: () =>
        Effect.fail(new NodeRuntimeError({ code: "unused", message: "unused" })),
      watchExits: () => Effect.void,
      reconcileRunningContainers: () => Effect.void,
      closeRelays: () => Effect.void,
      stopAllManagedContainers: () =>
        Effect.sync(() => {
          stoppedManaged += 1;
          return [];
        }),
    };

    const outcome = await Effect.runPromise(
      runNodeDaemon({
        config: makeConfig(serverUrl),
        runtime,
        timing: {
          heartbeatIntervalMs: 60_000,
          initialBackoffMs: 20,
          maxBackoffMs: 100,
        },
      }),
    );

    expect(outcome.outcome).toBe("revoked");
    expect(connections).toBe(1);
    expect(sawAuthHeader).toBe("Bearer secret_node_token_for_daemon_tests");
    expect(sawHeartbeat).toBe(true);
    expect(sawRpcResult).toEqual({
      ok: true,
      result: { state: "running", platformState: "running" },
    });
    expect(sawControlEcho).toBe("echo:ping-control");
    expect(stoppedManaged).toBe(1);
  });

  it("exits cleanly on persistent 1012 replacement instead of flapping forever", async () => {
    let connections = 0;
    const serverUrl = await startTestWsServer((ws) => {
      connections += 1;
      ws.close(NODE_WS_CLOSE_REPLACED, "replaced by newer daemon");
    });

    const runtime: DockerNodeRuntime = {
      probeCapabilities: () =>
        Effect.succeed({
          runtimes: ["docker"],
          os: "linux",
          arch: "amd64",
          cpuCount: 4,
          memoryBytes: 8_000_000_000,
          diskFreeBytes: 10_000_000_000,
          cachedImageDigests: [],
          nodeAgentVersion: "0.36.0",
        }),
      handleRpc: () => Effect.succeed({}),
      openControlSocket: () =>
        Effect.fail(new NodeRuntimeError({ code: "unused", message: "unused" })),
      openForwardSocket: () =>
        Effect.fail(new NodeRuntimeError({ code: "unused", message: "unused" })),
      watchExits: () => Effect.void,
      reconcileRunningContainers: () => Effect.void,
      closeRelays: () => Effect.void,
      stopAllManagedContainers: () => Effect.succeed([]),
    };

    const outcome = await Effect.runPromise(
      runNodeDaemon({
        config: makeConfig(serverUrl),
        runtime,
        timing: {
          replacedHoldOffMs: 10,
          maxReplacedRetries: 2,
          healthyResetMs: 5_000,
        },
      }),
    );

    expect(outcome.outcome).toBe("replaced");
    expect(connections).toBe(2);
  });

  it("reconnects after a transient disconnect and then exits cleanly on 4001", async () => {
    let connections = 0;
    const serverUrl = await startTestWsServer((ws) => {
      connections += 1;
      if (connections === 1) {
        ws.close(1011, "transient server restart");
      } else {
        ws.close(NODE_WS_CLOSE_REVOKED, "revoked after reconnect");
      }
    });

    const runtime: DockerNodeRuntime = {
      probeCapabilities: () =>
        Effect.succeed({
          runtimes: ["docker"],
          os: "linux",
          arch: "amd64",
          cpuCount: 4,
          memoryBytes: 8_000_000_000,
          diskFreeBytes: 10_000_000_000,
          cachedImageDigests: [],
          nodeAgentVersion: "0.36.0",
        }),
      handleRpc: () => Effect.succeed({}),
      openControlSocket: () =>
        Effect.fail(new NodeRuntimeError({ code: "unused", message: "unused" })),
      openForwardSocket: () =>
        Effect.fail(new NodeRuntimeError({ code: "unused", message: "unused" })),
      watchExits: () => Effect.void,
      reconcileRunningContainers: () => Effect.void,
      closeRelays: () => Effect.void,
      stopAllManagedContainers: () => Effect.succeed([]),
    };

    const outcome = await Effect.runPromise(
      runNodeDaemon({
        config: makeConfig(serverUrl),
        runtime,
        timing: {
          initialBackoffMs: 10,
          maxBackoffMs: 25,
        },
      }),
    );

    expect(outcome.outcome).toBe("revoked");
    expect(connections).toBe(2);
  });

  it("multiplexes resource-tunnel RPCs and bidirectional resource-datagram frames over WSS", async () => {
    let configureAck: unknown = null;
    let sawOutboundDatagram: { readonly streamId: number; readonly text: string } | null = null;
    const serverUrl = await startTestWsServer((ws) => {
      ws.on("message", (raw) => {
        const bytes = Buffer.isBuffer(raw)
          ? new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength)
          : new Uint8Array();
        const decoded = decodeNodeFrame(bytes);
        if (!decoded.ok) return;
        const { frame } = decoded;
        if (frame.kind === "event") {
          ws.send(
            encodeNodeFrame({
              kind: "rpc-request",
              streamId: 501,
              payload: encodeJsonPayload({
                method: "resource-tunnel.configure",
                params: { runId: "run_dgram", streamId: 77, keyGeneration: 1 },
              }),
            }),
          );
          return;
        }
        if (frame.kind === "rpc-response" && frame.streamId === 501) {
          configureAck = decodeJsonPayload(frame.payload);
          ws.send(
            encodeNodeFrame({
              kind: "resource-datagram",
              streamId: 77,
              payload: new TextEncoder().encode("wg-in-1"),
            }),
          );
          return;
        }
        if (frame.kind === "resource-datagram" && frame.streamId === 77) {
          sawOutboundDatagram = {
            streamId: frame.streamId,
            text: new TextDecoder().decode(frame.payload),
          };
          ws.close(NODE_WS_CLOSE_REVOKED, "done");
        }
      });
    });

    let sendOutbound: ((streamId: number, payload: Uint8Array) => void) | null = null;
    const runtime: DockerNodeRuntime = {
      probeCapabilities: () =>
        Effect.succeed({
          runtimes: ["docker"],
          os: "linux",
          arch: "amd64",
          cpuCount: 4,
          memoryBytes: 8_000_000_000,
          diskFreeBytes: 10_000_000_000,
          cachedImageDigests: [],
          nodeAgentVersion: "0.36.0",
        }),
      handleRpc: (method, params) => {
        if (method === "resource-tunnel.configure") {
          return Effect.succeed({
            accepted: true,
            runId: params?.["runId"],
            streamId: params?.["streamId"],
            keyGeneration: params?.["keyGeneration"],
          });
        }
        return Effect.succeed({});
      },
      openControlSocket: () =>
        Effect.fail(new NodeRuntimeError({ code: "unused", message: "unused" })),
      openForwardSocket: () =>
        Effect.fail(new NodeRuntimeError({ code: "unused", message: "unused" })),
      watchExits: () => Effect.void,
      watchSidecarRestarts: () => Effect.void,
      deliverResourceDatagram: (streamId, payload) => {
        const text = new TextDecoder().decode(payload);
        sendOutbound?.(streamId, new TextEncoder().encode(`echo:${text}`));
      },
      attachResourceDatagramSender: (sender) => {
        sendOutbound = sender;
        return () => {
          if (sendOutbound === sender) sendOutbound = null;
        };
      },
      reconcileRunningContainers: () => Effect.void,
      closeRelays: () => Effect.void,
      stopAllManagedContainers: () => Effect.succeed([]),
    };

    const outcome = await Effect.runPromise(
      runNodeDaemon({
        config: makeConfig(serverUrl),
        runtime,
        timing: { heartbeatIntervalMs: 60_000 },
      }),
    );

    expect(outcome.outcome).toBe("revoked");
    expect(configureAck).toEqual({
      ok: true,
      result: { accepted: true, runId: "run_dgram", streamId: 77, keyGeneration: 1 },
    });
    expect(sawOutboundDatagram).toEqual({ streamId: 77, text: "echo:wg-in-1" });
  });
});
