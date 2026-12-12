import type { McpAppRef } from "@mend/domain/workbench";
import { logFailure } from "@mend/telemetry";
import * as Effect from "effect/Effect";

import type { MendActiveSession, MendWorkspaceRetirement } from "../mend-workbench.ts";
import { readsWaiting, readsRetirement } from "../notices.ts";
import type { HubBase } from "./context.ts";
import type { HubState } from "./hub-state.ts";
import type { KeptQueues } from "./kept-queues.ts";
import type { Conversation } from "./model.ts";
import type { PublishAll } from "./publish-all.ts";
import { optionalRead } from "./refusals.ts";
import type { ThreadSources } from "./thread-sources.ts";

/**
 * Reading a conversation from Mend: its turns, requests and items, its native history and MCP app
 * references, its waiting line, and the live sessions and retirements.
 */
export const makeConversationReads = (
  h: HubBase & KeptQueues & HubState & ThreadSources & PublishAll,
) => {
  const {
    cells,
    appReferences,
    asPerson,
    hubScope,
    isKnownThread,
    locked,
    mend,
    nativeHistories,
    planCursors,
    publishAll,
    readItemsAfter,
    rememberPlanItems,
    retirements,
    watches,
  } = h;
  /**
   * What holds the session's next turn; read only while `readsWaiting` (someone live in its
   * executor, control shared), null otherwise without asking Mend.
   */
  const readWait = (sessionId: string, facts: ReadonlyMap<string, MendActiveSession>) =>
    readsWaiting(facts.get(sessionId))
      ? optionalRead(asPerson((token) => mend.conversationWait(token, sessionId)))
      : Effect.succeed(null);
  const readNativeHistory = (sessionId: string, generation: number) =>
    asPerson((token) => mend.nativeHistory(token, sessionId)).pipe(
      Effect.catchTag("MendNotFound", () => Effect.succeed(null)),
      Effect.flatMap((view) =>
        locked(
          Effect.gen(function* () {
            const previous = nativeHistories.get(sessionId);
            if (previous !== undefined && previous.readGeneration > generation) return;
            nativeHistories.set(sessionId, { readGeneration: generation, view });
            yield* publishAll;
          }),
        ),
      ),
      Effect.catch((error) =>
        Effect.logWarning("t3 gateway could not read native-history evidence", {
          cause: error.message,
        }),
      ),
    );
  // App captures can arrive without a new item sequence. Read them after applying the
  // conversation, so optional app I/O cannot delay reconciliation of steering receipts.
  const readMcpAppRefs = (sessionId: string) =>
    Effect.suspend(() => {
      const generation = ++cells.appReadGeneration;
      return asPerson((token) => mend.listMcpApps(token, sessionId)).pipe(
        Effect.map((refs): ReadonlyArray<McpAppRef> | null => refs),
        // Mend's answer that there are none (refused, or the session is gone) clears them.
        Effect.catchTag("McpAppError", () => Effect.succeed([])),
        Effect.catchTag("MendNotFound", () => Effect.succeed([])),
        // Mend not answering says nothing about the captures: those held stay, and the next
        // read (a pointer, a reconnect's full read) takes them again.
        Effect.catchTag("MendUnavailable", (error) =>
          Effect.logWarning("t3 gateway could not read a session's MCP app captures", {
            sessionId,
            cause: error.message,
          }).pipe(Effect.as(null)),
        ),
        Effect.flatMap((refs) =>
          refs === null
            ? Effect.void
            : locked(
                Effect.gen(function* () {
                  if (
                    !isKnownThread(sessionId) ||
                    (appReferences.get(sessionId)?.generation ?? 0) > generation
                  )
                    return;
                  const previous = appReferences.get(sessionId);
                  appReferences.set(sessionId, { generation, refs });
                  if (JSON.stringify(previous?.refs ?? []) !== JSON.stringify(refs))
                    yield* publishAll;
                }),
              ),
        ),
      );
    });
  const readConversation = (
    sessionId: string,
    facts: ReadonlyMap<string, MendActiveSession>,
    reason: "refresh" | "open-import" = "refresh",
  ) =>
    Effect.suspend(() => {
      const generation = ++cells.readGeneration;
      const read = Effect.all(
        {
          turns: asPerson((token) => mend.listTurns(token, sessionId)),
          requests: asPerson((token) => mend.listRequests(token, sessionId)),
          wait: readWait(sessionId, facts),
          // A summarized import has no native proposal. The opening view reads its own items.
          planRead:
            reason === "open-import"
              ? Effect.void
              : readItemsAfter(sessionId, planCursors.get(sessionId) ?? 0).pipe(
                  Effect.tap((items) => Effect.sync(() => rememberPlanItems(sessionId, items))),
                  Effect.catch(() => Effect.succeed([])),
                ),
        },
        { concurrency: 3 },
      ).pipe(
        Effect.map((conversation): Conversation | null => ({
          ...conversation,
          readGeneration: generation,
        })),
        Effect.catchTag("MendNotFound", () => Effect.succeed(null)),
      );
      const history = readNativeHistory(sessionId, generation).pipe(
        logFailure("t3 gateway could not read a session's native history", { sessionId }),
      );
      // The first follow-up can arrive before any view. Include the native position in that send.
      return Effect.all(
        [
          read,
          reason === "open-import" ? history : Effect.forkIn(history, hubScope).pipe(Effect.asVoid),
        ],
        { concurrency: 2 },
      ).pipe(Effect.map(([conversation]) => conversation));
    });
  const readConversations = (
    sessionIds: ReadonlyArray<string>,
    facts: ReadonlyMap<string, MendActiveSession>,
  ) =>
    Effect.forEach(
      sessionIds,
      (sessionId) =>
        readConversation(sessionId, facts).pipe(
          Effect.map((conversation) => [sessionId, conversation] as const),
        ),
      { concurrency: 4 },
    );
  /**
   * Each live session's row (`GET /api/sessions`): who is live in its executor, whether control
   * is shared, whether its executor waits to be replaced. Null when Mend did not say.
   */
  const readActive = optionalRead(asPerson((token) => mend.listActiveSessions(token))).pipe(
    Effect.map((sessions) =>
      sessions === null ? null : new Map(sessions.map((session) => [session.id, session] as const)),
    ),
  );
  /**
   * The retirement of each watched thread among `sessionIds`: read only where its row says one is
   * under way (`readsRetirement`), null elsewhere without asking Mend; undefined where Mend did
   * not say.
   */
  const readRetirements = (
    sessionIds: ReadonlyArray<string>,
    facts: ReadonlyMap<string, MendActiveSession>,
  ) =>
    Effect.forEach(
      sessionIds.filter((sessionId) => watches.has(sessionId)),
      (sessionId) =>
        (readsRetirement(facts.get(sessionId))
          ? asPerson((token) => mend.workspaceRetirement(token, sessionId)).pipe(
              Effect.map((retirement): MendWorkspaceRetirement | null | undefined => retirement),
              Effect.catchTag("MendNotFound", () => Effect.succeed(null)),
              Effect.catchTag("MendUnavailable", () => Effect.succeed(undefined)),
            )
          : Effect.succeed(null)
        ).pipe(Effect.map((retirement) => [sessionId, retirement] as const)),
      { concurrency: 4 },
    );
  const applyRetirements = (
    read: ReadonlyArray<readonly [string, MendWorkspaceRetirement | null | undefined]>,
  ) => {
    for (const [sessionId, retirement] of read) {
      if (retirement !== undefined) retirements.set(sessionId, retirement);
    }
    for (const sessionId of retirements.keys()) {
      if (!watches.has(sessionId)) retirements.delete(sessionId);
    }
  };
  return {
    applyRetirements,
    readActive,
    readConversation,
    readConversations,
    readMcpAppRefs,
    readNativeHistory,
    readRetirements,
    readWait,
  };
};

export type ConversationReads = ReturnType<typeof makeConversationReads>;
