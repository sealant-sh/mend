import { AuditEventsRepo, type NodeRevocation, NodeRevocationsRepo } from "@mend/db";
import { SealantNodes } from "@mend/sealant";
import { Duration, Effect, Layer, Result } from "effect";
import * as Context from "effect/Context";

/** What one attempt at a removed member's paired compute nodes came to. */
export interface NodeRevocationOutcome {
  /** Nodes confirmed revoked by this attempt. */
  readonly revoked: number;
  /** Matching nodes still active after it; null when Sealant could not list them. */
  readonly outstanding: number | null;
}

/** How long the remover's own first attempt holds the row off the worker sweep. */
export const NODE_REVOCATION_LEASE = Duration.minutes(2);
/**
 * How long a member removal waits on its first node-revocation attempt before it answers. Past it
 * the attempt stops, confirmed revocations stay revoked, and the sweep takes the rest once the
 * lease expires. A reference so tests can shorten it.
 */
export const NodeFirstAttemptLimit: Context.Reference<Duration.Duration> =
  Context.Reference<Duration.Duration>("@mend/api-server/NodeFirstAttemptLimit", {
    defaultValue: () => Duration.seconds(15),
  });
/** How often the worker looks for due paired-node revocations. */
export const NODE_REVOCATION_SWEEP_INTERVAL = Duration.minutes(1);
const RETRY_FLOOR_MS = 30_000;
const RETRY_CEILING_MS = 30 * 60_000;

/** 30 s, doubling per failed attempt, at most 30 minutes: Mend keeps trying until done. */
export const nodeRevocationRetryMs = (attempts: number): number =>
  Math.min(RETRY_CEILING_MS, RETRY_FLOOR_MS * 2 ** Math.min(attempts, 16));

/**
 * Durably revoking a removed member's paired compute nodes (`ADR 0030 Section 3`). Membership
 * deletion writes an obligation row (`node_revocations`) inside the same transaction; each attempt
 * revokes every matching active node past individual platform failures, records `node.revoked` in
 * the audit log for each confirmed revocation, and either settles the row or defers it for the
 * worker's sweep. Defects are never swallowed.
 */
export class NodeRevoker extends Context.Service<
  NodeRevoker,
  {
    readonly attempt: (owed: NodeRevocation) => Effect.Effect<NodeRevocationOutcome>;
    /** One pass over due rows. */
    readonly sweep: () => Effect.Effect<
      ReadonlyArray<{ readonly userId: string; readonly outcome: NodeRevocationOutcome }>
    >;
  }
>()("@mend/api-server/NodeRevoker") {
  static readonly layer: Layer.Layer<
    NodeRevoker,
    never,
    AuditEventsRepo | SealantNodes | NodeRevocationsRepo
  > = Layer.effect(
    NodeRevoker,
    Effect.gen(function* () {
      const audit = yield* AuditEventsRepo;
      const sealantNodes = yield* SealantNodes;
      const revocations = yield* NodeRevocationsRepo;

      const attempt = Effect.fn("NodeRevoker.attempt")(function* (owed: NodeRevocation) {
        const retryInMs = nodeRevocationRetryMs(owed.attempts);
        const listed = yield* sealantNodes.list(owed.userId).pipe(Effect.result);
        if (Result.isFailure(listed)) {
          yield* revocations.defer(owed.id, {
            outstanding: null,
            lastError: listed.failure.message,
            retryInMs,
          });
          return { revoked: 0, outstanding: null };
        }
        let revokedCount = 0;
        let lastError: string | null = null;
        let outstanding = 0;
        // One node's platform failure never stops the rest: each matching node is revoked on its own.
        for (const node of listed.success) {
          if (node.revokedAt !== null) continue;
          const matchesScope =
            node.organizationId === owed.organizationId ||
            (owed.lastOrganization && node.organizationId === null);
          if (!matchesScope) continue;
          const revoked = yield* sealantNodes.revoke(owed.userId, node.id).pipe(Effect.result);
          if (Result.isFailure(revoked)) {
            outstanding += 1;
            lastError = revoked.failure.message;
            continue;
          }
          revokedCount += 1;
          yield* audit.record({
            organizationId: owed.organizationId,
            actorUserId: owed.actorUserId,
            action: "node.revoked",
            subjectType: "compute_node",
            subjectId: revoked.success.node.id,
            data: {
              name: revoked.success.node.name,
              disconnected: revoked.success.disconnected,
              memberRemoved: true,
              attempt: owed.attempts + 1,
            },
          });
        }
        if (lastError === null) {
          yield* revocations.settle(owed.id);
        } else {
          yield* revocations.defer(owed.id, { outstanding, lastError, retryInMs });
        }
        return { revoked: revokedCount, outstanding };
      });

      const sweep = Effect.fn("NodeRevoker.sweep")(function* () {
        const due = yield* revocations.claimDue(20, Duration.toMillis(NODE_REVOCATION_LEASE));
        const done: Array<{ readonly userId: string; readonly outcome: NodeRevocationOutcome }> =
          [];
        for (const owed of due) {
          const outcome = yield* attempt(owed);
          if (outcome.outstanding !== 0) {
            yield* Effect.logWarning(
              "node revocation: paired compute nodes still active, retrying later",
            ).pipe(
              Effect.annotateLogs({
                organizationId: owed.organizationId,
                userId: owed.userId,
                outstanding: outcome.outstanding ?? "unread",
                attempts: owed.attempts + 1,
              }),
            );
          }
          done.push({ userId: owed.userId, outcome });
        }
        return done;
      });

      return { attempt, sweep };
    }),
  );
}
