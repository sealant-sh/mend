import { logFailure } from "@mend/telemetry";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";

import { launchRacedOrLive } from "../mend-client.ts";
import type { MendSession, MendProcess } from "../mend-workbench.ts";
import { DEFAULT_EFFORT } from "../model-options.ts";
import * as Queueing from "../queue.ts";
import { isHarnessOwnModel } from "../server-config.ts";
import { worktreePathOf } from "../shell.ts";
import type { ThreadLaunchOptions } from "../state.ts";
import { makeTerminals, noWebSocket } from "../terminals.ts";
import {
  type Preparation,
  type PreparationOutcome,
  prepareWorktree,
  setupScriptOf,
  WorkspacePreparationFailed,
} from "../worktree-setup.ts";
import type { ThreadCommands } from "./api.ts";
import type { HubBase } from "./context.ts";
import { ThreadCommandRefused } from "./errors.ts";
import type { HubState } from "./hub-state.ts";
import type { KeptChoices } from "./kept-choices.ts";
import type { KeptQueues } from "./kept-queues.ts";
import type { KeptThreads } from "./kept-threads.ts";
import { nativeLaunchOptions } from "./model.ts";
import type { PublishAll } from "./publish-all.ts";
import type { QueueKeeping } from "./queue-keeping.ts";
import type { RefreshLoop } from "./refresh-loop.ts";
import { reasonOf, refused } from "./refusals.ts";
import type { Steers } from "./steers.ts";
import type { ThreadSources } from "./thread-sources.ts";

/**
 * Preparing a new worktree before its agent starts (`worktree-setup.ts`), retrying or stopping a
 * preparation, starting a thread's agent again, and the thread's terminals.
 */
export const makePreparations = (
  h: HubBase &
    KeptThreads &
    KeptQueues &
    KeptChoices &
    HubState &
    ThreadSources &
    PublishAll &
    RefreshLoop &
    QueueKeeping &
    Steers,
) => {
  const {
    cells,
    input,
    archived,
    changeKept,
    ensureLoaded,
    hubScope,
    keepQueue,
    keepUntilKept,
    launched,
    locked,
    mend,
    nextEfforts,
    nextModels,
    nextModes,
    projectOfThread,
    projectScripts,
    projects,
    publishAll,
    queueOf,
    queues,
    requestRefresh,
    sessionIdOf,
    setups,
    sourceOf,
    steerWorkers,
    stepSteer,
    timings,
    turnIds,
  } = h;
  const terminals = makeTerminals({
    mend,
    mendUrl: input.mendUrl ?? new URL("http://127.0.0.1:0"),
    webSocket: input.webSocket ?? noWebSocket,
    threadSession: (threadId) =>
      ensureLoaded.pipe(
        Effect.andThen(
          locked(Effect.sync(() => sourceOf(sessionIdOf(threadId))?.session.id ?? null)),
        ),
        Effect.orElseSucceed(() => null),
      ),
  });
  /**
   * Mend refused a launch because it races another or finds the agent up (`launchRacedOrLive`),
   * so the session itself is read. The session's `updatedAt` when its launch is under way or done,
   * else null.
   */
  const launchUnderWay = (token: string, sessionId: string) =>
    mend.sessionDetail(token, sessionId).pipe(
      Effect.map((detail) => {
        const agent = detail.currentAgent;
        const agentUp =
          agent !== null &&
          agent.exitedAt === null &&
          (agent.status === "running" || agent.status === "starting");
        return detail.session.status === "starting" || agentUp ? detail.session.updatedAt : null;
      }),
      Effect.orElseSucceed(() => null),
    );
  const settlePreparation = (preparation: Preparation, outcome: PreparationOutcome) =>
    Effect.gen(function* () {
      const { runId, sessionId } = preparation;
      yield* locked(
        Effect.gen(function* () {
          const queue = queueOf(sessionId);
          const entry = queue.entries.find((candidate) => candidate.runId === runId);
          if (outcome.kind === "ready") Queueing.prepared(queue, runId);
          else if (outcome.kind === "cancelled") Queueing.preparationCancelled(queue, runId);
          else if (entry?.state !== "cancelled" && queue.preparation?.status !== "cancelled") {
            if (queue.preparation === null) Queueing.beginPreparation(queue, null);
            Queueing.preparationFailed(queue, runId, outcome.reason);
            if (entry !== undefined) {
              Queueing.fail(queue, entry, outcome.reason);
              entry.preparationFailed = true;
            }
          }
          yield* keepQueue(sessionId, queue);
          yield* publishAll;
        }),
      );
      yield* requestRefresh(`project:${preparation.projectId}`);
    });
  const startPreparation = (preparation: Preparation) => {
    let launchAnsweredAt = sourceOf(preparation.sessionId)?.session.updatedAt ?? null;
    const stoppedAfterLaunch = (session: MendSession) =>
      session.status === "stopped" &&
      (launchAnsweredAt === null || Date.parse(session.updatedAt) > Date.parse(launchAnsweredAt));
    const cancelledInQueue = () => {
      const queue = queues.get(preparation.sessionId);
      return (
        queue?.preparation?.status === "cancelled" ||
        queue?.entries.find((entry) => entry.runId === preparation.runId)?.state === "cancelled"
      );
    };
    return prepareWorktree(
      {
        mend,
        terminals,
        setups,
        worktreeOf: (sessionId) =>
          locked(
            Effect.sync(() => {
              const source = sourceOf(sessionId);
              return source === null
                ? null
                : {
                    worktreeId: source.session.worktreeId,
                    worktreePath: worktreePathOf(source.project, source.session),
                  };
            }),
          ),
        setupScriptOf: (projectId) =>
          locked(Effect.sync(() => setupScriptOf(projectScripts.get(projectId) ?? []))),
        launchUnderWay,
        refresh: (projectId) => requestRefresh(`project:${projectId}`),
        setupProcessOpened: (sessionId, processId) =>
          locked(
            Effect.gen(function* () {
              const queue = queueOf(sessionId);
              Queueing.setupProcessOpened(queue, processId);
              yield* keepQueue(sessionId, queue);
            }),
          ),
        settle: settlePreparation,
        launchAnswered: (_preparation, updatedAt) =>
          locked(
            Effect.sync(() => {
              launchAnsweredAt = updatedAt;
              const queue = queueOf(preparation.sessionId);
              if (queue.preparation !== null) queue.preparation.launchAnsweredAt = updatedAt;
              const entry = queue.entries.find(
                (candidate) => candidate.runId === preparation.runId,
              );
              if (entry !== undefined) entry.launchAnsweredAt = updatedAt;
            }),
          ),
        cancelled: () =>
          Effect.gen(function* () {
            if (yield* locked(Effect.sync(cancelledInQueue))) return true;
            return yield* mend
              .sessionDetail(preparation.session.deviceToken, preparation.sessionId)
              .pipe(
                Effect.map((detail) => stoppedAfterLaunch(detail.session)),
                Effect.orElseSucceed(() => false),
              );
          }),
        awaitAgent: () =>
          Effect.gen(function* () {
            for (;;) {
              // Admission of this exact opening message proves its agent did come up. A
              // person can stop it again before this startup observer's next poll.
              const admitted = yield* locked(
                Effect.sync(
                  () =>
                    preparation.runId !== null &&
                    Array.from(turnIds.get(preparation.sessionId)?.runIds.values() ?? []).includes(
                      preparation.runId,
                    ),
                ),
              );
              if (admitted) return { kind: "running" } as const;
              const failed = yield* locked(
                Effect.sync(
                  () =>
                    queues
                      .get(preparation.sessionId)
                      ?.entries.find((entry) => entry.runId === preparation.runId)?.error ?? null,
                ),
              );
              if (failed !== null) return yield* new WorkspacePreparationFailed({ reason: failed });
              // A read Mend did not answer is asked again on the next tick, until the launch
              // deadline below; only a refused device or a missing session ends the wait. It
              // only re-reads, so it never starts a second launch or opening turn.
              const detail = yield* mend
                .sessionDetail(preparation.session.deviceToken, preparation.sessionId)
                .pipe(
                  Effect.catchTag("MendUnavailable", () => Effect.succeed(null)),
                  Effect.mapError(
                    (error) => new WorkspacePreparationFailed({ reason: error.message }),
                  ),
                );
              if (detail === null) {
                yield* Effect.sleep("1 second");
                continue;
              }
              const agent = detail.currentAgent;
              if (
                detail.session.status === "running" &&
                agent?.kind === "agent-protocol" &&
                agent.status === "running" &&
                agent.exitedAt === null
              )
                return { kind: "running" } as const;
              if (
                (yield* locked(Effect.sync(cancelledInQueue))) ||
                stoppedAfterLaunch(detail.session)
              )
                return { kind: "cancelled" } as const;
              if (
                ["failed", "completed"].includes(detail.session.status) &&
                (launchAnsweredAt === null ||
                  Date.parse(detail.session.updatedAt) > Date.parse(launchAnsweredAt))
              ) {
                return yield* new WorkspacePreparationFailed({
                  reason:
                    detail.session.summary ??
                    `The session ${detail.session.status} while its agent started.`,
                });
              }
              yield* Effect.sleep("1 second");
            }
          }).pipe(
            Effect.timeoutOrElse({
              duration: timings.launchDeadlineMs,
              orElse: () =>
                Effect.fail(
                  new WorkspacePreparationFailed({
                    reason:
                      "Mend did not report the session's agent live before startup timed out.",
                  }),
                ),
            }),
          ),
      },
      preparation,
    ).pipe(
      logFailure("t3 gateway's preparation of a workspace failed", {
        sessionId: preparation.sessionId,
      }),
      Effect.forkIn(hubScope),
      Effect.asVoid,
    );
  };
  /**
   * What a launch of the session names. A launched thread's options go with its launches only
   * until Mend has recorded a protocol agent for it; from then on Mend reuses what that agent
   * recorded (mend#493), as for every session, so a mode or model changed in Mend is never undone
   * from here. The mode, effort and model chosen for the next start go over either.
   */
  const launchOptionsOf = (
    sessionId: string,
    source = sourceOf(sessionId),
  ): ThreadLaunchOptions => {
    const next = nextModes.get(sessionId);
    const nextEffort = nextEfforts.get(sessionId);
    const nextModel = nextModels.get(sessionId);
    const useDefaultModel =
      nextModel === undefined ||
      source === null ||
      isHarnessOwnModel(source.session.harness, nextModel);
    const named =
      recordedAgentOf(sessionId) === null ? launched.get(sessionId)?.options : undefined;
    return {
      ...named,
      ...(next === undefined ? {} : { permissionMode: next }),
      ...(nextEffort === undefined || nextEffort === DEFAULT_EFFORT ? {} : { effort: nextEffort }),
      ...(useDefaultModel ? {} : { model: nextModel }),
    };
  };
  /** The protocol agent Mend has recorded for a session, or null when it has none yet. */
  const recordedAgentOf = (sessionId: string): MendProcess | null => {
    for (const entry of projects.values()) {
      const agent = entry.annotations.get(sessionId)?.currentAgent ?? null;
      if (agent !== null && agent.kind === "agent-protocol") return agent;
    }
    return null;
  };
  /**
   * Launches the stopped session again with no prompt: the message goes out by `POST /turns`
   * once Mend reports the agent live. Naming no options, Mend reuses what the session's last
   * protocol agent recorded (mend#493), so an ask session comes back asking. A thread a t3code
   * client launched names what its launch named every time: its first launch may not have
   * brought an agent up, and then Mend has nothing recorded to reuse.
   */
  const launchAgain = (sessionId: string, entry: Queueing.QueueEntry): Effect.Effect<void> =>
    Effect.gen(function* () {
      const source = sourceOf(sessionId);
      const options = launchOptionsOf(sessionId, source);
      const launchStartedAt = source?.session.updatedAt ?? null;
      const answer = yield* mend
        .launchProtocol(entry.token, sessionId, "", nativeLaunchOptions(options))
        .pipe(Effect.result);
      const underWay =
        answer._tag === "Failure" &&
        answer.failure._tag === "MendCommandRefused" &&
        launchRacedOrLive(answer.failure)
          ? yield* launchUnderWay(entry.token, sessionId)
          : null;
      const cancelled =
        answer._tag === "Failure" && underWay === null
          ? yield* mend.sessionDetail(entry.token, sessionId).pipe(
              Effect.map(
                (detail) =>
                  detail.session.status === "stopped" &&
                  (launchStartedAt === null ||
                    Date.parse(detail.session.updatedAt) > Date.parse(launchStartedAt)),
              ),
              Effect.orElseSucceed(() => false),
            )
          : false;
      yield* locked(
        Effect.gen(function* () {
          if (answer._tag === "Success") {
            Queueing.launchAnswered(entry, answer.success.updatedAt);
          } else if (underWay !== null) {
            Queueing.launchAnswered(entry, underWay);
          } else if (cancelled) {
            Queueing.preparationCancelled(queueOf(sessionId), entry.runId);
          } else {
            Queueing.fail(queueOf(sessionId), entry, reasonOf(answer.failure));
          }
          yield* publishAll;
        }),
      );
      const projectId = sourceOf(sessionId)?.project.id;
      if (projectId !== undefined) yield* requestRefresh(`project:${projectId}`);
    });
  /**
   * Stops the claims still preparing (all of a session's, or those aimed at one turn): each is
   * settled by `steerStep`, its caller told why, and its worker retired with it.
   */
  const stopPreparing = (sessionId: string, reason: string, turnId: string | null = null) =>
    Effect.gen(function* () {
      const claims = queueOf(sessionId).steers.filter(
        (record) =>
          record.phase.kind === "preparing" && (turnId === null || record.targetTurnId === turnId),
      );
      for (const claim of claims) {
        const stepped = yield* stepSteer(sessionId, claim.clientSteerId, {
          kind: "stopped",
          reason,
        });
        if (stepped === null || !stepped.carry(queueOf(sessionId))) continue;
        const retired = steerWorkers.get(claim.clientSteerId);
        if (retired === undefined) continue;
        steerWorkers.delete(claim.clientSteerId);
        yield* Deferred.fail(
          retired.done,
          new ThreadCommandRefused({ reason, authorization: false }),
        );
        if (retired.fiber !== null)
          yield* Effect.forkIn(
            Fiber.interrupt(retired.fiber).pipe(
              logFailure("t3 gateway: a retired steer's worker was not stopped", {
                clientSteerId: claim.clientSteerId,
              }),
            ),
            hubScope,
          );
      }
      if (claims.length > 0) yield* keepUntilKept(sessionId);
    });
  const retryPreparation: ThreadCommands["retryPreparation"] = (command) =>
    Effect.gen(function* () {
      yield* ensureLoaded;
      const sessionId = sessionIdOf(command.threadId);
      const projectId = yield* projectOfThread(command.threadId, sessionId);
      const entry = yield* locked(
        Effect.gen(function* () {
          if (archived.has(sessionId)) {
            return yield* refused("The thread is archived. Unarchive it, then retry.");
          }
          let staleProcessId: string | null = null;
          const retried = yield* changeKept(sessionId, (queue) => {
            const retry = Queueing.retryPreparation(queue, command.runId);
            staleProcessId = retry?.staleProcessId ?? null;
            if (retry !== null && queue.preparation !== null)
              queue.preparation.launchAnsweredAt = sourceOf(sessionId)?.session.updatedAt ?? null;
            return retry !== null;
          });
          if (!retried) {
            return yield* refused(
              `Run ${command.runId} has no failed worktree preparation to retry.`,
            );
          }
          yield* publishAll;
          return {
            staleProcessId,
            baseRef:
              queueOf(sessionId).entries.find((candidate) => candidate.runId === command.runId)
                ?.workspacePreparation?.baseRef ?? null,
            branch: sourceOf(sessionId)?.session.branch ?? null,
          };
        }),
      );
      // The worktree is there already: what is prepared again is its setup, and the hand-off.
      yield* setups.begin({
        threadId: command.threadId,
        branch: entry.branch,
        baseRef: entry.baseRef,
        stages: ["setup-script", "agent"],
      });
      yield* startPreparation({
        session: command.session,
        threadId: command.threadId,
        sessionId,
        projectId,
        runId: command.runId,
        options: launchOptionsOf(sessionId),
        staleProcessId: entry.staleProcessId,
      });
      return yield* locked(Effect.sync(() => cells.sequence));
    });
  return {
    launchAgain,
    launchOptionsOf,
    retryPreparation,
    startPreparation,
    stopPreparing,
    terminals,
  };
};

export type Preparations = ReturnType<typeof makePreparations>;
