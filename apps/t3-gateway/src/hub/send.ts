import { randomUUID } from "node:crypto";

import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { optionsChangeOf } from "../model-options.ts";
import * as Queueing from "../queue.ts";
import { threadModelOptionsOf } from "../shell.ts";
import type { ThreadCommands } from "./api.ts";
import type { HubState } from "./hub-state.ts";
import type { KeptChoices } from "./kept-choices.ts";
import type { KeptQueues } from "./kept-queues.ts";
import type { KeptThreads } from "./kept-threads.ts";
import type { NextChoices } from "./next-choices.ts";
import type { Publishing } from "./publish.ts";
import type { RefreshLoop } from "./refresh-loop.ts";
import type { AuthorizedSends } from "./send-authorized.ts";
import type { Steers } from "./steers.ts";
import type { ThreadSources } from "./thread-sources.ts";

/**
 * The `send` command: a command id it already took is answered again, and one it has not is taken
 * once.
 */
export const makeSending = (
  h: KeptThreads &
    KeptQueues &
    KeptChoices &
    HubState &
    ThreadSources &
    Publishing &
    RefreshLoop &
    Steers &
    NextChoices &
    AuthorizedSends,
) => {
  const {
    ensureThreadLoaded,
    handledCommands,
    imagesOfIds,
    locked,
    publishShell,
    publishThreads,
    queues,
    selectionRefusal,
    sendAuthorized,
    sendFeedback,
    sessionIdOf,
    sourceOf,
    steerOfMessage,
    turnIds,
  } = h;
  const send: ThreadCommands["send"] = (command) =>
    Effect.gen(function* () {
      yield* ensureThreadLoaded(command.threadId);
      // Reserved before anything is read, so a copy sent concurrently is one message; released
      // again if this one is refused, so a retry is taken.
      if (handledCommands.has(command.commandId)) return yield* sendAuthorized(command);
      handledCommands.add(command.commandId);
      const release = Effect.sync(() => {
        handledCommands.delete(command.commandId);
      });
      return yield* sendOnce(command).pipe(Effect.onError(() => release));
    }).pipe(Effect.scoped);
  const sendOnce: ThreadCommands["send"] = (command) =>
    Effect.gen(function* () {
      yield* locked(
        Effect.gen(function* () {
          const source = sourceOf(command.threadId);
          // Only the idle-send path needs this projection. Steering and queued work already
          // have an active run, and retain their own identities and dispatch semantics.
          if (
            source === null ||
            source.archivedAt !== null ||
            command.dispatchMode.type === "steer_active" ||
            command.dispatchMode.type === "restart_active" ||
            source.turns.some((turn) => turn.status === "running" || turn.status === "queued") ||
            source.pending.some(
              (entry) => entry.state !== "failed" && entry.state !== "cancelled",
            ) ||
            source.steers.some((steer) => steer.outcome.kind === "pending") ||
            steerOfMessage(command.threadId, command.messageId) !== undefined ||
            queues
              .get(command.threadId)
              ?.entries.some((entry) => entry.messageId === command.messageId) ||
            Array.from(turnIds.get(command.threadId)?.messageIds.values() ?? []).includes(
              command.messageId,
            )
          )
            return;
          // Locally refused inputs need no optimistic action; the existing command path returns
          // their error. Remote authorization and catalog reads still get immediate feedback.
          if (
            optionsChangeOf(threadModelOptionsOf(source), command.modelSelection)._tag ===
              "Refused" ||
            selectionRefusal(
              command.imageIds,
              (image) => sessionIdOf(image.threadId) === command.threadId,
            ) !== null
          )
            return;
          for (const [id, feedback] of sendFeedback) {
            if (
              feedback.sessionId === command.threadId &&
              feedback.pending.messageId === command.messageId
            )
              sendFeedback.delete(id);
          }
          sendFeedback.set(command.commandId, {
            sessionId: command.threadId,
            pending: {
              runId: `t3-run:${randomUUID()}`,
              messageId: command.messageId,
              text: command.text,
              context: command.context,
              images: imagesOfIds(command.imageIds),
              requestedAt: DateTime.formatIso(yield* DateTime.now),
              state: "starting",
              error: null,
              workspacePreparation: null,
              preparationFailed: false,
            },
          });
          // Retain only a bounded number of refused sends. In-flight sends are never evicted.
          const failures = [...sendFeedback].filter(
            ([, feedback]) => feedback.pending.state === "failed",
          );
          for (const [id] of failures.slice(
            0,
            Math.max(0, failures.length - Queueing.SETTLED_KEPT),
          ))
            sendFeedback.delete(id);
          yield* publishShell;
          yield* publishThreads;
        }),
      );
      return yield* sendAuthorized(command).pipe(
        Effect.tap(() =>
          locked(
            Effect.gen(function* () {
              // A concurrent retry may have kept this message under another command id.
              if (!sendFeedback.delete(command.commandId)) return;
              yield* publishShell;
              yield* publishThreads;
            }),
          ),
        ),
        Effect.onError((cause) =>
          locked(
            Effect.gen(function* () {
              const feedback = sendFeedback.get(command.commandId);
              if (feedback === undefined) return;
              const error = Cause.findErrorOption(cause);
              feedback.pending = {
                ...feedback.pending,
                state: "failed",
                error: Option.isSome(error)
                  ? error.value.message
                  : "The send was cancelled before Mend accepted it.",
              };
              yield* publishShell;
              yield* publishThreads;
            }),
          ),
        ),
      );
    });
  return { send };
};

export type Sending = ReturnType<typeof makeSending>;
