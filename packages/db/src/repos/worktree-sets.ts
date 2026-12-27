import { PgClient } from "@effect/sql-pg";
import type { WorktreeId, WorktreeSetId } from "@mend/domain";
import { WorktreeAccessPolicyPin, WorktreeSet } from "@mend/domain/workbench";
import { eq } from "drizzle-orm";
import { DateTime, Effect, Layer, Schema } from "effect";
import * as Context from "effect/Context";

import { MendDB } from "../client.ts";
import { notifyEvent } from "../events.ts";
import { worktreeSets, worktrees } from "../schema/workbench.ts";

export interface WorktreeSetsShape {
  /** The set a worktree belongs to; null once the worktree is gone. */
  readonly ofWorktree: (id: WorktreeId) => Effect.Effect<WorktreeSet | null>;
  /**
   * "Apply updated policy": re-pin the set, and every worktree in it, to new rules. Revocations
   * still apply on top; nothing here widens what a revocation took away.
   */
  readonly setAccessPolicy: (
    id: WorktreeSetId,
    pin: WorktreeAccessPolicyPin,
  ) => Effect.Effect<void>;
}

/** What a worktree's checkouts share (docs/adr/0032). A set is made and removed with its worktrees. */
export class WorktreeSets extends Context.Service<WorktreeSets, WorktreeSetsShape>()(
  "@mend/db/repos/WorktreeSets",
) {
  static readonly make: Effect.Effect<WorktreeSetsShape, never, MendDB | PgClient.PgClient> =
    Effect.gen(function* () {
      const db = yield* MendDB;
      const pg = yield* PgClient.PgClient;

      const ofWorktree = Effect.fnUntraced(function* (id: WorktreeId) {
        const [row] = yield* db
          .select({ set: worktreeSets })
          .from(worktreeSets)
          .innerJoin(worktrees, eq(worktrees.setId, worktreeSets.id))
          .where(eq(worktrees.id, id))
          .limit(1)
          .pipe(Effect.orDie);
        return row === undefined ? null : toWorktreeSet(row.set);
      });

      const setAccessPolicy = Effect.fnUntraced(function* (
        id: WorktreeSetId,
        pin: WorktreeAccessPolicyPin,
      ) {
        const change = { accessPolicy: encodePin(pin), updatedAt: yield* DateTime.nowAsDate };
        yield* pg
          .withTransaction(
            Effect.gen(function* () {
              // Worktrees before their set, the order every trigger that writes both locks them in.
              const members = yield* db
                .update(worktrees)
                .set(change)
                .where(eq(worktrees.setId, id))
                .returning({
                  id: worktrees.id,
                  projectId: worktrees.projectId,
                  repositoryId: worktrees.repositoryId,
                });
              yield* db.update(worktreeSets).set(change).where(eq(worktreeSets.id, id));
              for (const member of members.filter((row) => row.repositoryId !== null))
                yield* notifyEvent(pg, {
                  type: "worktree",
                  worktreeId: member.id,
                  projectId: member.projectId,
                });
            }),
          )
          .pipe(Effect.orDie);
      });

      return WorktreeSets.of({ ofWorktree, setAccessPolicy });
    });

  static readonly layer: Layer.Layer<WorktreeSets, never, MendDB | PgClient.PgClient> =
    Layer.effect(this, this.make);
}

const decodePin = Schema.decodeUnknownSync(WorktreeAccessPolicyPin);
const encodePin = Schema.encodeSync(WorktreeAccessPolicyPin);

const toWorktreeSet = (row: typeof worktreeSets.$inferSelect): WorktreeSet =>
  new WorktreeSet({
    id: row.id,
    projectId: row.projectId,
    name: row.name,
    accessPolicy: row.accessPolicy === null ? null : decodePin(row.accessPolicy),
    changeOwnerUserId: row.changeOwnerUserId,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  });
