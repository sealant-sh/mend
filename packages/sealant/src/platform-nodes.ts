import {
  CloseComputeNodeTunnelResult,
  ComputeNode,
  ComputeNodeCapabilities,
  ComputeNodePairing,
  type ComputeNodeScope,
  ComputeNodeTunnelStatus,
  RevokedComputeNode,
} from "@mend/domain/workbench";
import {
  ActingOwner,
  Nodes,
  type NodeScopeOptions,
  type PairNodeOptions,
} from "@sealant/sdk/effect";
import { Effect, Layer } from "effect";
import * as Context from "effect/Context";

import { SealantClients } from "./client.ts";
import { SealantPlatformError } from "./errors.ts";
import { facadeFailureOf, toPlatformError } from "./platform-call.ts";

type NodesService = Context.Service.Shape<typeof Nodes>;
type ComputeNodeWire = Effect.Success<ReturnType<NodesService["get"]>>;
type CreateNodePairingWire = Effect.Success<ReturnType<NodesService["pair"]>>;
type RevokeNodeWire = Effect.Success<ReturnType<NodesService["revoke"]>>;
type ComputeNodeTunnelWire = Effect.Success<ReturnType<NodesService["getTunnel"]>>;
type CloseNodeTunnelWire = Effect.Success<ReturnType<NodesService["closeTunnel"]>>;

/** Input for minting a single-use paired compute node pairing code (ADR 0030). */
export interface PairComputeNodeInput {
  readonly name: string;
  readonly scope: ComputeNodeScope;
  readonly organizationId?: string | null;
  readonly ttlSeconds?: number;
}

/** Optional organization scope forwarded to Sealant node reads/revokes for team machines. */
export interface ComputeNodeQueryOptions {
  readonly organizationId?: string | null;
}

export type ComputeNodeLocalTicketKind = "tty" | "service" | "ssh";

export interface ComputeNodeLocalTicketSshKey {
  readonly fingerprint: string;
  readonly algorithm: string;
}

export interface GrantComputeNodeLocalTicketInput {
  readonly ticketId: string;
  readonly ticketHash: string;
  readonly kind: ComputeNodeLocalTicketKind;
  readonly runId: string;
  readonly workspaceId: string;
  readonly clientSessionId: string;
  readonly target: string;
  readonly expiresAt: string;
  readonly sessionId?: string;
  readonly leaseExpiresAt?: string;
  readonly allowedSshKeys?: ReadonlyArray<ComputeNodeLocalTicketSshKey>;
}

export interface GrantComputeNodeLocalTicketResult {
  readonly accepted: true;
  readonly ticketId: string;
  readonly nodeId: string;
}

export interface RenewComputeNodeLocalTicketInput {
  readonly ticketId: string;
  readonly leaseExpiresAt: string;
}

export interface RenewComputeNodeLocalTicketResult {
  readonly renewed: boolean;
  readonly ticketId: string;
  readonly nodeId: string;
}

export interface RevokeComputeNodeLocalTicketsInput {
  readonly all?: true;
  readonly ticketId?: string;
  readonly workspaceId?: string;
  readonly sessionId?: string;
  readonly clientSessionId?: string;
  readonly sshKeyFingerprint?: string;
  readonly reason?: string;
}

export interface RevokeComputeNodeLocalTicketsResult {
  readonly nodeId: string;
  readonly revokedCount: number;
  readonly online: boolean;
}

export interface SendComputeNodeFenceNoticeInput {
  readonly workspaceId: string;
  readonly runId?: string;
  readonly worktreeId?: string;
  readonly fencedEpoch?: number;
  readonly baseCaptureN?: number;
  readonly baseCommitSha?: string;
  readonly reason?: string;
}

export type ComputeNodeFenceNoticeOutcome = "cleaned" | "preserved" | "not-found" | "offline";

export interface SendComputeNodeFenceNoticeResult {
  readonly nodeId: string;
  readonly online: boolean;
  readonly outcome: ComputeNodeFenceNoticeOutcome;
  readonly hasUnsavedChanges: boolean;
  readonly preservationId?: string;
  readonly changedFileCount?: number;
  readonly changedFiles?: ReadonlyArray<string>;
  readonly byteSize?: number;
  readonly summary?: string;
  readonly baseCommitSha?: string;
}

export interface ExportComputeNodePreservationInput {
  readonly maxBytes?: number;
}

export interface ExportComputeNodePreservationResult {
  readonly nodeId: string;
  readonly online: boolean;
  readonly found: boolean;
  readonly preservationId: string;
  readonly format?: "git-patch" | "git-bundle";
  readonly encoding?: "base64";
  readonly data?: string;
  readonly byteSize?: number;
  readonly changedFiles?: ReadonlyArray<string>;
  readonly baseCommitSha?: string;
  readonly summary?: string;
}

export interface DiscardComputeNodePreservationResult {
  readonly nodeId: string;
  readonly online: boolean;
  readonly discarded: boolean;
  readonly preservationId: string;
}

/**
 * Owner-scoped paired personal compute nodes (`mend node`, ADR 0030) through `@sealant/sdk/effect`'s
 * `Nodes` service. Every verb names its Mend `userId` explicitly and resolves it to the owner's
 * Sealant identity before acting, so one person's node is never addressed as another's.
 */
export interface SealantNodesShape {
  /** Mint a short-lived single-use pairing code for `userId`. */
  readonly pair: (
    userId: string,
    input: PairComputeNodeInput,
  ) => Effect.Effect<ComputeNodePairing, SealantPlatformError>;
  /** List `userId`'s personal and (when `organizationId` is given) team compute nodes. */
  readonly list: (
    userId: string,
    options?: ComputeNodeQueryOptions,
  ) => Effect.Effect<ReadonlyArray<ComputeNode>, SealantPlatformError>;
  /** Inspect one paired compute node visible to `userId` (and optionally their organization). */
  readonly get: (
    userId: string,
    nodeId: string,
    options?: ComputeNodeQueryOptions,
  ) => Effect.Effect<ComputeNode, SealantPlatformError>;
  /** Revoke one paired compute node and sever its live WSS (close code 4001). */
  readonly revoke: (
    userId: string,
    nodeId: string,
    options?: ComputeNodeQueryOptions,
  ) => Effect.Effect<RevokedComputeNode, SealantPlatformError>;
  /** List active paired-node WireGuard-over-WSS resource tunnels on `nodeId` owned by `userId`. */
  readonly listTunnels: (
    userId: string,
    nodeId: string,
  ) => Effect.Effect<ReadonlyArray<ComputeNodeTunnelStatus>, SealantPlatformError>;
  /** Inspect one active resource tunnel (safe metadata only, never private keys). */
  readonly getTunnel: (
    userId: string,
    nodeId: string,
    runId: string,
  ) => Effect.Effect<ComputeNodeTunnelStatus, SealantPlatformError>;
  /** Rotate X25519 keys for an active resource tunnel and push the new generation to the node. */
  readonly rotateTunnelKeys: (
    userId: string,
    nodeId: string,
    runId: string,
  ) => Effect.Effect<ComputeNodeTunnelStatus, SealantPlatformError>;
  /** Tear down an active paired-node resource tunnel and release its carrier. */
  readonly closeTunnel: (
    userId: string,
    nodeId: string,
    runId: string,
  ) => Effect.Effect<CloseComputeNodeTunnelResult, SealantPlatformError>;
  /** Push a single-use SHA-256 local attach ticket grant to an owned online paired node. */
  readonly grantLocalTicket: (
    userId: string,
    nodeId: string,
    input: GrantComputeNodeLocalTicketInput,
  ) => Effect.Effect<GrantComputeNodeLocalTicketResult, SealantPlatformError>;
  /** Extend the fail-closed SSH validation lease for an active local attach ticket on a node. */
  readonly renewLocalTicket: (
    userId: string,
    nodeId: string,
    input: RenewComputeNodeLocalTicketInput,
  ) => Effect.Effect<RenewComputeNodeLocalTicketResult, SealantPlatformError>;
  /** Revoke pending grants and active loopback connections on an owned paired node. */
  readonly revokeLocalTickets: (
    userId: string,
    nodeId: string,
    input: RevokeComputeNodeLocalTicketsInput,
  ) => Effect.Effect<RevokeComputeNodeLocalTicketsResult, SealantPlatformError>;
  /** Notify an owned paired node that a workspace/run was fenced by an offline takeover. */
  readonly sendFenceNotice: (
    userId: string,
    nodeId: string,
    input: SendComputeNodeFenceNoticeInput,
  ) => Effect.Effect<SendComputeNodeFenceNoticeResult, SealantPlatformError>;
  /** Export a bounded git patch/bundle of preserved unsaved edits from an owned paired node. */
  readonly exportPreservation: (
    userId: string,
    nodeId: string,
    preservationId: string,
    input?: ExportComputeNodePreservationInput,
  ) => Effect.Effect<ExportComputeNodePreservationResult, SealantPlatformError>;
  /** Discard a preserved fenced snapshot and its stopped container/VM on an owned paired node. */
  readonly discardPreservation: (
    userId: string,
    nodeId: string,
    preservationId: string,
  ) => Effect.Effect<DiscardComputeNodePreservationResult, SealantPlatformError>;
}

const parseIsoDate = (value: string, field: string): Effect.Effect<Date, SealantPlatformError> =>
  Effect.try({
    try: () => {
      const parsed = new Date(value);
      if (Number.isNaN(parsed.getTime())) {
        throw new Error(`Sealant returned an invalid ${field} timestamp: ${value}`);
      }
      return parsed;
    },
    catch: toPlatformError,
  });

const parseOptionalIsoDate = (
  value: string | null,
  field: string,
): Effect.Effect<Date | null, SealantPlatformError> =>
  value === null ? Effect.succeed(null) : parseIsoDate(value, field);

const toComputeNode = (wire: ComputeNodeWire): Effect.Effect<ComputeNode, SealantPlatformError> =>
  Effect.gen(function* () {
    const [lastSeenAt, revokedAt, createdAt, updatedAt] = yield* Effect.all([
      parseOptionalIsoDate(wire.lastSeenAt, "lastSeenAt"),
      parseOptionalIsoDate(wire.revokedAt, "revokedAt"),
      parseIsoDate(wire.createdAt, "createdAt"),
      parseIsoDate(wire.updatedAt, "updatedAt"),
    ]);
    return new ComputeNode({
      id: wire.id,
      ownerUserId: wire.ownerUserId,
      scope: wire.scope,
      organizationId: wire.organizationId,
      name: wire.name,
      status: wire.status,
      connected: wire.connected,
      capabilities:
        wire.capabilities === null ? null : new ComputeNodeCapabilities(wire.capabilities),
      lastSeenAt,
      revokedAt,
      createdAt,
      updatedAt,
    });
  });

const toComputeNodePairing = (
  wire: CreateNodePairingWire,
): Effect.Effect<ComputeNodePairing, SealantPlatformError> =>
  parseIsoDate(wire.expiresAt, "expiresAt").pipe(
    Effect.map(
      (expiresAt) =>
        new ComputeNodePairing({
          pairingId: wire.pairingId,
          ownerUserId: wire.ownerUserId,
          scope: wire.scope,
          organizationId: wire.organizationId,
          name: wire.name,
          code: wire.code,
          expiresAt,
        }),
    ),
  );

const toRevokedComputeNode = (
  wire: RevokeNodeWire,
): Effect.Effect<RevokedComputeNode, SealantPlatformError> =>
  toComputeNode(wire.node).pipe(
    Effect.map((node) => new RevokedComputeNode({ node, disconnected: wire.disconnected })),
  );

const toComputeNodeTunnelStatus = (
  wire: ComputeNodeTunnelWire,
): Effect.Effect<ComputeNodeTunnelStatus, SealantPlatformError> =>
  Effect.all([
    parseIsoDate(wire.createdAt, "createdAt"),
    parseOptionalIsoDate(wire.rotatedAt, "rotatedAt"),
  ]).pipe(
    Effect.map(
      ([createdAt, rotatedAt]) =>
        new ComputeNodeTunnelStatus({
          runId: wire.runId,
          nodeId: wire.nodeId,
          ownerUserId: wire.ownerUserId,
          streamId: wire.streamId,
          keyGeneration: wire.keyGeneration,
          reachSubnet: wire.reachSubnet,
          aliases: wire.aliases,
          gatewayPublicKey: wire.gatewayPublicKey,
          clientPublicKey: wire.clientPublicKey,
          tunnelCidr: wire.tunnelCidr,
          gatewayIp: wire.gatewayIp,
          clientIp: wire.clientIp,
          dnsIp: wire.dnsIp,
          mtu: wire.mtu,
          attached: wire.attached,
          createdAt,
          rotatedAt,
        }),
    ),
  );

const toCloseComputeNodeTunnelResult = (wire: CloseNodeTunnelWire): CloseComputeNodeTunnelResult =>
  new CloseComputeNodeTunnelResult({
    runId: wire.runId,
    nodeId: wire.nodeId,
    closed: wire.closed,
    pending: wire.pending,
  });

const toScopeOptions = (options?: ComputeNodeQueryOptions): NodeScopeOptions | undefined =>
  options?.organizationId === undefined || options.organizationId === null
    ? undefined
    : { organizationId: options.organizationId };

const make: Effect.Effect<SealantNodesShape, never, Nodes | SealantClients> = Effect.gen(
  function* () {
    const nodes = yield* Nodes;
    const clients = yield* SealantClients;

    const asUser = <A, E>(
      userId: string,
      run: () => Effect.Effect<A, E>,
    ): Effect.Effect<A, SealantPlatformError> =>
      clients.sealantUserId(userId).pipe(
        Effect.flatMap((ownerUserId) =>
          run().pipe(
            Effect.provideService(ActingOwner, ownerUserId),
            Effect.mapError((cause) => toPlatformError(facadeFailureOf(cause))),
          ),
        ),
      );

    const pair = Effect.fn("SealantNodes.pair")(function* (
      userId: string,
      input: PairComputeNodeInput,
    ) {
      const options: PairNodeOptions = {
        name: input.name,
        scope: input.scope,
        ...(input.organizationId === undefined ? {} : { organizationId: input.organizationId }),
        ...(input.ttlSeconds === undefined ? {} : { ttlSeconds: input.ttlSeconds }),
      };
      const created = yield* asUser(userId, () => nodes.pair(options));
      return yield* toComputeNodePairing(created);
    });

    const list = Effect.fn("SealantNodes.list")(function* (
      userId: string,
      options?: ComputeNodeQueryOptions,
    ) {
      const wires = yield* asUser(userId, () => nodes.list(toScopeOptions(options)));
      return yield* Effect.forEach(wires, toComputeNode);
    });

    const get = Effect.fn("SealantNodes.get")(function* (
      userId: string,
      nodeId: string,
      options?: ComputeNodeQueryOptions,
    ) {
      const wire = yield* asUser(userId, () => nodes.get(nodeId, toScopeOptions(options)));
      return yield* toComputeNode(wire);
    });

    const revoke = Effect.fn("SealantNodes.revoke")(function* (
      userId: string,
      nodeId: string,
      options?: ComputeNodeQueryOptions,
    ) {
      const wire = yield* asUser(userId, () => nodes.revoke(nodeId, toScopeOptions(options)));
      return yield* toRevokedComputeNode(wire);
    });

    const listTunnels = Effect.fn("SealantNodes.listTunnels")(function* (
      userId: string,
      nodeId: string,
    ) {
      const wires = yield* asUser(userId, () => nodes.listTunnels(nodeId));
      return yield* Effect.forEach(wires, toComputeNodeTunnelStatus);
    });

    const getTunnel = Effect.fn("SealantNodes.getTunnel")(function* (
      userId: string,
      nodeId: string,
      runId: string,
    ) {
      const wire = yield* asUser(userId, () => nodes.getTunnel(nodeId, runId));
      return yield* toComputeNodeTunnelStatus(wire);
    });

    const rotateTunnelKeys = Effect.fn("SealantNodes.rotateTunnelKeys")(function* (
      userId: string,
      nodeId: string,
      runId: string,
    ) {
      const wire = yield* asUser(userId, () => nodes.rotateTunnelKeys(nodeId, runId));
      return yield* toComputeNodeTunnelStatus(wire);
    });

    const closeTunnel = Effect.fn("SealantNodes.closeTunnel")(function* (
      userId: string,
      nodeId: string,
      runId: string,
    ) {
      const wire = yield* asUser(userId, () => nodes.closeTunnel(nodeId, runId));
      return toCloseComputeNodeTunnelResult(wire);
    });

    const grantLocalTicket = Effect.fn("SealantNodes.grantLocalTicket")(function* (
      userId: string,
      nodeId: string,
      input: GrantComputeNodeLocalTicketInput,
    ) {
      return yield* asUser(userId, () => nodes.grantLocalTicket(nodeId, input));
    });

    const renewLocalTicket = Effect.fn("SealantNodes.renewLocalTicket")(function* (
      userId: string,
      nodeId: string,
      input: RenewComputeNodeLocalTicketInput,
    ) {
      return yield* asUser(userId, () => nodes.renewLocalTicket(nodeId, input));
    });

    const revokeLocalTickets = Effect.fn("SealantNodes.revokeLocalTickets")(function* (
      userId: string,
      nodeId: string,
      input: RevokeComputeNodeLocalTicketsInput,
    ) {
      return yield* asUser(userId, () => nodes.revokeLocalTickets(nodeId, input));
    });

    const sendFenceNotice = Effect.fn("SealantNodes.sendFenceNotice")(function* (
      userId: string,
      nodeId: string,
      input: SendComputeNodeFenceNoticeInput,
    ) {
      return yield* asUser(userId, () => nodes.sendFenceNotice(nodeId, input));
    });

    const exportPreservation = Effect.fn("SealantNodes.exportPreservation")(function* (
      userId: string,
      nodeId: string,
      preservationId: string,
      input: ExportComputeNodePreservationInput = {},
    ) {
      return yield* asUser(userId, () => nodes.exportPreservation(nodeId, preservationId, input));
    });

    const discardPreservation = Effect.fn("SealantNodes.discardPreservation")(function* (
      userId: string,
      nodeId: string,
      preservationId: string,
    ) {
      return yield* asUser(userId, () => nodes.discardPreservation(nodeId, preservationId));
    });

    return SealantNodes.of({
      pair,
      list,
      get,
      revoke,
      listTunnels,
      getTunnel,
      rotateTunnelKeys,
      closeTunnel,
      grantLocalTicket,
      renewLocalTicket,
      revokeLocalTickets,
      sendFenceNotice,
      exportPreservation,
      discardPreservation,
    });
  },
);

/**
 * Thin Effect adapter over `@sealant/sdk/effect`'s `Nodes` service (ADR 0030).
 * Keeps every paired-node call owner-scoped and decoupled from Sealant internals.
 */
export class SealantNodes extends Context.Service<SealantNodes, SealantNodesShape>()(
  "@mend/sealant/SealantNodes",
) {
  static readonly layerNoDeps: Layer.Layer<SealantNodes, never, Nodes | SealantClients> =
    Layer.effect(SealantNodes, make);

  static readonly layer: Layer.Layer<SealantNodes, never, Nodes | SealantClients> =
    SealantNodes.layerNoDeps;
}

/** A `SealantNodes` layer backed by a test-supplied implementation. */
export const sealantNodesLayer = (impl: SealantNodesShape): Layer.Layer<SealantNodes> =>
  Layer.succeed(SealantNodes, impl);

/** A `SealantNodes` layer where no nodes exist (for tests that do not exercise paired nodes). */
export const sealantNodesEmptyLayer: Layer.Layer<SealantNodes> = Layer.succeed(SealantNodes, {
  pair: () =>
    Effect.fail(
      new SealantPlatformError({
        code: "nodes-unavailable",
        status: 503,
        message: "Paired compute nodes are not configured in this test environment.",
        cause: null,
      }),
    ),
  list: () => Effect.succeed([]),
  get: (_userId, nodeId) =>
    Effect.fail(
      new SealantPlatformError({
        code: "NodeNotFoundError",
        status: 404,
        message: `Compute node ${nodeId} was not found.`,
        cause: null,
      }),
    ),
  revoke: (_userId, nodeId) =>
    Effect.fail(
      new SealantPlatformError({
        code: "NodeNotFoundError",
        status: 404,
        message: `Compute node ${nodeId} was not found.`,
        cause: null,
      }),
    ),
  listTunnels: () => Effect.succeed([]),
  getTunnel: (_userId, nodeId, runId) =>
    Effect.fail(
      new SealantPlatformError({
        code: "NodeNotFoundError",
        status: 404,
        message: `Resource tunnel ${runId} on compute node ${nodeId} was not found.`,
        cause: null,
      }),
    ),
  rotateTunnelKeys: (_userId, nodeId, runId) =>
    Effect.fail(
      new SealantPlatformError({
        code: "NodeNotFoundError",
        status: 404,
        message: `Resource tunnel ${runId} on compute node ${nodeId} was not found.`,
        cause: null,
      }),
    ),
  closeTunnel: (_userId, nodeId, runId) =>
    Effect.succeed(
      new CloseComputeNodeTunnelResult({
        runId,
        nodeId,
        closed: false,
        pending: false,
      }),
    ),
  grantLocalTicket: (_userId, nodeId) =>
    Effect.fail(
      new SealantPlatformError({
        code: "NodeNotFoundError",
        status: 404,
        message: `Compute node ${nodeId} was not found.`,
        cause: null,
      }),
    ),
  renewLocalTicket: (_userId, nodeId) =>
    Effect.fail(
      new SealantPlatformError({
        code: "NodeNotFoundError",
        status: 404,
        message: `Compute node ${nodeId} was not found.`,
        cause: null,
      }),
    ),
  revokeLocalTickets: (_userId, nodeId) =>
    Effect.succeed({ nodeId, revokedCount: 0, online: false }),
  sendFenceNotice: (_userId, nodeId) =>
    Effect.succeed({
      nodeId,
      online: false,
      outcome: "offline" as const,
      hasUnsavedChanges: false,
    }),
  exportPreservation: (_userId, nodeId, preservationId) =>
    Effect.succeed({ nodeId, online: false, found: false, preservationId }),
  discardPreservation: (_userId, nodeId, preservationId) =>
    Effect.succeed({ nodeId, online: false, discarded: false, preservationId }),
});
