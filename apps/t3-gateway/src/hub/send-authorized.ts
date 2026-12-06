import { randomUUID } from "node:crypto";

import { selectionMatches, proposedPlanContentOf } from "@mend/domain/workbench";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";

import {
  optionsChangeOf,
  nextLaunchModelOf,
  withEffortTaken,
  effortsTakenBy,
  turnSelectionOfOptions,
} from "../model-options.ts";
import {
  planIdOf,
  type KeptSourcePlan,
  proposedPlansOf,
  type PlanningAdmission,
  type PlanImplementation,
} from "../planning.ts";
import * as Queueing from "../queue.ts";
import { runsOf, threadModelOptionsOf } from "../shell.ts";
import * as Steering from "../steering.ts";
import type { ThreadCommands } from "./api.ts";
import type { HubBase } from "./context.ts";
import type { HubState } from "./hub-state.ts";
import type { ImageStore } from "./image-store.ts";
import type { KeptChoices } from "./kept-choices.ts";
import type { KeptQueues } from "./kept-queues.ts";
import type { KeptThreads } from "./kept-threads.ts";
import { ANSWERED } from "./model.ts";
import type { NextChoices } from "./next-choices.ts";
import type { PublishAll } from "./publish-all.ts";
import type { QueueKeeping } from "./queue-keeping.ts";
import type { Refresh } from "./refresh.ts";
import { refused, asCommandRefusal } from "./refusals.ts";
import type { Steers } from "./steers.ts";
import type { ThreadSources } from "./thread-sources.ts";
import type { TurnDelivery } from "./turn-delivery.ts";

/**
 * Sending a message the sender may steer: admitted against its planning choices, its images and
 * context bound, then queued, steered into the running turn, or sent.
 */
export const makeAuthorizedSends = (
  h: HubBase &
    KeptThreads &
    KeptQueues &
    KeptChoices &
    HubState &
    ThreadSources &
    PublishAll &
    Refresh &
    QueueKeeping &
    TurnDelivery &
    Steers &
    NextChoices &
    ImageStore,
) => {
  const {
    cells,
    authorizeContext,
    awaitSteer,
    bindUploadedImages,
    catalogFor,
    changeKept,
    claimSteer,
    keepNextChoices,
    locked,
    mend,
    nativeHistories,
    planCursors,
    planItems,
    planning,
    planningOf,
    publishAll,
    queueOf,
    readItemsAfter,
    refreshConversation,
    rememberPlanItems,
    replaySteer,
    requirePlanning,
    requireQueuesLoaded,
    sendFeedback,
    sessionIdOf,
    sourceOf,
    steerOfMessage,
    steerableBy,
    stoppedTurns,
    turnIds,
  } = h;
  /** A run the client named that no read has shown yet is read for before anything is decided. */
  const readForRun = (threadId: string, runId: string) =>
    Effect.suspend(() => {
      const source = sourceOf(threadId);
      return source === null || runsOf(source).some((run) => run.id === runId)
        ? Effect.void
        : refreshConversation(threadId).pipe(
            Effect.ignore({
              log: "Warn",
              message: "send authorized: refresh conversation failed; skipped",
            }),
          );
    });
  const sendAuthorized: ThreadCommands["send"] = (command) =>
    Effect.gen(function* () {
      yield* requirePlanning;
      yield* requireQueuesLoaded;
      // Only those who may steer queue a message.
      yield* steerableBy(command.session, command.threadId, command.threadId);
      const catalog = yield* catalogFor(command.session, command.threadId, command.modelSelection);
      yield* locked(bindUploadedImages(command.imageIds, command.threadId, command.messageId));
      yield* authorizeContext({
        text: command.text,
        context: command.context,
        token: command.session.deviceToken,
      });
      const priorAdmission = planningOf(command.threadId).admissions.find(
        (kept) => kept.messageId === command.messageId,
      );
      if (priorAdmission === undefined && command.sourcePlanRef !== undefined) {
        const sourceId = sessionIdOf(command.sourcePlanRef.threadId);
        if (sourceOf(sourceId) === null)
          return yield* refused("The source plan is not visible in this environment.");
        yield* asCommandRefusal(mend.sessionDetail(command.session.deviceToken, sourceId));
        yield* refreshConversation(sourceId);
        const items = yield* readItemsAfter(sourceId, planCursors.get(sourceId) ?? 0);
        rememberPlanItems(sourceId, items);
      }
      const mode = command.dispatchMode;
      if (mode.type === "steer_active" || mode.type === "restart_active")
        yield* readForRun(command.threadId, mode.targetRunId);
      const sent = yield* locked(
        Effect.gen(function* () {
          const source = sourceOf(command.threadId);
          if (source === null) {
            return yield* refused(`Thread ${command.threadId} is not in this environment.`);
          }
          // A client re-sends a command it saw no answer to, a restart of the gateway in between
          // too: a message already kept, steered or sent is the same message, whatever it asks.
          const queue = queueOf(command.threadId);
          const steered = steerOfMessage(command.threadId, command.messageId);
          if (steered !== undefined) {
            if (command.sourcePlanRef !== undefined)
              return yield* refused("This message id already names a steer without a source plan.");
            const thread = threadModelOptionsOf(source);
            const asked = optionsChangeOf(thread, command.modelSelection);
            if (asked._tag === "Refused") return yield* refused(asked.reason);
            const normalized =
              catalog !== null &&
              Result.isSuccess(catalog) &&
              nextLaunchModelOf(thread, asked) !== thread.runningModel
                ? withEffortTaken(
                    thread,
                    asked,
                    effortsTakenBy(
                      catalog.success,
                      thread.harness,
                      nextLaunchModelOf(thread, asked),
                    ),
                  )
                : asked;
            const retrySelection = turnSelectionOfOptions({
              ...thread,
              interactionMode: steered.selection?.interactionMode ?? "default",
              speed: normalized.speed ?? thread.speed ?? "standard",
              permissionMode: steered.selection?.permissionMode,
              nextModel: nextLaunchModelOf(thread, normalized),
              nextEffort:
                normalized.effort._tag === "Chosen"
                  ? normalized.effort.value
                  : normalized.effort._tag === "Cleared"
                    ? thread.runningEffort
                    : thread.nextEffort,
            });
            if (
              steered.text !== command.text ||
              JSON.stringify(steered.context) !== JSON.stringify(command.context) ||
              (command.modelSelection !== undefined &&
                !selectionMatches(retrySelection ?? undefined, steered.selection ?? null)) ||
              JSON.stringify(steered.imageIds) !== JSON.stringify(command.imageIds) ||
              ((mode.type === "steer_active" || mode.type === "restart_active") &&
                mode.targetRunId !== steered.targetRunId)
            )
              return yield* refused("This message id already names different steering input.");
            return yield* replaySteer(command.threadId, steered);
          }
          const prior = planningOf(command.threadId).admissions.find(
            (kept) => kept.messageId === command.messageId,
          );
          if (prior !== undefined) {
            const ref = command.sourcePlanRef;
            const sameRef =
              prior.source === null
                ? ref === undefined
                : ref !== undefined &&
                  sessionIdOf(ref.threadId) === prior.source.sessionId &&
                  ref.planId === planIdOf(prior.source.itemId);
            const options = threadModelOptionsOf(source);
            const asked = optionsChangeOf(options, command.modelSelection);
            if (asked._tag === "Refused") return yield* refused(asked.reason);
            const normalized =
              catalog !== null &&
              Result.isSuccess(catalog) &&
              nextLaunchModelOf(options, asked) !== options.runningModel
                ? withEffortTaken(
                    options,
                    asked,
                    effortsTakenBy(
                      catalog.success,
                      options.harness,
                      nextLaunchModelOf(options, asked),
                    ),
                  )
                : asked;
            const retrySelection = turnSelectionOfOptions({
              ...options,
              interactionMode: prior.selection?.interactionMode ?? "default",
              speed: normalized.speed ?? options.speed ?? "standard",
              permissionMode: prior.selection?.permissionMode,
              nextModel: nextLaunchModelOf(options, normalized),
              nextEffort:
                normalized.effort._tag === "Chosen"
                  ? normalized.effort.value
                  : normalized.effort._tag === "Cleared"
                    ? options.runningEffort
                    : options.nextEffort,
            });
            if (
              prior.text !== command.text ||
              JSON.stringify(prior.context) !== JSON.stringify(command.context) ||
              JSON.stringify(prior.imageIds) !== JSON.stringify(command.imageIds) ||
              !sameRef ||
              (command.modelSelection !== undefined &&
                !selectionMatches(retrySelection ?? undefined, prior.selection))
            )
              return yield* refused(
                "This message id already names different input, selection or source plan.",
              );
            return ANSWERED;
          }
          if (
            queue.entries.some((entry) => entry.messageId === command.messageId) ||
            Array.from(turnIds.get(command.threadId)?.messageIds.values() ?? []).includes(
              command.messageId,
            )
          ) {
            return ANSWERED;
          }
          let sourcePlan: KeptSourcePlan | null = null;
          if (command.sourcePlanRef !== undefined) {
            if (planningOf(command.threadId).interactionMode !== "default")
              return yield* refused(
                "Implementation needs default interaction mode. Select default before implementing this plan.",
              );
            const sourceId = sessionIdOf(command.sourcePlanRef.threadId);
            const original = sourceOf(sourceId);
            if (original === null || original.project.id !== source.project.id)
              return yield* refused("The source plan must be visible in the destination project.");
            const item = Array.from(planItems.get(sourceId)?.values() ?? []).find(
              (candidate) => planIdOf(candidate.id) === command.sourcePlanRef?.planId,
            );
            const activePlan = proposedPlansOf(original, original.planItems ?? []).find(
              (plan) => plan.id === command.sourcePlanRef?.planId && plan.status === "active",
            );
            if (
              item === undefined ||
              activePlan === undefined ||
              proposedPlanContentOf(item) === null
            )
              return yield* refused(
                "The reference must name a completed, nonempty proposed plan that has not been implemented.",
              );
            sourcePlan = { sessionId: sourceId, turnId: item.turnId, itemId: item.id };
          }
          const delivery =
            sourcePlan !== null
              ? { kind: "queue" as const }
              : Steering.deliveryOf(
                  // Feedback is a projection, never evidence of an active turn to steer into.
                  {
                    ...source,
                    pending: source.pending.filter(
                      (entry) => entry.runId !== sendFeedback.get(command.commandId)?.pending.runId,
                    ),
                  },
                  {
                    kind: "message",
                    mode,
                    intent: command.deliveryIntent,
                    text: command.text,
                    imageIds: command.imageIds,
                  },
                  { author: command.session.mendUser.id, stopped: stoppedTurns },
                );
          if (delivery.kind === "refuse") return yield* refused(delivery.reason);
          yield* keepNextChoices(command.threadId, command.modelSelection, catalog);
          if (delivery.kind === "steer")
            return yield* claimSteer(command.threadId, command.session, delivery, command, null);
          const optimistic = sendFeedback.get(command.commandId)?.pending;
          const requestedAt = optimistic?.requestedAt ?? DateTime.formatIso(yield* DateTime.now);
          const entry = Queueing.newEntry({
            postId: randomUUID(),
            historyPosition: nativeHistories.get(command.threadId)?.view?.position ?? null,
            runId: optimistic?.runId ?? `t3-run:${randomUUID()}`,
            messageId: command.messageId,
            text: command.text,
            context: command.context,
            selection: turnSelectionOfOptions(
              threadModelOptionsOf(sourceOf(command.threadId) ?? source),
            ),
            requestedAt,
            token: command.session.deviceToken,
            sender: command.session.sessionId,
            imageIds: command.imageIds,
          });
          const admission: PlanningAdmission = {
            messageId: command.messageId,
            text: command.text,
            context: command.context,
            imageIds: command.imageIds,
            selection: entry.selection ?? null,
            source: sourcePlan,
          };
          const implementation: PlanImplementation | null =
            sourcePlan === null
              ? null
              : {
                  actorId: command.session.mendUser.id,
                  source: sourcePlan,
                  targetSessionId: command.threadId,
                  runId: entry.runId,
                  messageId: command.messageId,
                  admittedAt: requestedAt,
                };
          yield* changeKept(
            command.threadId,
            (changed) => {
              changed.entries.push(entry);
              if (nativeHistories.get(command.threadId)?.view?.fence != null) {
                entry.historyHeld = true;
                entry.error =
                  "Mend is changing this conversation's history. Your draft is kept; resume it after recovery finishes.";
                changed.held = true;
              }
              return true;
            },
            { admission, implementation },
          );
          const targetPlanning = planningOf(command.threadId);
          planning.set(command.threadId, {
            ...targetPlanning,
            admissions: [...targetPlanning.admissions, admission],
          });
          if (implementation !== null) {
            const original = planningOf(implementation.source.sessionId);
            planning.set(implementation.source.sessionId, {
              ...original,
              implementations: [...original.implementations, implementation],
            });
          }
          for (const [id, feedback] of sendFeedback) {
            if (
              feedback.sessionId === command.threadId &&
              feedback.pending.messageId === command.messageId
            )
              sendFeedback.delete(id);
          }
          yield* publishAll;
          if (entry.historyHeld) return yield* refused(entry.error ?? Queueing.HISTORY_HELD);
          return ANSWERED;
        }).pipe(Effect.uninterruptible),
      );
      return sent.kind === "wait"
        ? yield* awaitSteer(sent.clientSteerId, sent.done)
        : cells.sequence;
    });
  return { readForRun, sendAuthorized };
};

export type AuthorizedSends = ReturnType<typeof makeAuthorizedSends>;
