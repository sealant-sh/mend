import { PgClient } from "@effect/sql-pg";
import {
  AgentItemId,
  AgentTurnId,
  type DispatchAttemptId,
  type SessionId,
  type SessionProcessId,
} from "@mend/domain";
import { MergeBackContext, type HistoryPosition, TurnSelection } from "@mend/domain/workbench";
import {
  type SessionMessageResult,
  AgentItem,
  AgentTurn,
  importedTurnProcessIdOf,
  waitingTurnProcessIdOf,
  type AgentApprovalDecision,
  type AgentEventItem,
  type AgentEventRequest,
  type AgentInputAnswers,
  type AgentItemKind,
  type AgentTurnStatus,
  type AgentTurnUsage,
  MemoryLimitHit,
  type TurnPayer,
} from "@mend/domain/workbench";
import { and, asc, eq, inArray, isNull, max, sql } from "drizzle-orm";
import { DateTime, Effect, Schema } from "effect";

import { type MendDatabase } from "../client.ts";
import { failTransientStorage } from "../errors.ts";
import { tryNotifyEvent } from "../events.ts";
import {
  agentItems,
  agentRequests,
  agentSessions,
  agentTurns,
  previewPreparations,
} from "../schema/workbench.ts";
import { pageItemRow, pagesWithoutItems, publishedPageIdOf } from "./page-items.ts";
import { escapePostgresText, toPostgresJsonb } from "./postgres-values.ts";

/** A requested protocol turn does not exist. */
export class AgentTurnNotFoundError extends Schema.TaggedError<AgentTurnNotFoundError>()(
  "AgentTurnNotFoundError",
  { turnId: Schema.String },
) {}

/**
 * A turn asked of a session whose idle stop has begun (`SessionLifecycleRepo.claimIdleStop`): the agent is
 * being stopped, so nothing is queued for it. The next message resumes the session instead.
 */
export class SessionStoppingError extends Schema.TaggedError<SessionStoppingError>()(
  "SessionStoppingError",
  { sessionId: Schema.String },
) {}

/** Every conversation/process writer takes its worktree lock before narrower locks. */
export const lockAgentConversation = (tx: Pick<MendDatabase, "execute">, sessionId: SessionId) =>
  Effect.gen(function* () {
    yield* tx.execute(
      sql`SELECT pg_advisory_xact_lock(hashtext('mend:history-worktree:' || worktree_id)) FROM agent_sessions WHERE id=${sessionId}`,
    );
    yield* tx.execute(
      sql`SELECT pg_advisory_xact_lock(hashtext(${`mend:agent-conversation:${sessionId}`}))`,
    );
  });

/** A requested agent-to-human request does not exist. */
export class AgentRequestNotFoundError extends Schema.TaggedError<AgentRequestNotFoundError>()(
  "AgentRequestNotFoundError",
  { requestId: Schema.String },
) {}

/** A request already has a recorded answer or cancellation. */
export class AgentRequestAlreadyResolvedError extends Schema.TaggedError<AgentRequestAlreadyResolvedError>()(
  "AgentRequestAlreadyResolvedError",
  { requestId: Schema.String },
) {}

/** Input required to persist one replay-safe item update. */
export interface UpsertAgentItemInput extends AgentEventItem {
  readonly sessionId: SessionId;
  readonly processId: SessionProcessId;
  readonly turnId: AgentTurnId;
  /** Native pipe output position; repeated positions are replay and do not move the item cursor. */
  readonly providerOutputSeq: bigint;
  readonly providerEventIndex: number;
  /**
   * The output this item was rebuilt from lost a stretch of its start (the journal no longer
   * held it), so its text may lack what came before the gap. A row's text is then kept unless
   * the new text extends it.
   */
  readonly afterSkippedOutput?: boolean;
}

/** One PTY-era turn reconstructed from the native transcript, ready to land as history. */
export interface BackfillTurnInput {
  /** Deterministic provider turn id (`native:<entry id>`); the idempotency key. */
  readonly providerTurnId: string;
  readonly input: string;
  readonly items: ReadonlyArray<AgentEventItem>;
  /**
   * Who sent it, when that is known: a live terminal's turns are its owner's, the one person who
   * types there (docs/adr/0013). Null for a mode switch's and an import's.
   */
  readonly author?: string | null;
}

/** The same words, whatever whitespace a terminal's input box changed them by. */
const sameWords = (left: string, right: string): boolean =>
  left.trim().replace(/\s+/g, " ") === right.trim().replace(/\s+/g, " ");

/** Input required to persist one replay-safe request. */
export interface OpenAgentRequestInput extends AgentEventRequest {
  readonly sessionId: SessionId;
  readonly processId: SessionProcessId;
  readonly turnId: AgentTurnId;
}

/** The durable output position after a fully projected NDJSON line boundary. */
export interface AgentTaskActivity {
  readonly running: number;
  readonly lastUpdatedAt: Date | null;
}

/** A session's newest conversation item, by its change-feed `seq`: what it touched last. */
export interface NewestAgentItem {
  readonly sessionId: SessionId;
  readonly kind: AgentItemKind;
  readonly title: string | null;
  readonly data: unknown;
}

/** What the inbox reads of one session's turns and asks (`inboxTurnFacts`). */
export interface InboxTurnFacts {
  readonly sessionId: SessionId;
  /** A turn is queued or running. */
  readonly turnOpen: boolean;
  /** When the newest turn was sent, or the newest ask opened or was answered; null for none. */
  readonly newestAt: Date | null;
}

/** The first message a session was sent, as Mend recorded it (`firstMessages`). */
export interface FirstMessage {
  readonly sessionId: SessionId;
  /** The turn's input: what was sent, with whatever Mend added to it (`requestOfTurn` strips it). */
  readonly input: string;
}

export interface AgentProtocolCursor {
  readonly nextSequence: bigint;
}

/** Approval or structured-input response recorded for one request. */
export type ResolveAgentRequestInput =
  | { readonly decision: AgentApprovalDecision; readonly answers?: never }
  | { readonly answers: AgentInputAnswers; readonly decision?: never };

export interface AdmitTurnSteerInput {
  readonly turnId: AgentTurnId;
  readonly author: string;
  readonly input: string;
  readonly clientSteerId: string | null;
  readonly historyPosition?: HistoryPosition;
  readonly selection?: TurnSelection;
}

/**
 * The turn one dispatch claimed, as only that dispatch may move it while it is unsent. `attempt` is
 * null only for a turn claimed before attempts were recorded (0168).
 */
export interface DispatchClaim {
  readonly sessionId: SessionId;
  readonly processId: SessionProcessId;
  readonly attempt: DispatchAttemptId | null;
}

/** A turn the harness opened on its own, by its provider turn id. */
export interface HarnessTurn {
  readonly providerTurnId: string;
  /** What the harness was answering. */
  readonly reason: string;
  /** Whose login the workspace held when the harness opened it. */
  readonly payer: TurnPayer;
}

/** How a harness turn ended, for one recorded only once it had ended. */
export interface HarnessTurnEnd {
  readonly status: Exclude<AgentTurnStatus, "queued" | "running">;
  readonly usage: AgentTurnUsage | null;
  readonly error: string | null;
}

/** Recorded: the harness turn's row. SlotHeld: another turn runs on the process, so it has none. */
export type HarnessTurnOpening =
  | { readonly _tag: "Recorded"; readonly turn: AgentTurn }
  | { readonly _tag: "SlotHeld" };

/** What else a dispatch's release of its unsent turn settles in the same transaction. */
export interface ClaimRelease {
  /**
   * A provider turn id the dispatch's own `turn.started` may have bound while its send was out,
   * and that its send's answer showed was another turn: the binding is cleared.
   */
  readonly bound?: string | null;
  /** A harness turn that waited for the slot: recorded running once the release frees it. */
  readonly harness?: HarnessTurn | null;
}

/** The process's running turn no provider turn is bound to, and the dispatch that claimed it. */
export interface UnsentClaim {
  readonly turn: AgentTurn;
  readonly attempt: DispatchAttemptId | null;
}

export class AgentControlJournalError extends Schema.TaggedError<AgentControlJournalError>()(
  "AgentControlJournalError",
  { message: Schema.String, cause: Schema.Defect() },
) {}

/** Where an older history window starts: just before this item, in a turn of this ordinal. */
export interface HistoryCursor {
  readonly createdAt: Date;
  readonly id: string;
  readonly ordinal: number;
}

/** A turn range, both ends inclusive and either open; `newest` keeps only that many newest turns. */
export interface HistoryRange {
  readonly from: number | null;
  readonly to: number | null;
  readonly newest: number | null;
}

/** One window of a conversation's history, newest first (`ConversationItemsRepo.historyWindow`). */
export interface HistoryWindow {
  /** The window's items, oldest first. */
  readonly items: ReadonlyArray<AgentItem>;
  /** The turns those items are in, and any between them. */
  readonly range: HistoryRange;
  /** Where the next older window starts; null when this one reaches the start. */
  readonly next: HistoryCursor | null;
  /** The session's highest item `seq`: where a reader of this window follows its updates from. */
  readonly feed: number;
}

export const toTurn = ({
  // A turn's trace stays in the repository: `traceOf` reads it, and no client is sent it.
  traceContext: _traceContext,
  ...row
}: typeof agentTurns.$inferSelect): AgentTurn =>
  new AgentTurn({
    ...row,
    processId:
      row.processId ??
      (row.imported
        ? importedTurnProcessIdOf(row.sessionId)
        : waitingTurnProcessIdOf(row.sessionId)),
    mergeBack: Schema.decodeUnknownSync(Schema.Array(MergeBackContext))(row.mergeBack),
    selection: Schema.decodeUnknownSync(Schema.NullOr(TurnSelection))(row.selection),
    memoryLimit: decodeMemoryLimit(row.memoryLimit),
  });
const decodeMemoryLimit = Schema.decodeUnknownSync(Schema.NullOr(MemoryLimitHit));

export const nextAgentItemSeq = Effect.fnUntraced(function* (
  tx: Pick<MendDatabase, "select">,
  sessionId: SessionId,
) {
  const [position] = yield* tx
    .select({ value: max(agentItems.seq) })
    .from(agentItems)
    .where(eq(agentItems.sessionId, sessionId));
  return (position?.value ?? 0) + 1;
});

/**
 * Land native history as completed turns, inside the caller's transaction: under the session's
 * conversation lock, after the existing tail, skipping a turn whose provider turn id is already
 * there. A mode switch's turns name the process whose transcript they came from; an imported
 * conversation's turns name none (`imported`), since nothing in Mend ran them.
 */
export const landHistoryTurns = Effect.fnUntraced(function* (
  tx: Pick<MendDatabase, "select" | "insert" | "update" | "execute">,
  sessionId: SessionId,
  source: { readonly processId: SessionProcessId } | { readonly imported: true },
  turns: ReadonlyArray<BackfillTurnInput>,
) {
  const processId = "processId" in source ? source.processId : null;
  const outputProcessId = processId ?? importedTurnProcessIdOf(sessionId);
  yield* lockAgentConversation(tx, sessionId);
  const existing = yield* tx
    .select({ providerTurnId: agentTurns.providerTurnId })
    .from(agentTurns)
    .where(eq(agentTurns.sessionId, sessionId));
  const seen = new Set(
    existing.flatMap((row) => (row.providerTurnId === null ? [] : [row.providerTurnId])),
  );
  const [turnPosition] = yield* tx
    .select({ value: max(agentTurns.ordinal) })
    .from(agentTurns)
    .where(eq(agentTurns.sessionId, sessionId));
  let ordinal = (turnPosition?.value ?? -1) + 1;
  let seq = yield* nextAgentItemSeq(tx, sessionId);
  const now = yield* DateTime.nowAsDate;
  // Mend's own pages are published by a process of the session; an imported turn has none.
  const unshown = yield* pagesWithoutItems(
    tx,
    sessionId,
    processId === null
      ? []
      : turns
          .filter((turn) => !seen.has(escapePostgresText(turn.providerTurnId)))
          .flatMap((turn) => turn.items.flatMap((item) => publishedPageIdOf(item.data) ?? [])),
  );
  // Messages the composer typed into this terminal (SLNT-1235): the turn the transcript shows
  // for each is that message's own row, so it lands there rather than as a copy.
  const delivered =
    processId === null
      ? []
      : yield* tx
          .select()
          .from(agentTurns)
          .where(
            and(
              eq(agentTurns.sessionId, sessionId),
              eq(agentTurns.processId, processId),
              isNull(agentTurns.providerTurnId),
              isNull(agentTurns.withdrawnHistoryRevision),
              inArray(agentTurns.status, ["running", "interrupted"]),
            ),
          )
          .orderBy(asc(agentTurns.ordinal));
  let count = 0;
  for (const turn of turns) {
    // Native output may contain NUL (for example, find -print0). Escape only the
    // displayed history. The transcript the harness resumes stays byte-for-byte intact.
    const providerTurnId = escapePostgresText(turn.providerTurnId);
    if (seen.has(providerTurnId)) continue;
    seen.add(providerTurnId);
    const input = escapePostgresText(turn.input);
    const bindAt = delivered.findIndex((row) => sameWords(row.input, input));
    const bound = bindAt === -1 ? undefined : delivered.splice(bindAt, 1)[0];
    const [turnRow] =
      bound === undefined
        ? yield* tx
            .insert(agentTurns)
            .values({
              id: AgentTurnId.make(crypto.randomUUID()),
              sessionId,
              processId,
              imported: processId === null,
              ordinal: ordinal++,
              author: turn.author == null ? null : escapePostgresText(turn.author),
              input,
              status: "completed",
              providerTurnId,
              startedAt: now,
              endedAt: now,
            })
            .returning()
        : yield* tx
            .update(agentTurns)
            .set({ status: "completed", providerTurnId, endedAt: now })
            .where(eq(agentTurns.id, bound.id))
            .returning();
    if (turnRow === undefined) {
      return yield* Effect.die(new Error("agent turn backfill returned no row"));
    }
    yield* tx
      .insert(previewPreparations)
      .values({
        turnId: turnRow.id,
        sessionId,
        worktreeId: sql`(SELECT worktree_id FROM agent_sessions WHERE id = ${sessionId})`,
        state: "skipped",
        reason: processId === null ? "imported history" : "terminal history",
        claimId: crypto.randomUUID(),
        claimedAt: now,
        leaseUntil: now,
        decidedAt: now,
      })
      .onConflictDoNothing();
    let eventIndex = 0;
    for (const item of turn.items) {
      yield* tx
        .insert(agentItems)
        .values({
          id: AgentItemId.make(crypto.randomUUID()),
          sessionId,
          processId,
          turnId: turnRow.id,
          seq: seq++,
          providerItemId: escapePostgresText(item.providerItemId),
          providerOutputProcessId: outputProcessId,
          providerOutputSeq: 0n,
          providerEventIndex: eventIndex++,
          kind: item.kind,
          status: item.status,
          title: item.title === null ? null : escapePostgresText(item.title),
          text: item.text === null ? null : escapePostgresText(item.text),
          data: item.data === null ? null : toPostgresJsonb(item.data),
        })
        .onConflictDoNothing();
      const page = unshown.get(publishedPageIdOf(item.data) ?? "");
      if (page === undefined || processId === null) continue;
      unshown.delete(page.id);
      yield* tx.insert(agentItems).values(
        pageItemRow(page, {
          processId,
          turnId: turnRow.id,
          seq: seq++,
          eventIndex: eventIndex++,
        }),
      );
    }
    count += 1;
  }
  return count;
});

/**
 * Tells the session's feeds its conversation changed. Storage briefly unreachable fails typed,
 * for a caller whose change is already committed (`notifyCommittedIn`); any other failure is a
 * defect.
 */
export const tryNotifyAgentConversation = Effect.fnUntraced(function* (
  db: Pick<MendDatabase, "select">,
  pg: PgClient.PgClient,
  sessionId: SessionId,
) {
  const [row] = yield* db
    .select({ projectId: agentSessions.projectId })
    .from(agentSessions)
    .where(eq(agentSessions.id, sessionId))
    .limit(1);
  yield* tryNotifyEvent(pg, {
    type: "agent-conversation",
    sessionId,
    projectId: row?.projectId ?? "",
  });
}, failTransientStorage("notifyAgentConversation"));

/** `tryNotifyAgentConversation` inside a write: any failure fails the write as a defect. */
export const notifyAgentConversation = (
  db: Pick<MendDatabase, "select">,
  pg: PgClient.PgClient,
  sessionId: SessionId,
): Effect.Effect<void> => tryNotifyAgentConversation(db, pg, sessionId).pipe(Effect.orDie);

/** Cancel queued turns and their open requests in the caller's transaction, without events. */
export const cancelOpenTurnRows = Effect.fnUntraced(function* (
  db: Pick<MendDatabase, "update">,
  turnIds: ReadonlyArray<AgentTurnId>,
) {
  if (turnIds.length === 0) return [];
  const now = yield* DateTime.nowAsDate;
  const rows = yield* db
    .update(agentRequests)
    .set({
      status: "cancelled",
      decision: sql`COALESCE(${agentRequests.decision}, 'cancel')`,
      decidedAt: sql`COALESCE(${agentRequests.decidedAt}, ${now})`,
      responseDelivery: sql`CASE WHEN ${agentRequests.responseDelivery} = 'sending' THEN 'failed' ELSE ${agentRequests.responseDelivery} END`,
    })
    .where(
      and(
        inArray(agentRequests.turnId, [...turnIds]),
        eq(agentRequests.status, "pending"),
        sql`${agentRequests.responseDelivery} <> 'sending'`,
      ),
    )
    .returning({ sessionId: agentRequests.sessionId })
    .pipe(Effect.orDie);
  yield* db
    .update(agentTurns)
    .set({ status: "cancelled", endedAt: now })
    .where(and(inArray(agentTurns.id, [...turnIds]), eq(agentTurns.status, "queued")))
    .pipe(Effect.orDie);
  return rows;
});

export type SteerMessage = Extract<SessionMessageResult, { readonly _tag: "Steer" }>;
export type TurnMessage = Extract<SessionMessageResult, { readonly _tag: "Turn" }>;

/** Created: this request wrote the message and delivers it. Replay: an earlier one with its key did. */
export type MessageAdmission<R extends SessionMessageResult> =
  | { readonly _tag: "Created"; readonly result: R }
  | { readonly _tag: "Replay"; readonly result: SessionMessageResult };
