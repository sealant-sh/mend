import type { McpAppRef, SessionHistoryView } from "@mend/domain/workbench";
import type { OrchestrationV2ThreadShell } from "@mend/t3-contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Semaphore from "effect/Semaphore";

import { makeFanout } from "../fanout.ts";
import { MendDeviceRefused } from "../mend-client.ts";
import type { MendTurn } from "../mend-workbench.ts";
import type { MendSession, MendWorkspaceRetirement, MendItem } from "../mend-workbench.ts";
import type { KeptSettings } from "../model-preferences.ts";
import { makeProjectReadOrder } from "../project-read-order.ts";
import * as Queueing from "../queue.ts";
import {
  type SequenceBlock,
  makeSequencer,
  makeReplayLog,
  SHELL_REPLAY_LIMITS,
} from "../replay.ts";
import { makeWorktreeSetups } from "../worktree-setup.ts";
import type { ShellDelta, ArchivedShellDelta, ThreadChange } from "./api.ts";
import type { HubBase } from "./context.ts";
import type { KeptQueues } from "./kept-queues.ts";
import type { KeptThreads } from "./kept-threads.ts";
import { SEQUENCE_BLOCK, ITEM_PAGE } from "./limits.ts";
import {
  type ProjectEntry,
  type Conversation,
  keepObservedReceipts,
  cancelOpenTurn,
  type Watch,
} from "./model.ts";
import { toolPreview } from "./tool-previews.ts";

/**
 * The state every part of the hub shares: the projects and conversations as last read, the hub's
 * sequences and replay log, the fanouts its subscribers listen on, the lock every read and
 * publication runs under, Mend read as the person (`asPerson`), the worktree setups under way, and
 * the refreshes waiting to run.
 */
export const makeHubState = (h: HubBase & KeptThreads & KeptQueues) =>
  Effect.gen(function* () {
    const { cells, input, hubScope, mend, queues, sessionIdOf, tokens, queueState } = h;
    const projects = new Map<string, ProjectEntry>();
    /** Admitted launches awaiting Mend's create response. Only the sidebar projects these. */
    const provisionalThreads = new Map<string, OrchestrationV2ThreadShell>();
    const launchReadiness = new Map<string, Deferred.Deferred<void>>();
    /**
     * A shell row makes v0.1.2 cold-open its HTTP snapshot. A missing snapshot permanently parks
     * its transcript subscription, so wait for adoption (or refusal) before resolving the alias.
     * Never hold the hub lock while waiting: adoption needs it to publish the real thread.
     */
    const readableSessionId = (threadId: string) =>
      Effect.gen(function* () {
        const ready = launchReadiness.get(threadId);
        if (ready !== undefined) yield* Deferred.await(ready);
        return sessionIdOf(threadId);
      });
    /** Projects removed from here: a read that began before the removal never brings one back. */
    const projectReadOrder = makeProjectReadOrder();
    const conversations = new Map<string, Conversation>();
    const appReferences = new Map<
      string,
      { readonly generation: number; readonly refs: ReadonlyArray<McpAppRef> }
    >();
    const nativeHistories = new Map<
      string,
      { readonly readGeneration: number; readonly view: SessionHistoryView | null }
    >();
    /**
     * Session id → the turns Mend answered `POST /turns` with that no read of Mend has shown yet. A
     * read that started before Mend took the turn can land after it was adopted; applied as it is,
     * it would drop the turn, and the queue would send the next message while this one runs.
     */
    const adoptedTurns = new Map<string, Map<string, MendTurn>>();
    /** A conversation as read, with the adopted turns it does not show yet; one it shows is let go. */
    const withAdopted = (
      sessionId: string,
      conversation: Conversation,
      previous = conversations.get(sessionId),
    ): Conversation => {
      conversation =
        previous !== undefined && previous.readGeneration > conversation.readGeneration
          ? previous
          : keepObservedReceipts(previous, conversation);
      const adopted = adoptedTurns.get(sessionId);
      const missing: Array<MendTurn> = [];
      if (adopted !== undefined) {
        for (const [turnId, turn] of adopted) {
          if (conversation.turns.some((known) => known.id === turnId)) adopted.delete(turnId);
          else missing.push(turn);
        }
      }
      if (adopted?.size === 0) adoptedTurns.delete(sessionId);
      const complete =
        missing.length === 0
          ? conversation
          : { ...conversation, turns: [...conversation.turns, ...missing] };
      for (const project of projects.values()) {
        const session = project.sessions.find((candidate) => candidate.id === sessionId);
        if (session?.status === "stopped") {
          return {
            ...complete,
            turns: complete.turns.map((turn) => cancelOpenTurn(turn, session.updatedAt)),
          };
        }
      }
      return complete;
    };
    /**
     * An observed Stop ends only messages already on their way. Future queued words and their
     * explicit hold stay as they were; a later follow-up can relaunch the session normally.
     * Compare the row before applying it so repeated reads of the old stopped row cannot cancel
     * the relaunch we have just requested.
     */
    const sessionStopped = (session: MendSession, previous: MendSession | undefined) => {
      if (session.status !== "stopped") return false;
      const conversation = conversations.get(session.id);
      if (conversation !== undefined)
        conversations.set(session.id, withAdopted(session.id, conversation));
      if (previous?.updatedAt === session.updatedAt) return false;
      const queue = queues.get(session.id);
      if (queue === undefined) return false;
      const preparing = queue.preparation?.status === "running";
      Queueing.sessionStopped(queue, session.updatedAt);
      return preparing && queue.preparation?.status === "cancelled";
    };
    /**
     * Session id → its executor's retirement (decision 14), read only for watched threads whose
     * row says one is under way: only the full thread has a place to say it.
     */
    const retirements = new Map<string, MendWorkspaceRetirement | null>();
    /**
     * The hub's sequences come in blocks reserved from the state file (`reserveSequences`): one
     * high-water mark for the whole gateway, seeded from the clock, so no hub ever stamps a
     * sequence a client was given by another (an earlier hub of this person's, another person's,
     * or a gateway before replay, which counted from 0). A resume is answered by replay only after
     * a sequence in one of this hub's blocks. Without a reservation, nothing is replayed.
     */
    const reserveBlock = (from: number) =>
      queueState.reserveSequences(from, SEQUENCE_BLOCK).pipe(
        Effect.map((start): SequenceBlock => ({ start, end: start + SEQUENCE_BLOCK })),
        Effect.catch((error) =>
          Effect.logError("t3 gateway could not reserve sequences", {
            cause: error.message,
          }).pipe(Effect.as(null)),
        ),
      );
    const sequencer = makeSequencer(input.viewer === null ? null : yield* reserveBlock(0));
    cells.sequence = sequencer.current();
    /** The next sequence: the next in this block, or the first of the next one. */
    const nextSequence = (): number => {
      cells.sequence = sequencer.next();
      return cells.sequence;
    };
    /** Reserves the next block once half of this one is used, and says when it could not. */
    const extendSequences = Effect.suspend(() => {
      if (sequencer.overran()) {
        return Effect.logError(
          "t3 gateway ran out of reserved sequences: resumes get a snapshot until the hub restarts",
        );
      }
      const from = sequencer.wants();
      if (from === null) return Effect.void;
      return reserveBlock(from).pipe(
        Effect.tap((block) =>
          Effect.sync(() => {
            if (block !== null) sequencer.add(block);
          }),
        ),
        Effect.asVoid,
      );
    });
    const shellLog = makeReplayLog<ShellDelta>(SHELL_REPLAY_LIMITS, cells.sequence);
    const archivedChanges = makeFanout<ArchivedShellDelta>();
    const providerSignals = makeFanout<"accounts" | "skills" | "models">();
    const settingsChanges = makeFanout<KeptSettings>();
    const shellChanges = makeFanout<ShellDelta>();
    const watches = new Map<string, Watch>();
    const threadChanges = makeFanout<{
      readonly threadId: string;
      readonly change: ThreadChange;
    }>();
    /** Every read of state and every publication happens under it, in order. */
    const lock = Semaphore.makeUnsafe(1);
    const locked = lock.withPermits(1);
    /** Calls Mend with one of the person's tokens, and with another when Mend refuses it. */
    const asPerson = <A, E>(
      call: (token: string) => Effect.Effect<A, E | MendDeviceRefused>,
    ): Effect.Effect<A, E | MendDeviceRefused> =>
      Effect.suspend(() => {
        const token = tokens.current();
        if (token === null) {
          return Effect.fail(new MendDeviceRefused({ operation: "every paired device" }));
        }
        // The gate refused the token on a 401; another of the person's devices may still read.
        return call(token).pipe(
          Effect.catch((error) =>
            error instanceof MendDeviceRefused && tokens.current() !== null
              ? asPerson(call)
              : Effect.fail(error),
          ),
        );
      });
    /** Every item whose change-feed cursor is past `after`, page by page. */
    const readItemsAfter = (sessionId: string, after: number) =>
      Effect.gen(function* () {
        const read: Array<MendItem> = [];
        let cursor = after;
        for (;;) {
          const page = yield* asPerson((token) =>
            mend.listItems(token, sessionId, cursor, ITEM_PAGE),
          );
          for (const item of page) read.push(toolPreview(item));
          if (page.length < ITEM_PAGE) return read;
          cursor = page.reduce((highest, item) => Math.max(highest, item.seq), cursor);
        }
      }).pipe(
        Effect.catchTag(
          "MendNotFound",
          (): Effect.Effect<ReadonlyArray<MendItem>> => Effect.succeed([]),
        ),
      );
    const setups = makeWorktreeSetups(hubScope);
    /** Pending refreshes, each queued once: a burst of pointers for one key is one read. */
    const pendingKeys = new Set<string>();
    const keys = yield* Queue.unbounded<string>();
    // Conversation reads have their own serial lane. Project reads can take seconds; output
    // never waits behind them, and two reads of the same conversation still run in order.
    const conversationKeys = yield* Queue.unbounded<string>();
    const requestRefresh = (key: string) =>
      Effect.suspend(() => {
        if (pendingKeys.has(key)) return Effect.void;
        pendingKeys.add(key);
        return Queue.offer(key.startsWith("conversation:") ? conversationKeys : keys, key).pipe(
          Effect.asVoid,
        );
      });
    return {
      adoptedTurns,
      appReferences,
      archivedChanges,
      asPerson,
      conversationKeys,
      conversations,
      extendSequences,
      keys,
      launchReadiness,
      locked,
      nativeHistories,
      nextSequence,
      pendingKeys,
      projectReadOrder,
      projects,
      providerSignals,
      provisionalThreads,
      readItemsAfter,
      readableSessionId,
      requestRefresh,
      retirements,
      sequencer,
      sessionStopped,
      settingsChanges,
      setups,
      shellChanges,
      shellLog,
      threadChanges,
      watches,
      withAdopted,
    };
  });

export type HubState = Effect.Success<ReturnType<typeof makeHubState>>;
