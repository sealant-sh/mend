import { PgClient } from "@effect/sql-pg";
import {
  AgentTurnId,
  type DispatchAttemptId,
  type SessionId,
  type SessionProcessId,
} from "@mend/domain";
import { MergeBackContext } from "@mend/domain/workbench";
import {
  AgentTurn,
  OPEN_AGENT_TURN_STATUSES,
  TURN_DELIVERY_UNCONFIRMED,
  type AgentTurnStatus,
  type AgentTurnUsage,
  type UnreachableCause,
  type TurnPayer,
} from "@mend/domain/workbench";
import { and, asc, eq, inArray, isNull, or, sql } from "drizzle-orm";
import { DateTime, Effect, Layer, Schema } from "effect";
import * as Context from "effect/Context";
import { failTransientStorage, type StorageUnavailable } from "../../errors.ts";

import { MendDB } from "../../client.ts";
import {
  agentItems,
  agentRequests,
  agentTurns,
  sessionProcesses,
  sessionMergeBacks,
} from "../../schema/workbench.ts";
import {
  AgentTurnNotFoundError,
  type ClaimRelease,
  type DispatchClaim,
  type UnsentClaim,
  cancelOpenTurnRows,
  lockAgentConversation,
  nextAgentItemSeq,
  toTurn,
} from "../agent-conversation.ts";
import {
  byTurnIdIn,
  harnessTurnRow,
  heldBy,
  historyAdmission,
  insertHarnessTurn,
  lockAgentProcess,
  notifyCommittedIn,
  notifyIn,
  unsentOrBoundTo,
} from "./internal.ts";

/** A protocol turn's way to the provider and back: claimed for a process, bound to its own send, put back or failed, completed, cancelled and requeued (docs/formal/turn-dispatch). */
export interface ConversationDispatchRepoShape {
  /** Take the process's next queued turn, stamped with `attempt`; null while a turn runs. */
  readonly claimNextTurn: (
    processId: SessionProcessId,
    attempt: DispatchAttemptId,
  ) => Effect.Effect<AgentTurn | null>;
  /** The process's running turn that no provider turn is bound to, with its claim; null if none. */
  readonly unsentClaim: (processId: SessionProcessId) => Effect.Effect<UnsentClaim | null>;
  /**
   * Bind the claimed turn to the provider turn its send started, and record whose login it ran
   * on. Only while it runs unbound (or bound to `replacing`); the same id again is a no-op that
   * still answers the turn. Null when the claim no longer holds it.
   */
  readonly bindOwnSend: (
    claim: DispatchClaim,
    providerTurnId: string,
    payer: TurnPayer,
    replacing?: string | null,
  ) => Effect.Effect<AgentTurn | null, StorageUnavailable>;
  /**
   * Put the claimed, unsent turn back in the queue; null when the claim no longer holds it (a
   * Stop, a hand-over or a restart decided first).
   */
  readonly putBackOwn: (
    claim: DispatchClaim,
    release?: ClaimRelease,
  ) => Effect.Effect<AgentTurn | null, StorageUnavailable>;
  /** Fail the claimed, unsent turn with `error`; null when the claim no longer holds it. */
  readonly failOwn: (
    claim: DispatchClaim,
    error: string,
    release?: ClaimRelease,
  ) => Effect.Effect<AgentTurn | null, StorageUnavailable>;
  /**
   * Fail a queued or running turn, or reword a failed one; a turn that ended otherwise (a
   * Stop's `cancelled`) is never moved, and reads as not found.
   */
  readonly failTurn: (
    id: AgentTurnId,
    error: string,
  ) => Effect.Effect<AgentTurn, AgentTurnNotFoundError>;
  /**
   * Fail a running turn no provider turn is bound to, with `TURN_DELIVERY_UNCONFIRMED`; null when
   * the harness's turn was bound to it or it ended meanwhile.
   */
  readonly failUnconfirmedTurn: (
    id: AgentTurnId,
  ) => Effect.Effect<AgentTurn | null, StorageUnavailable>;
  /**
   * Ends the session's open turn (queued or running) with this provider turn id: the turn as it
   * ended, or null when no open turn has it. A turn that already ended is left exactly as it is
   * (its status, usage and end time), so a completion read again, as a restart's replay reads
   * every one, ends nothing twice.
   */
  readonly completeTurn: (
    providerTurnId: string,
    sessionId: SessionId,
    status: Exclude<AgentTurnStatus, "queued" | "running">,
    usage: AgentTurnUsage | null,
    error: string | null,
    /** Why a turn on a login with an endpoint could not connect; null or absent otherwise. */
    unreachable?: UnreachableCause | null,
  ) => Effect.Effect<AgentTurn | null, StorageUnavailable>;
  readonly cancelOpenForTurn: (turnId: AgentTurnId) => Effect.Effect<void>;
  /**
   * A Stop's cancel of a queued turn: one statement that cancels it only while it is queued.
   * The turn it cancelled, or null when it was not queued (claimed, ended, or no such turn).
   */
  readonly cancelQueuedTurn: (turnId: AgentTurnId) => Effect.Effect<AgentTurn | null>;
  readonly cancelOpenForProcess: (
    processId: SessionProcessId,
  ) => Effect.Effect<void, StorageUnavailable>;
  /** Relaunch fallback: move still-queued turns onto the replacement process so dispatch finds them. */
  readonly requeueQueuedTurns: (
    from: SessionProcessId,
    to: SessionProcessId,
  ) => Effect.Effect<void>;
}

/** A protocol turn's way to the provider and back: claimed for a process, bound to its own send, put back or failed, completed, cancelled and requeued (docs/formal/turn-dispatch). */
export class ConversationDispatchRepo extends Context.Service<
  ConversationDispatchRepo,
  ConversationDispatchRepoShape
>()("@mend/db/repos/agent-conversation/ConversationDispatchRepo") {
  static readonly make: Effect.Effect<
    ConversationDispatchRepoShape,
    never,
    MendDB | PgClient.PgClient
  > = Effect.gen(function* () {
    const db = yield* MendDB;
    const pg = yield* PgClient.PgClient;
    const notify = notifyIn(db, pg);
    const notifyCommitted = notifyCommittedIn(db, pg);
    const byTurnId = byTurnIdIn(db);
    const claimNextTurn = Effect.fnUntraced(function* (
      processId: SessionProcessId,
      attempt: DispatchAttemptId,
    ) {
      const claimed = yield* db
        .transaction((tx) =>
          Effect.gen(function* () {
            yield* lockAgentProcess(tx, processId);
            const [process] = yield* tx
              .select({ sessionId: sessionProcesses.sessionId })
              .from(sessionProcesses)
              .where(eq(sessionProcesses.id, processId));
            if (
              process === undefined ||
              (yield* historyAdmission(tx, process.sessionId))[0]?.fence != null
            )
              return null;
            const [running] = yield* tx
              .select({ id: agentTurns.id })
              .from(agentTurns)
              .where(and(eq(agentTurns.processId, processId), eq(agentTurns.status, "running")))
              .limit(1);
            if (running !== undefined) return null;
            const [queued] = yield* tx
              .select()
              .from(agentTurns)
              .where(
                and(
                  eq(agentTurns.processId, processId),
                  eq(agentTurns.status, "queued"),
                  isNull(agentTurns.withdrawnHistoryRevision),
                ),
              )
              .orderBy(asc(agentTurns.ordinal))
              .limit(1)
              .for("update", { skipLocked: true });
            if (queued === undefined) return null;
            const now = yield* DateTime.nowAsDate;
            let mergeBack = Schema.decodeUnknownSync(Schema.Array(MergeBackContext))(
              queued.mergeBack,
            );
            if (queued.author !== null && queued.origin === "request" && mergeBack.length === 0) {
              const pending = yield* tx
                .select({ context: sessionMergeBacks.context })
                .from(sessionMergeBacks)
                .where(
                  and(
                    eq(sessionMergeBacks.targetSessionId, process.sessionId),
                    eq(sessionMergeBacks.status, "pending"),
                  ),
                )
                .orderBy(asc(sessionMergeBacks.id));
              mergeBack = pending.map((row) =>
                Schema.decodeUnknownSync(MergeBackContext)(row.context),
              );
              if (mergeBack.length > 0)
                yield* tx
                  .update(sessionMergeBacks)
                  .set({
                    status: "consumed",
                    targetTurnId: queued.id,
                    consumedAt: now,
                  })
                  .where(
                    and(
                      eq(sessionMergeBacks.targetSessionId, process.sessionId),
                      eq(sessionMergeBacks.status, "pending"),
                    ),
                  );
            }
            const [row] = yield* tx
              .update(agentTurns)
              .set({
                status: "running",
                startedAt: now,
                dispatchAttemptId: attempt,
                mergeBack: Schema.encodeSync(Schema.Array(MergeBackContext))(mergeBack),
              })
              .where(and(eq(agentTurns.id, queued.id), eq(agentTurns.status, "queued")))
              .returning();
            return row === undefined ? null : toTurn(row);
          }),
        )
        .pipe(Effect.orDie);
      if (claimed !== null) yield* notifyCommitted(claimed.sessionId);
      return claimed;
    });
    const unsentClaim = Effect.fnUntraced(function* (processId: SessionProcessId) {
      const [row] = yield* db
        .select()
        .from(agentTurns)
        .where(
          and(
            eq(agentTurns.processId, processId),
            eq(agentTurns.status, "running"),
            isNull(agentTurns.providerTurnId),
          ),
        )
        .limit(1)
        .pipe(Effect.orDie);
      return row === undefined ? null : { turn: toTurn(row), attempt: row.dispatchAttemptId };
    });
    const bindOwnSend = Effect.fnUntraced(function* (
      claim: DispatchClaim,
      providerTurnId: string,
      payer: TurnPayer,
      replacing: string | null = null,
    ) {
      const bound = yield* db
        .transaction((tx) =>
          Effect.gen(function* () {
            yield* lockAgentProcess(tx, claim.processId);
            if ((yield* historyAdmission(tx, claim.sessionId))[0]?.fence != null) return null;
            const [row] = yield* tx
              .update(agentTurns)
              .set({
                providerTurnId,
                billedUserId: payer.userId,
                billedAccountId: payer.accountId,
                billedAccountName: payer.accountName,
              })
              .where(
                and(
                  heldBy(claim),
                  isNull(agentTurns.withdrawnHistoryRevision),
                  or(
                    eq(agentTurns.providerTurnId, providerTurnId),
                    and(eq(agentTurns.status, "running"), unsentOrBoundTo(replacing)),
                  ),
                ),
              )
              .returning();
            return row === undefined ? null : toTurn(row);
          }),
        );
      if (bound !== null) yield* notifyCommitted(bound.sessionId);
      return bound;
    }, failTransientStorage("ConversationDispatchRepo.bindOwnSend"));
    /**
     * One move of a claimed, unsent turn by the dispatch that claimed it: a compare-and-set under
     * the process lock, which frees the process for a harness turn that waited for it.
     */
    const releaseOwn = (
      claim: DispatchClaim,
      change: Partial<typeof agentTurns.$inferInsert>,
      release: ClaimRelease,
    ) =>
      db
        .transaction((tx) =>
          Effect.gen(function* () {
            const harness = release.harness ?? null;
            if (harness !== null) yield* lockAgentConversation(tx, claim.sessionId);
            yield* lockAgentProcess(tx, claim.processId);
            if ((yield* historyAdmission(tx, claim.sessionId))[0]?.fence != null) return null;
            const [row] = yield* tx
              .update(agentTurns)
              .set({ ...change, providerTurnId: null })
              .where(
                and(
                  heldBy(claim),
                  isNull(agentTurns.withdrawnHistoryRevision),
                  eq(agentTurns.status, "running"),
                  unsentOrBoundTo(release.bound ?? null),
                ),
              )
              .returning();
            if (row === undefined) return null;
            if (harness !== null) {
              const [existing] = yield* harnessTurnRow(tx, claim.sessionId, harness.providerTurnId);
              if (existing === undefined)
                yield* insertHarnessTurn(tx, claim.sessionId, claim.processId, harness, null);
            }
            return toTurn(row);
          }),
        )
        .pipe(
          failTransientStorage("ConversationDispatchRepo.releaseOwn"),
          Effect.tap((turn) => (turn === null ? Effect.void : notifyCommitted(turn.sessionId))),
        );
    const putBackOwn = Effect.fnUntraced(function* (
      claim: DispatchClaim,
      release: ClaimRelease = {},
    ) {
      return yield* releaseOwn(claim, { status: "queued", startedAt: null }, release);
    });
    const failOwn = Effect.fnUntraced(function* (
      claim: DispatchClaim,
      error: string,
      release: ClaimRelease = {},
    ) {
      const endedAt = yield* DateTime.nowAsDate;
      return yield* releaseOwn(claim, { status: "failed", error, endedAt }, release);
    });
    const failTurn = Effect.fnUntraced(function* (id: AgentTurnId, error: string) {
      const [row] = yield* db
        .update(agentTurns)
        .set({ status: "failed", error, endedAt: yield* DateTime.nowAsDate })
        .where(
          and(eq(agentTurns.id, id), inArray(agentTurns.status, ["queued", "running", "failed"])),
        )
        .returning()
        .pipe(Effect.orDie);
      if (row === undefined) return yield* new AgentTurnNotFoundError({ turnId: id });
      yield* notify(row.sessionId);
      return toTurn(row);
    });
    const failUnconfirmedTurn = Effect.fnUntraced(function* (id: AgentTurnId) {
      const [row] = yield* db
        .update(agentTurns)
        .set({
          status: "failed",
          error: TURN_DELIVERY_UNCONFIRMED,
          endedAt: yield* DateTime.nowAsDate,
        })
        .where(
          and(
            eq(agentTurns.id, id),
            eq(agentTurns.status, "running"),
            isNull(agentTurns.providerTurnId),
          ),
        )
        .returning();
      if (row === undefined) return null;
      yield* notifyCommitted(row.sessionId);
      return toTurn(row);
    }, failTransientStorage("ConversationDispatchRepo.failUnconfirmedTurn"));
    const completeTurn = Effect.fnUntraced(function* (
      providerTurnId: string,
      sessionId: SessionId,
      status: Exclude<AgentTurnStatus, "queued" | "running">,
      usage: AgentTurnUsage | null,
      error: string | null,
      unreachable: UnreachableCause | null = null,
    ) {
      const [row] = yield* db
        .update(agentTurns)
        .set({
          status,
          usage,
          error,
          unreachable,
          endedAt: yield* DateTime.nowAsDate,
        })
        .where(
          and(
            eq(agentTurns.sessionId, sessionId),
            eq(agentTurns.providerTurnId, providerTurnId),
            // A turn that already ended keeps its end: a restart's replay reads every recorded
            // `turn.completed` again, and must not move its end to the restart (SLNT-1478).
            inArray(agentTurns.status, [...OPEN_AGENT_TURN_STATUSES]),
          ),
        )
        .returning();
      if (row === undefined) return null;
      yield* notify(row.sessionId);
      return toTurn(row);
    }, failTransientStorage("ConversationDispatchRepo.completeTurn"));
    const cancelQueuedTurn = Effect.fnUntraced(function* (turnId: AgentTurnId) {
      const [row] = yield* db
        .update(agentTurns)
        .set({ status: "cancelled", endedAt: yield* DateTime.nowAsDate })
        .where(and(eq(agentTurns.id, turnId), eq(agentTurns.status, "queued")))
        .returning()
        .pipe(Effect.orDie);
      if (row === undefined) return null;
      yield* notify(row.sessionId);
      return toTurn(row);
    });
    const cancelOpenForTurn = Effect.fnUntraced(function* (turnId: AgentTurnId) {
      const rows = yield* cancelOpenTurnRows(db, [turnId]);
      // Readers hear of the turn itself too: a waiting turn has no process whose hooks say so
      // (SLNT-1237), and it may have no request to cancel.
      const sessionId =
        rows[0]?.sessionId ?? (yield* byTurnId(turnId).pipe(Effect.orDie))?.sessionId;
      if (sessionId !== undefined) yield* notify(sessionId);
    });
    /**
     * A process that ended took its background tasks with it: any it never reported ending read
     * `stopped`, each at a fresh cursor so readers see the change. The session id, when any did.
     */
    const stopTasksOf = Effect.fnUntraced(function* (processId: SessionProcessId) {
      const [first] = yield* db
        .select({ sessionId: agentItems.sessionId })
        .from(agentItems)
        .where(
          and(
            eq(agentItems.processId, processId),
            eq(agentItems.kind, "task"),
            eq(agentItems.status, "in-progress"),
          ),
        )
        .limit(1);
      if (first === undefined) return null;
      const sessionId = first.sessionId;
      yield* db
        .transaction((tx) =>
          Effect.gen(function* () {
            yield* lockAgentConversation(tx, sessionId);
            const running = yield* tx
              .select({ id: agentItems.id })
              .from(agentItems)
              .where(
                and(
                  eq(agentItems.processId, processId),
                  eq(agentItems.kind, "task"),
                  eq(agentItems.status, "in-progress"),
                ),
              )
              .orderBy(asc(agentItems.seq));
            let seq = yield* nextAgentItemSeq(tx, sessionId);
            const now = yield* DateTime.nowAsDate;
            for (const task of running) {
              yield* tx
                .update(agentItems)
                .set({
                  seq: seq++,
                  status: "completed",
                  data: sql`jsonb_set(${agentItems.data}, '{status}', '"stopped"')`,
                  updatedAt: now,
                })
                .where(eq(agentItems.id, task.id));
            }
          }),
        );
      return sessionId;
    }, failTransientStorage("ConversationDispatchRepo.stopTasksOf"));
    const cancelOpenForProcess = Effect.fnUntraced(function* (processId: SessionProcessId) {
      const now = yield* DateTime.nowAsDate;
      const rows = yield* db
        .update(agentRequests)
        .set({
          status: "cancelled",
          decision: sql`COALESCE(${agentRequests.decision}, 'cancel')`,
          decidedAt: sql`COALESCE(${agentRequests.decidedAt}, ${now})`,
          responseDelivery: sql`CASE WHEN ${agentRequests.responseDelivery} = 'sending' THEN 'failed' ELSE ${agentRequests.responseDelivery} END`,
        })
        .where(and(eq(agentRequests.processId, processId), eq(agentRequests.status, "pending")))
        .returning({ sessionId: agentRequests.sessionId });
      yield* db
        .update(agentTurns)
        .set({ status: "cancelled", endedAt: now })
        .where(
          and(
            eq(agentTurns.processId, processId),
            sql`${agentTurns.status} IN ('queued', 'running')`,
          ),
        );
      const stoppedTasks = yield* stopTasksOf(processId);
      const sessionId = rows[0]?.sessionId ?? stoppedTasks;
      if (sessionId !== null) yield* notify(sessionId);
    }, failTransientStorage("ConversationDispatchRepo.cancelOpenForProcess"));
    const requeueQueuedTurns = Effect.fnUntraced(function* (
      from: SessionProcessId,
      to: SessionProcessId,
    ) {
      const rows = yield* db
        .transaction((tx) =>
          Effect.gen(function* () {
            yield* lockAgentProcess(tx, from);
            const [process] = yield* tx
              .select({ sessionId: sessionProcesses.sessionId })
              .from(sessionProcesses)
              .where(eq(sessionProcesses.id, from));
            if (
              process === undefined ||
              (yield* historyAdmission(tx, process.sessionId))[0]?.fence != null
            )
              return [];
            return yield* tx
              .update(agentTurns)
              .set({ processId: to })
              .where(
                and(
                  eq(agentTurns.processId, from),
                  eq(agentTurns.status, "queued"),
                  isNull(agentTurns.withdrawnHistoryRevision),
                ),
              )
              .returning({ sessionId: agentTurns.sessionId });
          }),
        )
        .pipe(Effect.orDie);
      const first = rows[0];
      if (first !== undefined) yield* notify(first.sessionId);
    });
    return ConversationDispatchRepo.of({
      claimNextTurn,
      unsentClaim,
      bindOwnSend,
      putBackOwn,
      failOwn,
      failTurn,
      failUnconfirmedTurn,
      completeTurn,
      cancelOpenForTurn,
      cancelQueuedTurn,
      cancelOpenForProcess,
      requeueQueuedTurns,
    });
  });
  static readonly layer: Layer.Layer<ConversationDispatchRepo, never, MendDB | PgClient.PgClient> =
    Layer.effect(this, this.make);
}
