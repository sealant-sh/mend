import { PgClient } from "@effect/sql-pg";
import type { Sha, WorktreeId } from "@mend/domain";
import { eq } from "drizzle-orm";
import { Effect, Layer, Option } from "effect";
import * as Context from "effect/Context";

import { MendDB } from "../../client.ts";
import {
  type CaptureGitFsck,
  type CaptureSummaryRow,
  captureSummaries,
} from "../../schema/workbench.ts";
import { SummaryRejectedError } from "../capture-store.ts";

/** A capture's change summary, posted or observed against the chain head, and its git fsck outcome. */
export interface CaptureSummariesRepoShape {
  /** Accept a posted change summary only against the chain head. */
  readonly acceptSummary: (
    worktreeId: WorktreeId,
    captureId: string,
    key: string,
  ) => Effect.Effect<void, SummaryRejectedError>;
  /**
   * Publish persisted immutable runner bytes only while this capture is the current head,
   * its Git section has not failed, the base still matches, and its summary remains claimed.
   * False means no key or state changed. This operation owns its short SQL transaction.
   */
  readonly publishObservedSummary: (input: {
    readonly worktreeId: WorktreeId;
    readonly captureId: string;
    readonly baseSha: Sha;
    readonly key: string;
  }) => Effect.Effect<boolean>;
  /** The posted summary row for a capture, if one was accepted. */
  readonly summaryOf: (captureId: string) => Effect.Effect<CaptureSummaryRow | null>;
  /**
   * Mend's own verification of a capture's git section (`index-pack --verify` plus a
   * connectivity walk of the refs it names): `verified`, `failed`, or `unverified` when the
   * check could not run. Pickup and reads prefer the newest `verified` capture (ADR-0002 16).
   */
  readonly setGitFsck: (captureId: string, outcome: CaptureGitFsck) => Effect.Effect<boolean>;
}

/** A capture's change summary, posted or observed against the chain head, and its git fsck outcome. */
export class CaptureSummariesRepo extends Context.Service<
  CaptureSummariesRepo,
  CaptureSummariesRepoShape
>()("@mend/db/repos/capture-store/CaptureSummariesRepo") {
  static readonly make: Effect.Effect<
    CaptureSummariesRepoShape,
    never,
    MendDB | PgClient.PgClient
  > = Effect.gen(function* () {
    const db = yield* MendDB;
    const sql = yield* PgClient.PgClient;
    const acceptSummary = Effect.fnUntraced(function* (
      worktreeId: WorktreeId,
      captureId: string,
      key: string,
    ) {
      const rows = yield* sql<{ readonly captureId: string }>`
        INSERT INTO capture_summaries (capture_id, worktree_id, key, state)
        SELECT ${captureId}, ${worktreeId}, ${key}, 'claimed'
          FROM worktree_chain
         WHERE worktree_id = ${worktreeId} AND head_capture = ${captureId}
        ON CONFLICT (capture_id) DO UPDATE
           SET key = EXCLUDED.key, state = 'claimed', updated_at = now()
        RETURNING capture_id`.pipe(Effect.orDie);
      if (rows.length === 0) return yield* new SummaryRejectedError({ worktreeId, captureId });
    });
    const publishObservedSummary = (
      input: Parameters<CaptureSummariesRepoShape["publishObservedSummary"]>[0],
    ) =>
      Effect.gen(function* () {
        if (Option.isSome(yield* Effect.serviceOption(sql.transactionService))) {
          return yield* Effect.die(new Error("summary publication requires its own transaction"));
        }
        return yield* sql.withTransaction(
          Effect.gen(function* () {
            // Subsequent statements must see changes committed while a row lock was waiting.
            yield* sql`SET TRANSACTION ISOLATION LEVEL READ COMMITTED`;
            // A removed project's summary waits for its Restore: its row is held so a removal
            // waits for this publication or refuses it.
            const [parent] = yield* sql<{ readonly removed: boolean }>`
                SELECT p.removed_at IS NOT NULL AS removed
                  FROM projects p JOIN worktrees w ON w.project_id = p.id
                 WHERE w.id = ${input.worktreeId} FOR SHARE OF p`;
            if (parent?.removed !== false) return false;
            // Parent first, without blocking the FK key-share locks register/accept need. Then
            // chain before capture, matching register and preventing a head change at publication.
            const lockedWorktrees =
              yield* sql`SELECT 1 FROM worktrees WHERE id = ${input.worktreeId} FOR NO KEY UPDATE`;
            if (lockedWorktrees.length === 0) return false;
            const chains =
              yield* sql`SELECT 1 FROM worktree_chain WHERE worktree_id = ${input.worktreeId} FOR UPDATE`;
            if (chains.length === 0) return false;
            const lockedCaptures = yield* sql`SELECT 1 FROM captures WHERE id = ${input.captureId}
            AND worktree_id = ${input.worktreeId} FOR SHARE`;
            if (lockedCaptures.length === 0) return false;
            const rows = yield* sql<{ readonly captureId: string }>`
            UPDATE capture_summaries s SET key = ${input.key}, state = 'observed', updated_at = now()
              FROM worktree_chain ch, captures c, worktrees w
             WHERE s.capture_id = ${input.captureId} AND s.worktree_id = ${input.worktreeId}
               AND s.state = 'claimed' AND ch.worktree_id = s.worktree_id
               AND ch.head_capture = s.capture_id AND c.id = s.capture_id
               AND ch.head_n = c.n
               AND c.worktree_id = s.worktree_id AND c.git_fsck <> 'failed'
               AND w.id = s.worktree_id AND w.base_sha = ${input.baseSha}
             RETURNING s.capture_id`;
            return rows.length > 0;
          }),
        );
      }).pipe(Effect.orDie);
    const setGitFsck = Effect.fnUntraced(function* (captureId: string, outcome: CaptureGitFsck) {
      const rows = yield* sql<{ readonly id: string }>`
        UPDATE captures SET git_fsck = ${outcome}
         WHERE id = ${captureId}
         RETURNING id`.pipe(Effect.orDie);
      return rows.length > 0;
    });
    const summaryOf = Effect.fnUntraced(function* (captureId: string) {
      const [row] = yield* db
        .select()
        .from(captureSummaries)
        .where(eq(captureSummaries.captureId, captureId))
        .limit(1)
        .pipe(Effect.orDie);
      return row ?? null;
    });
    return CaptureSummariesRepo.of({
      acceptSummary,
      publishObservedSummary,
      summaryOf,
      setGitFsck,
    });
  });
  static readonly layer: Layer.Layer<CaptureSummariesRepo, never, MendDB | PgClient.PgClient> =
    Layer.effect(this, this.make);
}
