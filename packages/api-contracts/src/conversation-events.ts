import { SessionProcessId } from "@mend/domain";
import { AgentItem, AgentRequest } from "@mend/domain/workbench";
import { Schema } from "effect";

/**
 * Why a conversation stream cannot carry on from where the client was, so the client reads the
 * conversation's recent window once through the API (`historyItems`, `historyTurns`) and applies
 * every event after this one:
 *
 * - `subscribed`: the stream was opened without a cursor.
 * - `expired`: the cursor is older than what the server keeps, or from before the server's
 *   conversation last went quiet or restarted.
 * - `lagged`: this stream fell too far behind and the server dropped some of its events.
 */
export const ConversationResyncReason = Schema.Literals(["subscribed", "expired", "lagged"]);
export type ConversationResyncReason = typeof ConversationResyncReason.Type;

const turn = {
  processId: SessionProcessId,
  providerTurnId: Schema.String,
};

/**
 * One frame's `data:` on `GET /api/sessions/:id/stream`, one session's conversation as it
 * happens. Each frame's `id:` is a cursor (`ConversationCursor`); a client that reconnects with it
 * in `Last-Event-ID` (or `?after=`) gets every event after it, or a `resync` when the server no
 * longer has them.
 *
 * Words stream as `item.delta`, held in memory only. Whole items arrive as they are stored
 * (`item.upsert`, `item.completed`), a few times a second while an item streams. Turn and
 * approval events are signals: the stored turn or request is read through the API as before.
 */
export const ConversationEvent = Schema.Union([
  Schema.Struct({ type: Schema.Literal("resync"), reason: ConversationResyncReason }),
  Schema.Struct({ type: Schema.Literal("turn.started"), ...turn }),
  Schema.Struct({ type: Schema.Literal("turn.completed"), ...turn }),
  Schema.Struct({
    type: Schema.Literal("turn.failed"),
    ...turn,
    error: Schema.NullOr(Schema.String),
  }),
  /** Interrupted by its person, or cancelled by the harness. */
  Schema.Struct({ type: Schema.Literal("turn.cancelled"), ...turn }),
  /**
   * Text the agent added to an item: `delta` goes at `offset` (UTF-16 code units) of the item's
   * text. The item is named by its harness id within its process, since a delta can arrive before
   * the item is first stored. `applyItemDelta` applies one.
   */
  Schema.Struct({
    type: Schema.Literal("item.delta"),
    ...turn,
    providerItemId: Schema.String,
    offset: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
    delta: Schema.String,
  }),
  /** The item as stored, still in progress. */
  Schema.Struct({ type: Schema.Literal("item.upsert"), item: AgentItem }),
  /** The item as stored, finished: completed, failed or declined. */
  Schema.Struct({ type: Schema.Literal("item.completed"), item: AgentItem }),
  Schema.Struct({ type: Schema.Literal("approval.requested"), request: AgentRequest }),
  Schema.Struct({
    type: Schema.Literal("approval.resolved"),
    processId: SessionProcessId,
    providerRequestId: Schema.String,
    disposition: Schema.Literals(["answered", "cancelled"]),
  }),
]).pipe(Schema.toTaggedUnion("type"));
export type ConversationEvent = typeof ConversationEvent.Type;
export type ConversationEventEncoded = typeof ConversationEvent.Encoded;

/**
 * Where a conversation stream stands: `seq` counts the events of one run of the server's
 * in-memory conversation, `epoch`, which starts afresh when the conversation has been quiet for a
 * while or the server restarts. On the wire, `<epoch>-<seq>`.
 */
export interface ConversationCursor {
  readonly epoch: string;
  readonly seq: number;
}

export const formatConversationCursor = (cursor: ConversationCursor): string =>
  `${cursor.epoch}-${cursor.seq}`;

/** The cursor a client sent, or null for one that is not a cursor (a resync follows). */
export const parseConversationCursor = (text: string): ConversationCursor | null => {
  const dash = text.lastIndexOf("-");
  if (dash <= 0) return null;
  const epoch = text.slice(0, dash);
  const digits = text.slice(dash + 1);
  if (!/^\d{1,15}$/.test(digits)) return null;
  return { epoch, seq: Number(digits) };
};

/**
 * The item's text once `delta` is applied, or null when the delta starts past the end of the text
 * the client holds: some text is missing, and the next `item.upsert` (or a resync) brings it.
 * Applying a delta twice, or one the stored text already holds, changes nothing.
 */
export const applyItemDelta = (
  text: string | null,
  delta: { readonly offset: number; readonly delta: string },
): string | null => {
  const known = text ?? "";
  if (delta.offset > known.length) return null;
  const end = delta.offset + delta.delta.length;
  // Text past the delta came from a later delta or a newer stored copy: keep it.
  return known.length > end ? known : `${known.slice(0, delta.offset)}${delta.delta}`;
};

/** What a client holds of an item, as far as the stream's patches need it. */
export interface StreamedItem {
  readonly id: string;
  /** The item's change-feed cursor: a copy with a higher one is newer. */
  readonly seq: number;
  readonly status: string;
  readonly text: string | null;
  /** The harness's id of the item, within its process: what an `item.delta` names. */
  readonly processId?: string | undefined;
  readonly providerItemId?: string | undefined;
}

/**
 * `items` with one `item.delta` in the item it names, or null when nothing changed: no held item
 * has that harness id (its first `item.upsert` brings it), or the delta skips text the client does
 * not hold, or holds it already.
 */
export const withItemDelta = <I extends StreamedItem>(
  items: ReadonlyArray<I>,
  delta: {
    readonly processId: string;
    readonly providerItemId: string;
    readonly offset: number;
    readonly delta: string;
  },
): ReadonlyArray<I> | null => {
  const at = items.findIndex(
    (item) => item.processId === delta.processId && item.providerItemId === delta.providerItemId,
  );
  const held = items[at];
  if (held === undefined) return null;
  const text = applyItemDelta(held.text, delta);
  if (text === null || text === held.text) return null;
  const next = items.slice();
  next[at] = { ...held, text };
  return next;
};

/**
 * The copy of one item to keep when a read or an `item.upsert` brings `incoming` and the client
 * holds `held`. An older copy never replaces a newer one, and a stored copy of an item still
 * streaming keeps the words the deltas added after it was written (it is written a few times a
 * second, the words arrive as they are said).
 */
export const newerItemCopy = <I extends StreamedItem>(held: I, incoming: I): I => {
  if (incoming.seq < held.seq) return held;
  const heldText = held.text ?? "";
  const stored = incoming.text ?? "";
  return incoming.status === "in-progress" &&
    heldText.length > stored.length &&
    heldText.startsWith(stored)
    ? { ...incoming, text: held.text }
    : incoming;
};
