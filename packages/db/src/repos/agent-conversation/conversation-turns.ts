import { PgClient } from "@effect/sql-pg";
import {
  AgentTurnId,
  type ChangeLandingId,
  type SessionId,
  type SessionProcessId,
} from "@mend/domain";
import {
  AgentTurn,
  ConversationTurn,
  OPEN_AGENT_TURN_STATUSES,
  MemoryLimitHit,
  type RequestIntentReading,
  type TurnLanding,
  type TurnPayer,
} from "@mend/domain/workbench";
import { and, asc, eq, gt, inArray, isNotNull, isNull, max, notInArray, sql } from "drizzle-orm";
import { DateTime, Effect, Layer } from "effect";
import * as Context from "effect/Context";
import { failTransientStorage, type StorageUnavailable } from "../../errors.ts";

import { MendDB } from "../../client.ts";
import { agentItems, agentTurns, agentTurnSteers } from "../../schema/workbench.ts";
import {
  type AgentTaskActivity,
  AgentTurnNotFoundError,
  type HarnessTurnEnd,
  type HarnessTurnOpening,
  lockAgentConversation,
  toTurn,
} from "../agent-conversation.ts";
import {
  SLOT_HELD,
  byTurnIdIn,
  conversationTurnsOf,
  harnessTurnRow,
  historyAdmission,
  insertHarnessTurn,
  lockAgentProcess,
  messageKeysOfIn,
  notifyCommittedIn,
  notifyIn,
  recorded,
} from "./internal.ts";

/** A conversation's turns read back, a turn the harness opened on its own, and the facts written on a turn beside its status: payer, memory limit, intent, landing and task activity. */
export interface ConversationTurnsRepoShape {
  readonly byTurnId: (id: AgentTurnId) => Effect.Effect<AgentTurn | null, StorageUnavailable>;
  /** The trace context the turn was queued in, as stored: null for none or an older turn. */
  readonly traceOf: (id: AgentTurnId) => Effect.Effect<unknown>;
  readonly byLaunchCorrelation: (
    sessionId: SessionId,
    launchCorrelationId: string,
  ) => Effect.Effect<AgentTurn | null>;
  readonly byProviderTurnId: (
    sessionId: SessionId,
    providerTurnId: string,
  ) => Effect.Effect<AgentTurn | null>;
  readonly listTurns: (
    sessionId: SessionId,
  ) => Effect.Effect<ReadonlyArray<AgentTurn>, StorageUnavailable>;
  /**
   * Whether a turn of the session after `ordinal` has been taken to be sent (its `started_at`,
   * which a claim stamps and a put-back clears): a turn's checkpoint taken from here on may hold
   * that turn's changes too (SLNT-1263).
   */
  readonly turnSentAfter: (sessionId: SessionId, ordinal: number) => Effect.Effect<boolean>;
  readonly listConversationTurns: (
    sessionId: SessionId,
  ) => Effect.Effect<ReadonlyArray<ConversationTurn>>;
  /**
   * The background tasks one agent process reported (`task` items): how many still run, and
   * when any last changed.
   */
  readonly taskActivity: (processId: SessionProcessId) => Effect.Effect<AgentTaskActivity>;
  /**
   * Record whose login a sent turn ran on (docs/adr/0013, "Every turn records its payer"),
   * replacing what a previous send of the same turn recorded.
   */
  readonly setTurnPayer: (
    id: AgentTurnId,
    payer: TurnPayer,
  ) => Effect.Effect<AgentTurn, AgentTurnNotFoundError>;
  /**
   * The workspace reached its memory limit during the turn (SLNT-1233): what the kernel
   * stopped, said under the turn. Replaced whole; the turn's status is left as it is.
   */
  readonly setTurnMemoryLimit: (
    id: AgentTurnId,
    hit: MemoryLimitHit,
  ) => Effect.Effect<AgentTurn, AgentTurnNotFoundError>;
  /**
   * What the turn's request asked for (docs/adr/0007-landing.md), read once per turn and
   * replaced whole when read again.
   */
  readonly setTurnIntent: (
    id: AgentTurnId,
    reading: RequestIntentReading,
  ) => Effect.Effect<AgentTurn, AgentTurnNotFoundError>;
  /**
   * Claim an ended turn for the automatic-landing decision (docs/adr/0007-landing.md), once:
   * the turn when this call claimed it, null when it is still open, already claimed, or gone.
   */
  readonly claimTurnLanding: (id: AgentTurnId) => Effect.Effect<AgentTurn | null>;
  /** Record what Mend decided about a claimed turn, and the landing it started, if any. */
  readonly decideTurnLanding: (
    id: AgentTurnId,
    landing: TurnLanding,
    landingId: ChangeLandingId | null,
  ) => Effect.Effect<AgentTurn, AgentTurnNotFoundError>;
  /** Every queued or running turn, oldest first. */
  readonly openTurns: (sessionId: SessionId) => Effect.Effect<ReadonlyArray<AgentTurn>>;
  /**
   * Record a turn the harness opened on its own, running, or ended when `ended` says how. It never
   * moves another turn: while one runs on the process it is not recorded running (SlotHeld).
   * Idempotent by provider turn id.
   */
  readonly openHarnessTurn: (
    sessionId: SessionId,
    processId: SessionProcessId,
    providerTurnId: string,
    reason: string,
    /** Whose login the workspace held when the harness opened it. */
    payer: TurnPayer,
    ended?: HarnessTurnEnd,
  ) => Effect.Effect<HarnessTurnOpening>;
}

/** A conversation's turns read back, a turn the harness opened on its own, and the facts written on a turn beside its status: payer, memory limit, intent, landing and task activity. */
export class ConversationTurnsRepo extends Context.Service<
  ConversationTurnsRepo,
  ConversationTurnsRepoShape
>()("@mend/db/repos/agent-conversation/ConversationTurnsRepo") {
  static readonly make: Effect.Effect<
    ConversationTurnsRepoShape,
    never,
    MendDB | PgClient.PgClient
  > = Effect.gen(function* () {
    const db = yield* MendDB;
    const pg = yield* PgClient.PgClient;
    const notify = notifyIn(db, pg);
    const notifyCommitted = notifyCommittedIn(db, pg);
    const byTurnId = byTurnIdIn(db);
    const traceOf = (id: AgentTurnId): Effect.Effect<unknown> =>
      db
        .select({ traceContext: agentTurns.traceContext })
        .from(agentTurns)
        .where(eq(agentTurns.id, id))
        .limit(1)
        .pipe(
          Effect.map(([row]) => row?.traceContext ?? null),
          // A turn's trace is for telemetry: a read that fails costs the trace, never the turn.
          Effect.orElseSucceed(() => null),
        );
    const byLaunchCorrelation = Effect.fnUntraced(function* (
      sessionId: SessionId,
      launchCorrelationId: string,
    ) {
      const [row] = yield* db
        .select()
        .from(agentTurns)
        .where(
          and(
            eq(agentTurns.sessionId, sessionId),
            eq(agentTurns.launchCorrelationId, launchCorrelationId),
          ),
        )
        .limit(1)
        .pipe(Effect.orDie);
      return row === undefined ? null : toTurn(row);
    });
    const byProviderTurnId = Effect.fnUntraced(function* (
      sessionId: SessionId,
      providerTurnId: string,
    ) {
      const [row] = yield* db
        .select()
        .from(agentTurns)
        .where(
          and(eq(agentTurns.sessionId, sessionId), eq(agentTurns.providerTurnId, providerTurnId)),
        )
        .limit(1)
        .pipe(Effect.orDie);
      return row === undefined ? null : toTurn(row);
    });
    const listTurns = Effect.fnUntraced(function* (sessionId: SessionId) {
      const rows = yield* db
        .select()
        .from(agentTurns)
        .where(eq(agentTurns.sessionId, sessionId))
        .orderBy(asc(agentTurns.ordinal));
      return rows.map(toTurn);
    }, failTransientStorage("ConversationTurnsRepo.listTurns"));
    const turnSentAfter = Effect.fnUntraced(function* (sessionId: SessionId, ordinal: number) {
      const [row] = yield* db
        .select({ id: agentTurns.id })
        .from(agentTurns)
        .where(
          and(
            eq(agentTurns.sessionId, sessionId),
            gt(agentTurns.ordinal, ordinal),
            isNotNull(agentTurns.startedAt),
          ),
        )
        .limit(1)
        .pipe(Effect.orDie);
      return row !== undefined;
    });
    const messageKeysOf = messageKeysOfIn(db);
    const listConversationTurns = Effect.fnUntraced(function* (sessionId: SessionId) {
      const rows = yield* db
        .select({ turn: agentTurns, steer: agentTurnSteers })
        .from(agentTurns)
        .leftJoin(agentTurnSteers, eq(agentTurnSteers.turnId, agentTurns.id))
        .where(eq(agentTurns.sessionId, sessionId))
        .orderBy(asc(agentTurns.ordinal), asc(agentTurnSteers.ordinal))
        .pipe(Effect.orDie);
      return conversationTurnsOf(rows, [], yield* messageKeysOf(sessionId, null));
    });
    const openTurns = Effect.fnUntraced(function* (sessionId: SessionId) {
      const rows = yield* db
        .select()
        .from(agentTurns)
        .where(
          and(
            eq(agentTurns.sessionId, sessionId),
            inArray(agentTurns.status, [...OPEN_AGENT_TURN_STATUSES]),
          ),
        )
        .orderBy(asc(agentTurns.ordinal))
        .pipe(Effect.orDie);
      return rows.map(toTurn);
    });
    const openHarnessTurn = Effect.fnUntraced(function* (
      sessionId: SessionId,
      processId: SessionProcessId,
      providerTurnId: string,
      reason: string,
      payer: TurnPayer,
      ended?: HarnessTurnEnd,
    ) {
      const opened = yield* db
        .transaction((tx) =>
          Effect.gen(function* () {
            // The conversation lock orders the ordinal against submitTurn; the process lock
            // orders the running turn against claimNextTurn and the claim's own moves.
            yield* lockAgentConversation(tx, sessionId);
            yield* lockAgentProcess(tx, processId);
            const [existing] = yield* harnessTurnRow(tx, sessionId, providerTurnId);
            if (existing !== undefined) {
              if (ended === undefined || existing.status !== "running")
                return {
                  opening: recorded(toTurn(existing)),
                  changed: false,
                };
              const [row] = yield* tx
                .update(agentTurns)
                .set({ ...ended, endedAt: yield* DateTime.nowAsDate })
                .where(eq(agentTurns.id, existing.id))
                .returning();
              if (row === undefined)
                return yield* Effect.die(new Error("harness turn update returned no row"));
              return { opening: recorded(toTurn(row)), changed: true };
            }
            if ((yield* historyAdmission(tx, sessionId))[0]?.fence != null)
              return { opening: SLOT_HELD, changed: false };
            if (ended === undefined) {
              const [running] = yield* tx
                .select({ id: agentTurns.id })
                .from(agentTurns)
                .where(and(eq(agentTurns.processId, processId), eq(agentTurns.status, "running")))
                .limit(1);
              if (running !== undefined) return { opening: SLOT_HELD, changed: false };
            }
            const turn = yield* insertHarnessTurn(
              tx,
              sessionId,
              processId,
              { providerTurnId, reason, payer },
              ended ?? null,
            );
            return { opening: recorded(turn), changed: true };
          }),
        )
        .pipe(Effect.orDie);
      if (opened.changed) yield* notifyCommitted(sessionId);
      return opened.opening;
    });
    const taskActivity = Effect.fnUntraced(function* (processId: SessionProcessId) {
      const [row] = yield* db
        .select({
          running: sql<number>`(count(*) FILTER (WHERE ${agentItems.status} = 'in-progress'))::int`,
          lastUpdatedAt: max(agentItems.updatedAt),
        })
        .from(agentItems)
        .where(and(eq(agentItems.processId, processId), eq(agentItems.kind, "task")))
        .pipe(Effect.orDie);
      return {
        running: row?.running ?? 0,
        lastUpdatedAt: row?.lastUpdatedAt ?? null,
      };
    });
    const setTurnPayer = Effect.fnUntraced(function* (id: AgentTurnId, payer: TurnPayer) {
      const [row] = yield* db
        .update(agentTurns)
        .set({
          billedUserId: payer.userId,
          billedAccountId: payer.accountId,
          billedAccountName: payer.accountName,
        })
        .where(eq(agentTurns.id, id))
        .returning()
        .pipe(Effect.orDie);
      if (row === undefined) return yield* new AgentTurnNotFoundError({ turnId: id });
      yield* notify(row.sessionId);
      return toTurn(row);
    });
    const setTurnMemoryLimit = Effect.fnUntraced(function* (id: AgentTurnId, hit: MemoryLimitHit) {
      const [row] = yield* db
        .update(agentTurns)
        .set({ memoryLimit: hit })
        .where(eq(agentTurns.id, id))
        .returning()
        .pipe(Effect.orDie);
      if (row === undefined) return yield* new AgentTurnNotFoundError({ turnId: id });
      yield* notify(row.sessionId);
      return toTurn(row);
    });
    const setTurnIntent = Effect.fnUntraced(function* (
      id: AgentTurnId,
      reading: RequestIntentReading,
    ) {
      const [row] = yield* db
        .update(agentTurns)
        .set({ intent: reading.intent, intentSource: reading.source })
        .where(eq(agentTurns.id, id))
        .returning()
        .pipe(Effect.orDie);
      if (row === undefined) return yield* new AgentTurnNotFoundError({ turnId: id });
      yield* notify(row.sessionId);
      return toTurn(row);
    });
    const claimTurnLanding = Effect.fnUntraced(function* (id: AgentTurnId) {
      const [row] = yield* db
        .update(agentTurns)
        .set({ landingClaimedAt: yield* DateTime.nowAsDate })
        .where(
          and(
            eq(agentTurns.id, id),
            isNull(agentTurns.landingClaimedAt),
            notInArray(agentTurns.status, [...OPEN_AGENT_TURN_STATUSES]),
          ),
        )
        .returning()
        .pipe(Effect.orDie);
      return row === undefined ? null : toTurn(row);
    });
    const decideTurnLanding = Effect.fnUntraced(function* (
      id: AgentTurnId,
      landing: TurnLanding,
      landingId: ChangeLandingId | null,
    ) {
      const [row] = yield* db
        .update(agentTurns)
        .set({ landing, landingId })
        .where(eq(agentTurns.id, id))
        .returning()
        .pipe(Effect.orDie);
      if (row === undefined) return yield* new AgentTurnNotFoundError({ turnId: id });
      yield* notify(row.sessionId);
      return toTurn(row);
    });
    return ConversationTurnsRepo.of({
      byTurnId,
      traceOf,
      byLaunchCorrelation,
      byProviderTurnId,
      listTurns,
      turnSentAfter,
      listConversationTurns,
      taskActivity,
      setTurnPayer,
      setTurnMemoryLimit,
      setTurnIntent,
      claimTurnLanding,
      decideTurnLanding,
      openTurns,
      openHarnessTurn,
    });
  });
  static readonly layer: Layer.Layer<ConversationTurnsRepo, never, MendDB | PgClient.PgClient> =
    Layer.effect(this, this.make);
}
