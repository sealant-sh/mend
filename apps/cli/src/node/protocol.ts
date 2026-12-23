import { ComputeNodeRuntime, ComputeNodeScope } from "@mend/domain/workbench";
import { Schema } from "effect";

/** Wire protocol version carried in every binary frame header on `/api/nodes/connect`. */
export const NODE_PROTOCOL_VERSION = 1 as const;

/** WebSocket subprotocol negotiated by `mend node up` and Mend/Sealant. */
export const NODE_WS_SUBPROTOCOL = "sealant.node.v1" as const;

/** Fixed binary frame header: version(1) + kind(1) + flags(1) + reserved(1) + streamId(4 BE). */
export const NODE_FRAME_HEADER_BYTES = 8 as const;

/** Hard cap on any single binary frame payload (4 MiB), matching Sealant's `NodeWssHub`. */
export const NODE_MAX_FRAME_PAYLOAD_BYTES = 4 * 1024 * 1024;

/** Maximum WebSocket frame size (`header + payload` = 4 MiB + 8 bytes). */
export const NODE_MAX_WS_FRAME_BYTES = NODE_FRAME_HEADER_BYTES + NODE_MAX_FRAME_PAYLOAD_BYTES;

/** Close code issued when a paired node is revoked (must stop without reconnecting). */
export const NODE_WS_CLOSE_REVOKED = 4001 as const;

/** Close code issued when a newer daemon connection replaces this connection. */
export const NODE_WS_CLOSE_REPLACED = 1012 as const;

/** Binary frame kind byte values for multiplexed node WSS channels (ADR 0030 §4.A). */
export const NodeFrameKindCode = {
  RpcRequest: 1,
  RpcResponse: 2,
  Event: 3,
  ControlOpen: 4,
  ControlData: 5,
  ControlClose: 6,
  ForwardOpen: 7,
  ForwardData: 8,
  ForwardClose: 9,
  ResourceDatagram: 10,
} as const;

export type NodeFrameKind =
  | "rpc-request"
  | "rpc-response"
  | "event"
  | "control-open"
  | "control-data"
  | "control-close"
  | "forward-open"
  | "forward-data"
  | "forward-close"
  | "resource-datagram";

const KIND_ENTRIES: ReadonlyArray<readonly [NodeFrameKind, number]> = [
  ["rpc-request", NodeFrameKindCode.RpcRequest],
  ["rpc-response", NodeFrameKindCode.RpcResponse],
  ["event", NodeFrameKindCode.Event],
  ["control-open", NodeFrameKindCode.ControlOpen],
  ["control-data", NodeFrameKindCode.ControlData],
  ["control-close", NodeFrameKindCode.ControlClose],
  ["forward-open", NodeFrameKindCode.ForwardOpen],
  ["forward-data", NodeFrameKindCode.ForwardData],
  ["forward-close", NodeFrameKindCode.ForwardClose],
  ["resource-datagram", NodeFrameKindCode.ResourceDatagram],
];

const KIND_TO_CODE: Readonly<Record<NodeFrameKind, number>> = {
  "rpc-request": NodeFrameKindCode.RpcRequest,
  "rpc-response": NodeFrameKindCode.RpcResponse,
  event: NodeFrameKindCode.Event,
  "control-open": NodeFrameKindCode.ControlOpen,
  "control-data": NodeFrameKindCode.ControlData,
  "control-close": NodeFrameKindCode.ControlClose,
  "forward-open": NodeFrameKindCode.ForwardOpen,
  "forward-data": NodeFrameKindCode.ForwardData,
  "forward-close": NodeFrameKindCode.ForwardClose,
  "resource-datagram": NodeFrameKindCode.ResourceDatagram,
};

const CODE_TO_KIND: ReadonlyMap<number, NodeFrameKind> = new Map(
  KIND_ENTRIES.map(([kind, code]) => [code, kind]),
);

export interface NodeFrame {
  readonly kind: NodeFrameKind;
  readonly streamId: number;
  readonly flags?: number;
  readonly payload: Uint8Array;
}

export class NodeFrameDecodeError extends Schema.TaggedError<NodeFrameDecodeError>()(
  "NodeFrameDecodeError",
  {
    reason: Schema.Literals([
      "truncated-header",
      "unsupported-version",
      "unknown-kind",
      "payload-too-large",
      "invalid-stream-id",
    ]),
    message: Schema.String,
  },
) {}

/** Encodes a multiplexed binary frame, failing on invalid streamId or oversized payload. */
export const encodeNodeFrame = (frame: NodeFrame): Uint8Array => {
  if (frame.payload.byteLength > NODE_MAX_FRAME_PAYLOAD_BYTES) {
    throw new RangeError(
      `Node frame payload (${frame.payload.byteLength} bytes) exceeds ${NODE_MAX_FRAME_PAYLOAD_BYTES} bytes.`,
    );
  }
  if (!Number.isInteger(frame.streamId) || frame.streamId < 0 || frame.streamId > 0xffff_ffff) {
    throw new RangeError(`Invalid node stream id: ${String(frame.streamId)}`);
  }
  const out = new Uint8Array(NODE_FRAME_HEADER_BYTES + frame.payload.byteLength);
  const view = new DataView(out.buffer, out.byteOffset, NODE_FRAME_HEADER_BYTES);
  view.setUint8(0, NODE_PROTOCOL_VERSION);
  view.setUint8(1, KIND_TO_CODE[frame.kind]);
  view.setUint8(2, (frame.flags ?? 0) & 0xff);
  view.setUint8(3, 0);
  view.setUint32(4, frame.streamId, false);
  out.set(frame.payload, NODE_FRAME_HEADER_BYTES);
  return out;
};

/** Decodes a multiplexed binary frame, failing closed on malformed or oversized input. */
export const decodeNodeFrame = (
  raw: Uint8Array,
):
  | { readonly ok: true; readonly frame: NodeFrame }
  | { readonly ok: false; readonly error: NodeFrameDecodeError } => {
  if (raw.byteLength < NODE_FRAME_HEADER_BYTES) {
    return {
      ok: false,
      error: new NodeFrameDecodeError({
        reason: "truncated-header",
        message: `Expected at least ${NODE_FRAME_HEADER_BYTES} header bytes, got ${raw.byteLength}.`,
      }),
    };
  }
  const payloadLength = raw.byteLength - NODE_FRAME_HEADER_BYTES;
  if (payloadLength > NODE_MAX_FRAME_PAYLOAD_BYTES) {
    return {
      ok: false,
      error: new NodeFrameDecodeError({
        reason: "payload-too-large",
        message: `Node frame payload (${payloadLength} bytes) exceeds ${NODE_MAX_FRAME_PAYLOAD_BYTES} bytes.`,
      }),
    };
  }
  const view = new DataView(raw.buffer, raw.byteOffset, NODE_FRAME_HEADER_BYTES);
  const version = view.getUint8(0);
  if (version !== NODE_PROTOCOL_VERSION) {
    return {
      ok: false,
      error: new NodeFrameDecodeError({
        reason: "unsupported-version",
        message: `Unsupported node protocol version ${version}.`,
      }),
    };
  }
  const kindCode = view.getUint8(1);
  const kind = CODE_TO_KIND.get(kindCode);
  if (kind === undefined) {
    return {
      ok: false,
      error: new NodeFrameDecodeError({
        reason: "unknown-kind",
        message: `Unknown node frame kind ${kindCode}.`,
      }),
    };
  }
  const flags = view.getUint8(2);
  const streamId = view.getUint32(4, false);
  const payload = raw.subarray(NODE_FRAME_HEADER_BYTES);
  return { ok: true, frame: { kind, streamId, flags, payload } };
};

export const NodeCapabilitiesPayload = Schema.Struct({
  runtimes: Schema.Array(ComputeNodeRuntime),
  os: Schema.NonEmptyString,
  arch: Schema.NonEmptyString,
  cpuCount: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  memoryBytes: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  diskFreeBytes: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  cachedImageDigests: Schema.Array(Schema.String),
  nodeAgentVersion: Schema.NonEmptyString,
  memoryAvailableBytes: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  cpuLoad1m: Schema.optionalKey(Schema.Number.check(Schema.isGreaterThanOrEqualTo(0))),
  activeWorkspaces: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  maxWorkspaces: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))),
  draining: Schema.optionalKey(Schema.Boolean),
});
export type NodeCapabilitiesPayload = typeof NodeCapabilitiesPayload.Type;

export const NodeResourceTunnelConfigureParams = Schema.Struct({
  format: Schema.Literal("sealant-node-resource-tunnel-v1"),
  runId: Schema.NonEmptyString,
  nodeId: Schema.NonEmptyString,
  streamId: Schema.Int.check(
    Schema.isGreaterThanOrEqualTo(1),
    Schema.isLessThanOrEqualTo(0x7fff_ffff),
  ),
  keyGeneration: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  tunnelCidr: Schema.NonEmptyString,
  gatewayIp: Schema.NonEmptyString,
  clientIp: Schema.NonEmptyString,
  dnsIp: Schema.NonEmptyString,
  mtu: Schema.Int.check(Schema.isGreaterThanOrEqualTo(576), Schema.isLessThanOrEqualTo(9000)),
  keepaliveSeconds: Schema.Int.check(
    Schema.isGreaterThanOrEqualTo(1),
    Schema.isLessThanOrEqualTo(300),
  ),
  gatewayPublicKey: Schema.NonEmptyString,
  clientPublicKey: Schema.NonEmptyString,
  clientPrivateKey: Schema.NonEmptyString,
  reachSubnet: Schema.NonEmptyString,
  allowedIps: Schema.Array(Schema.NonEmptyString),
  aliases: Schema.Array(Schema.String),
});
export type NodeResourceTunnelConfigureParams = typeof NodeResourceTunnelConfigureParams.Type;

export const NodeResourceTunnelConfigureAck = Schema.Struct({
  accepted: Schema.Literal(true),
  runId: Schema.NonEmptyString,
  streamId: Schema.Int.check(
    Schema.isGreaterThanOrEqualTo(1),
    Schema.isLessThanOrEqualTo(0x7fff_ffff),
  ),
  keyGeneration: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
});
export type NodeResourceTunnelConfigureAck = typeof NodeResourceTunnelConfigureAck.Type;

export const NodeResourceTunnelTeardownParams = Schema.Struct({
  runId: Schema.NonEmptyString,
  nodeId: Schema.NonEmptyString,
  streamId: Schema.Int.check(
    Schema.isGreaterThanOrEqualTo(1),
    Schema.isLessThanOrEqualTo(0x7fff_ffff),
  ),
  keyGeneration: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
});
export type NodeResourceTunnelTeardownParams = typeof NodeResourceTunnelTeardownParams.Type;

export const NodeResourceTunnelTeardownAck = Schema.Struct({
  tornDown: Schema.Boolean,
  runId: Schema.NonEmptyString,
  streamId: Schema.Int.check(
    Schema.isGreaterThanOrEqualTo(1),
    Schema.isLessThanOrEqualTo(0x7fff_ffff),
  ),
});
export type NodeResourceTunnelTeardownAck = typeof NodeResourceTunnelTeardownAck.Type;

export const NodeLaunchResourceTunnelMetadata = Schema.Struct({
  streamId: Schema.Int.check(
    Schema.isGreaterThanOrEqualTo(1),
    Schema.isLessThanOrEqualTo(0x7fff_ffff),
  ),
  keyGeneration: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  tunnelCidr: Schema.NonEmptyString,
  gatewayIp: Schema.NonEmptyString,
  clientIp: Schema.NonEmptyString,
  dnsIp: Schema.NonEmptyString,
  mtu: Schema.Int.check(Schema.isGreaterThanOrEqualTo(576), Schema.isLessThanOrEqualTo(9000)),
  reachSubnet: Schema.NonEmptyString,
  aliases: Schema.Array(Schema.String),
  gatewayContainerName: Schema.NonEmptyString,
});
export type NodeLaunchResourceTunnelMetadata = typeof NodeLaunchResourceTunnelMetadata.Type;

export const NodeLocalTicketSshKey = Schema.Struct({
  fingerprint: Schema.NonEmptyString,
  algorithm: Schema.NonEmptyString,
});
export type NodeLocalTicketSshKey = typeof NodeLocalTicketSshKey.Type;

export const NodeLocalTicketGrantParams = Schema.Struct({
  ticketId: Schema.NonEmptyString,
  ticketHash: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/)),
  kind: Schema.Literals(["tty", "service", "ssh"]),
  runId: Schema.NonEmptyString,
  workspaceId: Schema.NonEmptyString,
  clientSessionId: Schema.NonEmptyString,
  target: Schema.NonEmptyString,
  expiresAt: Schema.NonEmptyString,
  sessionId: Schema.optionalKey(Schema.NonEmptyString),
  leaseExpiresAt: Schema.optionalKey(Schema.NonEmptyString),
  allowedSshKeys: Schema.optionalKey(Schema.Array(NodeLocalTicketSshKey)),
});
export type NodeLocalTicketGrantParams = typeof NodeLocalTicketGrantParams.Type;

export const NodeLocalTicketRenewParams = Schema.Struct({
  ticketId: Schema.NonEmptyString,
  leaseExpiresAt: Schema.NonEmptyString,
});
export type NodeLocalTicketRenewParams = typeof NodeLocalTicketRenewParams.Type;

export const NodeLocalTicketRevokeParams = Schema.Struct({
  all: Schema.optionalKey(Schema.Literal(true)),
  ticketId: Schema.optionalKey(Schema.NonEmptyString),
  workspaceId: Schema.optionalKey(Schema.NonEmptyString),
  sessionId: Schema.optionalKey(Schema.NonEmptyString),
  clientSessionId: Schema.optionalKey(Schema.NonEmptyString),
  sshKeyFingerprint: Schema.optionalKey(Schema.NonEmptyString),
  reason: Schema.optionalKey(Schema.NonEmptyString),
});
export type NodeLocalTicketRevokeParams = typeof NodeLocalTicketRevokeParams.Type;

export const NodeRpcRequestPayload = Schema.Struct({
  method: Schema.Literals([
    "capabilities",
    "launch",
    "stop",
    "inspect",
    "recover",
    "locate",
    "fence-notice",
    "preservation.export",
    "preservation.discard",
    "resource-tunnel.configure",
    "resource-tunnel.teardown",
    "local-ticket.grant",
    "local-ticket.renew",
    "local-ticket.revoke",
  ]),
  params: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
});
export type NodeRpcRequestPayload = typeof NodeRpcRequestPayload.Type;

export const NodeRpcResponsePayload = Schema.Union([
  Schema.Struct({
    ok: Schema.Literal(true),
    result: Schema.Unknown,
  }),
  Schema.Struct({
    ok: Schema.Literal(false),
    code: Schema.NonEmptyString,
    message: Schema.String,
  }),
]);
export type NodeRpcResponsePayload = typeof NodeRpcResponsePayload.Type;

export const NodeEventPayload = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("heartbeat"),
    capabilities: Schema.optionalKey(NodeCapabilitiesPayload),
  }),
  Schema.Struct({
    type: Schema.Literal("runtime-exit"),
    resourceId: Schema.NonEmptyString,
    state: Schema.Literals(["exited", "missing"]),
    exitCode: Schema.optionalKey(Schema.Int),
    detail: Schema.optionalKey(Schema.String),
  }),
  Schema.Struct({
    type: Schema.Literal("image-cache-updated"),
    cachedImageDigests: Schema.Array(Schema.String),
  }),
  Schema.Struct({
    type: Schema.Literal("fenced-preservation"),
    runId: Schema.NonEmptyString,
    worktreeId: Schema.NonEmptyString,
    hasUnsavedChanges: Schema.Boolean,
    summary: Schema.optionalKey(Schema.String),
  }),
]);
export type NodeEventPayload = typeof NodeEventPayload.Type;

export const NodeControlOpenPayload = Schema.Struct({
  resourceId: Schema.NonEmptyString,
  runId: Schema.NonEmptyString,
});
export type NodeControlOpenPayload = typeof NodeControlOpenPayload.Type;

export const NodeForwardOpenPayload = Schema.Struct({
  resourceId: Schema.NonEmptyString,
  port: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(65535)),
  host: Schema.optionalKey(Schema.NonEmptyString),
  protocol: Schema.Literals(["tcp", "udp"]),
});
export type NodeForwardOpenPayload = typeof NodeForwardOpenPayload.Type;

export const NodeExchangeResponsePayload = Schema.Struct({
  node: Schema.Struct({
    id: Schema.NonEmptyString,
    name: Schema.NonEmptyString,
    ownerUserId: Schema.NonEmptyString,
    scope: Schema.optionalKey(ComputeNodeScope),
    organizationId: Schema.NullOr(Schema.String),
  }),
  tokenId: Schema.optionalKey(Schema.NonEmptyString),
  token: Schema.NonEmptyString,
});
export type NodeExchangeResponsePayload = typeof NodeExchangeResponsePayload.Type;

export const NodeImageManifestPayload = Schema.Struct({
  digest: Schema.NonEmptyString,
  mediaType: Schema.NonEmptyString,
  os: Schema.String,
  architecture: Schema.String,
  sizeBytes: Schema.Number,
});
export type NodeImageManifestPayload = typeof NodeImageManifestPayload.Type;

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

export const encodeJsonPayload = (value: unknown): Uint8Array =>
  textEncoder.encode(JSON.stringify(value));

export const decodeJsonPayload = (payload: Uint8Array): unknown =>
  JSON.parse(textDecoder.decode(payload));

/** Convert an HTTP(S) Mend base URL into its matching WS(S) origin with `pathname`. */
export const nodeWsUrlFor = (serverUrl: string, pathname = "/api/nodes/connect"): string => {
  const clean = serverUrl.replace(/\/+$/, "");
  if (clean.startsWith("https://")) return `wss://${clean.slice("https://".length)}${pathname}`;
  if (clean.startsWith("http://")) return `ws://${clean.slice("http://".length)}${pathname}`;
  return `${clean}${pathname}`;
};
