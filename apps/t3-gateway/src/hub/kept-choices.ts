import type { SpeedMode } from "@mend/domain/workbench";
import type { ProjectScript } from "@mend/t3-contracts";
import * as Effect from "effect/Effect";

import type { ThreadSource } from "../shell.ts";
import type { StoredImage, SentImage, ThreadLifecycle } from "../state.ts";
import type { HubBase } from "./context.ts";
import type { KeptQueues } from "./kept-queues.ts";

/**
 * What else the state file keeps for the person: their images and the messages that carried them,
 * their next-start choices, the threads they archived, settled, snoozed or pinned, linked to a pull
 * request or last saw, and each project's actions.
 */
export const makeKeptChoices = (h: HubBase & KeptQueues) =>
  Effect.gen(function* () {
    const { keepQueue, keeper, queues, sentSteers, threadState, imageState, choiceState } = h;
    /**
     * The person's images (`images.ts`), without their bytes: by id, and by the message that
     * carries them. Bytes are read from the state file only to place an image in Mend or to serve
     * it to the person.
     */
    const images = new Map<string, StoredImage>();
    if (keeper !== null) {
      for (const image of yield* imageState.listImages(keeper.id).pipe(
        Effect.catch((error) =>
          Effect.logError("t3 gateway could not read its kept images", {
            cause: error.message,
          }).pipe(Effect.as([])),
        ),
      )) {
        images.set(image.id, image);
      }
    }
    /** Message id → the images it carried when Mend took its turn: the final selection. */
    const sentImages = new Map<string, ReadonlyArray<SentImage>>(
      keeper === null
        ? []
        : yield* imageState.listSentImages(keeper.id).pipe(
            Effect.catch((error) =>
              Effect.logError("t3 gateway could not read which images its messages carried", {
                cause: error.message,
              }).pipe(Effect.as(new Map<string, ReadonlyArray<SentImage>>())),
            ),
          ),
    );
    for (const queue of queues.values()) {
      for (const record of queue.steers) {
        if (record.phase.kind === "posting" || record.phase.kind === "observed")
          sentImages.set(record.messageId, record.phase.images);
      }
    }
    const imagesOfMessage = (messageId: string) =>
      (
        sentImages.get(messageId) ??
        [
          ...Array.from(queues.values()).flatMap((queue) => queue.steers),
          ...Array.from(sentSteers.values()).flatMap((kept) => Array.from(kept.values())),
        ]
          .find((steer) => steer.messageId === messageId)
          ?.imageIds.map((imageId) => ({ imageId, path: "" })) ??
        []
      ).flatMap((sent) => {
        const image = images.get(sent.imageId);
        return image === undefined ? [] : [{ image, path: sent.path }];
      });
    const imagesOfIds = (ids: ReadonlyArray<string>): ReadonlyArray<StoredImage> =>
      ids.flatMap((id) => {
        const image = images.get(id);
        return image === undefined ? [] : [image];
      });
    /** Session id → the permission mode the person chose for its agent's next start. */
    const nextModes = new Map<string, "bypass" | "ask">(
      keeper === null
        ? []
        : yield* choiceState.listNextModes(keeper.id).pipe(
            Effect.catch((error) =>
              Effect.logError("t3 gateway could not read its next-start modes", {
                cause: error.message,
              }).pipe(Effect.as(new Map<string, "bypass" | "ask">())),
            ),
          ),
    );
    /** Session id → when the person archived its thread (`archived_threads`). */
    const archived = new Map<string, string>(
      keeper === null
        ? []
        : yield* threadState.listArchived(keeper.id).pipe(
            Effect.catch((error) =>
              Effect.logError("t3 gateway could not read its archive", {
                cause: error.message,
              }).pipe(Effect.as(new Map<string, string>())),
            ),
          ),
    );
    /** Session id → the person's settle and snooze of its thread (`thread_lifecycles`), as kept. */
    const lifecycles = new Map<string, ThreadLifecycle>(
      keeper === null
        ? []
        : yield* threadState.listLifecycles(keeper.id).pipe(
            Effect.catch((error) =>
              Effect.logError("t3 gateway could not read its settled, snoozed and pinned threads", {
                cause: error.message,
              }).pipe(Effect.as(new Map<string, ThreadLifecycle>())),
            ),
          ),
    );
    const pullRequestLinks = new Map(
      keeper === null ? [] : yield* threadState.listPullRequestLinks(keeper.id).pipe(Effect.orDie),
    );
    /** Session id → when the person last saw its thread (`thread_visits`). */
    const visited = new Map<string, string>(
      keeper === null
        ? []
        : yield* threadState.listVisited(keeper.id).pipe(
            Effect.catch((error) =>
              Effect.logError("t3 gateway could not read when threads were last seen", {
                cause: error.message,
              }).pipe(Effect.as(new Map<string, string>())),
            ),
          ),
    );
    /** Session id → the reasoning effort the person chose for its agent's next start. */
    const nextEfforts = new Map<string, string>(
      keeper === null
        ? []
        : yield* choiceState.listNextEfforts(keeper.id).pipe(
            Effect.catch((error) =>
              Effect.logError("t3 gateway could not read its next-start efforts", {
                cause: error.message,
              }).pipe(Effect.as(new Map<string, string>())),
            ),
          ),
    );
    const nextSpeeds = new Map<string, SpeedMode>(
      keeper === null
        ? []
        : yield* choiceState.listNextSpeeds(keeper.id).pipe(
            Effect.catch((error) =>
              Effect.logError("t3 gateway could not read its service tiers", {
                cause: error.message,
              }).pipe(Effect.as(new Map<string, SpeedMode>())),
            ),
          ),
    );
    const nextModels = new Map<string, string>(
      keeper === null
        ? []
        : yield* choiceState.listNextModels(keeper.id).pipe(
            Effect.catch((error) =>
              Effect.logError("t3 gateway could not read its next-start models", {
                cause: error.message,
              }).pipe(Effect.as(new Map<string, string>())),
            ),
          ),
    );
    const projectScripts = new Map<string, ReadonlyArray<ProjectScript>>(
      keeper === null
        ? []
        : yield* choiceState.listProjectScripts(keeper.id).pipe(
            Effect.catch((error) =>
              Effect.logError("t3 gateway could not read its project actions", {
                cause: error.message,
              }).pipe(Effect.as(new Map<string, ReadonlyArray<ProjectScript>>())),
            ),
          ),
    );
    /** Writes every queue that changed since it was last kept. */
    const keepQueues = Effect.suspend(() =>
      Effect.forEach(Array.from(queues), ([sessionId, queue]) => keepQueue(sessionId, queue), {
        discard: true,
      }),
    );
    const handledCommands = new Set<string>();
    /** Transient send feedback, never dispatchable or acknowledged as a kept queue entry. */
    const sendFeedback = new Map<
      string,
      {
        readonly sessionId: string;
        pending: ThreadSource["pending"][number];
      }
    >();
    return {
      archived,
      handledCommands,
      images,
      imagesOfIds,
      imagesOfMessage,
      keepQueues,
      lifecycles,
      nextEfforts,
      nextModels,
      nextModes,
      nextSpeeds,
      projectScripts,
      pullRequestLinks,
      sendFeedback,
      sentImages,
      visited,
    };
  });

export type KeptChoices = Effect.Success<ReturnType<typeof makeKeptChoices>>;
