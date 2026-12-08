import { generateKeyPairSync } from "node:crypto";
import dgram from "node:dgram";
import * as fs from "node:fs";
import net from "node:net";
import * as os from "node:os";
import * as path from "node:path";

import { Effect, Result } from "effect";
import { afterEach, describe, expect, it } from "vitest";

import { createDockerNodeRuntime } from "./docker-runtime.ts";
import {
  allocatePerRunBridgeSubnet,
  createResourceTunnelManager,
  DEFAULT_RESOURCE_TUNNEL_GATEWAY_IMAGE,
  RESOURCE_TUNNEL_GATEWAY_IP_LABEL,
  RESOURCE_TUNNEL_NETWORK_LABEL,
  RESOURCE_TUNNEL_OWNER_LABEL,
  RESOURCE_TUNNEL_REACH_SUBNET_LABEL,
  resourceTunnelBinding,
  resourceTunnelGatewayName,
  resourceTunnelNetworkName,
  type TunnelCommandRunner,
} from "./resource-tunnel.ts";

const makeKeyPair = () => {
  const pair = generateKeyPairSync("x25519");
  return {
    privateKey: pair.privateKey
      .export({ format: "der", type: "pkcs8" })
      .subarray(-32)
      .toString("base64"),
    publicKey: pair.publicKey
      .export({ format: "der", type: "spki" })
      .subarray(-32)
      .toString("base64"),
  };
};

const parseJsonRecord = (raw: string | undefined): Record<string, unknown> => {
  const parsed: unknown = JSON.parse(raw ?? "{}");
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return {};
  return Object.fromEntries(Object.entries(parsed));
};

const makeConfigureParams = (
  overrides: Partial<Record<string, unknown>> = {},
): Record<string, unknown> => {
  const gw = makeKeyPair();
  const client = makeKeyPair();
  const reachSubnet =
    typeof overrides["reachSubnet"] === "string" ? overrides["reachSubnet"] : "10.250.1.0/27";
  return {
    format: "sealant-node-resource-tunnel-v1",
    runId: "run_tunnel_1",
    nodeId: "node_pc_1",
    streamId: 42,
    keyGeneration: 1,
    tunnelCidr: "100.127.255.252/30",
    gatewayIp: "100.127.255.253",
    clientIp: "100.127.255.254",
    dnsIp: "100.127.255.253",
    mtu: 1380,
    keepaliveSeconds: 25,
    gatewayPublicKey: gw.publicKey,
    clientPublicKey: client.publicKey,
    clientPrivateKey: client.privateKey,
    reachSubnet,
    allowedIps: [reachSubnet, "100.127.255.253/32"],
    aliases: ["db", "cache"],
    ...overrides,
  };
};

interface FakeDockerState {
  readonly commands: Array<{ readonly args: ReadonlyArray<string>; readonly input?: string }>;
  readonly networks: Map<
    string,
    {
      readonly subnet: string;
      readonly labels: Record<string, string>;
      containers: number;
    }
  >;
  readonly sidecars: Map<
    string,
    {
      readonly id: string;
      readonly name: string;
      running: boolean;
      readonly labels: Record<string, string>;
      readonly image: string;
      readonly relayMountHostDir?: string;
      lastConfigured?: Record<string, unknown>;
    }
  >;
  readonly runner: TunnelCommandRunner;
}

const createFakeTunnelDocker = (options?: {
  readonly onConfigure?: () => Promise<void>;
}): FakeDockerState => {
  const commands: Array<{ readonly args: ReadonlyArray<string>; readonly input?: string }> = [];
  const networks = new Map<
    string,
    { readonly subnet: string; readonly labels: Record<string, string>; containers: number }
  >();
  const sidecars = new Map<
    string,
    {
      readonly id: string;
      readonly name: string;
      running: boolean;
      readonly labels: Record<string, string>;
      readonly image: string;
      readonly relayMountHostDir?: string;
      lastConfigured?: Record<string, unknown>;
    }
  >();

  const runner: TunnelCommandRunner = async (_cmd, args, opts) => {
    commands.push({ args: [...args], ...(opts?.input === undefined ? {} : { input: opts.input }) });
    if (args[0] === "image" && args[1] === "inspect") {
      return { stdout: "sha256:ok\n", stderr: "", exitCode: 0 };
    }
    if (args[0] === "network" && args[1] === "ls") {
      return { stdout: [...networks.keys()].join("\n"), stderr: "", exitCode: 0 };
    }
    if (args[0] === "network" && args[1] === "inspect") {
      const fmtIdx = args.indexOf("--format");
      const fmt = fmtIdx >= 0 ? (args[fmtIdx + 1] ?? "") : "";
      const sepIdx = args.indexOf("--");
      const targets = sepIdx >= 0 ? args.slice(sepIdx + 1) : args.slice(fmtIdx + 2);
      if (fmt.includes("IPAM.Config") && !fmt.includes("Labels")) {
        const subnets = targets
          .map((t) => networks.get(t)?.subnet ?? "")
          .filter((s) => s.length > 0);
        return { stdout: subnets.join("\n"), stderr: "", exitCode: 0 };
      }
      const name = targets[0] ?? "";
      const netEntry = networks.get(name);
      if (netEntry === undefined) {
        return { stdout: "", stderr: `Error: No such network: ${name}`, exitCode: 1 };
      }
      if (fmt.includes("len .Containers")) {
        return {
          stdout: `${netEntry.labels[RESOURCE_TUNNEL_OWNER_LABEL] ?? ""}\t${netEntry.labels["mend.node.node_id"] ?? ""}\t${String(netEntry.containers)}\n`,
          stderr: "",
          exitCode: 0,
        };
      }
      return {
        stdout: `${netEntry.labels[RESOURCE_TUNNEL_OWNER_LABEL] ?? ""}\t${netEntry.labels["mend.node.node_id"] ?? ""}\t${netEntry.labels["mend.node.run_id"] ?? ""}\t${netEntry.subnet}\n`,
        stderr: "",
        exitCode: 0,
      };
    }
    if (args[0] === "network" && args[1] === "create") {
      const labels: Record<string, string> = {};
      let subnet = "";
      for (let i = 2; i < args.length; i += 1) {
        if (args[i] === "--subnet") subnet = args[++i] ?? "";
        else if (args[i] === "--label") {
          const kv = args[++i] ?? "";
          const eq = kv.indexOf("=");
          if (eq > 0) labels[kv.slice(0, eq)] = kv.slice(eq + 1);
        }
      }
      const name = args[args.length - 1] ?? "";
      networks.set(name, { subnet, labels, containers: 0 });
      return { stdout: `net_${name}\n`, stderr: "", exitCode: 0 };
    }
    if (args[0] === "network" && args[1] === "rm") {
      const name = args[args.length - 1] ?? "";
      const netEntry = networks.get(name);
      if (netEntry === undefined) {
        return { stdout: "", stderr: `Error: No such network: ${name}`, exitCode: 1 };
      }
      if (netEntry.containers > 0) {
        return { stdout: "", stderr: "network has active endpoints", exitCode: 1 };
      }
      networks.delete(name);
      return { stdout: `${name}\n`, stderr: "", exitCode: 0 };
    }
    if (args[0] === "ps") {
      return {
        stdout: [...sidecars.values()].map((s) => s.id).join("\n"),
        stderr: "",
        exitCode: 0,
      };
    }
    if (args[0] === "inspect") {
      const target = args[args.length - 1] ?? "";
      const found =
        sidecars.get(target) ?? [...sidecars.values()].find((entry) => entry.id === target);
      if (found === undefined) {
        return { stdout: "", stderr: `Error: No such container: ${target}`, exitCode: 1 };
      }
      const labels = found.labels;
      return {
        stdout: `${found.id}\t/${found.name}\t${String(found.running)}\t${labels[RESOURCE_TUNNEL_OWNER_LABEL] ?? ""}\t${labels["mend.node.node_id"] ?? ""}\t${labels["mend.node.run_id"] ?? ""}\t${labels["mend.node.resource-tunnel.stream_id"] ?? ""}\t${labels["mend.node.resource-tunnel.generation"] ?? ""}\t${labels[RESOURCE_TUNNEL_NETWORK_LABEL] ?? ""}\t${labels[RESOURCE_TUNNEL_GATEWAY_IP_LABEL] ?? ""}\t${labels[RESOURCE_TUNNEL_REACH_SUBNET_LABEL] ?? ""}\t${found.image}\n`,
        stderr: "",
        exitCode: 0,
      };
    }
    if (args[0] === "run" && args[1] === "--rm") {
      const parsed = parseJsonRecord(opts?.input);
      return {
        stdout: JSON.stringify({
          routed: true,
          gateway: typeof parsed["gateway"] === "string" ? parsed["gateway"] : undefined,
          subnet: typeof parsed["subnet"] === "string" ? parsed["subnet"] : undefined,
          dns: "100.127.255.253/32",
        }),
        stderr: "",
        exitCode: 0,
      };
    }
    if (args[0] === "run" && args[1] === "-d") {
      const labels: Record<string, string> = {};
      let name = "";
      let relayMountHostDir: string | undefined;
      for (let i = 2; i < args.length; i += 1) {
        if (args[i] === "--name") name = args[++i] ?? "";
        else if (args[i] === "--label") {
          const kv = args[++i] ?? "";
          const eq = kv.indexOf("=");
          if (eq > 0) labels[kv.slice(0, eq)] = kv.slice(eq + 1);
        } else if (args[i] === "-v") {
          const mount = args[++i] ?? "";
          if (mount.endsWith(":/run/sealant-relay")) {
            relayMountHostDir = mount.slice(0, -":/run/sealant-relay".length);
          }
        }
      }
      const image = args[args.length - 1] ?? "";
      const id = `cid_${name}`;
      sidecars.set(name, {
        id,
        name,
        running: true,
        labels,
        image,
        ...(relayMountHostDir === undefined ? {} : { relayMountHostDir }),
      });
      const netName = labels[RESOURCE_TUNNEL_NETWORK_LABEL];
      if (netName !== undefined) {
        const netEntry = networks.get(netName);
        if (netEntry !== undefined) netEntry.containers += 1;
      }
      return { stdout: `${id}\n`, stderr: "", exitCode: 0 };
    }
    if (args[0] === "rm") {
      const target = args[args.length - 1] ?? "";
      const found =
        sidecars.get(target) ?? [...sidecars.values()].find((entry) => entry.id === target);
      if (found === undefined) {
        return { stdout: "", stderr: `Error: No such container: ${target}`, exitCode: 1 };
      }
      sidecars.delete(found.name);
      const netName = found.labels[RESOURCE_TUNNEL_NETWORK_LABEL];
      if (netName !== undefined) {
        const netEntry = networks.get(netName);
        if (netEntry !== undefined && netEntry.containers > 0) netEntry.containers -= 1;
      }
      return { stdout: `${found.id}\n`, stderr: "", exitCode: 0 };
    }
    if (args[0] === "exec") {
      const op = args[args.length - 1];
      const containerRef = args[1] === "-i" ? (args[2] ?? "") : (args[1] ?? "");
      const found =
        sidecars.get(containerRef) ??
        [...sidecars.values()].find((entry) => entry.id === containerRef);
      if (found === undefined) {
        return { stdout: "", stderr: "No such container", exitCode: 1 };
      }
      if (op === "configure") {
        if (options?.onConfigure !== undefined) await options.onConfigure();
        const cfg = parseJsonRecord(opts?.input);
        const { privateKey: _stripped, ...pub } = cfg;
        found.lastConfigured = pub;
        return { stdout: '{"configured":true}\n', stderr: "", exitCode: 0 };
      }
      if (op === "status") {
        if (found.lastConfigured === undefined) {
          return { stdout: '{"error":"resource-gateway-unavailable"}\n', stderr: "", exitCode: 1 };
        }
        return {
          stdout: JSON.stringify({
            format: "sealant-resource-client-status-v1",
            config: {
              ...found.lastConfigured,
              resolvedEndpoint: "127.0.0.1:51821",
            },
            gateway: "100.127.255.253",
            client: "100.127.255.254",
            localIp: found.labels[RESOURCE_TUNNEL_GATEWAY_IP_LABEL] ?? "172.30.0.2",
            dns: "udp-and-tcp",
            peerHandshake: "unverified",
            latestHandshakeEpoch: 0,
            latestHandshakeAgeSeconds: null,
          }),
          stderr: "",
          exitCode: 0,
        };
      }
      if (op === "teardown") {
        delete found.lastConfigured;
        return { stdout: '{"tornDown":true}\n', stderr: "", exitCode: 0 };
      }
    }
    return { stdout: "", stderr: "", exitCode: 0 };
  };

  return { commands, networks, sidecars, runner };
};

const tempDirs: Array<string> = [];
const makeStateRoot = (): string => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mend-rt-test-"));
  fs.chmodSync(dir, 0o700);
  tempDirs.push(dir);
  return dir;
};

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("ResourceTunnelManager (SLNT-1632)", () => {
  it("allocates non-overlapping RFC1918 /28 bridge subnets avoiding existing and reach subnets", () => {
    const binding = resourceTunnelBinding("node_a", "run_1");
    const first = allocatePerRunBridgeSubnet(binding, "10.250.1.0/27", []);
    expect(first.subnet).toMatch(/^172\.30\.\d+\.\d+\/28$/);
    const second = allocatePerRunBridgeSubnet(binding, "10.250.1.0/27", [first.subnet]);
    expect(second.subnet).not.toBe(first.subnet);
    expect(resourceTunnelGatewayName("node_a", "run_1")).toMatch(/^mend-node-rtgw-[a-f0-9]{24}$/);
    expect(resourceTunnelNetworkName("node_a", "run_1")).toMatch(/^mend-node-rtnet-[a-f0-9]{24}$/);
  });

  it("refuses unpinned gateway images and invalid peer configs before running Docker", async () => {
    const stateRoot = makeStateRoot();
    const docker = createFakeTunnelDocker();
    expect(() =>
      createResourceTunnelManager({
        nodeId: "node_pc_1",
        nodeStateRoot: stateRoot,
        runner: docker.runner,
        gatewayImage: "ghcr.io/sealant-sh/sealant-boat-gateway-next:latest",
      }),
    ).toThrow(/immutable sha256 digest/);

    const manager = createResourceTunnelManager({
      nodeId: "node_pc_1",
      nodeStateRoot: stateRoot,
      runner: docker.runner,
      platform: "linux",
    });
    const base = makeConfigureParams();
    const badPayloads = [
      { ...base, nodeId: "node_other" },
      { ...base, allowedIps: ["0.0.0.0/0", "100.127.255.253/32"] },
      { ...base, reachSubnet: "8.8.8.0/27", allowedIps: ["8.8.8.0/27", "100.127.255.253/32"] },
      { ...base, clientPrivateKey: base["gatewayPublicKey"] },
      { ...base, aliases: ["--server=/evil/1.2.3.4"] },
      { ...base, aliases: ["invalid"] },
    ];
    for (const payload of badPayloads) {
      const res = await Effect.runPromise(Effect.result(manager.configure(payload)));
      expect(Result.isFailure(res)).toBe(true);
    }
    expect(docker.commands).toHaveLength(0);
    await Effect.runPromise(manager.closeRelays());
  });

  it("boots hardened sidecar (zero --publish, fixed IP, no NET_RAW), protects 0602 Unix carrier against eviction, bounds inbound queue, and persists zero secrets", async () => {
    const stateRoot = makeStateRoot();
    const docker = createFakeTunnelDocker();
    const manager = createResourceTunnelManager({
      nodeId: "node_pc_1",
      nodeStateRoot: stateRoot,
      runner: docker.runner,
      platform: "linux",
    });

    const params = makeConfigureParams();
    const ack = await Effect.runPromise(manager.configure(params));
    expect(ack).toEqual({
      accepted: true,
      runId: "run_tunnel_1",
      streamId: 42,
      keyGeneration: 1,
    });

    const runCmd = docker.commands.find((c) => c.args[0] === "run" && c.args[1] === "-d");
    expect(runCmd).toBeDefined();
    expect(runCmd!.args).not.toContain("--publish");
    expect(runCmd!.args).not.toContain("-p");
    expect(runCmd!.args).toContain("--read-only");
    expect(runCmd!.args).toContain("NET_ADMIN");
    expect(runCmd!.args).not.toContain("NET_RAW");
    expect(runCmd!.args).toContain("on-failure:5");
    expect(runCmd!.args).toContain(DEFAULT_RESOURCE_TUNNEL_GATEWAY_IMAGE);
    // Private key never appears in Docker argv or persisted state.json.
    expect(runCmd!.args.join(" ")).not.toContain(String(params["clientPrivateKey"]));
    const persistedRaw = fs.readFileSync(path.join(stateRoot, "tunnels", "state.json"), "utf8");
    expect(persistedRaw).not.toContain(String(params["clientPrivateKey"]));

    // Check strict Unix socket permissions (never 0666) and parent 0700.
    const sidecar = [...docker.sidecars.values()][0]!;
    expect(sidecar.relayMountHostDir).toBeDefined();
    const parentDir = path.dirname(sidecar.relayMountHostDir!);
    expect(fs.statSync(parentDir).mode & 0o777).toBe(0o700);
    expect(fs.statSync(sidecar.relayMountHostDir!).mode & 0o777).toBe(0o711);
    const sockPath = path.join(sidecar.relayMountHostDir!, "carrier.sock");
    const sockMode = fs.statSync(sockPath).mode & 0o777;
    expect(sockMode).not.toBe(0o666);
    expect(sockMode === 0o602 || sockMode === 0o600).toBe(true);

    // Queue 300 inbound datagrams BEFORE carrier connects: bounded queue retains newest 256.
    for (let i = 0; i < 300; i += 1) {
      const payload = Buffer.alloc(4);
      payload.writeUInt32BE(i, 0);
      manager.deliverInboundDatagram(42, payload);
    }

    const receivedOutbound: Array<{ readonly streamId: number; readonly payload: Buffer }> = [];
    const detach = manager.attachOutboundSender((streamId, payload) => {
      receivedOutbound.push({ streamId, payload: Buffer.from(payload) });
    });

    const conn1 = net.createConnection(sockPath);
    await new Promise<void>((resolve, reject) => {
      conn1.once("connect", resolve);
      conn1.once("error", reject);
    });

    // Read flushed frames from conn1 and verify oldest 44 were dropped (first received is seq 44).
    const receivedFrames: Array<number> = [];
    let rx = Buffer.alloc(0);
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("timed out reading flushed frames")), 5_000);
      conn1.on("data", (chunk: Buffer) => {
        rx = Buffer.concat([rx, chunk]);
        while (rx.length >= 2) {
          const len = rx.readUInt16BE(0);
          if (rx.length < 2 + len) break;
          const body = rx.subarray(2, 2 + len);
          rx = rx.subarray(2 + len);
          receivedFrames.push(body.readUInt32BE(0));
          if (receivedFrames.length === 256) {
            clearTimeout(timer);
            resolve();
            return;
          }
        }
      });
    });
    expect(receivedFrames[0]).toBe(44);
    expect(receivedFrames[255]).toBe(299);

    // Second connection must be rejected without evicting active conn1!
    const intruder = net.createConnection(sockPath);
    await new Promise<void>((resolve) => {
      intruder.once("close", () => resolve());
      intruder.once("error", () => resolve());
    });
    expect(conn1.destroyed).toBe(false);

    // Outbound frame sent from conn1 reaches attached WSS sender.
    const outboundBody = Buffer.from("wg-handshake");
    const frame = Buffer.allocUnsafe(2 + outboundBody.length);
    frame.writeUInt16BE(outboundBody.length, 0);
    outboundBody.copy(frame, 2);
    conn1.write(frame);
    await new Promise<void>((resolve) => setTimeout(resolve, 50));
    expect(receivedOutbound).toHaveLength(1);
    expect(receivedOutbound[0]?.streamId).toBe(42);
    expect(receivedOutbound[0]?.payload.toString("utf8")).toBe("wg-handshake");

    conn1.destroy();
    detach();
    await Effect.runPromise(manager.closeRelays());
  });

  it("validates teardown tuple, retains retired generations across restart, waits for workspace detach before network rm, and joins pending ops on revokeAll", async () => {
    const stateRoot = makeStateRoot();
    const docker = createFakeTunnelDocker();
    const manager = createResourceTunnelManager({
      nodeId: "node_pc_1",
      nodeStateRoot: stateRoot,
      runner: docker.runner,
      platform: "linux",
    });

    const cfg1 = makeConfigureParams({ keyGeneration: 2 });
    await Effect.runPromise(manager.configure(cfg1));

    // Stale teardown generation (< 2) returns tornDown: false and leaves tunnel intact.
    const staleTeardown = await Effect.runPromise(
      manager.teardown({
        runId: "run_tunnel_1",
        nodeId: "node_pc_1",
        streamId: 42,
        keyGeneration: 1,
      }),
    );
    expect(staleTeardown).toEqual({ tornDown: false, runId: "run_tunnel_1", streamId: 42 });
    expect(manager.getActiveForRun("run_tunnel_1")).toBeDefined();

    // Stream mismatch teardown refuses.
    const wrongStream = await Effect.runPromise(
      Effect.result(
        manager.teardown({
          runId: "run_tunnel_1",
          nodeId: "node_pc_1",
          streamId: 999,
          keyGeneration: 2,
        }),
      ),
    );
    expect(Result.isFailure(wrongStream)).toBe(true);

    // Simulate a workspace container still attached to the per-run network during teardown.
    const netName = resourceTunnelNetworkName("node_pc_1", "run_tunnel_1");
    docker.networks.get(netName)!.containers += 1;

    const okTeardown = await Effect.runPromise(
      manager.teardown({
        runId: "run_tunnel_1",
        nodeId: "node_pc_1",
        streamId: 42,
        keyGeneration: 2,
      }),
    );
    expect(okTeardown).toEqual({ tornDown: true, runId: "run_tunnel_1", streamId: 42 });
    expect(docker.sidecars.size).toBe(0);
    // Network stays until workspace detaches, then cleanupNetworkIfUnused removes it.
    expect(docker.networks.has(netName)).toBe(true);
    docker.networks.get(netName)!.containers -= 1;
    await manager.cleanupNetworkIfUnused("run_tunnel_1");
    expect(docker.networks.has(netName)).toBe(false);

    // Retired generation (<= 2) stays rejected even after daemon restart reconciliation!
    await Effect.runPromise(manager.closeRelays());
    const restarted = createResourceTunnelManager({
      nodeId: "node_pc_1",
      nodeStateRoot: stateRoot,
      runner: docker.runner,
      platform: "linux",
    });
    await Effect.runPromise(restarted.reconcileOnStartup());
    const resurrect = await Effect.runPromise(Effect.result(restarted.configure(cfg1)));
    expect(Result.isFailure(resurrect)).toBe(true);

    // Next generation (3) succeeds, then revokeAll cleans up everything cleanly.
    const cfg3 = makeConfigureParams({ keyGeneration: 3 });
    await Effect.runPromise(restarted.configure(cfg3));
    const revokeErrors = await Effect.runPromise(restarted.revokeAll());
    expect(revokeErrors).toEqual([]);
    expect(docker.sidecars.size).toBe(0);
    expect(docker.networks.size).toBe(0);
  });

  it("reconciles surviving sidecars on daemon restart and fails closed when launching linked workspace without tunnel", async () => {
    const stateRoot = makeStateRoot();
    const docker = createFakeTunnelDocker();
    const runtime = createDockerNodeRuntime({
      nodeId: "node_pc_1",
      stateDir: stateRoot,
      agentVersion: "0.40.0",
      commandRunner: docker.runner,
      resourceTunnelPlatform: "linux",
    });

    // Launch with resourceTunnel metadata BEFORE configure must fail closed.
    const unconfiguredLaunch = await Effect.runPromise(
      Effect.result(
        runtime.handleRpc("launch", {
          runId: "run_missing_tunnel",
          blueprint: {
            harness: { id: "codex" },
            runtime: { kind: "docker" },
            sources: { workspace: { kind: "git", url: "https://example.com/repo.git" } },
          },
          publication: { digest: `sha256:${"a".repeat(64)}`, reference: "img:1" },
          resourceTunnel: {
            streamId: 77,
            keyGeneration: 1,
            tunnelCidr: "100.127.255.252/30",
            gatewayIp: "100.127.255.253",
            clientIp: "100.127.255.254",
            dnsIp: "100.127.255.253",
            mtu: 1380,
            reachSubnet: "10.250.2.0/27",
            aliases: ["db"],
            gatewayContainerName: resourceTunnelGatewayName("node_pc_1", "run_missing_tunnel"),
          },
        }),
      ),
    );
    expect(Result.isFailure(unconfiguredLaunch)).toBe(true);
    if (Result.isFailure(unconfiguredLaunch)) {
      expect(unconfiguredLaunch.failure.code).toBe("resource-tunnel-unavailable");
    }

    // Configure via RPC, close relays (daemon restart), reconcile in a new runtime, and verify sidecar survives.
    const cfg = makeConfigureParams({ runId: "run_survive_1", streamId: 88 });
    const ack = await Effect.runPromise(runtime.handleRpc("resource-tunnel.configure", cfg));
    expect(ack).toEqual({ accepted: true, runId: "run_survive_1", streamId: 88, keyGeneration: 1 });
    await Effect.runPromise(runtime.closeRelays());

    const runtime2 = createDockerNodeRuntime({
      nodeId: "node_pc_1",
      stateDir: stateRoot,
      agentVersion: "0.40.0",
      commandRunner: docker.runner,
      resourceTunnelPlatform: "linux",
    });
    await Effect.runPromise(runtime2.reconcileRunningContainers());
    expect(docker.sidecars.size).toBe(1);
    await Effect.runPromise(runtime2.closeRelays());
  });

  it("persists and rebinds the UDP carrier relay port across daemon restarts on macOS (darwin)", async () => {
    const stateRoot = makeStateRoot();
    const docker = createFakeTunnelDocker();
    const manager1 = createResourceTunnelManager({
      nodeId: "node_pc_1",
      nodeStateRoot: stateRoot,
      runner: docker.runner,
      platform: "darwin",
    });

    const cfg = makeConfigureParams({ runId: "run_darwin_udp", streamId: 55, keyGeneration: 1 });
    const ack = await Effect.runPromise(manager1.configure(cfg));
    expect(ack.accepted).toBe(true);

    // Future-generation teardown must be refused without tearing down or poisoning the active tunnel.
    const futureTeardown = await Effect.runPromise(
      manager1.teardown({
        nodeId: "node_pc_1",
        runId: "run_darwin_udp",
        streamId: 55,
        keyGeneration: 9,
      }),
    );
    expect(futureTeardown.tornDown).toBe(false);
    expect(manager1.getActiveForRun("run_darwin_udp")?.keyGeneration).toBe(1);

    const persistedRaw = parseJsonRecord(
      fs.readFileSync(path.join(stateRoot, "tunnels", "state.json"), "utf8"),
    );
    const activeTunnels = persistedRaw["activeTunnels"];
    const darwinEntry =
      typeof activeTunnels === "object" && activeTunnels !== null
        ? Reflect.get(activeTunnels, "run_darwin_udp")
        : undefined;
    const udpPort =
      typeof darwinEntry === "object" && darwinEntry !== null
        ? Reflect.get(darwinEntry, "udpPort")
        : undefined;
    expect(typeof udpPort).toBe("number");
    if (typeof udpPort !== "number") throw new Error("expected persisted udpPort");
    expect(udpPort).toBeGreaterThan(0);

    // Simulate `mend node up` restart: close relays, reconcile on a fresh manager, verify same UDP port rebinds.
    await Effect.runPromise(manager1.closeRelays());

    const manager2 = createResourceTunnelManager({
      nodeId: "node_pc_1",
      nodeStateRoot: stateRoot,
      runner: docker.runner,
      platform: "darwin",
    });
    const outbound: Array<{ streamId: number; text: string }> = [];
    const detach = manager2.attachOutboundSender((streamId, payload) => {
      outbound.push({ streamId, text: Buffer.from(payload).toString("utf8") });
    });
    await Effect.runPromise(manager2.reconcileOnStartup());

    const peer = dgram.createSocket("udp4");
    const inboundReceived = new Promise<string>((resolve) => {
      peer.once("message", (msg) => resolve(msg.toString("utf8")));
    });
    await new Promise<void>((resolve, reject) => {
      peer.send(Buffer.from("darwin-out"), udpPort, "127.0.0.1", (err) =>
        err ? reject(err) : resolve(),
      );
    });
    await new Promise((r) => setTimeout(r, 30));
    expect(outbound).toEqual([{ streamId: 55, text: "darwin-out" }]);

    manager2.deliverInboundDatagram(55, new TextEncoder().encode("darwin-in"));
    expect(await inboundReceived).toBe("darwin-in");

    await new Promise<void>((resolve) => peer.close(() => resolve()));
    detach();
    await Effect.runPromise(manager2.closeRelays());
  });
});
