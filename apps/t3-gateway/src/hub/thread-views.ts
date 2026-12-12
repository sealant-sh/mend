import { logFailure } from "@mend/telemetry";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Stream from "effect/Stream";

import { threadProjectionOf } from "../thread-projection.ts";
import type { ThreadSnapshot, ThreadSubscription } from "./api.ts";
import type { HubBase } from "./context.ts";
import type { ConversationReads } from "./conversation-reads.ts";
import type { FollowLive } from "./follow-live.ts";
import type { HubState } from "./hub-state.ts";
import { WATCH_GRACE } from "./limits.ts";
import { type Watch, mergeItems } from "./model.ts";
import { printProjection } from "./print.ts";
import type { Publishing } from "./publish.ts";
import type { RefreshLoop } from "./refresh-loop.ts";
import type { Refresh } from "./refresh.ts";
import type { ThreadSources } from "./thread-sources.ts";

/**
 * A thread's snapshot and its subscription: what a client opening a thread reads, then follows.
 */
export const makeThreadViews = (
  h: HubBase &
    HubState &
    ThreadSources &
    Publishing &
    FollowLive &
    ConversationReads &
    Refresh &
    RefreshLoop,
) => {
  const {
    cells,
    appReferences,
    applyRetirements,
    ensureThreadLoaded,
    followLive,
    hubScope,
    isKnownThread,
    locked,
    publishThread,
    readItemsAfter,
    readMcpAppRefs,
    readRetirements,
    readTurnCheckpointsInBackground,
    sequencer,
    sourceOf,
    threadChanges,
    watches,
  } = h;
  const threadSnapshot = (threadId: string) =>
    Effect.gen(function* () {
      yield* ensureThreadLoaded(threadId);
      const watched = watches.has(threadId);
      if (!watched && !(yield* locked(Effect.sync(() => isKnownThread(threadId))))) return null;
      if (!appReferences.has(threadId)) yield* readMcpAppRefs(threadId);
      // An unwatched thread's items are read for this snapshot alone.
      const items = watched ? null : yield* readItemsAfter(threadId, 0);
      return yield* locked(
        Effect.gen(function* () {
          const source = sourceOf(threadId);
          if (source === null) return null;
          const built =
            items === null
              ? yield* publishThread(threadId)
              : (yield* printProjection(threadProjectionOf(source, items), "snapshot")).projection;
          if (built === null) return null;
          const snapshot: ThreadSnapshot = { snapshotSequence: cells.sequence, projection: built };
          return snapshot;
        }),
      );
    }).pipe(Effect.scoped);
  // A grace timer must not hold an evicted watch's items or remove a later watch.
  let lastIdle = 0;
  const expire = (threadId: string, idle: number) =>
    Effect.sleep(WATCH_GRACE).pipe(
      Effect.andThen(
        Effect.suspend(() => {
          const watch = watches.get(threadId);
          if (watch === undefined || watch.count !== 0 || watch.idle !== idle) return Effect.void;
          watches.delete(threadId);
          const following = watch.following;
          watch.following = null;
          return following === null ? Effect.void : Fiber.interrupt(following);
        }),
      ),
      logFailure("t3 gateway: an idle thread watch was not let go", { threadId }),
      Effect.forkIn(hubScope),
      Effect.asVoid,
    );
  const subscribeThread = (threadId: string, afterSequence?: number) =>
    Effect.gen(function* () {
      yield* ensureThreadLoaded(threadId);
      if (!(yield* locked(Effect.sync(() => isKnownThread(threadId))))) return null;
      if (!appReferences.has(threadId)) yield* readMcpAppRefs(threadId);
      const watch = yield* Effect.acquireRelease(
        Effect.sync(() => {
          const existing = watches.get(threadId);
          if (existing !== undefined) {
            existing.count += 1;
            return existing;
          }
          const fresh: Watch = {
            count: 1,
            idle: 0,
            items: new Map(),
            cursor: 0,
            bytes: 0,
            prints: null,
            thread: null,
            log: null,
            chain: null,
            endedTurns: -1,
            chainReadAt: 0,
            chainRetries: 0,
            chainRecheck: false,
            following: null,
          };
          watches.set(threadId, fresh);
          return fresh;
        }),
        // Kept a while after its last subscriber, so a client that reconnects resumes it.
        (held) =>
          Effect.suspend(() => {
            held.count -= 1;
            if (held.count > 0) return Effect.void;
            // A subscriber that came and went since leaves its own full grace.
            held.idle = ++lastIdle;
            return expire(threadId, held.idle);
          }),
      );
      const [read, retired] = yield* Effect.all(
        [readItemsAfter(threadId, watch.cursor), readRetirements([threadId], cells.active)],
        { concurrency: 2 },
      );
      // Subscribed before the snapshot is taken: nothing published after it is missed.
      // Only this thread's changes are buffered for it.
      const published = yield* threadChanges.subscribe((change) => change.threadId === threadId);
      const opened = yield* locked(
        Effect.gen(function* () {
          // What the client missed is taken before catching up: the catch-up's own changes
          // reach it through `published`.
          const missed =
            afterSequence === undefined || watch.log === null || !sequencer.owns(afterSequence)
              ? null
              : watch.log.since(afterSequence, cells.sequence);
          mergeItems(watch, read);
          applyRetirements(retired);
          yield* followLive(threadId);
          const projection = yield* publishThread(threadId);
          return { missed, projection, at: cells.sequence };
        }),
      );
      if (opened.projection === null) return null;
      yield* readTurnCheckpointsInBackground(threadId);
      const changes = published.pipe(Stream.map((change) => change.change));
      const subscribed: ThreadSubscription = {
        start:
          opened.missed === null
            ? {
                kind: "snapshot",
                snapshot: { snapshotSequence: opened.at, projection: opened.projection },
              }
            : { kind: "replay", changes: opened.missed },
        changes,
      };
      return subscribed;
    });
  return { subscribeThread, threadSnapshot };
};

export type ThreadViews = ReturnType<typeof makeThreadViews>;
