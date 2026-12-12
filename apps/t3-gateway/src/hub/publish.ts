import {
  type OrchestrationProjectShell,
  type OrchestrationV2ThreadShell,
  type OrchestrationV2ArchivedShellSnapshot,
  type OrchestrationV2ShellSnapshot,
  EventId,
  type OrchestrationV2DomainEvent,
  CheckpointScopeId,
  CheckpointId,
} from "@mend/t3-contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import { inheritedMcpAppRevision } from "../mcp-app-projection.ts";
import { makeReplayLog, THREAD_REPLAY_LIMITS } from "../replay.ts";
import { projectShellOf, threadShellOf, PROJECTION_SCHEMA_VERSION } from "../shell.ts";
import { threadProjectionOf } from "../thread-projection.ts";
import type { ShellDelta, ArchivedShellDelta, ThreadChange } from "./api.ts";
import type { HubBase } from "./context.ts";
import type { HubState } from "./hub-state.ts";
import type { KeptChoices } from "./kept-choices.ts";
import { REMOVAL_BYTES } from "./limits.ts";
import { type Printed, replayBytes } from "./model.ts";
import { printProject, printThreadShell, printProjection } from "./print.ts";
import type { ThreadSources } from "./thread-sources.ts";

/**
 * Publishing: the shell and each watched thread diffed against what was last sent, stamped with the
 * next sequence and handed to their subscribers.
 */
export const makePublishing = (h: HubBase & KeptChoices & HubState & ThreadSources) => {
  const {
    cells,
    archivedChanges,
    itemsOf,
    keeper,
    nextSequence,
    projectScripts,
    projects,
    providerSignals,
    provisionalThreads,
    sequencer,
    shellChanges,
    shellLog,
    sourceOf,
    threadChanges,
    threadSources,
    watches,
  } = h;
  /** Diffs the shell against what was last sent and publishes the changes, sequenced. */
  const publishShell = Effect.gen(function* () {
    const deltas: Array<ShellDelta> = [];
    /** Each delta's encoded size, for the replay log's budget. */
    const sizes: Array<number> = [];
    const nextProjects = new Map<string, Printed<OrchestrationProjectShell>>();
    for (const entry of projects.values()) {
      const value = projectShellOf(
        entry.project,
        projectScripts.get(entry.project.id) ?? [],
        keeper?.id ?? "",
      );
      const print = printProject(value);
      if (print instanceof Error) {
        yield* Effect.logError("t3 gateway could not encode a project", {
          projectId: entry.project.id,
          cause: print.message,
        });
        continue;
      }
      nextProjects.set(value.id, { value, print });
    }
    const nextThreads = new Map<string, Printed<OrchestrationV2ThreadShell>>();
    for (const value of provisionalThreads.values()) {
      const print = printThreadShell(value);
      if (!(print instanceof Error)) nextThreads.set(value.id, { value, print });
    }
    const nextArchived = new Map<string, Printed<OrchestrationV2ThreadShell>>();
    const models = new Map<string, Set<string>>();
    for (const source of threadSources()) {
      const value = threadShellOf(source, {
        itemCount: source.turns.length,
        visibleItemCount: source.turns.length,
      });
      const print = printThreadShell(value);
      if (print instanceof Error) {
        yield* Effect.logError("t3 gateway could not encode a thread", {
          sessionId: source.session.id,
          cause: print.message,
        });
        continue;
      }
      // An archived thread leaves the active shell for the archived one, as in t3code.
      (source.archivedAt === null ? nextThreads : nextArchived).set(value.id, { value, print });
      // Only a thread this person can see contributes a model. Rebuild with the shell so the
      // last thread's removal or a loss of access drops the option without a history read.
      const { harness } = source.session;
      if (harness === "claude" || harness === "codex") {
        const ids = models.get(harness) ?? new Set<string>();
        ids.add(value.modelSelection.model);
        models.set(harness, ids);
      }
    }
    if (
      models.size !== cells.threadModels.size ||
      Array.from(models).some(([harness, ids]) => {
        const previous = cells.threadModels.get(harness);
        return previous === undefined || ids.size !== previous.size || !ids.isSubsetOf(previous);
      })
    ) {
      cells.threadModels = models;
      yield* providerSignals.publish(["models"]);
    }

    const archivedDeltas: Array<ArchivedShellDelta> = [];
    for (const [id, next] of nextArchived) {
      if (cells.shellArchived.get(id)?.print === next.print) continue;
      archivedDeltas.push({
        kind: "thread.updated",
        sequence: nextSequence(),
        thread: next.value,
      });
    }
    for (const [id, previous] of cells.shellArchived) {
      if (nextArchived.has(id)) continue;
      archivedDeltas.push({
        kind: "thread.removed",
        sequence: nextSequence(),
        threadId: previous.value.id,
      });
    }
    cells.shellArchived = nextArchived;
    if (archivedDeltas.length > 0) yield* archivedChanges.publish(archivedDeltas);

    for (const [id, next] of nextProjects) {
      if (cells.shellProjects.get(id)?.print === next.print) continue;
      deltas.push({ kind: "project.updated", sequence: nextSequence(), project: next.value });
      sizes.push(replayBytes(next.print));
    }
    for (const [id, next] of nextThreads) {
      if (cells.shellThreads.get(id)?.print === next.print) continue;
      deltas.push({
        kind: "thread.updated",
        sequence: nextSequence(),
        location: "active",
        thread: next.value,
      });
      sizes.push(replayBytes(next.print));
    }
    for (const [id, previous] of cells.shellThreads) {
      if (nextThreads.has(id)) continue;
      deltas.push({
        kind: "thread.removed",
        sequence: nextSequence(),
        location: "active",
        threadId: previous.value.id,
      });
      sizes.push(REMOVAL_BYTES);
    }
    for (const [id, previous] of cells.shellProjects) {
      if (nextProjects.has(id)) continue;
      deltas.push({
        kind: "project.removed",
        sequence: nextSequence(),
        projectId: previous.value.id,
      });
      sizes.push(REMOVAL_BYTES);
    }
    cells.shellProjects = nextProjects;
    cells.shellThreads = nextThreads;
    deltas.forEach((delta, index) => shellLog.push(delta.sequence, delta, sizes[index] ?? 0));
    if (deltas.length > 0) yield* shellChanges.publish(deltas);
  });
  const currentArchivedShell = (): OrchestrationV2ArchivedShellSnapshot => ({
    schemaVersion: PROJECTION_SCHEMA_VERSION,
    snapshotSequence: cells.sequence,
    projects: Array.from(cells.shellProjects.values(), (printed) => printed.value),
    threads: Array.from(cells.shellArchived.values(), (printed) => printed.value),
  });
  const currentShell = (): OrchestrationV2ShellSnapshot => ({
    schemaVersion: PROJECTION_SCHEMA_VERSION,
    snapshotSequence: cells.sequence,
    projects: Array.from(cells.shellProjects.values(), (printed) => printed.value),
    threads: Array.from(cells.shellThreads.values(), (printed) => printed.value),
    archivedThreads: [],
  });
  const eventBase = (occurredAt: DateTime.Utc) => ({
    id: EventId.make(`event:${nextSequence()}`),
    occurredAt,
  });
  /**
   * Diffs one watched thread against what was last sent and publishes its changes, sequenced.
   * The first time, nothing has been sent: what is built is the baseline the first subscriber's
   * snapshot shows. Returns the thread as it stands, or null once it is gone.
   */
  const publishThread = (sessionId: string) =>
    Effect.gen(function* () {
      const watch = watches.get(sessionId);
      /** Publishes the thread's changes, and keeps them for a client that resumes. */
      const publish = (changes: ReadonlyArray<readonly [ThreadChange, number]>) => {
        for (const [change, bytes] of changes) {
          watch?.log?.push(
            change.kind === "event" ? change.sequence : change.snapshotSequence,
            change,
            bytes,
          );
        }
        return threadChanges.publish(changes.map(([change]) => ({ threadId: sessionId, change })));
      };
      const source = sourceOf(sessionId);
      if (source === null) {
        if (watch?.prints !== null && watch?.thread !== null && watch !== undefined) {
          const base = eventBase(yield* DateTime.now);
          const thread = watch.thread;
          yield* publish([
            [
              {
                kind: "event",
                sequence: cells.sequence,
                event: {
                  ...base,
                  threadId: thread.id,
                  type: "thread.deleted",
                  payload: { ...thread, deletedAt: base.occurredAt },
                },
              },
              REMOVAL_BYTES,
            ],
          ]);
          watch.prints = null;
          watch.thread = null;
          watch.log = null;
        }
        return null;
      }
      const built = yield* printProjection(threadProjectionOf(source, itemsOf(sessionId)), "watch");
      const occurredAt = yield* DateTime.now;
      if (watch === undefined) return built.projection;
      const previous = watch.prints;
      const prints = new Map(built.entities.map((entity) => [entity.key, entity.fingerprint]));
      watch.bytes = built.entities.reduce((total, entity) => total + entity.bytes, 0);
      // Changing an inherited app removes this sentinel, taking the existing snapshot path.
      prints.set(`mcp-app-view:${inheritedMcpAppRevision(built.projection.visibleTurnItems)}`, "");
      const previousRollback = watch.thread?.rollbackRequestId;
      watch.prints = prints;
      watch.thread = built.projection.thread;
      // The baseline a first subscriber's snapshot shows: what follows it is kept for replay.
      if (previous === null) {
        watch.log = sequencer.owns(cells.sequence)
          ? makeReplayLog(THREAD_REPLAY_LIMITS, cells.sequence)
          : null;
        return built.projection;
      }

      const rollback = source.nativeHistory?.rollback;
      if (rollback != null && rollback.commandId !== previousRollback) {
        const base = eventBase(occurredAt);
        const event: OrchestrationV2DomainEvent = {
          ...base,
          threadId: built.projection.thread.id,
          type: "checkpoint.rollback-requested",
          payload: {
            scopeId: CheckpointScopeId.make(`scope:${source.threadId}`),
            checkpointId: CheckpointId.make(`boundary:${rollback.intent.targetBoundaryId}`),
            requestedAt: DateTime.fromDateUnsafe(rollback.createdAt),
          },
        };
        yield* publish([
          [{ kind: "event", sequence: cells.sequence, event }, replayBytes(JSON.stringify(event))],
        ]);
      }

      // Something the client holds went away: a fresh snapshot replaces it.
      if (Array.from(previous.keys()).some((key) => !prints.has(key))) {
        yield* publish([
          [
            { kind: "snapshot", snapshotSequence: nextSequence(), projection: built.projection },
            watch.bytes,
          ],
        ]);
        return built.projection;
      }
      const changes: Array<readonly [ThreadChange, number]> = [];
      for (const entity of built.entities) {
        if (previous.get(entity.key) === entity.fingerprint) continue;
        const base = eventBase(occurredAt);
        changes.push([
          {
            kind: "event",
            sequence: cells.sequence,
            event: entity.event({ ...base, threadId: built.projection.thread.id }),
          },
          entity.bytes,
        ]);
      }
      if (changes.length > 0) yield* publish(changes);
      return built.projection;
    });
  /** Every watched thread, after a read that may have moved any of them. */
  const publishThreads = Effect.suspend(() =>
    Effect.forEach(Array.from(watches.keys()), publishThread, { discard: true }),
  );
  return { currentArchivedShell, currentShell, publishShell, publishThread, publishThreads };
};

export type Publishing = ReturnType<typeof makePublishing>;
