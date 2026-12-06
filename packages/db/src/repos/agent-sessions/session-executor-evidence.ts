import { PgClient } from "@effect/sql-pg";
import { and, eq, lt, ne, or, sql } from "drizzle-orm";
import { DateTime, Effect, Layer } from "effect";
import * as Context from "effect/Context";

import { MendDB } from "../../client.ts";
import { failTransientStorage, type StorageUnavailable } from "../../errors.ts";
import {
  agentSessions,
  executorCaptureEvidence,
  executorEvidenceFences,
} from "../../schema/workbench.ts";
import {
  type ExecutorCaptureAnswer,
  type ExecutorCaptureEvidence,
  type ExecutorReading,
} from "../agent-sessions.ts";
import {
  evidenceOfRow,
  mergedEvidence,
  notifyIn,
  overdueColumns,
  unsavedColumns,
} from "./internal.ts";

/** The evidence an executor's reading leaves on its session, the fences that hold it back, and the reading's publication. */
export interface SessionExecutorEvidenceRepoShape {
  /**
   * An answer the executor in `workspaceId` gave, whoever asked, added to that executor's
   * evidence (0086): a completed final flush, or unsaved work, each kept unless the executor
   * made it before the kept one (0087); every answer moves the version. Answers the new
   * version.
   */
  readonly recordExecutorEvidence: (
    workspaceId: string,
    answer: ExecutorCaptureAnswer,
  ) => Effect.Effect<number>;
  /** Everything the executor in `workspaceId` answered that Mend kept, or null. */
  readonly executorEvidenceOf: (
    workspaceId: string,
  ) => Effect.Effect<ExecutorCaptureEvidence | null>;
  /**
   * An answer is about to be asked of the executor in `workspaceId` (0088, review 2026-09-28
   * (7) #3): its fence, durable before the ask. Answers the ticket. Storage that is briefly
   * unreachable fails typed, for a caller that asks nothing then; any other failure is a defect.
   */
  readonly openEvidenceFence: (
    workspaceId: string,
    holder: string,
  ) => Effect.Effect<number, StorageUnavailable>;
  /**
   * The ask came back without publishing: `unanswered` (nothing arrived) deletes the fence;
   * `unpublished` (an answer arrived and its publication failed) keeps it until an answer
   * asked after it is published. Storage that is briefly unreachable fails typed, as above.
   */
  readonly closeEvidenceFence: (
    ticket: number,
    outcome: "unanswered" | "unpublished",
  ) => Effect.Effect<void, StorageUnavailable>;
  /** Whether any answer of the executor in `workspaceId` is asked and not yet published. */
  readonly evidenceFenced: (workspaceId: string) => Effect.Effect<boolean>;
  /**
   * Publish one answer (`ExecutorReading`) in one transaction; answers the executor's new
   * evidence version. Clears its own fence, and every earlier one that is unpublished or held
   * by another engine process (one that is gone, or whose answer this one supersedes).
   */
  readonly publishExecutorReading: (reading: ExecutorReading) => Effect.Effect<number>;
}

/** The evidence an executor's reading leaves on its session, the fences that hold it back, and the reading's publication. */
export class SessionExecutorEvidenceRepo extends Context.Service<
  SessionExecutorEvidenceRepo,
  SessionExecutorEvidenceRepoShape
>()("@mend/db/repos/agent-sessions/SessionExecutorEvidenceRepo") {
  static readonly make: Effect.Effect<
    SessionExecutorEvidenceRepoShape,
    never,
    MendDB | PgClient.PgClient
  > = Effect.gen(function* () {
    const db = yield* MendDB;
    const pg = yield* PgClient.PgClient;
    const notify = notifyIn(db, pg);
    const recordExecutorEvidence = Effect.fnUntraced(function* (
      workspaceId: string,
      answer: ExecutorCaptureAnswer,
    ) {
      const t = executorCaptureEvidence;
      // A compare-and-set on the version: the kept answers are weighed against the new one in
      // the executor's own order (`captureAnswerReplaces`), and a writer that lost the race
      // weighs again against what won it.
      while (true) {
        const kept = yield* executorEvidenceOf(workspaceId);
        const { saved, unsaved } = mergedEvidence(kept, answer);
        const columns = {
          launchId: answer.launchId ?? kept?.launchId ?? null,
          savedAt: saved?.at ?? null,
          savedN: saved?.n ?? null,
          savedEpoch: saved?.epoch ?? null,
          savedPosition: saved?.position ?? null,
          ...unsavedColumns(unsaved),
          updatedAt: yield* DateTime.nowAsDate,
        };
        if (kept === null) {
          const inserted = yield* db
            .insert(t)
            .values({ workspaceId, worktreeId: answer.worktreeId, ...columns, version: 1 })
            .onConflictDoNothing({ target: t.workspaceId })
            .returning({ version: t.version })
            .pipe(Effect.orDie);
          if (inserted[0] !== undefined) return inserted[0].version;
          continue;
        }
        const updated = yield* db
          .update(t)
          .set({ ...columns, version: kept.version + 1 })
          .where(and(eq(t.workspaceId, workspaceId), eq(t.version, kept.version)))
          .returning({ version: t.version })
          .pipe(Effect.orDie);
        if (updated[0] !== undefined) return updated[0].version;
      }
    });
    const executorEvidenceOf = Effect.fnUntraced(function* (workspaceId: string) {
      const [row] = yield* db
        .select()
        .from(executorCaptureEvidence)
        .where(eq(executorCaptureEvidence.workspaceId, workspaceId))
        .limit(1)
        .pipe(Effect.orDie);
      return row === undefined ? null : evidenceOfRow(workspaceId, row);
    });
    const openEvidenceFence = Effect.fnUntraced(function* (workspaceId: string, holder: string) {
      const [row] = yield* db
        .insert(executorEvidenceFences)
        .values({ workspaceId, holder })
        .returning({ ticket: executorEvidenceFences.ticket })
        .pipe(failTransientStorage("openEvidenceFence"));
      if (row === undefined)
        return yield* Effect.die(new Error("evidence fence insert returned no row"));
      return row.ticket;
    });
    const closeEvidenceFence = Effect.fnUntraced(function* (
      ticket: number,
      outcome: "unanswered" | "unpublished",
    ) {
      if (outcome === "unanswered") {
        yield* db
          .delete(executorEvidenceFences)
          .where(eq(executorEvidenceFences.ticket, ticket))
          .pipe(failTransientStorage("closeEvidenceFence"));
        return;
      }
      yield* db
        .update(executorEvidenceFences)
        .set({ unpublished: true })
        .where(eq(executorEvidenceFences.ticket, ticket))
        .pipe(failTransientStorage("closeEvidenceFence"));
    });
    const evidenceFenced = Effect.fnUntraced(function* (workspaceId: string) {
      const rows = yield* db
        .select({ ticket: executorEvidenceFences.ticket })
        .from(executorEvidenceFences)
        .where(eq(executorEvidenceFences.workspaceId, workspaceId))
        .limit(1)
        .pipe(Effect.orDie);
      return rows.length > 0;
    });
    const publishExecutorReading = Effect.fnUntraced(function* (reading: ExecutorReading) {
      const { observation, answer, workspaceId } = reading;
      const t = executorCaptureEvidence;
      const version = yield* db
        .transaction((tx) =>
          Effect.gen(function* () {
            yield* tx
              .update(agentSessions)
              .set({
                capturePending: observation.pending,
                capturePendingBytes: observation.pendingBytes,
                captureRefused: observation.refused,
                captureRegisteredAt: observation.registeredAt,
                captureObservedAt: observation.observedAt,
                captureObservedPosition: reading.position,
                ...(observation.incompleteReason === undefined
                  ? {}
                  : { captureIncompleteReason: observation.incompleteReason }),
                ...(observation.incompleteDetail === undefined
                  ? {}
                  : { captureIncompleteDetail: observation.incompleteDetail }),
                ...(observation.failing === undefined
                  ? {}
                  : observation.failing === null
                    ? { captureFailingSince: null, captureFailingError: null }
                    : {
                        captureFailingSince: sql`COALESCE(${agentSessions.captureFailingSince}, ${observation.failing.since})`,
                        captureFailingError: observation.failing.error,
                      }),
                ...overdueColumns(observation),
                ...(reading.saved === null
                  ? {}
                  : {
                      captureSavedWorkspaceId: reading.saved.workspaceId,
                      captureSavedAt: reading.saved.at,
                      captureSavedN: reading.saved.n,
                      captureSavedEpoch: reading.saved.epoch,
                    }),
                ...(reading.unsaved === null
                  ? {}
                  : {
                      captureUnsavedWorkspaceId: reading.unsaved.workspaceId,
                      captureUnsavedAt: reading.unsaved.at,
                      captureUnsavedDetail: reading.unsaved.words,
                    }),
              })
              .where(eq(agentSessions.id, reading.sessionId));
            // The executor's row, locked for the rest of the transaction: the answer is
            // weighed against what it keeps as it is now, and the version moves once.
            yield* tx
              .insert(t)
              .values({ workspaceId, worktreeId: answer.worktreeId, version: 0 })
              .onConflictDoNothing({ target: t.workspaceId });
            const [row] = yield* tx
              .select()
              .from(t)
              .where(eq(t.workspaceId, workspaceId))
              .limit(1)
              .for("update");
            const kept = row === undefined ? null : evidenceOfRow(workspaceId, row);
            const { saved, unsaved } = mergedEvidence(kept, answer);
            const [updated] = yield* tx
              .update(t)
              .set({
                launchId: answer.launchId ?? kept?.launchId ?? null,
                savedAt: saved?.at ?? null,
                savedN: saved?.n ?? null,
                savedEpoch: saved?.epoch ?? null,
                savedPosition: saved?.position ?? null,
                ...unsavedColumns(unsaved),
                updatedAt: yield* DateTime.nowAsDate,
                version: sql`${t.version} + 1`,
              })
              .where(eq(t.workspaceId, workspaceId))
              .returning({ version: t.version });
            // Its own fence, and every earlier one of this executor whose answer arrived
            // unpublished or whose engine process is another (gone, or superseded by this
            // answer, asked after it): the evidence now holds an answer asked after them.
            yield* tx
              .delete(executorEvidenceFences)
              .where(
                or(
                  eq(executorEvidenceFences.ticket, reading.fence.ticket),
                  and(
                    eq(executorEvidenceFences.workspaceId, workspaceId),
                    lt(executorEvidenceFences.ticket, reading.fence.ticket),
                    or(
                      eq(executorEvidenceFences.unpublished, true),
                      ne(executorEvidenceFences.holder, reading.fence.holder),
                    ),
                  ),
                ),
              );
            return updated?.version ?? 0;
          }),
        )
        .pipe(Effect.orDie);
      yield* notify(reading.sessionId);
      return version;
    });
    return SessionExecutorEvidenceRepo.of({
      recordExecutorEvidence,
      executorEvidenceOf,
      openEvidenceFence,
      closeEvidenceFence,
      evidenceFenced,
      publishExecutorReading,
    });
  });
  static readonly layer: Layer.Layer<
    SessionExecutorEvidenceRepo,
    never,
    MendDB | PgClient.PgClient
  > = Layer.effect(this, this.make);
}
