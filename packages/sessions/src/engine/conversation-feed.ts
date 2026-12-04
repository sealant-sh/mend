import type {
  ConversationCursor,
  ConversationEvent,
} from "@mend/api-contracts/conversation-events";
import { Clock, Effect, PubSub, Random, type Scope, Stream } from "effect";

/** One event of a session's conversation, numbered by the feed that carried it. */
export interface ConversationFrame {
  readonly cursor: ConversationCursor;
  readonly event: ConversationEvent;
}

/** What a live process says: any event but `resync`, which only the feed says. */
export type ConversationLiveEvent = Exclude<ConversationEvent, { readonly type: "resync" }>;

/**
 * One session's conversation as it happens, in memory: the words an agent streams, its turns
 * starting and ending, items as they are stored. It lives on the session's scope
 * (`SessionScope.conversation`) and goes with it, so a session that has settled keeps none.
 *
 * Nothing here is durable. A client that missed what the feed no longer keeps is told `resync` and
 * reads the stored conversation through the API, then carries on from the feed.
 */
export interface ConversationFeed {
  /** Numbers the event and hands it to every subscriber. Never waits on a slow one. */
  readonly publish: (event: ConversationLiveEvent) => Effect.Effect<void>;
  /**
   * Every event after `after` that the feed still keeps, then every new one, each once and in
   * order. A `resync` comes first when `after` is null or no longer kept, and in the stream
   * wherever this subscriber fell so far behind that events were dropped for it.
   */
  readonly subscribe: (
    after: ConversationCursor | null,
  ) => Effect.Effect<Stream.Stream<ConversationFrame>, never, Scope.Scope>;
}

/**
 * Events a subscriber may fall behind before it loses the oldest: a reply streams a few hundred
 * deltas a second at most, so seconds of a stalled client.
 */
export const CONVERSATION_FEED_CAPACITY = 1024;

/**
 * Events kept for a client that reconnects: about a reply's worth of deltas, enough for a phone
 * that lost its network for a moment to carry on without reading the conversation again.
 */
export const CONVERSATION_FEED_REPLAY = 256;

/**
 * The longest event the feed carries as itself, in UTF-16 code units of its JSON. A client's SSE
 * parser refuses a frame over 10 Mi of them (Effect's `Sse.decode`) and stops the stream, and the
 * frame stays among those a reconnect replays, so the client never got past it. Item text is
 * capped (`ITEM_TEXT_LIMIT`), but a tool's raw `data` and a request's `detail` are not.
 */
const EVENT_MAX_CHARS = 4 * 1024 * 1024;

/**
 * The event as the feed carries it: one too long for a frame becomes a `resync`, after which a
 * client reads the stored conversation, the item or request whole, through the API.
 */
const carried = (event: ConversationLiveEvent): ConversationEvent => {
  switch (event.type) {
    case "item.upsert":
    case "item.completed":
    case "approval.requested":
      return JSON.stringify(event).length > EVENT_MAX_CHARS
        ? { type: "resync", reason: "lagged" }
        : event;
    default:
      return event;
  }
};

/** Names this run of a feed, so a cursor from an earlier run is never read as this one's. */
const feedEpoch = Effect.gen(function* () {
  const now = yield* Clock.currentTimeMillis;
  const salt = yield* Random.nextIntBetween(0, 36 ** 4);
  return `${now.toString(36)}${salt.toString(36).padStart(4, "0")}`;
});

export const makeConversationFeed: Effect.Effect<ConversationFeed, never, Scope.Scope> = Effect.gen(
  function* () {
    const epoch = yield* feedEpoch;
    const pubsub = yield* Effect.acquireRelease(
      PubSub.sliding<ConversationFrame>(CONVERSATION_FEED_CAPACITY),
      PubSub.shutdown,
    );
    // The last `CONVERSATION_FEED_REPLAY` frames, oldest first. `seq` and `recent` change together
    // and only synchronously, so a subscriber's snapshot is always a suffix ending at `seq`.
    const recent: Array<ConversationFrame> = [];
    let seq = 0;

    const frameAt = (at: number, event: ConversationEvent): ConversationFrame => ({
      cursor: { epoch, seq: at },
      event,
    });

    const publish = (event: ConversationLiveEvent): Effect.Effect<void> =>
      Effect.suspend(() => {
        seq += 1;
        const frame = frameAt(seq, carried(event));
        recent.push(frame);
        if (recent.length > CONVERSATION_FEED_REPLAY) recent.shift();
        // Numbered, kept and handed over in one step, so concurrent publishers cannot reorder.
        // Only a full buffer takes the effectful path, which drops the oldest for whoever lags.
        return PubSub.publishUnsafe(pubsub, frame)
          ? Effect.void
          : Effect.asVoid(PubSub.publish(pubsub, frame));
      });

    const subscribe = (after: ConversationCursor | null) =>
      Effect.gen(function* () {
        // Subscribe, then read what is kept: an event published in between is in both, and is
        // dropped from the live half by its number; none can fall between the two.
        const subscription = yield* PubSub.subscribe(pubsub);
        const kept = recent.slice();
        const high = seq;
        const oldest = kept[0]?.cursor.seq ?? high + 1;
        const resumes =
          after !== null && after.epoch === epoch && after.seq <= high && after.seq >= oldest - 1;
        const head = resumes
          ? kept.filter((frame) => frame.cursor.seq > after.seq)
          : [frameAt(high, { type: "resync", reason: after === null ? "subscribed" : "expired" })];
        const live = Stream.fromSubscription(subscription).pipe(
          Stream.mapAccum(
            () => high,
            (last, frame): readonly [number, ReadonlyArray<ConversationFrame>] => {
              const at = frame.cursor.seq;
              if (at <= last) return [last, []];
              if (at === last + 1) return [at, [frame]];
              return [at, [frameAt(at - 1, { type: "resync", reason: "lagged" }), frame]];
            },
          ),
        );
        return Stream.concat(Stream.fromIterable(head), live);
      });

    return { publish, subscribe };
  },
);
