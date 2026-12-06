import { proposedPlanContentOf } from "@mend/domain/workbench";
import { exitUnlessInterrupted, logFailure } from "@mend/telemetry";
import * as Clock from "effect/Clock";
import type * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import type * as Fiber from "effect/Fiber";

import type { MendItem } from "../mend-workbench.ts";
import { type MessageContextReceipt, rememberMessageContexts } from "../message-context.ts";
import {
  type ThreadPlanningState,
  emptyPlanning,
  type PlanningAdmission,
  type PlanImplementation,
} from "../planning.ts";
import * as Queueing from "../queue.ts";
import type { TurnIds } from "../state.ts";
import type * as Steering from "../steering.ts";
import type { HubBase } from "./context.ts";
import type { ThreadCommandFailure } from "./errors.ts";
import type { KeptThreads } from "./kept-threads.ts";
import { QUEUES_NOT_READ, refused } from "./refusals.ts";

/**
 * Each thread's queue as the state file kept it, with the steers it settled and the planning
 * choices and message contexts it recorded, and how a changed queue is written back (`keepQueue`).
 */
export const makeKeptQueues = (h: HubBase & KeptThreads) =>
  Effect.gen(function* () {
    const { cells, keeper, launched, threadState, queueState } = h;
    const queues = new Map<string, Queueing.ThreadQueue>();
    /** Claim (its client steer id) → the worker carrying it, and what its callers wait for. */
    const steerWorkers = new Map<
      string,
      {
        readonly done: Deferred.Deferred<number, ThreadCommandFailure>;
        fiber: Fiber.Fiber<unknown> | null;
      }
    >();
    const steerReadBarriers = new Map<string, number>();
    const stoppedTurns = new Set<string>();
    const holdDispatchUntilLaterRead = (sessionId: string) =>
      steerReadBarriers.set(sessionId, cells.readGeneration);
    const releaseOnLaterRead = (sessionId: string, generation: number) => {
      const barrier = steerReadBarriers.get(sessionId);
      if (barrier !== undefined && generation > barrier) steerReadBarriers.delete(sessionId);
    };
    /**
     * Session id → its queue as the state file last kept it (ADR 0012, "State"): a queue is written
     * when it changed, and a restart brings back what was kept for this person.
     */
    const keptQueues = new Map<string, string>();
    const contextRead =
      keeper === null
        ? Exit.succeed(new Map<string, ReadonlyArray<MessageContextReceipt>>())
        : yield* queueState
            .listMessageContexts(keeper.id)
            .pipe(
              logFailure("t3 gateway could not read its recorded message contexts"),
              exitUnlessInterrupted,
            );
    const messageContexts = new Map<string, ReadonlyArray<MessageContextReceipt>>(
      Exit.isSuccess(contextRead) ? contextRead.value : [],
    );
    const planningRead =
      keeper === null
        ? Exit.succeed(new Map<string, ThreadPlanningState>())
        : yield* queueState
            .listThreadPlanning(keeper.id)
            .pipe(
              logFailure("t3 gateway could not read its recorded planning choices"),
              exitUnlessInterrupted,
            );
    const planning = new Map<string, ThreadPlanningState>(
      Exit.isSuccess(planningRead) ? planningRead.value : [],
    );
    const requirePlanning = Effect.suspend(() =>
      Exit.isFailure(planningRead) || Exit.isFailure(contextRead)
        ? refused(
            "The gateway could not read the recorded planning choices. Repair its planning metadata before sending or changing interaction mode.",
          )
        : Effect.void,
    );
    const planningOf = (sessionId: string): ThreadPlanningState =>
      planning.get(sessionId) ?? {
        ...emptyPlanning(),
        interactionMode: launched.get(sessionId)?.options.interactionMode ?? "default",
      };
    const planItems = new Map<string, Map<string, MendItem>>();
    const planCursors = new Map<string, number>();
    const rememberPlanItems = (sessionId: string, items: ReadonlyArray<MendItem>) => {
      const kept = planItems.get(sessionId) ?? new Map<string, MendItem>();
      for (const item of items) {
        planCursors.set(sessionId, Math.max(planCursors.get(sessionId) ?? 0, item.seq));
        if ((kept.get(item.id)?.seq ?? -1) > item.seq) continue;
        if (proposedPlanContentOf(item) === null) kept.delete(item.id);
        else kept.set(item.id, item);
      }
      planItems.set(sessionId, kept);
    };
    // A queue read that failed leaves every queue unknown, not empty: writing one then would
    // replace the rows the state file still holds, so `requireQueuesLoaded` refuses each change
    // and `keepQueue` writes nothing until a restart reads them.
    const queuesRead = yield* (
      keeper === null
        ? Effect.succeed([])
        : queueState
            .loadQueues(keeper.id)
            .pipe(logFailure("t3 gateway could not read its kept queues"))
    ).pipe(exitUnlessInterrupted);
    if (Exit.isSuccess(queuesRead)) {
      for (const restored of queuesRead.value) {
        const queue = Queueing.restoredQueue(
          restored.queue,
          (sender) => restored.senders.get(sender) ?? null,
        );
        queues.set(restored.sessionId, queue);
        if (queue.steers.length > 0) holdDispatchUntilLaterRead(restored.sessionId);
        keptQueues.set(restored.sessionId, JSON.stringify(restored.queue));
      }
    }
    /** Session id → its settled steers by client steer id: all readback needs of them. */
    const sentSteers = new Map<string, Map<string, Steering.SentSteer>>();
    /** Session id → settled steers to write with its queue next; null forgets one. */
    const unkeptSent = new Map<string, Map<string, Steering.SentSteer | null>>();
    const sentChange = (
      sessionId: string,
      clientSteerId: string,
      sent: Steering.SentSteer | null,
    ) => {
      const kept = sentSteers.get(sessionId) ?? new Map<string, Steering.SentSteer>();
      if (sent === null) kept.delete(clientSteerId);
      else kept.set(clientSteerId, sent);
      sentSteers.set(sessionId, kept);
      const unkept = unkeptSent.get(sessionId) ?? new Map<string, Steering.SentSteer | null>();
      unkept.set(clientSteerId, sent);
      unkeptSent.set(sessionId, unkept);
    };
    const sentSteersRead = yield* (
      keeper === null
        ? Effect.succeed([])
        : queueState
            .listSentSteers(keeper.id)
            .pipe(logFailure("t3 gateway could not read its settled steers"))
    ).pipe(exitUnlessInterrupted);
    if (Exit.isSuccess(sentSteersRead)) {
      for (const { sessionId, steer } of sentSteersRead.value) {
        const kept = sentSteers.get(sessionId) ?? new Map<string, Steering.SentSteer>();
        kept.set(steer.clientSteerId, steer);
        sentSteers.set(sessionId, kept);
      }
    }
    /** Whether the state file's queues and settled steers were read: nothing is written if not. */
    const queuesLoaded = Exit.isSuccess(queuesRead) && Exit.isSuccess(sentSteersRead);
    const requireQueuesLoaded = Effect.suspend(() =>
      queuesLoaded ? Effect.void : refused(QUEUES_NOT_READ),
    );
    /**
     * Messages Mend took whose turn ids the state file refused (review 593-R2-2): each is still
     * kept as being sent, so after a restart it comes back as sent-before-restart and a retry of
     * it is not taken as new. Every later write of the queue tries the ids again first.
     */
    const unrecorded = new Map<
      string,
      Array<{ readonly stored: Queueing.StoredEntry; readonly ids: TurnIds }>
    >();
    const recordUnrecorded = (sessionId: string) =>
      Effect.gen(function* () {
        const waiting = unrecorded.get(sessionId) ?? [];
        const still: typeof waiting = [];
        for (const item of waiting) {
          const recorded = yield* threadState
            .recordTurnIds(item.ids, yield* Clock.currentTimeMillis)
            .pipe(
              Effect.as(true),
              Effect.orElseSucceed(() => false),
            );
          if (!recorded) still.push(item);
        }
        if (still.length === 0) unrecorded.delete(sessionId);
        else unrecorded.set(sessionId, still);
        return still.map((item) => item.stored);
      });
    /** Writes one queue if it changed since it was last kept: whether the state file has it now. */
    const keepQueue = (
      sessionId: string,
      queue: Queueing.ThreadQueue,
      admission?: {
        readonly admission: PlanningAdmission;
        readonly implementation: PlanImplementation | null;
      },
    ): Effect.Effect<boolean> =>
      Effect.gen(function* () {
        if (keeper === null) return true;
        if (!queuesLoaded) return false;
        const tombstones = unrecorded.has(sessionId) ? yield* recordUnrecorded(sessionId) : [];
        const live = Queueing.storedOf(queue);
        const stored = { ...live, entries: [...tombstones, ...live.entries] };
        const print = JSON.stringify(stored);
        const sent = new Map(unkeptSent.get(sessionId) ?? []);
        if (keptQueues.get(sessionId) === print && sent.size === 0 && admission === undefined)
          return true;
        return yield* queueState.saveQueue(keeper.id, sessionId, stored, sent, admission).pipe(
          Effect.tap(() =>
            Effect.sync(() => {
              keptQueues.set(sessionId, print);
              messageContexts.set(
                sessionId,
                rememberMessageContexts(messageContexts.get(sessionId) ?? [], stored.entries),
              );
              const unkept = unkeptSent.get(sessionId);
              for (const [clientSteerId, steer] of sent)
                if (unkept?.get(clientSteerId) === steer) unkept.delete(clientSteerId);
              if (unkept?.size === 0) unkeptSent.delete(sessionId);
            }),
          ),
          Effect.as(true),
          Effect.catch((error) =>
            Effect.logError("t3 gateway could not keep a queue", { cause: error.message }).pipe(
              Effect.as(false),
            ),
          ),
        );
      });
    return {
      holdDispatchUntilLaterRead,
      keepQueue,
      messageContexts,
      planCursors,
      planItems,
      planning,
      planningOf,
      queues,
      queuesLoaded,
      releaseOnLaterRead,
      rememberPlanItems,
      requirePlanning,
      requireQueuesLoaded,
      sentChange,
      sentSteers,
      steerReadBarriers,
      steerWorkers,
      stoppedTurns,
      unkeptSent,
      unrecorded,
    };
  });

export type KeptQueues = Effect.Success<ReturnType<typeof makeKeptQueues>>;
