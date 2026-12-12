import { currentOrigin, inOwnTrace, logFailure, survivePass } from "@mend/telemetry";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";

import {
  discoverLandingPullRequests,
  observeLinkedPullRequests,
} from "../pull-request-observations.ts";
import type { ShellSubscription } from "./api.ts";
import type { HubBase } from "./context.ts";
import type { HubState } from "./hub-state.ts";
import type { KeptChoices } from "./kept-choices.ts";
import type { KeptThreads } from "./kept-threads.ts";
import { UNSENT_IMAGE_TTL_MS, IMAGE_PRUNE_INTERVAL, AUTO_SETTLE_SWEEP_INTERVAL } from "./limits.ts";
import type { PublishAll } from "./publish-all.ts";
import type { Publishing } from "./publish.ts";
import type { RefreshLoop } from "./refresh-loop.ts";
import type { ThreadMarks } from "./thread-marks.ts";
import type { ThreadSources } from "./thread-sources.ts";

/**
 * The shell a client opens and follows, live and archived, with the pull requests it links read
 * again each minute, and the hub's sweeps of unsent images and of quiet work.
 */
export const makeShellViews = (
  h: HubBase &
    KeptThreads &
    KeptChoices &
    HubState &
    ThreadSources &
    Publishing &
    PublishAll &
    RefreshLoop &
    ThreadMarks,
) =>
  Effect.gen(function* () {
    const {
      cells,
      archivedChanges,
      asPerson,
      currentArchivedShell,
      currentShell,
      ensureLoaded,
      hubScope,
      images,
      keeper,
      locked,
      mend,
      pullRequestLink,
      readQuietWork,
      sequencer,
      shellChanges,
      shellLog,
      threadSources,
      imageState,
    } = h;
    const refreshPullRequests = Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      if (
        !cells.loaded ||
        cells.refreshingPullRequests ||
        now - cells.lastPullRequestRefresh < 60_000
      )
        return;
      cells.refreshingPullRequests = true;
      cells.lastPullRequestRefresh = now;
      yield* discoverLandingPullRequests({
        threads: () => {
          const changes = new Map(
            threadSources().map((source) => [source.threadId, source.changeId]),
          );
          return currentShell().threads.map((thread) => ({
            id: thread.id,
            changeId: changes.get(thread.id) ?? null,
          }));
        },
        read: (changeId) => asPerson((token) => mend.changeLandings(token, changeId)),
        apply: pullRequestLink,
      }).pipe(
        Effect.andThen(
          observeLinkedPullRequests({
            threads: () =>
              currentShell().threads.map((thread) => ({
                id: thread.id,
                projectId: thread.projectId,
                links: thread.pullRequests ?? [],
              })),
            read: (projectId, repository, number) =>
              asPerson((token) => mend.pullRequestDetail(token, projectId, repository, number)),
            apply: pullRequestLink,
          }),
        ),
        Effect.ensuring(
          Effect.sync(() => {
            cells.refreshingPullRequests = false;
          }),
        ),
      );
    });
    const shellSnapshot = ensureLoaded.pipe(
      // A trace of its own, linked to the call that asked for the shell: it reads every linked
      // pull request, and outlives that call.
      Effect.andThen(
        Effect.flatMap(currentOrigin, (origin) =>
          refreshPullRequests.pipe(
            inOwnTrace("mend.gateway.refresh_pull_requests", { origin }),
            logFailure("t3 gateway's refresh of pull requests failed"),
            Effect.forkIn(hubScope),
          ),
        ),
      ),
      Effect.andThen(locked(Effect.sync(currentShell))),
    );
    const subscribeShell = (afterSequence: number | undefined) =>
      Effect.gen(function* () {
        yield* ensureLoaded;
        // Subscribed before the snapshot or the replay is taken: nothing published after it is
        // missed, and what both carry has a sequence the client already holds, which it drops.
        const changes = yield* shellChanges.subscribe(() => true);
        const start = yield* locked(
          Effect.sync((): ShellSubscription["start"] => {
            const deltas =
              afterSequence === undefined || !sequencer.owns(afterSequence)
                ? null
                : shellLog.since(afterSequence, cells.sequence);
            return deltas === null
              ? { kind: "snapshot", snapshot: currentShell() }
              : { kind: "replay", deltas };
          }),
        );
        const subscribed: ShellSubscription = { start, changes };
        return subscribed;
      });
    const archivedShell = ensureLoaded.pipe(
      Effect.andThen(locked(Effect.sync(currentArchivedShell))),
    );
    const subscribeArchivedShell = Effect.gen(function* () {
      yield* ensureLoaded;
      const changes = yield* archivedChanges.subscribe(() => true);
      const snapshot = yield* locked(Effect.sync(currentArchivedShell));
      return { snapshot, changes };
    });
    // Images the person attached to a message never sent (a dropped draft) go after a week; the
    // hub looks once it starts and then every hour, and forgets what went.
    if (keeper !== null) {
      const pruneDrafts = Effect.flatMap(Clock.currentTimeMillis, (now) =>
        imageState.pruneImages(now - UNSENT_IMAGE_TTL_MS, keeper.id),
      ).pipe(
        Effect.flatMap((gone) =>
          locked(
            Effect.sync(() => {
              for (const imageId of gone) images.delete(imageId);
            }),
          ),
        ),
        Effect.catch((error) =>
          Effect.logWarning("t3 gateway could not let go of unsent images", {
            cause: error.message,
          }),
        ),
      );
      yield* Effect.forkIn(
        pruneDrafts.pipe(
          survivePass("t3 gateway's sweep of unsent images failed"),
          Effect.repeat(Schedule.spaced(IMAGE_PRUNE_INTERVAL)),
        ),
        hubScope,
      );
      yield* Effect.forkIn(
        // A hub nothing has read yet has no threads to settle: its first read settles them.
        Effect.suspend(() => (cells.loaded ? readQuietWork({ onTimer: true }) : Effect.void)).pipe(
          survivePass("t3 gateway's sweep of quiet threads failed"),
          Effect.repeat(Schedule.spaced(AUTO_SETTLE_SWEEP_INTERVAL)),
        ),
        hubScope,
      );
    }
    if (keeper !== null)
      yield* Effect.forkIn(
        refreshPullRequests.pipe(
          survivePass("t3 gateway's refresh of pull requests failed"),
          Effect.repeat(Schedule.spaced("1 minute")),
        ),
        hubScope,
      );
    return { archivedShell, shellSnapshot, subscribeArchivedShell, subscribeShell };
  });

export type ShellViews = Effect.Success<ReturnType<typeof makeShellViews>>;
