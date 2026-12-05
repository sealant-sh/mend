import { randomUUID } from "node:crypto";

import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";

import type { MendTurn } from "../mend-workbench.ts";
import { compileQuestionAnswers } from "../message-context.ts";
import { nativeBackgroundStopsOf } from "../native-task-stop.ts";
import * as Queueing from "../queue.ts";
import { runIdOf } from "../shell.ts";
import * as Steering from "../steering.ts";
import type { ThreadCommands } from "./api.ts";
import type { HubBase } from "./context.ts";
import { ThreadCommandRefused } from "./errors.ts";
import type { HubState } from "./hub-state.ts";
import type { KeptChoices } from "./kept-choices.ts";
import type { KeptQueues } from "./kept-queues.ts";
import type { KeptThreads } from "./kept-threads.ts";
import { ANSWERED } from "./model.ts";
import type { NextChoices } from "./next-choices.ts";
import type { Preparations } from "./preparations.ts";
import type { PublishAll } from "./publish-all.ts";
import type { QueueKeeping } from "./queue-keeping.ts";
import type { RefreshLoop } from "./refresh-loop.ts";
import {
  refused,
  STOPPED_BEFORE_SENT,
  asCommandRefusal,
  START_QUEUED_REFUSALS,
  commandRefusalOf,
} from "./refusals.ts";
import type { AuthorizedSends } from "./send-authorized.ts";
import type { Steers } from "./steers.ts";
import type { ThreadSources } from "./thread-sources.ts";
import type { ThreadViews } from "./thread-views.ts";
import type { TurnDelivery } from "./turn-delivery.ts";

/**
 * The commands on a thread's queue: promote a queued message to a steer, take one back, interrupt,
 * resume, start a held message, edit or reorder what waits, and answer a request.
 */
export const makeQueueCommands = (
  h: HubBase &
    KeptThreads &
    KeptQueues &
    KeptChoices &
    HubState &
    ThreadSources &
    PublishAll &
    RefreshLoop &
    QueueKeeping &
    TurnDelivery &
    Steers &
    Preparations &
    NextChoices &
    AuthorizedSends &
    ThreadViews,
) => {
  const {
    cells,
    archived,
    asPerson,
    awaitSteer,
    changeKept,
    claimSteer,
    contextTranscriptOf,
    conversations,
    ensureLoaded,
    locked,
    mend,
    nativeHistories,
    planningOf,
    publishAll,
    queueOf,
    readForRun,
    replaySteer,
    requestRefresh,
    selectionRefusal,
    sendTurn,
    sentSteers,
    sessionIdOf,
    sourceOf,
    steerableBy,
    stopPreparing,
    stoppedTurns,
    threadSnapshot,
    viewOf,
    authState,
  } = h;
  const promote: ThreadCommands["promote"] = (command) =>
    Effect.gen(function* () {
      yield* ensureLoaded;
      yield* steerableBy(command.session, command.threadId, command.threadId);
      yield* readForRun(command.threadId, command.targetRunId);
      const promoted = yield* locked(
        Effect.gen(function* () {
          const source = sourceOf(command.threadId);
          if (source === null)
            return yield* refused(`Thread ${command.threadId} is not in this environment.`);
          const queue = queueOf(command.threadId);
          const working = queue.steers.find((record) => record.runId === command.queuedRunId);
          const settled = Array.from(sentSteers.get(command.threadId)?.values() ?? []).find(
            (steer) => steer.runId === command.queuedRunId && steer.outcome.kind !== "returned",
          );
          const existing =
            working !== undefined
              ? { ...working, kind: "working" as const }
              : settled === undefined
                ? undefined
                : { ...settled, kind: "settled" as const };
          if (existing !== undefined) {
            if (existing.targetRunId !== command.targetRunId)
              return yield* refused("This message id already names different steering input.");
            return yield* replaySteer(command.threadId, existing);
          }
          const queued = queue.entries.find(
            (entry) => entry.runId === command.queuedRunId && entry.state === "queued",
          );
          if (queued === undefined) return yield* refused("That message is no longer queued.");
          if (
            planningOf(command.threadId).admissions.some(
              (admission) => admission.messageId === queued.messageId && admission.source !== null,
            )
          )
            return yield* refused(
              "An implementation request must start a new native turn and cannot be promoted to a steer.",
            );
          const delivery = Steering.deliveryOf(
            source,
            {
              kind: "promotion",
              targetRunId: command.targetRunId,
              text: queued.text,
              imageIds: queued.imageIds,
            },
            { author: command.session.mendUser.id, stopped: stoppedTurns },
          );
          if (delivery.kind === "refuse") return yield* refused(delivery.reason);
          if (delivery.kind === "queue") return ANSWERED;
          const invalid = selectionRefusal(
            queued.imageIds,
            (image) => sessionIdOf(image.threadId) === command.threadId,
          );
          if (invalid !== null) return yield* refused(invalid);
          return yield* claimSteer(command.threadId, command.session, delivery, queued, queued);
        }).pipe(Effect.uninterruptible),
      );
      return promoted.kind === "wait"
        ? yield* awaitSteer(promoted.clientSteerId, promoted.done)
        : cells.sequence;
    });
  /** The Mend turn a run is: the turn the gateway sent it as, or the turn of that id. */
  const turnOfRun = (sessionId: string, runId: string): MendTurn | null => {
    const source = sourceOf(sessionId);
    return source?.turns.find((turn) => runIdOf(source, turn) === runId) ?? null;
  };
  /** Takes a message back wherever it is on its way, holding the queue if asked. */
  const takeBack = (threadId: string, runId: string, holdQueue: boolean) =>
    locked(
      Effect.gen(function* () {
        const taken = yield* changeKept(threadId, (queue) =>
          Queueing.takeBack(queue, runId, holdQueue),
        );
        if (!taken) return yield* refused("That message is not queued any more.");
        yield* publishAll;
        return cells.sequence;
      }),
    );
  const cancelQueued: ThreadCommands["cancelQueued"] = (threadId, runId) =>
    takeBack(threadId, runId, false);
  const interrupt: ThreadCommands["interrupt"] = (command) =>
    Effect.gen(function* () {
      yield* ensureLoaded;
      const snapshot = command.holdQueue ? yield* threadSnapshot(command.threadId) : null;
      const background =
        snapshot === null
          ? { targets: [], refusals: [] }
          : nativeBackgroundStopsOf(
              snapshot.projection,
              sourceOf(command.threadId)?.notices.waiting ?? null,
            );
      const target = yield* locked(
        Effect.gen(function* () {
          const queue = queueOf(command.threadId);
          if (queue.entries.some((entry) => entry.runId === command.runId)) {
            return { kind: "queued" as const };
          }
          const turn = turnOfRun(command.threadId, command.runId);
          if (turn === null) return yield* refused(`Run ${command.runId} is not in this thread.`);
          const wasHeld = queue.held;
          yield* stopPreparing(command.threadId, STOPPED_BEFORE_SENT, turn.id);
          // Held before the turn ends, so the next message does not go out behind it.
          yield* changeKept(command.threadId, (held) => {
            Queueing.holdIfQueued(held, command.holdQueue);
            return true;
          });
          if (turn.status === "running" || turn.status === "queued") stoppedTurns.add(turn.id);
          yield* publishAll;
          return { kind: "turn" as const, turn, wasHeld };
        }),
      );
      // A message still in the queue or on its way: taken back, honouring holdQueue too.
      if (target.kind === "queued") {
        return yield* takeBack(command.threadId, command.runId, command.holdQueue);
      }
      yield* Effect.gen(function* () {
        const failures = yield* Effect.forEach(background.targets, (work) =>
          asCommandRefusal(
            mend.endBackgroundWork(command.session.deviceToken, command.threadId, work),
          ).pipe(
            Effect.as(undefined),
            Effect.catch((error) => Effect.succeed(error)),
          ),
        );
        if (target.turn.status === "running" || target.turn.status === "queued")
          yield* asCommandRefusal(mend.interruptTurn(command.session.deviceToken, target.turn.id));
        const failure = failures.find((error) => error !== undefined);
        if (failure !== undefined) return yield* Effect.fail(failure);
      }).pipe(
        // Refused, died or abandoned by its caller: the stop did not finish, so the turn is not
        // marked stopped and the queue holds as it did.
        Effect.onExit((exit) =>
          Exit.isSuccess(exit)
            ? Effect.void
            : locked(
                Effect.gen(function* () {
                  stoppedTurns.delete(target.turn.id);
                  queueOf(command.threadId).held = target.wasHeld;
                  yield* publishAll;
                }),
              ),
        ),
      );
      yield* requestRefresh(`conversation:${command.threadId}`);
      const refusal = background.refusals[0];
      if (refusal !== undefined) return yield* refused(refusal.message);
      return yield* locked(Effect.sync(() => cells.sequence));
    });
  const resumeHistory = (threadId: string, runId?: string) =>
    Effect.gen(function* () {
      yield* ensureLoaded;
      const uncertain = yield* locked(
        Effect.sync(() =>
          queueOf(threadId).entries.filter(
            (entry) => entry.post?.uncertain && (runId === undefined || entry.runId === runId),
          ),
        ),
      );
      for (const entry of uncertain) yield* sendTurn(threadId, entry, true);
      const refreshed = yield* asCommandRefusal(
        asPerson((token) => mend.nativeHistory(token, threadId)),
      );
      return yield* locked(
        Effect.gen(function* () {
          nativeHistories.set(threadId, {
            readGeneration: ++cells.readGeneration,
            view: refreshed,
          });
          const current = viewOf(threadId);
          if (current.historyPosition == null || current.historyFenced)
            return yield* refused(
              "Mend's history is held or unavailable. The draft is kept; finish recovery, then resume it.",
            );
          const position = current.historyPosition;
          const queue = queueOf(threadId);
          if (
            queue.entries.some(
              (entry) => entry.post?.uncertain && (runId === undefined || entry.runId === runId),
            )
          )
            return yield* refused(Queueing.POST_UNCERTAIN);
          yield* changeKept(threadId, (changed) => {
            for (const entry of changed.entries) {
              if (runId !== undefined && entry.runId !== runId) continue;
              if (entry.historyHeld || entry.post === null)
                Queueing.renew(entry, position, randomUUID());
            }
            return true;
          });
        }),
      );
    });
  const resumeQueue: ThreadCommands["resumeQueue"] = (threadId) =>
    Effect.gen(function* () {
      yield* resumeHistory(threadId);
      return yield* locked(
        Effect.gen(function* () {
          if (archived.has(threadId))
            return yield* refused("The thread is archived. Unarchive it, then resume.");
          yield* changeKept(threadId, (queue) => {
            Queueing.resume(queue);
            return true;
          });
          yield* publishAll;
          return cells.sequence;
        }),
      );
    });
  const startQueued: ThreadCommands["startQueued"] = (threadId, runId) =>
    Effect.gen(function* () {
      yield* ensureLoaded;
      yield* resumeHistory(threadId, runId);
      return yield* locked(
        Effect.gen(function* () {
          if (archived.has(threadId)) {
            return yield* refused(
              "The thread is archived: nothing in its queue is sent until it is unarchived. Unarchive it, then send the message.",
            );
          }
          let outcome: Queueing.StartQueued = "unknown";
          const started = yield* changeKept(threadId, (queue) => {
            outcome = Queueing.startQueued(queue, viewOf(threadId), runId);
            return outcome === "started";
          });
          if (!started) return yield* refused(START_QUEUED_REFUSALS[outcome]);
          yield* publishAll;
          return cells.sequence;
        }),
      );
    });
  /** A change to what is still waiting in a thread's queue, published at once. */
  /** An edit or a reorder, kept before it is acknowledged (594-R2-1): refused, nothing changed. */
  const changeQueue = (sessionId: string, change: (queue: Queueing.ThreadQueue) => boolean) =>
    locked(
      Effect.gen(function* () {
        if (!(yield* changeKept(sessionId, change))) {
          return yield* refused("That message is not waiting in the queue any more.");
        }
        yield* publishAll;
        return cells.sequence;
      }),
    );
  const respond: ThreadCommands["respond"] = (command) =>
    Effect.gen(function* () {
      const known = yield* locked(
        Effect.sync(
          () =>
            conversations
              .get(command.threadId)
              ?.requests.some((request) => request.id === command.requestId) ?? false,
        ),
      );
      if (!known) return yield* refused(`Request ${command.requestId} is not in this thread.`);
      const response =
        "answers" in command.response
          ? {
              answers: yield* compileQuestionAnswers(
                command.response.answers,
                authState.environmentId,
                (thread) => contextTranscriptOf(command.session.deviceToken, thread),
              ).pipe(
                Effect.mapError(
                  (error) =>
                    new ThreadCommandRefused({ reason: error.message, authorization: false }),
                ),
              ),
            }
          : command.response;
      yield* mend.respondRequest(command.session.deviceToken, command.requestId, response).pipe(
        Effect.catchTags({
          MendCommandRefused: (e) => Effect.fail(commandRefusalOf(e)),
          MendNotFound: (e) => Effect.fail(commandRefusalOf(e)),
        }),
      );
      yield* requestRefresh(`conversation:${command.threadId}`);
      return yield* locked(Effect.sync(() => cells.sequence));
    });
  return {
    cancelQueued,
    changeQueue,
    interrupt,
    promote,
    respond,
    resumeHistory,
    resumeQueue,
    startQueued,
  };
};

export type QueueCommands = ReturnType<typeof makeQueueCommands>;
