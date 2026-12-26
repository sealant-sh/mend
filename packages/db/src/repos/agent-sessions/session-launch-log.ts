import type { SessionId } from "@mend/domain";
import {
  LAUNCH_LOG_MAX_ENTRIES,
  LaunchLogEntry,
  LaunchLogKind,
  type NewLaunchLogEntry,
} from "@mend/domain/workbench";
import { type SQL, asc, eq, sql } from "drizzle-orm";
import { Cause, DateTime, Effect, Schema } from "effect";

import type { MendDatabase } from "../../client.ts";
import { agentSessions, sessionLaunchEvents } from "../../schema/workbench.ts";

/**
 * A session's launch log (`LaunchLogEntry`): what Mend saw of the session's latest launch, one of
 * the launch's records (`SessionLaunchRecordsRepo`). Writes are best-effort: one that fails is
 * logged and never fails or delays the launch that made it.
 */
export interface SessionLaunchLogShape {
  /** A new launch: the session's earlier log is dropped and this entry is the first of the next. */
  readonly beginLaunchLog: (sessionId: SessionId, entry: NewLaunchLogEntry) => Effect.Effect<void>;
  /** An entry after the last one, unless the launch already holds `LAUNCH_LOG_MAX_ENTRIES`. */
  readonly appendLaunchLog: (sessionId: SessionId, entry: NewLaunchLogEntry) => Effect.Effect<void>;
  /**
   * `appendLaunchLog`, only while the session still reads `starting`: a failure written as the
   * session settles belongs in the log only when the launch never got its agent running.
   */
  readonly appendLaunchLogWhileStarting: (
    sessionId: SessionId,
    entry: NewLaunchLogEntry,
  ) => Effect.Effect<void>;
  /** The latest launch's entries, oldest first. */
  readonly launchLogOf: (sessionId: SessionId) => Effect.Effect<ReadonlyArray<LaunchLogEntry>>;
}

const isKind = Schema.is(LaunchLogKind);

const bestEffort =
  (what: string, sessionId: SessionId) =>
  <A, E>(write: Effect.Effect<A, E>): Effect.Effect<void> =>
    write.pipe(
      Effect.asVoid,
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.interrupt
          : Effect.logWarning(`session launch log: ${what} not written`).pipe(
              Effect.annotateLogs({ sessionId, cause: Cause.pretty(cause) }),
            ),
      ),
    );

/** The launch log over the database. */
export const makeSessionLaunchLog = (db: MendDatabase): SessionLaunchLogShape => {
  // One statement: the next number, only below the cap, and only while `condition` holds. Two
  // writers racing for one number keep the first; the log is a reading aid, not a record.
  const insertNext = (sessionId: SessionId, entry: NewLaunchLogEntry, condition: SQL) =>
    db.execute(sql`
      INSERT INTO ${sessionLaunchEvents} (session_id, seq, kind, words, detail)
      SELECT ${sessionId}, coalesce(max(seq), 0) + 1, ${entry.kind}, ${entry.words}, ${entry.detail}
      FROM ${sessionLaunchEvents}
      WHERE session_id = ${sessionId}
      HAVING count(*) < ${LAUNCH_LOG_MAX_ENTRIES} AND ${condition}
      ON CONFLICT DO NOTHING`);

  return {
    beginLaunchLog: (sessionId, entry) =>
      db
        .delete(sessionLaunchEvents)
        .where(eq(sessionLaunchEvents.sessionId, sessionId))
        .pipe(
          Effect.andThen(
            db
              .insert(sessionLaunchEvents)
              .values({ sessionId, seq: 1, ...entry })
              .onConflictDoNothing(),
          ),
          bestEffort("launch start", sessionId),
        ),
    appendLaunchLog: (sessionId, entry) =>
      insertNext(sessionId, entry, sql`true`).pipe(bestEffort(entry.kind, sessionId)),
    appendLaunchLogWhileStarting: (sessionId, entry) =>
      insertNext(
        sessionId,
        entry,
        sql`EXISTS (SELECT 1 FROM ${agentSessions} WHERE ${agentSessions.id} = ${sessionId} AND ${agentSessions.status} = 'starting')`,
      ).pipe(bestEffort(entry.kind, sessionId)),
    launchLogOf: Effect.fnUntraced(function* (sessionId: SessionId) {
      const rows = yield* db
        .select()
        .from(sessionLaunchEvents)
        .where(eq(sessionLaunchEvents.sessionId, sessionId))
        .orderBy(asc(sessionLaunchEvents.seq))
        .pipe(Effect.orDie);
      // A kind this build does not know (written by a newer one) is left out, not misread.
      return rows.flatMap((row) =>
        isKind(row.kind)
          ? [
              new LaunchLogEntry({
                seq: row.seq,
                at: row.at,
                kind: row.kind,
                words: row.words,
                detail: row.detail,
              }),
            ]
          : [],
      );
    }),
  };
};

/**
 * The launch log in memory, for tests: the same cap and order. `isStarting` says whether a session
 * still reads `starting` (`appendLaunchLogWhileStarting`); absent, every session does.
 */
export const sessionLaunchLogMemory = (
  isStarting: (sessionId: SessionId) => boolean = () => true,
): SessionLaunchLogShape => {
  const logs = new Map<SessionId, Array<LaunchLogEntry>>();
  const push = Effect.fnUntraced(function* (sessionId: SessionId, entry: NewLaunchLogEntry) {
    const at = yield* DateTime.nowAsDate;
    const log = logs.get(sessionId) ?? [];
    if (log.length >= LAUNCH_LOG_MAX_ENTRIES) return;
    log.push(new LaunchLogEntry({ seq: log.length + 1, at, ...entry }));
    logs.set(sessionId, log);
  });
  return {
    beginLaunchLog: (sessionId, entry) =>
      Effect.suspend(() => {
        logs.delete(sessionId);
        return push(sessionId, entry);
      }),
    appendLaunchLog: push,
    appendLaunchLogWhileStarting: (sessionId, entry) =>
      Effect.suspend(() => (isStarting(sessionId) ? push(sessionId, entry) : Effect.void)),
    launchLogOf: (sessionId) => Effect.sync(() => [...(logs.get(sessionId) ?? [])]),
  };
};
