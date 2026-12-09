import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import dgram from "node:dgram";
import * as fs from "node:fs";
import net from "node:net";
import * as os from "node:os";
import * as path from "node:path";

import { Effect, Redacted, Schema } from "effect";

import {
  NodeResourceTunnelConfigureParams,
  NodeResourceTunnelTeardownParams,
  type NodeResourceTunnelConfigureAck,
  type NodeResourceTunnelTeardownAck,
} from "./protocol.ts";

/**
 * Immutable digest-pinned Sealant Boat/node resource gateway image (`sealant-boat-gateway`).
 * Kept in sync with `Dockerfile`'s `MEND_BOAT_GATEWAY_IMAGE` by `scripts/sealant-pins.mjs`.
 */
export const DEFAULT_RESOURCE_TUNNEL_GATEWAY_IMAGE =
  "ghcr.io/sealant-sh/sealant-boat-gateway-next@sha256:193f962912f3ed78c66ef2b39df281bb6e34a5dba43ecce04273a338782be9e4";

export const RESOURCE_TUNNEL_OWNER_LABEL = "mend.node.resource-tunnel";
export const RESOURCE_TUNNEL_NODE_ID_LABEL = "mend.node.node_id";
export const RESOURCE_TUNNEL_RUN_ID_LABEL = "mend.node.run_id";
export const RESOURCE_TUNNEL_STREAM_ID_LABEL = "mend.node.resource-tunnel.stream_id";
export const RESOURCE_TUNNEL_GENERATION_LABEL = "mend.node.resource-tunnel.generation";
export const RESOURCE_TUNNEL_NETWORK_LABEL = "mend.node.resource-tunnel.network";
export const RESOURCE_TUNNEL_GATEWAY_IP_LABEL = "mend.node.resource-tunnel.gateway_ip";
export const RESOURCE_TUNNEL_REACH_SUBNET_LABEL = "mend.node.resource-tunnel.reach_subnet";

const GATEWAY_PROGRAM = "/usr/local/lib/sealant/gateway.py";
const UNIX_RELAY_ENDPOINT = "unix:/run/sealant-relay/carrier.sock";
const TUNNEL_CIDR = "100.127.255.252/30";
const TUNNEL_GATEWAY_IP = "100.127.255.253";
const TUNNEL_CLIENT_IP = "100.127.255.254";
const TUNNEL_MTU = 1380;

const MAX_DATAGRAM_BYTES = 65_535;
const MAX_INBOUND_DATAGRAMS = 256;
const MAX_INBOUND_BYTES = 1024 * 1024;
const MAX_CARRIER_WRITE_BYTES = 512 * 1024;
const MAX_ALIASES = 64;
const MAX_UNIX_SOCKET_PATH_BYTES = 100;
const STATUS_POLL_TIMEOUT_MS = 10_000;
const STATUS_POLL_INTERVAL_MS = 100;

const IMMUTABLE_IMAGE_RE =
  /^[a-z0-9][a-z0-9._/-]*(?::[0-9]+)?(?:\/[a-z0-9._-]+)*@sha256:[a-f0-9]{64}$/;
const WIREGUARD_KEY_RE = /^[A-Za-z0-9+/]{43}=$/;
const RESOURCE_ALIAS_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

export interface TunnelCommandResult {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number;
}

export interface TunnelCommandOptions {
  readonly input?: string;
  readonly timeoutMs?: number;
  readonly allowNonZero?: boolean;
  readonly signal?: AbortSignal;
}

export type TunnelCommandRunner = (
  command: string,
  args: ReadonlyArray<string>,
  options?: TunnelCommandOptions,
) => Promise<TunnelCommandResult>;

export class ResourceTunnelError extends Schema.TaggedError<ResourceTunnelError>()(
  "ResourceTunnelError",
  {
    code: Schema.String,
    message: Schema.String,
  },
) {}

export interface ActiveWorkspaceTunnelInfo {
  readonly runId: string;
  readonly streamId: number;
  readonly keyGeneration: number;
  readonly networkName: string;
  readonly gatewayContainerName: string;
  readonly sidecarIp: string;
  readonly reachSubnet: string;
  readonly aliases: ReadonlyArray<string>;
}

export type OutboundResourceDatagramSender = (streamId: number, payload: Uint8Array) => void;

export interface ResourceTunnelManagerOptions {
  readonly nodeId: string;
  readonly nodeStateRoot: string;
  readonly runner: TunnelCommandRunner;
  readonly gatewayImage?: string;
  readonly platform?: NodeJS.Platform;
  readonly log?: (line: string) => void;
  readonly logError?: (line: string) => void;
}

export interface ResourceTunnelManager {
  readonly configure: (
    rawParams: Readonly<Record<string, unknown>>,
  ) => Effect.Effect<NodeResourceTunnelConfigureAck, ResourceTunnelError>;
  readonly teardown: (
    rawParams: Readonly<Record<string, unknown>>,
  ) => Effect.Effect<NodeResourceTunnelTeardownAck, ResourceTunnelError>;
  readonly getActiveForRun: (runId: string) => ActiveWorkspaceTunnelInfo | undefined;
  readonly installWorkspaceRoutes: (
    containerId: string,
    target: { readonly gatewayIp: string; readonly reachSubnet: string },
    signal?: AbortSignal,
  ) => Promise<void>;
  readonly cleanupNetworkIfUnused: (runId: string) => Promise<void>;
  readonly deliverInboundDatagram: (streamId: number, payload: Uint8Array) => void;
  readonly attachOutboundSender: (sender: OutboundResourceDatagramSender) => () => void;
  readonly watchSidecarRestarts: () => Effect.Effect<void, never, import("effect").Scope.Scope>;
  readonly reconcileOnStartup: () => Effect.Effect<void>;
  readonly closeRelays: () => Effect.Effect<void>;
  readonly revokeAll: () => Effect.Effect<ReadonlyArray<string>>;
}

interface PersistedTunnelEntry {
  readonly runId: string;
  readonly streamId: number;
  readonly keyGeneration: number;
  readonly networkName: string;
  readonly networkSubnet: string;
  readonly gatewayContainerName: string;
  readonly sidecarIp: string;
  readonly reachSubnet: string;
  readonly aliases: ReadonlyArray<string>;
  readonly relayDir: string | null;
  readonly endpointKind: "unix" | "udp";
  readonly udpPort?: number;
  readonly pendingNetworkCleanup: boolean;
}

interface PersistedTunnelState {
  readonly version: 1;
  readonly retiredGenerations: Readonly<Record<string, number>>;
  readonly activeTunnels: Readonly<Record<string, PersistedTunnelEntry>>;
}

const PersistedTunnelEntrySchema = Schema.Struct({
  runId: Schema.NonEmptyString,
  streamId: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  keyGeneration: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  networkName: Schema.NonEmptyString,
  networkSubnet: Schema.NonEmptyString,
  gatewayContainerName: Schema.NonEmptyString,
  sidecarIp: Schema.NonEmptyString,
  reachSubnet: Schema.NonEmptyString,
  aliases: Schema.Array(Schema.String),
  relayDir: Schema.NullOr(Schema.String),
  endpointKind: Schema.Literals(["unix", "udp"]),
  udpPort: Schema.optionalKey(
    Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(65_535)),
  ),
  pendingNetworkCleanup: Schema.Boolean,
});

const PersistedTunnelStateSchema = Schema.Struct({
  version: Schema.Literal(1),
  retiredGenerations: Schema.Record(Schema.String, Schema.Int),
  activeTunnels: Schema.Record(Schema.String, PersistedTunnelEntrySchema),
});

const GatewayConfigureResponseSchema = Schema.Struct({
  configured: Schema.Literal(true),
});

const GatewayRouteResponseSchema = Schema.Struct({
  routed: Schema.Literal(true),
  gateway: Schema.NonEmptyString,
  subnet: Schema.NonEmptyString,
  dns: Schema.Literal("100.127.255.253/32"),
});

const GatewayClientStatusSchema = Schema.Struct({
  format: Schema.Literal("sealant-resource-client-status-v1"),
  config: Schema.Struct({
    format: Schema.Literal("sealant-node-resource-tunnel-client-v1"),
    binding: Schema.NonEmptyString,
    keyGeneration: Schema.Int,
    publicKey: Schema.NonEmptyString,
    peerKey: Schema.NonEmptyString,
    subnet: Schema.NonEmptyString,
    endpoint: Schema.NonEmptyString,
    resolvedEndpoint: Schema.NonEmptyString,
    keepaliveSeconds: Schema.Int,
    aliases: Schema.Array(Schema.String),
  }),
  gateway: Schema.Literal(TUNNEL_GATEWAY_IP),
  client: Schema.Literal(TUNNEL_CLIENT_IP),
  localIp: Schema.NonEmptyString,
  dns: Schema.Literal("udp-and-tcp"),
  peerHandshake: Schema.Literals(["verified", "unverified"]),
  latestHandshakeEpoch: Schema.Finite,
  latestHandshakeAgeSeconds: Schema.optionalKey(Schema.NullOr(Schema.Finite)),
});

interface CarrierRelay {
  readonly endpoint: string;
  readonly relayDir: string | null;
  readonly udpPort?: number;
  readonly deliverInbound: (payload: Uint8Array) => void;
  readonly close: () => Promise<void>;
}

interface ValidatedClientConfig {
  readonly runId: string;
  readonly nodeId: string;
  readonly binding: string;
  readonly streamId: number;
  readonly keyGeneration: number;
  readonly gatewayPublicKey: string;
  readonly clientPublicKey: string;
  readonly clientPrivateKey: Redacted.Redacted;
  readonly reachSubnet: string;
  readonly keepaliveSeconds: number;
  readonly aliases: ReadonlyArray<string>;
}

interface ActiveTunnelRecord {
  readonly runId: string;
  readonly binding: string;
  readonly streamId: number;
  keyGeneration: number;
  readonly networkName: string;
  readonly networkSubnet: string;
  readonly gatewayContainerName: string;
  readonly sidecarIp: string;
  readonly reachSubnet: string;
  aliases: ReadonlyArray<string>;
  readonly endpointKind: "unix" | "udp";
  relay: CarrierRelay | null;
  /** In-memory redacted peer config for automatic sidecar crash recovery; never written to disk. */
  lastConfig: ValidatedClientConfig | null;
  pendingNetworkCleanup: boolean;
}

const decodeConfigureParams = Schema.decodeUnknownResult(NodeResourceTunnelConfigureParams);
const decodeTeardownParams = Schema.decodeUnknownResult(NodeResourceTunnelTeardownParams);
const decodePersistedState = Schema.decodeUnknownOption(PersistedTunnelStateSchema);
const decodeGatewayConfigureResp = Schema.decodeUnknownOption(GatewayConfigureResponseSchema);
const decodeGatewayRouteResp = Schema.decodeUnknownOption(GatewayRouteResponseSchema);
const decodeGatewayStatus = Schema.decodeUnknownOption(GatewayClientStatusSchema);

const isEnoent = (error: unknown): boolean =>
  typeof error === "object" &&
  error !== null &&
  "code" in error &&
  Reflect.get(error, "code") === "ENOENT";

const isNoSuchContainer = (message: string): boolean =>
  /no such container|no such object|not found/i.test(message);

const isNoSuchNetwork = (message: string): boolean => /no such network|not found/i.test(message);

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

const uint32ToIpv4 = (value: number): string =>
  `${String((value >>> 24) & 0xff)}.${String((value >>> 16) & 0xff)}.${String((value >>> 8) & 0xff)}.${String(value & 0xff)}`;

const parseIpv4Cidr = (
  cidr: string,
):
  | { readonly networkInt: number; readonly prefix: number; readonly maskInt: number }
  | undefined => {
  const slash = cidr.indexOf("/");
  if (slash === -1 || cidr.indexOf("/", slash + 1) !== -1) return undefined;
  const ipInt = parseIpv4ToUint32(cidr.slice(0, slash));
  const prefixText = cidr.slice(slash + 1);
  if (ipInt === undefined || !/^(?:0|[1-9]\d?)$/.test(prefixText)) return undefined;
  const prefix = Number(prefixText);
  if (!Number.isInteger(prefix) || prefix < 0 || prefix > 32) return undefined;
  const maskInt = prefix === 0 ? 0 : (0xffff_ffff << (32 - prefix)) >>> 0;
  if ((ipInt & maskInt) >>> 0 !== ipInt) return undefined;
  return { networkInt: ipInt, prefix, maskInt };
};

const cidrsOverlap = (a: string, b: string): boolean => {
  const pa = parseIpv4Cidr(a);
  const pb = parseIpv4Cidr(b);
  if (pa === undefined || pb === undefined) return false;
  const minPrefix = Math.min(pa.prefix, pb.prefix);
  const mask = minPrefix === 0 ? 0 : (0xffff_ffff << (32 - minPrefix)) >>> 0;
  return (pa.networkInt & mask) >>> 0 === (pb.networkInt & mask) >>> 0;
};

const isRfc1918Ipv4 = (ipInt: number): boolean => {
  const mask8 = 0xff00_0000;
  const mask12 = 0xfff0_0000;
  const mask16 = 0xffff_0000;
  return (
    (ipInt & mask8) >>> 0 === 0x0a00_0000 ||
    (ipInt & mask12) >>> 0 === 0xac10_0000 ||
    (ipInt & mask16) >>> 0 === 0xc0a8_0000
  );
};

const validateReachSubnetCidr = (cidr: string): string | undefined => {
  const parsed = parseIpv4Cidr(cidr);
  if (parsed === undefined || parsed.prefix !== 27) return undefined;
  const broadcastInt = (parsed.networkInt | (~parsed.maskInt >>> 0)) >>> 0;
  if (!isRfc1918Ipv4(parsed.networkInt) || !isRfc1918Ipv4(broadcastInt)) return undefined;
  if (cidrsOverlap(cidr, TUNNEL_CIDR)) return undefined;
  return `${uint32ToIpv4(parsed.networkInt)}/27`;
};

const isValidWireGuardKey = (value: string): boolean => {
  if (!WIREGUARD_KEY_RE.test(value)) return false;
  const raw = Buffer.from(value, "base64");
  if (raw.length !== 32 || raw.toString("base64") !== value) return false;
  return raw.some((byte) => byte !== 0);
};

/** 64-char hex binding matching Sealant's `(nodeId, runId)` identity. */
export const resourceTunnelBinding = (nodeId: string, runId: string): string =>
  createHash("sha256")
    .update(JSON.stringify([nodeId, runId]))
    .digest("hex");

/** Deterministic PC-side WireGuard gateway container name matching Sealant's `pairedNodeLocalGatewayName`. */
export const resourceTunnelGatewayName = (nodeId: string, runId: string): string =>
  `mend-node-rtgw-${resourceTunnelBinding(nodeId, runId).slice(0, 24)}`;

/** Deterministic dedicated per-run Docker bridge network name for a linked workspace + sidecar. */
export const resourceTunnelNetworkName = (nodeId: string, runId: string): string =>
  `mend-node-rtnet-${resourceTunnelBinding(nodeId, runId).slice(0, 24)}`;

/**
 * Allocates a non-overlapping RFC1918 `/28` inside `172.30.0.0/16` (4,096 blocks) avoiding
 * `existingSubnets`, `reachSubnet`, and `100.127.255.252/30`.
 */
export const allocatePerRunBridgeSubnet = (
  binding: string,
  reachSubnet: string,
  existingSubnets: ReadonlyArray<string>,
): { readonly subnet: string; readonly gatewayIp: string; readonly sidecarIp: string } => {
  const startBlock = Number.parseInt(binding.slice(0, 4), 16) % 4096;
  const baseIp = 0xac1e_0000; // 172.30.0.0
  for (let offset = 0; offset < 4096; offset += 1) {
    const block = (startBlock + offset) % 4096;
    const netInt = (baseIp + block * 16) >>> 0;
    const candidate = `${uint32ToIpv4(netInt)}/28`;
    if (cidrsOverlap(candidate, reachSubnet) || cidrsOverlap(candidate, TUNNEL_CIDR)) continue;
    if (existingSubnets.some((used) => cidrsOverlap(candidate, used))) continue;
    return {
      subnet: candidate,
      gatewayIp: uint32ToIpv4((netInt + 1) >>> 0),
      sidecarIp: uint32ToIpv4((netInt + 2) >>> 0),
    };
  }
  throw new ResourceTunnelError({
    code: "tunnel-network-exhausted",
    message: "No free RFC1918 /28 subnet available for paired-node resource tunnel network.",
  });
};

const assertOwnedPrivateDir = (dirPath: string): "present" | "missing" => {
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(dirPath);
  } catch (error) {
    if (isEnoent(error)) return "missing";
    throw new ResourceTunnelError({
      code: "tunnel-storage-error",
      message: `Failed to inspect tunnel directory '${dirPath}'.`,
    });
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new ResourceTunnelError({
      code: "tunnel-storage-error",
      message: `Refusing to use non-directory or symbolic link path '${dirPath}'.`,
    });
  }
  if (typeof process.getuid === "function" && stat.uid !== process.getuid()) {
    throw new ResourceTunnelError({
      code: "tunnel-storage-error",
      message: `Refusing to use directory '${dirPath}' owned by another user.`,
    });
  }
  return "present";
};

const ensureDirMode = (dirPath: string, mode: number): void => {
  if (assertOwnedPrivateDir(dirPath) === "missing") {
    fs.mkdirSync(dirPath, { recursive: true, mode });
    assertOwnedPrivateDir(dirPath);
  }
  fs.chmodSync(dirPath, mode);
};

const unlinkIfSocket = (socketPath: string): void => {
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(socketPath);
  } catch (error) {
    if (isEnoent(error)) return;
    throw error;
  }
  if (stat.isSymbolicLink() || stat.isDirectory()) {
    throw new ResourceTunnelError({
      code: "tunnel-storage-error",
      message: `Refusing to replace non-socket path '${socketPath}'.`,
    });
  }
  fs.unlinkSync(socketPath);
};

/**
 * Starts the hardened Linux host Unix-socket carrier relay inside a `0700` parent directory:
 * - Parent `<relayRoot>` is mode `0700` (unreachable by any other host user).
 * - Run subdir `<relayDir>` is mode `0711` (traversable by bind-mounted container UID 0, never listable).
 * - Socket `carrier.sock` is mode `0602` (or `0600` if root) — NEVER `0666`.
 * - Rejects duplicate connections while an active carrier socket is live (no arbitrary eviction).
 * - Enforces strictly bounded inbound queue (`256` datagrams / `1 MiB`).
 */
const startUnixCarrierRelay = async (input: {
  readonly relayParentRoot?: string;
  readonly relayRoot: string;
  readonly runDirName: string;
  readonly streamId: number;
  readonly getOutboundSender: () => OutboundResourceDatagramSender | null;
}): Promise<CarrierRelay> => {
  if (input.relayParentRoot !== undefined) {
    ensureDirMode(input.relayParentRoot, 0o700);
  }
  ensureDirMode(input.relayRoot, 0o700);
  const relayDir = path.join(input.relayRoot, input.runDirName);
  ensureDirMode(relayDir, 0o711);
  const socketPath = path.join(relayDir, "carrier.sock");
  unlinkIfSocket(socketPath);

  let activeConn: net.Socket | null = null;
  let closed = false;
  const inboundQueue: Array<Buffer> = [];
  let inboundQueuedBytes = 0;

  const enqueueInbound = (frame: Buffer): void => {
    while (
      inboundQueue.length >= MAX_INBOUND_DATAGRAMS ||
      inboundQueuedBytes + frame.byteLength > MAX_INBOUND_BYTES
    ) {
      const dropped = inboundQueue.shift();
      if (dropped === undefined) break;
      inboundQueuedBytes -= dropped.byteLength;
    }
    inboundQueue.push(frame);
    inboundQueuedBytes += frame.byteLength;
  };

  const flushInbound = (conn: net.Socket): void => {
    if (closed || activeConn !== conn || conn.destroyed) return;
    while (inboundQueue.length > 0 && conn.writableLength <= MAX_CARRIER_WRITE_BYTES) {
      if (closed || activeConn !== conn || conn.destroyed) break;
      const next = inboundQueue.shift();
      if (next === undefined) break;
      inboundQueuedBytes -= next.byteLength;
      conn.write(next);
    }
  };

  const server = net.createServer((conn) => {
    if (closed || (activeConn !== null && !activeConn.destroyed)) {
      // Never allow a duplicate/untrusted connection to evict an active carrier.
      conn.destroy();
      return;
    }
    activeConn = conn;
    let rxBuf: Buffer = Buffer.alloc(0);

    conn.on("data", (chunk: Buffer) => {
      if (closed || activeConn !== conn) return;
      rxBuf = rxBuf.length === 0 ? chunk : Buffer.concat([rxBuf, chunk]);
      while (rxBuf.length >= 2) {
        const frameLen = rxBuf.readUInt16BE(0);
        if (frameLen === 0) {
          conn.destroy();
          return;
        }
        if (rxBuf.length < 2 + frameLen) break;
        const payload = new Uint8Array(rxBuf.subarray(2, 2 + frameLen));
        rxBuf = rxBuf.subarray(2 + frameLen);
        const sender = input.getOutboundSender();
        if (sender !== null) {
          sender(input.streamId, payload);
        }
      }
    });

    conn.on("drain", () => {
      flushInbound(conn);
    });

    const onEnd = () => {
      if (activeConn === conn) {
        activeConn = null;
      }
    };
    conn.once("close", onEnd);
    conn.once("error", () => {
      if (!conn.destroyed) conn.destroy();
      onEnd();
    });

    flushInbound(conn);
  });

  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error) => {
      server.off("listening", onListening);
      reject(error);
    };
    const onListening = () => {
      server.off("error", onError);
      resolve();
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(socketPath);
  });

  const sockMode = typeof process.getuid === "function" && process.getuid() === 0 ? 0o600 : 0o602;
  fs.chmodSync(socketPath, sockMode);

  return {
    endpoint: UNIX_RELAY_ENDPOINT,
    relayDir,
    deliverInbound: (payload) => {
      if (closed || payload.byteLength === 0 || payload.byteLength > MAX_DATAGRAM_BYTES) return;
      const frame = Buffer.allocUnsafe(2 + payload.byteLength);
      frame.writeUInt16BE(payload.byteLength, 0);
      frame.set(payload, 2);
      if (
        activeConn !== null &&
        !activeConn.destroyed &&
        inboundQueue.length === 0 &&
        activeConn.writableLength <= MAX_CARRIER_WRITE_BYTES
      ) {
        activeConn.write(frame);
        return;
      }
      enqueueInbound(frame);
      if (activeConn !== null && !activeConn.destroyed) {
        flushInbound(activeConn);
      }
    },
    close: async () => {
      if (closed) return;
      closed = true;
      inboundQueue.length = 0;
      inboundQueuedBytes = 0;
      if (activeConn !== null && !activeConn.destroyed) {
        activeConn.destroy();
      }
      activeConn = null;
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
      try {
        unlinkIfSocket(socketPath);
      } catch {
        // Best effort socket removal.
      }
    },
  };
};

/** Docker Desktop (macOS/Windows) UDP relay over `host.docker.internal:<port>`. */
const startUdpCarrierRelay = async (input: {
  readonly streamId: number;
  readonly preferredPort?: number;
  readonly getOutboundSender: () => OutboundResourceDatagramSender | null;
}): Promise<CarrierRelay> => {
  const socket = dgram.createSocket("udp4");
  let closed = false;
  let peerAddress: string | null = null;
  let peerPort: number | null = null;
  const inboundQueue: Array<Buffer> = [];
  let inboundQueuedBytes = 0;

  socket.on("message", (msg, rinfo) => {
    if (closed || msg.byteLength === 0 || msg.byteLength > MAX_DATAGRAM_BYTES) return;
    if (peerAddress === null) {
      peerAddress = rinfo.address;
      peerPort = rinfo.port;
      while (inboundQueue.length > 0) {
        if (closed) break;
        const queued = inboundQueue.shift();
        if (queued === undefined) break;
        inboundQueuedBytes -= queued.byteLength;
        socket.send(queued, peerPort, peerAddress);
      }
    } else if (peerAddress === rinfo.address) {
      peerPort = rinfo.port;
    } else {
      // Reject packets from unrelated source addresses.
      return;
    }
    const sender = input.getOutboundSender();
    if (sender !== null) {
      sender(input.streamId, new Uint8Array(msg.buffer, msg.byteOffset, msg.byteLength));
    }
  });

  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error) => {
      socket.off("listening", onListening);
      reject(error);
    };
    const onListening = () => {
      socket.off("error", onError);
      resolve();
    };
    socket.once("error", onError);
    socket.once("listening", onListening);
    socket.bind(input.preferredPort ?? 0, "127.0.0.1");
  });

  const boundPort = socket.address().port;

  return {
    endpoint: `host.docker.internal:${String(boundPort)}`,
    relayDir: null,
    udpPort: boundPort,
    deliverInbound: (payload) => {
      if (closed || payload.byteLength === 0 || payload.byteLength > MAX_DATAGRAM_BYTES) return;
      const copy = Buffer.from(payload);
      if (peerAddress !== null && peerPort !== null) {
        socket.send(copy, peerPort, peerAddress);
        return;
      }
      while (
        inboundQueue.length >= MAX_INBOUND_DATAGRAMS ||
        inboundQueuedBytes + copy.byteLength > MAX_INBOUND_BYTES
      ) {
        const dropped = inboundQueue.shift();
        if (dropped === undefined) break;
        inboundQueuedBytes -= dropped.byteLength;
      }
      inboundQueue.push(copy);
      inboundQueuedBytes += copy.byteLength;
    },
    close: async () => {
      if (closed) return;
      closed = true;
      inboundQueue.length = 0;
      inboundQueuedBytes = 0;
      await new Promise<void>((resolve) => {
        socket.close(() => resolve());
      });
    },
  };
};

/**
 * Manages paired-PC WireGuard resource tunnel sidecars, per-run dedicated Docker networks,
 * short-lived workspace route injection, serialized lifecycle RPCs, crash/restart recovery,
 * and fail-closed revocation cleanup (ADR 0030 §4.B, SLNT-1632).
 */
export const createResourceTunnelManager = (
  options: ResourceTunnelManagerOptions,
): ResourceTunnelManager => {
  const platform = options.platform ?? process.platform;
  const gatewayImage = options.gatewayImage ?? DEFAULT_RESOURCE_TUNNEL_GATEWAY_IMAGE;
  if (!IMMUTABLE_IMAGE_RE.test(gatewayImage)) {
    throw new ResourceTunnelError({
      code: "invalid-gateway-image",
      message: "Resource tunnel gateway image must be pinned by an immutable sha256 digest.",
    });
  }

  const stateRoot = path.join(options.nodeStateRoot, "tunnels");
  const stateFilePath = path.join(stateRoot, "state.json");
  const uid = typeof process.getuid === "function" ? String(process.getuid()) : "user";
  const nodeRelayHash = createHash("sha256").update(options.nodeId).digest("hex").slice(0, 12);
  const candidateRelayRoot = path.join(stateRoot, "relays");
  const tmpRelayParent = path.join(os.tmpdir(), `mend-node-tunnels-${uid}`);
  const relayRoot =
    path.join(candidateRelayRoot, "0".repeat(24), "carrier.sock").length <
    MAX_UNIX_SOCKET_PATH_BYTES
      ? candidateRelayRoot
      : path.join(tmpRelayParent, nodeRelayHash);

  const activeByRunId = new Map<string, ActiveTunnelRecord>();
  const runIdByStreamId = new Map<number, string>();
  const retiredGenerationByRunId = new Map<string, number>();
  const runLocks = new Map<string, Promise<void>>();
  const inFlightOps = new Set<{
    readonly abort: () => void;
    readonly settled: Promise<void>;
  }>();

  let outboundSender: OutboundResourceDatagramSender | null = null;
  let revoked = false;
  let shuttingDown = false;
  let imageVerifiedLocally = false;
  let imagePullInFlight: Promise<void> | null = null;
  const warmPullController = new AbortController();

  const persistState = (): void => {
    ensureDirMode(options.nodeStateRoot, 0o700);
    ensureDirMode(stateRoot, 0o700);
    const retiredRecord: Record<string, number> = {};
    for (const [runId, gen] of retiredGenerationByRunId.entries()) {
      retiredRecord[runId] = gen;
    }
    const activeRecord: Record<string, PersistedTunnelEntry> = {};
    for (const [runId, entry] of activeByRunId.entries()) {
      activeRecord[runId] = {
        runId: entry.runId,
        streamId: entry.streamId,
        keyGeneration: entry.keyGeneration,
        networkName: entry.networkName,
        networkSubnet: entry.networkSubnet,
        gatewayContainerName: entry.gatewayContainerName,
        sidecarIp: entry.sidecarIp,
        reachSubnet: entry.reachSubnet,
        aliases: [...entry.aliases],
        relayDir: entry.relay?.relayDir ?? null,
        endpointKind: entry.endpointKind,
        ...(entry.relay?.udpPort === undefined ? {} : { udpPort: entry.relay.udpPort }),
        pendingNetworkCleanup: entry.pendingNetworkCleanup,
      };
    }
    const payload: PersistedTunnelState = {
      version: 1,
      retiredGenerations: retiredRecord,
      activeTunnels: activeRecord,
    };
    const tmpPath = `${stateFilePath}.tmp.${String(process.pid)}`;
    fs.writeFileSync(tmpPath, JSON.stringify(payload, null, 2), { encoding: "utf8", mode: 0o600 });
    fs.chmodSync(tmpPath, 0o600);
    fs.renameSync(tmpPath, stateFilePath);
  };

  const loadPersistedState = (): PersistedTunnelState | null => {
    try {
      const stat = fs.lstatSync(stateFilePath);
      if (stat.isSymbolicLink() || !stat.isFile()) return null;
      const raw = JSON.parse(fs.readFileSync(stateFilePath, "utf8")) as unknown;
      const decoded = decodePersistedState(raw);
      return decoded._tag === "Some" ? decoded.value : null;
    } catch {
      return null;
    }
  };

  const serializeForRun = async <A>(
    runId: string,
    fn: (signal: AbortSignal) => Promise<A>,
  ): Promise<A> => {
    const controller = new AbortController();
    const prev = runLocks.get(runId) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = prev.then(() => gate);
    runLocks.set(runId, tail);

    let markSettled!: () => void;
    const settled = new Promise<void>((resolve) => {
      markSettled = resolve;
    });
    const op = { abort: () => controller.abort(), settled };
    inFlightOps.add(op);

    try {
      await prev;
      return await fn(controller.signal);
    } finally {
      inFlightOps.delete(op);
      markSettled();
      release();
      if (runLocks.get(runId) === tail) {
        runLocks.delete(runId);
      }
    }
  };

  const ensureGatewayImageAvailable = async (signal?: AbortSignal): Promise<void> => {
    if (imageVerifiedLocally) return;
    if (imagePullInFlight === null) {
      const pending = (async () => {
        const inspect = await options.runner("docker", ["image", "inspect", "--", gatewayImage], {
          timeoutMs: 10_000,
          allowNonZero: true,
          signal: warmPullController.signal,
        });
        if (inspect.exitCode === 0) {
          imageVerifiedLocally = true;
          return;
        }
        const pull = await options.runner("docker", ["pull", gatewayImage], {
          timeoutMs: 120_000,
          allowNonZero: true,
          signal: warmPullController.signal,
        });
        if (pull.exitCode !== 0) {
          throw new ResourceTunnelError({
            code: "gateway-image-unavailable",
            message: "Failed to pull pinned resource tunnel gateway image.",
          });
        }
        imageVerifiedLocally = true;
      })();
      imagePullInFlight = pending.finally(() => {
        if (imagePullInFlight === pending) imagePullInFlight = null;
      });
    }
    const waitPromise = imagePullInFlight;
    if (signal === undefined) {
      await waitPromise;
      return;
    }
    if (signal.aborted) {
      throw new ResourceTunnelError({
        code: "tunnel-aborted",
        message: "Resource tunnel gateway image check aborted.",
      });
    }
    let onAbort: (() => void) | undefined;
    try {
      await Promise.race([
        waitPromise,
        new Promise<never>((_, reject) => {
          onAbort = () => {
            reject(
              new ResourceTunnelError({
                code: "tunnel-aborted",
                message: "Resource tunnel gateway image check aborted.",
              }),
            );
          };
          signal.addEventListener("abort", onAbort, { once: true });
        }),
      ]);
    } finally {
      if (onAbort !== undefined) {
        signal.removeEventListener("abort", onAbort);
      }
    }
  };

  const listExistingDockerSubnets = async (
    signal?: AbortSignal,
  ): Promise<ReadonlyArray<string>> => {
    const ls = await options.runner("docker", ["network", "ls", "-q"], {
      timeoutMs: 10_000,
      allowNonZero: true,
      ...(signal === undefined ? {} : { signal }),
    });
    if (ls.exitCode !== 0) return [];
    const ids = ls.stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
    if (ids.length === 0) return [];
    const inspect = await options.runner(
      "docker",
      ["network", "inspect", "--format", "{{range .IPAM.Config}}{{.Subnet}}\n{{end}}", ...ids],
      {
        timeoutMs: 10_000,
        allowNonZero: true,
        ...(signal === undefined ? {} : { signal }),
      },
    );
    if (inspect.exitCode !== 0) return [];
    return inspect.stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
  };

  const ensurePerRunNetwork = async (
    runId: string,
    binding: string,
    reachSubnet: string,
    signal?: AbortSignal,
  ): Promise<{
    readonly networkName: string;
    readonly subnet: string;
    readonly sidecarIp: string;
  }> => {
    const networkName = resourceTunnelNetworkName(options.nodeId, runId);
    const inspected = await options.runner(
      "docker",
      [
        "network",
        "inspect",
        "--format",
        `{{index .Labels "${RESOURCE_TUNNEL_OWNER_LABEL}"}}\t{{index .Labels "${RESOURCE_TUNNEL_NODE_ID_LABEL}"}}\t{{index .Labels "${RESOURCE_TUNNEL_RUN_ID_LABEL}"}}\t{{range .IPAM.Config}}{{.Subnet}}{{end}}`,
        "--",
        networkName,
      ],
      {
        timeoutMs: 10_000,
        allowNonZero: true,
        ...(signal === undefined ? {} : { signal }),
      },
    );
    if (inspected.exitCode === 0) {
      const [owner, nodeLabel, runLabel, subnetRaw] = inspected.stdout.trim().split("\t");
      const parsedSubnet = subnetRaw === undefined ? undefined : parseIpv4Cidr(subnetRaw);
      if (
        owner !== "true" ||
        nodeLabel !== options.nodeId ||
        runLabel !== runId ||
        parsedSubnet === undefined
      ) {
        throw new ResourceTunnelError({
          code: "network-ownership-conflict",
          message: `Docker network '${networkName}' is not owned by this node and run.`,
        });
      }
      return {
        networkName,
        subnet: subnetRaw!,
        sidecarIp: uint32ToIpv4((parsedSubnet.networkInt + 2) >>> 0),
      };
    }

    const existingSubnets = await listExistingDockerSubnets(signal);
    const allocated = allocatePerRunBridgeSubnet(binding, reachSubnet, existingSubnets);
    await options.runner(
      "docker",
      [
        "network",
        "create",
        "--driver",
        "bridge",
        "--subnet",
        allocated.subnet,
        "--gateway",
        allocated.gatewayIp,
        "--label",
        `${RESOURCE_TUNNEL_OWNER_LABEL}=true`,
        "--label",
        `${RESOURCE_TUNNEL_NODE_ID_LABEL}=${options.nodeId}`,
        "--label",
        `${RESOURCE_TUNNEL_RUN_ID_LABEL}=${runId}`,
        networkName,
      ],
      {
        timeoutMs: 15_000,
        ...(signal === undefined ? {} : { signal }),
      },
    );
    return {
      networkName,
      subnet: allocated.subnet,
      sidecarIp: allocated.sidecarIp,
    };
  };

  const inspectOwnedSidecar = async (
    nameOrId: string,
    expectedRunId?: string,
    signal?: AbortSignal,
  ): Promise<
    | { readonly status: "missing" }
    | { readonly status: "foreign" }
    | {
        readonly status: "owned";
        readonly id: string;
        readonly name: string;
        readonly running: boolean;
        readonly runId: string;
        readonly streamId: number;
        readonly generation: number;
        readonly networkName: string;
        readonly sidecarIp: string;
        readonly reachSubnet: string;
        readonly image: string;
      }
  > => {
    const res = await options.runner(
      "docker",
      [
        "inspect",
        "--format",
        `{{.Id}}\t{{.Name}}\t{{.State.Running}}\t{{index .Config.Labels "${RESOURCE_TUNNEL_OWNER_LABEL}"}}\t{{index .Config.Labels "${RESOURCE_TUNNEL_NODE_ID_LABEL}"}}\t{{index .Config.Labels "${RESOURCE_TUNNEL_RUN_ID_LABEL}"}}\t{{index .Config.Labels "${RESOURCE_TUNNEL_STREAM_ID_LABEL}"}}\t{{index .Config.Labels "${RESOURCE_TUNNEL_GENERATION_LABEL}"}}\t{{index .Config.Labels "${RESOURCE_TUNNEL_NETWORK_LABEL}"}}\t{{index .Config.Labels "${RESOURCE_TUNNEL_GATEWAY_IP_LABEL}"}}\t{{index .Config.Labels "${RESOURCE_TUNNEL_REACH_SUBNET_LABEL}"}}\t{{.Config.Image}}`,
        "--",
        nameOrId,
      ],
      {
        timeoutMs: 10_000,
        allowNonZero: true,
        ...(signal === undefined ? {} : { signal }),
      },
    );
    if (res.exitCode !== 0) {
      if (isNoSuchContainer(res.stderr)) return { status: "missing" };
      throw new ResourceTunnelError({
        code: "docker-inspect-failed",
        message: `Failed to inspect resource tunnel sidecar '${nameOrId}'.`,
      });
    }
    const parts = res.stdout.trim().split("\t");
    if (parts.length < 12) {
      return { status: "foreign" };
    }
    const [
      id = "",
      rawName = "",
      runningText = "",
      owner = "",
      nodeLabel = "",
      runLabel = "",
      streamText = "",
      genText = "",
      netLabel = "",
      ipLabel = "",
      reachLabel = "",
      image = "",
    ] = parts;
    if (owner !== "true" || nodeLabel !== options.nodeId) {
      return { status: "foreign" };
    }
    if (expectedRunId !== undefined && runLabel !== expectedRunId) {
      return { status: "foreign" };
    }
    const streamId = Number(streamText);
    const generation = Number(genText);
    return {
      status: "owned",
      id,
      name: rawName.replace(/^\//, ""),
      running: runningText === "true",
      runId: runLabel,
      streamId: Number.isInteger(streamId) ? streamId : 0,
      generation: Number.isInteger(generation) ? generation : 0,
      networkName: netLabel,
      sidecarIp: ipLabel,
      reachSubnet: reachLabel,
      image,
    };
  };

  const applyGatewayConfigAndVerify = async (
    gatewayContainerName: string,
    config: ValidatedClientConfig,
    endpoint: string,
    signal?: AbortSignal,
  ): Promise<void> => {
    const stdinPayload = JSON.stringify({
      format: "sealant-node-resource-tunnel-client-v1",
      binding: config.binding,
      keyGeneration: config.keyGeneration,
      privateKey: Redacted.value(config.clientPrivateKey),
      publicKey: config.clientPublicKey,
      peerKey: config.gatewayPublicKey,
      subnet: config.reachSubnet,
      endpoint,
      keepaliveSeconds: config.keepaliveSeconds,
      aliases: [...config.aliases],
    });
    const configureRes = await options.runner(
      "docker",
      ["exec", "-i", gatewayContainerName, "python3", "-I", "-B", GATEWAY_PROGRAM, "configure"],
      {
        input: stdinPayload,
        timeoutMs: 15_000,
        allowNonZero: true,
        ...(signal === undefined ? {} : { signal }),
      },
    );
    if (configureRes.exitCode !== 0) {
      throw new ResourceTunnelError({
        code: "gateway-configure-failed",
        message: "Resource tunnel sidecar refused peer configuration.",
      });
    }
    let parsedConfigure: unknown;
    try {
      parsedConfigure = JSON.parse(configureRes.stdout.trim());
    } catch {
      parsedConfigure = null;
    }
    if (decodeGatewayConfigureResp(parsedConfigure)._tag === "None") {
      throw new ResourceTunnelError({
        code: "gateway-configure-failed",
        message: "Resource tunnel sidecar returned an invalid configure acknowledgement.",
      });
    }

    const deadline = Date.now() + STATUS_POLL_TIMEOUT_MS;
    while (Date.now() < deadline) {
      if (signal?.aborted) {
        throw new ResourceTunnelError({
          code: "tunnel-aborted",
          message: "Resource tunnel status verification aborted.",
        });
      }
      const statusRes = await options.runner(
        "docker",
        ["exec", gatewayContainerName, "python3", "-I", "-B", GATEWAY_PROGRAM, "status"],
        {
          timeoutMs: 5_000,
          allowNonZero: true,
          ...(signal === undefined ? {} : { signal }),
        },
      );
      if (statusRes.exitCode === 0) {
        let parsedStatus: unknown;
        try {
          parsedStatus = JSON.parse(statusRes.stdout.trim());
        } catch {
          parsedStatus = null;
        }
        const decoded = decodeGatewayStatus(parsedStatus);
        if (
          decoded._tag === "Some" &&
          decoded.value.config.binding === config.binding &&
          decoded.value.config.keyGeneration === config.keyGeneration &&
          decoded.value.config.publicKey === config.clientPublicKey &&
          decoded.value.config.peerKey === config.gatewayPublicKey &&
          decoded.value.config.subnet === config.reachSubnet &&
          decoded.value.config.endpoint === endpoint &&
          JSON.stringify(decoded.value.config.aliases) === JSON.stringify(config.aliases)
        ) {
          return;
        }
      }
      await new Promise((resolve) => setTimeout(resolve, STATUS_POLL_INTERVAL_MS));
    }
    throw new ResourceTunnelError({
      code: "gateway-status-timeout",
      message: "Resource tunnel sidecar did not report ready status in time.",
    });
  };

  const removeNetworkIfEmpty = async (
    networkName: string,
    signal?: AbortSignal,
  ): Promise<boolean> => {
    const inspect = await options.runner(
      "docker",
      [
        "network",
        "inspect",
        "--format",
        `{{index .Labels "${RESOURCE_TUNNEL_OWNER_LABEL}"}}\t{{index .Labels "${RESOURCE_TUNNEL_NODE_ID_LABEL}"}}\t{{len .Containers}}`,
        "--",
        networkName,
      ],
      {
        timeoutMs: 10_000,
        allowNonZero: true,
        ...(signal === undefined ? {} : { signal }),
      },
    );
    if (inspect.exitCode !== 0) {
      return isNoSuchNetwork(inspect.stderr);
    }
    const [owner, nodeLabel, countRaw] = inspect.stdout.trim().split("\t");
    if (owner !== "true" || nodeLabel !== options.nodeId) return false;
    const count = Number(countRaw);
    if (!Number.isInteger(count) || count > 0) return false;
    const rmRes = await options.runner("docker", ["network", "rm", "--", networkName], {
      timeoutMs: 10_000,
      allowNonZero: true,
      ...(signal === undefined ? {} : { signal }),
    });
    return rmRes.exitCode === 0 || isNoSuchNetwork(rmRes.stderr);
  };

  const validateConfigureInput = (
    rawParams: Readonly<Record<string, unknown>>,
  ): ValidatedClientConfig => {
    const decoded = decodeConfigureParams(rawParams);
    if (decoded._tag === "Failure") {
      throw new ResourceTunnelError({
        code: "invalid-tunnel-config",
        message: "Malformed resource-tunnel.configure payload.",
      });
    }
    const params = decoded.success;
    if (params.nodeId !== options.nodeId) {
      throw new ResourceTunnelError({
        code: "node-mismatch",
        message: "Resource tunnel configure nodeId does not match this paired node.",
      });
    }
    if (
      params.tunnelCidr !== TUNNEL_CIDR ||
      params.gatewayIp !== TUNNEL_GATEWAY_IP ||
      params.clientIp !== TUNNEL_CLIENT_IP ||
      params.dnsIp !== TUNNEL_GATEWAY_IP ||
      params.mtu !== TUNNEL_MTU
    ) {
      throw new ResourceTunnelError({
        code: "invalid-tunnel-policy",
        message: "Resource tunnel parameters violate fixed WireGuard tunnel invariants.",
      });
    }
    const reachSubnet = validateReachSubnetCidr(params.reachSubnet);
    if (reachSubnet === undefined) {
      throw new ResourceTunnelError({
        code: "invalid-reach-subnet",
        message: "Resource tunnel reachSubnet must be a canonical RFC1918 /27 CIDR.",
      });
    }
    const expectedAllowed = new Set([reachSubnet, `${TUNNEL_GATEWAY_IP}/32`]);
    if (
      params.allowedIps.length !== 2 ||
      params.allowedIps.some((ip) => !expectedAllowed.has(ip)) ||
      new Set(params.allowedIps).size !== 2
    ) {
      throw new ResourceTunnelError({
        code: "invalid-allowed-ips",
        message: "Resource tunnel allowedIps must contain only reachSubnet and gateway DNS /32.",
      });
    }
    if (
      !isValidWireGuardKey(params.gatewayPublicKey) ||
      !isValidWireGuardKey(params.clientPublicKey) ||
      !isValidWireGuardKey(params.clientPrivateKey) ||
      params.clientPrivateKey === params.clientPublicKey ||
      params.clientPrivateKey === params.gatewayPublicKey ||
      params.clientPublicKey === params.gatewayPublicKey
    ) {
      throw new ResourceTunnelError({
        code: "invalid-wireguard-keys",
        message: "Resource tunnel WireGuard keys failed validation.",
      });
    }
    if (params.aliases.length > MAX_ALIASES) {
      throw new ResourceTunnelError({
        code: "invalid-aliases",
        message: "Resource tunnel aliases exceed maximum bound.",
      });
    }
    const cleanedAliases: Array<string> = [];
    for (const alias of params.aliases) {
      if (!RESOURCE_ALIAS_RE.test(alias) || alias === "invalid") {
        throw new ResourceTunnelError({
          code: "invalid-aliases",
          message: "Resource tunnel alias is not a valid RFC 1123 DNS label.",
        });
      }
      cleanedAliases.push(alias);
    }
    const aliases = [...new Set(cleanedAliases)].toSorted();
    return {
      runId: params.runId,
      nodeId: params.nodeId,
      binding: resourceTunnelBinding(params.nodeId, params.runId),
      streamId: params.streamId,
      keyGeneration: params.keyGeneration,
      gatewayPublicKey: params.gatewayPublicKey,
      clientPublicKey: params.clientPublicKey,
      clientPrivateKey: Redacted.make(params.clientPrivateKey),
      reachSubnet,
      keepaliveSeconds: params.keepaliveSeconds,
      aliases,
    };
  };

  const configureImpl = async (
    rawParams: Readonly<Record<string, unknown>>,
  ): Promise<NodeResourceTunnelConfigureAck> => {
    if (revoked || shuttingDown) {
      throw new ResourceTunnelError({
        code: revoked ? "node-revoked" : "node-shutting-down",
        message: revoked
          ? "Refusing to configure resource tunnel because node was revoked."
          : "Refusing to configure resource tunnel because node daemon is shutting down.",
      });
    }
    const config = validateConfigureInput(rawParams);

    return serializeForRun(config.runId, async (signal) => {
      if (revoked || shuttingDown || signal.aborted) {
        throw new ResourceTunnelError({
          code: revoked ? "node-revoked" : "tunnel-aborted",
          message: "Resource tunnel configure aborted.",
        });
      }
      const retired = retiredGenerationByRunId.get(config.runId) ?? 0;
      if (config.keyGeneration <= retired) {
        throw new ResourceTunnelError({
          code: "stale-key-generation",
          message: "Refusing to configure retired resource tunnel key generation.",
        });
      }
      const streamOwner = runIdByStreamId.get(config.streamId);
      if (streamOwner !== undefined && streamOwner !== config.runId) {
        throw new ResourceTunnelError({
          code: "stream-conflict",
          message: `Resource tunnel stream ${String(config.streamId)} is already bound to another run.`,
        });
      }

      const existing = activeByRunId.get(config.runId);
      if (existing !== undefined) {
        if (existing.streamId !== config.streamId) {
          throw new ResourceTunnelError({
            code: "stream-conflict",
            message: "Resource tunnel streamId changed for an active run.",
          });
        }
        if (existing.reachSubnet !== config.reachSubnet) {
          throw new ResourceTunnelError({
            code: "reach-subnet-conflict",
            message: "Resource tunnel reachSubnet changed for an active run.",
          });
        }
        if (config.keyGeneration < existing.keyGeneration) {
          throw new ResourceTunnelError({
            code: "stale-key-generation",
            message: "Refusing to downgrade resource tunnel key generation.",
          });
        }
      }

      await ensureGatewayImageAvailable(signal);
      const netInfo =
        existing !== undefined
          ? {
              networkName: existing.networkName,
              subnet: existing.networkSubnet,
              sidecarIp: existing.sidecarIp,
            }
          : await ensurePerRunNetwork(config.runId, config.binding, config.reachSubnet, signal);

      const gatewayContainerName = resourceTunnelGatewayName(options.nodeId, config.runId);
      const endpointKind: "unix" | "udp" = platform === "linux" ? "unix" : "udp";
      let relay: CarrierRelay | null = existing?.relay ?? null;
      let createdRelayHere = false;

      if (relay === null) {
        relay =
          endpointKind === "unix"
            ? await startUnixCarrierRelay({
                ...(relayRoot.startsWith(`${tmpRelayParent}${path.sep}`)
                  ? { relayParentRoot: tmpRelayParent }
                  : {}),
                relayRoot,
                runDirName: config.binding.slice(0, 24),
                streamId: config.streamId,
                getOutboundSender: () => outboundSender,
              })
            : await startUdpCarrierRelay({
                streamId: config.streamId,
                getOutboundSender: () => outboundSender,
              });
        createdRelayHere = true;
      }

      let createdSidecarId: string | null = null;
      try {
        const sidecarState = await inspectOwnedSidecar(gatewayContainerName, config.runId, signal);
        if (sidecarState.status === "foreign") {
          throw new ResourceTunnelError({
            code: "sidecar-ownership-conflict",
            message: `Container '${gatewayContainerName}' is not owned by this node and run.`,
          });
        }
        const needsCreate =
          sidecarState.status === "missing" ||
          sidecarState.image !== gatewayImage ||
          sidecarState.networkName !== netInfo.networkName ||
          sidecarState.sidecarIp !== netInfo.sidecarIp;

        if (sidecarState.status === "owned" && needsCreate) {
          await options.runner("docker", ["rm", "-f", "-v", sidecarState.id], {
            timeoutMs: 15_000,
            allowNonZero: true,
            signal,
          });
        }

        if (needsCreate) {
          const dockerArgs: Array<string> = [
            "run",
            "-d",
            "--name",
            gatewayContainerName,
            "--label",
            `${RESOURCE_TUNNEL_OWNER_LABEL}=true`,
            "--label",
            `${RESOURCE_TUNNEL_NODE_ID_LABEL}=${options.nodeId}`,
            "--label",
            `${RESOURCE_TUNNEL_RUN_ID_LABEL}=${config.runId}`,
            "--label",
            `${RESOURCE_TUNNEL_STREAM_ID_LABEL}=${String(config.streamId)}`,
            "--label",
            `${RESOURCE_TUNNEL_GENERATION_LABEL}=${String(config.keyGeneration)}`,
            "--label",
            `${RESOURCE_TUNNEL_NETWORK_LABEL}=${netInfo.networkName}`,
            "--label",
            `${RESOURCE_TUNNEL_GATEWAY_IP_LABEL}=${netInfo.sidecarIp}`,
            "--label",
            `${RESOURCE_TUNNEL_REACH_SUBNET_LABEL}=${config.reachSubnet}`,
            "--network",
            netInfo.networkName,
            "--ip",
            netInfo.sidecarIp,
            "--restart",
            "on-failure:5",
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
          ];
          if (endpointKind === "unix" && relay.relayDir !== null) {
            dockerArgs.push("-v", `${relay.relayDir}:/run/sealant-relay`);
          } else {
            dockerArgs.push("--add-host", "host.docker.internal:host-gateway");
          }
          dockerArgs.push("--", gatewayImage);
          const created = await options.runner("docker", dockerArgs, { timeoutMs: 30_000, signal });
          createdSidecarId = created.stdout.trim() || gatewayContainerName;
        } else if (sidecarState.status === "owned" && !sidecarState.running) {
          await options.runner("docker", ["start", sidecarState.id], {
            timeoutMs: 15_000,
            signal,
          });
        }

        await applyGatewayConfigAndVerify(gatewayContainerName, config, relay.endpoint, signal);

        if (revoked || shuttingDown || signal.aborted) {
          throw new ResourceTunnelError({
            code: revoked ? "node-revoked" : "tunnel-aborted",
            message: "Resource tunnel configure aborted after startup.",
          });
        }

        const record: ActiveTunnelRecord = existing ?? {
          runId: config.runId,
          binding: config.binding,
          streamId: config.streamId,
          keyGeneration: config.keyGeneration,
          networkName: netInfo.networkName,
          networkSubnet: netInfo.subnet,
          gatewayContainerName,
          sidecarIp: netInfo.sidecarIp,
          reachSubnet: config.reachSubnet,
          aliases: config.aliases,
          endpointKind,
          relay,
          lastConfig: config,
          pendingNetworkCleanup: false,
        };
        record.keyGeneration = config.keyGeneration;
        record.aliases = config.aliases;
        record.relay = relay;
        record.lastConfig = config;
        record.pendingNetworkCleanup = false;
        activeByRunId.set(config.runId, record);
        runIdByStreamId.set(config.streamId, config.runId);
        persistState();

        return {
          accepted: true as const,
          runId: config.runId,
          streamId: config.streamId,
          keyGeneration: config.keyGeneration,
        };
      } catch (error) {
        if (createdRelayHere && existing === undefined) {
          await relay.close().catch(() => undefined);
          if (createdSidecarId !== null) {
            await options
              .runner("docker", ["rm", "-f", "-v", createdSidecarId], {
                timeoutMs: 15_000,
                allowNonZero: true,
              })
              .catch(() => undefined);
          }
          await removeNetworkIfEmpty(netInfo.networkName).catch(() => undefined);
        }
        if (error instanceof ResourceTunnelError) throw error;
        throw new ResourceTunnelError({
          code: "gateway-configure-failed",
          message: "Failed to configure local resource tunnel sidecar.",
        });
      }
    });
  };

  const teardownImpl = async (
    rawParams: Readonly<Record<string, unknown>>,
  ): Promise<NodeResourceTunnelTeardownAck> => {
    const decoded = decodeTeardownParams(rawParams);
    if (decoded._tag === "Failure") {
      throw new ResourceTunnelError({
        code: "invalid-teardown",
        message: "Malformed resource-tunnel.teardown payload.",
      });
    }
    const params = decoded.success;
    if (params.nodeId !== options.nodeId) {
      throw new ResourceTunnelError({
        code: "node-mismatch",
        message: "Resource tunnel teardown nodeId does not match this paired node.",
      });
    }

    return serializeForRun(params.runId, async () => {
      const existing = activeByRunId.get(params.runId);
      if (existing !== undefined) {
        if (existing.streamId !== params.streamId) {
          throw new ResourceTunnelError({
            code: "stream-mismatch",
            message: "Resource tunnel teardown streamId does not match active tunnel.",
          });
        }
        if (params.keyGeneration !== existing.keyGeneration) {
          return {
            tornDown: false,
            runId: params.runId,
            streamId: params.streamId,
          };
        }
      }

      const gatewayName =
        existing?.gatewayContainerName ?? resourceTunnelGatewayName(options.nodeId, params.runId);
      const networkName =
        existing?.networkName ?? resourceTunnelNetworkName(options.nodeId, params.runId);

      // Confirm sidecar removal/absence BEFORE retiring generation or returning `tornDown: true`,
      // so transient Docker timeouts keep the tunnel pending for retry instead of claiming success.
      const sidecar = await inspectOwnedSidecar(gatewayName, params.runId);
      if (sidecar.status === "owned") {
        if (sidecar.running) {
          await options
            .runner(
              "docker",
              ["exec", sidecar.id, "python3", "-I", "-B", GATEWAY_PROGRAM, "teardown"],
              { timeoutMs: 5_000, allowNonZero: true },
            )
            .catch(() => undefined);
        }
        const rm = await options.runner("docker", ["rm", "-f", "-v", sidecar.id], {
          timeoutMs: 15_000,
          allowNonZero: true,
        });
        if (rm.exitCode !== 0 && !isNoSuchContainer(rm.stderr)) {
          throw new ResourceTunnelError({
            code: "teardown-failed",
            message: `Failed to remove resource tunnel sidecar '${sidecar.name}'.`,
          });
        }
      }

      const prevRetired = retiredGenerationByRunId.get(params.runId) ?? 0;
      retiredGenerationByRunId.set(
        params.runId,
        Math.max(prevRetired, existing?.keyGeneration ?? 0, params.keyGeneration),
      );

      if (existing?.relay !== null && existing?.relay !== undefined) {
        await existing.relay.close().catch(() => undefined);
        existing.relay = null;
      }

      if (existing !== undefined) {
        runIdByStreamId.delete(existing.streamId);
        existing.lastConfig = null;
      }
      const relayDir = path.join(
        relayRoot,
        resourceTunnelBinding(options.nodeId, params.runId).slice(0, 24),
      );
      try {
        if (assertOwnedPrivateDir(relayRoot) === "present") {
          fs.rmSync(relayDir, { recursive: true, force: true });
        }
      } catch {
        // Best-effort cleanup of per-run relay dir.
      }

      const networkRemoved = await removeNetworkIfEmpty(networkName).catch(() => false);
      if (networkRemoved) {
        activeByRunId.delete(params.runId);
      } else if (existing !== undefined) {
        // Keep a lightweight tombstone so cleanupNetworkIfUnused removes the network once the workspace detaches.
        existing.pendingNetworkCleanup = true;
      }
      persistState();

      return {
        tornDown: true,
        runId: params.runId,
        streamId: params.streamId,
      };
    });
  };

  const installWorkspaceRoutes: ResourceTunnelManager["installWorkspaceRoutes"] = async (
    containerId,
    target,
    signal,
  ) => {
    const reachSubnet = validateReachSubnetCidr(target.reachSubnet);
    const gwIpInt = parseIpv4ToUint32(target.gatewayIp);
    if (reachSubnet === undefined || gwIpInt === undefined || !isRfc1918Ipv4(gwIpInt)) {
      throw new ResourceTunnelError({
        code: "invalid-route-target",
        message: "Refusing to install workspace routes with invalid gateway IP or reach subnet.",
      });
    }
    await ensureGatewayImageAvailable(signal);
    const stdin = JSON.stringify({
      format: "sealant-node-workspace-route-v1",
      gateway: target.gatewayIp,
      subnet: reachSubnet,
    });
    const res = await options.runner(
      "docker",
      [
        "run",
        "--rm",
        "-i",
        "--network",
        `container:${containerId}`,
        "--cap-drop",
        "ALL",
        "--cap-add",
        "NET_ADMIN",
        "--read-only",
        "--security-opt",
        "no-new-privileges:true",
        "--memory",
        "67108864",
        "--cpus",
        "0.25",
        "--pids-limit",
        "32",
        "--",
        gatewayImage,
        "route",
      ],
      {
        input: stdin,
        timeoutMs: 15_000,
        allowNonZero: true,
        ...(signal === undefined ? {} : { signal }),
      },
    );
    if (res.exitCode !== 0) {
      throw new ResourceTunnelError({
        code: "workspace-route-failed",
        message: "Failed to install narrow resource tunnel routes in workspace container.",
      });
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(res.stdout.trim());
    } catch {
      parsed = null;
    }
    const decoded = decodeGatewayRouteResp(parsed);
    if (
      decoded._tag === "None" ||
      decoded.value.gateway !== target.gatewayIp ||
      decoded.value.subnet !== reachSubnet
    ) {
      throw new ResourceTunnelError({
        code: "workspace-route-failed",
        message: "Workspace route helper returned an unexpected acknowledgement.",
      });
    }
  };

  const cleanupNetworkIfUnused: ResourceTunnelManager["cleanupNetworkIfUnused"] = async (runId) => {
    await serializeForRun(runId, async () => {
      const existing = activeByRunId.get(runId);
      const networkName = existing?.networkName ?? resourceTunnelNetworkName(options.nodeId, runId);
      // Only remove the network if teardown already retired/marked it or no active sidecar remains.
      if (existing !== undefined && !existing.pendingNetworkCleanup) {
        return;
      }
      const removed = await removeNetworkIfEmpty(networkName).catch(() => false);
      if (removed && existing !== undefined) {
        activeByRunId.delete(runId);
        persistState();
      }
    });
  };

  const handleSidecarRestart = (containerId: string): void => {
    void (async () => {
      if (revoked || shuttingDown) return;
      const sidecar = await inspectOwnedSidecar(containerId).catch(() => ({
        status: "missing" as const,
      }));
      if (sidecar.status !== "owned" || !sidecar.running) return;
      await serializeForRun(sidecar.runId, async (signal) => {
        if (revoked || shuttingDown || signal.aborted) return;
        const entry = activeByRunId.get(sidecar.runId);
        if (entry === undefined || entry.pendingNetworkCleanup || entry.lastConfig === null) return;
        if (entry.relay === null) return;
        // Check whether sidecar already holds active config (e.g., initial docker run start event).
        const probe = await options.runner(
          "docker",
          ["exec", entry.gatewayContainerName, "python3", "-I", "-B", GATEWAY_PROGRAM, "status"],
          { timeoutMs: 5_000, allowNonZero: true, signal },
        );
        if (probe.exitCode === 0) return;
        options.log?.(
          `mend node: reconfiguring restarted resource tunnel sidecar '${entry.gatewayContainerName}' for run ${sidecar.runId}`,
        );
        await applyGatewayConfigAndVerify(
          entry.gatewayContainerName,
          entry.lastConfig,
          entry.relay.endpoint,
          signal,
        );
      });
    })().catch((error) => {
      if (revoked || shuttingDown) return;
      options.logError?.(
        `mend node: sidecar restart recovery failed for '${containerId}': ${error instanceof Error ? error.message : String(error)}`,
      );
    });
  };

  const watchSidecarRestarts: ResourceTunnelManager["watchSidecarRestarts"] = () =>
    Effect.acquireRelease(
      Effect.sync(() => {
        const child = spawn(
          "docker",
          [
            "events",
            "--filter",
            `label=${RESOURCE_TUNNEL_OWNER_LABEL}=true`,
            "--filter",
            `label=${RESOURCE_TUNNEL_NODE_ID_LABEL}=${options.nodeId}`,
            "--filter",
            "event=start",
            "--format",
            "{{.Actor.ID}}",
          ],
          { stdio: ["ignore", "pipe", "ignore"], shell: false },
        );
        let buffer = "";
        child.stdout.on("error", () => {});
        child.on("error", () => {});
        child.stdout.on("data", (chunk: Buffer) => {
          buffer += chunk.toString("utf8");
          for (;;) {
            const newline = buffer.indexOf("\n");
            if (newline === -1) break;
            const id = buffer.slice(0, newline).trim();
            buffer = buffer.slice(newline + 1);
            if (id.length > 0) handleSidecarRestart(id);
          }
        });
        return child;
      }),
      (child) =>
        Effect.sync(() => {
          if (!child.killed && child.exitCode === null) child.kill("SIGTERM");
          child.stdout.destroy();
        }),
    ).pipe(Effect.asVoid);

  const reconcileOnStartup: ResourceTunnelManager["reconcileOnStartup"] = () =>
    Effect.promise(async () => {
      const persisted = loadPersistedState();
      if (persisted !== null) {
        for (const [runId, gen] of Object.entries(persisted.retiredGenerations)) {
          retiredGenerationByRunId.set(runId, gen);
        }
      }

      let listed: TunnelCommandResult = { stdout: "", stderr: "", exitCode: 1 };
      try {
        listed = await options.runner(
          "docker",
          [
            "ps",
            "-aq",
            "--no-trunc",
            "--filter",
            `label=${RESOURCE_TUNNEL_OWNER_LABEL}=true`,
            "--filter",
            `label=${RESOURCE_TUNNEL_NODE_ID_LABEL}=${options.nodeId}`,
          ],
          { timeoutMs: 10_000, allowNonZero: true },
        );
      } catch {
        return;
      }
      const ids =
        listed.exitCode === 0
          ? listed.stdout
              .split(/\r?\n/)
              .map((line) => line.trim())
              .filter((line) => line.length > 0)
          : [];

      const survivingRuns = new Set<string>();
      for (const id of ids) {
        const sidecar = await inspectOwnedSidecar(id).catch(() => ({ status: "missing" as const }));
        if (sidecar.status !== "owned") continue;
        const retiredGen = retiredGenerationByRunId.get(sidecar.runId) ?? 0;
        const persistedEntry = persisted?.activeTunnels[sidecar.runId];

        if (
          !sidecar.running ||
          sidecar.generation <= retiredGen ||
          persistedEntry?.pendingNetworkCleanup === true
        ) {
          await options
            .runner("docker", ["rm", "-f", "-v", sidecar.id], {
              timeoutMs: 15_000,
              allowNonZero: true,
            })
            .catch(() => undefined);
          if (sidecar.networkName.length > 0) {
            await removeNetworkIfEmpty(sidecar.networkName).catch(() => undefined);
          }
          continue;
        }

        if (
          sidecar.streamId <= 0 ||
          sidecar.networkName.length === 0 ||
          sidecar.sidecarIp.length === 0
        ) {
          continue;
        }

        const binding = resourceTunnelBinding(options.nodeId, sidecar.runId);
        const endpointKind: "unix" | "udp" =
          persistedEntry?.endpointKind ?? (platform === "linux" ? "unix" : "udp");
        let relay: CarrierRelay | null = null;
        if (endpointKind === "unix") {
          try {
            relay = await startUnixCarrierRelay({
              ...(relayRoot.startsWith(`${tmpRelayParent}${path.sep}`)
                ? { relayParentRoot: tmpRelayParent }
                : {}),
              relayRoot,
              runDirName: binding.slice(0, 24),
              streamId: sidecar.streamId,
              getOutboundSender: () => outboundSender,
            });
          } catch (error) {
            options.logError?.(
              `mend node: failed restoring carrier relay for surviving sidecar '${sidecar.name}': ${error instanceof Error ? error.message : String(error)}`,
            );
          }
        } else if (persistedEntry?.udpPort !== undefined) {
          try {
            relay = await startUdpCarrierRelay({
              streamId: sidecar.streamId,
              preferredPort: persistedEntry.udpPort,
              getOutboundSender: () => outboundSender,
            });
          } catch (error) {
            options.logError?.(
              `mend node: failed rebinding UDP carrier relay port ${String(persistedEntry.udpPort)} for surviving sidecar '${sidecar.name}': ${error instanceof Error ? error.message : String(error)}`,
            );
          }
        }
        const netInspect = await options.runner(
          "docker",
          [
            "network",
            "inspect",
            "--format",
            "{{range .IPAM.Config}}{{.Subnet}}{{end}}",
            "--",
            sidecar.networkName,
          ],
          { timeoutMs: 10_000, allowNonZero: true },
        );
        const networkSubnet =
          netInspect.exitCode === 0 && netInspect.stdout.trim().length > 0
            ? netInspect.stdout.trim()
            : (persistedEntry?.networkSubnet ?? "");

        const record: ActiveTunnelRecord = {
          runId: sidecar.runId,
          binding,
          streamId: sidecar.streamId,
          keyGeneration: Math.max(sidecar.generation, persistedEntry?.keyGeneration ?? 0),
          networkName: sidecar.networkName,
          networkSubnet,
          gatewayContainerName: sidecar.name,
          sidecarIp: sidecar.sidecarIp,
          reachSubnet: sidecar.reachSubnet,
          aliases: persistedEntry?.aliases ?? [],
          endpointKind,
          relay,
          lastConfig: null,
          pendingNetworkCleanup: false,
        };
        activeByRunId.set(sidecar.runId, record);
        runIdByStreamId.set(sidecar.streamId, sidecar.runId);
        survivingRuns.add(sidecar.runId);
      }

      // Sweep any leftover empty tunnel networks from previous runs.
      if (persisted !== null) {
        for (const entry of Object.values(persisted.activeTunnels)) {
          if (survivingRuns.has(entry.runId)) continue;
          await removeNetworkIfEmpty(entry.networkName).catch(() => undefined);
        }
      }
      if (persisted !== null || activeByRunId.size > 0 || retiredGenerationByRunId.size > 0) {
        persistState();
      }
      // Warm-pull the pinned gateway image in the background so a fresh PC's first linked
      // launch does not burn the 15s configure RPC deadline waiting on a cold image pull.
      if (!revoked && !shuttingDown && !imageVerifiedLocally) {
        void ensureGatewayImageAvailable().catch((error) => {
          if (revoked || shuttingDown) return;
          options.logError?.(
            `mend node: background pull of resource tunnel gateway image failed: ${error instanceof Error ? error.message : String(error)}`,
          );
        });
      }
    });

  const joinPendingOps = async (): Promise<void> => {
    const pending = Array.from(inFlightOps);
    for (const op of pending) op.abort();
    if (pending.length > 0) {
      await Promise.allSettled(pending.map((op) => op.settled));
    }
  };

  const closeRelays: ResourceTunnelManager["closeRelays"] = () =>
    Effect.promise(async () => {
      shuttingDown = true;
      warmPullController.abort();
      await joinPendingOps();
      for (const entry of activeByRunId.values()) {
        if (entry.relay !== null) {
          await entry.relay.close().catch(() => undefined);
          entry.relay = null;
        }
      }
    });

  const revokeAll: ResourceTunnelManager["revokeAll"] = () =>
    Effect.promise(async (): Promise<ReadonlyArray<string>> => {
      const errors: Array<string> = [];
      revoked = true;
      shuttingDown = true;
      warmPullController.abort();
      // Join all in-flight tunnel operations BEFORE sweeping containers, networks, and files.
      await joinPendingOps();

      for (const entry of activeByRunId.values()) {
        if (entry.relay !== null) {
          await entry.relay.close().catch(() => undefined);
          entry.relay = null;
        }
        entry.lastConfig = null;
      }

      // 1. Remove all owned resource tunnel sidecar containers.
      let listed: TunnelCommandResult | undefined;
      try {
        listed = await options.runner(
          "docker",
          [
            "ps",
            "-aq",
            "--no-trunc",
            "--filter",
            `label=${RESOURCE_TUNNEL_OWNER_LABEL}=true`,
            "--filter",
            `label=${RESOURCE_TUNNEL_NODE_ID_LABEL}=${options.nodeId}`,
          ],
          { timeoutMs: 10_000, allowNonZero: true },
        );
      } catch (error) {
        errors.push(
          `Failed to list resource tunnel sidecars: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      if (listed !== undefined && listed.exitCode !== 0) {
        const msg = `Failed to list resource tunnel sidecars (exit ${String(listed.exitCode)}): ${listed.stderr.trim() || "unknown error"}`;
        options.logError?.(`mend node: ${msg}`);
        errors.push(msg);
      } else if (listed !== undefined && listed.exitCode === 0) {
        const ids = listed.stdout
          .split(/\r?\n/)
          .map((line) => line.trim())
          .filter((line) => line.length > 0);
        for (const id of ids) {
          const sidecar = await inspectOwnedSidecar(id).catch(() => ({
            status: "missing" as const,
          }));
          if (sidecar.status !== "owned") continue;
          if (sidecar.running) {
            await options
              .runner(
                "docker",
                ["exec", sidecar.id, "python3", "-I", "-B", GATEWAY_PROGRAM, "teardown"],
                { timeoutMs: 5_000, allowNonZero: true },
              )
              .catch(() => undefined);
          }
          try {
            const rm = await options.runner("docker", ["rm", "-f", "-v", sidecar.id], {
              timeoutMs: 15_000,
              allowNonZero: true,
            });
            if (rm.exitCode !== 0 && !isNoSuchContainer(rm.stderr)) {
              errors.push(`Failed to remove resource tunnel sidecar '${sidecar.name}'.`);
            }
          } catch (error) {
            const msg = error instanceof Error ? error.message : String(error);
            if (!isNoSuchContainer(msg)) {
              errors.push(`Failed to remove resource tunnel sidecar '${sidecar.name}': ${msg}`);
            }
          }
        }
      }

      // 2. Remove all owned per-run tunnel networks (called AFTER workspace containers detached).
      let netLs: TunnelCommandResult | undefined;
      try {
        netLs = await options.runner(
          "docker",
          [
            "network",
            "ls",
            "-q",
            "--filter",
            `label=${RESOURCE_TUNNEL_OWNER_LABEL}=true`,
            "--filter",
            `label=${RESOURCE_TUNNEL_NODE_ID_LABEL}=${options.nodeId}`,
          ],
          { timeoutMs: 10_000, allowNonZero: true },
        );
      } catch (error) {
        errors.push(
          `Failed to list resource tunnel networks: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      if (netLs !== undefined && netLs.exitCode !== 0) {
        const msg = `Failed to list resource tunnel networks (exit ${String(netLs.exitCode)}): ${netLs.stderr.trim() || "unknown error"}`;
        options.logError?.(`mend node: ${msg}`);
        errors.push(msg);
      } else if (netLs !== undefined && netLs.exitCode === 0) {
        const netIds = netLs.stdout
          .split(/\r?\n/)
          .map((line) => line.trim())
          .filter((line) => line.length > 0);
        for (const netId of netIds) {
          const removed = await removeNetworkIfEmpty(netId).catch(() => false);
          if (!removed) {
            errors.push(`Failed to remove resource tunnel network '${netId}'.`);
          }
        }
      }

      // 3. Remove staged tunnel state & relay directories under owned 0700 roots.
      for (const root of new Set([stateRoot, relayRoot])) {
        try {
          if (assertOwnedPrivateDir(root) === "present") {
            fs.rmSync(root, { recursive: true, force: true });
          }
        } catch {
          errors.push(`Failed to remove resource tunnel directory '${root}'.`);
        }
      }

      activeByRunId.clear();
      runIdByStreamId.clear();
      retiredGenerationByRunId.clear();
      return errors;
    });

  return {
    configure: (rawParams) =>
      Effect.tryPromise({
        try: () => configureImpl(rawParams),
        catch: (cause) =>
          cause instanceof ResourceTunnelError
            ? cause
            : new ResourceTunnelError({
                code: "gateway-configure-failed",
                message: "Resource tunnel configure failed.",
              }),
      }),
    teardown: (rawParams) =>
      Effect.tryPromise({
        try: () => teardownImpl(rawParams),
        catch: (cause) =>
          cause instanceof ResourceTunnelError
            ? cause
            : new ResourceTunnelError({
                code: "teardown-failed",
                message: "Resource tunnel teardown failed.",
              }),
      }),
    getActiveForRun: (runId) => {
      const entry = activeByRunId.get(runId);
      if (entry === undefined || entry.pendingNetworkCleanup) return undefined;
      return {
        runId: entry.runId,
        streamId: entry.streamId,
        keyGeneration: entry.keyGeneration,
        networkName: entry.networkName,
        gatewayContainerName: entry.gatewayContainerName,
        sidecarIp: entry.sidecarIp,
        reachSubnet: entry.reachSubnet,
        aliases: entry.aliases,
      };
    },
    installWorkspaceRoutes,
    cleanupNetworkIfUnused,
    deliverInboundDatagram: (streamId, payload) => {
      if (payload.byteLength === 0 || payload.byteLength > MAX_DATAGRAM_BYTES) return;
      const runId = runIdByStreamId.get(streamId);
      if (runId === undefined) return;
      const entry = activeByRunId.get(runId);
      if (entry === undefined || entry.pendingNetworkCleanup || entry.relay === null) return;
      entry.relay.deliverInbound(payload);
    },
    attachOutboundSender: (sender) => {
      outboundSender = sender;
      return () => {
        if (outboundSender === sender) {
          outboundSender = null;
        }
      };
    },
    watchSidecarRestarts,
    reconcileOnStartup,
    closeRelays,
    revokeAll,
  };
};
