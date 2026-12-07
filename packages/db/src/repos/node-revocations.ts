import type { OrganizationId } from "@mend/domain";
import { asc, eq, inArray, lte, sql } from "drizzle-orm";
import { Clock, Effect, Layer } from "effect";
import * as Context from "effect/Context";

import { MendDB } from "../client.ts";
import { nodeRevocations } from "../schema/workbench.ts";

/** Paired compute node revocations Mend still owes for one removed member (ADR 0030 Section 3). */
export interface NodeRevocation {
  /** This obligation; a later removal of the same member from this org owes under a new id. */
  readonly id: string;
  readonly userId: string;
  readonly organizationId: OrganizationId;
  /** When true, unscoped (`organizationId === null`) nodes must be revoked too. */
  readonly lastOrganization: boolean;
  /** The owner who removed them (or the member themselves when leaving). */
  readonly actorUserId: string;
  readonly requestedAt: Date;
  /** Attempts made and deferred so far. */
  readonly attempts: number;
  /** Matching nodes still active after the last attempt; null while they could not be read. */
  readonly outstanding: number | null;
  readonly lastError: string | null;
}

/**
 * Pending paired-node revocations. `MemberRevocationsRepo.beginRemoval` writes a row atomically
 * with the membership's deletion; the first attempt runs on removal and the worker's sweep retries
 * due rows until Sealant holds no matching active node for the removed member.
 */
export class NodeRevocationsRepo extends Context.Service<
  NodeRevocationsRepo,
  {
    /** Every row, oldest first: what Mend still owes. */
    readonly list: () => Effect.Effect<ReadonlyArray<NodeRevocation>>;
    /**
     * Take up to `limit` rows whose next attempt is due and hold each off for `leaseMs`, in one
     * statement (`FOR UPDATE SKIP LOCKED`), so two workers never attempt the same row at once.
     */
    readonly claimDue: (
      limit: number,
      leaseMs: number,
    ) => Effect.Effect<ReadonlyArray<NodeRevocation>>;
    /**
     * No matching node of theirs is active: obligation `id` is met. A newer obligation for the
     * same `(userId, organizationId)` has another id and is left alone.
     */
    readonly settle: (id: string) => Effect.Effect<void>;
    /** Some nodes are still active (or unread): try obligation `id` again after `retryInMs`. */
    readonly defer: (
      id: string,
      input: {
        readonly outstanding: number | null;
        readonly lastError: string;
        readonly retryInMs: number;
      },
    ) => Effect.Effect<void>;
  }
>()("@mend/db/repos/NodeRevocationsRepo") {
  static readonly layer: Layer.Layer<NodeRevocationsRepo, never, MendDB> = Layer.effect(
    NodeRevocationsRepo,
    Effect.gen(function* () {
      const db = yield* MendDB;

      const list = Effect.fnUntraced(function* () {
        const rows = yield* db
          .select()
          .from(nodeRevocations)
          .orderBy(asc(nodeRevocations.requestedAt))
          .pipe(Effect.orDie);
        return rows.map(toRevocation);
      });

      const claimDue = Effect.fnUntraced(function* (limit: number, leaseMs: number) {
        // Check with a read before issuing the UPDATE: when nothing is due (the common minute's
        // pass), an unconditional UPDATE would still look like a write to `quietWhenIdle`.
        const anyDue = yield* db
          .select({ id: nodeRevocations.id })
          .from(nodeRevocations)
          .where(lte(nodeRevocations.nextAttemptAt, sql`now()`))
          .limit(1)
          .pipe(Effect.orDie);
        if (anyDue.length === 0) return [];
        const due = db
          .select({ id: nodeRevocations.id })
          .from(nodeRevocations)
          .where(lte(nodeRevocations.nextAttemptAt, sql`now()`))
          .orderBy(asc(nodeRevocations.nextAttemptAt))
          .limit(limit)
          .for("update", { skipLocked: true });
        const rows = yield* db
          .update(nodeRevocations)
          .set({ nextAttemptAt: new Date((yield* Clock.currentTimeMillis) + leaseMs) })
          .where(inArray(nodeRevocations.id, due))
          .returning()
          .pipe(Effect.orDie);
        return rows.map(toRevocation);
      });

      const settle = Effect.fnUntraced(function* (id: string) {
        yield* db.delete(nodeRevocations).where(eq(nodeRevocations.id, id)).pipe(Effect.orDie);
      });

      const defer = Effect.fnUntraced(function* (
        id: string,
        input: {
          readonly outstanding: number | null;
          readonly lastError: string;
          readonly retryInMs: number;
        },
      ) {
        yield* db
          .update(nodeRevocations)
          .set({
            attempts: sql`${nodeRevocations.attempts} + 1`,
            outstanding: input.outstanding,
            lastError: input.lastError,
            nextAttemptAt: new Date((yield* Clock.currentTimeMillis) + input.retryInMs),
          })
          .where(eq(nodeRevocations.id, id))
          .pipe(Effect.orDie);
      });

      return { list, claimDue, settle, defer };
    }),
  );
}

const toRevocation = (row: typeof nodeRevocations.$inferSelect): NodeRevocation => ({
  id: row.id,
  userId: row.userId,
  organizationId: row.organizationId,
  lastOrganization: row.lastOrganization,
  actorUserId: row.actorUserId,
  requestedAt: row.requestedAt,
  attempts: row.attempts,
  outstanding: row.outstanding,
  lastError: row.lastError,
});
