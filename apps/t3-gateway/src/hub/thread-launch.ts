import { randomUUID } from "node:crypto";

import { turnSelectionOf } from "@mend/domain/workbench";
import { ThreadId, ProviderInstanceId, RunId, ProjectId } from "@mend/t3-contracts";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";

import { threadLineageOf } from "../fork-history.ts";
import { launchWorkspaceOf } from "../project-paths.ts";
import * as Queueing from "../queue.ts";
import { harnessProvider } from "../server-config.ts";
import type { LaunchedThread } from "../state.ts";
import { findWorktreeForLaunch } from "../worktree-launch.ts";
import type { Preparation } from "../worktree-setup.ts";
import type { ThreadLaunch, LaunchedThreadId, ThreadCommands } from "./api.ts";
import type { HubBase } from "./context.ts";
import type { HubState } from "./hub-state.ts";
import type { ImageStore } from "./image-store.ts";
import type { KeptThreads } from "./kept-threads.ts";
import { WORKTREE_NAME_STEM } from "./limits.ts";
import { worktreeSuffix, EMPTY_CONVERSATION, nativeLaunchOptions } from "./model.ts";
import type { NextChoices } from "./next-choices.ts";
import type { Preparations } from "./preparations.ts";
import type { PublishAll } from "./publish-all.ts";
import type { Publishing } from "./publish.ts";
import type { QueueKeeping } from "./queue-keeping.ts";
import type { RefreshLoop } from "./refresh-loop.ts";
import { refused, asCommandRefusal } from "./refusals.ts";
import type { ThreadSources } from "./thread-sources.ts";
import type { TurnDelivery } from "./turn-delivery.ts";

/**
 * Launching a thread: a session in a fresh or found worktree, its first message queued and its
 * preparation started.
 */
export const makeLaunches = (
  h: HubBase &
    KeptThreads &
    HubState &
    ThreadSources &
    Publishing &
    PublishAll &
    RefreshLoop &
    QueueKeeping &
    TurnDelivery &
    Preparations &
    NextChoices &
    ImageStore,
) => {
  const {
    authorizeContext,
    bindUploadedImages,
    conversations,
    ensureLoaded,
    isKnownThread,
    launchReadiness,
    launched,
    launcher,
    locked,
    mend,
    opening,
    projectReadOrder,
    projects,
    provisionalThreads,
    publishAll,
    publishShell,
    queueOf,
    rememberThread,
    requestRefresh,
    selectionRefusal,
    sessionOfThread,
    setups,
    startPreparation,
    threadState,
  } = h;
  /**
   * Launch commands and client thread ids under way, so a retry sent while the first runs is not
   * a second thread, and two launches never take one thread id.
   */
  const launching = new Set<string>();
  /**
   * `wanted` with a random suffix (`health-check-k3x9qa`) no worktree of the project has; null
   * when unsure, and Mend names it. Mend joins an existing worktree of the same name, and a
   * lookup alone reserves nothing: two launches, or another Mend client, could take a name both
   * saw free (review 590-R2-1). The suffix makes the name its own whoever creates at once.
   */
  const freeWorktreeName = (token: string, projectId: string, wanted: string) =>
    mend.listWorktrees(token, projectId).pipe(
      Effect.map((worktrees) => {
        const taken = new Set(worktrees.map((worktree) => worktree.name));
        for (let attempt = 0; attempt < 5; attempt++) {
          const candidate = `${wanted.slice(0, WORKTREE_NAME_STEM)}-${worktreeSuffix()}`;
          if (!taken.has(candidate)) return candidate;
        }
        return null;
      }),
      Effect.orElseSucceed(() => null),
    );
  const launchReserved = (request: ThreadLaunch) =>
    Effect.gen(function* () {
      const token = request.session.deviceToken;
      if (request.message !== null) yield* authorizeContext({ ...request.message, token });
      const target = yield* locked(
        Effect.sync(() => {
          if (
            request.threadId !== null &&
            (sessionOfThread.has(request.threadId) || isKnownThread(request.threadId))
          ) {
            return { kind: "taken" as const };
          }
          const entry = projects.get(request.projectId);
          if (entry === undefined) return { kind: "no-project" as const };
          const workspace = launchWorkspaceOf(
            entry.project,
            request.session.mendUser.id,
            request.workspace,
          );
          if (workspace.kind === "refused")
            return { kind: "refused" as const, reason: workspace.reason };
          if (workspace.kind === "new") {
            return {
              kind: "new" as const,
              name: workspace.name,
              base: workspace.strategy.baseRef,
              strategy: workspace.strategy,
              hasOrigin: (entry.project.originUrl ?? null) !== null,
            };
          }
          if (workspace.kind === "root") return { kind: "local" as const };
          return { kind: "join" as const, project: entry.project, path: workspace.worktreePath };
        }),
      );
      if (target.kind === "taken") {
        return yield* refused(`Thread ${request.threadId ?? ""} is already in this environment.`);
      }
      if (target.kind === "no-project") {
        return yield* refused(`Project ${request.projectId} is not in this environment.`);
      }
      if (target.kind === "refused") return yield* refused(target.reason);
      const joinedWorktree =
        target.kind === "join"
          ? yield* asCommandRefusal(findWorktreeForLaunch(mend, token, target.project, target.path))
          : null;
      if (target.kind === "join" && joinedWorktree === null) {
        return yield* refused(`No worktree of this project is at ${target.path}.`);
      }
      const strategy = target.kind === "new" ? target.strategy : null;
      // The setup card is the client's, keyed by the thread id it subscribes with from the moment
      // it sends; a launch that names no thread has none, and its worktree is prepared all the same.
      const card = strategy === null ? null : request.threadId;
      if (strategy !== null && card !== null) {
        yield* setups.begin({
          threadId: card,
          branch: strategy.branch ?? null,
          baseRef: strategy.baseRef,
          stages: ["fetch", "checkout", "setup-script", "agent"],
        });
      }
      const stage = (stageId: "fetch" | "checkout", status: "running" | "done" | "skipped") =>
        card === null ? Effect.void : setups.stageStatus(card, stageId, status);
      const { message } = request;
      const openingRunId = message === null ? null : `t3-run:${randomUUID()}`;
      if (request.threadId !== null) {
        const id = ThreadId.make(request.threadId);
        const now = yield* DateTime.now;
        const provider =
          harnessProvider(request.harness)?.instanceId ?? ProviderInstanceId.make("codex");
        const runId = openingRunId === null ? null : RunId.make(openingRunId);
        yield* locked(
          Effect.gen(function* () {
            provisionalThreads.set(id, {
              createdBy: "user",
              creationSource: "server",
              id,
              projectId: ProjectId.make(request.projectId),
              title: request.label ?? "t3code thread",
              providerInstanceId: provider,
              modelSelection: {
                instanceId: provider,
                model: request.options.model ?? `mend:${request.harness}-default`,
              },
              runtimeMode:
                request.options.permissionMode === "ask" ? "approval-required" : "full-access",
              interactionMode: request.options.interactionMode ?? "default",
              branch: strategy?.branch ?? null,
              worktreePath: null,
              ...threadLineageOf(id),
              activeProviderThreadId: null,
              latestRunId: runId,
              activeRunId: runId,
              latestRunRequestedAt: runId === null ? null : now,
              activityRunStatus: runId === null ? null : "preparing",
              activityRunStartedAt: runId === null ? null : now,
              status: runId === null ? "idle" : "preparing",
              lastError: null,
              pendingRuntimeRequest: null,
              latestVisibleMessage: null,
              latestUserMessageAt: message === null ? null : now,
              hasActionableProposedPlan: false,
              pendingBackgroundTasks: [],
              providerInstanceHistory: [provider],
              itemCount: 0,
              visibleItemCount: 0,
              createdAt: now,
              updatedAt: now,
              archivedAt: null,
              settledOverride: null,
              settledAt: null,
              deletedAt: null,
            });
            yield* publishShell;
          }),
        );
      }
      const localWorktree =
        target.kind === "local"
          ? yield* asCommandRefusal(mend.startLocalWorktree(token, request.projectId))
          : null;
      const created = yield* Effect.gen(function* () {
        const joinedWorktreeId = localWorktree?.id ?? joinedWorktree?.id ?? null;
        if (joinedWorktreeId !== null) {
          return yield* asCommandRefusal(
            mend.joinWorktree(token, joinedWorktreeId, {
              harness: request.harness,
              label: request.label,
            }),
          );
        }
        if (target.kind !== "new") return yield* refused("Local worktree was not started.");
        const fetchOrigin = strategy?.startFromOrigin === true && target.hasOrigin;
        yield* stage("fetch", fetchOrigin ? "running" : "skipped");
        if (fetchOrigin) {
          yield* asCommandRefusal(mend.refreshProject(token, request.projectId));
          yield* stage("fetch", "done");
        }
        // Mend joins an existing worktree of the same name: a new worktree takes a name no
        // worktree of the project has, or none, and Mend names it.
        const name =
          target.name === null
            ? null
            : yield* freeWorktreeName(token, request.projectId, target.name);
        yield* stage("checkout", "running");
        const made = yield* asCommandRefusal(
          mend.createSession(token, request.projectId, {
            harness: request.harness,
            label: request.label,
            name,
            base: target.base,
          }),
        );
        yield* stage("checkout", "done");
        return made;
      }).pipe(
        // A setup that died or was abandoned ends its card too, never left running.
        Effect.onExit((exit) => {
          if (Exit.isSuccess(exit) || card === null) return Effect.void;
          const error = Cause.findErrorOption(exit.cause);
          return setups.finish(
            card,
            "failed",
            Option.isSome(error) ? error.value.message : "The thread stopped before it started.",
          );
        }),
      );
      const thread: LaunchedThread = {
        threadId: request.threadId ?? created.id,
        sessionId: created.id,
        commandId: request.commandId,
        options: request.options,
      };
      yield* threadState
        .recordThread(request.session.mendUser.id, thread, yield* Clock.currentTimeMillis)
        .pipe(
          Effect.catch((error) =>
            Effect.logError("t3 gateway could not record a launched thread", {
              cause: error.message,
            }),
          ),
        );
      yield* locked(
        Effect.sync(() => {
          rememberThread(thread);
          opening.add(created.id);
        }),
      );
      // The opening message is queued like any other: the queue launches the session on what
      // the launch named and sends the message as an exact turn once the agent runs.
      const openingHistory = yield* asCommandRefusal(mend.nativeHistory(token, created.id));
      const queueOpening = (requestedAt: string) => {
        const queue = queueOf(created.id);
        const entry =
          message === null ||
          openingRunId === null ||
          queue.entries.some((queued) => queued.messageId === message.messageId)
            ? null
            : Queueing.newEntry({
                postId: randomUUID(),
                historyPosition: openingHistory.position ?? null,
                runId: openingRunId,
                messageId: message.messageId,
                text: message.text,
                context: message.context,
                selection: (() => {
                  const selection = turnSelectionOf(
                    request.harness,
                    request.options.model,
                    request.options.effort,
                    request.options.interactionMode ?? "default",
                    request.options.speed,
                  );
                  return selection === null
                    ? null
                    : {
                        ...selection,
                        permissionMode: request.options.permissionMode ?? "bypass",
                      };
                })(),
                requestedAt,
                token,
                sender: request.session.sessionId,
                imageIds: message.imageIds,
                workspacePreparation: strategy,
              });
        if (entry !== null) queue.entries.push(entry);
        if (strategy !== null) {
          Queueing.beginPreparation(queue, entry);
          if (queue.preparation !== null) queue.preparation.launchAnsweredAt = created.updatedAt;
        }
      };
      const preparation: Preparation | null =
        strategy === null
          ? null
          : {
              session: request.session,
              threadId: thread.threadId,
              sessionId: created.id,
              projectId: request.projectId,
              runId: openingRunId,
              options: request.options,
              staleProcessId: null,
            };
      // The create response is authoritative. Adopt it and the opening message together,
      // before refreshing expensive project metadata. Older in-flight reads cannot undo it.
      yield* locked(
        Effect.gen(function* () {
          const entry = projects.get(request.projectId);
          if (entry === undefined)
            return yield* refused("The project is no longer in this environment.");
          projectReadOrder.apply(request.projectId, projectReadOrder.begin());
          projects.set(request.projectId, {
            ...entry,
            localWorktree: localWorktree ?? entry.localWorktree ?? null,
            sessions: [...entry.sessions.filter((session) => session.id !== created.id), created],
          });
          conversations.set(created.id, conversations.get(created.id) ?? EMPTY_CONVERSATION);
          if (message !== null)
            yield* bindUploadedImages(message.imageIds, thread.threadId, message.messageId);
          queueOpening(DateTime.formatIso(yield* DateTime.now));
          opening.delete(created.id);
          if (request.threadId !== null) provisionalThreads.delete(request.threadId);
          yield* publishAll;
        }),
      );
      const ready = request.threadId === null ? undefined : launchReadiness.get(request.threadId);
      if (ready !== undefined) yield* Deferred.succeed(ready, undefined);
      yield* requestRefresh(`project:${request.projectId}`);
      if (message === null && preparation === null) {
        // Nothing to send: the agent comes up now, and a refusal is the launch's.
        yield* asCommandRefusal(
          mend.launchProtocol(token, created.id, "", nativeLaunchOptions(request.options)),
        ).pipe(Effect.tap(() => requestRefresh(`project:${request.projectId}`)));
      }
      if (preparation !== null) yield* startPreparation(preparation);
      const launchedId: LaunchedThreadId = { threadId: thread.threadId, resumed: false };
      return launchedId;
    });
  const launch: ThreadCommands["launch"] = (request) =>
    Effect.gen(function* () {
      yield* ensureLoaded;
      const selection = selectionRefusal(
        request.message?.imageIds ?? [],
        (image) => image.threadId === request.threadId,
      );
      if (selection !== null) return yield* refused(selection);
      const known = Array.from(launched.values()).find(
        (thread) => thread.commandId === request.commandId,
      );
      if (known !== undefined) {
        const resumed: LaunchedThreadId = { threadId: known.threadId, resumed: true };
        return resumed;
      }
      if (request.session.mendUser.id !== launcher) {
        return yield* refused("A launch is the paired person's own.", true);
      }
      const reserved = [
        `command:${request.commandId}`,
        ...(request.threadId === null ? [] : [`thread:${request.threadId}`]),
      ];
      if (reserved.some((key) => launching.has(key))) {
        return yield* refused("This launch is already under way.");
      }
      const ready = yield* Deferred.make<void>();
      for (const key of reserved) launching.add(key);
      if (request.threadId !== null) launchReadiness.set(request.threadId, ready);
      return yield* launchReserved(request).pipe(
        Effect.onError(() =>
          locked(
            Effect.gen(function* () {
              if (request.threadId !== null && provisionalThreads.delete(request.threadId))
                yield* publishShell;
            }),
          ),
        ),
        Effect.ensuring(
          Effect.gen(function* () {
            for (const key of reserved) launching.delete(key);
            if (request.threadId !== null) launchReadiness.delete(request.threadId);
            // Refused and interrupted launches must also release pending cold opens.
            yield* Deferred.succeed(ready, undefined);
          }),
        ),
      );
    });
  return { launch };
};

export type Launches = ReturnType<typeof makeLaunches>;
