import { logFailure } from "@mend/telemetry";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";

import * as Queueing from "../queue.ts";
import { worktreePathOf } from "../shell.ts";
import type { ThreadCommands } from "./api.ts";
import type { HubBase } from "./context.ts";
import { ThreadCommandRefused } from "./errors.ts";
import type { HubState } from "./hub-state.ts";
import type { KeptQueues } from "./kept-queues.ts";
import type { KeptThreads } from "./kept-threads.ts";
import { isOpenTurn } from "./model.ts";
import type { Preparations } from "./preparations.ts";
import type { PublishAll } from "./publish-all.ts";
import type { QueueKeeping } from "./queue-keeping.ts";
import type { RefreshLoop } from "./refresh-loop.ts";
import type { Refresh } from "./refresh.ts";
import { asCommandRefusal, STOPPED_BEFORE_SENT } from "./refusals.ts";
import type { ThreadSources } from "./thread-sources.ts";

/**
 * The commands that end or rename a thread: confirm its branch, rename, stop, stop after a settle,
 * and remove.
 */
export const makeThreadLifecycle = (
  h: HubBase &
    KeptThreads &
    KeptQueues &
    HubState &
    ThreadSources &
    PublishAll &
    Refresh &
    RefreshLoop &
    QueueKeeping &
    Preparations,
) => {
  const {
    cells,
    conversations,
    ensureLoaded,
    hubScope,
    launcher,
    locked,
    mend,
    projectOfThread,
    projects,
    publishAll,
    queueOf,
    queues,
    refreshProject,
    removing,
    requestRefresh,
    sentSteers,
    sessionIdOf,
    sourceOf,
    steerReadBarriers,
    stopPreparing,
    stoppedTurns,
    unkeptSent,
    threadState,
  } = h;
  const confirmBranch: ThreadCommands["confirmBranch"] = (command) =>
    Effect.gen(function* () {
      yield* ensureLoaded;
      const sessionId = sessionIdOf(command.threadId);
      const projectId = yield* projectOfThread(command.threadId, sessionId);
      const detail = yield* asCommandRefusal(
        mend.sessionDetail(command.session.deviceToken, sessionId),
      );
      if (detail.session.ownerUserId !== command.session.mendUser.id)
        return yield* new ThreadCommandRefused({
          reason: "Only the change's owner changes its branch.",
          authorization: true,
        });
      const entry = projects.get(projectId);
      if (
        detail.session.branch !== command.branch ||
        (command.expectedBranch !== undefined &&
          command.expectedBranch !== detail.session.branch) ||
        (command.worktreePath !== undefined &&
          (entry === undefined ||
            command.worktreePath !== worktreePathOf(entry.project, detail.session)))
      )
        return yield* new ThreadCommandRefused({
          reason:
            "The branch metadata does not match this worktree. Refresh its Git status before trying again.",
          authorization: false,
        });
      yield* refreshProject(projectId);
      return yield* locked(Effect.sync(() => cells.sequence));
    });
  const rename: ThreadCommands["rename"] = (command) =>
    Effect.gen(function* () {
      yield* ensureLoaded;
      const sessionId = sessionIdOf(command.threadId);
      const projectId = yield* projectOfThread(command.threadId, sessionId);
      yield* asCommandRefusal(
        mend.labelSession(command.session.deviceToken, sessionId, command.title),
      );
      yield* refreshProject(projectId).pipe(Effect.catch(() => requestRefresh("all")));
      return yield* locked(Effect.sync(() => cells.sequence));
    });
  const stop: ThreadCommands["stop"] = (command) =>
    Effect.gen(function* () {
      yield* ensureLoaded;
      const sessionId = sessionIdOf(command.threadId);
      const projectId = yield* projectOfThread(command.threadId, sessionId);
      yield* asCommandRefusal(mend.stopSession(command.session.deviceToken, sessionId));
      // A stopped session is not launched again for what was already queued; resuming is.
      yield* locked(
        Effect.gen(function* () {
          const queue = queueOf(sessionId);
          yield* stopPreparing(sessionId, STOPPED_BEFORE_SENT);
          for (const turn of sourceOf(sessionId)?.turns ?? [])
            if (turn.status === "running") stoppedTurns.add(turn.id);
          Queueing.holdIfQueued(queue, true);
          yield* publishAll;
        }),
      );
      yield* requestRefresh(`project:${projectId}`);
      return yield* locked(Effect.sync(() => cells.sequence));
    });
  /** Why a settled thread's session is left running, or null when it can stop now. */
  const settleKeeps = (sessionId: string, personId: string): string | null => {
    const source = sourceOf(sessionId);
    if (source === null) return "the thread is not in this environment";
    // A setting only ever stops its owner's own sessions, never a teammate's they can see.
    if (source.session.ownerUserId !== personId) return "the session is someone else's";
    // Live and between turns, or running one: a session starting, waiting on an approval, or
    // already ending is left as it is.
    if (source.session.status !== "idle" && source.session.status !== "running")
      return `the session is ${source.session.status}`;
    const turns = conversations.get(sessionId)?.turns ?? [];
    const queue = queues.get(sessionId);
    if (
      turns.some(isOpenTurn) ||
      (queue?.steers.length ?? 0) > 0 ||
      queue?.preparation?.status === "running" ||
      (queue?.entries ?? []).some(Queueing.canProgress)
    )
      return "its agent is working";
    return null;
  };
  const stopAfterSettle: ThreadCommands["stopAfterSettle"] = (command) =>
    Effect.gen(function* () {
      const settings = yield* mend.settleSettings(command.session.deviceToken);
      if (!settings.stopSessionOnSettle) return;
      yield* ensureLoaded;
      const sessionId = sessionIdOf(command.threadId);
      const keeps = yield* locked(
        Effect.sync(() => settleKeeps(sessionId, command.session.mendUser.id)),
      );
      if (keeps !== null) {
        yield* Effect.logInfo("t3 gateway left a settled thread's session running", {
          sessionId,
          reason: keeps,
        });
        return;
      }
      yield* stop(command);
    }).pipe(
      Effect.catch((error) =>
        Effect.logWarning("t3 gateway could not stop a settled thread's session", {
          threadId: command.threadId,
          cause: error._tag,
        }),
      ),
      logFailure("t3 gateway's stop of a settled thread's session failed", {
        threadId: command.threadId,
      }),
      Effect.forkIn(hubScope),
      Effect.asVoid,
    );
  const remove: ThreadCommands["remove"] = (command) =>
    Effect.gen(function* () {
      yield* ensureLoaded;
      const token = command.session.deviceToken;
      const sessionId = sessionIdOf(command.threadId);
      const projectId = yield* projectOfThread(command.threadId, sessionId);
      // Mend removes only a settled session; a live one is stopped first, once.
      const report = yield* asCommandRefusal(
        mend
          .removeSession(token, sessionId)
          .pipe(
            Effect.catch((error) =>
              error._tag === "MendCommandRefused" && error.tag === "SessionActive"
                ? mend
                    .stopSession(token, sessionId)
                    .pipe(Effect.andThen(mend.removeSession(token, sessionId)))
                : Effect.fail(error),
            ),
          ),
      );
      if (!report.removed && launcher !== null) {
        // Kept before the thread goes, so a restart never brings it back.
        yield* threadState.keepRemoval(launcher, sessionId, yield* Clock.currentTimeMillis).pipe(
          Effect.catch((error) =>
            Effect.logWarning("t3 gateway could not keep a pending removal", {
              cause: error.message,
            }),
          ),
        );
      }
      yield* locked(
        Effect.gen(function* () {
          // Mend keeps the row until its workspace has stopped; t3code's client has let it go.
          if (!report.removed) removing.add(sessionId);
          const queue = queueOf(sessionId);
          queue.steers = [];
          sentSteers.delete(sessionId);
          unkeptSent.delete(sessionId);
          steerReadBarriers.delete(sessionId);
          Queueing.failAll(queue, "The thread was deleted.");
          yield* publishAll;
        }),
      );
      // The client's id for the thread goes with it, removed now or once its workspace stops.
      if (launcher !== null) {
        yield* threadState.forgetThread(launcher, sessionId).pipe(
          Effect.catch((error) =>
            Effect.logWarning("t3 gateway could not forget a deleted thread", {
              cause: error.message,
            }),
          ),
        );
      }
      yield* requestRefresh(`project:${projectId}`);
      return yield* locked(Effect.sync(() => cells.sequence));
    });
  return { confirmBranch, remove, rename, stop, stopAfterSettle };
};

export type ThreadLifecycle = ReturnType<typeof makeThreadLifecycle>;
