import type { ModelSelection } from "@mend/t3-contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";

import { MAX_IMAGES_PER_MESSAGE, MAX_IMAGE_BYTES_PER_MESSAGE } from "../images.ts";
import {
  optionsChangeOf,
  nextLaunchModelOf,
  withEffortTaken,
  effortsTakenBy,
} from "../model-options.ts";
import { threadModelOptionsOf } from "../shell.ts";
import type { StoredImage, BearerSession } from "../state.ts";
import type { ThreadCommands } from "./api.ts";
import type { HubBase } from "./context.ts";
import { ThreadCommandRefused } from "./errors.ts";
import type { HubState } from "./hub-state.ts";
import type { KeptChoices } from "./kept-choices.ts";
import type { KeptQueues } from "./kept-queues.ts";
import type { KeptThreads } from "./kept-threads.ts";
import { type CatalogRead, keptValueOf, remember, modeOf } from "./model.ts";
import type { PublishAll } from "./publish-all.ts";
import type { QueueKeeping } from "./queue-keeping.ts";
import type { RefreshLoop } from "./refresh-loop.ts";
import { TOO_MANY_IMAGE_BYTES, refused } from "./refusals.ts";
import type { ThreadSources } from "./thread-sources.ts";

/**
 * The choices for a thread's next message or start: its interaction mode, permission mode and model
 * selection, checked against the harness catalog, and the limits of an image selection.
 */
export const makeNextChoices = (
  h: HubBase &
    KeptThreads &
    KeptQueues &
    KeptChoices &
    HubState &
    ThreadSources &
    PublishAll &
    RefreshLoop &
    QueueKeeping,
) => {
  const {
    cells,
    ensureLoaded,
    images,
    keeper,
    locked,
    mend,
    nextEfforts,
    nextModels,
    nextModes,
    nextSpeeds,
    planning,
    publishAll,
    requirePlanning,
    sessionIdOf,
    sourceOf,
    steerableBy,
    threadState,
    queueState,
    choiceState,
  } = h;
  const selectionRefusal = (
    imageIds: ReadonlyArray<string>,
    inThread: (image: StoredImage) => boolean,
  ): string | null => {
    if (imageIds.length > MAX_IMAGES_PER_MESSAGE) {
      return `A message carries at most ${MAX_IMAGES_PER_MESSAGE} images.`;
    }
    if (new Set(imageIds).size !== imageIds.length) return "A message names each image once.";
    let bytes = 0;
    for (const imageId of imageIds) {
      const image = images.get(imageId);
      if (image === undefined) return `Image ${imageId} is not kept by this environment.`;
      if (image.threadId !== "" && !inThread(image))
        return `Image ${imageId} was attached in another thread.`;
      bytes += image.sizeBytes;
    }
    if (bytes > MAX_IMAGE_BYTES_PER_MESSAGE) return TOO_MANY_IMAGE_BYTES;
    return null;
  };
  const catalogFor = (
    session: BearerSession,
    sessionId: string,
    selection: ModelSelection | undefined,
  ): Effect.Effect<CatalogRead> =>
    Effect.suspend(() => {
      const source = sourceOf(sessionId);
      return selection === undefined ||
        source === null ||
        selection.model === threadModelOptionsOf(source).runningModel
        ? Effect.succeed(null)
        : Effect.result(mend.listHarnessModels(session.deviceToken));
    });
  const keepNextChoices = (
    sessionId: string,
    selection: ModelSelection | undefined,
    catalog: CatalogRead,
  ) =>
    Effect.gen(function* () {
      const source = sourceOf(sessionId);
      if (source === null) return;
      const thread = threadModelOptionsOf(source);
      const asked = optionsChangeOf(thread, selection);
      if (asked._tag === "Refused") return yield* refused(asked.reason);
      if (
        asked.model._tag === "Unchanged" &&
        asked.effort._tag === "Unchanged" &&
        asked.speed === undefined
      )
        return;
      let change = asked;
      const model = nextLaunchModelOf(thread, asked);
      if (model !== thread.runningModel) {
        if (catalog === null || Result.isFailure(catalog)) {
          return yield* refused(
            "The gateway could not read Mend's model catalog, so nothing changed. Try again.",
          );
        }
        change = withEffortTaken(
          thread,
          asked,
          effortsTakenBy(catalog.success, thread.harness, model),
        );
      }
      if (keeper === null) {
        return yield* refused("A model or effort choice needs a paired person to keep it for.");
      }
      const nextModel = keptValueOf(change.model);
      const nextEffort = keptValueOf(change.effort);
      yield* choiceState
        .setNextChoices(keeper.id, sessionId, {
          ...(nextModel === undefined ? {} : { model: nextModel }),
          ...(nextEffort === undefined ? {} : { effort: nextEffort }),
          ...(change.speed === undefined ? {} : { speed: change.speed }),
        })
        .pipe(
          Effect.tapError((error) =>
            Effect.logError("t3 gateway could not keep a next-turn choice", {
              cause: error.message,
            }),
          ),
          Effect.mapError(
            () =>
              new ThreadCommandRefused({
                reason:
                  "The gateway could not keep this choice for your next new turn, so nothing changed. Try again.",
                authorization: false,
              }),
          ),
        );
      remember(nextModels, sessionId, nextModel);
      remember(nextEfforts, sessionId, nextEffort);
      if (change.speed !== undefined) nextSpeeds.set(sessionId, change.speed);
    });
  const setInteractionMode: ThreadCommands["setInteractionMode"] = (command) =>
    Effect.gen(function* () {
      yield* ensureLoaded;
      yield* requirePlanning;
      const sessionId = sessionIdOf(command.threadId);
      yield* steerableBy(command.session, sessionId, command.threadId);
      if (keeper === null) return yield* refused("An interaction choice needs a paired person.");
      return yield* locked(
        Effect.gen(function* () {
          const receipt = yield* threadState
            .lifecycleReceipt(keeper.id, command.commandId)
            .pipe(
              Effect.mapError(
                (error) =>
                  new ThreadCommandRefused({ reason: error.message, authorization: false }),
              ),
            );
          if (Option.isSome(receipt)) {
            if (receipt.value.sessionId !== sessionId)
              return yield* refused("This command id already names another thread.");
            return receipt.value.answer._tag === "Applied"
              ? receipt.value.answer.sequence
              : yield* refused(receipt.value.answer.reason);
          }
          const next = yield* queueState
            .setThreadInteractionMode(keeper.id, sessionId, command.interactionMode, {
              commandId: command.commandId,
              sessionId,
              answer: { _tag: "Applied", sequence: cells.sequence },
            })
            .pipe(
              Effect.mapError(
                (error) =>
                  new ThreadCommandRefused({ reason: error.message, authorization: false }),
              ),
            );
          planning.set(sessionId, next);
          yield* publishAll;
          return cells.sequence;
        }),
      );
    });
  const setNextMode: ThreadCommands["setNextMode"] = (command) =>
    Effect.gen(function* () {
      yield* ensureLoaded;
      const sessionId = sessionIdOf(command.threadId);
      // Only those who may steer choose a mode.
      yield* steerableBy(command.session, sessionId, command.threadId);
      if (keeper === null) return yield* refused("A mode needs a paired person to keep it for.");
      return yield* locked(
        Effect.gen(function* () {
          const source = sourceOf(sessionId);
          if (source === null) {
            return yield* refused(`Thread ${command.threadId} is not in this environment.`);
          }
          // Choosing the launch mode clears the person's override.
          const next = command.mode === modeOf(source.agent) ? null : command.mode;
          // Kept first: a choice the state file did not take is refused, never acknowledged and
          // then lost to a restart (an `ask` that came back as full access).
          yield* choiceState.setNextMode(keeper.id, sessionId, next).pipe(
            Effect.tapError((error) =>
              Effect.logError("t3 gateway could not keep a next-turn mode", {
                cause: error.message,
              }),
            ),
            Effect.mapError(
              () =>
                new ThreadCommandRefused({
                  reason:
                    "The gateway could not keep this mode for your next turn, so it did not change it. Try again.",
                  authorization: false,
                }),
            ),
          );
          if (next === null) nextModes.delete(sessionId);
          else nextModes.set(sessionId, next);
          yield* publishAll;
          return cells.sequence;
        }),
      );
    });
  const setNextSelection: ThreadCommands["setNextSelection"] = (command) =>
    Effect.gen(function* () {
      yield* ensureLoaded;
      const sessionId = sessionIdOf(command.threadId);
      yield* steerableBy(command.session, sessionId, command.threadId);
      const catalog = yield* catalogFor(command.session, sessionId, command.modelSelection);
      return yield* locked(
        Effect.gen(function* () {
          if (sourceOf(sessionId) === null) {
            return yield* refused(`Thread ${command.threadId} is not in this environment.`);
          }
          yield* keepNextChoices(sessionId, command.modelSelection, catalog);
          yield* publishAll;
          return cells.sequence;
        }),
      );
    });
  return {
    catalogFor,
    keepNextChoices,
    selectionRefusal,
    setInteractionMode,
    setNextMode,
    setNextSelection,
  };
};

export type NextChoices = ReturnType<typeof makeNextChoices>;
