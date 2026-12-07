import * as crypto from "node:crypto";
import dgram from "node:dgram";

import { Effect, Option, Redacted, Schema } from "effect";

import {
  NodeResourceTunnelConfigureParams,
  NodeResourceTunnelTeardownParams,
  RESOURCE_TUNNEL_MAX_DATAGRAM_BYTES,
  type NodeResourceTunnelConfigureAck,
  type NodeResourceTunnelTeardownAck,
} from "./protocol.ts";

export const RESOURCE_TUNNEL_CIDR = "100.127.255.252/30" as const;
export const RESOURCE_TUNNEL_GATEWAY_IP = "100.127.255.253" as const;
export const RESOURCE_TUNNEL_CLIENT_IP = "100.127.255.254" as const;
export const RESOURCE_TUNNEL_DNS_IP = "100.127.255.253" as const;
export const RESOURCE_TUNNEL_WG_PORT = 51820 as const;

const LOCAL_GATEWAY_OWNER_LABEL = "sealant.node.resource-tunnel";
const LOCAL_GATEWAY_RUN_LABEL = "sealant.node.run_id";
const LOCAL_GATEWAY_NODE_LABEL = "sealant.node.node_id";
const LOCAL_GATEWAY_GENERATION_LABEL = "sealant.node.key_generation";
const NODE_MANAGED_LABEL = "mend.node.managed";
const NODE_ID_LABEL = "mend.node.node_id";

const X25519_PKCS8_PREFIX = Buffer.from("302e020100300506032b656e04220420", "hex");
const RESOURCE_ALIAS_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const IMMUTABLE_IMAGE_RE =
  /^[a-z0-9][a-z0-9._/-]*(?::[0-9]+)?(?:\/[a-z0-9._-]+)*@sha256:[a-f0-9]{64}$/;
const SAFE_DOCKER_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/;

const wireGuardKeySchema = Schema.String.check(
  Schema.isPattern(/^[A-Za-z0-9+/]{43}=$/),
  Schema.makeFilter((value) => {
    const bytes = Buffer.from(value, "base64");
    return (
      (bytes.length === 32 &&
        bytes.some((byte) => byte !== 0) &&
        bytes.toString("base64") === value) ||
      "Invalid WireGuard X25519 key"
    );
  }),
);

const decodeWireGuardKey = Schema.decodeUnknownOption(wireGuardKeySchema);
const decodeConfigureParams = Schema.decodeUnknownOption(NodeResourceTunnelConfigureParams);
const decodeTeardownParams = Schema.decodeUnknownOption(NodeResourceTunnelTeardownParams);

export class NodeResourceTunnelError extends Schema.TaggedError<NodeResourceTunnelError>()(
  "NodeResourceTunnelError",
  {
    code: Schema.NonEmptyString,
    message: Schema.String,
  },
) {}

/** Deterministic local Docker gateway sidecar container name, matching Sealant's `pairedNodeLocalGatewayName`. */
export const pairedNodeLocalGatewayName = (nodeId: string, runId: string): string =>
  `mend-node-rtgw-${crypto
    .createHash("sha256")
    .update(JSON.stringify([nodeId, runId]))
    .digest("hex")
    .slice(0, 24)}`;

/** Deterministic per-run Docker workspace network shared exclusively by the run's workspace and its local gateway sidecar. */
export const pairedNodeLocalNetworkName = (nodeId: string, runId: string): string =>
  `mend-node-rtnet-${crypto
    .createHash("sha256")
    .update(JSON.stringify([nodeId, runId]))
    .digest("hex")
    .slice(0, 24)}`;

/** Derives the canonical base64 X25519 public key from a validated 32-byte WireGuard private key. */
export const deriveWireGuardPublicKey = (privateKey: Redacted.Redacted): string | null => {
  const decoded = decodeWireGuardKey(Redacted.value(privateKey));
  if (Option.isNone(decoded)) return null;
  try {
    return crypto
      .createPublicKey(
        crypto.createPrivateKey({
          key: Buffer.concat([X25519_PKCS8_PREFIX, Buffer.from(decoded.value, "base64")]),
          format: "der",
          type: "pkcs8",
        }),
      )
      .export({ format: "der", type: "spki" })
      .subarray(-32)
      .toString("base64");
  } catch {
    return null;
  }
};

const parseIpv4ToUint32 = (ip: string): number | undefined => {
  const parts = ip.split(".");
  if (parts.length !== 4) return undefined;
  let value = 0;
  for (const part of parts) {
    if (!/^(?:0|[1-9]\d{0,2})$/.test(part)) return undefined;
    const octet = Number(part);
    if (!Number.isInteger(octet) || octet < 0 || octet > 255) return undefined;
    value = ((value << 8) | octet) >>> 0;
  }
  return value;
};

const inRange = (ip: number, base: number, prefix: number): boolean => {
  const mask = prefix === 0 ? 0 : (0xffff_ffff << (32 - prefix)) >>> 0;
  return (ip & mask) === (base & mask);
};

const RFC1918_RANGES: ReadonlyArray<readonly [number, number]> = [
  [0x0a00_0000, 8],
  [0xac10_0000, 12],
  [0xc0a8_0000, 16],
];

const FORBIDDEN_RANGES: ReadonlyArray<readonly [number, number]> = [
  [0x0000_0000, 8],
  [0x7f00_0000, 8],
  [0xa9fe_0000, 16],
  [0x6440_0000, 10],
  [0xe000_0000, 4],
  [0xf000_0000, 4],
];

/** Validates that `cidr` is a strict RFC1918 `/27` IPv4 network not overlapping loopback, link-local, or CGNAT. */
export const isValidReachSubnet = (cidr: string): boolean => {
  const slash = cidr.indexOf("/");
  if (slash === -1 || cidr.indexOf("/", slash + 1) !== -1) return false;
  if (cidr.slice(slash + 1) !== "27") return false;
  const ipInt = parseIpv4ToUint32(cidr.slice(0, slash));
  if (ipInt === undefined) return false;
  const maskInt = (0xffff_ffff << 5) >>> 0;
  if ((ipInt & maskInt) >>> 0 !== ipInt) return false;
  const broadcastInt = (ipInt | (~maskInt >>> 0)) >>> 0;
  const isRfc1918 = (ip: number) => RFC1918_RANGES.some(([b, p]) => inRange(ip, b, p));
  const isForbidden = (ip: number) => FORBIDDEN_RANGES.some(([b, p]) => inRange(ip, b, p));
  return isRfc1918(ipInt) && isRfc1918(broadcastInt) && !isForbidden(ipInt);
};

export interface ValidatedPeerConfig {
  readonly format: "sealant-node-resource-tunnel-v1";
  readonly runId: string;
  readonly nodeId: string;
  readonly streamId: number;
  readonly keyGeneration: number;
  readonly tunnelCidr: typeof RESOURCE_TUNNEL_CIDR;
  readonly gatewayIp: typeof RESOURCE_TUNNEL_GATEWAY_IP;
  readonly clientIp: typeof RESOURCE_TUNNEL_CLIENT_IP;
  readonly dnsIp: typeof RESOURCE_TUNNEL_DNS_IP;
  readonly mtu: number;
  readonly keepaliveSeconds: number;
  readonly gatewayPublicKey: string;
  readonly clientPublicKey: string;
  readonly clientPrivateKey: Redacted.Redacted;
  readonly reachSubnet: string;
  readonly allowedIps: readonly [string, `${typeof RESOURCE_TUNNEL_GATEWAY_IP}/32`];
  readonly aliases: ReadonlyArray<string>;
}

/**
 * Parses and cryptographically validates a `resource-tunnel.configure` RPC payload, immediately
 * wrapping `clientPrivateKey` in `Redacted`. Fails closed on mismatched nodeId, invalid X25519
 * keys, public-key binding mismatch, disallowed subnets, unexpected allowedIps, or invalid aliases.
 */
export const validateResourceTunnelConfigure = (
  raw: unknown,
  expectedNodeId: string,
): Effect.Effect<ValidatedPeerConfig, NodeResourceTunnelError> =>
  Effect.suspend(() => {
    const decoded = decodeConfigureParams(raw);
    if (Option.isNone(decoded)) {
      return Effect.fail(
        new NodeResourceTunnelError({
          code: "invalid-resource-tunnel-config",
          message: "Malformed resource-tunnel.configure parameters.",
        }),
      );
    }
    const params = decoded.value;
    if (params.nodeId !== expectedNodeId) {
      return Effect.fail(
        new NodeResourceTunnelError({
          code: "unauthorized-resource",
          message: "Resource tunnel nodeId does not match this paired node.",
        }),
      );
    }
    if (
      params.tunnelCidr !== RESOURCE_TUNNEL_CIDR ||
      params.gatewayIp !== RESOURCE_TUNNEL_GATEWAY_IP ||
      params.clientIp !== RESOURCE_TUNNEL_CLIENT_IP ||
      params.dnsIp !== RESOURCE_TUNNEL_DNS_IP
    ) {
      return Effect.fail(
        new NodeResourceTunnelError({
          code: "invalid-resource-tunnel-config",
          message: "Resource tunnel addressing did not match sealant-node-resource-tunnel-v1.",
        }),
      );
    }
    if (!isValidReachSubnet(params.reachSubnet)) {
      return Effect.fail(
        new NodeResourceTunnelError({
          code: "invalid-resource-tunnel-config",
          message: "Resource tunnel reachSubnet must be a strict RFC1918 /27 network.",
        }),
      );
    }
    const expectedAllowed: readonly [string, `${typeof RESOURCE_TUNNEL_GATEWAY_IP}/32`] = [
      params.reachSubnet,
      `${RESOURCE_TUNNEL_GATEWAY_IP}/32`,
    ];
    if (
      params.allowedIps.length !== 2 ||
      params.allowedIps[0] !== expectedAllowed[0] ||
      params.allowedIps[1] !== expectedAllowed[1]
    ) {
      return Effect.fail(
        new NodeResourceTunnelError({
          code: "invalid-resource-tunnel-config",
          message: "Resource tunnel allowedIps must match [reachSubnet, 100.127.255.253/32].",
        }),
      );
    }
    const dedupedAliases: Array<string> = [];
    const seenAliases = new Set<string>();
    for (const alias of params.aliases) {
      if (!RESOURCE_ALIAS_RE.test(alias)) {
        return Effect.fail(
          new NodeResourceTunnelError({
            code: "invalid-resource-tunnel-config",
            message: "Resource tunnel alias is not a valid RFC1123 DNS label.",
          }),
        );
      }
      if (!seenAliases.has(alias)) {
        seenAliases.add(alias);
        dedupedAliases.push(alias);
      }
    }
    const gatewayPublicKey = decodeWireGuardKey(params.gatewayPublicKey);
    const clientPublicKey = decodeWireGuardKey(params.clientPublicKey);
    const clientPrivateKey = Redacted.make(params.clientPrivateKey);
    if (Option.isNone(gatewayPublicKey) || Option.isNone(clientPublicKey)) {
      return Effect.fail(
        new NodeResourceTunnelError({
          code: "invalid-resource-tunnel-config",
          message: "Resource tunnel public key is not a valid WireGuard X25519 key.",
        }),
      );
    }
    const derivedPublic = deriveWireGuardPublicKey(clientPrivateKey);
    if (
      derivedPublic === null ||
      derivedPublic !== clientPublicKey.value ||
      gatewayPublicKey.value === clientPublicKey.value
    ) {
      return Effect.fail(
        new NodeResourceTunnelError({
          code: "invalid-resource-tunnel-config",
          message: "Resource tunnel WireGuard keypair failed public-key binding check.",
        }),
      );
    }
    return Effect.succeed({
      format: params.format,
      runId: params.runId,
      nodeId: params.nodeId,
      streamId: params.streamId,
      keyGeneration: params.keyGeneration,
      tunnelCidr: RESOURCE_TUNNEL_CIDR,
      gatewayIp: RESOURCE_TUNNEL_GATEWAY_IP,
      clientIp: RESOURCE_TUNNEL_CLIENT_IP,
      dnsIp: RESOURCE_TUNNEL_DNS_IP,
      mtu: params.mtu,
      keepaliveSeconds: params.keepaliveSeconds,
      gatewayPublicKey: gatewayPublicKey.value,
      clientPublicKey: clientPublicKey.value,
      clientPrivateKey,
      reachSubnet: params.reachSubnet,
      allowedIps: expectedAllowed,
      aliases: dedupedAliases,
    });
  });

/**
 * Builds hardened `docker create` arguments for the PC-side WireGuard resource gateway sidecar:
 * - Loopback-only UDP publish (`127.0.0.1:0:51820/udp`), zero LAN/public ports.
 * - Read-only rootfs, `--cap-drop ALL`, `--cap-add NET_ADMIN`, `no-new-privileges:true`.
 * - Bounded memory/CPU/PIDs, IPv6 disabled, mode-0700 `tmpfs` for runtime state.
 * - Immutable `@sha256:...` gateway image required.
 */
export const buildLocalGatewayDockerCreateArgs = (input: {
  readonly nodeId: string;
  readonly runId: string;
  readonly keyGeneration: number;
  readonly workspaceNetwork: string;
  readonly gatewayImage: string;
}): Effect.Effect<ReadonlyArray<string>, NodeResourceTunnelError> =>
  Effect.suspend(() => {
    if (!SAFE_DOCKER_NAME_RE.test(input.workspaceNetwork)) {
      return Effect.fail(
        new NodeResourceTunnelError({
          code: "invalid-resource-tunnel-config",
          message: `Invalid workspace Docker network name '${input.workspaceNetwork}'.`,
        }),
      );
    }
    if (!IMMUTABLE_IMAGE_RE.test(input.gatewayImage)) {
      return Effect.fail(
        new NodeResourceTunnelError({
          code: "resource-tunnel-unavailable",
          message: "Local resource gateway image must be pinned by an immutable sha256 digest.",
        }),
      );
    }
    const name = pairedNodeLocalGatewayName(input.nodeId, input.runId);
    return Effect.succeed([
      "create",
      "--name",
      name,
      "--label",
      `${NODE_MANAGED_LABEL}=true`,
      "--label",
      `${NODE_ID_LABEL}=${input.nodeId}`,
      "--label",
      `${LOCAL_GATEWAY_OWNER_LABEL}=true`,
      "--label",
      `${LOCAL_GATEWAY_NODE_LABEL}=${input.nodeId}`,
      "--label",
      `${LOCAL_GATEWAY_RUN_LABEL}=${input.runId}`,
      "--label",
      `${LOCAL_GATEWAY_GENERATION_LABEL}=${String(input.keyGeneration)}`,
      "--network",
      input.workspaceNetwork,
      "--publish",
      `127.0.0.1:0:${String(RESOURCE_TUNNEL_WG_PORT)}/udp`,
      "--restart",
      "no",
      "--read-only",
      "--cap-drop",
      "ALL",
      "--cap-add",
      "NET_ADMIN",
      "--security-opt",
      "no-new-privileges:true",
      "--memory",
      "134217728",
      "--cpus",
      "0.5",
      "--pids-limit",
      "64",
      "--sysctl",
      "net.ipv4.ip_forward=1",
      "--sysctl",
      "net.ipv6.conf.all.disable_ipv6=1",
      "--tmpfs",
      "/run/sealant-tunnel:rw,nosuid,nodev,noexec,size=1m,mode=0700",
      "--",
      input.gatewayImage,
    ]);
  });

export interface LocalGatewayEndpoint {
  readonly containerName: string;
  readonly networkName: string;
  readonly udpHost: "127.0.0.1";
  readonly udpPort: number;
}

export interface NodeResourceTunnelGatewayController {
  /** Provision or replace (on key rotation) the local gateway sidecar + per-run network. */
  readonly ensureSidecar: (
    config: ValidatedPeerConfig,
    options: { readonly replace: boolean },
  ) => Effect.Effect<LocalGatewayEndpoint, NodeResourceTunnelError>;
  /** Remove the local gateway sidecar and per-run network for `runId` (ownership-checked). */
  readonly removeSidecar: (runId: string) => Effect.Effect<void, NodeResourceTunnelError>;
  /** Sweep every resource-tunnel sidecar and network owned by this node (on 4001 revocation). */
  readonly removeAllSidecars: () => Effect.Effect<ReadonlyArray<string>>;
}

export interface DockerCommandRunnerLike {
  (
    command: string,
    args: ReadonlyArray<string>,
    options?: {
      readonly input?: string;
      readonly timeoutMs?: number;
      readonly allowNonZero?: boolean;
    },
  ): Promise<{ readonly stdout: string; readonly stderr: string; readonly exitCode: number }>;
}

const isNotFoundMessage = (message: string): boolean =>
  /no such container|no such network|no such object|not found/i.test(message);

/**
 * Docker-backed PC-side gateway sidecar controller:
 * - Creates an isolated per-run Docker bridge network (`mend-node-rtnet-*`).
 * - Boots the digest-pinned local WireGuard gateway container with loopback-only UDP publish.
 * - Delivers peer config (including `clientPrivateKey`) strictly over `docker exec -i` stdin.
 * - Verifies node ownership labels before removing any sidecar or network.
 */
export const createDockerResourceTunnelGatewayController = (input: {
  readonly nodeId: string;
  readonly gatewayImage: string | undefined;
  readonly runner: DockerCommandRunnerLike;
}): NodeResourceTunnelGatewayController => {
  const verifyOwnedContainer = async (
    nameOrId: string,
  ): Promise<"owned" | "missing" | "foreign"> => {
    try {
      const res = await input.runner(
        "docker",
        [
          "inspect",
          "--format",
          `{{index .Config.Labels "${LOCAL_GATEWAY_OWNER_LABEL}"}}\t{{index .Config.Labels "${LOCAL_GATEWAY_NODE_LABEL}"}}`,
          "--",
          nameOrId,
        ],
        { timeoutMs: 10_000 },
      );
      const [ownerFlag, labelNode] = res.stdout.trim().split("\t");
      if (ownerFlag === "true" && labelNode === input.nodeId) return "owned";
      return "foreign";
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (isNotFoundMessage(msg)) return "missing";
      throw error;
    }
  };

  const ensureNetwork = async (runId: string, networkName: string): Promise<void> => {
    try {
      const inspect = await input.runner(
        "docker",
        [
          "network",
          "inspect",
          "--format",
          `{{index .Labels "${LOCAL_GATEWAY_OWNER_LABEL}"}}\t{{index .Labels "${LOCAL_GATEWAY_NODE_LABEL}"}}`,
          "--",
          networkName,
        ],
        { timeoutMs: 10_000 },
      );
      const [ownerFlag, labelNode] = inspect.stdout.trim().split("\t");
      if (ownerFlag === "true" && labelNode === input.nodeId) return;
      throw new NodeResourceTunnelError({
        code: "unauthorized-resource",
        message: `Docker network '${networkName}' is not owned by this paired node.`,
      });
    } catch (error) {
      if (error instanceof NodeResourceTunnelError) throw error;
      const msg = error instanceof Error ? error.message : String(error);
      if (!isNotFoundMessage(msg)) throw error;
    }
    await input.runner(
      "docker",
      [
        "network",
        "create",
        "--driver",
        "bridge",
        "--label",
        `${NODE_MANAGED_LABEL}=true`,
        "--label",
        `${NODE_ID_LABEL}=${input.nodeId}`,
        "--label",
        `${LOCAL_GATEWAY_OWNER_LABEL}=true`,
        "--label",
        `${LOCAL_GATEWAY_NODE_LABEL}=${input.nodeId}`,
        "--label",
        `${LOCAL_GATEWAY_RUN_LABEL}=${runId}`,
        "--",
        networkName,
      ],
      { timeoutMs: 15_000 },
    );
  };

  const removeOwnedSidecarContainer = async (name: string): Promise<void> => {
    const check = await verifyOwnedContainer(name);
    if (check === "missing") return;
    if (check === "foreign") {
      throw new NodeResourceTunnelError({
        code: "unauthorized-resource",
        message: `Refusing to remove foreign container '${name}'.`,
      });
    }
    await input
      .runner("docker", ["rm", "-f", "-v", "--", name], { timeoutMs: 15_000 })
      .catch((err) => {
        const msg = err instanceof Error ? err.message : String(err);
        if (!isNotFoundMessage(msg)) throw err;
      });
  };

  const removeOwnedNetwork = async (networkName: string): Promise<void> => {
    try {
      const inspect = await input.runner(
        "docker",
        [
          "network",
          "inspect",
          "--format",
          `{{index .Labels "${LOCAL_GATEWAY_OWNER_LABEL}"}}\t{{index .Labels "${LOCAL_GATEWAY_NODE_LABEL}"}}`,
          "--",
          networkName,
        ],
        { timeoutMs: 10_000 },
      );
      const [ownerFlag, labelNode] = inspect.stdout.trim().split("\t");
      if (ownerFlag !== "true" || labelNode !== input.nodeId) return;
      await input.runner("docker", ["network", "rm", "--", networkName], { timeoutMs: 10_000 });
    } catch {
      // Network already removed or still attached to a stopping container; best-effort on teardown.
    }
  };

  const resolveUdpPort = async (containerName: string): Promise<number> => {
    const res = await input.runner(
      "docker",
      ["port", containerName, `${String(RESOURCE_TUNNEL_WG_PORT)}/udp`],
      { timeoutMs: 10_000 },
    );
    for (const line of res.stdout.split(/\r?\n/)) {
      const match = /127\.0\.0\.1:(\d+)$/.exec(line.trim());
      if (match?.[1] !== undefined) {
        const port = Number(match[1]);
        if (Number.isInteger(port) && port >= 1 && port <= 65_535) return port;
      }
    }
    throw new NodeResourceTunnelError({
      code: "resource-tunnel-unavailable",
      message: `Local resource gateway '${containerName}' did not expose a loopback UDP port.`,
    });
  };

  return {
    ensureSidecar: (config, options) =>
      Effect.gen(function* () {
        if (input.gatewayImage === undefined || input.gatewayImage.trim().length === 0) {
          return yield* new NodeResourceTunnelError({
            code: "resource-tunnel-unavailable",
            message:
              "Local resource gateway image (MEND_NODE_RESOURCE_GATEWAY_IMAGE) is not configured on this paired node.",
          });
        }
        const containerName = pairedNodeLocalGatewayName(input.nodeId, config.runId);
        const networkName = pairedNodeLocalNetworkName(input.nodeId, config.runId);
        const createArgs = yield* buildLocalGatewayDockerCreateArgs({
          nodeId: input.nodeId,
          runId: config.runId,
          keyGeneration: config.keyGeneration,
          workspaceNetwork: networkName,
          gatewayImage: input.gatewayImage.trim(),
        });
        return yield* Effect.tryPromise({
          try: async () => {
            await ensureNetwork(config.runId, networkName);
            const existing = await verifyOwnedContainer(containerName);
            if (existing === "foreign") {
              throw new NodeResourceTunnelError({
                code: "unauthorized-resource",
                message: `Container '${containerName}' is not owned by this paired node.`,
              });
            }
            if (existing === "owned" && options.replace) {
              await removeOwnedSidecarContainer(containerName);
            }
            if (existing === "missing" || options.replace) {
              await input.runner("docker", createArgs, { timeoutMs: 20_000 });
              await input.runner("docker", ["start", "--", containerName], { timeoutMs: 15_000 });
            }
            // Deliver peer config + Redacted private key strictly over stdin, never argv/env/files.
            const stdinPayload = JSON.stringify({
              format: config.format,
              runId: config.runId,
              nodeId: config.nodeId,
              keyGeneration: config.keyGeneration,
              tunnelCidr: config.tunnelCidr,
              gatewayIp: config.gatewayIp,
              clientIp: config.clientIp,
              dnsIp: config.dnsIp,
              mtu: config.mtu,
              keepaliveSeconds: config.keepaliveSeconds,
              gatewayPublicKey: config.gatewayPublicKey,
              clientPublicKey: config.clientPublicKey,
              clientPrivateKey: Redacted.value(config.clientPrivateKey),
              reachSubnet: config.reachSubnet,
              allowedIps: config.allowedIps,
              aliases: config.aliases,
            });
            await input.runner("docker", ["exec", "-i", "--", containerName, "configure"], {
              input: stdinPayload,
              timeoutMs: 10_000,
            });
            const udpPort = await resolveUdpPort(containerName);
            return {
              containerName,
              networkName,
              udpHost: "127.0.0.1" as const,
              udpPort,
            };
          },
          catch: (cause) =>
            cause instanceof NodeResourceTunnelError
              ? cause
              : new NodeResourceTunnelError({
                  code: "resource-tunnel-configure-failed",
                  message: "Failed to configure local WireGuard resource gateway sidecar.",
                }),
        });
      }),

    removeSidecar: (runId) =>
      Effect.tryPromise({
        try: async () => {
          const containerName = pairedNodeLocalGatewayName(input.nodeId, runId);
          const networkName = pairedNodeLocalNetworkName(input.nodeId, runId);
          await removeOwnedSidecarContainer(containerName);
          await removeOwnedNetwork(networkName);
        },
        catch: (cause) =>
          cause instanceof NodeResourceTunnelError
            ? cause
            : new NodeResourceTunnelError({
                code: "resource-tunnel-teardown-failed",
                message: "Failed to tear down local WireGuard resource gateway sidecar.",
              }),
      }),

    removeAllSidecars: () =>
      Effect.promise(async () => {
        const errors: Array<string> = [];
        try {
          const ps = await input.runner(
            "docker",
            [
              "ps",
              "-aq",
              "--no-trunc",
              "--filter",
              `label=${LOCAL_GATEWAY_OWNER_LABEL}=true`,
              "--filter",
              `label=${LOCAL_GATEWAY_NODE_LABEL}=${input.nodeId}`,
            ],
            { timeoutMs: 10_000 },
          );
          for (const id of ps.stdout
            .split(/\r?\n/)
            .map((line) => line.trim())
            .filter((line) => line.length > 0)) {
            try {
              await removeOwnedSidecarContainer(id);
            } catch (err) {
              errors.push(err instanceof Error ? err.message : String(err));
            }
          }
        } catch (err) {
          errors.push(err instanceof Error ? err.message : String(err));
        }
        try {
          const nets = await input.runner(
            "docker",
            [
              "network",
              "ls",
              "-q",
              "--filter",
              `label=${LOCAL_GATEWAY_OWNER_LABEL}=true`,
              "--filter",
              `label=${LOCAL_GATEWAY_NODE_LABEL}=${input.nodeId}`,
            ],
            { timeoutMs: 10_000 },
          );
          for (const netId of nets.stdout
            .split(/\r?\n/)
            .map((line) => line.trim())
            .filter((line) => line.length > 0)) {
            await removeOwnedNetwork(netId);
          }
        } catch (err) {
          errors.push(err instanceof Error ? err.message : String(err));
        }
        return errors;
      }),
  };
};

export type ResourceDatagramSink = (streamId: number, datagram: Uint8Array) => void;

export interface ActiveTunnelNetworkInfo {
  readonly runId: string;
  readonly streamId: number;
  readonly keyGeneration: number;
  readonly containerName: string;
  readonly networkName: string;
  readonly dnsIp: string;
  readonly reachSubnet: string;
}

export interface NodeResourceTunnelClient {
  readonly configure: (
    rawParams: unknown,
  ) => Effect.Effect<NodeResourceTunnelConfigureAck, NodeResourceTunnelError>;
  readonly teardown: (
    rawParams: unknown,
  ) => Effect.Effect<NodeResourceTunnelTeardownAck, NodeResourceTunnelError>;
  readonly handleInboundDatagram: (streamId: number, datagram: Uint8Array) => void;
  readonly attachDatagramSink: (sink: ResourceDatagramSink) => void;
  readonly detachDatagramSink: (sink: ResourceDatagramSink) => void;
  readonly activeNetworkForRun: (runId: string) => ActiveTunnelNetworkInfo | undefined;
  readonly teardownRun: (runId: string) => Effect.Effect<void>;
  readonly closeRelays: () => Effect.Effect<void>;
  readonly teardownAll: () => Effect.Effect<ReadonlyArray<string>>;
}

interface ActiveTunnelEntry {
  readonly runId: string;
  readonly streamId: number;
  keyGeneration: number;
  configFingerprint: string;
  endpoint: LocalGatewayEndpoint;
  readonly dnsIp: string;
  readonly reachSubnet: string;
  udpSocket: dgram.Socket | null;
}

const configFingerprintOf = (config: ValidatedPeerConfig): string =>
  JSON.stringify([
    config.streamId,
    config.keyGeneration,
    config.gatewayPublicKey,
    config.clientPublicKey,
    config.reachSubnet,
    config.aliases,
  ]);

const bindLoopbackUdpSocket = (
  onMessage: (msg: Buffer, rinfo: dgram.RemoteInfo) => void,
): Promise<dgram.Socket> =>
  new Promise((resolve, reject) => {
    const socket = dgram.createSocket("udp4");
    const onError = (err: Error) => {
      socket.off("listening", onListening);
      try {
        socket.close();
      } catch {
        // Ignore already-closed socket.
      }
      reject(err);
    };
    const onListening = () => {
      socket.off("error", onError);
      socket.on("error", () => {});
      socket.on("message", onMessage);
      resolve(socket);
    };
    socket.once("error", onError);
    socket.once("listening", onListening);
    socket.bind(0, "127.0.0.1");
  });

const closeUdpQuietly = (socket: dgram.Socket | null): void => {
  if (socket === null) return;
  try {
    socket.close();
  } catch {
    // Already closed.
  }
};

/**
 * Node-side manager for paired-node WireGuard-over-WSS resource tunnels (ADR 0030 §4.B):
 * - Handles `resource-tunnel.configure` (initial setup, idempotent replay, monotonic key rotation)
 *   and `resource-tunnel.teardown` RPCs.
 * - Bridges binary `resource-datagram` frames (`streamId`) to per-run loopback UDP sockets facing
 *   the local gateway sidecar container with zero inbound LAN ports and zero host VPN state.
 * - Survives transient WSS reconnects by swapping only the outbound datagram sink.
 * - Cleans up every sidecar and network on workspace removal or node revocation (`4001`).
 */
export const createNodeResourceTunnelClient = (input: {
  readonly nodeId: string;
  readonly controller: NodeResourceTunnelGatewayController;
}): NodeResourceTunnelClient => {
  const byRunId = new Map<string, ActiveTunnelEntry>();
  const byStreamId = new Map<number, ActiveTunnelEntry>();
  let activeSink: ResourceDatagramSink | null = null;
  let tornDownAll = false;

  const detachEntry = (entry: ActiveTunnelEntry): void => {
    if (byRunId.get(entry.runId) === entry) byRunId.delete(entry.runId);
    if (byStreamId.get(entry.streamId) === entry) byStreamId.delete(entry.streamId);
    closeUdpQuietly(entry.udpSocket);
    entry.udpSocket = null;
  };

  const ensureUdpRelay = (entry: ActiveTunnelEntry): Effect.Effect<void, NodeResourceTunnelError> =>
    Effect.suspend(() => {
      if (entry.udpSocket !== null) return Effect.void;
      return Effect.tryPromise({
        try: async () => {
          const socket = await bindLoopbackUdpSocket((msg, rinfo) => {
            if (rinfo.address !== entry.endpoint.udpHost || rinfo.port !== entry.endpoint.udpPort) {
              return;
            }
            if (msg.byteLength === 0 || msg.byteLength > RESOURCE_TUNNEL_MAX_DATAGRAM_BYTES) {
              return;
            }
            const sink = activeSink;
            if (sink !== null && byStreamId.get(entry.streamId) === entry) {
              sink(entry.streamId, new Uint8Array(msg.buffer, msg.byteOffset, msg.byteLength));
            }
          });
          if (byRunId.get(entry.runId) !== entry) {
            closeUdpQuietly(socket);
            return;
          }
          entry.udpSocket = socket;
        },
        catch: () =>
          new NodeResourceTunnelError({
            code: "resource-tunnel-relay-failed",
            message: "Failed to bind loopback UDP relay socket for local resource tunnel.",
          }),
      });
    });

  const configure: NodeResourceTunnelClient["configure"] = (rawParams) =>
    Effect.gen(function* () {
      if (tornDownAll) {
        return yield* new NodeResourceTunnelError({
          code: "node-revoked",
          message: "Node has been revoked and cannot configure resource tunnels.",
        });
      }
      const config = yield* validateResourceTunnelConfigure(rawParams, input.nodeId);
      const fingerprint = configFingerprintOf(config);
      const existingByRun = byRunId.get(config.runId);
      const existingByStream = byStreamId.get(config.streamId);
      if (existingByStream !== undefined && existingByStream.runId !== config.runId) {
        return yield* new NodeResourceTunnelError({
          code: "stream-conflict",
          message: `Resource tunnel streamId ${String(config.streamId)} is already bound to another run.`,
        });
      }
      if (existingByRun !== undefined) {
        if (config.keyGeneration < existingByRun.keyGeneration) {
          return yield* new NodeResourceTunnelError({
            code: "stale-key-generation",
            message: `Refusing to downgrade resource tunnel keyGeneration (${String(config.keyGeneration)} < ${String(existingByRun.keyGeneration)}).`,
          });
        }
        if (
          existingByRun.streamId === config.streamId &&
          existingByRun.configFingerprint === fingerprint
        ) {
          yield* ensureUdpRelay(existingByRun);
          return {
            accepted: true as const,
            runId: config.runId,
            streamId: config.streamId,
            keyGeneration: config.keyGeneration,
          };
        }
      }

      const replace = existingByRun !== undefined;
      const endpoint = yield* input.controller.ensureSidecar(config, { replace });

      if (existingByRun !== undefined) {
        if (existingByRun.streamId !== config.streamId) {
          byStreamId.delete(existingByRun.streamId);
          detachEntry(existingByRun);
        } else {
          existingByRun.keyGeneration = config.keyGeneration;
          existingByRun.configFingerprint = fingerprint;
          existingByRun.endpoint = endpoint;
          yield* ensureUdpRelay(existingByRun);
          return {
            accepted: true as const,
            runId: config.runId,
            streamId: config.streamId,
            keyGeneration: config.keyGeneration,
          };
        }
      }

      const entry: ActiveTunnelEntry = {
        runId: config.runId,
        streamId: config.streamId,
        keyGeneration: config.keyGeneration,
        configFingerprint: fingerprint,
        endpoint,
        dnsIp: config.dnsIp,
        reachSubnet: config.reachSubnet,
        udpSocket: null,
      };
      byRunId.set(config.runId, entry);
      byStreamId.set(config.streamId, entry);
      yield* ensureUdpRelay(entry).pipe(
        Effect.onError(() =>
          Effect.sync(() => {
            detachEntry(entry);
          }).pipe(Effect.andThen(input.controller.removeSidecar(config.runId).pipe(Effect.ignore))),
        ),
      );
      return {
        accepted: true as const,
        runId: config.runId,
        streamId: config.streamId,
        keyGeneration: config.keyGeneration,
      };
    });

  const teardown: NodeResourceTunnelClient["teardown"] = (rawParams) =>
    Effect.gen(function* () {
      const decoded = decodeTeardownParams(rawParams);
      if (Option.isNone(decoded)) {
        return yield* new NodeResourceTunnelError({
          code: "invalid-resource-tunnel-teardown",
          message: "Malformed resource-tunnel.teardown parameters.",
        });
      }
      const params = decoded.value;
      if (params.nodeId !== input.nodeId) {
        return yield* new NodeResourceTunnelError({
          code: "unauthorized-resource",
          message: "Resource tunnel teardown nodeId does not match this paired node.",
        });
      }
      const entry = byRunId.get(params.runId);
      if (entry !== undefined) {
        if (params.keyGeneration < entry.keyGeneration) {
          return yield* new NodeResourceTunnelError({
            code: "stale-key-generation",
            message: "Refusing stale resource tunnel teardown.",
          });
        }
        detachEntry(entry);
      }
      yield* input.controller.removeSidecar(params.runId);
      return {
        tornDown: true,
        runId: params.runId,
        streamId: params.streamId,
      };
    });

  const handleInboundDatagram: NodeResourceTunnelClient["handleInboundDatagram"] = (
    streamId,
    datagram,
  ) => {
    if (datagram.byteLength === 0 || datagram.byteLength > RESOURCE_TUNNEL_MAX_DATAGRAM_BYTES) {
      return;
    }
    const entry = byStreamId.get(streamId);
    if (entry === undefined || entry.udpSocket === null) return;
    try {
      entry.udpSocket.send(datagram, entry.endpoint.udpPort, entry.endpoint.udpHost);
    } catch {
      // WireGuard handles dropped UDP datagrams natively.
    }
  };

  return {
    configure,
    teardown,
    handleInboundDatagram,
    attachDatagramSink: (sink) => {
      activeSink = sink;
    },
    detachDatagramSink: (sink) => {
      if (activeSink === sink) activeSink = null;
    },
    activeNetworkForRun: (runId) => {
      const entry = byRunId.get(runId);
      if (entry === undefined) return undefined;
      return {
        runId: entry.runId,
        streamId: entry.streamId,
        keyGeneration: entry.keyGeneration,
        containerName: entry.endpoint.containerName,
        networkName: entry.endpoint.networkName,
        dnsIp: entry.dnsIp,
        reachSubnet: entry.reachSubnet,
      };
    },
    teardownRun: (runId) =>
      Effect.gen(function* () {
        const entry = byRunId.get(runId);
        if (entry !== undefined) detachEntry(entry);
        yield* input.controller.removeSidecar(runId).pipe(Effect.ignore);
      }),
    closeRelays: () =>
      Effect.sync(() => {
        activeSink = null;
        for (const entry of byRunId.values()) {
          closeUdpQuietly(entry.udpSocket);
          entry.udpSocket = null;
        }
      }),
    teardownAll: () =>
      Effect.gen(function* () {
        tornDownAll = true;
        activeSink = null;
        for (const entry of Array.from(byRunId.values())) {
          detachEntry(entry);
        }
        return yield* input.controller.removeAllSidecars();
      }),
  };
};
