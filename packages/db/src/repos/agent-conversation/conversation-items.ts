import { PgClient } from "@effect/sql-pg";
import { AgentItemId, AgentTurnId, type SessionId } from "@mend/domain";
import { AgentItem, AgentRequest, ConversationTurn } from "@mend/domain/workbench";
import { and, asc, desc, eq, gt, inArray, lt, isNull, max, sql } from "drizzle-orm";
import { DateTime, Effect, Layer } from "effect";
import * as Context from "effect/Context";

import { MendDB } from "../../client.ts";
import { ConversationStorageError, failTransientStorage } from "../../errors.ts";
import {
  agentItems,
  agentRequests,
  agentSessions,
  agentTurns,
  agentTurnSteers,
} from "../../schema/workbench.ts";
import {
  type FirstMessage,
  type HistoryCursor,
  type HistoryRange,
  type HistoryWindow,
  type InboxTurnFacts,
  type NewestAgentItem,
  type UpsertAgentItemInput,
  lockAgentConversation,
  nextAgentItemSeq,
} from "../agent-conversation.ts";
import {
  conversationTurnsOf,
  inRange,
  later,
  messageKeysOfIn,
  notifyIn,
  toItem,
  toRequest,
} from "./internal.ts";

/** What a conversation says: its items written as they stream, and the windows, ranges and first messages its readers ask for. */
export interface ConversationItemsRepoShape {
  /**
   * Fails with `ConversationStorageError` only when storage could not take the write for a
   * reason that passes; any other failure is a defect.
   */
  readonly upsertItem: (
    input: UpsertAgentItemInput,
  ) => Effect.Effect<AgentItem, ConversationStorageError>;
  readonly listItems: (
    sessionId: SessionId,
    after: number,
    limit: number,
  ) => Effect.Effect<ReadonlyArray<AgentItem>>;
  /**
   * The conversation's history window older than `before` (null: from the newest): its newest
   * `limit` items, the turn range they cover, and where the next older window starts. Turns and
   * requests are read for the same window (`turnsInRange`, `requestsInRange`), so each read is
   * paginated from the newest end by the same cursor, and none walks the whole history.
   */
  readonly historyWindow: (
    sessionId: SessionId,
    before: HistoryCursor | null,
    limit: number,
  ) => Effect.Effect<HistoryWindow>;
  /** The session's turns with `from <= ordinal <= to` (a null end is open), their steers with them. */
  readonly turnsInRange: (
    sessionId: SessionId,
    range: HistoryRange,
  ) => Effect.Effect<ReadonlyArray<ConversationTurn>>;
  /** The session's requests whose turn is in `range`. */
  readonly requestsInRange: (
    sessionId: SessionId,
    range: HistoryRange,
  ) => Effect.Effect<ReadonlyArray<AgentRequest>>;
  /** What the agent said in one turn: its messages and plans, in conversation order. */
  readonly turnMessages: (turnId: AgentTurnId) => Effect.Effect<ReadonlyArray<AgentItem>>;
  /** Everything the agent said and did in one turn, in conversation order. */
  readonly turnItems: (turnId: AgentTurnId) => Effect.Effect<ReadonlyArray<AgentItem>>;
  /**
   * Each session's newest item (the highest `seq`, so the one updated last) while the turn it
   * belongs to still runs, in one statement that reads one index entry per session. A session
   * whose newest item's turn has ended, or that has no item, is absent: a conversation reads
   * `running` between turns too, and its last reply says nothing about work under way.
   */
  readonly newestItems: (
    sessionIds: ReadonlyArray<SessionId>,
  ) => Effect.Effect<ReadonlyArray<NewestAgentItem>>;
  /**
   * Each asked session's turn and ask facts for its inbox row, in two grouped statements (one
   * over turns, one over requests): whether a turn is queued or running, and when the newest
   * turn was sent or the newest ask opened or was answered. A session with neither is absent.
   */
  readonly inboxTurnFacts: (
    sessionIds: ReadonlyArray<SessionId>,
  ) => Effect.Effect<ReadonlyArray<InboxTurnFacts>>;
  /**
   * Each asked session's first message, in one statement: its lowest-ordinal turn that Mend sent
   * (not one the harness opened by itself) and that is still in its history. A session that was
   * never sent a message through Mend (a terminal session typed into) is absent.
   */
  readonly firstMessages: (
    sessionIds: ReadonlyArray<SessionId>,
  ) => Effect.Effect<ReadonlyArray<FirstMessage>>;
  /**
   * The inputs of the first `count` messages Mend sent one session, oldest first, by the same
   * rule as `firstMessages`: turns Mend sent, still in its history. The namer reads past a first
   * message that names nothing ("hi") to the one that does.
   */
  readonly openingMessages: (
    sessionId: SessionId,
    count: number,
  ) => Effect.Effect<ReadonlyArray<string>>;
}

/** What a conversation says: its items written as they stream, and the windows, ranges and first messages its readers ask for. */
export class ConversationItemsRepo extends Context.Service<
  ConversationItemsRepo,
  ConversationItemsRepoShape
>()("@mend/db/repos/agent-conversation/ConversationItemsRepo") {
  static readonly make: Effect.Effect<
    ConversationItemsRepoShape,
    never,
    MendDB | PgClient.PgClient
  > = Effect.gen(function* () {
    const db = yield* MendDB;
    const pg = yield* PgClient.PgClient;
    const notify = notifyIn(db, pg);
    const messageKeysOf = messageKeysOfIn(db);
    const upsertItem = Effect.fnUntraced(function* (input: UpsertAgentItemInput) {
      const item = yield* db
        .transaction((tx) =>
          Effect.gen(function* () {
            yield* lockAgentConversation(tx, input.sessionId);
            const [existing] = yield* tx
              .select()
              .from(agentItems)
              .where(
                and(
                  eq(agentItems.processId, input.processId),
                  eq(agentItems.providerItemId, input.providerItemId),
                ),
              )
              .limit(1)
              .for("update");
            if (
              existing !== undefined &&
              existing.providerOutputProcessId === input.processId &&
              (existing.providerOutputSeq > input.providerOutputSeq ||
                (existing.providerOutputSeq === input.providerOutputSeq &&
                  existing.providerEventIndex >= input.providerEventIndex))
            ) {
              return toItem(existing);
            }
            const nextSequence = yield* nextAgentItemSeq(tx, input.sessionId);
            if (existing !== undefined) {
              // A rebuild that started after a gap in the output has only the item's tail.
              const keepsText =
                input.afterSkippedOutput === true &&
                existing.text !== null &&
                !(input.text ?? "").startsWith(existing.text);
              const [updated] = yield* tx
                .update(agentItems)
                .set({
                  turnId: input.turnId,
                  seq: nextSequence,
                  providerOutputProcessId: input.processId,
                  providerOutputSeq: input.providerOutputSeq,
                  providerEventIndex: input.providerEventIndex,
                  kind: input.kind,
                  status: input.status,
                  title: input.title,
                  text: keepsText ? existing.text : input.text,
                  data: input.data,
                  updatedAt: yield* DateTime.nowAsDate,
                })
                .where(eq(agentItems.id, existing.id))
                .returning();
              if (updated === undefined) {
                return yield* Effect.die(new Error("agent item update returned no row"));
              }
              return toItem(updated);
            }
            const [created] = yield* tx
              .insert(agentItems)
              .values({
                id: AgentItemId.make(crypto.randomUUID()),
                sessionId: input.sessionId,
                processId: input.processId,
                turnId: input.turnId,
                seq: nextSequence,
                providerItemId: input.providerItemId,
                providerOutputProcessId: input.processId,
                providerOutputSeq: input.providerOutputSeq,
                providerEventIndex: input.providerEventIndex,
                kind: input.kind,
                status: input.status,
                title: input.title,
                text: input.text,
                data: input.data,
              })
              .returning();
            if (created === undefined)
              return yield* Effect.die(new Error("agent item insert returned no row"));
            return toItem(created);
          }),
        )
        .pipe(failTransientStorage("upsertItem"));
      yield* notify(input.sessionId);
      return item;
    });
    const listItems = Effect.fnUntraced(function* (
      sessionId: SessionId,
      after: number,
      limit: number,
    ) {
      const rows = yield* db
        .select()
        .from(agentItems)
        .where(and(eq(agentItems.sessionId, sessionId), gt(agentItems.seq, after)))
        .orderBy(asc(agentItems.seq))
        .limit(limit)
        .pipe(Effect.orDie);
      return rows.map(toItem);
    });
    /** Turns whose window holds no items are few: the newest this many when a window is empty. */
    const ITEMLESS_TURNS = 50;
    const historyWindow = Effect.fnUntraced(function* (
      sessionId: SessionId,
      before: HistoryCursor | null,
      limit: number,
    ) {
      // The window by `agent_items_session_created_idx`, then its turns' ordinals by their key.
      const itemRows = yield* db
        .select()
        .from(agentItems)
        .where(
          before === null
            ? eq(agentItems.sessionId, sessionId)
            : and(
                eq(agentItems.sessionId, sessionId),
                sql`(${agentItems.createdAt}, ${agentItems.id}) < (${before.createdAt}, ${before.id})`,
              ),
        )
        .orderBy(desc(agentItems.createdAt), desc(agentItems.id))
        .limit(limit + 1)
        .pipe(Effect.orDie);
      const turnIds = [...new Set(itemRows.map((row) => row.turnId))];
      const ordinals = new Map(
        turnIds.length === 0
          ? []
          : (yield* db
              .select({ id: agentTurns.id, ordinal: agentTurns.ordinal })
              .from(agentTurns)
              .where(inArray(agentTurns.id, turnIds))
              .pipe(Effect.orDie)).map((row) => [row.id, row.ordinal] as const),
      );
      const rows = itemRows.map((item) => ({
        item,
        ordinal: ordinals.get(item.turnId) ?? 0,
      }));
      const held = rows.slice(0, limit);
      const oldest = held.at(-1);
      const to = before?.ordinal ?? null;
      const [feedRow] = yield* db
        .select({ feed: max(agentItems.seq) })
        .from(agentItems)
        .where(eq(agentItems.sessionId, sessionId))
        .pipe(Effect.orDie);
      const feed = feedRow?.feed ?? 0;
      if (oldest === undefined) {
        // No items left: the turns that remain, which have none (a turn that failed to start).
        return {
          items: [],
          range: { from: null, to, newest: ITEMLESS_TURNS },
          next: null,
          feed,
        };
      }
      const from = Math.min(...held.map((row) => row.ordinal));
      const olderTurn =
        rows.length > limit
          ? true
          : (yield* db
              .select({ id: agentTurns.id })
              .from(agentTurns)
              .where(and(eq(agentTurns.sessionId, sessionId), lt(agentTurns.ordinal, from)))
              .limit(1)
              .pipe(Effect.orDie)).length > 0;
      return {
        items: held.map((row) => toItem(row.item)).toReversed(),
        range: { from, to, newest: null },
        next: olderTurn
          ? {
              createdAt: oldest.item.createdAt,
              id: oldest.item.id,
              ordinal: oldest.ordinal,
            }
          : null,
        feed,
      } satisfies HistoryWindow;
    });
    const turnsInRange = Effect.fnUntraced(function* (sessionId: SessionId, range: HistoryRange) {
      const picked = yield* db
        .select({ id: agentTurns.id })
        .from(agentTurns)
        .where(and(eq(agentTurns.sessionId, sessionId), inRange(range)))
        .orderBy(desc(agentTurns.ordinal))
        .limit(range.newest ?? 10_000)
        .pipe(Effect.orDie);
      const ids = picked.map((row) => row.id);
      if (ids.length === 0) return [];
      const [rows, origins] = yield* Effect.all(
        [
          db
            .select({ turn: agentTurns, steer: agentTurnSteers })
            .from(agentTurns)
            .leftJoin(agentTurnSteers, eq(agentTurnSteers.turnId, agentTurns.id))
            .where(inArray(agentTurns.id, ids))
            .orderBy(asc(agentTurns.ordinal), asc(agentTurnSteers.ordinal))
            .pipe(Effect.orDie),
          // A turn a steer started names that steer, wherever (in which turn) it was sent.
          db
            .select({
              id: agentTurnSteers.id,
              queuedTurnId: agentTurnSteers.queuedTurnId,
            })
            .from(agentTurnSteers)
            .where(inArray(agentTurnSteers.queuedTurnId, ids))
            .pipe(Effect.orDie),
        ],
        { concurrency: 2 },
      );
      const keyOf = yield* messageKeysOf(sessionId, {
        turnIds: ids,
        steerIds: rows.flatMap((row) => (row.steer === null ? [] : [row.steer.id])),
      });
      return conversationTurnsOf(rows, origins, keyOf);
    });
    const requestsInRange = Effect.fnUntraced(function* (
      sessionId: SessionId,
      range: HistoryRange,
    ) {
      const rows = yield* db
        .select({ request: agentRequests })
        .from(agentRequests)
        .innerJoin(agentTurns, eq(agentTurns.id, agentRequests.turnId))
        .where(and(eq(agentRequests.sessionId, sessionId), inRange(range)))
        .orderBy(asc(agentRequests.createdAt))
        .pipe(Effect.orDie);
      return rows.map((row) => toRequest(row.request));
    });
    const turnMessages = Effect.fnUntraced(function* (turnId: AgentTurnId) {
      const rows = yield* db
        .select()
        .from(agentItems)
        .where(
          and(
            eq(agentItems.turnId, turnId),
            inArray(agentItems.kind, ["assistant-message", "plan"]),
          ),
        )
        .orderBy(asc(agentItems.createdAt), asc(agentItems.id))
        .pipe(Effect.orDie);
      return rows.map(toItem);
    });
    const turnItems = Effect.fnUntraced(function* (turnId: AgentTurnId) {
      const rows = yield* db
        .select()
        .from(agentItems)
        .where(eq(agentItems.turnId, turnId))
        .orderBy(asc(agentItems.createdAt), asc(agentItems.id))
        .pipe(Effect.orDie);
      return rows.map(toItem);
    });
    const firstMessages = Effect.fnUntraced(function* (sessionIds: ReadonlyArray<SessionId>) {
      if (sessionIds.length === 0) return [];
      return yield* db
        .selectDistinctOn([agentTurns.sessionId], {
          sessionId: agentTurns.sessionId,
          input: agentTurns.input,
        })
        .from(agentTurns)
        .where(
          and(
            inArray(agentTurns.sessionId, [...sessionIds]),
            eq(agentTurns.origin, "request"),
            isNull(agentTurns.withdrawnHistoryRevision),
          ),
        )
        .orderBy(asc(agentTurns.sessionId), asc(agentTurns.ordinal))
        .pipe(Effect.orDie);
    });
    const openingMessages = Effect.fnUntraced(function* (sessionId: SessionId, count: number) {
      const rows = yield* db
        .select({ input: agentTurns.input })
        .from(agentTurns)
        .where(
          and(
            eq(agentTurns.sessionId, sessionId),
            eq(agentTurns.origin, "request"),
            isNull(agentTurns.withdrawnHistoryRevision),
          ),
        )
        .orderBy(asc(agentTurns.ordinal))
        .limit(count)
        .pipe(Effect.orDie);
      return rows.map((row) => row.input);
    });
    const inboxTurnFacts = Effect.fnUntraced(function* (sessionIds: ReadonlyArray<SessionId>) {
      if (sessionIds.length === 0) return [];
      const [turns, asks] = yield* Effect.all(
        [
          db
            .select({
              sessionId: agentTurns.sessionId,
              newest: max(agentTurns.createdAt),
              // Queued as `claimNextTurn` takes it: a turn withdrawn from history never runs.
              open: sql<boolean>`bool_or(${agentTurns.status} = 'running' OR (${agentTurns.status} = 'queued' AND ${agentTurns.withdrawnHistoryRevision} IS NULL))`,
            })
            .from(agentTurns)
            .where(inArray(agentTurns.sessionId, [...sessionIds]))
            .groupBy(agentTurns.sessionId),
          db
            .select({
              sessionId: agentRequests.sessionId,
              opened: max(agentRequests.createdAt),
              decided: max(agentRequests.decidedAt),
            })
            .from(agentRequests)
            .where(inArray(agentRequests.sessionId, [...sessionIds]))
            .groupBy(agentRequests.sessionId),
        ],
        { concurrency: 2 },
      ).pipe(Effect.orDie);
      const facts = new Map<SessionId, { turnOpen: boolean; newestAt: Date | null }>();
      for (const row of turns)
        facts.set(row.sessionId, { turnOpen: row.open, newestAt: row.newest });
      for (const row of asks) {
        const before = facts.get(row.sessionId) ?? { turnOpen: false, newestAt: null };
        facts.set(row.sessionId, {
          turnOpen: before.turnOpen,
          newestAt: later(before.newestAt, later(row.opened, row.decided)),
        });
      }
      return [...facts].map(([sessionId, fact]): InboxTurnFacts => ({ sessionId, ...fact }));
    });
    const newestItems = Effect.fnUntraced(function* (sessionIds: ReadonlyArray<SessionId>) {
      if (sessionIds.length === 0) return [];
      // LATERAL with LIMIT 1: one step down `agent_items_session_seq_idx` per session, however
      // long its conversation.
      const newest = db
        .select({
          kind: agentItems.kind,
          title: agentItems.title,
          data: agentItems.data,
          turnId: agentItems.turnId,
        })
        .from(agentItems)
        .where(eq(agentItems.sessionId, agentSessions.id))
        .orderBy(desc(agentItems.seq))
        .limit(1)
        .as("newest");
      const rows = yield* db
        .select({
          sessionId: agentSessions.id,
          kind: newest.kind,
          title: newest.title,
          data: newest.data,
        })
        .from(agentSessions)
        .crossJoinLateral(newest)
        .innerJoin(
          agentTurns,
          and(eq(agentTurns.id, newest.turnId), eq(agentTurns.status, "running")),
        )
        .where(inArray(agentSessions.id, [...sessionIds]))
        .pipe(Effect.orDie);
      return rows.map(
        (row): NewestAgentItem => ({
          sessionId: row.sessionId,
          kind: row.kind,
          title: row.title,
          data: row.data,
        }),
      );
    });
    return ConversationItemsRepo.of({
      upsertItem,
      listItems,
      historyWindow,
      turnsInRange,
      requestsInRange,
      turnMessages,
      turnItems,
      newestItems,
      inboxTurnFacts,
      firstMessages,
      openingMessages,
    });
  });
  static readonly layer: Layer.Layer<ConversationItemsRepo, never, MendDB | PgClient.PgClient> =
    Layer.effect(this, this.make);
}
