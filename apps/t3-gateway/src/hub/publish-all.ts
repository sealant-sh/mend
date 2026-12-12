import { logFailure } from "@mend/telemetry";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import {
  lifecycleOf,
  sameLifecycle,
  isLifecycleEmpty,
  autoSettledAt,
  changeLifecycle,
} from "../lifecycle.ts";
import type { MendProcess, MendItem } from "../mend-workbench.ts";
import * as Queueing from "../queue.ts";
import type { GatewayStateError } from "../state.ts";
import { backgroundWorkOf } from "../thread-projection.ts";
import type { HubBase } from "./context.ts";
import type { HubState } from "./hub-state.ts";
import type { KeptChoices } from "./kept-choices.ts";
import type { KeptQueues } from "./kept-queues.ts";
import { QUIET_WORK_READS } from "./limits.ts";
import { isLive, modeOf, type QuietWork, settleableShellOf, isCurrent } from "./model.ts";
import type { Publishing } from "./publish.ts";
import type { ThreadSources } from "./thread-sources.ts";

/**
 * What runs after every read (`publishAll`): each queue moves on and is kept, next-start choices
 * the agent now runs with are let go, threads whose work has gone quiet settle, and the shell and
 * threads are published. While a message the gateway accepted can still reach Mend, the hub is held
 * alive.
 */
export const makePublishAll = (
  h: HubBase & KeptQueues & KeptChoices & HubState & ThreadSources & Publishing,
) => {
  const {
    cells,
    hooks,
    conversations,
    extendSequences,
    hubScope,
    keepQueues,
    keeper,
    lifecycles,
    locked,
    nextModes,
    publishShell,
    publishThreads,
    queues,
    readItemsAfter,
    retain,
    shownSteersOf,
    sourceOf,
    steerWorkers,
    threadSources,
    threadState,
    choiceState,
  } = h;
  /**
   * Keeps each settle and snooze as it stands now: one a later turn or message ended is let go of
   * in the state file too, so it never comes back when that message leaves the queue's history.
   * Kept in memory until written, and tried again on the next read.
   */
  const settleLifecycles = Effect.suspend(() => {
    if (keeper === null || lifecycles.size === 0) return Effect.void;
    return Effect.forEach(
      Array.from(lifecycles),
      ([sessionId, kept]) => {
        const now = lifecycleOf(kept, {
          turns: conversations.get(sessionId)?.turns ?? [],
          steers: shownSteersOf(sessionId),
          pending: (queues.get(sessionId)?.entries ?? []).map((queued) => ({
            selection: queued.selection,
            state: Queueing.pendingStateOf(queued),
            requestedAt: queued.requestedAt,
          })),
        });
        if (sameLifecycle(kept, now)) return Effect.void;
        return threadState
          .setLifecycle(keeper.id, sessionId, isLifecycleEmpty(now) ? null : now)
          .pipe(
            Effect.tap(() =>
              Effect.sync(() => {
                if (isLifecycleEmpty(now)) lifecycles.delete(sessionId);
                else lifecycles.set(sessionId, now);
              }),
            ),
            Effect.catch((error) =>
              Effect.logWarning("t3 gateway could not let go of a settle or a snooze", {
                cause: error.message,
              }),
            ),
          );
      },
      { discard: true },
    );
  });
  const settleNext = <A>(
    what: string,
    chosen: Map<string, A>,
    runsWith: (agent: MendProcess, value: A) => boolean,
    letGo: (mendUserId: string, sessionId: string) => Effect.Effect<void, GatewayStateError>,
  ) =>
    Effect.suspend(() =>
      Effect.forEach(
        Array.from(chosen),
        ([sessionId, value]) => {
          const source = sourceOf(sessionId);
          const applied = source !== null && isLive(source.agent) && runsWith(source.agent, value);
          if (!applied || keeper === null) return Effect.void;
          return letGo(keeper.id, sessionId).pipe(
            Effect.tap(() => Effect.sync(() => chosen.delete(sessionId))),
            Effect.catch((error) =>
              Effect.logWarning(`t3 gateway could not let go of a next-start ${what}`, {
                cause: error.message,
              }),
            ),
          );
        },
        { discard: true },
      ),
    );
  const settleNextModes = settleNext(
    "mode",
    nextModes,
    (agent, mode) => modeOf(agent) === mode,
    (user, session) => choiceState.setNextMode(user, session, null),
  );
  /** Session id → its quiet work, for a thread the sweep would settle but for that work. */
  const quietWork = new Map<string, QuietWork>();
  /** Threads whose work Mend did not answer for: they wait for the sweep's timer to ask again. */
  const quietWorkUnread = new Set<string>();
  /**
   * Settles each quiet thread whose work is read and done; a thread whose work is not read yet
   * waits for `readQuietWork`, which this starts.
   */
  const autoSettle: Effect.Effect<boolean> = Effect.gen(function* () {
    if (keeper === null) return false;
    const now = yield* DateTime.nowAsDate;
    let settled = false;
    let unread = false;
    for (const source of threadSources()) {
      const sessionId = source.session.id;
      const shell = settleableShellOf(source, now.getTime());
      if (shell === null) continue;
      const work = quietWork.get(sessionId);
      // No process has run for a waiting import. Its transcript cannot hold a live task.
      if (source.importedHistory === undefined && (work === undefined || !isCurrent(work, shell))) {
        unread ||= !quietWorkUnread.has(sessionId);
        continue;
      }
      const settledAt = autoSettledAt(
        {
          ...shell,
          pendingBackgroundTasks: [
            ...(shell.pendingBackgroundTasks ?? []),
            ...(work === undefined ? [] : backgroundWorkOf(source, Array.from(work.open.values()))),
          ],
        },
        now.getTime(),
      );
      if (settledAt === null) continue;
      const result = changeLifecycle(source, { kind: "auto-settle", settledAt }, now);
      if (result._tag === "Refused") continue;
      const kept = yield* threadState.setLifecycle(keeper.id, sessionId, result.lifecycle).pipe(
        Effect.as(true),
        Effect.catch((error) =>
          Effect.logWarning("t3 gateway could not keep a thread it settled on its own", {
            cause: error.message,
          }).pipe(Effect.as(false)),
        ),
      );
      if (!kept) continue;
      lifecycles.set(sessionId, result.lifecycle);
      quietWork.delete(sessionId);
      settled = true;
    }
    if (unread && !cells.readingQuietWork) {
      yield* Effect.forkIn(
        readQuietWork({ onTimer: false }).pipe(
          logFailure("t3 gateway's read of quiet threads failed"),
        ),
        hubScope,
      );
    }
    return settled;
  });
  /**
   * What `readQuietWork` reads, each from its cursor: a thread never read or read before its
   * latest turn, and, on the timer, one whose work was still in progress.
   */
  const quietWorkDue = (nowMs: number, onTimer: boolean) => {
    if (onTimer) quietWorkUnread.clear();
    const due: Array<{ readonly sessionId: string; readonly after: number }> = [];
    const settleable = new Set<string>();
    for (const source of threadSources()) {
      if (source.importedHistory !== undefined) continue;
      const sessionId = source.session.id;
      const shell = settleableShellOf(source, nowMs);
      if (shell === null) continue;
      settleable.add(sessionId);
      const work = quietWork.get(sessionId);
      if (work === undefined) {
        if (!quietWorkUnread.has(sessionId)) due.push({ sessionId, after: 0 });
      } else if (!isCurrent(work, shell) || (onTimer && work.open.size > 0)) {
        due.push({ sessionId, after: work.cursor });
      }
    }
    if (onTimer) {
      for (const sessionId of quietWork.keys()) {
        if (!settleable.has(sessionId)) quietWork.delete(sessionId);
      }
    }
    return due;
  };
  /**
   * Reads the quiet threads' work from Mend and settles each whose work is done, round after
   * round while a thread came due during the last.
   */
  const readQuietWork = (options: { readonly onTimer: boolean }): Effect.Effect<void> => {
    const round = (onTimer: boolean): Effect.Effect<void> =>
      Effect.gen(function* () {
        const readAt = yield* Clock.currentTimeMillis;
        const due = yield* locked(Effect.sync(() => quietWorkDue(readAt, onTimer)));
        if (due.length === 0 && !onTimer) return;
        const reads = yield* Effect.forEach(
          due,
          ({ sessionId, after }) =>
            readItemsAfter(sessionId, after).pipe(
              Effect.map((items) => ({ sessionId, after, items })),
              Effect.catch((error) =>
                Effect.logWarning("t3 gateway could not read a quiet thread's work", {
                  sessionId,
                  cause: error.message,
                }).pipe(Effect.as({ sessionId, after, items: null })),
              ),
            ),
          { concurrency: QUIET_WORK_READS },
        );
        yield* locked(
          Effect.gen(function* () {
            for (const { sessionId, after, items } of reads) {
              if (items === null) {
                quietWorkUnread.add(sessionId);
                continue;
              }
              const work: QuietWork | undefined =
                after === 0
                  ? { cursor: 0, open: new Map<string, MendItem>(), readAt }
                  : quietWork.get(sessionId);
              if (work === undefined) continue;
              for (const item of items.toSorted((left, right) => left.seq - right.seq)) {
                work.cursor = Math.max(work.cursor, item.seq);
                if (item.status === "in-progress") work.open.set(item.id, item);
                else work.open.delete(item.id);
              }
              work.readAt = readAt;
              quietWork.set(sessionId, work);
            }
            if (yield* autoSettle) yield* publishAll;
          }),
        );
        if (due.length > 0) yield* round(false);
      });
    return Effect.suspend(() => {
      if (cells.readingQuietWork) return Effect.void;
      cells.readingQuietWork = true;
      return round(options.onTimer).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            cells.readingQuietWork = false;
          }),
        ),
      );
    });
  };
  const holdWhileBusy = Effect.suspend(() => {
    const now = !cells.dead && (steerWorkers.size > 0 || Queueing.anyProgress(queues.values()));
    if (now === cells.busy) return Effect.void;
    cells.busy = now;
    return retain(now);
  });
  const publishAll = Effect.suspend(() => hooks.settleQueues).pipe(
    Effect.andThen(settleNextModes),
    Effect.andThen(settleLifecycles),
    Effect.andThen(autoSettle),
    Effect.andThen(keepQueues),
    Effect.andThen(publishShell),
    Effect.andThen(publishThreads),
    Effect.andThen(extendSequences),
    Effect.andThen(holdWhileBusy),
  );
  return { publishAll, readQuietWork };
};

export type PublishAll = ReturnType<typeof makePublishAll>;
