import type { OrganizationId } from "@mend/domain";
import { asc, eq, inArray, lte, sql } from "drizzle-orm";
import { Clock, Effect, Layer } from "effect";
import * as Context from "effect/Context";

import { MendDB } from "../client.ts";
import { sshKeyRevocations } from "../schema/workbench.ts";

/** The workspace SSH keys Mend still owes one removed member (docs/WORKSPACE-SSH.md). */
export interface SshKeyRevocation {
  /** This obligation; a later removal of the same account owes under a new id. */
  readonly id: string;
  readonly userId: string;
  readonly organizationId: OrganizationId;
  /** The owner who removed them. */
  readonly actorUserId: string;
  readonly requestedAt: Date;
  /** Attempts made and deferred so far. */
  readonly attempts: number;
  /** Keys still active after the last attempt; null while they could not be read. */
  readonly outstanding: number | null;
  readonly lastError: string | null;
}

/**
 * Pending revocations. `OrganizationMembersRepo.removeMember` writes a row with the membership's
 * deletion; the worker's sweep claims due rows, archives the person's keys, and settles a row once
 * the platform holds none of theirs active.
 */
export class SshKeyRevocationsRepo extends Context.Service<
  SshKeyRevocationsRepo,
  {
    /** Every row, oldest first: what Mend still owes. */
    readonly list: () => Effect.Effect<ReadonlyArray<SshKeyRevocation>>;
    /**
     * Take up to `limit` rows whose next attempt is due and hold each off for `leaseMs`, in one
     * statement (`FOR UPDATE SKIP LOCKED`), so two workers never attempt the same person at once.
     */
    readonly claimDue: (
      limit: number,
      leaseMs: number,
    ) => Effect.Effect<ReadonlyArray<SshKeyRevocation>>;
    /**
     * No key of theirs is active: the obligation `id` is met. A newer obligation for the same
     * account has another id and is left alone.
     */
    readonly settle: (id: string) => Effect.Effect<void>;
    /** Some keys are still active (or unread): try obligation `id` again after `retryInMs`. */
    readonly defer: (
      id: string,
      input: {
        readonly outstanding: number | null;
        readonly lastError: string;
        readonly retryInMs: number;
      },
    ) => Effect.Effect<void>;
  }
>()("@mend/db/repos/SshKeyRevocationsRepo") {
  static readonly layer: Layer.Layer<SshKeyRevocationsRepo, never, MendDB> = Layer.effect(
    SshKeyRevocationsRepo,
    Effect.gen(function* () {
      const db = yield* MendDB;

      const list = Effect.fnUntraced(function* () {
        const rows = yield* db
          .select()
          .from(sshKeyRevocations)
          .orderBy(asc(sshKeyRevocations.requestedAt))
          .pipe(Effect.orDie);
        return rows.map(toRevocation);
      });

      const claimDue = Effect.fnUntraced(function* (limit: number, leaseMs: number) {
        // Check with a read before issuing the UPDATE: when nothing is due (the common minute's
        // pass), an unconditional UPDATE would still look like a write to `quietWhenIdle` and
        // export an idle trace every minute.
        const anyDue = yield* db
          .select({ userId: sshKeyRevocations.userId })
          .from(sshKeyRevocations)
          .where(lte(sshKeyRevocations.nextAttemptAt, sql`now()`))
          .limit(1)
          .pipe(Effect.orDie);
        if (anyDue.length === 0) return [];
        const due = db
          .select({ userId: sshKeyRevocations.userId })
          .from(sshKeyRevocations)
          .where(lte(sshKeyRevocations.nextAttemptAt, sql`now()`))
          .orderBy(asc(sshKeyRevocations.nextAttemptAt))
          .limit(limit)
          .for("update", { skipLocked: true });
        const rows = yield* db
          .update(sshKeyRevocations)
          .set({ nextAttemptAt: new Date((yield* Clock.currentTimeMillis) + leaseMs) })
          .where(inArray(sshKeyRevocations.userId, due))
          .returning()
          .pipe(Effect.orDie);
        return rows.map(toRevocation);
      });

      const settle = Effect.fnUntraced(function* (id: string) {
        yield* db.delete(sshKeyRevocations).where(eq(sshKeyRevocations.id, id)).pipe(Effect.orDie);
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
          .update(sshKeyRevocations)
          .set({
            attempts: sql`${sshKeyRevocations.attempts} + 1`,
            outstanding: input.outstanding,
            lastError: input.lastError,
            nextAttemptAt: new Date((yield* Clock.currentTimeMillis) + input.retryInMs),
          })
          .where(eq(sshKeyRevocations.id, id))
          .pipe(Effect.orDie);
      });

      return { list, claimDue, settle, defer };
    }),
  );
}

const toRevocation = (row: typeof sshKeyRevocations.$inferSelect): SshKeyRevocation => ({
  id: row.id,
  userId: row.userId,
  organizationId: row.organizationId,
  actorUserId: row.actorUserId,
  requestedAt: row.requestedAt,
  attempts: row.attempts,
  outstanding: row.outstanding,
  lastError: row.lastError,
});
