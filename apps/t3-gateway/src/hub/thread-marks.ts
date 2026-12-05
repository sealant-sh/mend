import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { changeLifecycle, sameLifecycle, isLifecycleEmpty } from "../lifecycle.ts";
import { pullRequestLinkRefusal, changePullRequestLinks } from "../pull-request-links.ts";
import * as Queueing from "../queue.ts";
import { runsOf } from "../shell.ts";
import type { LifecycleReceipt } from "../state.ts";
import { visitedAfter, markedUnread } from "../visits.ts";
import type { ThreadCommands } from "./api.ts";
import type { HubBase } from "./context.ts";
import { ThreadCommandRefused } from "./errors.ts";
import type { HubState } from "./hub-state.ts";
import type { KeptChoices } from "./kept-choices.ts";
import type { KeptThreads } from "./kept-threads.ts";
import type { Preparations } from "./preparations.ts";
import type { PublishAll } from "./publish-all.ts";
import type { QueueKeeping } from "./queue-keeping.ts";
import type { RefreshLoop } from "./refresh-loop.ts";
import { refused, lifecycleKept } from "./refusals.ts";
import type { ThreadSources } from "./thread-sources.ts";

/**
 * The person's own marks on a thread: archived, settled, snoozed or pinned, linked to a pull
 * request, and when they last saw it.
 */
export const makeThreadMarks = (
  h: HubBase &
    KeptThreads &
    KeptChoices &
    HubState &
    ThreadSources &
    PublishAll &
    RefreshLoop &
    QueueKeeping &
    Preparations,
) => {
  const {
    cells,
    archived,
    changeKept,
    ensureLoaded,
    keeper,
    lifecycles,
    locked,
    publishAll,
    pullRequestLinks,
    queueOf,
    sessionIdOf,
    sourceOf,
    stopPreparing,
    visited,
    threadState,
  } = h;
  const setArchived: ThreadCommands["setArchived"] = (command) =>
    Effect.gen(function* () {
      yield* ensureLoaded;
      if (keeper === null)
        return yield* refused("An archive needs a paired person to keep it for.");
      const sessionId = sessionIdOf(command.threadId);
      return yield* locked(
        Effect.gen(function* () {
          if (sourceOf(sessionId) === null) {
            return yield* refused(`Thread ${command.threadId} is not in this environment.`);
          }
          if (archived.has(sessionId) === command.archived) {
            return yield* refused(
              command.archived ? "The thread is archived already." : "The thread is not archived.",
            );
          }
          const at = command.archived ? DateTime.formatIso(yield* DateTime.now) : null;
          // Archived, what is still queued waits held, kept first: nothing is sent while the
          // thread is archived (the archive itself guards that too), and nothing is lost (a
          // message taken back is history, and history is capped). Unarchived, it stays held
          // until the person resumes it.
          const wasHeld = queueOf(sessionId).held;
          if (at !== null) {
            yield* stopPreparing(sessionId, "The thread was archived before the message was sent.");
            yield* changeKept(sessionId, (queue) => {
              Queueing.holdIfQueued(queue, true);
              return true;
            });
          }
          yield* threadState.setArchived(keeper.id, sessionId, at).pipe(
            // However the write ended without keeping the archive, the queue holds as it did.
            Effect.onError(() =>
              at === null
                ? Effect.void
                : changeKept(sessionId, (queue) => {
                    queue.held = wasHeld;
                    return true;
                  }).pipe(
                    Effect.ignore({
                      log: "Warn",
                      message: "thread marks: change kept failed; skipped",
                    }),
                  ),
            ),
            Effect.mapError(
              () =>
                new ThreadCommandRefused({
                  reason: "The gateway could not keep the archive.",
                  authorization: false,
                }),
            ),
          );
          if (at === null) archived.delete(sessionId);
          else archived.set(sessionId, at);
          yield* publishAll;
          return cells.sequence;
        }),
      );
    });
  const pullRequestLink: ThreadCommands["pullRequestLink"] = (command) =>
    Effect.gen(function* () {
      yield* ensureLoaded;
      if (keeper === null) return yield* refused("A pull request link needs a paired person.");
      const sessionId = sessionIdOf(command.threadId);
      return yield* locked(
        Effect.gen(function* () {
          const kept = yield* threadState
            .lifecycleReceipt(keeper.id, command.commandId)
            .pipe(lifecycleKept);
          if (Option.isSome(kept)) {
            if (kept.value.sessionId !== sessionId)
              return yield* refused("This command was already used for another thread.");
            return kept.value.answer._tag === "Applied"
              ? kept.value.answer.sequence
              : yield* refused(kept.value.answer.reason);
          }
          const source = sourceOf(sessionId);
          if (source === null)
            return yield* refused(`Thread ${command.threadId} is not in this environment.`);
          if (command.type === "thread.pull-request.link") {
            const reason = pullRequestLinkRefusal(command, command.url);
            if (reason !== null) return yield* refused(reason);
          }
          const next = changePullRequestLinks(
            pullRequestLinks.get(sessionId) ?? [],
            command,
            DateTime.formatIso(yield* DateTime.now),
          );
          yield* threadState
            .savePullRequestLinks(keeper.id, sessionId, next, {
              commandId: command.commandId,
              sessionId,
              answer: { _tag: "Applied", sequence: cells.sequence },
            })
            .pipe(lifecycleKept);
          pullRequestLinks.set(sessionId, next);
          yield* publishAll;
          return cells.sequence;
        }),
      );
    });
  const setLifecycle: ThreadCommands["setLifecycle"] = (command) =>
    Effect.gen(function* () {
      yield* ensureLoaded;
      if (keeper === null) {
        return yield* refused(
          "A settle, snooze, pin or order needs a paired person to keep it for.",
        );
      }
      const sessionId = sessionIdOf(command.threadId);
      return yield* locked(
        Effect.gen(function* () {
          // Applied again, a snooze would be stamped past a failure that arrived since and hide
          // it: a command already answered is answered the same way.
          const kept = yield* threadState
            .lifecycleReceipt(keeper.id, command.commandId)
            .pipe(lifecycleKept);
          if (Option.isSome(kept)) {
            const { sessionId: keptFor, answer } = kept.value;
            if (keptFor !== sessionId) {
              return yield* refused(
                `Command ${command.commandId} was already handled for another thread and cannot be replayed for ${command.threadId}.`,
              );
            }
            return answer._tag === "Applied" ? answer.sequence : yield* refused(answer.reason);
          }
          const receiptOf = (answer: LifecycleReceipt["answer"]): LifecycleReceipt => ({
            commandId: command.commandId,
            sessionId,
            answer,
          });
          const refuse = (reason: string) =>
            threadState
              .keepLifecycleReceipt(keeper.id, receiptOf({ _tag: "Refused", reason }))
              .pipe(
                Effect.catch((error) =>
                  Effect.logWarning("t3 gateway could not keep a refused settle or snooze", {
                    cause: error.message,
                  }),
                ),
                Effect.andThen(refused(reason)),
              );
          const source = sourceOf(sessionId);
          if (source === null) {
            return yield* refuse(`Thread ${command.threadId} is not in this environment.`);
          }
          if (source.archivedAt !== null) {
            return yield* refuse("The thread is archived. Unarchive it first.");
          }
          const result = changeLifecycle(source, command.change, yield* DateTime.nowAsDate);
          if (result._tag === "Refused") return yield* refuse(result.reason);
          const next = result.lifecycle;
          const before = cells.sequence;
          const applied = receiptOf({ _tag: "Applied", sequence: before });
          if (sameLifecycle(next, source.lifecycle)) {
            yield* threadState.keepLifecycleReceipt(keeper.id, applied).pipe(lifecycleKept);
            return cells.sequence;
          }
          yield* threadState
            .setLifecycle(keeper.id, sessionId, isLifecycleEmpty(next) ? null : next, applied)
            .pipe(lifecycleKept);
          if (isLifecycleEmpty(next)) lifecycles.delete(sessionId);
          else lifecycles.set(sessionId, next);
          yield* publishAll;
          // The receipt was kept with the change, before the sequence that published it was
          // known. Should this second write fail, a replay is answered with the earlier one, and
          // the client's shell has carried the change since.
          if (cells.sequence !== before) {
            yield* threadState
              .keepLifecycleReceipt(
                keeper.id,
                receiptOf({ _tag: "Applied", sequence: cells.sequence }),
              )
              .pipe(
                Effect.catch((error) =>
                  Effect.logWarning("t3 gateway could not update a settle or snooze receipt", {
                    cause: error.message,
                  }),
                ),
              );
          }
          return cells.sequence;
        }),
      );
    });
  const setVisited: ThreadCommands["setVisited"] = (command) =>
    Effect.gen(function* () {
      yield* ensureLoaded;
      if (keeper === null) {
        return yield* refused("Read state needs a paired person to keep it for.");
      }
      const sessionId = sessionIdOf(command.threadId);
      return yield* locked(
        Effect.gen(function* () {
          const source = sourceOf(sessionId);
          if (source === null) {
            return yield* refused(`Thread ${command.threadId} is not in this environment.`);
          }
          const completedAt = runsOf(source).at(-1)?.completedAt ?? null;
          const result =
            command.change.kind === "visit"
              ? visitedAfter(source.lastVisitedAt, command.change.at)
              : markedUnread(completedAt === null ? null : DateTime.formatIso(completedAt));
          if (result._tag === "Refused") return yield* refused(result.reason);
          if (result.lastVisitedAt !== source.lastVisitedAt) {
            yield* threadState.setVisited(keeper.id, sessionId, result.lastVisitedAt).pipe(
              Effect.tapError((error) =>
                Effect.logError("t3 gateway could not keep when a thread was seen", {
                  cause: error.message,
                }),
              ),
              Effect.mapError(
                () =>
                  new ThreadCommandRefused({
                    reason: "The gateway could not keep this, so nothing changed. Try again.",
                    authorization: false,
                  }),
              ),
            );
            visited.set(sessionId, result.lastVisitedAt);
            yield* publishAll;
          }
          return cells.sequence;
        }),
      );
    });
  return { pullRequestLink, setArchived, setLifecycle, setVisited };
};

export type ThreadMarks = ReturnType<typeof makeThreadMarks>;
