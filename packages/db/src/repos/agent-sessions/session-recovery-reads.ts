import type { SessionId, SessionProcessId } from "@mend/domain";
import type { Session, SessionProcess } from "@mend/domain/workbench";
import { asc, eq } from "drizzle-orm";
import { Effect, Layer } from "effect";
import * as Context from "effect/Context";

import { MendDB } from "../../client.ts";
import { failTransientStorage, type StorageUnavailable } from "../../errors.ts";
import { agentSessions, sessionProcesses } from "../../schema/workbench.ts";
import { SessionNotFoundError } from "../agent-sessions.ts";
import { toSessionProcess } from "../session-processes.ts";
import { toSession } from "./internal.ts";

/**
 * The session and process reads of code that waits storage out instead of failing: boot repairs
 * rehydrating an agent, and supervision following a run through a Postgres restart. Each fails
 * with `StorageUnavailable` while storage is away, which those callers retry, where
 * `SessionsRepo.byId` and `SessionProcessesRepo` die as every other caller wants.
 */
export interface SessionRecoveryReadsRepoShape {
  /** The session row, as `SessionsRepo.byId` reads it. */
  readonly session: (
    id: SessionId,
  ) => Effect.Effect<Session, SessionNotFoundError | StorageUnavailable>;
  /** The process row, or null when there is none. */
  readonly process: (id: SessionProcessId) => Effect.Effect<SessionProcess | null, StorageUnavailable>;
  /** Every process of the session, oldest first, as `SessionProcessesRepo.listForSession`. */
  readonly processesOf: (
    sessionId: SessionId,
  ) => Effect.Effect<ReadonlyArray<SessionProcess>, StorageUnavailable>;
}

export class SessionRecoveryReadsRepo extends Context.Service<
  SessionRecoveryReadsRepo,
  SessionRecoveryReadsRepoShape
>()("@mend/db/repos/agent-sessions/session-recovery-reads/SessionRecoveryReadsRepo") {
  static readonly make: Effect.Effect<SessionRecoveryReadsRepoShape, never, MendDB> = Effect.gen(
    function* () {
      const db = yield* MendDB;
      const session = Effect.fnUntraced(
        function* (id: SessionId) {
          const [row] = yield* db
            .select()
            .from(agentSessions)
            .where(eq(agentSessions.id, id))
            .limit(1)
            .pipe(failTransientStorage("SessionRecoveryReadsRepo.session"));
          if (row === undefined) return yield* new SessionNotFoundError({ sessionId: id });
          return toSession(row);
        },
      );
      const process = Effect.fnUntraced(function* (id: SessionProcessId) {
        const [row] = yield* db
          .select()
          .from(sessionProcesses)
          .where(eq(sessionProcesses.id, id))
          .limit(1);
        return row === undefined ? null : toSessionProcess(row);
      }, failTransientStorage("SessionRecoveryReadsRepo.process"));
      const processesOf = Effect.fnUntraced(function* (sessionId: SessionId) {
        const rows = yield* db
          .select()
          .from(sessionProcesses)
          .where(eq(sessionProcesses.sessionId, sessionId))
          .orderBy(asc(sessionProcesses.createdAt));
        return rows.map(toSessionProcess);
      }, failTransientStorage("SessionRecoveryReadsRepo.processesOf"));
      return SessionRecoveryReadsRepo.of({ session, process, processesOf });
    },
  );

  static readonly layer: Layer.Layer<SessionRecoveryReadsRepo, never, MendDB> = Layer.effect(
    this,
    this.make,
  );
}
