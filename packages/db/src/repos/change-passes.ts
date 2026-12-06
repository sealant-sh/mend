import { PgClient } from "@effect/sql-pg";
import { type ChangeId } from "@mend/domain";
import {
  ChangePass,
  REVIEW_PASS_TIMEOUT_DETAIL,
  REVIEW_PASS_TIMEOUT_MS,
  type PassKind,
} from "@mend/domain/workbench";
import { and, asc, eq, inArray, lte } from "drizzle-orm";
import { DateTime, Effect, Layer, Schema } from "effect";
import * as Context from "effect/Context";

import { MendDB } from "../client.ts";
import { notifyEvent } from "../events.ts";
import { changePasses, changeReviewPreps, worktreeChanges } from "../schema/workbench.ts";
import { ignoreDeletedChange } from "./deleted-change.ts";
import { escapePostgresText } from "./postgres-values.ts";

const decodePass = Schema.decodeUnknownEffect(Schema.Struct(ChangePass.fields));

/**
 * Machine-pass outcomes over a change (tour · read · suggest): begin marks a
 * run, complete/fail replace it with what happened. Every write notifies the
 * change's SSE pointer, so the review page re-reads instead of guessing —
 * this table is what lets it say "the pass ran and drafted nothing" rather
 * than showing the same silence as "never ran".
 */
export class ChangePassesRepo extends Context.Service<
  ChangePassesRepo,
  {
    /**
     * Mark a pass queued, before its job is enqueued. A pass already queued or running keeps its
     * row: the job that will run it (or runs it) writes what happens next.
     */
    readonly queue: (changeId: ChangeId, kind: PassKind) => Effect.Effect<void>;
    /** False when the change was deleted before this job started. */
    readonly begin: (changeId: ChangeId, kind: PassKind) => Effect.Effect<boolean>;
    /** Findings: how many the pass drafted; null where the kind has no count (the tour). */
    readonly complete: (
      changeId: ChangeId,
      kind: PassKind,
      findings: number | null,
    ) => Effect.Effect<void>;
    readonly fail: (changeId: ChangeId, kind: PassKind, detail: string) => Effect.Effect<void>;
    /** Read outcomes, first failing abandoned running passes whose deadline has elapsed. */
    readonly listForChange: (changeId: ChangeId) => Effect.Effect<ReadonlyArray<ChangePass>>;
    /** The digest of the diff review prep last queued this pass for; null before the first. */
    readonly preparedDigest: (changeId: ChangeId, kind: PassKind) => Effect.Effect<string | null>;
    /**
     * Record that review prep queued this pass for this diff, once a job is queued to read it.
     * Only the last digest per pass is kept, so a diff that comes back is prepared again.
     */
    readonly recordPrep: (
      changeId: ChangeId,
      kind: PassKind,
      diffDigest: string,
    ) => Effect.Effect<void>;
  }
>()("@mend/db/repos/ChangePassesRepo") {
  static readonly layer: Layer.Layer<ChangePassesRepo, never, MendDB | PgClient.PgClient> =
    Layer.effect(
      ChangePassesRepo,
      Effect.gen(function* () {
        const db = yield* MendDB;
        const sql = yield* PgClient.PgClient;

        const notify = Effect.fnUntraced(function* (changeId: ChangeId) {
          const [row] = yield* db
            .select({
              sessionId: worktreeChanges.sessionId,
              worktreeId: worktreeChanges.worktreeId,
              projectId: worktreeChanges.projectId,
            })
            .from(worktreeChanges)
            .where(eq(worktreeChanges.id, changeId))
            .limit(1)
            .pipe(Effect.orDie);
          // A change no session ever inhabited has no one listening on the legacy key.
          if (row === undefined || row.sessionId === null) return;
          yield* notifyEvent(sql, {
            type: "session-change",
            changeId,
            worktreeId: row.worktreeId,
            sessionId: row.sessionId,
            projectId: row.projectId,
          });
        });

        const queue = Effect.fnUntraced(function* (changeId: ChangeId, kind: PassKind) {
          yield* db
            .insert(changePasses)
            .values({ changeId, kind, status: "queued", detail: null, findings: null })
            .onConflictDoUpdate({
              target: [changePasses.changeId, changePasses.kind],
              set: {
                status: "queued",
                detail: null,
                findings: null,
                startedAt: yield* DateTime.nowAsDate,
                finishedAt: null,
              },
              setWhere: inArray(changePasses.status, ["completed", "failed"]),
            })
            .pipe(ignoreDeletedChange(db, changeId), Effect.orDie);
          yield* notify(changeId);
        });

        const begin = Effect.fnUntraced(function* (changeId: ChangeId, kind: PassKind) {
          const written = yield* db
            .insert(changePasses)
            .values({ changeId, kind, status: "running", detail: null, findings: null })
            .onConflictDoUpdate({
              target: [changePasses.changeId, changePasses.kind],
              set: {
                status: "running",
                detail: null,
                findings: null,
                startedAt: yield* DateTime.nowAsDate,
                finishedAt: null,
              },
            })
            .returning({ changeId: changePasses.changeId })
            .pipe(ignoreDeletedChange(db, changeId), Effect.orDie);
          if (written === undefined) return false;
          yield* notify(changeId);
          return true;
        });

        const complete = Effect.fnUntraced(function* (
          changeId: ChangeId,
          kind: PassKind,
          findings: number | null,
        ) {
          yield* db
            .update(changePasses)
            .set({
              status: "completed",
              findings,
              detail: null,
              finishedAt: yield* DateTime.nowAsDate,
            })
            .where(and(eq(changePasses.changeId, changeId), eq(changePasses.kind, kind)))
            .pipe(Effect.orDie);
          yield* notify(changeId);
        });

        const fail = Effect.fnUntraced(function* (
          changeId: ChangeId,
          kind: PassKind,
          detail: string,
        ) {
          yield* db
            .update(changePasses)
            .set({
              status: "failed",
              detail: escapePostgresText(detail).slice(0, 1000),
              finishedAt: yield* DateTime.nowAsDate,
            })
            .where(and(eq(changePasses.changeId, changeId), eq(changePasses.kind, kind)))
            .pipe(Effect.orDie);
          yield* notify(changeId);
        });

        const listForChange = Effect.fnUntraced(function* (changeId: ChangeId) {
          // Old workers could die or disappear without writing an outcome. Expire those rows
          // lazily with the same deadline as the worker, without touching queued/finished passes.
          const now = yield* DateTime.nowAsDate;
          const expired = yield* db
            .update(changePasses)
            .set({
              status: "failed",
              detail: REVIEW_PASS_TIMEOUT_DETAIL,
              findings: null,
              finishedAt: now,
            })
            .where(
              and(
                eq(changePasses.changeId, changeId),
                eq(changePasses.status, "running"),
                lte(changePasses.startedAt, new Date(now.getTime() - REVIEW_PASS_TIMEOUT_MS)),
              ),
            )
            .returning({ kind: changePasses.kind })
            .pipe(Effect.orDie);
          if (expired.length > 0) yield* notify(changeId);
          const rows = yield* db
            .select()
            .from(changePasses)
            .where(eq(changePasses.changeId, changeId))
            .orderBy(asc(changePasses.kind))
            .pipe(Effect.orDie);
          return yield* Effect.forEach(rows, decodeRow);
        });

        const preparedDigest = Effect.fnUntraced(function* (changeId: ChangeId, kind: PassKind) {
          const [row] = yield* db
            .select({ diffDigest: changeReviewPreps.diffDigest })
            .from(changeReviewPreps)
            .where(and(eq(changeReviewPreps.changeId, changeId), eq(changeReviewPreps.kind, kind)))
            .limit(1)
            .pipe(Effect.orDie);
          return row?.diffDigest ?? null;
        });

        const recordPrep = Effect.fnUntraced(function* (
          changeId: ChangeId,
          kind: PassKind,
          diffDigest: string,
        ) {
          yield* db
            .insert(changeReviewPreps)
            .values({ changeId, kind, diffDigest })
            .onConflictDoUpdate({
              target: [changeReviewPreps.changeId, changeReviewPreps.kind],
              set: { diffDigest, preparedAt: yield* DateTime.nowAsDate },
            })
            .pipe(ignoreDeletedChange(db, changeId), Effect.orDie);
        });

        return { queue, begin, complete, fail, listForChange, preparedDigest, recordPrep };
      }),
    );
}

const decodeRow = (row: typeof changePasses.$inferSelect) =>
  decodePass(row).pipe(
    Effect.map((decoded) => new ChangePass(decoded)),
    Effect.orDie,
  );
