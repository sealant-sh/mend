import * as Effect from "effect/Effect";

import { mcpAppAttachmentId } from "../mcp-app-projection.ts";
import { nativeTaskStopTarget } from "../native-task-stop.ts";
import * as Queueing from "../queue.ts";
import { recordedUsageOf } from "../recorded-usage.ts";
import type { BearerSession } from "../state.ts";
import { makeThreadFinder } from "../thread-find.ts";
import type { ThreadCommands, PersonHub } from "./api.ts";
import type { HubBase } from "./context.ts";
import type { HubState } from "./hub-state.ts";
import type { ImageStore } from "./image-store.ts";
import type { KeptThreads } from "./kept-threads.ts";
import type { NextChoices } from "./next-choices.ts";
import type { Preparations } from "./preparations.ts";
import type { ProjectCommands } from "./projects.ts";
import type { QueueCommands } from "./queue-commands.ts";
import type { QueueKeeping } from "./queue-keeping.ts";
import type { RefreshLoop } from "./refresh-loop.ts";
import type { Refresh } from "./refresh.ts";
import { refused, asCommandRefusal } from "./refusals.ts";
import type { Sending } from "./send.ts";
import type { SettingsApi } from "./settings-api.ts";
import type { ShellViews } from "./shell-views.ts";
import type { ThreadHistory } from "./thread-history.ts";
import type { Launches } from "./thread-launch.ts";
import type { ThreadLifecycle } from "./thread-lifecycle.ts";
import type { ThreadMarks } from "./thread-marks.ts";
import type { ThreadSources } from "./thread-sources.ts";
import type { ThreadViews } from "./thread-views.ts";
import type { TurnDelivery } from "./turn-delivery.ts";
import type { Worktrees } from "./worktrees.ts";

/**
 * The person's hub as its callers see it (`PersonHub`): every view and command, gathered.
 */
export const makeSurface = (
  h: HubBase &
    KeptThreads &
    HubState &
    ThreadSources &
    Refresh &
    RefreshLoop &
    QueueKeeping &
    TurnDelivery &
    Preparations &
    NextChoices &
    ImageStore &
    Sending &
    ThreadViews &
    QueueCommands &
    Launches &
    ThreadLifecycle &
    ThreadMarks &
    ThreadHistory &
    ProjectCommands &
    ShellViews &
    Worktrees &
    SettingsApi,
): PersonHub => {
  const {
    cells,
    input,
    appReferences,
    archivedShell,
    asPerson,
    authorizeContext,
    bindUploadedImages,
    cancelQueued,
    changeOfWorktree,
    changeQueue,
    confirmBranch,
    conversations,
    createProject,
    deleteUploadedImage,
    ensureLoaded,
    fork,
    imageOf,
    interrupt,
    isKnownThread,
    launch,
    locationOf,
    locked,
    mend,
    mergeBack,
    persistImages,
    persistUploadedImage,
    promote,
    providerSignals,
    pullRequestLink,
    queueOf,
    readableSessionId,
    refreshProject,
    refreshSkillsAt,
    remove,
    removeKeybinding,
    removeProject,
    removeWorktree,
    rename,
    requestRefresh,
    respond,
    resumeHistory,
    resumeQueue,
    retryPreparation,
    rollback,
    saveProjectScripts,
    selectionRefusal,
    send,
    sessionIdOf,
    setArchived,
    setInteractionMode,
    setLifecycle,
    setNextMode,
    setNextSelection,
    setVisited,
    settings,
    setups,
    shellSnapshot,
    sourceOf,
    startQueued,
    stop,
    stopAfterSettle,
    subscribeArchivedShell,
    subscribeSettings,
    subscribeShell,
    subscribeThread,
    terminals,
    threadSnapshot,
    threadSources,
    tokens,
    turnDiff,
    updateModelPreferences,
    updatePersonPreferences,
    upsertKeybinding,
    workspaceSkills,
    worktreeFileOf,
  } = h;
  // A thread a t3code client launched is addressed by the client's id; everything inside the
  // hub is keyed by the Mend session.
  const commands: ThreadCommands = {
    rollback,
    fork,
    mergeBack,
    promote: (command) => promote({ ...command, threadId: sessionIdOf(command.threadId) }),
    setInteractionMode,
    send: (command) => send({ ...command, threadId: sessionIdOf(command.threadId) }),
    interrupt: (command) => interrupt({ ...command, threadId: sessionIdOf(command.threadId) }),
    cancelQueued: (threadId, runId) => cancelQueued(sessionIdOf(threadId), runId),
    resumeQueue: (threadId) => resumeQueue(sessionIdOf(threadId)),
    startQueued: (threadId, runId) => startQueued(sessionIdOf(threadId), runId),
    editQueued: (threadId, runId, text, imageIds, context) =>
      Effect.gen(function* () {
        const sessionId = sessionIdOf(threadId);
        const selection =
          imageIds === undefined
            ? null
            : selectionRefusal(imageIds, (image) => sessionIdOf(image.threadId) === sessionId);
        if (selection !== null) return yield* refused(selection);
        const entry = queueOf(sessionId).entries.find((candidate) => candidate.runId === runId);
        if (entry !== undefined)
          yield* authorizeContext({
            text,
            context: context ?? entry.context,
            token: entry.token,
          });
        yield* resumeHistory(sessionId, runId);
        if (imageIds !== undefined) {
          yield* locked(
            Effect.gen(function* () {
              const queued = queueOf(sessionId).entries.find(
                (candidate) => candidate.runId === runId,
              );
              if (queued !== undefined)
                yield* bindUploadedImages(imageIds, sessionId, queued.messageId);
            }),
          );
        }
        return yield* changeQueue(sessionId, (queue) =>
          Queueing.edit(queue, runId, text, imageIds, context),
        );
      }),
    reorderQueued: (threadId, runId, beforeRunId) =>
      changeQueue(sessionIdOf(threadId), (queue) => Queueing.reorder(queue, runId, beforeRunId)),
    respond: (command) => respond({ ...command, threadId: sessionIdOf(command.threadId) }),
    launch,
    retryPreparation,
    confirmBranch,
    rename,
    stop,
    stopAfterSettle,
    remove,
    setNextMode,
    setNextSelection,
    setArchived,
    setLifecycle,
    pullRequestLink,
    setVisited,
  };
  return {
    stopNativeTask: (
      session: BearerSession,
      threadId: string,
      subagentId: string,
      runId?: string,
    ) =>
      Effect.gen(function* () {
        const sessionId = yield* readableSessionId(threadId);
        const snapshot = yield* threadSnapshot(sessionId);
        if (snapshot === null) return yield* refused("This thread is not visible.", true);
        const target = nativeTaskStopTarget(snapshot.projection, subagentId, runId);
        if (target instanceof Error) return yield* refused(target.message);
        yield* asCommandRefusal(mend.endBackgroundWork(session.deviceToken, sessionId, target));
        yield* requestRefresh(`conversation:${sessionId}`);
        return yield* locked(Effect.sync(() => cells.sequence));
      }),
    providerChanges: providerSignals.subscribe(() => true),
    sessionIdForThread: (threadId) =>
      Effect.gen(function* () {
        const id = yield* readableSessionId(threadId);
        yield* ensureLoaded;
        return sourceOf(id)?.session.id ?? null;
      }),
    mcpAppOf: (attachmentId) =>
      ensureLoaded.pipe(
        Effect.map(() => {
          for (const [sessionId, references] of appReferences) {
            if (!isKnownThread(sessionId)) continue;
            const app = references.refs.find(
              (candidate) => mcpAppAttachmentId(candidate.itemId) === attachmentId,
            );
            if (app !== undefined) return app;
          }
          return null;
        }),
      ),
    refreshSkillsAt,
    workspaceSkills: () => Array.from(workspaceSkills.values()),
    threadModels: () => cells.threadModels,
    settings,
    updateModelPreferences,
    updatePersonPreferences,
    upsertKeybinding,
    removeKeybinding,
    subscribeSettings,
    archivedShell,
    subscribeArchivedShell,
    terminals,
    worktreeSetups: setups,
    saveProjectScripts,
    turnDiff,
    locationOf,
    worktreeFileOf,
    shellSnapshot,
    recordedUsage: ensureLoaded.pipe(
      Effect.andThen(
        locked(
          Effect.sync(() =>
            threadSources().map((source) => ({
              ...source,
              turns: conversations.get(source.session.id)?.turns ?? [],
            })),
          ),
        ),
      ),
      Effect.flatMap((sources) =>
        Effect.forEach(
          sources,
          (source) =>
            asPerson((token) => mend.nativeHistory(token, source.session.id)).pipe(
              Effect.catchTag("MendNotFound", () => Effect.succeed(null)),
              Effect.map((nativeHistory) => recordedUsageOf({ ...source, nativeHistory })),
            ),
          { concurrency: 4 },
        ),
      ),
      Effect.map((records) => records.flat()),
    ),
    subscribeShell,
    threadSnapshot: (threadId: string) =>
      readableSessionId(threadId).pipe(Effect.flatMap(threadSnapshot)),
    threadFinder: makeThreadFinder(input.parser),
    subscribeThread: (threadId: string, afterSequence?: number) =>
      readableSessionId(threadId).pipe(
        Effect.flatMap((sessionId) => subscribeThread(sessionId, afterSequence)),
      ),
    isRefused: tokens.isRefused,
    persistImages,
    persistUploadedImage,
    deleteUploadedImage,
    imageOf,
    refusal: tokens.refusal,
    mend,
    commands,
    refreshProject,
    createProject,
    changeOfWorktree,
    removeWorktree,
    removeProject,
  };
};
