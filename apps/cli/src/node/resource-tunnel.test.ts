import * as crypto from "node:crypto";
import * as dgram from "node:dgram";
import * as fs from "node:fs";
import * as http from "node:http";
import { createRequire } from "node:module";
import * as os from "node:os";
import * as path from "node:path";

import { Effect, Redacted } from "effect";
import { afterEach, describe, expect, it } from "vitest";

import type { StoredNodeConfig } from "./config.ts";
import { runNodeDaemon } from "./daemon.ts";
import { createDockerNodeRuntime } from "./docker-runtime.ts";
import {
  decodeJsonPayload,
  decodeNodeFrame,
  encodeJsonPayload,
  encodeNodeFrame,
  NODE_WS_CLOSE_REVOKED,
  NODE_WS_SUBPROTOCOL,
  type NodeResourceTunnelConfigureParams,
} from "./protocol.ts";
import {
  buildLocalGatewayDockerCreateArgs,
  createNodeResourceTunnelClient,
  deriveWireGuardPublicKey,
  RESOURCE_TUNNEL_CIDR,
  RESOURCE_TUNNEL_CLIENT_IP,
  RESOURCE_TUNNEL_DNS_IP,
  RESOURCE_TUNNEL_GATEWAY_IP,
  validateResourceTunnelConfigure,
  type LocalGatewayEndpoint,
  type NodeResourceTunnelGatewayController,
} from "./resource-tunnel.ts";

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

const generateWireGuardKeypair = (): {
  readonly privateKey: string;
  readonly publicKey: string;
} => {
  const { privateKey, publicKey } = crypto.generateKeyPairSync("x25519");
  const privDer = privateKey.export({ format: "der", type: "pkcs8" });
  const pubDer = publicKey.export({ format: "der", type: "spki" });
  const rawPriv = privDer.subarray(privDer.length - 32);
  const rawPub = pubDer.subarray(pubDer.length - 32);
  return {
    privateKey: rawPriv.toString("base64"),
    publicKey: rawPub.toString("base64"),
  };
};

const makeConfigureParams = (
  overrides: Partial<NodeResourceTunnelConfigureParams> = {},
): NodeResourceTunnelConfigureParams => {
  const client = generateWireGuardKeypair();
  const gateway = generateWireGuardKeypair();
  const reachSubnet = overrides.reachSubnet ?? "10.220.4.0/27";
  return {
    format: "sealant-node-resource-tunnel-v1",
    runId: "run-alpha",
    nodeId: "node-1",
    streamId: 42,
    keyGeneration: 1,
    tunnelCidr: RESOURCE_TUNNEL_CIDR,
    gatewayIp: RESOURCE_TUNNEL_GATEWAY_IP,
    clientIp: RESOURCE_TUNNEL_CLIENT_IP,
    dnsIp: RESOURCE_TUNNEL_DNS_IP,
    mtu: 1280,
    keepaliveSeconds: 25,
    gatewayPublicKey: gateway.publicKey,
    clientPublicKey: client.publicKey,
    clientPrivateKey: client.privateKey,
    reachSubnet,
    allowedIps: [reachSubnet, `${RESOURCE_TUNNEL_GATEWAY_IP}/32`],
    aliases: ["db", "redis"],
    ...overrides,
  };
};

const cleanupTasks: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const fn of cleanupTasks.splice(0).toReversed()) {
    await fn();
  }
});

const makeTempStateDir = (): string => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mend-node-tunnel-test-"));
  cleanupTasks.push(async () => {
    await fs.promises.rm(dir, { recursive: true, force: true });
  });
  return dir;
};

const startUdpEchoServer = async (): Promise<{
  readonly host: "127.0.0.1";
  readonly port: number;
}> => {
  const socket = dgram.createSocket("udp4");
  socket.on("message", (msg, rinfo) => {
    const reply = Buffer.concat([Buffer.from("echo:"), msg]);
    socket.send(reply, rinfo.port, rinfo.address);
  });
  await new Promise<void>((resolve) => socket.bind(0, "127.0.0.1", resolve));
  const addr = socket.address();
  cleanupTasks.push(
    () =>
      new Promise<void>((resolve) => {
        socket.close(() => resolve());
      }),
  );
  return { host: "127.0.0.1", port: addr.port };
};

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

describe("paired-node resource tunnel validation & hardening", () => {
  it("validates X25519 key binding, RFC1918 /27 reachSubnet, aliases, and refuses bad configs", async () => {
    const valid = makeConfigureParams();
    expect(deriveWireGuardPublicKey(Redacted.make(valid.clientPrivateKey))).toBe(
      valid.clientPublicKey,
    );
    const parsed = await Effect.runPromise(validateResourceTunnelConfigure(valid, "node-1"));
    expect(parsed.runId).toBe("run-alpha");
    expect(parsed.aliases).toEqual(["db", "redis"]);

    // Wrong nodeId must fail closed.
    const wrongNodeExit = await Effect.runPromiseExit(
      validateResourceTunnelConfigure(valid, "node-other"),
    );
    expect(wrongNodeExit._tag).toBe("Failure");

    // Mismatched clientPublicKey must fail closed (wrong private key / tampering).
    const other = generateWireGuardKeypair();
    const mismatchExit = await Effect.runPromiseExit(
      validateResourceTunnelConfigure({ ...valid, clientPublicKey: other.publicKey }, "node-1"),
    );
    expect(mismatchExit._tag).toBe("Failure");

    // Non-RFC1918 or non-/27 reachSubnet must be rejected.
    for (const badSubnet of ["8.8.8.0/27", "10.220.4.0/24", "10.220.4.1/27", "169.254.0.0/27"]) {
      const exit = await Effect.runPromiseExit(
        validateResourceTunnelConfigure(
          {
            ...valid,
            reachSubnet: badSubnet,
            allowedIps: [badSubnet, `${RESOURCE_TUNNEL_GATEWAY_IP}/32`],
          },
          "node-1",
        ),
      );
      expect(exit._tag).toBe("Failure");
    }

    // Invalid alias characters must be rejected.
    const badAliasExit = await Effect.runPromiseExit(
      validateResourceTunnelConfigure({ ...valid, aliases: ["db; rm -rf /"] }, "node-1"),
    );
    expect(badAliasExit._tag).toBe("Failure");
  });

  it("hardens local gateway container create args, requires immutable digest, and never places private keys in argv", async () => {
    const digestImage = `ghcr.io/sealant-sh/boat-tunnel@sha256:${"a".repeat(64)}`;
    const args = await Effect.runPromise(
      buildLocalGatewayDockerCreateArgs({
        nodeId: "node-1",
        runId: "run-alpha",
        keyGeneration: 1,
        workspaceNetwork: "mend-node-net-test",
        gatewayImage: digestImage,
      }),
    );
    expect(args).toContain("--cap-drop");
    expect(args).toContain("ALL");
    expect(args).toContain("--cap-add");
    expect(args).toContain("NET_ADMIN");
    expect(args).toContain("--read-only");
    expect(args).toContain("--security-opt");
    expect(args).toContain("no-new-privileges:true");
    expect(args).toContain("--publish");
    expect(args).toContain("127.0.0.1:0:51820/udp");
    expect(args.join(" ")).not.toContain("PRIVATE_KEY");

    // Unpinned mutable tag must fail closed.
    const unpinnedExit = await Effect.runPromiseExit(
      buildLocalGatewayDockerCreateArgs({
        nodeId: "node-1",
        runId: "run-alpha",
        keyGeneration: 1,
        workspaceNetwork: "mend-node-net-test",
        gatewayImage: "ghcr.io/sealant-sh/boat-tunnel:latest",
      }),
    );
    expect(unpinnedExit._tag).toBe("Failure");
  });
});

describe("paired-node resource tunnel client lifecycle & live WSS↔UDP datagram bridge", () => {
  it("handles idempotent configure, monotonic key rotation, downgrade refusal, live UDP↔WSS echo, and revocation teardown", async () => {
    const echo = await startUdpEchoServer();
    const events: Array<string> = [];
    const controller: NodeResourceTunnelGatewayController = {
      ensureSidecar: (config, options) =>
        Effect.sync(() => {
          events.push(
            `ensureSidecar:${config.runId}:gen=${config.keyGeneration}:replace=${String(options.replace)}`,
          );
          return {
            containerName: `gw-${config.runId}`,
            networkName: `net-${config.runId}`,
            udpHost: echo.host,
            udpPort: echo.port,
          } satisfies LocalGatewayEndpoint;
        }),
      removeSidecar: (runId) =>
        Effect.sync(() => {
          events.push(`removeSidecar:${runId}`);
        }),
      removeAllSidecars: () =>
        Effect.sync(() => {
          events.push("removeAllSidecars");
          return ["gw-run-alpha"];
        }),
    };

    const client = createNodeResourceTunnelClient({ nodeId: "node-1", controller });
    const outgoing: Array<{ readonly streamId: number; readonly bytes: Uint8Array }> = [];
    client.attachDatagramSink((streamId, datagram) => {
      outgoing.push({ streamId, bytes: new Uint8Array(datagram) });
    });

    const gen1 = makeConfigureParams({ nodeId: "node-1", keyGeneration: 1, streamId: 17 });
    const ack1 = await Effect.runPromise(client.configure(gen1));
    expect(ack1).toEqual({
      runId: "run-alpha",
      streamId: 17,
      keyGeneration: 1,
      accepted: true,
    });

    // Idempotent replay of the exact same generation does not recreate the gateway.
    const ackReplay = await Effect.runPromise(client.configure(gen1));
    expect(ackReplay.keyGeneration).toBe(1);
    expect(events).toEqual(["ensureSidecar:run-alpha:gen=1:replace=false"]);

    // Live datagram inbound from WSS -> host UDP -> echo server -> outbound WSS sink.
    client.handleInboundDatagram(17, new TextEncoder().encode("wg-handshake-1"));
    await new Promise<void>((resolve, reject) => {
      const deadline = Date.now() + 2_000;
      const poll = () => {
        if (outgoing.length > 0) return resolve();
        if (Date.now() > deadline) return reject(new Error("timed out waiting for UDP echo"));
        setTimeout(poll, 10);
      };
      poll();
    });
    expect(outgoing[0]?.streamId).toBe(17);
    expect(new TextDecoder().decode(outgoing[0]?.bytes)).toBe("echo:wg-handshake-1");

    // Monotonic key rotation succeeds and replaces sidecar.
    const gen2 = makeConfigureParams({ nodeId: "node-1", keyGeneration: 2, streamId: 17 });
    const ack2 = await Effect.runPromise(client.configure(gen2));
    expect(ack2.keyGeneration).toBe(2);
    expect(events).toEqual([
      "ensureSidecar:run-alpha:gen=1:replace=false",
      "ensureSidecar:run-alpha:gen=2:replace=true",
    ]);

    // Stale/downgrade keyGeneration is refused fail-closed.
    const downgradeExit = await Effect.runPromiseExit(client.configure(gen1));
    expect(downgradeExit._tag).toBe("Failure");

    // Active network info is exposed for workspace launch attachment.
    expect(client.activeNetworkForRun("run-alpha")).toEqual({
      runId: "run-alpha",
      containerName: "gw-run-alpha",
      networkName: "net-run-alpha",
      dnsIp: RESOURCE_TUNNEL_DNS_IP,
      reachSubnet: "10.220.4.0/27",
      streamId: 17,
      keyGeneration: 2,
    });

    // Revocation sweeps all active tunnels and closes UDP sockets.
    await Effect.runPromise(client.teardownAll());
    expect(client.activeNetworkForRun("run-alpha")).toBeUndefined();
    expect(events).toContain("removeAllSidecars");
  });

  it("bridges resource-tunnel RPCs and kind=10 resource-datagrams end-to-end through runNodeDaemon and tears down on 4001 revocation", async () => {
    const echo = await startUdpEchoServer();
    const stateDir = makeTempStateDir();
    const tornDown: Array<string> = [];
    const controller: NodeResourceTunnelGatewayController = {
      ensureSidecar: (config) =>
        Effect.succeed({
          containerName: `gw-${config.runId}`,
          networkName: `net-${config.runId}`,
          udpHost: echo.host,
          udpPort: echo.port,
        }),
      removeSidecar: (runId) =>
        Effect.sync(() => {
          tornDown.push(runId);
        }),
      removeAllSidecars: () =>
        Effect.sync(() => {
          tornDown.push("ALL");
          return [];
        }),
    };
    const baseRuntime = createDockerNodeRuntime({
      nodeId: "node-e2e",
      stateDir,
      agentVersion: "0.36.0-test",
      resourceTunnelGatewayController: controller,
      commandRunner: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
    });
    const runtime = {
      ...baseRuntime,
      watchExits: () => Effect.void,
      reconcileRunningContainers: () => Effect.void,
      probeCapabilities: () =>
        Effect.succeed({
          runtimes: ["docker" as const],
          os: "linux" as const,
          arch: "x86_64" as const,
          cpuCount: 4,
          memoryBytes: 8_000_000_000,
          diskFreeBytes: 10_000_000_000,
          cachedImageDigests: [],
          nodeAgentVersion: "0.36.0-test",
        }),
    };

    const receivedFrames: Array<{
      readonly kind: string;
      readonly streamId: number;
      readonly payload: Uint8Array;
    }> = [];
    const configParams = makeConfigureParams({
      nodeId: "node-e2e",
      runId: "run-wss-e2e",
      streamId: 99,
    });

    let sentConfigure = false;
    const serverUrl = await startTestWsServer((ws) => {
      ws.on("message", (raw, isBinary) => {
        if (!isBinary) return;
        const buf = Buffer.isBuffer(raw)
          ? new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength)
          : new Uint8Array(0);
        const decoded = decodeNodeFrame(buf);
        if (!decoded.ok) return;
        const frame = decoded.frame;
        receivedFrames.push(frame);
        if (frame.kind === "event" && !sentConfigure) {
          const event = decodeJsonPayload(frame.payload);
          if (
            typeof event === "object" &&
            event !== null &&
            "type" in event &&
            event.type === "heartbeat"
          ) {
            sentConfigure = true;
            ws.send(
              encodeNodeFrame({
                kind: "rpc-request",
                streamId: 11,
                payload: encodeJsonPayload({
                  method: "resource-tunnel.configure",
                  params: configParams,
                }),
              }),
              { binary: true },
            );
          }
        } else if (frame.kind === "rpc-response" && frame.streamId === 11) {
          const parsed = decodeJsonPayload(frame.payload);
          if (typeof parsed === "object" && parsed !== null && "ok" in parsed && parsed.ok) {
            ws.send(
              encodeNodeFrame({
                kind: "resource-datagram",
                streamId: 99,
                payload: new TextEncoder().encode("ping-wg"),
              }),
              { binary: true },
            );
          }
        } else if (frame.kind === "resource-datagram" && frame.streamId === 99) {
          ws.close(NODE_WS_CLOSE_REVOKED, "revoked");
        }
      });
    });

    const config: StoredNodeConfig = {
      version: 1,
      nodeId: "node-e2e",
      nodeName: "test-pc",
      organizationId: null,
      serverUrl,
      nodeToken: Redacted.make("slnt_node_test"),
    };

    const result = await Effect.runPromise(
      runNodeDaemon({
        config,
        runtime,
        timing: {
          heartbeatIntervalMs: 60_000,
          initialBackoffMs: 20,
          maxBackoffMs: 100,
        },
      }),
    );

    expect(result.outcome).toBe("revoked");
    const echoed = receivedFrames.find((f) => f.kind === "resource-datagram" && f.streamId === 99);
    expect(echoed).toBeDefined();
    expect(new TextDecoder().decode(echoed!.payload)).toBe("echo:ping-wg");
    expect(tornDown).toContain("ALL");
  });

  it("refuses non-loopback forward host targets on paired-node forward-open", async () => {
    const runtime = createDockerNodeRuntime({
      nodeId: "node-guard",
      stateDir: makeTempStateDir(),
      agentVersion: "0.36.0-test",
      commandRunner: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
    });
    const exit = await Effect.runPromiseExit(
      Effect.scoped(
        runtime.openForwardSocket({
          resourceId: "c".repeat(64),
          host: "192.168.1.50",
          port: 3000,
          protocol: "tcp",
        }),
      ),
    );
    expect(exit._tag).toBe("Failure");
  });
});
