import { Effect, Schema } from "effect";

import { Timestamp } from "../timestamp.ts";

/** Local workspace runtime supported on a paired personal compute node (ADR 0030). */
export const ComputeNodeRuntime = Schema.Literals(["docker", "host-vm"]);
export type ComputeNodeRuntime = typeof ComputeNodeRuntime.Type;

/** Live connection / lifecycle state of a paired personal compute node. */
export const ComputeNodeStatus = Schema.Literals(["online", "offline", "revoked"]);
export type ComputeNodeStatus = typeof ComputeNodeStatus.Type;

/** Capabilities observed and reported by `mend node` on connect and heartbeat. */
export class ComputeNodeCapabilities extends Schema.Class<ComputeNodeCapabilities>(
  "ComputeNodeCapabilities",
)({
  runtimes: Schema.Array(ComputeNodeRuntime),
  os: Schema.String,
  arch: Schema.String,
  cpuCount: Schema.Int,
  memoryBytes: Schema.Int,
  diskFreeBytes: Schema.Int,
  cachedImageDigests: Schema.Array(Schema.String),
  nodeAgentVersion: Schema.String,
}) {}

/** A personal machine paired to one Mend user via Sealant (`mend node`, ADR 0030). */
export class ComputeNode extends Schema.Class<ComputeNode>("ComputeNode")({
  id: Schema.String,
  ownerUserId: Schema.String,
  organizationId: Schema.NullOr(Schema.String),
  name: Schema.String,
  status: ComputeNodeStatus,
  connected: Schema.Boolean,
  capabilities: Schema.NullOr(ComputeNodeCapabilities),
  lastSeenAt: Schema.NullOr(Timestamp),
  revokedAt: Schema.NullOr(Timestamp),
  createdAt: Timestamp,
  updatedAt: Timestamp,
}) {}

/** Short-lived single-use pairing code minted for `mend node pair`. */
export class ComputeNodePairing extends Schema.Class<ComputeNodePairing>("ComputeNodePairing")({
  pairingId: Schema.String,
  ownerUserId: Schema.String,
  organizationId: Schema.NullOr(Schema.String),
  name: Schema.String,
  code: Schema.String,
  expiresAt: Timestamp,
}) {}

/** Result of revoking a paired personal compute node. */
export class RevokedComputeNode extends Schema.Class<RevokedComputeNode>("RevokedComputeNode")({
  node: ComputeNode,
  disconnected: Schema.Boolean,
}) {}

/** Safe metadata for one active paired-node WireGuard-over-WSS resource tunnel (ADR 0030 §4.B). */
export class ComputeNodeTunnelStatus extends Schema.Class<ComputeNodeTunnelStatus>(
  "ComputeNodeTunnelStatus",
)({
  runId: Schema.String,
  nodeId: Schema.String,
  ownerUserId: Schema.String,
  streamId: Schema.Int,
  keyGeneration: Schema.Int,
  reachSubnet: Schema.String,
  aliases: Schema.Array(Schema.String),
  gatewayPublicKey: Schema.String,
  clientPublicKey: Schema.String,
  tunnelCidr: Schema.String,
  gatewayIp: Schema.String,
  clientIp: Schema.String,
  dnsIp: Schema.String,
  mtu: Schema.Int,
  attached: Schema.Boolean,
  createdAt: Timestamp,
  rotatedAt: Schema.NullOr(Timestamp),
}) {}

/** Result of closing one paired-node WireGuard-over-WSS resource tunnel. */
export class CloseComputeNodeTunnelResult extends Schema.Class<CloseComputeNodeTunnelResult>(
  "CloseComputeNodeTunnelResult",
)({
  runId: Schema.String,
  nodeId: Schema.String,
  closed: Schema.Boolean,
  pending: Schema.Boolean,
}) {}

/**
 * Where a session's workspace runs (ADR 0030):
 * - `server`: the Mend server's default compute.
 * - `node`: a specific personal paired compute node (`nodeId`), optionally pinning `docker` or
 *   `host-vm`, with `fallbackToServer` controlling whether an offline node falls back to the
 *   server (`true`, the default for device/account preferences) or fails closed (`false`, e.g.
 *   an explicit `--on <node>` request).
 */
export const ComputePlacementTarget = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("server"),
  }),
  Schema.Struct({
    kind: Schema.Literal("node"),
    nodeId: Schema.String.check(Schema.isNonEmpty(), Schema.isTrimmed()),
    runtime: Schema.optionalKey(ComputeNodeRuntime),
    fallbackToServer: Schema.optionalKey(Schema.Boolean),
  }),
]);
export type ComputePlacementTarget = typeof ComputePlacementTarget.Type;

/** Persisted default compute placement for an account or a specific paired device. */
export class ComputePlacementPreference extends Schema.Class<ComputePlacementPreference>(
  "ComputePlacementPreference",
)({
  target: ComputePlacementTarget,
  updatedAt: Timestamp,
}) {}

/** Default placement when neither the session, device nor user configured a paired node. */
export const SERVER_COMPUTE_PLACEMENT: ComputePlacementTarget = { kind: "server" };

/**
 * Strict single-owner v1 guard (ADR 0030, Section 3.2):
 * A paired node belongs to one person. Another org member cannot send or steer turns while a
 * session's live workspace is running on a personal node; the owner must Move to server first.
 * Returns null when the turn is allowed, or plain-English refusal words when refused.
 */
export const personalNodeTurnRefusal = (
  session: {
    readonly ownerUserId: string | null;
    readonly executorNodeId: string | null;
    readonly executorNodeName: string | null;
  },
  senderUserId: string | null,
): string | null => {
  if (session.executorNodeId === null) return null;
  if (
    senderUserId !== null &&
    session.ownerUserId !== null &&
    senderUserId === session.ownerUserId
  ) {
    return null;
  }
  const nodeLabel = session.executorNodeName ?? session.executorNodeId;
  return `This session is running on ${nodeLabel}, a personal paired node. Only its owner can send turns there — ask the owner to Move to server first.`;
};

/**
 * Observational compute location line for a session running on a paired node (ADR 0030):
 * e.g. `running on yiannis-pc · host-vm · saved 9 s ago` or `running on yiannis-pc · docker`.
 * Returns null when the session is not running on a paired node.
 */
export const sessionComputeLine = (
  session: {
    readonly status: string;
    readonly executorNodeId: string | null;
    readonly executorNodeName: string | null;
    readonly executorNodeRuntime: ComputeNodeRuntime | null;
    readonly captureRegisteredAt: Date | null;
  },
  nowMs: number,
): string | null => {
  if (session.executorNodeId === null) return null;
  const nodeLabel = session.executorNodeName ?? session.executorNodeId;
  const parts: Array<string> = [`${session.status} on ${nodeLabel}`];
  if (session.executorNodeRuntime !== null) parts.push(session.executorNodeRuntime);
  if (session.captureRegisteredAt !== null) {
    const seconds = Math.max(0, Math.floor((nowMs - session.captureRegisteredAt.getTime()) / 1000));
    const age =
      seconds < 60
        ? `${seconds} s ago`
        : seconds < 3600
          ? `${Math.floor(seconds / 60)} min ago`
          : `${Math.floor(seconds / 3600)} h ago`;
    parts.push(`saved ${age}`);
  }
  return parts.join(" · ");
};

export const decodeComputePlacementTarget = Schema.decodeUnknownSync(ComputePlacementTarget);

export const decodeOptionalComputePlacementTarget = Schema.decodeUnknownSync(
  Schema.NullOr(ComputePlacementTarget).pipe(Schema.withDecodingDefaultKey(Effect.succeed(null))),
);
