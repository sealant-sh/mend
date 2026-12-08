import { PgClient } from "@effect/sql-pg";
import {
  AgentTurnId,
  AgentTurnSteerId,
  type ClientMessageId,
  type SessionId,
  type SessionProcessId,
} from "@mend/domain";
import {
  HistoryAdmissionRefusedError,
  type HistoryPosition,
  TurnSelection,
  turnSelectionOf,
  selectionMatches,
} from "@mend/domain/workbench";
import {
  MessageKeyConflictError,
  messageOutcome,
  type MessageTurnReason,
  type SendMessageInput,
  type SessionMessageResult,
  AgentItem,
  AgentRequest,
  AgentTurn,
  importedTurnProcessIdOf,
  AgentTurnSteer,
  AgentTurnSteerDelivery,
  ConversationSteer,
  ConversationTurn,
  turnSteerSender,
} from "@mend/domain/workbench";
import { currentTraceCarrier } from "@mend/telemetry";
import { and, eq, gte, inArray, lte, isNotNull, isNull, max, or, sql, type SQL } from "drizzle-orm";
import { DateTime, Effect, Schema } from "effect";

import { type MendDatabase } from "../../client.ts";
import { failTransientStorage } from "../../errors.ts";
import {
  worktrees,
  sessionMessages,
  agentItems,
  agentRequests,
  agentSessions,
  agentTurns,
  agentTurnSteers,
} from "../../schema/workbench.ts";
import {
  type AdmitTurnSteerInput,
  type DispatchClaim,
  type HarnessTurn,
  type HarnessTurnEnd,
  type HarnessTurnOpening,
  type HistoryRange,
  type SteerMessage,
  type TurnMessage,
  lockAgentConversation,
  notifyAgentConversation,
  tryNotifyAgentConversation,
  toTurn,
} from "../agent-conversation.ts";

/** A process claim never takes the shared worktree lock after its process lock. */
export const lockAgentProcess = (tx: Pick<MendDatabase, "execute">, processId: SessionProcessId) =>
  Effect.gen(function* () {
    yield* tx.execute(
      sql`SELECT pg_advisory_xact_lock(hashtext('mend:history-worktree:' || s.worktree_id)) FROM session_processes p JOIN agent_sessions s ON s.id=p.session_id WHERE p.id=${processId}`,
    );
    yield* tx.execute(
      sql`SELECT pg_advisory_xact_lock(hashtext(${`mend:agent-process:${processId}`}))`,
    );
  });

export const historyAdmission = (tx: Pick<MendDatabase, "select">, sessionId: SessionId) =>
  tx
    .select({
      historyRevision: agentSessions.historyRevision,
      worktreeEpoch: worktrees.historyEpoch,
      fence: worktrees.historyOperationId,
    })
    .from(agentSessions)
    .innerJoin(worktrees, eq(worktrees.id, agentSessions.worktreeId))
    .where(eq(agentSessions.id, sessionId));

export const assertHistoryAdmission = Effect.fnUntraced(function* (
  tx: Pick<MendDatabase, "select">,
  sessionId: SessionId,
  expected?: HistoryPosition,
) {
  const [position] = yield* historyAdmission(tx, sessionId);
  if (position?.fence !== null && position?.fence !== undefined)
    return yield* new HistoryAdmissionRefusedError({
      sessionId,
      reason: "history_operation_in_progress",
      message:
        "A history operation is in progress for this worktree. Your message was not admitted. Keep your words and try again after it finishes.",
    });
  if (
    expected !== undefined &&
    (position === undefined ||
      expected.historyRevision !== position.historyRevision ||
      expected.worktreeEpoch !== position.worktreeEpoch)
  )
    return yield* new HistoryAdmissionRefusedError({
      sessionId,
      reason: "stale_history",
      message:
        "History or files changed since this message was prepared. Review the current conversation and explicitly resume or edit your saved draft.",
    });
});

/** The row a dispatch claimed: its process, stamped with its attempt. */
export const heldBy = (claim: DispatchClaim): SQL | undefined =>
  and(
    eq(agentTurns.processId, claim.processId),
    claim.attempt === null
      ? isNull(agentTurns.dispatchAttemptId)
      : eq(agentTurns.dispatchAttemptId, claim.attempt),
  );

/** Unbound, or bound only to the id the claim's own send may have bound. */
export const unsentOrBoundTo = (bound: string | null): SQL | undefined =>
  bound === null
    ? isNull(agentTurns.providerTurnId)
    : or(isNull(agentTurns.providerTurnId), eq(agentTurns.providerTurnId, bound));

export const harnessTurnRow = (tx: ConversationTx, sessionId: SessionId, providerTurnId: string) =>
  tx
    .select()
    .from(agentTurns)
    .where(and(eq(agentTurns.sessionId, sessionId), eq(agentTurns.providerTurnId, providerTurnId)))
    .limit(1);

export const recorded = (turn: AgentTurn): HarnessTurnOpening => ({
  _tag: "Recorded",
  turn,
});

export const SLOT_HELD: HarnessTurnOpening = { _tag: "SlotHeld" };

export const steerKeyLockKey = (author: string, clientSteerId: string): string =>
  `mend:steer:${author}:${clientSteerId}`;

/** The later of two times, either of which may be missing. */
export const later = (a: Date | null, b: Date | null): Date | null =>
  a === null ? b : b === null || a >= b ? a : b;

export const toSteer = (row: typeof agentTurnSteers.$inferSelect): AgentTurnSteer =>
  new AgentTurnSteer({
    ...row,
    delivery: Schema.decodeUnknownSync(AgentTurnSteerDelivery)(row.delivery),
    selection: Schema.decodeUnknownSync(Schema.NullOr(TurnSelection))(row.selection),
  });

export const toItem = (row: typeof agentItems.$inferSelect): AgentItem =>
  new AgentItem({
    ...row,
    processId: row.processId ?? importedTurnProcessIdOf(row.sessionId),
  });

export const toRequest = (row: typeof agentRequests.$inferSelect): AgentRequest =>
  new AgentRequest(row);

/** The turns of a history range, as a condition on `agent_turns`. */
export const inRange = (range: HistoryRange) =>
  and(
    range.from === null ? undefined : gte(agentTurns.ordinal, range.from),
    range.to === null ? undefined : lte(agentTurns.ordinal, range.to),
  );

/**
 * Turns with their steers, in order, as the conversation shows them. A steer queued into a later
 * turn names it (`fromSteer`); `origins` adds the steers sent from turns the rows do not hold.
 */
export const conversationTurnsOf = (
  rows: ReadonlyArray<{
    readonly turn: typeof agentTurns.$inferSelect;
    readonly steer: typeof agentTurnSteers.$inferSelect | null;
  }>,
  origins: ReadonlyArray<{
    readonly id: AgentTurnSteerId;
    readonly queuedTurnId: AgentTurnId | null;
  }>,
  /** The key each turn's or steer's message was sent under, so a pending message meets it. */
  keyOf: ReadonlyMap<string, ClientMessageId>,
): ReadonlyArray<ConversationTurn> => {
  const grouped = new Map<
    AgentTurnId,
    { turn: typeof agentTurns.$inferSelect; steers: Array<ConversationSteer> }
  >();
  const from = new Map<AgentTurnId, AgentTurnSteerId>();
  for (const origin of origins)
    if (origin.queuedTurnId !== null) from.set(origin.queuedTurnId, origin.id);
  for (const row of rows) {
    const entry = grouped.get(row.turn.id) ?? { turn: row.turn, steers: [] };
    if (row.steer !== null) {
      const steer = new ConversationSteer({
        ...toSteer(row.steer),
        clientMessageId: keyOf.get(row.steer.id) ?? null,
      });
      entry.steers.push(steer);
      if (steer.queuedTurnId !== null) from.set(steer.queuedTurnId, steer.id);
    }
    grouped.set(row.turn.id, entry);
  }
  return [...grouped.values()].map(
    ({ turn, steers }) =>
      new ConversationTurn({
        ...toTurn(turn),
        clientMessageId: keyOf.get(turn.id) ?? null,
        steerSender: turnSteerSender(turn),
        steers,
        fromSteer: from.get(turn.id) ?? null,
      }),
  );
};

export type ConversationTx = Pick<MendDatabase, "select" | "insert" | "execute">;

export const lockOpenConversation = Effect.fnUntraced(function* (
  tx: ConversationTx,
  sessionId: SessionId,
  expected?: HistoryPosition,
) {
  yield* lockAgentConversation(tx, sessionId);
  yield* assertHistoryAdmission(tx, sessionId, expected);
  const [stopping] = yield* tx
    .select({ id: agentSessions.id })
    .from(agentSessions)
    .where(
      and(
        eq(agentSessions.id, sessionId),
        or(isNotNull(agentSessions.idleStoppedAt), isNotNull(agentSessions.settledAt)),
      ),
    );
  return stopping === undefined;
});

/**
 * Whether the session reads `starting` and nothing has settled or idle-stopped it: the only time
 * a waiting turn is admitted (SLNT-1237). Read under the conversation's lock, which `settle`'s end
 * of the waiting turns takes too, so a waiting turn is either admitted before they end or refused.
 */
export const readsStarting = Effect.fnUntraced(function* (
  tx: ConversationTx,
  sessionId: SessionId,
) {
  const [starting] = yield* tx
    .select({ id: agentSessions.id })
    .from(agentSessions)
    .where(
      and(
        eq(agentSessions.id, sessionId),
        eq(agentSessions.status, "starting"),
        isNull(agentSessions.settledAt),
        isNull(agentSessions.idleStoppedAt),
      ),
    );
  return starting !== undefined;
});

/**
 * Whether the session reads as a resume of it may: settled, as a resumed session reads until its
 * agent runs, or `starting`; never `stopping` or live. Under the conversation's lock, like
 * `readsStarting` (SLNT-1666).
 */
export const readsResuming = Effect.fnUntraced(function* (
  tx: ConversationTx,
  sessionId: SessionId,
) {
  const [resuming] = yield* tx
    .select({ id: agentSessions.id })
    .from(agentSessions)
    .where(
      and(
        eq(agentSessions.id, sessionId),
        or(isNotNull(agentSessions.settledAt), eq(agentSessions.status, "starting")),
      ),
    );
  return resuming !== undefined;
});

/** A waiting turn of the session: queued for it, no process holds it, not imported (SLNT-1237). */
export const waitingTurnsOf = (sessionId: SessionId) =>
  and(
    eq(agentTurns.sessionId, sessionId),
    isNull(agentTurns.processId),
    eq(agentTurns.imported, false),
    eq(agentTurns.status, "queued"),
  );

export const admittedSelection = Effect.fnUntraced(function* (
  tx: ConversationTx,
  sessionId: SessionId,
  selection: TurnSelection | null | undefined,
) {
  if (selection !== undefined) return selection;
  const [session] = yield* tx
    .select({
      harness: agentSessions.harness,
      model: agentSessions.model,
      effort: agentSessions.effort,
    })
    .from(agentSessions)
    .where(eq(agentSessions.id, sessionId));
  return session === undefined
    ? null
    : turnSelectionOf(session.harness, session.model, session.effort);
});

export const insertQueuedTurn = Effect.fnUntraced(function* (
  tx: ConversationTx,
  turn: {
    readonly sessionId: SessionId;
    /** Null: a waiting turn, queued for the session before any process of it is hosted. */
    readonly processId: SessionProcessId | null;
    readonly input: string;
    readonly author: string | null;
    readonly launchCorrelationId: string | null;
    readonly selection?: TurnSelection | null;
  },
) {
  const [position] = yield* tx
    .select({ value: max(agentTurns.ordinal) })
    .from(agentTurns)
    .where(eq(agentTurns.sessionId, turn.sessionId));
  const [row] = yield* tx
    .insert(agentTurns)
    .values({
      ...turn,
      bornHistoryRevision: (yield* historyAdmission(tx, turn.sessionId))[0]?.historyRevision ?? 0,
      selection: yield* admittedSelection(tx, turn.sessionId, turn.selection),
      id: AgentTurnId.make(crypto.randomUUID()),
      ordinal: (position?.value ?? -1) + 1,
      status: "queued",
      // The trace whoever queued it was in: its dispatch and completion continue it.
      traceContext: (yield* currentTraceCarrier) ?? null,
    })
    .returning();
  if (row === undefined) return yield* Effect.die(new Error("agent turn insert returned no row"));
  return toTurn(row);
});

export const insertTurnSteer = Effect.fnUntraced(function* (
  tx: ConversationTx,
  target: AgentTurn,
  input: AdmitTurnSteerInput,
) {
  const [position] = yield* tx
    .select({ value: max(agentTurnSteers.ordinal) })
    .from(agentTurnSteers)
    .where(eq(agentTurnSteers.turnId, target.id));
  const [row] = yield* tx
    .insert(agentTurnSteers)
    .values({
      id: AgentTurnSteerId.make(crypto.randomUUID()),
      sessionId: target.sessionId,
      processId: target.processId,
      turnId: target.id,
      author: input.author,
      ordinal: (position?.value ?? -1) + 1,
      input: input.input,
      selection: yield* admittedSelection(tx, target.sessionId, input.selection),
      delivery: { _tag: "Sending" },
      clientSteerId: input.clientSteerId,
    })
    .returning();
  if (row === undefined) return yield* Effect.die(new Error("steer insert returned no row"));
  return toSteer(row);
});

export const isSteerMessage = (result: SessionMessageResult): result is SteerMessage =>
  result._tag === "Steer";

export const isTurnMessage = (result: SessionMessageResult): result is TurnMessage =>
  result._tag === "Turn";

export const bindMessage = (
  tx: ConversationTx,
  input: SendMessageInput,
  result: SessionMessageResult,
  reason: MessageTurnReason | null,
) =>
  tx.insert(sessionMessages).values({
    id: result.messageId,
    sessionId: input.sessionId,
    author: input.sender,
    clientMessageId: input.clientMessageId,
    queueRequested: input.intent === "queue",
    turnId: result._tag === "Turn" ? result.turn.id : null,
    steerId: result._tag === "Steer" ? result.steer.id : null,
    turnReason: reason,
  });

/** Cancels a turn no process took: still queued on `processId`, never claimed or sent. */
export const withdrawUntakenTurn = Effect.fnUntraced(function* (
  db: Pick<MendDatabase, "update">,
  id: AgentTurnId,
  processId: SessionProcessId,
) {
  const [turn] = yield* db
    .update(agentTurns)
    .set({
      status: "cancelled",
      endedAt: yield* DateTime.nowAsDate,
      error: "The conversation's process ended before taking this turn.",
    })
    .where(
      and(
        eq(agentTurns.id, id),
        eq(agentTurns.processId, processId),
        eq(agentTurns.status, "queued"),
        isNull(agentTurns.startedAt),
        isNull(agentTurns.providerTurnId),
      ),
    )
    .returning({ sessionId: agentTurns.sessionId });
  return turn ?? null;
});

const readMessageRow = Effect.fnUntraced(function* (tx: Pick<MendDatabase, "select">, where: SQL) {
  const [row] = yield* tx
    .select()
    .from(sessionMessages)
    .leftJoin(agentTurns, eq(sessionMessages.turnId, agentTurns.id))
    .leftJoin(agentTurnSteers, eq(sessionMessages.steerId, agentTurnSteers.id))
    .where(where)
    .limit(1);
  if (row === undefined) return null;
  const binding = row.session_messages;
  if (row.agent_turns !== null)
    return {
      binding,
      result: messageOutcome(
        {
          _tag: "Turn",
          messageId: binding.id,
          turn: toTurn(row.agent_turns),
        },
        binding.turnReason,
      ),
    };
  if (row.agent_turn_steers !== null)
    return {
      binding,
      result: messageOutcome(
        {
          _tag: "Steer",
          messageId: binding.id,
          steer: toSteer(row.agent_turn_steers),
        },
        null,
      ),
    };
  return yield* Effect.die(new Error("message target disappeared"));
});

/** A session message and what it became, by `where`; null when no message matches. */
export const readMessage = (tx: Pick<MendDatabase, "select">, where: SQL) =>
  readMessageRow(tx, where).pipe(Effect.orDie);

/** `readMessage` for a caller that waits storage out: `StorageUnavailable` while it is away. */
export const readMessageWaitingStorage = (tx: Pick<MendDatabase, "select">, where: SQL) =>
  readMessageRow(tx, where).pipe(failTransientStorage("readMessage"));

export const readMessageKey = Effect.fnUntraced(function* (
  tx: Pick<MendDatabase, "select">,
  input: SendMessageInput,
) {
  if (input.clientMessageId === null) return null;
  const existing = yield* readMessage(
    tx,
    sql`${sessionMessages.author} = ${input.sender} AND ${sessionMessages.clientMessageId} = ${input.clientMessageId}`,
  );
  if (existing === null) return null;
  const { binding, result } = existing;
  const words = result._tag === "Turn" ? result.turn.input : result.steer.input;
  if (
    binding.sessionId !== input.sessionId ||
    words !== input.input ||
    !selectionMatches(
      input.selection,
      result._tag === "Turn" ? result.turn.selection : result.steer.selection,
    ) ||
    binding.queueRequested !== (input.intent === "queue")
  )
    return yield* new MessageKeyConflictError({
      clientMessageId: input.clientMessageId,
      message: "This message key was already used for another request.",
    });
  return result;
});

export const replayUnderLock = Effect.fnUntraced(function* (
  tx: ConversationTx,
  input: SendMessageInput,
) {
  if (input.clientMessageId === null) return null;
  yield* tx.execute(
    sql`select pg_advisory_xact_lock(hashtext(${`mend:message:${input.sender}:${input.clientMessageId.toLowerCase()}`}))`,
  );
  const replay = yield* readMessageKey(tx, input);
  return replay === null ? null : ({ _tag: "Replay", result: replay } as const);
});

export const insertHarnessTurn = Effect.fnUntraced(function* (
  tx: ConversationTx,
  sessionId: SessionId,
  processId: SessionProcessId,
  harness: HarnessTurn,
  ended: HarnessTurnEnd | null,
) {
  const [position] = yield* tx
    .select({ value: max(agentTurns.ordinal) })
    .from(agentTurns)
    .where(eq(agentTurns.sessionId, sessionId));
  const now = yield* DateTime.nowAsDate;
  const [row] = yield* tx
    .insert(agentTurns)
    .values({
      id: AgentTurnId.make(crypto.randomUUID()),
      sessionId,
      processId,
      ordinal: (position?.value ?? -1) + 1,
      author: null,
      origin: "harness",
      bornHistoryRevision: (yield* historyAdmission(tx, sessionId))[0]?.historyRevision ?? 0,
      input: harness.reason,
      status: ended?.status ?? "running",
      providerTurnId: harness.providerTurnId,
      usage: ended?.usage ?? null,
      error: ended?.error ?? null,
      billedUserId: harness.payer.userId,
      billedAccountId: harness.payer.accountId,
      billedAccountName: harness.payer.accountName,
      startedAt: now,
      endedAt: ended === null ? null : now,
    })
    .returning();
  if (row === undefined) return yield* Effect.die(new Error("harness turn insert returned no row"));
  return toTurn(row);
});

export const notifyIn = (db: MendDatabase, pg: PgClient.PgClient) => (sessionId: SessionId) =>
  notifyAgentConversation(db, pg, sessionId);

/**
 * A change already committed is its caller's to act on, whether or not feeds heard of it: storage
 * briefly unreachable is logged and passed over. A defect is a bug, and fails the caller.
 */
export const notifyCommittedIn =
  (db: MendDatabase, pg: PgClient.PgClient) =>
  (sessionId: SessionId): Effect.Effect<void> =>
    tryNotifyAgentConversation(db, pg, sessionId).pipe(
      Effect.catchTag("StorageUnavailable", () =>
        Effect.logWarning("conversation: a committed change's notification failed").pipe(
          Effect.annotateLogs({ sessionId }),
        ),
      ),
    );

export const byTurnIdIn = (db: MendDatabase) =>
  Effect.fnUntraced(function* (id: AgentTurnId) {
    const [row] = yield* db.select().from(agentTurns).where(eq(agentTurns.id, id)).limit(1);
    return row === undefined ? null : toTurn(row);
  }, failTransientStorage("byTurnId"));

/**
 * The keys a session's messages were sent under, by the turn or steer each became: every one
 * of the session's (`scope` null), or only those of the named turns and steers.
 */
export const messageKeysOfIn = (db: MendDatabase) =>
  Effect.fnUntraced(function* (
    sessionId: SessionId,
    scope: {
      readonly turnIds: ReadonlyArray<AgentTurnId>;
      readonly steerIds: ReadonlyArray<AgentTurnSteerId>;
    } | null,
  ) {
    const keyed = isNotNull(sessionMessages.clientMessageId);
    const keys =
      scope !== null && scope.turnIds.length === 0 && scope.steerIds.length === 0
        ? []
        : yield* db
            .select({
              turnId: sessionMessages.turnId,
              steerId: sessionMessages.steerId,
              clientMessageId: sessionMessages.clientMessageId,
            })
            .from(sessionMessages)
            .where(
              scope === null
                ? and(eq(sessionMessages.sessionId, sessionId), keyed)
                : and(
                    keyed,
                    or(
                      scope.turnIds.length === 0
                        ? undefined
                        : inArray(sessionMessages.turnId, [...scope.turnIds]),
                      scope.steerIds.length === 0
                        ? undefined
                        : inArray(sessionMessages.steerId, [...scope.steerIds]),
                    ),
                  ),
            )
            .pipe(Effect.orDie);
    const keyOf = new Map<string, ClientMessageId>();
    for (const key of keys) {
      if (key.clientMessageId === null) continue;
      if (key.turnId !== null) keyOf.set(key.turnId, key.clientMessageId);
      if (key.steerId !== null) keyOf.set(key.steerId, key.clientMessageId);
    }
    return keyOf;
  });
