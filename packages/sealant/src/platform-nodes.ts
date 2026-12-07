import {
  CloseComputeNodeTunnelResult,
  ComputeNode,
  ComputeNodeCapabilities,
  ComputeNodePairing,
  ComputeNodeTunnelStatus,
  RevokedComputeNode,
} from "@mend/domain/workbench";
import { ActingOwner, Nodes, type PairNodeOptions } from "@sealant/sdk/effect";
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

/** Input for minting a single-use paired personal compute node pairing code (ADR 0030). */
export interface PairComputeNodeInput {
  readonly name: string;
  readonly organizationId?: string | null;
  readonly ttlSeconds?: number;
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
  /** List `userId`'s paired compute nodes merged with live connection status. */
  readonly list: (
    userId: string,
  ) => Effect.Effect<ReadonlyArray<ComputeNode>, SealantPlatformError>;
  /** Inspect one paired compute node owned by `userId`. */
  readonly get: (
    userId: string,
    nodeId: string,
  ) => Effect.Effect<ComputeNode, SealantPlatformError>;
  /** Revoke one paired compute node owned by `userId` and sever its live WSS (close code 4001). */
  readonly revoke: (
    userId: string,
    nodeId: string,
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
        ...(input.organizationId === undefined ? {} : { organizationId: input.organizationId }),
        ...(input.ttlSeconds === undefined ? {} : { ttlSeconds: input.ttlSeconds }),
      };
      const created = yield* asUser(userId, () => nodes.pair(options));
      return yield* toComputeNodePairing(created);
    });

    const list = Effect.fn("SealantNodes.list")(function* (userId: string) {
      const wires = yield* asUser(userId, () => nodes.list());
      return yield* Effect.forEach(wires, toComputeNode);
    });

    const get = Effect.fn("SealantNodes.get")(function* (userId: string, nodeId: string) {
      const wire = yield* asUser(userId, () => nodes.get(nodeId));
      return yield* toComputeNode(wire);
    });

    const revoke = Effect.fn("SealantNodes.revoke")(function* (userId: string, nodeId: string) {
      const wire = yield* asUser(userId, () => nodes.revoke(nodeId));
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

    return SealantNodes.of({
      pair,
      list,
      get,
      revoke,
      listTunnels,
      getTunnel,
      rotateTunnelKeys,
      closeTunnel,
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
});
