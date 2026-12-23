import { Effect, Schema } from "effect";

import { Timestamp } from "../timestamp.ts";

/** Local workspace runtime supported on a paired compute node (ADR 0030). */
export const ComputeNodeRuntime = Schema.Literals(["docker", "host-vm"]);
export type ComputeNodeRuntime = typeof ComputeNodeRuntime.Type;

/** Who may run sessions on a paired compute node: only its owner or the whole organization. */
export const ComputeNodeScope = Schema.Literals(["personal", "organization"]);
export type ComputeNodeScope = typeof ComputeNodeScope.Type;

/**
 * The blueprint env entry that tells a paired node which project a launch is for. Sealant names
 * an image by its plan, so without it the node cannot tell which loaded image a newer one
 * replaces. Only paired-node launches carry it, and the node keeps it out of the container.
 */
export const NODE_IMAGE_PROJECT_ENV = "MEND_NODE_IMAGE_PROJECT";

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
  /** Live available RAM (bytes) reported on each heartbeat for free-resource scheduling. */
  memoryAvailableBytes: Schema.optionalKey(Schema.Int),
  /** Host 1-minute CPU load average reported on each heartbeat. */
  cpuLoad1m: Schema.optionalKey(Schema.Number),
  /** Number of Mend-managed workspaces currently running on this node. */
  activeWorkspaces: Schema.optionalKey(Schema.Int),
  /** Configured maximum concurrent workspaces accepted by this node. */
  maxWorkspaces: Schema.optionalKey(Schema.Int),
  /** When true, the node is draining and should not receive new cloud launches. */
  draining: Schema.optionalKey(Schema.Boolean),
}) {}

/** A machine paired to a Mend account or organization via Sealant (`mend node`, ADR 0030). */
export class ComputeNode extends Schema.Class<ComputeNode>("ComputeNode")({
  id: Schema.String,
  ownerUserId: Schema.String,
  scope: ComputeNodeScope,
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
  scope: ComputeNodeScope,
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
 * Where a session's workspace runs (ADR 0030 & Mend Cloud distributed compute):
 * - `local`: strictly the hardware the user is working from at that moment (`preferredNodeId`,
 *   or their sole personal machine). Never silently spills onto extra personal or team machines.
 *   `fallbackToServer` defaults to `false` so cloud sessions stay an explicit choice.
 * - `cloud`: the user's Mend cloud — pools all eligible online extra machines (Personal + Team
 *   machines in the organization, excluding `excludeNodeId` when sitting at a local machine),
 *   picking whichever machine has the most free resources, and falling back to the Mend server
 *   when no paired cloud machine is available.
 * - `server`: pinned specifically to the Mend server.
 * - `node`: pinned to one specific paired compute node (`nodeId`), optionally pinning `docker` or
 *   `host-vm`.
 */
export const ComputePlacementTarget = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("server"),
  }),
  Schema.Struct({
    kind: Schema.Literal("cloud"),
    excludeNodeId: Schema.optionalKey(Schema.String.check(Schema.isNonEmpty(), Schema.isTrimmed())),
    runtime: Schema.optionalKey(ComputeNodeRuntime),
  }),
  Schema.Struct({
    kind: Schema.Literal("local"),
    preferredNodeId: Schema.optionalKey(
      Schema.String.check(Schema.isNonEmpty(), Schema.isTrimmed()),
    ),
    runtime: Schema.optionalKey(ComputeNodeRuntime),
    fallbackToServer: Schema.optionalKey(Schema.Boolean),
  }),
  Schema.Struct({
    kind: Schema.Literal("node"),
    nodeId: Schema.String.check(Schema.isNonEmpty(), Schema.isTrimmed()),
    runtime: Schema.optionalKey(ComputeNodeRuntime),
    fallbackToServer: Schema.optionalKey(Schema.Boolean),
  }),
]);
export type ComputePlacementTarget = typeof ComputePlacementTarget.Type;

/** True when a placement target asks to run on paired hardware (`local`, `node`, or `cloud`). */
export const isHardwarePlacementTarget = (
  target: ComputePlacementTarget | null | undefined,
): target is Extract<ComputePlacementTarget, { readonly kind: "local" | "node" }> =>
  target?.kind === "local" || target?.kind === "node";

/** True when a placement target asks for Mend cloud (extra machines + server). */
export const isCloudPlacementTarget = (
  target: ComputePlacementTarget | null | undefined,
): target is Extract<ComputePlacementTarget, { readonly kind: "cloud" }> =>
  target?.kind === "cloud";

/** Persisted default compute placement for an account or a specific paired device. */
export class ComputePlacementPreference extends Schema.Class<ComputePlacementPreference>(
  "ComputePlacementPreference",
)({
  target: ComputePlacementTarget,
  updatedAt: Timestamp,
}) {}

/** Default placement when neither the session, device nor user configured a paired node. */
export const SERVER_COMPUTE_PLACEMENT: ComputePlacementTarget = { kind: "server" };

/** Default Mend cloud placement: pick whichever cloud machine has the most free resources. */
export const CLOUD_COMPUTE_PLACEMENT: ComputePlacementTarget = { kind: "cloud" };

/** Default local-hardware placement: run strictly on this machine; cloud is an active choice. */
export const LOCAL_COMPUTE_PLACEMENT: ComputePlacementTarget = {
  kind: "local",
  fallbackToServer: false,
};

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

export const formatCaptureAge = (capturedAt: Date, nowMs: number): string => {
  const seconds = Math.max(0, Math.floor((nowMs - capturedAt.getTime()) / 1000));
  if (seconds < 60) return `${seconds} s`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)} min`;
  if (seconds < 86_400) return `${Math.floor(seconds / 3600)} h`;
  return `${Math.floor(seconds / 86_400)} d`;
};

/**
 * Metadata status line when a session's paired computer is offline (ADR 0030 §5.C, SLNT-1589):
 * e.g. `work-laptop offline · last saved capture 14 · 12 s ago`.
 */
export const offlineNodeStatusLine = (
  nodeName: string,
  lastCaptureN: number | null,
  lastCaptureAt: Date | null,
  nowMs: number,
): string => {
  const parts: Array<string> = [`${nodeName} offline`];
  if (lastCaptureN !== null) {
    parts.push(`last saved capture ${lastCaptureN}`);
    if (lastCaptureAt !== null) {
      parts.push(`${formatCaptureAge(lastCaptureAt, nowMs)} ago`);
    }
  } else {
    parts.push("no saved capture yet");
  }
  return parts.join(" · ");
};

/**
 * Plain-English owner confirmation message naming the unsaved window before offline takeover
 * (ADR 0030 §5.C, SLNT-1589).
 */
export const takeoverConfirmationWords = (
  nodeName: string,
  lastCaptureN: number | null,
  lastCaptureAt: Date | null,
  nowMs: number,
): string => {
  if (lastCaptureN !== null && lastCaptureAt !== null) {
    return `Work written on ${nodeName} after capture ${lastCaptureN} (${formatCaptureAge(lastCaptureAt, nowMs)} ago) is not on the server yet.`;
  }
  if (lastCaptureN !== null) {
    return `Work written on ${nodeName} after capture ${lastCaptureN} is not on the server yet.`;
  }
  return `Work written on ${nodeName} has not been saved to the server yet.`;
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
    parts.push(`saved ${formatCaptureAge(session.captureRegisteredAt, nowMs)} ago`);
  }
  return parts.join(" · ");
};

export const decodeComputePlacementTarget = Schema.decodeUnknownSync(ComputePlacementTarget);

export const decodeOptionalComputePlacementTarget = Schema.decodeUnknownSync(
  Schema.NullOr(ComputePlacementTarget).pipe(Schema.withDecodingDefaultKey(Effect.succeed(null))),
);
