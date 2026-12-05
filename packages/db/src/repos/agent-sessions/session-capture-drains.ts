import { PgClient } from "@effect/sql-pg";
import { SessionId } from "@mend/domain";
import { type CaptureDrainReason, Session } from "@mend/domain/workbench";
import { and, asc, eq, isNotNull, or, sql } from "drizzle-orm";
import { DateTime, Effect, Layer } from "effect";
import * as Context from "effect/Context";

import { MendDB } from "../../client.ts";
import { agentSessions } from "../../schema/workbench.ts";
import { type CaptureDiscard, type RelaunchWrite } from "../agent-sessions.ts";
import { listedSessionIn, notifyIn, plannedAs, toSession } from "./internal.ts";

/** Capture mode: a session's drain from its start to its end, the relaunch it plans, and the final flush that marks it. */
export interface SessionCaptureDrainsRepoShape {
  /**
   * The durable drain intent (docs/adr/0002, "Stop drains, then terminates"). The first reason
   * stands, with the first request and progress times: a restart, or a sweep's stop, does not
   * reset a drain's history or turn a relaunch into a stop. A relaunch is asked with
   * `planRelaunch`. A stop drain unsettles a settled session into `stopping`: its container
   * still runs until the drain ends.
   */
  readonly beginCaptureDrain: (
    id: SessionId,
    reason: CaptureDrainReason,
    at: Date,
  ) => Effect.Effect<void>;
  /**
   * The user's stop wins over a drain under way for another reason (a replacement, a
   * relaunch): the drain goes on, and what follows it is a stop — here and after a restart.
   * History (request and progress times, `not saved`) stands. A settled session reads
   * `stopping` again, as any stop drain does.
   */
  readonly stopCaptureDrain: (id: SessionId) => Effect.Effect<void>;
  /** Something moved: the stall window starts again and `not saved` clears. */
  readonly recordCaptureDrainProgress: (id: SessionId, at: Date) => Effect.Effect<void>;
  /** The workspace is saved and terminated, or discarded: no drain is under way. */
  /**
   * The drain is over. `discarded`: it ended because the owner discarded what the executor had
   * not saved — kept on the session (`unsaved work discarded by … at …`) until it runs again.
   */
  readonly endCaptureDrain: (id: SessionId, discarded?: CaptureDiscard) => Effect.Effect<void>;
  /**
   * Every session with a drain under way or a relaunch not yet launched, oldest first: what the
   * reaper takes up again.
   */
  readonly listCaptureDrains: () => Effect.Effect<ReadonlyArray<Session>>;
  /**
   * A relaunch drains the old executor, then launches `resume` (a harness, or `shell`): both
   * steps durable, so a restart between them finishes the relaunch. Written only over the plan
   * `expected` (null: none), so the caller decides what it replaces.
   */
  readonly planRelaunch: (
    id: SessionId,
    expected: string | null,
    resume: string,
    at: Date,
  ) => Effect.Effect<RelaunchWrite>;
  /**
   * The relaunch plan becomes `next` (null: none) only while it is still `expected` (SLNT-167):
   * a replacement's pickup owed with no drain before it, and the end of a plan whose launch ran
   * its course. Taken up by `relaunchOf`.
   */
  readonly swapRelaunch: (
    id: SessionId,
    expected: string | null,
    next: string | null,
  ) => Effect.Effect<RelaunchWrite>;
  /** The user's stop cancels whatever relaunch is planned. */
  readonly clearRelaunch: (id: SessionId) => Effect.Effect<void>;
  /** The harness a planned relaunch resumes with, or null. */
  readonly relaunchOf: (id: SessionId) => Effect.Effect<string | null>;
  /**
   * A final flush is about to be sent to `workspaceId`: from then on it admits nothing, so
   * nothing is started, joined or resumed in it again.
   */
  readonly markFinalFlush: (id: SessionId, workspaceId: string) => Effect.Effect<void>;
  /** The executor this session sent a final flush to, or null. */
  readonly finalFlushedWorkspace: (id: SessionId) => Effect.Effect<string | null>;
}

/** Capture mode: a session's drain from its start to its end, the relaunch it plans, and the final flush that marks it. */
export class SessionCaptureDrainsRepo extends Context.Service<
  SessionCaptureDrainsRepo,
  SessionCaptureDrainsRepoShape
>()("@mend/db/repos/agent-sessions/SessionCaptureDrainsRepo") {
  static readonly make: Effect.Effect<
    SessionCaptureDrainsRepoShape,
    never,
    MendDB | PgClient.PgClient
  > = Effect.gen(function* () {
    const db = yield* MendDB;
    const pg = yield* PgClient.PgClient;
    const notify = notifyIn(db, pg);
    const listedSession = listedSessionIn(db);
    const beginCaptureDrain = Effect.fnUntraced(function* (
      id: SessionId,
      reason: CaptureDrainReason,
      at: Date,
    ) {
      yield* db
        .update(agentSessions)
        .set({
          captureDrain: sql`COALESCE(${agentSessions.captureDrain}, ${reason})`,
          captureDrainRequestedAt: sql`COALESCE(${agentSessions.captureDrainRequestedAt}, ${at})`,
          captureDrainProgressAt: sql`COALESCE(${agentSessions.captureDrainProgressAt}, ${at})`,
          updatedAt: at,
        })
        .where(eq(agentSessions.id, id))
        .pipe(Effect.orDie);
      yield* holdSettledForStopDrain(id);
      yield* notify(id);
    });
    /** A settled session under a stop drain reads `stopping` again, unsettled (`settle`). */
    const holdSettledForStopDrain = (id: SessionId) =>
      db
        .update(agentSessions)
        .set({ status: "stopping", settledAt: null })
        .where(
          and(
            eq(agentSessions.id, id),
            eq(agentSessions.captureDrain, "stop"),
            listedSession,
            isNotNull(agentSessions.settledAt),
          ),
        )
        .pipe(Effect.orDie);
    /** Why a plan's compare-and-set wrote nothing: another writer, or no row at all. */
    const unwritten = (id: SessionId): Effect.Effect<RelaunchWrite> =>
      db
        .select({ id: agentSessions.id })
        .from(agentSessions)
        .where(eq(agentSessions.id, id))
        .limit(1)
        .pipe(
          Effect.orDie,
          Effect.map((rows) => (rows.length === 0 ? "gone" : "moved")),
        );
    const planRelaunch = Effect.fnUntraced(function* (
      id: SessionId,
      expected: string | null,
      resume: string,
      at: Date,
    ): Effect.fn.Return<RelaunchWrite> {
      const rows = yield* db
        .update(agentSessions)
        .set({
          captureDrain: "relaunch",
          captureDrainResume: resume,
          captureDrainRequestedAt: sql`COALESCE(${agentSessions.captureDrainRequestedAt}, ${at})`,
          captureDrainProgressAt: sql`COALESCE(${agentSessions.captureDrainProgressAt}, ${at})`,
          updatedAt: at,
        })
        .where(and(eq(agentSessions.id, id), plannedAs(expected)))
        .returning({ id: agentSessions.id })
        .pipe(Effect.orDie);
      if (rows.length === 0) return yield* unwritten(id);
      yield* notify(id);
      return "written";
    });
    const swapRelaunch = Effect.fnUntraced(function* (
      id: SessionId,
      expected: string | null,
      next: string | null,
    ): Effect.fn.Return<RelaunchWrite> {
      const rows = yield* db
        .update(agentSessions)
        .set({ captureDrainResume: next })
        .where(and(eq(agentSessions.id, id), plannedAs(expected)))
        .returning({ id: agentSessions.id })
        .pipe(Effect.orDie);
      if (rows.length === 0) return yield* unwritten(id);
      if (next !== null) yield* notify(id);
      return "written";
    });
    const clearRelaunch = Effect.fnUntraced(function* (id: SessionId) {
      yield* db
        .update(agentSessions)
        .set({ captureDrainResume: null })
        .where(and(eq(agentSessions.id, id), isNotNull(agentSessions.captureDrainResume)))
        .pipe(Effect.orDie);
    });
    const stopCaptureDrain = Effect.fnUntraced(function* (id: SessionId) {
      const rows = yield* db
        .update(agentSessions)
        .set({
          captureDrain: "stop",
          captureDrainResume: null,
          updatedAt: yield* DateTime.nowAsDate,
        })
        .where(and(eq(agentSessions.id, id), isNotNull(agentSessions.captureDrain)))
        .returning({ id: agentSessions.id })
        .pipe(Effect.orDie);
      if (rows.length > 0) {
        yield* holdSettledForStopDrain(id);
        yield* notify(id);
      }
    });
    const relaunchOf = Effect.fnUntraced(function* (id: SessionId) {
      const [row] = yield* db
        .select({ resume: agentSessions.captureDrainResume })
        .from(agentSessions)
        .where(eq(agentSessions.id, id))
        .limit(1)
        .pipe(Effect.orDie);
      return row?.resume ?? null;
    });
    const markFinalFlush = Effect.fnUntraced(function* (id: SessionId, workspaceId: string) {
      yield* db
        .update(agentSessions)
        .set({ captureFinalWorkspaceId: workspaceId })
        .where(eq(agentSessions.id, id))
        .pipe(Effect.orDie);
    });
    const finalFlushedWorkspace = Effect.fnUntraced(function* (id: SessionId) {
      const [row] = yield* db
        .select({ workspaceId: agentSessions.captureFinalWorkspaceId })
        .from(agentSessions)
        .where(eq(agentSessions.id, id))
        .limit(1)
        .pipe(Effect.orDie);
      return row?.workspaceId ?? null;
    });
    const recordCaptureDrainProgress = Effect.fnUntraced(function* (id: SessionId, at: Date) {
      yield* db
        .update(agentSessions)
        .set({ captureDrainProgressAt: at, captureNotSavedAt: null })
        .where(and(eq(agentSessions.id, id), isNotNull(agentSessions.captureDrain)))
        .pipe(Effect.orDie);
      yield* notify(id);
    });
    const endCaptureDrain = Effect.fnUntraced(function* (
      id: SessionId,
      discarded?: CaptureDiscard,
    ) {
      yield* db
        .update(agentSessions)
        .set({
          captureDrain: null,
          captureDrainRequestedAt: null,
          captureDrainProgressAt: null,
          captureNotSavedAt: null,
          captureIncompleteReason: null,
          captureIncompleteDetail: null,
          // The executor is gone: whatever it was failing at is over.
          captureFailingSince: null,
          captureFailingError: null,
          captureOverdueStep: null,
          captureOverdueSince: null,
          captureOverdueRunningMs: null,
          captureOverdueBoundMs: null,
          ...(discarded === undefined
            ? {}
            : { captureDiscardedAt: discarded.at, captureDiscardedBy: discarded.by }),
          updatedAt: yield* DateTime.nowAsDate,
        })
        .where(eq(agentSessions.id, id))
        .pipe(Effect.orDie);
      yield* notify(id);
    });
    const listCaptureDrains = Effect.fnUntraced(function* () {
      const rows = yield* db
        .select()
        .from(agentSessions)
        .where(
          and(
            listedSession,
            or(isNotNull(agentSessions.captureDrain), isNotNull(agentSessions.captureDrainResume)),
          ),
        )
        .orderBy(asc(agentSessions.captureDrainRequestedAt))
        .pipe(Effect.orDie);
      return rows.map(toSession);
    });
    return SessionCaptureDrainsRepo.of({
      beginCaptureDrain,
      stopCaptureDrain,
      recordCaptureDrainProgress,
      endCaptureDrain,
      listCaptureDrains,
      planRelaunch,
      swapRelaunch,
      clearRelaunch,
      relaunchOf,
      markFinalFlush,
      finalFlushedWorkspace,
    });
  });
  static readonly layer: Layer.Layer<SessionCaptureDrainsRepo, never, MendDB | PgClient.PgClient> =
    Layer.effect(this, this.make);
}
