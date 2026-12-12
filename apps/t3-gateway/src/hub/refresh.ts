import { logFailure } from "@mend/telemetry";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";

import { readProjectWithLocal } from "../local-launch.ts";
import type { MendNotFound } from "../mend-client.ts";
import type { MendProject, MendSession } from "../mend-workbench.ts";
import { readsWaiting } from "../notices.ts";
import { turnSlicesOf, sliceKey, type TurnSlice, checkpointFileOf } from "../turn-checkpoints.ts";
import type { HubBase } from "./context.ts";
import type { ConversationReads } from "./conversation-reads.ts";
import type { HubReadError } from "./errors.ts";
import type { FollowLive } from "./follow-live.ts";
import type { HubState } from "./hub-state.ts";
import type { KeptChoices } from "./kept-choices.ts";
import type { KeptQueues } from "./kept-queues.ts";
import type { KeptThreads } from "./kept-threads.ts";
import { CHAIN_REREADS, CHAIN_REREAD_MS, TURN_SLICES_READ } from "./limits.ts";
import {
  entryOf,
  type ProjectEntry,
  projectableSessionIds,
  mergeItems,
  awaitsCheckpoint,
} from "./model.ts";
import type { PublishAll } from "./publish-all.ts";
import type { Publishing } from "./publish.ts";
import type { ThreadSources } from "./thread-sources.ts";

/**
 * The refreshes a pointer can ask for: everything again, one project, one conversation, and a
 * watched thread's turn checkpoints.
 */
export const makeRefresh = (
  h: HubBase &
    KeptThreads &
    KeptChoices &
    KeptQueues &
    HubState &
    ThreadSources &
    Publishing &
    PublishAll &
    FollowLive &
    ConversationReads,
) => {
  const {
    cells,
    hooks,
    adoptedTurns,
    applyRetirements,
    asPerson,
    conversations,
    followEveryLive,
    followLive,
    hubScope,
    isKnownThread,
    keepSliceFiles,
    launched,
    locked,
    mend,
    projectReadOrder,
    projects,
    queues,
    publishAll,
    publishThread,
    readActive,
    readConversation,
    readConversations,
    readItemsAfter,
    readMcpAppRefs,
    readRetirements,
    readWait,
    removed,
    removing,
    sawSession,
    seen,
    sessionStopped,
    setups,
    sliceFiles,
    sourceOf,
    watches,
    withAdopted,
  } = h;
  /** A stopped session's worktree setup, cancelled in the background. */
  const cancelSetup = (sessionId: string) =>
    setups
      .cancel(launched.get(sessionId)?.threadId ?? sessionId)
      .pipe(logFailure("t3 gateway could not cancel a stopped session's setup", { sessionId }));
  /** Only a stopped import with a complete sidebar summary can give up its history. */
  const canDeferImport = (entry: ProjectEntry, session: MendSession) => {
    const annotation = entry.annotations.get(session.id);
    return (
      session.importedConversationWaiting === true &&
      session.status === "stopped" &&
      Boolean(session.label?.trim()) &&
      annotation?.currentAgent === null &&
      annotation.importedHistory !== undefined &&
      !launched.has(session.id) &&
      !queues.has(session.id)
    );
  };
  const conversationsToRead = (entry: ProjectEntry, deferred = new Set<string>()) => {
    for (const session of entry.sessions) {
      if (canDeferImport(entry, session) && !watches.has(session.id)) deferred.add(session.id);
    }
    return projectableSessionIds(entry, launched).filter((id) => !deferred.has(id));
  };
  // Run under the hub lock before publishing either a full snapshot or a new import.
  const seeded = new Set<string>();
  const installProject = (entry: ProjectEntry) =>
    Effect.gen(function* () {
      if (h.keeper !== null) {
        for (const session of entry.sessions) {
          const initial = entry.annotations.get(session.id)?.importedThreadState;
          if (
            !session.importedConversationWaiting ||
            initial === undefined ||
            seeded.has(session.id)
          )
            continue;
          const applied = yield* h.threadState
            .importThreadState(h.keeper.id, session.id, initial)
            .pipe(Effect.orDie);
          seeded.add(session.id);
          if (!applied) continue;
          const { archivedAt, ...lifecycle } = initial;
          if (archivedAt !== null) h.archived.set(session.id, archivedAt);
          h.lifecycles.set(session.id, lifecycle);
        }
      }
      projects.set(entry.project.id, entry);
    });
  /** Everything again: every visible project, and the conversations its list does not cover. */
  const refreshAll: Effect.Effect<void, HubReadError> = Effect.gen(function* () {
    const started = projectReadOrder.begin();
    const listed = yield* asPerson((token) => mend.listProjects(token)).pipe(
      Effect.catchTag(
        "MendNotFound",
        (): Effect.Effect<ReadonlyArray<MendProject>> => Effect.succeed([]),
      ),
    );
    const [details, people] = yield* Effect.all(
      [
        Effect.forEach(
          listed,
          (project) =>
            asPerson((token) => readProjectWithLocal(mend, token, project.id)).pipe(
              Effect.map(entryOf),
              Effect.catchTag("MendNotFound", (_: MendNotFound) => Effect.succeed(null)),
            ),
          { concurrency: 4 },
        ),
        readActive,
      ],
      { concurrency: 2 },
    );
    const facts = people ?? cells.active;
    const read = details.filter(
      (entry): entry is ProjectEntry =>
        entry !== null && !projectReadOrder.newerThan(entry.project.id, started),
    );
    const deferred = new Set<string>();
    const sessionIds = read.flatMap((entry) => conversationsToRead(entry, deferred));
    const [conversationsRead, retiredRead] = yield* Effect.all(
      [readConversations(sessionIds, facts), readRetirements(sessionIds, facts)],
      { concurrency: 2 },
    );
    // A watched thread's items that moved while pointers could be missed (a reconnect).
    const caughtUp = yield* Effect.forEach(
      Array.from(watches, ([sessionId, watch]) => [sessionId, watch.cursor] as const),
      ([sessionId, cursor]) =>
        readItemsAfter(sessionId, cursor).pipe(Effect.map((items) => [sessionId, items] as const)),
      { concurrency: 4 },
    );
    yield* locked(
      Effect.gen(function* () {
        // A project removed while the reads above ran stays removed, with its threads.
        const supersededSessions = new Set<string>();
        const entries = read.filter((entry) => projectReadOrder.apply(entry.project.id, started));
        for (const [id, current] of projects) {
          if (projectReadOrder.newerThan(id, started)) {
            entries.push(current);
            for (const session of current.sessions) supersededSessions.add(session.id);
          }
        }
        projectReadOrder.snapshot(started);
        const present = new Set(entries.flatMap((entry) => entry.sessions.map((s) => s.id)));
        const kept = <A>(rows: ReadonlyArray<readonly [string, A]>) =>
          rows.filter(
            ([sessionId]) => present.has(sessionId) && !supersededSessions.has(sessionId),
          );
        const previousSessions = new Map(
          Array.from(projects.values()).flatMap((entry) =>
            entry.sessions.map((session) => [session.id, session] as const),
          ),
        );
        projects.clear();
        for (const entry of entries) yield* installProject(entry);
        seen(present);
        const finished = Array.from(removing).filter((sessionId) => !present.has(sessionId));
        for (const sessionId of finished) removing.delete(sessionId);
        yield* removed(finished);
        cells.active = facts;
        yield* followEveryLive;
        applyRetirements(kept(retiredRead));
        const previous = new Map(conversations);
        // A waiting import may have opened during the read. Keep its turns across resyncs.
        for (const id of previous.keys()) {
          if (!supersededSessions.has(id) && !deferred.has(id)) conversations.delete(id);
        }
        for (const [sessionId, conversation] of kept(conversationsRead)) {
          if (conversation !== null) {
            conversations.set(
              sessionId,
              withAdopted(sessionId, conversation, previous.get(sessionId)),
            );
            yield* hooks.steersRead(sessionId, conversation.readGeneration);
          }
        }
        for (const [sessionId, items] of kept(caughtUp)) {
          const watch = watches.get(sessionId);
          if (watch !== undefined) mergeItems(watch, items);
        }
        for (const entry of entries) {
          for (const session of entry.sessions) {
            if (sessionStopped(session, previousSessions.get(session.id)))
              yield* Effect.forkIn(cancelSetup(session.id), hubScope);
            sawSession(session.id, started);
          }
        }
        yield* publishAll;
      }),
    );
    yield* Effect.forEach(sessionIds, readMcpAppRefs, { concurrency: 4, discard: true });
  });
  /** One project again, and conversations newly visible or whose session/process changed. */
  /**
   * `applied` runs with what was read, under the lock and before anything is published: a
   * launched thread's opening message joins its queue in the same publication as its session.
   */
  const refreshProject = (
    projectId: string,
    applied: () => void = () => {},
  ): Effect.Effect<void, HubReadError> =>
    Effect.gen(function* () {
      const started = projectReadOrder.begin();
      // A process starting or ending re-reads the project: who is live in each executor with it.
      const [entry, people] = yield* Effect.all(
        [
          asPerson((token) => readProjectWithLocal(mend, token, projectId)).pipe(
            Effect.map(entryOf),
            Effect.catchTag("MendNotFound", () => Effect.succeed(null)),
          ),
          readActive,
        ],
        { concurrency: 2 },
      );
      const facts = people ?? cells.active;
      const sessionIds = entry === null ? [] : conversationsToRead(entry);
      const beforeRead = projects.get(projectId);
      const fresh = sessionIds.filter((sessionId) => {
        if (!conversations.has(sessionId)) return true;
        const before = beforeRead?.sessions.find((session) => session.id === sessionId);
        const after = entry?.sessions.find((session) => session.id === sessionId);
        const oldAgent = beforeRead?.annotations.get(sessionId)?.currentAgent;
        const newAgent = entry?.annotations.get(sessionId)?.currentAgent;
        return (
          before?.status !== after?.status ||
          oldAgent?.id !== newAgent?.id ||
          oldAgent?.status !== newAgent?.status ||
          oldAgent?.exitedAt !== newAgent?.exitedAt
        );
      });
      // A thread already read whose owner just shared control with someone live: its waiting
      // line, now worth reading (later ones come with its conversation's pointers).
      const waitStarts = sessionIds.filter(
        (sessionId) =>
          conversations.has(sessionId) &&
          readsWaiting(facts.get(sessionId)) &&
          !readsWaiting(cells.active.get(sessionId)),
      );
      const [read, retired, waits] = yield* Effect.all(
        [
          readConversations(fresh, facts),
          readRetirements(sessionIds, facts),
          Effect.forEach(
            waitStarts,
            (sessionId) =>
              readWait(sessionId, facts).pipe(Effect.map((wait) => [sessionId, wait] as const)),
            { concurrency: 4 },
          ),
        ],
        { concurrency: 3 },
      );
      yield* locked(
        Effect.gen(function* () {
          if (!projectReadOrder.apply(projectId, started)) return;
          const previous = projects.get(projectId);
          if (entry === null) {
            projects.delete(projectId);
          } else {
            yield* installProject(entry);
            seen(entry.sessions.map((session) => session.id));
          }
          const kept = new Set(entry?.sessions.map((session) => session.id) ?? []);
          const finished: Array<string> = [];
          for (const session of previous?.sessions ?? []) {
            if (kept.has(session.id)) continue;
            conversations.delete(session.id);
            adoptedTurns.delete(session.id);
            if (removing.delete(session.id)) finished.push(session.id);
          }
          yield* removed(finished);
          for (const [sessionId, conversation] of read) {
            if (conversation !== null) {
              conversations.set(sessionId, withAdopted(sessionId, conversation));
              yield* hooks.steersRead(sessionId, conversation.readGeneration);
            }
          }
          for (const [sessionId, wait] of waits) {
            const conversation = conversations.get(sessionId);
            if (conversation !== undefined) conversations.set(sessionId, { ...conversation, wait });
          }
          // Control no longer shared, or nobody live: no turn waits, and the line goes.
          for (const sessionId of sessionIds) {
            const conversation = conversations.get(sessionId);
            if (
              conversation !== undefined &&
              conversation.wait !== null &&
              !readsWaiting(facts.get(sessionId))
            ) {
              conversations.set(sessionId, { ...conversation, wait: null });
            }
          }
          cells.active = facts;
          yield* followEveryLive;
          applyRetirements(retired);
          for (const session of entry?.sessions ?? []) {
            if (
              sessionStopped(
                session,
                previous?.sessions.find((known) => known.id === session.id),
              )
            )
              yield* Effect.forkIn(cancelSetup(session.id), hubScope);
            sawSession(session.id, started);
          }
          applied();
          yield* publishAll;
        }),
      );
      yield* Effect.forEach(fresh, readMcpAppRefs, { concurrency: 4, discard: true });
      // A checkpoint landing moves the project, not the conversation: a watched thread waiting
      // for one reads its chain again (`readTurnCheckpoints` reads only when one is due).
      yield* Effect.forEach(
        (entry?.sessions ?? []).filter((session) => watches.has(session.id)),
        (session) => readTurnCheckpointsInBackground(session.id),
        { discard: true },
      );
    });
  /** One thread's turns and requests again, and its new items while someone watches it. */
  const refreshConversation = (
    sessionId: string,
    reason: "refresh" | "open-import" = "refresh",
  ): Effect.Effect<void, HubReadError> =>
    Effect.gen(function* () {
      // A session that is not a thread yet becomes one through its project's read.
      if (!isKnownThread(sessionId)) return;
      const watch = watches.get(sessionId);
      const [conversation, items] = yield* Effect.all(
        [
          readConversation(sessionId, cells.active, reason),
          watch === undefined ? Effect.succeed([]) : readItemsAfter(sessionId, watch.cursor),
        ],
        { concurrency: 2 },
      );
      yield* locked(
        Effect.gen(function* () {
          if (conversation === null) {
            conversations.delete(sessionId);
            adoptedTurns.delete(sessionId);
          } else if (isKnownThread(sessionId)) {
            conversations.set(sessionId, withAdopted(sessionId, conversation));
            yield* hooks.steersRead(sessionId, conversation.readGeneration);
          }
          const current = watches.get(sessionId);
          if (current !== undefined) mergeItems(current, items);
          yield* followLive(sessionId);
          yield* publishAll;
        }),
      );
      yield* readMcpAppRefs(sessionId);
      if (watch !== undefined) yield* readTurnCheckpointsInBackground(sessionId);
    });
  /**
   * A watched thread's checkpoint chain, read when it opens and again whenever another of its
   * turns ended, and the files of each new turn's slice (at most the last `TURN_SLICES_READ`
   * turns), one read each. In the background: a thread never waits for it to open.
   */
  const readTurnCheckpoints = (sessionId: string): Effect.Effect<void> =>
    Effect.gen(function* () {
      const plan = yield* locked(
        Effect.map(Clock.currentTimeMillis, (now) => {
          const watch = watches.get(sessionId);
          const source = sourceOf(sessionId);
          if (watch === undefined || source === null) return null;
          const ended = source.turns.filter((turn) => turn.endedAt !== null).length;
          // Mend tells of a turn's end before it takes the turn's checkpoint: a chain read in
          // between lacks it, so a turn that ended lately with no checkpoint reads it again.
          if (ended !== watch.endedTurns) watch.chainRetries = 0;
          const missing =
            watch.chain !== null &&
            watch.chainRetries < CHAIN_REREADS &&
            awaitsCheckpoint(sessionId, source.turns, watch.chain);
          const waiting = missing && now - watch.chainReadAt >= CHAIN_REREAD_MS;
          if (missing && !waiting && !watch.chainRecheck) {
            // Too soon after the last read: once more when it is old enough.
            watch.chainRecheck = true;
            return { kind: "later" as const };
          }
          if (watch.chain !== null && ended === watch.endedTurns && !waiting) return null;
          if (waiting) watch.chainRetries += 1;
          watch.endedTurns = ended;
          watch.chainReadAt = now;
          return {
            kind: "now" as const,
            worktreeId: source.session.worktreeId,
            turns: source.turns,
          };
        }),
      );
      if (plan === null) return;
      if (plan.kind === "later") {
        return yield* Effect.forkIn(
          Effect.sleep(CHAIN_REREAD_MS).pipe(
            Effect.andThen(
              locked(
                Effect.sync(() => {
                  const watch = watches.get(sessionId);
                  if (watch !== undefined) watch.chainRecheck = false;
                }),
              ),
            ),
            Effect.andThen(Effect.suspend(() => readTurnCheckpoints(sessionId))),
            logFailure("t3 gateway's later read of a thread's checkpoints failed", { sessionId }),
          ),
          hubScope,
        ).pipe(Effect.asVoid);
      }
      const chain = yield* asPerson((token) =>
        mend.worktreeCheckpoints(token, plan.worktreeId),
      ).pipe(Effect.catchTag("MendNotFound", () => Effect.succeed([])));
      const wanted = Array.from(turnSlicesOf(sessionId, plan.turns, chain).values())
        .slice(-TURN_SLICES_READ)
        .filter((slice) => !sliceFiles.has(sliceKey(slice)));
      yield* Effect.forEach(
        wanted,
        (slice: TurnSlice) =>
          asPerson((token) =>
            mend.worktreeDiff(token, plan.worktreeId, {
              from: slice.from?.id ?? null,
              to: slice.to.id,
              ignoreWhitespace: false,
            }),
          ).pipe(
            Effect.map((range) =>
              keepSliceFiles(sliceKey(slice), range.files.map(checkpointFileOf)),
            ),
            // A Mend without the slice read shows no per-turn cards.
            Effect.catchTag("MendNotFound", () => Effect.void),
          ),
        { concurrency: 2, discard: true },
      );
      yield* locked(
        Effect.gen(function* () {
          const watch = watches.get(sessionId);
          if (watch !== undefined) watch.chain = chain;
          yield* publishThread(sessionId);
        }),
      );
    }).pipe(
      Effect.catch((error) =>
        Effect.logWarning("t3 gateway could not read a thread's checkpoints", {
          cause: error.message,
        }),
      ),
    );
  /**
   * `readTurnCheckpoints` on a fiber of the hub: a thread never waits for it. A read that dies is
   * logged here, not lost with its fiber.
   */
  const readTurnCheckpointsInBackground = (sessionId: string): Effect.Effect<void> =>
    readTurnCheckpoints(sessionId).pipe(
      logFailure("t3 gateway's read of a thread's checkpoints failed", { sessionId }),
      Effect.forkIn(hubScope),
      Effect.asVoid,
    );
  return {
    canDeferImport,
    readTurnCheckpointsInBackground,
    refreshAll,
    refreshConversation,
    refreshProject,
  };
};

export type Refresh = ReturnType<typeof makeRefresh>;
