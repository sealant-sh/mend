import { PgClient } from "@effect/sql-pg";
import { SessionId } from "@mend/domain";
import { type SessionStatus } from "@mend/domain/workbench";
import { and, eq, inArray, isNotNull, isNull, lt, or, sql } from "drizzle-orm";
import { DateTime, Effect, Layer } from "effect";
import * as Context from "effect/Context";

import { MendDB } from "../../client.ts";
import { failTransientStorage, type StorageUnavailable } from "../../errors.ts";
import { notifyEvent, tryNotifyEvent } from "../../events.ts";
import {
  agentRequests,
  agentSessions,
  agentTurns,
  workspaceMemoryKills,
} from "../../schema/workbench.ts";
import { lockAgentConversation } from "../agent-conversation.ts";
import { type SessionOutcome, TerminalTouchError } from "../agent-sessions.ts";
import { dropAsksOfSettled } from "../session-shared-control.ts";
import { liveMarkFor, notifyIn } from "./internal.ts";

/** A session's status from launch to settle: its transitions, progress, settles and restatements, idle stops, terminal activity and memory kills. */
export interface SessionLifecycleRepoShape {
  /**
   * Move the session to `status`, only from one of `from`: the status the caller read and acted
   * on. A write that read a status since changed (a settle, a stop, a newer transition landed in
   * between) changes nothing, so a stale writer can never move a session backwards. True when
   * the row moved.
   */
  readonly setStatus: (
    id: SessionId,
    status: SessionStatus,
    from: ReadonlyArray<SessionStatus>,
  ) => Effect.Effect<boolean>;
  readonly saveLastSeenSequence: (
    id: SessionId,
    sequence: bigint,
  ) => Effect.Effect<void, StorageUnavailable>;
  /** Live progress pointer for the Now feed and session page (plan §9.4). */
  readonly notifyProgress: (
    id: SessionId,
    sequence: bigint,
    line: string,
  ) => Effect.Effect<void, StorageUnavailable>;
  /**
   * First settle wins. Capture mode: a session whose stop drain still holds its workspace
   * (`captureDrain` `stop`) is not settled — it reads `stopping`, with the summary, until the
   * drain ends on an observed termination and the engine settles it again.
   */
  readonly settle: (
    id: SessionId,
    outcome: SessionOutcome,
    summary: string | null,
  ) => Effect.Effect<void>;
  /**
   * Clear `settledAt` and write a live status: `running` when an agent process starts (a
   * launch, a delivered follow-up, a resume), `idle` when a supporting process rejoins a
   * settled session's workspace. Same row, same worktree, same change.
   */
  readonly reopen: (id: SessionId, status: "running" | "idle") => Effect.Effect<void>;
  /**
   * A settled session's outcome and summary, rewritten from what was observed since it settled
   * (its executor saved after all, ended later, or was never made): the latest observation is
   * what it reads. Only while it stays settled — a session that reopened keeps its live status.
   */
  readonly restate: (
    id: SessionId,
    outcome: SessionOutcome,
    summary: string | null,
  ) => Effect.Effect<void>;
  /**
   * Rewrite the summary of a session without settling it — what was observed since the
   * last settle (a replacement executor answering after "executor lost"). `reopen` touches
   * status alone, so a picked-up session would otherwise keep reading the loss.
   */
  readonly setSummary: (id: SessionId, summary: string | null) => Effect.Effect<void>;
  /** Record whether the harness left a conversation behind (settle-time classification). */
  readonly setHasTranscript: (id: SessionId, hasTranscript: boolean) => Effect.Effect<void>;
  /**
   * The idle stop's claim (`protocolIdleReading`): stamps `idleStoppedAt` on an unsettled
   * session with no turn in flight and no pending request, and answers true for the one caller
   * whose stamp landed. A stamp older than `retryBefore` is taken again: its stop never landed.
   * `reopen` clears it.
   */
  readonly claimIdleStop: (id: SessionId, retryBefore: Date) => Effect.Effect<boolean>;
  /** Give the claim back when the stop it was for failed. */
  readonly releaseIdleStop: (id: SessionId) => Effect.Effect<void>;
  /**
   * The summary a stop asked for (the idle stop's `idle · stopped after 15 min · …`): every
   * settle from here on writes it in place of its own, whichever path settles the session, the
   * stop's own, a process exiting under its drain, or the drain's end. Null clears it, as
   * `reopen` and `releaseIdleStop` do.
   */
  readonly setStopSummary: (id: SessionId, summary: string | null) => Effect.Effect<void>;
  /**
   * A client attached to, left, typed into or still watches one of the session's terminals
   * (`terminalIdleReading`): stamps `terminalActiveAt` now. The terminal route stamps it every
   * minute while a client stays, so a stamp older than that means nobody is on it.
   */
  readonly touchTerminal: (id: SessionId) => Effect.Effect<void, TerminalTouchError>;
  /** The last `touchTerminal` of each session asked about; a session never touched is absent. */
  readonly terminalActivity: (
    ids: ReadonlyArray<SessionId>,
  ) => Effect.Effect<ReadonlyMap<SessionId, Date>>;
  /**
   * Note a workspace's own count of its out-of-memory kills (SLNT-1233). True when it is more
   * than Mend had noted for that workspace, so exactly one look says the new ones; false for a
   * count already said, or a lower one.
   */
  readonly noteMemoryKills: (
    id: SessionId,
    sealantWorkspaceId: string,
    kills: number,
  ) => Effect.Effect<boolean>;
}

/** A session's status from launch to settle: its transitions, progress, settles and restatements, idle stops, terminal activity and memory kills. */
export class SessionLifecycleRepo extends Context.Service<
  SessionLifecycleRepo,
  SessionLifecycleRepoShape
>()("@mend/db/repos/agent-sessions/SessionLifecycleRepo") {
  static readonly make: Effect.Effect<
    SessionLifecycleRepoShape,
    never,
    MendDB | PgClient.PgClient
  > = Effect.gen(function* () {
    const db = yield* MendDB;
    const pg = yield* PgClient.PgClient;
    const notify = notifyIn(db, pg);
    const setHasTranscript = Effect.fnUntraced(function* (id: SessionId, hasTranscript: boolean) {
      yield* db
        .update(agentSessions)
        .set({ hasTranscript, updatedAt: yield* DateTime.nowAsDate })
        .where(eq(agentSessions.id, id))
        .pipe(Effect.orDie);
    });
    const setStatus = Effect.fnUntraced(function* (
      id: SessionId,
      status: SessionStatus,
      from: ReadonlyArray<SessionStatus>,
    ) {
      if (from.length === 0) return false;
      const moved = yield* db
        .update(agentSessions)
        .set({
          status,
          ...liveMarkFor(status),
          updatedAt: yield* DateTime.nowAsDate,
          ...(status === "running"
            ? { startedAt: sql`COALESCE(${agentSessions.startedAt}, now())` }
            : {}),
        })
        .where(and(eq(agentSessions.id, id), inArray(agentSessions.status, [...from])))
        .returning({ id: agentSessions.id })
        .pipe(Effect.orDie);
      if (moved.length === 0) return false;
      yield* notify(id);
      return true;
    });
    const saveLastSeenSequence = Effect.fnUntraced(function* (id: SessionId, sequence: bigint) {
      yield* db
        .update(agentSessions)
        .set({ lastSeenSequence: sequence, updatedAt: yield* DateTime.nowAsDate })
        .where(and(eq(agentSessions.id, id), lt(agentSessions.lastSeenSequence, sequence)));
    }, failTransientStorage("SessionLifecycleRepo.saveLastSeenSequence"));
    const notifyProgress = Effect.fnUntraced(function* (
      id: SessionId,
      sequence: bigint,
      line: string,
    ) {
      const [row] = yield* db
        .select({ projectId: agentSessions.projectId })
        .from(agentSessions)
        .where(eq(agentSessions.id, id))
        .limit(1);
      yield* tryNotifyEvent(pg, {
        type: "session-progress",
        sessionId: id,
        projectId: row?.projectId ?? "",
        sequence: String(sequence),
        line,
      });
    }, failTransientStorage("SessionLifecycleRepo.notifyProgress"));
    const settle = Effect.fnUntraced(function* (
      id: SessionId,
      outcome: SessionOutcome,
      summary: string | null,
    ) {
      // First settle wins. Two supervisors watch every session (run-wait and
      // the PTY status poll), and the loser used to overwrite a deliberate
      // "stopped" with "failed · harness exited with code -1" — every user
      // stop read as a crash. `reopen` clears settled_at, so a resumed
      // session settles again normally.
      const now = yield* DateTime.nowAsDate;
      // A stop drain holds the workspace: `stopping`, not settled, until the drain ends.
      const holding = sql`${agentSessions.captureDrain} = 'stop'`;
      yield* db
        .update(agentSessions)
        .set({
          status: sql`CASE WHEN ${holding} THEN 'stopping' ELSE ${outcome}::text END`,
          // What a stop asked to read outlasts every settle until the session runs again.
          summary: sql`COALESCE(${agentSessions.stopSummary}, ${summary}::text)`,
          settledAt: sql`CASE WHEN ${holding} THEN NULL ELSE ${now}::timestamptz END`,
          updatedAt: now,
        })
        .where(and(eq(agentSessions.id, id), isNull(agentSessions.settledAt)))
        .pipe(Effect.orDie);
      // An ask for shared control does not outlive the session (docs/adr/0026, decision 7).
      yield* dropAsksOfSettled(db, id).pipe(Effect.orDie);
      yield* notify(id);
    });
    const setSummary = Effect.fnUntraced(function* (id: SessionId, summary: string | null) {
      yield* db
        .update(agentSessions)
        .set({ summary, updatedAt: yield* DateTime.nowAsDate })
        .where(eq(agentSessions.id, id))
        .pipe(Effect.orDie);
      yield* notify(id);
    });
    const noteMemoryKills = Effect.fnUntraced(function* (
      id: SessionId,
      sealantWorkspaceId: string,
      kills: number,
    ) {
      if (kills <= 0) return false;
      const now = yield* DateTime.nowAsDate;
      const rows = yield* db
        .insert(workspaceMemoryKills)
        .values({ sealantWorkspaceId, sessionId: id, kills, updatedAt: now })
        .onConflictDoUpdate({
          target: workspaceMemoryKills.sealantWorkspaceId,
          set: { kills, sessionId: id, updatedAt: now },
          setWhere: lt(workspaceMemoryKills.kills, kills),
        })
        .returning({ kills: workspaceMemoryKills.kills })
        .pipe(Effect.orDie);
      return rows.length > 0;
    });
    const restate = Effect.fnUntraced(function* (
      id: SessionId,
      outcome: SessionOutcome,
      summary: string | null,
    ) {
      yield* db
        .update(agentSessions)
        .set({ status: outcome, summary, updatedAt: yield* DateTime.nowAsDate })
        .where(and(eq(agentSessions.id, id), isNotNull(agentSessions.settledAt)))
        .pipe(Effect.orDie);
      yield* notify(id);
    });
    const reopen = Effect.fnUntraced(function* (id: SessionId, status: "running" | "idle") {
      yield* db
        .update(agentSessions)
        .set({
          status,
          ...liveMarkFor(status),
          // Running from here: the first start is stamped once, as `setStatus` does. Every launch
          // reaches `running` through here, so without it a running session read `started_at`
          // null for its whole life (alpha 2026-09-30, cc05cb8a).
          ...(status === "running"
            ? { startedAt: sql`COALESCE(${agentSessions.startedAt}, now())` }
            : {}),
          settledAt: null,
          idleStoppedAt: null,
          stopSummary: null,
          // Running again: a discard of an earlier executor's work is history (the audit log).
          captureDiscardedAt: null,
          captureDiscardedBy: null,
          updatedAt: yield* DateTime.nowAsDate,
        })
        .where(eq(agentSessions.id, id))
        .pipe(Effect.orDie);
      yield* notify(id);
    });
    const claimIdleStop = Effect.fnUntraced(function* (id: SessionId, retryBefore: Date) {
      // Turn admission takes the same lock (`ConversationAdmissionsRepo.submitTurn`), and each
      // statement here reads after it is held: a turn queued before the claim is seen by the
      // NOT EXISTS below, and one asked after it reads the claim and is refused.
      const claimed = yield* db
        .transaction((tx) =>
          Effect.gen(function* () {
            yield* lockAgentConversation(tx, id);
            return yield* tx
              .update(agentSessions)
              .set({ idleStoppedAt: yield* DateTime.nowAsDate })
              .where(
                and(
                  eq(agentSessions.id, id),
                  isNull(agentSessions.settledAt),
                  or(
                    isNull(agentSessions.idleStoppedAt),
                    lt(agentSessions.idleStoppedAt, retryBefore),
                  ),
                  sql`NOT EXISTS (SELECT 1 FROM ${agentTurns} WHERE ${agentTurns.sessionId} = ${agentSessions.id} AND ${agentTurns.status} IN ('queued', 'running'))`,
                  sql`NOT EXISTS (SELECT 1 FROM ${agentRequests} WHERE ${agentRequests.sessionId} = ${agentSessions.id} AND ${agentRequests.status} = 'pending')`,
                ),
              )
              .returning({ id: agentSessions.id });
          }),
        )
        .pipe(Effect.orDie);
      return claimed.length > 0;
    });
    const releaseIdleStop = Effect.fnUntraced(function* (id: SessionId) {
      yield* db
        .update(agentSessions)
        .set({ idleStoppedAt: null, stopSummary: null })
        .where(eq(agentSessions.id, id))
        .pipe(Effect.orDie);
    });
    const setStopSummary = Effect.fnUntraced(function* (id: SessionId, summary: string | null) {
      yield* db
        .update(agentSessions)
        .set({ stopSummary: summary })
        .where(eq(agentSessions.id, id))
        .pipe(Effect.orDie);
    });
    const touchTerminal = Effect.fnUntraced(function* (id: SessionId) {
      yield* db
        .update(agentSessions)
        .set({ terminalActiveAt: yield* DateTime.nowAsDate })
        .where(eq(agentSessions.id, id))
        .pipe(Effect.mapError((cause) => new TerminalTouchError({ sessionId: id, cause })));
    });
    const terminalActivity = Effect.fnUntraced(function* (ids: ReadonlyArray<SessionId>) {
      if (ids.length === 0) return new Map<SessionId, Date>();
      const rows = yield* db
        .select({ id: agentSessions.id, at: agentSessions.terminalActiveAt })
        .from(agentSessions)
        .where(and(inArray(agentSessions.id, [...ids]), isNotNull(agentSessions.terminalActiveAt)))
        .pipe(Effect.orDie);
      return new Map(rows.flatMap((row) => (row.at === null ? [] : [[row.id, row.at] as const])));
    });
    return SessionLifecycleRepo.of({
      setStatus,
      saveLastSeenSequence,
      notifyProgress,
      settle,
      reopen,
      restate,
      setSummary,
      setHasTranscript,
      claimIdleStop,
      releaseIdleStop,
      setStopSummary,
      touchTerminal,
      terminalActivity,
      noteMemoryKills,
    });
  });
  static readonly layer: Layer.Layer<SessionLifecycleRepo, never, MendDB | PgClient.PgClient> =
    Layer.effect(this, this.make);
}
