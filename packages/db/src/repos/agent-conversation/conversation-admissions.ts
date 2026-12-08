import { PgClient } from "@effect/sql-pg";
import { AgentTurnId, SessionMessageId, type SessionId, type SessionProcessId } from "@mend/domain";
import { HistoryAdmissionRefusedError, TurnSelection } from "@mend/domain/workbench";
import {
  MessageKeyConflictError,
  TurnSteerForbiddenError,
  messageOutcome,
  type MessageTurnReason,
  type SendMessageInput,
  type SessionMessageResult,
  AgentTurn,
  turnSteerSender,
  TURN_DELIVERY_UNCONFIRMED,
} from "@mend/domain/workbench";
import { and, eq, isNull } from "drizzle-orm";
import { DateTime, Effect, Layer } from "effect";
import * as Context from "effect/Context";

import { MendDB } from "../../client.ts";
import { failTransientStorage, type StorageUnavailable } from "../../errors.ts";
import { sessionMessages, agentTurns } from "../../schema/workbench.ts";
import {
  AgentTurnNotFoundError,
  type MessageAdmission,
  SessionStoppingError,
  type SteerMessage,
  type TurnMessage,
  lockAgentConversation,
  toTurn,
} from "../agent-conversation.ts";
import {
  bindMessage,
  historyAdmission,
  insertQueuedTurn,
  insertTurnSteer,
  isSteerMessage,
  isTurnMessage,
  lockOpenConversation,
  notifyCommittedIn,
  notifyIn,
  readMessage,
  readMessageWaitingStorage,
  readMessageKey,
  readsResuming,
  readsStarting,
  replayUnderLock,
  waitingTurnsOf,
  withdrawUntakenTurn,
} from "./internal.ts";

/**
 * The launch a waiting turn waits for: a session's first start, which reads `starting`, or a
 * resume of a settled session, whose row stays settled until its agent runs (SLNT-1666).
 */
export type WaitingTurnLaunch = "start" | "resume";

/** Messages entering a conversation: admitted as a turn or a steer, submitted, queued as the opening turn, and the turns waiting for a process taken, ended, re-keyed or withdrawn. */
export interface ConversationAdmissionsRepoShape {
  readonly messageByClientId: (
    input: SendMessageInput,
  ) => Effect.Effect<SessionMessageResult | null, MessageKeyConflictError>;
  readonly messageById: (
    id: SessionMessageId,
  ) => Effect.Effect<SessionMessageResult, StorageUnavailable>;
  readonly admitSteerMessage: (
    input: SendMessageInput,
    turnId: AgentTurnId,
  ) => Effect.Effect<
    MessageAdmission<SteerMessage>,
    | MessageKeyConflictError
    | SessionStoppingError
    | HistoryAdmissionRefusedError
    | AgentTurnNotFoundError
    | TurnSteerForbiddenError
  >;
  /**
   * A message as a turn queued on `processId`, or, with null, as a waiting turn (SLNT-1237):
   * queued for the session while its conversation starts, before any agent process of it is
   * hosted, and taken by the one that comes up (`takeWaitingTurns`). A waiting turn for a first
   * start (`waitingFor` "start") is admitted only while the session reads `starting`. One for a
   * resume ("resume", SLNT-1666) is admitted while the session reads settled, as a resumed
   * session does until its agent runs, or `starting`; the engine admits it only while that
   * resume is under way, and the resume ends what no process took. Otherwise
   * `SessionStoppingError`.
   */
  readonly admitTurnMessage: (
    input: SendMessageInput,
    processId: SessionProcessId | null,
    reason: MessageTurnReason,
    waitingFor?: WaitingTurnLaunch,
  ) => Effect.Effect<
    MessageAdmission<TurnMessage>,
    MessageKeyConflictError | SessionStoppingError | HistoryAdmissionRefusedError
  >;
  /** Cancels a message's turn that no process took; true when it did. */
  readonly withdrawMessageTurn: (
    id: AgentTurnId,
    processId: SessionProcessId,
  ) => Effect.Effect<boolean, StorageUnavailable>;
  /**
   * A launch's first message, recorded as the session's opening turn the moment the launch is
   * admitted (SLNT-1237): a waiting turn under the launch's correlation id, which the launch's
   * own submit with that id finds later (`submitTurn`). The turn the id already names when there
   * is one; null, and nothing written, when the session doesn't read `starting` (a resume of a
   * settled session submits its opening turn once its agent runs, as before).
   */
  readonly queueOpeningTurn: (
    sessionId: SessionId,
    input: string,
    author: string | null,
    launchCorrelationId: string,
  ) => Effect.Effect<AgentTurn | null, HistoryAdmissionRefusedError>;
  /** Every waiting turn of the session moves onto `to`, still queued, in order; how many. */
  readonly takeWaitingTurns: (sessionId: SessionId, to: SessionProcessId) => Effect.Effect<number>;
  /**
   * Every waiting turn of the session ends, `cancelled` or `failed`, with `error` saying why:
   * the session settled, was stopped, or started in a terminal before any process took them.
   */
  readonly endWaitingTurns: (
    sessionId: SessionId,
    end: { readonly status: "cancelled" | "failed"; readonly error: string },
  ) => Effect.Effect<number>;
  /** A waiting turn's launch correlation id becomes `to`: a relaunch minted a fresh one. */
  readonly rekeyWaitingTurn: (
    sessionId: SessionId,
    from: string,
    to: string,
  ) => Effect.Effect<void>;
  readonly submitTurn: (
    sessionId: SessionId,
    processId: SessionProcessId,
    input: string,
    author: string | null,
    launchCorrelationId?: string | null,
    selection?: TurnSelection,
  ) => Effect.Effect<AgentTurn, SessionStoppingError | HistoryAdmissionRefusedError>;
}

/** Messages entering a conversation: admitted as a turn or a steer, submitted, queued as the opening turn, and the turns waiting for a process taken, ended, re-keyed or withdrawn. */
export class ConversationAdmissionsRepo extends Context.Service<
  ConversationAdmissionsRepo,
  ConversationAdmissionsRepoShape
>()("@mend/db/repos/agent-conversation/ConversationAdmissionsRepo") {
  static readonly make: Effect.Effect<
    ConversationAdmissionsRepoShape,
    never,
    MendDB | PgClient.PgClient
  > = Effect.gen(function* () {
    const db = yield* MendDB;
    const pg = yield* PgClient.PgClient;
    const notify = notifyIn(db, pg);
    const notifyCommitted = notifyCommittedIn(db, pg);
    const messageByClientId = (input: SendMessageInput) => readMessageKey(db, input);
    const messageById = (id: SessionMessageId) =>
      readMessageWaitingStorage(db, eq(sessionMessages.id, id)).pipe(
        Effect.flatMap((row) =>
          row === null ? Effect.die(new Error("message disappeared")) : Effect.succeed(row.result),
        ),
      );
    /** A commit whose acknowledgement was lost: this attempt's own row is still its to deliver. */
    const recoverCommitted = <R extends SessionMessageResult>(
      input: SendMessageInput,
      messageId: SessionMessageId,
      cause: unknown,
      isOwn: (result: SessionMessageResult) => result is R,
    ): Effect.Effect<MessageAdmission<R>, MessageKeyConflictError> =>
      Effect.gen(function* () {
        const own = yield* readMessage(db, eq(sessionMessages.id, messageId));
        if (own !== null && isOwn(own.result)) return { _tag: "Created", result: own.result };
        const replay = yield* readMessageKey(db, input);
        if (replay === null) return yield* Effect.die(cause);
        return { _tag: "Replay", result: replay };
      });
    const admitSteerMessage = Effect.fnUntraced(function* (
      input: SendMessageInput,
      turnId: AgentTurnId,
    ) {
      const messageId = SessionMessageId.make(crypto.randomUUID());
      const admitted = yield* db
        .transaction((tx) =>
          Effect.gen(function* () {
            const replay = yield* replayUnderLock(tx, input);
            if (replay !== null) return replay;
            if (!(yield* lockOpenConversation(tx, input.sessionId, input.historyPosition)))
              return yield* new SessionStoppingError({
                sessionId: input.sessionId,
              });
            const [turn] = yield* tx
              .select()
              .from(agentTurns)
              .where(eq(agentTurns.id, turnId))
              .for("update");
            if (turn === undefined || turn.sessionId !== input.sessionId)
              return yield* new AgentTurnNotFoundError({ turnId });
            const sender = turnSteerSender(turn);
            if (sender !== input.sender)
              return yield* new TurnSteerForbiddenError({
                turnId: turn.id,
                reason: sender === null ? "no-sender" : "not-sender",
                message: "Only this turn's sender may steer it.",
              });
            const steer = yield* insertTurnSteer(tx, toTurn(turn), {
              turnId: turn.id,
              author: input.sender,
              input: input.input,
              ...(input.selection === undefined ? {} : { selection: input.selection }),
              clientSteerId: null,
            });
            const result = messageOutcome({ _tag: "Steer", messageId, steer }, null);
            yield* bindMessage(tx, input, result, null);
            return { _tag: "Created", result } as const;
          }),
        )
        .pipe(
          Effect.catchTag("EffectDrizzleQueryError", (error) => Effect.die(error)),
          Effect.catchTag("SqlError", (error) =>
            recoverCommitted(input, messageId, error, isSteerMessage),
          ),
        );
      if (admitted._tag === "Created") yield* notifyCommitted(input.sessionId);
      return admitted;
    });
    const admitTurnMessage = Effect.fnUntraced(function* (
      input: SendMessageInput,
      processId: SessionProcessId | null,
      reason: MessageTurnReason,
      waitingFor: WaitingTurnLaunch = "start",
    ) {
      const messageId = SessionMessageId.make(crypto.randomUUID());
      const admitted = yield* db
        .transaction((tx) =>
          Effect.gen(function* () {
            const replay = yield* replayUnderLock(tx, input);
            if (replay !== null) return replay;
            const open = yield* lockOpenConversation(tx, input.sessionId, input.historyPosition);
            const admits =
              processId !== null
                ? open
                : waitingFor === "start"
                  ? open && (yield* readsStarting(tx, input.sessionId))
                  : yield* readsResuming(tx, input.sessionId);
            if (!admits)
              return yield* new SessionStoppingError({
                sessionId: input.sessionId,
              });
            const turn = yield* insertQueuedTurn(tx, {
              sessionId: input.sessionId,
              processId,
              input: input.input,
              ...(input.selection === undefined ? {} : { selection: input.selection }),
              author: input.sender,
              launchCorrelationId: null,
            });
            const result = messageOutcome({ _tag: "Turn", messageId, turn }, reason);
            yield* bindMessage(tx, input, result, reason);
            return { _tag: "Created", result } as const;
          }),
        )
        .pipe(
          Effect.catchTag("EffectDrizzleQueryError", (error) => Effect.die(error)),
          Effect.catchTag("SqlError", (error) =>
            recoverCommitted(input, messageId, error, isTurnMessage),
          ),
        );
      if (admitted._tag === "Created") yield* notifyCommitted(input.sessionId);
      return admitted;
    });
    const withdrawMessageTurn = Effect.fnUntraced(function* (
      id: AgentTurnId,
      processId: SessionProcessId,
    ) {
      const withdrawn = yield* withdrawUntakenTurn(db, id, processId);
      if (withdrawn !== null) yield* notify(withdrawn.sessionId);
      return withdrawn !== null;
    }, failTransientStorage("ConversationAdmissionsRepo.withdrawMessageTurn"));
    const queueOpeningTurn = Effect.fnUntraced(function* (
      sessionId: SessionId,
      input: string,
      author: string | null,
      launchCorrelationId: string,
    ) {
      const queued = yield* db
        .transaction((tx) =>
          Effect.gen(function* () {
            if (
              !(yield* lockOpenConversation(tx, sessionId)) ||
              !(yield* readsStarting(tx, sessionId))
            )
              return null;
            const [existing] = yield* tx
              .select()
              .from(agentTurns)
              .where(
                and(
                  eq(agentTurns.sessionId, sessionId),
                  eq(agentTurns.launchCorrelationId, launchCorrelationId),
                ),
              )
              .limit(1);
            if (existing !== undefined) return { turn: toTurn(existing), created: false };
            const turn = yield* insertQueuedTurn(tx, {
              sessionId,
              processId: null,
              input,
              author,
              launchCorrelationId,
            });
            return { turn, created: true };
          }),
        )
        .pipe(
          Effect.catchTag("EffectDrizzleQueryError", Effect.die),
          Effect.catchTag("SqlError", Effect.die),
        );
      if (queued === null) return null;
      if (queued.created) yield* notify(sessionId);
      return queued.turn;
    });
    const takeWaitingTurns = Effect.fnUntraced(function* (
      sessionId: SessionId,
      to: SessionProcessId,
    ) {
      const rows = yield* db
        .transaction((tx) =>
          Effect.gen(function* () {
            yield* lockAgentConversation(tx, sessionId);
            // A history operation fences the conversation: nothing moves while it runs, as for
            // `requeueQueuedTurns`.
            if ((yield* historyAdmission(tx, sessionId))[0]?.fence != null) return [];
            return yield* tx
              .update(agentTurns)
              .set({ processId: to })
              .where(and(waitingTurnsOf(sessionId), isNull(agentTurns.withdrawnHistoryRevision)))
              .returning({ id: agentTurns.id });
          }),
        )
        .pipe(Effect.orDie);
      if (rows.length > 0) yield* notify(sessionId);
      return rows.length;
    });
    const endWaitingTurns = Effect.fnUntraced(function* (
      sessionId: SessionId,
      end: { readonly status: "cancelled" | "failed"; readonly error: string },
    ) {
      const rows = yield* db
        .transaction((tx) =>
          Effect.gen(function* () {
            yield* lockAgentConversation(tx, sessionId);
            return yield* tx
              .update(agentTurns)
              .set({ status: end.status, error: end.error, endedAt: yield* DateTime.nowAsDate })
              .where(waitingTurnsOf(sessionId))
              .returning({ id: agentTurns.id });
          }),
        )
        .pipe(Effect.orDie);
      if (rows.length > 0) yield* notify(sessionId);
      return rows.length;
    });
    const rekeyWaitingTurn = Effect.fnUntraced(function* (
      sessionId: SessionId,
      from: string,
      to: string,
    ) {
      yield* db
        .update(agentTurns)
        .set({ launchCorrelationId: to })
        .where(and(waitingTurnsOf(sessionId), eq(agentTurns.launchCorrelationId, from)))
        .pipe(Effect.orDie);
    });
    const submitTurn = Effect.fnUntraced(function* (
      sessionId: SessionId,
      processId: SessionProcessId,
      input: string,
      author: string | null,
      launchCorrelationId: string | null = null,
      selection?: TurnSelection,
    ) {
      const created = yield* db
        .transaction((tx) =>
          Effect.gen(function* () {
            if (!(yield* lockOpenConversation(tx, sessionId))) {
              return { _tag: "stopping" } as const;
            }
            if (launchCorrelationId !== null) {
              const [existing] = yield* tx
                .select()
                .from(agentTurns)
                .where(
                  and(
                    eq(agentTurns.sessionId, sessionId),
                    eq(agentTurns.launchCorrelationId, launchCorrelationId),
                  ),
                )
                .limit(1);
              if (existing !== undefined) {
                // A turn whose delivery was never confirmed may have reached the agent: its
                // words say Mend will not send it again, so a retry with its key does not
                // either (SLNT-1022). The person can still send the message again themselves.
                const unconfirmed =
                  existing.status === "failed" && existing.error === TURN_DELIVERY_UNCONFIRMED;
                if (
                  existing.withdrawnHistoryRevision === null &&
                  existing.providerTurnId === null &&
                  !unconfirmed &&
                  (existing.processId !== processId ||
                    existing.status === "failed" ||
                    existing.status === "cancelled")
                ) {
                  const [requeued] = yield* tx
                    .update(agentTurns)
                    .set({
                      processId,
                      status: "queued",
                      error: null,
                      startedAt: null,
                      endedAt: null,
                    })
                    .where(eq(agentTurns.id, existing.id))
                    .returning();
                  if (requeued === undefined) {
                    return yield* Effect.die(new Error("agent turn requeue returned no row"));
                  }
                  return toTurn(requeued);
                }
                return toTurn(existing);
              }
            }
            return yield* insertQueuedTurn(tx, {
              sessionId,
              processId,
              input,
              author,
              launchCorrelationId,
              ...(selection === undefined ? {} : { selection }),
            });
          }),
        )
        .pipe(
          Effect.catchTag("EffectDrizzleQueryError", Effect.die),
          Effect.catchTag("SqlError", Effect.die),
        );
      if (!(created instanceof AgentTurn)) return yield* new SessionStoppingError({ sessionId });
      yield* notify(sessionId);
      return created;
    });
    return ConversationAdmissionsRepo.of({
      messageByClientId,
      messageById,
      admitSteerMessage,
      admitTurnMessage,
      withdrawMessageTurn,
      queueOpeningTurn,
      takeWaitingTurns,
      endWaitingTurns,
      rekeyWaitingTurn,
      submitTurn,
    });
  });
  static readonly layer: Layer.Layer<
    ConversationAdmissionsRepo,
    never,
    MendDB | PgClient.PgClient
  > = Layer.effect(this, this.make);
}
