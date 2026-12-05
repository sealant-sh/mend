import { PgClient } from "@effect/sql-pg";
import { SessionProcessId, type SealantRunId, type SessionId } from "@mend/domain";
import { AgentWait } from "@mend/domain/workbench";
import { and, eq, isNull, sql } from "drizzle-orm";
import { DateTime, Effect, Layer } from "effect";
import * as Context from "effect/Context";

import { MendDB } from "../../client.ts";
import { notifyEvent } from "../../events.ts";
import { agentSessions, sessionProcesses } from "../../schema/workbench.ts";
import { encodeWaiting } from "./internal.ts";

/** What was observed of a live process after it started: the harness's session id, its first output, a Service's reachability and host port, its platform PTY, and the agent's wait. */
export interface SessionProcessObservationsRepoShape {
  /** The harness's own session id, harvested when an agent process ends. */
  readonly setProviderSessionId: (
    id: SessionProcessId,
    providerSessionId: string,
  ) => Effect.Effect<void>;
  /**
   * Record the harness's session id on a live agent-pty row of `sessionId` that has none yet;
   * true when this call set it. Two reports racing for one row: only the first takes it.
   */
  readonly claimProviderSessionId: (
    id: SessionProcessId,
    sessionId: SessionId,
    providerSessionId: string,
  ) => Effect.Effect<boolean>;
  /**
   * Stamp when the process's record first carried output. Only the first stamp takes: true when
   * this call made it, false when the row already had one or is gone.
   */
  readonly markFirstOutput: (id: SessionProcessId, at: Date) => Effect.Effect<boolean>;
  /** Record that a probe saw this Service attempt answer; the first sighting stays. */
  readonly markReached: (id: SessionProcessId) => Effect.Effect<void>;
  /** Whether a probe ever saw this Service attempt answer. */
  readonly reached: (id: SessionProcessId) => Effect.Effect<boolean>;
  /** Record the bound host port once the listener exists (Services only). */
  readonly setHostPort: (id: SessionProcessId, hostPort: number) => Effect.Effect<void>;
  /** Point a LIVE row at a fresh platform PTY + run (Service restart keeps identity + URL). */
  readonly setSealantSessionId: (
    id: SessionProcessId,
    sealantSessionId: string,
    sealantRunId: SealantRunId | null,
  ) => Effect.Effect<void>;
  /**
   * Move the wait on a LIVE agent-pty row of `sessionId` from `from` to `to`, only while the row
   * still holds `from`; true when this call moved it. A wait is its kind, tool and `since`: every
   * decision about a wait reads only those, so two waits equal in all three are the same wait.
   * The ended-row guard is what keeps a report that arrives after the exit from bringing a wait
   * back.
   */
  readonly setWaiting: (
    id: SessionProcessId,
    sessionId: SessionId,
    from: AgentWait | null,
    to: AgentWait | null,
  ) => Effect.Effect<boolean>;
}

/** What was observed of a live process after it started: the harness's session id, its first output, a Service's reachability and host port, its platform PTY, and the agent's wait. */
export class SessionProcessObservationsRepo extends Context.Service<
  SessionProcessObservationsRepo,
  SessionProcessObservationsRepoShape
>()("@mend/db/repos/session-processes/SessionProcessObservationsRepo") {
  static readonly make: Effect.Effect<
    SessionProcessObservationsRepoShape,
    never,
    MendDB | PgClient.PgClient
  > = Effect.gen(function* () {
    const db = yield* MendDB;
    const pg = yield* PgClient.PgClient;
    /** Pointer events only — clients re-read through the API. */
    const notify = Effect.fnUntraced(function* (sessionId: SessionId) {
      const [row] = yield* db
        .select({ projectId: agentSessions.projectId })
        .from(agentSessions)
        .where(eq(agentSessions.id, sessionId))
        .limit(1)
        .pipe(Effect.orDie);
      yield* notifyEvent(pg, {
        type: "session-process",
        sessionId,
        projectId: row?.projectId ?? "",
      });
    });
    const setProviderSessionId = Effect.fnUntraced(function* (
      id: SessionProcessId,
      providerSessionId: string,
    ) {
      yield* db
        .update(sessionProcesses)
        .set({ providerSessionId, updatedAt: yield* DateTime.nowAsDate })
        .where(eq(sessionProcesses.id, id))
        .pipe(Effect.orDie);
    });
    const claimProviderSessionId = Effect.fnUntraced(function* (
      id: SessionProcessId,
      sessionId: SessionId,
      providerSessionId: string,
    ) {
      const rows = yield* db
        .update(sessionProcesses)
        .set({ providerSessionId, updatedAt: yield* DateTime.nowAsDate })
        .where(
          and(
            eq(sessionProcesses.id, id),
            eq(sessionProcesses.sessionId, sessionId),
            eq(sessionProcesses.kind, "agent-pty"),
            isNull(sessionProcesses.providerSessionId),
            isNull(sessionProcesses.exitedAt),
          ),
        )
        .returning({ id: sessionProcesses.id })
        .pipe(Effect.orDie);
      return rows.length > 0;
    });
    const markFirstOutput = Effect.fnUntraced(function* (id: SessionProcessId, at: Date) {
      const rows = yield* db
        .update(sessionProcesses)
        .set({ firstOutputAt: at, updatedAt: yield* DateTime.nowAsDate })
        .where(and(eq(sessionProcesses.id, id), isNull(sessionProcesses.firstOutputAt)))
        .returning({ sessionId: sessionProcesses.sessionId })
        .pipe(Effect.orDie);
      const first = rows[0];
      if (first === undefined) return false;
      yield* notify(first.sessionId);
      return true;
    });
    const markReached = Effect.fnUntraced(function* (id: SessionProcessId) {
      yield* db
        .update(sessionProcesses)
        .set({ reachedAt: yield* DateTime.nowAsDate })
        .where(and(eq(sessionProcesses.id, id), isNull(sessionProcesses.reachedAt)))
        .pipe(Effect.orDie);
    });
    const reached = Effect.fnUntraced(function* (id: SessionProcessId) {
      const [row] = yield* db
        .select({ reachedAt: sessionProcesses.reachedAt })
        .from(sessionProcesses)
        .where(eq(sessionProcesses.id, id))
        .pipe(Effect.orDie);
      return row?.reachedAt != null;
    });
    const setHostPort = Effect.fnUntraced(function* (id: SessionProcessId, hostPort: number) {
      const rows = yield* db
        .update(sessionProcesses)
        .set({ hostPort, updatedAt: yield* DateTime.nowAsDate })
        .where(and(eq(sessionProcesses.id, id), isNull(sessionProcesses.exitedAt)))
        .returning({ sessionId: sessionProcesses.sessionId })
        .pipe(Effect.orDie);
      const first = rows[0];
      if (first !== undefined) yield* notify(first.sessionId);
    });
    const setSealantSessionId = Effect.fnUntraced(function* (
      id: SessionProcessId,
      sealantSessionId: string,
      sealantRunId: SealantRunId | null,
    ) {
      yield* db
        .update(sessionProcesses)
        .set({ sealantSessionId, sealantRunId, updatedAt: yield* DateTime.nowAsDate })
        .where(and(eq(sessionProcesses.id, id), isNull(sessionProcesses.exitedAt)))
        .pipe(Effect.orDie);
    });
    const setWaiting = Effect.fnUntraced(function* (
      id: SessionProcessId,
      sessionId: SessionId,
      from: AgentWait | null,
      to: AgentWait | null,
    ) {
      const held = sessionProcesses.waiting;
      const rows = yield* db
        .update(sessionProcesses)
        .set({
          waiting: to === null ? null : encodeWaiting(to),
          updatedAt: yield* DateTime.nowAsDate,
        })
        .where(
          and(
            eq(sessionProcesses.id, id),
            eq(sessionProcesses.sessionId, sessionId),
            eq(sessionProcesses.kind, "agent-pty"),
            isNull(sessionProcesses.exitedAt),
            from === null
              ? isNull(held)
              : sql`${held} ->> 'kind' = ${from.kind}
                  AND (${held} ->> 'tool') IS NOT DISTINCT FROM ${from.tool}::text
                  AND (${held} ->> 'since')::timestamptz = ${from.since.toISOString()}::timestamptz`,
          ),
        )
        .returning({ sessionId: sessionProcesses.sessionId })
        .pipe(Effect.orDie);
      if (rows.length === 0) return false;
      yield* notify(sessionId);
      return true;
    });
    return SessionProcessObservationsRepo.of({
      setProviderSessionId,
      claimProviderSessionId,
      markFirstOutput,
      markReached,
      reached,
      setHostPort,
      setSealantSessionId,
      setWaiting,
    });
  });
  static readonly layer: Layer.Layer<
    SessionProcessObservationsRepo,
    never,
    MendDB | PgClient.PgClient
  > = Layer.effect(this, this.make);
}
