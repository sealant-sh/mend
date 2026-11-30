import type { ConversationEvent } from "@mend/api-contracts/conversation-events";
import { detachTrace, logFailure } from "@mend/telemetry";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Stream from "effect/Stream";

import type { HubBase } from "./context.ts";
import type { HubState } from "./hub-state.ts";
import { STREAMED_PUBLISH } from "./limits.ts";
import { type Watch, takeStreamedItem, mendItemOf, takeStreamedDelta } from "./model.ts";
import type { Publishing } from "./publish.ts";

/**
 * Following a live conversation: the words Mend streams for a watched thread, gathered for a beat
 * and published.
 */
export const makeFollowLive = (h: HubBase & HubState & Publishing) => {
  const { cells, asPerson, hubScope, locked, mend, publishThread, requestRefresh, watches } = h;
  /** Threads whose publish is set for a beat from now, gathering the words that stream in. */
  const publishSoon = new Set<string>();
  const publishStreamed = (threadId: string) =>
    Effect.suspend(() => {
      if (publishSoon.has(threadId)) return Effect.void;
      publishSoon.add(threadId);
      return Effect.sleep(STREAMED_PUBLISH).pipe(
        Effect.andThen(
          locked(
            Effect.suspend(() => {
              publishSoon.delete(threadId);
              return watches.has(threadId) ? publishThread(threadId) : Effect.void;
            }),
          ),
        ),
        logFailure("t3 gateway could not publish a streamed thread", { threadId }),
        Effect.forkIn(hubScope),
        Effect.asVoid,
      );
    });
  /**
   * One event of a watched thread's conversation stream: words and stored items go straight into
   * the watch and the thread is published; a turn or a request that moved, or a `resync` after
   * missed events, reads the conversation as a pointer would.
   */
  const onConversation = (threadId: string, watch: Watch, event: ConversationEvent) => {
    switch (event.type) {
      case "item.upsert":
      case "item.completed":
        return locked(Effect.sync(() => takeStreamedItem(watch, mendItemOf(event.item)))).pipe(
          Effect.andThen(publishStreamed(threadId)),
        );
      case "item.delta":
        return locked(Effect.sync(() => takeStreamedDelta(watch, event))).pipe(
          Effect.flatMap((changed) => (changed ? publishStreamed(threadId) : Effect.void)),
        );
      case "resync":
        // `subscribed` opens every stream: the watch was read as it started, and the pointers
        // keep it current. Only a stream that missed events (`expired`, `lagged`) reads again.
        return event.reason === "subscribed"
          ? Effect.void
          : requestRefresh(`conversation:${threadId}`);
      default:
        return requestRefresh(`conversation:${threadId}`);
    }
  };
  /**
   * A watched thread follows its session's conversation stream while the session is live
   * (`GET /api/sessions`), and stops once it is not: a settled session has no stream, and each
   * one counts against the person's budget. A stream Mend refuses (a Mend from before it) ends,
   * and the pointers keep the thread current as before.
   */
  const followLive = (threadId: string) =>
    Effect.suspend(() => {
      const watch = watches.get(threadId);
      if (watch === undefined) return Effect.void;
      const live = cells.active.has(threadId);
      if (live && watch.following === null) {
        // A stream that ends on its own (Mend refused it) stays the watch's until the session
        // is no longer live: it is not asked for again on every pointer.
        return asPerson((token) =>
          mend
            .conversation(token, threadId)
            .pipe(Stream.runForEach((event) => onConversation(threadId, watch, event))),
        ).pipe(
          Effect.catch(() => Effect.void),
          logFailure("t3 gateway's follow of a live conversation failed", { threadId }),
          // It outlives the read that started it: what it reads is a trace of its own.
          detachTrace,
          Effect.forkIn(hubScope),
          Effect.map((started) => {
            watch.following = started;
          }),
        );
      }
      if (!live && watch.following !== null) {
        const following = watch.following;
        watch.following = null;
        return Effect.forkIn(Fiber.interrupt(following), hubScope).pipe(Effect.asVoid);
      }
      return Effect.void;
    });
  const followEveryLive = Effect.suspend(() =>
    Effect.forEach([...watches.keys()], followLive, { discard: true }),
  );
  return { followEveryLive, followLive };
};

export type FollowLive = ReturnType<typeof makeFollowLive>;
