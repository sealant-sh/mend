import type { ConversationEvent } from "@mend/api-contracts/conversation-events";
import { detachTrace, logFailure } from "@mend/telemetry";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import type { HubBase } from "./context.ts";
import type { HubState } from "./hub-state.ts";
import { STREAMED_PUBLISH } from "./limits.ts";
import { type Watch, takeStreamedItem, mendItemOf, takeStreamedDelta } from "./model.ts";
import type { Publishing } from "./publish.ts";

/**
 * Forks `follow` into `scope` and holds its fiber in `holder.following` while it runs. However it
 * ends (refused, interrupted, a defect), the holder no longer names it, so the next pointer can
 * follow the thread again; a later follow already held there is left alone.
 */
export const followHeld = (
  holder: { following: Fiber.Fiber<void> | null },
  follow: Effect.Effect<void>,
  scope: Scope.Scope,
): Effect.Effect<void> =>
  follow.pipe(
    Effect.forkIn(scope),
    Effect.map((started) => {
      holder.following = started;
      // An observer, not `Effect.ensuring`: a fiber interrupted before it ran never runs its
      // finalizers, and would stay held. The observer runs at once for one that already ended.
      started.addObserver(() => {
        if (holder.following === started) holder.following = null;
      });
    }),
  );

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
  /**
   * Threads whose stream Mend refused while their session was live (a Mend from before the
   * stream, a session it no longer has): not asked for again on every pointer, only once the
   * session has been not live and is live again.
   */
  const refusedFollows = new Set<string>();
  const followLive = (threadId: string) =>
    Effect.suspend(() => {
      const watch = watches.get(threadId);
      if (watch === undefined) return Effect.void;
      const live = cells.active.has(threadId);
      if (!live) refusedFollows.delete(threadId);
      if (live && watch.following === null && !refusedFollows.has(threadId)) {
        return asPerson((token) =>
          mend
            .conversation(token, threadId)
            .pipe(Stream.runForEach((event) => onConversation(threadId, watch, event))),
        ).pipe(
          // The stream fails only when Mend refuses it: that answer stands while the session does.
          Effect.catch(() => Effect.sync(() => void refusedFollows.add(threadId))),
          logFailure("t3 gateway's follow of a live conversation failed", { threadId }),
          // It outlives the read that started it: what it reads is a trace of its own.
          detachTrace,
          (follow) => followHeld(watch, follow, hubScope),
        );
      }
      if (!live && watch.following !== null) {
        const following = watch.following;
        watch.following = null;
        return Effect.forkIn(Fiber.interrupt(following), hubScope).pipe(Effect.asVoid);
      }
      return Effect.void;
    });
  const followEveryLive = Effect.suspend(() => {
    for (const threadId of refusedFollows)
      if (!watches.has(threadId)) refusedFollows.delete(threadId);
    return Effect.forEach([...watches.keys()], followLive, { discard: true });
  });
  return { followEveryLive, followLive };
};

export type FollowLive = ReturnType<typeof makeFollowLive>;
