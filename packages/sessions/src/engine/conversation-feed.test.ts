import { AgentItemId, AgentTurnId, SessionId, SessionProcessId } from "@mend/domain";
import { AgentItem } from "@mend/domain/workbench";
import { describe, expect, it } from "@mend/test-ci/effect-vitest";
import { Effect, Exit, Scope, Stream } from "effect";

import {
  CONVERSATION_FEED_CAPACITY,
  CONVERSATION_FEED_REPLAY,
  type ConversationFeed,
  type ConversationFrame,
  type ConversationLiveEvent,
  makeConversationFeed,
} from "./conversation-feed.ts";

const delta = (offset: number): ConversationLiveEvent => ({
  type: "item.delta",
  processId: SessionProcessId.make("process-1"),
  providerTurnId: "turn-1",
  providerItemId: "item-1",
  offset,
  delta: "x",
});

const publishAll = (feed: ConversationFeed, count: number, from = 0) =>
  Effect.forEach(
    Array.from({ length: count }, (_, i) => from + i),
    (offset) => feed.publish(delta(offset)),
    { discard: true },
  );

/** What a subscriber hears first: `count` frames, as numbers and types. */
const heard = (feed: ConversationFeed, after: ConversationFrame["cursor"] | null, count: number) =>
  Effect.flatMap(feed.subscribe(after), (stream) =>
    stream.pipe(
      Stream.take(count),
      Stream.map((frame) => `${frame.cursor.seq}:${frame.event.type}`),
      Stream.runCollect,
    ),
  );

/** The feed's epoch, as the cursor of the resync a new subscriber hears names it. */
const epochOf = (feed: ConversationFeed) =>
  Effect.flatMap(feed.subscribe(null), (stream) =>
    stream.pipe(
      Stream.runHead,
      Effect.map((frame) => (frame._tag === "Some" ? frame.value.cursor.epoch : "")),
    ),
  );

describe("a session's conversation feed", () => {
  it.effect("opens a stream without a cursor with a resync where the feed stands", () =>
    Effect.gen(function* () {
      const feed = yield* makeConversationFeed;
      yield* publishAll(feed, 3);
      const stream = yield* feed.subscribe(null);
      yield* feed.publish(delta(3));
      const frames = yield* stream.pipe(Stream.take(2), Stream.runCollect);
      expect(frames.map((frame) => [frame.cursor.seq, frame.event])).toEqual([
        [3, { type: "resync", reason: "subscribed" }],
        [4, delta(3)],
      ]);
    }),
  );

  it.effect("replays what a cursor it still keeps missed, then goes on live, each once", () =>
    Effect.gen(function* () {
      const feed = yield* makeConversationFeed;
      yield* publishAll(feed, 5);
      const stream = yield* feed.subscribe({ epoch: yield* epochOf(feed), seq: 2 });
      yield* feed.publish(delta(5));
      const frames = yield* stream.pipe(Stream.take(4), Stream.runCollect);
      expect(frames.map((frame) => frame.cursor.seq)).toEqual([3, 4, 5, 6]);
      expect(frames.every((frame) => frame.event.type === "item.delta")).toBe(true);
    }),
  );

  it.effect("says expired for a cursor older than it keeps, or from another run of the feed", () =>
    Effect.gen(function* () {
      const feed = yield* makeConversationFeed;
      yield* publishAll(feed, CONVERSATION_FEED_REPLAY + 3);
      const high = CONVERSATION_FEED_REPLAY + 3;
      const epoch = yield* epochOf(feed);
      // The oldest kept is 4: a cursor at 3 carries on, one at 2 has lost event 3.
      expect(yield* heard(feed, { epoch, seq: 3 }, 1)).toEqual(["4:item.delta"]);
      expect(yield* heard(feed, { epoch, seq: 2 }, 1)).toEqual([`${high}:resync`]);
      const other = yield* makeConversationFeed;
      expect(yield* heard(other, { epoch, seq: 0 }, 1)).toEqual(["0:resync"]);
      // A cursor from the future is no cursor of this feed's either.
      expect(yield* heard(feed, { epoch, seq: 10_000 }, 1)).toEqual([`${high}:resync`]);
    }),
  );

  it.effect("tells a subscriber that fell behind to resync, and carries on after", () =>
    Effect.gen(function* () {
      const feed = yield* makeConversationFeed;
      const stream = yield* feed.subscribe(null);
      // Nobody reads while more than the buffer holds is published: the oldest are dropped.
      yield* publishAll(feed, CONVERSATION_FEED_CAPACITY + 10);
      const frames = yield* stream.pipe(Stream.take(3), Stream.runCollect);
      expect(frames.map((frame) => `${frame.cursor.seq}:${frame.event.type}`)).toEqual([
        "0:resync",
        "10:resync",
        "11:item.delta",
      ]);
      expect(frames[1]?.event).toEqual({ type: "resync", reason: "lagged" });
    }),
  );

  it.effect("sends a resync in place of an item too long for a client to parse as one frame", () =>
    Effect.gen(function* () {
      const item = (id: string, data: unknown) =>
        new AgentItem({
          id: AgentItemId.make(id),
          sessionId: SessionId.make("session-1"),
          processId: SessionProcessId.make("process-1"),
          turnId: AgentTurnId.make("turn-1"),
          seq: 1,
          providerItemId: id,
          kind: "tool-call",
          status: "completed",
          title: "query",
          text: null,
          data,
          createdAt: new Date(0),
          updatedAt: new Date(0),
        });
      const feed = yield* makeConversationFeed;
      const stream = yield* feed.subscribe(null);
      // An MCP tool's raw result: past the 10 Mi code units an SSE parser takes in one frame.
      yield* feed.publish({ type: "item.completed", item: item("huge", "x".repeat(11 * 2 ** 20)) });
      const small = { type: "item.completed", item: item("small", { rows: 1 }) } as const;
      yield* feed.publish(small);
      const frames = yield* stream.pipe(Stream.take(3), Stream.runCollect);
      expect(frames.map((frame) => frame.event)).toEqual([
        { type: "resync", reason: "subscribed" },
        // The client reads the stored conversation, the item whole, through the API.
        { type: "resync", reason: "lagged" },
        small,
      ]);
    }),
  );

  it.effect("takes nothing once its scope has closed", () =>
    Effect.gen(function* () {
      const scope = yield* Scope.make();
      const feed = yield* makeConversationFeed.pipe(Scope.provide(scope));
      yield* Scope.close(scope, Exit.void);
      // A process still streaming into a session whose scope went away is never held up by it.
      yield* publishAll(feed, 3);
      expect(yield* heard(feed, null, 1)).toEqual(["3:resync"]);
    }),
  );
});
