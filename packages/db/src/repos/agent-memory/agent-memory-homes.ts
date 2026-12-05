import type { WorktreeId } from "@mend/domain";
import { and, eq, isNull, sql } from "drizzle-orm";
import { DateTime, Effect, Layer } from "effect";
import * as Context from "effect/Context";

import { MendDB } from "../../client.ts";
import { agentMemoryHomes } from "../../schema/workbench.ts";
import { type AgentMemoryHome, type AgentMemoryHomes } from "../agent-memory.ts";

/** Whose memory a worktree's capture-mode home holds: the settled home and the last launch's pending hand-over. */
export interface AgentMemoryHomesRepoShape {
  /**
   * Whose memory a worktree's capture-mode home holds: settled, and the last launch's hand-over
   * pending; null when no launch recorded one.
   */
  readonly homeOf: (worktreeId: WorktreeId) => Effect.Effect<AgentMemoryHomes | null>;
  /**
   * The hand-over of the executor launched under `epoch`: pending, at a chain position not known
   * yet (`notePendingHomePosition`).
   */
  readonly recordPendingHome: (
    worktreeId: WorktreeId,
    home: AgentMemoryHome,
    epoch: number,
  ) => Effect.Effect<void>;
  /**
   * The chain position a caught-up flush of the pending executor (`workspaceId`, under `epoch`)
   * reached after the hand-over: the record settles on a capture of that epoch at `n` or later.
   * Only the first one counts.
   */
  readonly notePendingHomePosition: (
    worktreeId: WorktreeId,
    workspaceId: string,
    epoch: number,
    n: number,
  ) => Effect.Effect<void>;
  /**
   * A capture of `epoch` at the pending position or later is on the chain: the hand-over pending
   * under it is the home now.
   */
  readonly settleHome: (worktreeId: WorktreeId, epoch: number) => Effect.Effect<void>;
}

/** Whose memory a worktree's capture-mode home holds: the settled home and the last launch's pending hand-over. */
export class AgentMemoryHomesRepo extends Context.Service<
  AgentMemoryHomesRepo,
  AgentMemoryHomesRepoShape
>()("@mend/db/repos/agent-memory/AgentMemoryHomesRepo") {
  static readonly make: Effect.Effect<AgentMemoryHomesRepoShape, never, MendDB> = Effect.gen(
    function* () {
      const db = yield* MendDB;
      const homeOf = Effect.fnUntraced(function* (worktreeId: WorktreeId) {
        const [row] = yield* db
          .select()
          .from(agentMemoryHomes)
          .where(eq(agentMemoryHomes.worktreeId, worktreeId))
          .limit(1)
          .pipe(Effect.orDie);
        if (row === undefined) return null;
        return {
          settled:
            row.workspaceId === null
              ? null
              : { userId: row.userId, sessionId: row.sessionId, workspaceId: row.workspaceId },
          pending:
            row.pendingWorkspaceId === null || row.pendingEpoch === null
              ? null
              : {
                  userId: row.pendingUserId,
                  sessionId: row.pendingSessionId,
                  workspaceId: row.pendingWorkspaceId,
                  epoch: row.pendingEpoch,
                  n: row.pendingN,
                },
        };
      });
      const recordPendingHome = Effect.fnUntraced(function* (
        worktreeId: WorktreeId,
        home: AgentMemoryHome,
        epoch: number,
      ) {
        const pending = {
          pendingUserId: home.userId,
          pendingSessionId: home.sessionId,
          pendingWorkspaceId: home.workspaceId,
          pendingEpoch: epoch,
          pendingN: null,
          updatedAt: yield* DateTime.nowAsDate,
        };
        yield* db
          .insert(agentMemoryHomes)
          .values({ worktreeId, ...pending })
          .onConflictDoUpdate({ target: agentMemoryHomes.worktreeId, set: pending })
          .pipe(Effect.orDie);
      });
      const notePendingHomePosition = Effect.fnUntraced(function* (
        worktreeId: WorktreeId,
        workspaceId: string,
        epoch: number,
        n: number,
      ) {
        yield* db
          .update(agentMemoryHomes)
          .set({ pendingN: n, updatedAt: yield* DateTime.nowAsDate })
          .where(
            and(
              eq(agentMemoryHomes.worktreeId, worktreeId),
              eq(agentMemoryHomes.pendingWorkspaceId, workspaceId),
              eq(agentMemoryHomes.pendingEpoch, epoch),
              isNull(agentMemoryHomes.pendingN),
            ),
          )
          .pipe(Effect.orDie);
      });
      const settleHome = Effect.fnUntraced(function* (worktreeId: WorktreeId, epoch: number) {
        yield* db
          .update(agentMemoryHomes)
          .set({
            userId: sql`${agentMemoryHomes.pendingUserId}`,
            sessionId: sql`${agentMemoryHomes.pendingSessionId}`,
            workspaceId: sql`${agentMemoryHomes.pendingWorkspaceId}`,
            pendingUserId: null,
            pendingSessionId: null,
            pendingWorkspaceId: null,
            pendingEpoch: null,
            pendingN: null,
            updatedAt: yield* DateTime.nowAsDate,
          })
          .where(
            and(
              eq(agentMemoryHomes.worktreeId, worktreeId),
              eq(agentMemoryHomes.pendingEpoch, epoch),
            ),
          )
          .pipe(Effect.orDie);
      });
      return AgentMemoryHomesRepo.of({
        homeOf,
        recordPendingHome,
        notePendingHomePosition,
        settleHome,
      });
    },
  );
  static readonly layer: Layer.Layer<AgentMemoryHomesRepo, never, MendDB> = Layer.effect(
    this,
    this.make,
  );
}
