import { AgentTurn as CoreAgentTurn } from "@mend/domain/workbench";
import { ThreadId, RunId } from "@mend/t3-contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { lifecycleOf } from "../lifecycle.ts";
import { MendTurn } from "../mend-workbench.ts";
import type { MendItem } from "../mend-workbench.ts";
import { threadNoticesOf } from "../notices.ts";
import { planIdOf } from "../planning.ts";
import * as Queueing from "../queue.ts";
import {
  type ThreadSource,
  isProjectable,
  launchingAgentOf,
  type TurnCheckpoint,
} from "../shell.ts";
import * as Steering from "../steering.ts";
import {
  type checkpointFileOf,
  turnSlicesOf,
  sliceKey,
  isSharedChain,
} from "../turn-checkpoints.ts";
import type { HubBase } from "./context.ts";
import type { HubState } from "./hub-state.ts";
import type { KeptChoices } from "./kept-choices.ts";
import type { KeptQueues } from "./kept-queues.ts";
import type { KeptThreads } from "./kept-threads.ts";
import { SLICE_FILES_KEPT } from "./limits.ts";
import {
  projectableSessionIds,
  EMPTY_CONVERSATION,
  modeOf,
  NO_IDS,
  NO_TURN_CHECKPOINTS,
} from "./model.ts";
import { refused } from "./refusals.ts";

/**
 * Each thread as its sources say it is (`ThreadSource`, `shell.ts`), built from the projects,
 * conversations and kept choices, with the turn checkpoints of a watched thread.
 */
export const makeThreadSources = (
  h: HubBase & KeptThreads & KeptQueues & KeptChoices & HubState,
) => {
  const {
    cells,
    input,
    appReferences,
    archived,
    conversations,
    imagesOfIds,
    imagesOfMessage,
    launched,
    lifecycles,
    locked,
    messageContexts,
    nativeHistories,
    nextEfforts,
    nextModels,
    nextModes,
    nextSpeeds,
    opening,
    planItems,
    planning,
    planningOf,
    projects,
    pullRequestLinks,
    queues,
    removing,
    retirements,
    sendFeedback,
    sentSteers,
    turnIds,
    visited,
    watches,
  } = h;
  /** Account id → name: the person who paired, and everyone live anywhere they can see. */
  const knownNames = (): ReadonlyMap<string, string> => {
    const names = new Map<string, string>();
    for (const session of cells.active.values()) {
      for (const person of session.livePeople ?? []) names.set(person.accountId, person.name);
    }
    if (input.viewer !== null) names.set(input.viewer.id, input.viewer.name);
    return names;
  };
  const isKnownThread = (sessionId: string): boolean => {
    for (const entry of projects.values()) {
      if (projectableSessionIds(entry, launched).includes(sessionId)) return true;
    }
    return false;
  };
  const implementationRefsOf = (sessionId: string) =>
    new Map(
      Array.from(planning.values())
        .flatMap((value) => value.implementations)
        .flatMap((ref) => {
          if (
            ref.targetSessionId !== sessionId ||
            removing.has(ref.source.sessionId) ||
            !isKnownThread(ref.source.sessionId)
          )
            return [];
          return [
            [
              ref.runId,
              {
                threadId: ThreadId.make(
                  launched.get(ref.source.sessionId)?.threadId ?? ref.source.sessionId,
                ),
                planId: planIdOf(ref.source.itemId),
              },
            ] as const,
          ];
        }),
    );
  const threadSources = (onlySessionId?: string): ReadonlyArray<ThreadSource> => {
    const capturedApps = new Map(
      Array.from(appReferences.values()).flatMap((read) =>
        read.refs.map((app) => [app.itemId, app] as const),
      ),
    );
    const sources: Array<ThreadSource> = [];
    const names = knownNames();
    for (const entry of projects.values()) {
      for (const session of entry.sessions) {
        if (onlySessionId !== undefined && session.id !== onlySessionId) continue;
        if (removing.has(session.id) || opening.has(session.id)) continue;
        const annotation = entry.annotations.get(session.id);
        const thread = launched.get(session.id);
        const current = annotation?.currentAgent ?? null;
        if (!isProjectable(session, current, thread !== undefined)) continue;
        const agent = current ?? launchingAgentOf(session, thread?.options ?? {});
        const conversation = conversations.get(session.id) ?? EMPTY_CONVERSATION;
        const nativeHistory = nativeHistories.get(session.id)?.view ?? null;
        const byId =
          nativeHistory?.turns === undefined
            ? undefined
            : new Map(conversation.turns.map((turn) => [turn.id, turn]));
        const queue = queues.get(session.id);
        const steers = shownSteersOf(session.id);
        const coherentTurns =
          nativeHistory?.turns === undefined
            ? conversation.turns
            : nativeHistory.turns.map((turn) => ({
                ...byId?.get(turn.id),
                ...Schema.decodeUnknownSync(MendTurn)(
                  Schema.encodeSync(Schema.toCodecJson(CoreAgentTurn))(turn),
                ),
              }));
        const withdrawn = Steering.withdrawnTurnIds(coherentTurns, steers);
        const turns =
          withdrawn.size === 0
            ? coherentTurns
            : coherentTurns.filter((turn) => !withdrawn.has(turn.id));
        const kept = idsWithDestinations(session.id, turns, queue?.steers ?? []);
        // A message being sent whose turn a read already shows, before Mend's answer names it, is
        // that turn under the message's own ids, never drawn beside it (SLNT-1668).
        const awaiting = new Map<Queueing.QueueEntry, MendTurn>();
        for (const queued of queue?.entries ?? []) {
          const turn = Queueing.turnAwaitingAnswer(
            queued,
            turns,
            (turnId) =>
              kept.messageIds.has(turnId) ||
              Array.from(awaiting.values()).some((taken) => taken.id === turnId),
          );
          if (turn !== null) awaiting.set(queued, turn);
        }
        const ids =
          awaiting.size === 0
            ? kept
            : {
                runIds: new Map([
                  ...kept.runIds,
                  ...Array.from(awaiting, ([queued, turn]) => [turn.id, queued.runId] as const),
                ]),
                messageIds: new Map([
                  ...kept.messageIds,
                  ...Array.from(awaiting, ([queued, turn]) => [turn.id, queued.messageId] as const),
                ]),
              };
        const pending: Array<ThreadSource["pending"][number]> = (queue?.entries ?? []).flatMap(
          (queued) =>
            awaiting.has(queued)
              ? []
              : [
                  {
                    runId: queued.runId,
                    messageId: queued.messageId,
                    text: queued.text,
                    context: queued.context,
                    selection: queued.selection,
                    images: imagesOfIds(queued.imageIds),
                    requestedAt: queued.requestedAt,
                    state: Queueing.pendingStateOf(queued),
                    error: queued.error,
                    workspacePreparation: queued.workspacePreparation,
                    preparationFailed: queued.preparationFailed,
                  },
                ],
        );
        for (const feedback of sendFeedback.values()) {
          if (feedback.sessionId === session.id) pending.push(feedback.pending);
        }
        for (const record of queue?.steers ?? []) {
          if (!Steering.awaitsQueuedTurn(record, turns)) continue;
          pending.push({
            runId: record.runId,
            messageId: record.messageId,
            text: record.text,
            context: record.context,
            images: imagesOfIds(record.imageIds),
            requestedAt: record.requestedAt,
            selection: record.selection ?? null,
            state: turns.some((turn) => turn.status === "running") ? "queued" : "starting",
            error: null,
            workspacePreparation: null,
            preparationFailed: false,
          });
        }
        sources.push({
          localWorktreeId: entry.localWorktree?.id ?? null,
          mcpAppRefs: capturedApps,
          threadId: ThreadId.make(thread?.threadId ?? session.id),
          project: entry.project,
          session,
          agent,
          nativeHistory,
          mergeBackIds: new Map(
            (nativeHistory?.mergeBack ?? []).map((transfer) => [
              transfer.id,
              {
                threadId: ThreadId.make(
                  launched.get(transfer.sourceSessionId)?.threadId ?? transfer.sourceSessionId,
                ),
                runId: RunId.make(
                  turnIds.get(transfer.sourceSessionId)?.runIds.get(transfer.sourceTurnId) ??
                    transfer.sourceTurnId,
                ),
              },
            ]),
          ),
          historyThreadIds:
            nativeHistory?.fork === undefined || nativeHistory.fork === null
              ? null
              : {
                  source: ThreadId.make(
                    launched.get(nativeHistory.fork.provenance.sourceSessionId)?.threadId ??
                      nativeHistory.fork.provenance.sourceSessionId,
                  ),
                  root: ThreadId.make(
                    launched.get(nativeHistory.fork.provenance.rootSessionId)?.threadId ??
                      nativeHistory.fork.provenance.rootSessionId,
                  ),
                  ...(nativeHistory.fork.provenance.sourceTurnId === null
                    ? {}
                    : {
                        sourceRun: RunId.make(
                          turnIds
                            .get(nativeHistory.fork.provenance.sourceSessionId)
                            ?.runIds.get(nativeHistory.fork.provenance.sourceTurnId) ??
                            nativeHistory.fork.provenance.sourceTurnId,
                        ),
                      }),
                },
          planning: planningOf(session.id),
          messageContexts: messageContexts.get(session.id) ?? [],
          planItems: Array.from(planItems.get(session.id)?.values() ?? []),
          sourcePlanRefs: implementationRefsOf(session.id),
          changeId: annotation?.changeId ?? null,
          pullRequests: pullRequestLinks.get(session.id) ?? [],
          turns,
          importedHistory:
            conversation === EMPTY_CONVERSATION && turns.length === 0
              ? annotation?.importedHistory
              : undefined,
          requests: conversation.requests,
          runIds: ids.runIds,
          messageIds: ids.messageIds,
          imagesOf: imagesOfMessage,
          archivedAt: archived.get(session.id) ?? null,
          lifecycle: lifecycleOf(lifecycles.get(session.id), {
            turns,
            steers,
            pending,
          }),
          lastVisitedAt: visited.get(session.id) ?? null,
          nextMode: (() => {
            const next = nextModes.get(session.id);
            return next === undefined || next === modeOf(agent) ? null : next;
          })(),
          nextEffort: (() => {
            const next = nextEfforts.get(session.id);
            return next ?? null;
          })(),
          speed:
            nextSpeeds.get(session.id) ?? launched.get(session.id)?.options.speed ?? "standard",
          nextModel: (() => {
            const next = nextModels.get(session.id);
            return next ?? null;
          })(),
          ...turnCheckpointsOf(session.id, turns),
          pending,
          steers,
          queueHeld: queue?.held ?? false,
          notices: threadNoticesOf({
            livePeople: cells.active.get(session.id)?.livePeople ?? [],
            viewerId: input.viewer?.id ?? null,
            wait: conversation.wait,
            retirement: retirements.get(session.id) ?? null,
            names,
          }),
        });
      }
    }
    return sources;
  };
  const shownSteersOf = (sessionId: string): ReadonlyArray<Steering.ShownSteer> => [
    ...(sentSteers.get(sessionId)?.values() ?? []),
    ...(queues.get(sessionId)?.steers ?? []).map(Steering.shownOf),
  ];
  /**
   * A session's id map, with each steer's Queued turn under the steer's own t3code ids once a
   * read shows the turn is the steer's. Nothing is kept for it until then, so a destination Mend
   * withdraws, or one that turns out not to be the steer's, leaves no ids behind.
   */
  const idsWithDestinations = (
    sessionId: string,
    turns: ReadonlyArray<MendTurn>,
    steers: ReadonlyArray<Steering.SteerRecord>,
  ): {
    readonly runIds: ReadonlyMap<string, string>;
    readonly messageIds: ReadonlyMap<string, string>;
  } => {
    const ids = turnIds.get(sessionId);
    const destinations = [
      ...steers.flatMap((record) => {
        const destination = Steering.destinationOf(record, sessionId, turns);
        return destination === null ? [] : [{ turnId: destination.id, record }];
      }),
      ...Array.from(sentSteers.get(sessionId)?.values() ?? []).flatMap((record) =>
        record.outcome.kind === "queued" ? [{ turnId: record.outcome.turnId, record }] : [],
      ),
    ];
    if (destinations.length === 0)
      return { runIds: ids?.runIds ?? NO_IDS, messageIds: ids?.messageIds ?? NO_IDS };
    return {
      runIds: new Map([
        ...(ids?.runIds ?? []),
        ...destinations.map(({ turnId, record }) => [turnId, record.runId] as const),
      ]),
      messageIds: new Map([
        ...(ids?.messageIds ?? []),
        ...destinations.map(({ turnId, record }) => [turnId, record.messageId] as const),
      ]),
    };
  };
  const sourceOf = (sessionId: string): ThreadSource | null => threadSources(sessionId)[0] ?? null;
  /** The project of a thread the person has, or a refusal naming the thread. */
  const projectOfThread = (threadId: string, sessionId: string) =>
    locked(Effect.sync(() => sourceOf(sessionId)?.project.id ?? null)).pipe(
      Effect.flatMap((projectId) =>
        projectId === null
          ? refused(`Thread ${threadId} is not in this environment.`)
          : Effect.succeed(projectId),
      ),
    );
  /**
   * Slice key → the files of that slice of a worktree's chain, as t3code's checkpoint card lists
   * them. Both ends of a slice are immutable, so an entry never goes stale; the oldest go first.
   */
  const sliceFiles = new Map<string, ReadonlyArray<ReturnType<typeof checkpointFileOf>>>();
  const keepSliceFiles = (
    key: string,
    files: ReadonlyArray<ReturnType<typeof checkpointFileOf>>,
  ) => {
    sliceFiles.set(key, files);
    for (const oldest of sliceFiles.keys()) {
      if (sliceFiles.size <= SLICE_FILES_KEPT) break;
      sliceFiles.delete(oldest);
    }
  };
  /**
   * Whether another session works in this session's worktree, as the person reads the project:
   * one whose checkpoints failed adds to the chain's checkpoints all the same.
   */
  const othersInWorktree = (sessionId: string): boolean => {
    for (const entry of projects.values()) {
      const session = entry.sessions.find((candidate) => candidate.id === sessionId);
      if (session === undefined) continue;
      return entry.sessions.some(
        (candidate) => candidate.id !== sessionId && candidate.worktreeId === session.worktreeId,
      );
    }
    return false;
  };
  /** A watched thread's turns, each with the checkpoint Mend took when it ended. */
  const turnCheckpointsOf = (sessionId: string, turns: ReadonlyArray<MendTurn>) => {
    const chain = watches.get(sessionId)?.chain ?? null;
    if (chain === null) return { turnCheckpoints: NO_TURN_CHECKPOINTS, sharedWorktree: false };
    const turnCheckpoints = new Map<string, TurnCheckpoint>();
    for (const [turnId, slice] of turnSlicesOf(sessionId, turns, chain)) {
      const files = sliceFiles.get(sliceKey(slice));
      if (files === undefined) continue;
      turnCheckpoints.set(turnId, {
        id: slice.to.id,
        ref: slice.to.ref,
        capturedAt: slice.to.createdAt,
        files,
      });
    }
    return {
      turnCheckpoints,
      sharedWorktree: isSharedChain(sessionId, chain) || othersInWorktree(sessionId),
    };
  };
  const itemsOf = (sessionId: string): ReadonlyArray<MendItem> =>
    Array.from(watches.get(sessionId)?.items.values() ?? []);
  const workspaceMutationOf = (worktreeId: string): string | null => {
    const marks: Array<string> = [];
    for (const source of threadSources()) {
      if (source.session.worktreeId !== worktreeId) continue;
      let latest: MendItem | null = null;
      for (const item of itemsOf(source.session.id)) {
        if (item.kind !== "file-change" && item.kind !== "command-execution") continue;
        if (item.status === "in-progress") continue;
        if (latest === null || item.seq > latest.seq) latest = item;
      }
      if (latest !== null) marks.push(`${latest.id}@${latest.seq}`);
    }
    return marks.length === 0 ? null : marks.join(",");
  };
  return {
    isKnownThread,
    itemsOf,
    keepSliceFiles,
    projectOfThread,
    shownSteersOf,
    sliceFiles,
    sourceOf,
    threadSources,
    workspaceMutationOf,
  };
};

export type ThreadSources = ReturnType<typeof makeThreadSources>;
