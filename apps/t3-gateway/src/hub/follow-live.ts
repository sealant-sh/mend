import type { ConversationEvent } from "@mend/api-contracts/conversation-events";
import { detachTrace, logFailure } from "@mend/telemetry";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import { MendDeviceRefused, type MendUnavailable } from "../mend-errors.ts";
import type { HubBase } from "./context.ts";
import type { HubState } from "./hub-state.ts";
import { FOLLOW_RETRY, STREAMED_PUBLISH } from "./limits.ts";
import { type Watch, takeStreamedItem, mendItemOf, takeStreamedDelta } from "./model.ts";
import type { Publishing } from "./publish.ts";
import { toolPreview } from "./tool-previews.ts";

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

/** Statuses that stand while the session does: signed out, not allowed, or no such session. */
const LASTING_REFUSALS: ReadonlySet<number> = new Set([401, 403, 404]);

/**
 * Whether Mend's answer to a conversation stream stands while its session does. Anything else that
 * stopped the stream (a frame too large, another 4xx) may not happen again.
 */
const refusedForGood = (error: MendDeviceRefused | MendUnavailable): boolean =>
  error instanceof MendDeviceRefused ||
  (error.status !== null && LASTING_REFUSALS.has(error.status));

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
   * missed events, reads the conversation as a pointer would. `reopened` says the stream was
   * opened again after one that stopped, so even its first `resync` follows a gap.
   */
  const onConversation = (
    threadId: string,
    watch: Watch,
    event: ConversationEvent,
    reopened: boolean,
  ) => {
    switch (event.type) {
      case "item.upsert":
      case "item.completed":
        return locked(
          Effect.sync(() => takeStreamedItem(watch, toolPreview(mendItemOf(event.item)))),
        ).pipe(Effect.andThen(publishStreamed(threadId)));
      case "item.delta":
        return locked(Effect.sync(() => takeStreamedDelta(watch, event))).pipe(
          Effect.flatMap((changed) => (changed ? publishStreamed(threadId) : Effect.void)),
        );
      case "resync":
        // `subscribed` opens every stream: the watch was read as it started, and the pointers
        // keep it current. Only a stream that missed events (`expired`, `lagged`), or one opened
        // again after a stop, whose events in between nobody replays, reads again.
        return event.reason === "subscribed" && !reopened
          ? Effect.void
          : requestRefresh(`conversation:${threadId}`);
      default:
        return requestRefresh(`conversation:${threadId}`);
    }
  };
  /**
   * A watched thread follows its session's conversation stream while the session is live
   * (`GET /api/sessions`), and stops once it is not: a settled session has no stream, and each
   * one counts against the person's budget. A stream Mend refuses for good (a Mend from before
   * it) ends, and the pointers keep the thread current as before.
   */
  /**
   * Threads whose stream Mend refused for good while their session was live (a Mend from before
   * the stream, a session it no longer has, access lost): not asked for again on every pointer,
   * only once the session has been not live and is live again. A stream that stopped any other way
   * is followed again after a wait (`FOLLOW_RETRY`) and never lands here.
   */
  const refusedFollows = new Set<string>();
  const followLive = (threadId: string) =>
    Effect.suspend(() => {
      const watch = watches.get(threadId);
      if (watch === undefined) return Effect.void;
      const live = cells.active.has(threadId);
      if (!live) refusedFollows.delete(threadId);
      if (live && watch.following === null && !refusedFollows.has(threadId)) {
        let opened = 0;
        return Effect.suspend(() => {
          const reopened = opened > 0;
          opened += 1;
          return asPerson((token) =>
            mend
              .conversation(token, threadId)
              .pipe(Stream.runForEach((event) => onConversation(threadId, watch, event, reopened))),
          );
        }).pipe(
          Effect.tapError((error) =>
            refusedForGood(error)
              ? Effect.void
              : Effect.logWarning(
                  "t3 gateway's follow of a live conversation stopped · following again",
                ).pipe(Effect.annotateLogs({ threadId, error: error.message })),
          ),
          Effect.retry({ while: (error) => !refusedForGood(error), schedule: FOLLOW_RETRY }),
          // Only a refusal that stands while the session does gets here.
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
