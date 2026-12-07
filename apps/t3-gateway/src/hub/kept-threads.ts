import * as Effect from "effect/Effect";

import type { TurnIds, LaunchedThread } from "../state.ts";
import type { HubBase } from "./context.ts";

/**
 * The person's threads as the state file kept them: the t3code ids of the turns the gateway sent,
 * the threads their clients launched, the removals Mend has not finished, and the launches no read
 * has shown yet.
 */
export const makeKeptThreads = (h: HubBase) =>
  Effect.gen(function* () {
    const { launcher, threadState } = h;
    /**
     * Session id → when the latest project read applied with it began (`ProjectReadOrder`'s
     * tick): the read that carries whether its agent is live, which a retry waits for.
     */
    const evidence = new Map<string, number>();
    const sawSession = (sessionId: string, started: number) =>
      evidence.set(sessionId, Math.max(evidence.get(sessionId) ?? 0, started));
    /** Mend session id → the t3code ids of the turns the gateway sent (the id map). */
    const turnIds = new Map<
      string,
      { readonly runIds: Map<string, string>; readonly messageIds: Map<string, string> }
    >();
    const rememberIds = (ids: TurnIds) => {
      const known = turnIds.get(ids.sessionId) ?? { runIds: new Map(), messageIds: new Map() };
      known.runIds.set(ids.turnId, ids.runId);
      known.messageIds.set(ids.turnId, ids.messageId);
      turnIds.set(ids.sessionId, known);
    };
    for (const ids of yield* threadState
      .listTurnIds()
      .pipe(
        Effect.catch((error) =>
          Effect.logError("t3 gateway could not read its id map", { cause: error.message }).pipe(
            Effect.as<ReadonlyArray<TurnIds>>([]),
          ),
        ),
      )) {
      rememberIds(ids);
    }
    /**
     * Session id → the thread a t3code client launched as it, and the client's thread id → its
     * session: a launched thread keeps the id its client gave it (`thread_ids`).
     */
    const launched = new Map<string, LaunchedThread>();
    const sessionOfThread = new Map<string, string>();
    const rememberThread = (thread: LaunchedThread) => {
      launched.set(thread.sessionId, thread);
      sessionOfThread.set(thread.threadId, thread.sessionId);
    };
    for (const thread of yield* (
      launcher === null
        ? Effect.succeed<ReadonlyArray<LaunchedThread>>([])
        : threadState.listThreads(launcher)
    ).pipe(
      Effect.catch((error) =>
        Effect.logError("t3 gateway could not read its thread map", {
          cause: error.message,
        }).pipe(Effect.as<ReadonlyArray<LaunchedThread>>([])),
      ),
    )) {
      rememberThread(thread);
    }
    /** A t3code thread id as the Mend session it is. */
    const sessionIdOf = (threadId: string): string => sessionOfThread.get(threadId) ?? threadId;
    /**
     * Sessions deleted through the gateway that Mend keeps until their workspace has stopped
     * (`RemovalReport.leftover`): hidden at once, as t3code's client already dropped them, and kept
     * in the state file so a restart does not bring them back.
     */
    const removing = new Set<string>(
      launcher === null
        ? []
        : yield* threadState.listRemovals(launcher).pipe(
            Effect.catch((error) =>
              Effect.logError("t3 gateway could not read its pending removals", {
                cause: error.message,
              }).pipe(Effect.as<ReadonlyArray<string>>([])),
            ),
          ),
    );
    /** Forgets the removals Mend has finished: it no longer lists the session. */
    const removed = (sessionIds: ReadonlyArray<string>) =>
      launcher === null
        ? Effect.void
        : Effect.forEach(
            sessionIds,
            (sessionId) =>
              threadState.dropRemoval(launcher, sessionId).pipe(
                Effect.catch((error) =>
                  Effect.logWarning("t3 gateway could not forget a finished removal", {
                    cause: error.message,
                  }),
                ),
              ),
            { discard: true },
          );
    /**
     * Sessions just created for a launch that no project read has shown yet: hidden, and their
     * queue left alone, until one does, so the client never sees the thread without its message
     * and the message is never failed as "gone" for a session not read yet.
     */
    const opening = new Set<string>();
    /** A launched session a project read showed: it is a thread from here. */
    const seen = (sessionIds: Iterable<string>) => {
      for (const sessionId of sessionIds) opening.delete(sessionId);
    };
    return {
      evidence,
      launched,
      opening,
      rememberIds,
      rememberThread,
      removed,
      removing,
      sawSession,
      seen,
      sessionIdOf,
      sessionOfThread,
      turnIds,
    };
  });

export type KeptThreads = Effect.Success<ReturnType<typeof makeKeptThreads>>;
