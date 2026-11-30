import { logFailure } from "@mend/telemetry";
import * as Effect from "effect/Effect";

import type { PlanningAdmission, PlanImplementation } from "../planning.ts";
import * as Queueing from "../queue.ts";
import type { BearerSession } from "../state.ts";
import * as Steering from "../steering.ts";
import type { HubBase } from "./context.ts";
import type { HubState } from "./hub-state.ts";
import type { KeptQueues } from "./kept-queues.ts";
import type { KeptThreads } from "./kept-threads.ts";
import { refused, QUEUE_NOT_KEPT } from "./refusals.ts";
import type { ThreadSources } from "./thread-sources.ts";

/**
 * A thread's queue and what Mend says of its session (`queue.ts`), who may steer it, and how a
 * change to the queue is kept before it is acknowledged.
 */
export const makeQueueKeeping = (
  h: HubBase & KeptThreads & KeptQueues & HubState & ThreadSources,
) => {
  const {
    conversations,
    evidence,
    hubScope,
    keepQueue,
    locked,
    mend,
    nativeHistories,
    queues,
    queuesLoaded,
    requireQueuesLoaded,
    sourceOf,
  } = h;
  const queueOf = (sessionId: string): Queueing.ThreadQueue => {
    const existing = queues.get(sessionId);
    if (existing !== undefined) return existing;
    const created = Queueing.emptyQueue();
    queues.set(sessionId, created);
    return created;
  };
  /** What Mend says of the session now, for the queue's rules (`queue.ts`). */
  const viewOf = (sessionId: string): Queueing.SessionView => {
    const source = sourceOf(sessionId);
    if (source === null) {
      return {
        known: false,
        agentLive: false,
        turnOpen: false,
        status: null,
        updatedAt: null,
        summary: null,
        evidence: evidence.get(sessionId) ?? 0,
      };
    }
    const turns = conversations.get(sessionId)?.turns ?? [];
    return {
      historyPosition: nativeHistories.get(sessionId)?.view?.position ?? null,
      historyFenced: nativeHistories.get(sessionId)?.view?.fence != null,
      known: true,
      agentLive: source.agent.exitedAt === null && source.agent.status === "running",
      turnOpen:
        turns.some((turn) => turn.status === "queued" || turn.status === "running") ||
        (queues.get(sessionId)?.steers ?? []).some((record) =>
          Steering.awaitsQueuedTurn(record, turns),
        ),
      status: source.session.status,
      updatedAt: source.session.updatedAt,
      summary: source.session.summary ?? null,
      evidence: evidence.get(sessionId) ?? 0,
    };
  };
  /** Mend's steering rule, read as the sender: refuses one who may not steer the session. */
  const steerableBy = (session: BearerSession, sessionId: string, threadId: string) =>
    Effect.gen(function* () {
      const detail = yield* mend
        .sessionDetail(session.deviceToken, sessionId)
        .pipe(Effect.catchTag("MendNotFound", () => Effect.succeed(null)));
      if (detail === null) return yield* refused(`Thread ${threadId} is not in this environment.`);
      if (detail.control?.steer === false) {
        return yield* refused(
          "This session is not yours to steer. Its owner can turn on shared control in Mend.",
          true,
        );
      }
    });
  /**
   * Changes a thread's queue and keeps it before anything is acknowledged (review 593-R2-1, the
   * write-first rule): when the state file refuses the change, the queue is put back as it was,
   * and the command fails rather than be acknowledged and lost on a restart. `change` answers
   * false when there was nothing to change; then nothing is written either.
   */
  const changeKept = (
    sessionId: string,
    change: (queue: Queueing.ThreadQueue) => boolean,
    admission?: {
      readonly admission: PlanningAdmission;
      readonly implementation: PlanImplementation | null;
    },
  ) =>
    Effect.gen(function* () {
      yield* requireQueuesLoaded;
      const queue = queueOf(sessionId);
      const held = queue.held;
      const steers = queue.steers;
      const preparation = queue.preparation === null ? null : { ...queue.preparation };
      const entries = [...queue.entries];
      const fields = queue.entries.map((entry) => [entry, { ...entry }] as const);
      if (!change(queue)) return false;
      if (yield* keepQueue(sessionId, queue, admission)) return true;
      queue.held = held;
      queue.steers = steers;
      queue.preparation = preparation;
      queue.entries = entries;
      for (const [entry, before] of fields) Object.assign(entry, before);
      return yield* refused(QUEUE_NOT_KEPT);
    });
  /**
   * Writes a session's queue until the state file holds it. What Mend answered or the person
   * asked for is already true, so a failed write is retried, never rolled back.
   */
  const keeping = new Set<string>();
  const keepUntilKept = (sessionId: string) =>
    Effect.suspend(() => {
      // Nothing is written while the kept queues are unread; retrying would never end.
      if (!queuesLoaded || keeping.has(sessionId)) return Effect.void;
      keeping.add(sessionId);
      return Effect.gen(function* () {
        for (
          let wait = 100;
          !(yield* locked(Effect.suspend(() => keepQueue(sessionId, queueOf(sessionId)))));
          wait = Math.min(wait * 2, 5_000)
        )
          yield* Effect.sleep(wait);
      }).pipe(
        logFailure("t3 gateway stopped trying to keep a queue", { sessionId }),
        Effect.ensuring(Effect.sync(() => keeping.delete(sessionId))),
        Effect.forkIn(hubScope),
        Effect.asVoid,
      );
    });
  return { changeKept, keepUntilKept, queueOf, steerableBy, viewOf };
};

export type QueueKeeping = ReturnType<typeof makeQueueKeeping>;
