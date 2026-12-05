import { AuthSessionId } from "@mend/t3-contracts";
import { logFailure } from "@mend/telemetry";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as Queueing from "../queue.ts";
import type { HubBase, HubHooks } from "./context.ts";
import type { HubState } from "./hub-state.ts";
import type { KeptChoices } from "./kept-choices.ts";
import type { KeptQueues } from "./kept-queues.ts";
import type { KeptThreads } from "./kept-threads.ts";
import { queueNow } from "./model.ts";
import type { Preparations } from "./preparations.ts";
import type { PublishAll } from "./publish-all.ts";
import type { Publishing } from "./publish.ts";
import type { QueueKeeping } from "./queue-keeping.ts";
import { NOT_KEPT } from "./refusals.ts";
import type { Steers } from "./steers.ts";
import type { ThreadSources } from "./thread-sources.ts";
import type { TurnDelivery } from "./turn-delivery.ts";

/**
 * Moves each thread's queue on after a read (`settleQueues`), and fails what was queued once every
 * device of the person is revoked (`onTeardown`); the queue's owner installs both as `HubHooks`
 * (`person-hub.ts`). A queue whose retry or deadline comes before any read is woken for it.
 */
export const makeQueueSettle = (
  h: HubBase &
    KeptThreads &
    KeptQueues &
    KeptChoices &
    HubState &
    ThreadSources &
    Publishing &
    PublishAll &
    QueueKeeping &
    TurnDelivery &
    Steers &
    Preparations,
) => {
  const {
    cells,
    archived,
    carryOutSteer,
    hubScope,
    keepQueue,
    keepQueues,
    launchAgain,
    launchOptionsOf,
    launched,
    locked,
    opening,
    publishAll,
    publishShell,
    publishThreads,
    queues,
    requestRefresh,
    retain,
    sendTurn,
    setups,
    sourceOf,
    startPreparation,
    startSteerWorker,
    steerReadBarriers,
    steerWorkers,
    stepSteer,
    timings,
    tokenOfSender,
    tokens,
    viewOf,
    authState,
  } = h;
  /** Session id → when its queue is next looked at without a read (a retry, a deadline). */
  const wakes = new Map<string, number>();
  /**
   * Looks at a thread's queue again when it next needs it: a fresh read of its project, which is
   * the evidence a retry waits for, and moves a launch past its deadline.
   */
  const scheduleWake = (sessionId: string, queue: Queueing.ThreadQueue) =>
    Effect.flatMap(queueNow, (now) => {
      const at = Queueing.nextWake(queue);
      const scheduled = wakes.get(sessionId);
      if (at === null || (scheduled !== undefined && scheduled <= at)) return Effect.void;
      wakes.set(sessionId, at);
      const projectId = sourceOf(sessionId)?.project.id;
      return Effect.sleep(Math.max(0, at - now)).pipe(
        Effect.andThen(
          Effect.sync(() => {
            if (wakes.get(sessionId) === at) wakes.delete(sessionId);
          }),
        ),
        Effect.andThen(
          projectId === undefined ? locked(publishAll) : requestRefresh(`project:${projectId}`),
        ),
        logFailure("t3 gateway's wake of a queue failed", { sessionId }),
        Effect.forkIn(hubScope),
        Effect.asVoid,
      );
    });
  /** Each thread's next step, after any read (`queue.ts` decides; this carries it out). */
  const settleQueues: HubHooks["settleQueues"] = Effect.suspend(() =>
    Effect.forEach(
      Array.from(queues),
      ([sessionId, queue]) => {
        // Before the first full read, nothing is known of any session yet; a launched session no
        // read has shown yet is not gone either. An archived thread's queue never moves, held or
        // not, by the archive the state file keeps (review 613-R2-1).
        if (!cells.loaded || opening.has(sessionId) || archived.has(sessionId)) return Effect.void;
        if (
          steerReadBarriers.has(sessionId) ||
          queue.steers.some((record) => steerWorkers.has(record.clientSteerId))
        )
          return Effect.void;
        const preparing = queue.steers.find((record) => record.phase.kind === "preparing");
        if (preparing !== undefined)
          return Effect.gen(function* () {
            const token = yield* tokenOfSender(preparing.sender);
            if (token !== null && !tokens.isRefused(token)) {
              yield* startSteerWorker(sessionId, preparing.clientSteerId, token);
              return;
            }
            yield* carryOutSteer(
              sessionId,
              yield* stepSteer(sessionId, preparing.clientSteerId, {
                kind: "stopped",
                reason: Queueing.SENDER_GONE,
              }),
            );
          });
        return Effect.flatMap(queueNow, (now) => {
          const heldBefore = queue.held;
          const step = Queueing.nextStep(queue, viewOf(sessionId), now, timings);
          const work =
            step === null
              ? !heldBefore && queue.held
                ? keepQueue(sessionId, queue).pipe(Effect.asVoid)
                : Effect.void
              : Effect.gen(function* () {
                  // The step is kept before it is taken: a message the state file still reads as
                  // queued would be sent again after a restart. A send it cannot keep never goes.
                  const kept = yield* keepQueue(sessionId, queue);
                  if (!kept && step.kind === "send") {
                    Queueing.fail(queue, step.entry, NOT_KEPT);
                    yield* keepQueue(sessionId, queue);
                    return;
                  }
                  if (step.kind === "prepare") {
                    const found = yield* authState
                      .findSessionById(AuthSessionId.make(step.entry.sender))
                      .pipe(Effect.orElseSucceed(() => Option.none()));
                    const source = sourceOf(sessionId);
                    if (Option.isNone(found) || found.value.revokedAt !== null || source === null) {
                      Queueing.fail(queue, step.entry, Queueing.SENDER_GONE);
                      yield* keepQueue(sessionId, queue);
                      return;
                    }
                    const threadId = launched.get(sessionId)?.threadId ?? sessionId;
                    yield* setups.begin({
                      threadId,
                      branch: source.session.branch,
                      baseRef: source.session.baseRef,
                      stages: ["setup-script", "agent"],
                    });
                    yield* startPreparation({
                      session: found.value,
                      sessionId,
                      threadId,
                      projectId: source.project.id,
                      runId: step.entry.runId,
                      options: launchOptionsOf(sessionId),
                      staleProcessId: step.staleProcessId,
                    });
                    return;
                  }
                  yield* Effect.forkIn(
                    (step.kind === "send"
                      ? sendTurn(sessionId, step.entry)
                      : launchAgain(sessionId, step.entry)
                    ).pipe(
                      logFailure("t3 gateway could not carry out a queued message", {
                        sessionId,
                        step: step.kind,
                      }),
                    ),
                    hubScope,
                  );
                });
          return Effect.andThen(work, scheduleWake(sessionId, queue));
        });
      },
      { discard: true },
    ),
  );
  /** Every device of the person was revoked: what was queued for them fails, the lease goes. */
  const onTeardown: HubHooks["onTeardown"] = locked(
    Effect.gen(function* () {
      for (const queue of queues.values()) {
        Queueing.failAll(queue, "Every device of this person was revoked in Mend.");
      }
      yield* keepQueues;
      yield* publishShell;
      yield* publishThreads;
      cells.busy = false;
      yield* retain(false);
    }),
  );
  return { settleQueues, onTeardown };
};
