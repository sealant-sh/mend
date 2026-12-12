import { AgentTurnId as MendAgentTurnId, CheckpointId as MendCheckpointId } from "@mend/domain";
import type { ForkPoint } from "@mend/domain/workbench";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";

import { runIdOf } from "../shell.ts";
import type { LaunchedThread } from "../state.ts";
import type { ThreadCommands } from "./api.ts";
import type { HubBase } from "./context.ts";
import type { ConversationReads } from "./conversation-reads.ts";
import { ThreadCommandRefused } from "./errors.ts";
import type { HubState } from "./hub-state.ts";
import type { KeptThreads } from "./kept-threads.ts";
import { EMPTY_CONVERSATION } from "./model.ts";
import type { PublishAll } from "./publish-all.ts";
import type { RefreshLoop } from "./refresh-loop.ts";
import { refused, asCommandRefusal } from "./refusals.ts";
import type { ThreadSources } from "./thread-sources.ts";

/**
 * The commands on a thread's history: roll back to a turn, merge a child's context back into its
 * parent, and fork.
 */
export const makeThreadHistory = (
  h: HubBase &
    KeptThreads &
    HubState &
    ThreadSources &
    PublishAll &
    ConversationReads &
    RefreshLoop,
) => {
  const {
    cells,
    conversations,
    ensureThreadLoaded,
    launched,
    locked,
    mend,
    nativeHistories,
    projects,
    publishAll,
    readNativeHistory,
    rememberThread,
    requestRefresh,
    sessionIdOf,
    sessionOfThread,
    sourceOf,
    turnIds,
    threadState,
  } = h;
  const rollback: ThreadCommands["rollback"] = (command) =>
    Effect.gen(function* () {
      const id = sessionIdOf(command.threadId);
      yield* ensureThreadLoaded(id);
      const source = yield* locked(Effect.sync(() => sourceOf(id)));
      if (source === null) return yield* refused("This thread is unavailable.");
      if (command.scopeId !== `scope:${source.threadId}`)
        return yield* refused("This checkpoint scope does not belong to this thread.");
      const history = yield* asCommandRefusal(mend.nativeHistory(command.session.deviceToken, id));
      const selected = history.observations.find(
        (item) => item.kind === "ready" && `boundary:${item.boundary.id}` === command.checkpointId,
      );
      if (selected?.kind !== "ready" || selected.boundary.sessionId !== id)
        return yield* refused(
          "This checkpoint has no exact retained native boundary. Timestamp diff cards cannot roll back a conversation.",
        );
      if (history.position === undefined)
        return yield* refused("This Mend server does not expose a verified history position.");
      yield* asCommandRefusal(
        mend.rollbackSession(command.session.deviceToken, id, {
          commandId: command.commandId,
          at: { boundaryId: selected.boundary.id, checkpointId: selected.boundary.checkpointId },
          expected: history.position,
          ...(command.restoreFiles === undefined ? {} : { restoreFiles: command.restoreFiles }),
        }),
      );
      const coherent = yield* asCommandRefusal(mend.nativeHistory(command.session.deviceToken, id));
      yield* locked(
        Effect.gen(function* () {
          nativeHistories.set(id, { readGeneration: ++cells.readGeneration, view: coherent });
          yield* publishAll;
        }),
      );
      yield* requestRefresh(`conversation:${id}`);
      return cells.sequence;
    }).pipe(Effect.scoped);
  const mergeBack: ThreadCommands["mergeBack"] = (command) =>
    Effect.gen(function* () {
      const sourceId = sessionIdOf(command.sourceThreadId);
      yield* ensureThreadLoaded(sourceId);
      const targetId = sessionIdOf(command.targetThreadId);
      const source = yield* locked(Effect.sync(() => sourceOf(sourceId)));
      if (source === null) return yield* refused("The fork is unavailable.");
      let at: ForkPoint;
      const point = command.sourcePoint;
      if (point.type === "run") {
        const selected = source.turns.find((turn) => runIdOf(source, turn) === point.runId);
        if (selected === undefined)
          return yield* refused("The selected fork response is unavailable.");
        at = { kind: "turn", turnId: MendAgentTurnId.make(selected.id) };
      } else if (point.type === "checkpoint") {
        const view = yield* asCommandRefusal(
          mend.nativeHistory(command.session.deviceToken, sourceId),
        );
        const selected = view.observations.find(
          (row) => row.kind === "ready" && `boundary:${row.boundary.id}` === point.checkpointId,
        );
        at = {
          kind: "checkpoint",
          checkpointId:
            selected?.kind === "ready"
              ? selected.boundary.checkpointId
              : MendCheckpointId.make(point.checkpointId.replace(/^checkpoint:/, "")),
        };
      } else at = { kind: "latestStable" };
      yield* asCommandRefusal(
        mend.mergeBack(command.session.deviceToken, sourceId, {
          commandId: command.commandId,
          targetSessionId: targetId,
          at,
        }),
      );
      yield* requestRefresh(`conversation:${targetId}`);
      yield* readNativeHistory(targetId, ++cells.readGeneration);
      return cells.sequence;
    }).pipe(Effect.scoped);
  const fork: ThreadCommands["fork"] = (command) =>
    Effect.gen(function* () {
      yield* ensureThreadLoaded(sessionIdOf(command.sourceThreadId));
      const targetId = sessionOfThread.get(command.targetThreadId);
      const token = command.session.deviceToken;
      if (targetId !== undefined && launched.get(targetId)?.commandId === command.commandId) {
        const saved = yield* asCommandRefusal(mend.nativeHistory(token, targetId));
        const request = saved.fork?.operation.request;
        if (
          request === undefined ||
          request.clientSource !== command.sourceThreadId ||
          (request.title ?? null) !== (command.title?.trim() || null)
        )
          return yield* refused("This fork command has different options.");
        const point = command.sourcePoint;
        const at = request.at;
        const matches =
          point.type === "latest_stable"
            ? at.kind === "latestStable"
            : point.type === "checkpoint"
              ? at.kind === "checkpoint" &&
                (`checkpoint:${at.checkpointId}` === point.checkpointId ||
                  `boundary:${saved.fork?.provenance.sourceBoundaryId}` === point.checkpointId)
              : at.kind === "turn" &&
                (turnIds.get(request.sourceSessionId)?.runIds.get(at.turnId) ?? at.turnId) ===
                  point.runId;
        if (!matches) return yield* refused("This fork command has a different source response.");
        yield* asCommandRefusal(
          mend.forkSession(token, request.sourceSessionId, {
            commandId: command.commandId,
            at: request.at,
            title: request.title,
            clientTarget: command.targetThreadId,
            clientSource: command.sourceThreadId,
          }),
        );
        return cells.sequence;
      }
      const sourceId = sessionIdOf(command.sourceThreadId);
      const source = yield* locked(Effect.sync(() => sourceOf(sourceId)));
      if (source === null) return yield* refused("The source thread is unavailable.");
      const target = sessionOfThread.get(command.targetThreadId);
      if (target !== undefined && launched.get(target)?.commandId !== command.commandId)
        return yield* refused("The requested target thread already exists.");
      let at: ForkPoint;
      if (command.sourcePoint.type === "run") {
        const point = command.sourcePoint;
        const selected = source.turns.find((turn) => runIdOf(source, turn) === point.runId);
        if (selected === undefined)
          return yield* refused("This run has no exact Mend native-history boundary.");
        at = { kind: "turn", turnId: MendAgentTurnId.make(selected.id) };
      } else if (command.sourcePoint.type === "checkpoint") {
        const point = command.sourcePoint;
        const history = yield* asCommandRefusal(mend.nativeHistory(token, sourceId));
        const boundary = history.observations.find(
          (item) => item.kind === "ready" && `boundary:${item.boundary.id}` === point.checkpointId,
        );
        at = {
          kind: "checkpoint",
          checkpointId:
            boundary?.kind === "ready"
              ? boundary.boundary.checkpointId
              : MendCheckpointId.make(point.checkpointId.replace(/^checkpoint:/, "")),
        };
      } else at = { kind: "latestStable" };
      const operation = yield* asCommandRefusal(
        mend.forkSession(token, sourceId, {
          commandId: command.commandId,
          at,
          title: command.title ?? null,
          clientTarget: command.targetThreadId,
          clientSource: command.sourceThreadId,
        }),
      );
      if (operation.progress.kind !== "awaitingNative" && operation.progress.kind !== "complete")
        return yield* refused(
          "Fork preparation is still under way. Retry this command to find the same child.",
        );
      const child = yield* asCommandRefusal(
        mend.sessionDetail(token, operation.intent.childSessionId),
      );
      const forkEvidence = yield* asCommandRefusal(
        mend.nativeHistory(token, operation.intent.childSessionId),
      );
      const selected = source.nativeHistory?.observations.find(
        (item) => item.kind === "ready" && item.boundary.id === operation.intent.sourceBoundaryId,
      );
      const selection =
        selected?.kind === "ready"
          ? selected.boundary.selection
          : (forkEvidence.fork?.history.at(-1)?.selection ?? null);
      const thread: LaunchedThread = {
        threadId: command.targetThreadId,
        sessionId: operation.intent.childSessionId,
        commandId: command.commandId,
        options:
          selection === null
            ? {}
            : {
                ...(selection.model === null ? {} : { model: selection.model }),
                ...(selection.effort === null ? {} : { effort: selection.effort }),
                ...(selection.speed === undefined ? {} : { speed: selection.speed }),
                interactionMode: selection.interactionMode,
              },
      };
      yield* threadState
        .recordThread(command.session.mendUser.id, thread, yield* Clock.currentTimeMillis)
        .pipe(
          Effect.mapError(
            () =>
              new ThreadCommandRefused({
                reason:
                  "The child was created but its client mapping could not be kept. Retry the same command.",
                authorization: false,
              }),
          ),
        );
      yield* locked(
        Effect.gen(function* () {
          rememberThread(thread);
          const entry = projects.get(source.project.id);
          if (entry === undefined) return yield* refused("The source project is unavailable.");
          projects.set(source.project.id, {
            ...entry,
            sessions: [
              ...entry.sessions.filter((item) => item.id !== child.session.id),
              child.session,
            ],
          });
          conversations.set(child.session.id, EMPTY_CONVERSATION);
          nativeHistories.set(child.session.id, {
            readGeneration: ++cells.readGeneration,
            view: forkEvidence,
          });
          yield* publishAll;
        }),
      );
      yield* requestRefresh(`project:${source.project.id}`);
      return cells.sequence;
    }).pipe(Effect.scoped);
  return { fork, mergeBack, rollback };
};

export type ThreadHistory = ReturnType<typeof makeThreadHistory>;
