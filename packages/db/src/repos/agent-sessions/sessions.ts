import { PgClient } from "@effect/sql-pg";
import { SessionId } from "@mend/domain";
import { type ComputePlacementTarget, Session } from "@mend/domain/workbench";
import { and, asc, eq, isNotNull, isNull, sql } from "drizzle-orm";
import { DateTime, Effect, Layer } from "effect";
import * as Context from "effect/Context";

import { MendDB } from "../../client.ts";
import { notifyEvent } from "../../events.ts";
import { agentSessions, worktrees } from "../../schema/workbench.ts";
import { type NewSession, SessionNotFoundError } from "../agent-sessions.ts";
import { checkHistoryFence } from "../history-fence.ts";
import { endGrantsOf } from "../session-shared-control.ts";
import {
  listedSessionIn,
  notifyIn,
  sessionViewColumns,
  toSession,
  toSessionView,
} from "./internal.ts";

/** Session rows: created, found, labelled, shared, and removed now or once their workspace has gone. */
export interface SessionsRepoShape {
  readonly create: (session: NewSession) => Effect.Effect<Session>;
  readonly byId: (id: SessionId) => Effect.Effect<Session, SessionNotFoundError>;
  /** `byId` as the API's session view reads it: with its executor's live people, in one query. */
  readonly viewById: (id: SessionId) => Effect.Effect<Session, SessionNotFoundError>;
  readonly setLabel: (id: SessionId, label: string | null) => Effect.Effect<void>;
  /** The auto-namer's write: fills the label only while null; true when the write landed. */
  readonly setLabelIfUnset: (id: SessionId, label: string) => Effect.Effect<boolean>;
  /** Share control as `enabledByUserId`, or stop sharing with null; answers the updated row. */
  readonly setSharedControl: (
    id: SessionId,
    enabledByUserId: string | null,
  ) => Effect.Effect<Session, SessionNotFoundError>;
  /** Update the session's explicit compute placement preference (`server` or a paired node). */
  readonly setRequestedPlacement: (
    id: SessionId,
    requestedPlacement: ComputePlacementTarget | null,
  ) => Effect.Effect<void>;
  /** Hard delete — comments, checkpoints, follow-ups, change and tour cascade. */
  readonly remove: (id: SessionId) => Effect.Effect<void>;
  /** Removal asked while the workspace was up; the sweep removes the row once it has gone. */
  readonly requestRemoval: (id: SessionId, at: Date) => Effect.Effect<void>;
  /** Sessions whose removal waits on their workspace. */
  readonly listRemovalRequested: () => Effect.Effect<ReadonlyArray<Session>>;
}

/** Session rows: created, found, labelled, shared, and removed now or once their workspace has gone. */
export class SessionsRepo extends Context.Service<SessionsRepo, SessionsRepoShape>()(
  "@mend/db/repos/agent-sessions/SessionsRepo",
) {
  static readonly make: Effect.Effect<SessionsRepoShape, never, MendDB | PgClient.PgClient> =
    Effect.gen(function* () {
      const db = yield* MendDB;
      const pg = yield* PgClient.PgClient;
      const notify = notifyIn(db, pg);
      const create = Effect.fnUntraced(function* (session: NewSession) {
        const [row] = yield* db
          .insert(agentSessions)
          .values({
            ...session,
            worktreeSetId: sql`(SELECT ${worktrees.setId} FROM ${worktrees} WHERE ${worktrees.id} = ${session.worktreeId})`,
            recordHistoryComplete: true,
          })
          .returning()
          .pipe(Effect.orDie);
        if (row === undefined)
          return yield* Effect.die(new Error("session insert returned no row"));
        // The insert's own trigger (0166) records its owner in `worktree_session_owners`.
        const created = toSession(row);
        yield* notifyEvent(pg, {
          type: "session",
          sessionId: created.id,
          projectId: session.projectId,
        });
        return created;
      });
      const byId = Effect.fnUntraced(function* (id: SessionId) {
        const [row] = yield* db
          .select()
          .from(agentSessions)
          .where(eq(agentSessions.id, id))
          .limit(1)
          .pipe(Effect.orDie);
        if (row === undefined) return yield* new SessionNotFoundError({ sessionId: id });
        return toSession(row);
      });
      const listedSession = listedSessionIn(db);
      const viewById = Effect.fnUntraced(function* (id: SessionId) {
        const [row] = yield* db
          .select(sessionViewColumns)
          .from(agentSessions)
          .where(eq(agentSessions.id, id))
          .limit(1)
          .pipe(Effect.orDie);
        if (row === undefined) return yield* new SessionNotFoundError({ sessionId: id });
        return toSessionView(row);
      });
      /** A session is a continuous piece of work; the harness is the tool currently driving it. */
      const setLabel = Effect.fnUntraced(function* (id: SessionId, label: string | null) {
        yield* db
          .update(agentSessions)
          .set({ label, updatedAt: yield* DateTime.nowAsDate })
          .where(eq(agentSessions.id, id))
          .pipe(Effect.orDie);
        yield* notify(id);
      });
      const setSharedControl = Effect.fnUntraced(function* (
        id: SessionId,
        enabledByUserId: string | null,
      ) {
        // Off ends every grant to one person too (docs/adr/0026, decision 7): after it only the
        // owner steers, whatever a client that knows only on and off was showing.
        const [row] = yield* db
          .transaction((tx) =>
            Effect.gen(function* () {
              if (enabledByUserId === null) {
                yield* tx
                  .select({ id: agentSessions.id })
                  .from(agentSessions)
                  .where(eq(agentSessions.id, id))
                  .for("update");
                yield* endGrantsOf(tx, [id]);
              }
              return yield* tx
                .update(agentSessions)
                .set({
                  sharedControlEnabledByUserId: enabledByUserId,
                  sharedControlEnabledAt:
                    enabledByUserId === null ? null : yield* DateTime.nowAsDate,
                  // Once shared, always so for this session: turning it off keeps when it was first on.
                  ...(enabledByUserId === null
                    ? {}
                    : {
                        sharedControlEverAt: sql`COALESCE(${agentSessions.sharedControlEverAt}, now())`,
                      }),
                  updatedAt: yield* DateTime.nowAsDate,
                })
                .where(eq(agentSessions.id, id))
                .returning();
            }),
          )
          .pipe(Effect.orDie);
        if (row === undefined) return yield* new SessionNotFoundError({ sessionId: id });
        yield* notify(id);
        if (enabledByUserId === null) {
          yield* notifyEvent(pg, {
            type: "shared-control-off",
            sessionId: id,
            projectId: row.projectId,
            ownerUserId: row.ownerUserId,
          });
        }
        return toSession(row);
      });
      /**
       * The auto-namer's write: fills the label ONLY while it is still null,
       * so a user-typed label (or an earlier naming) always wins the race.
       * Returns whether the write landed.
       */
      const setLabelIfUnset = Effect.fnUntraced(function* (id: SessionId, label: string) {
        const rows = yield* db
          .update(agentSessions)
          .set({ label, updatedAt: yield* DateTime.nowAsDate })
          .where(and(eq(agentSessions.id, id), isNull(agentSessions.label)))
          .returning({ id: agentSessions.id })
          .pipe(Effect.orDie);
        if (rows.length === 0) return false;
        yield* notify(id);
        return true;
      });
      const setRequestedPlacement = Effect.fnUntraced(function* (
        id: SessionId,
        requestedPlacement: ComputePlacementTarget | null,
      ) {
        yield* db
          .update(agentSessions)
          .set({ requestedPlacement, updatedAt: yield* DateTime.nowAsDate })
          .where(eq(agentSessions.id, id))
          .pipe(Effect.orDie);
        yield* notify(id);
      });
      const remove = Effect.fnUntraced(function* (id: SessionId) {
        return yield* pg
          .withTransaction(
            Effect.gen(function* () {
              yield* checkHistoryFence(pg, id).pipe(Effect.orDie);
              const [row] = yield* db
                .delete(agentSessions)
                .where(eq(agentSessions.id, id))
                .returning({ projectId: agentSessions.projectId })
                .pipe(Effect.orDie);
              if (row !== undefined) {
                yield* notifyEvent(pg, {
                  type: "session",
                  sessionId: id,
                  projectId: row.projectId,
                });
              }
            }),
          )
          .pipe(Effect.orDie);
      });
      const requestRemoval = Effect.fnUntraced(function* (id: SessionId, at: Date) {
        yield* db
          .update(agentSessions)
          .set({
            removalRequestedAt: sql`COALESCE(${agentSessions.removalRequestedAt}, ${at})`,
            updatedAt: at,
          })
          .where(eq(agentSessions.id, id))
          .pipe(Effect.orDie);
        yield* notify(id);
      });
      const listRemovalRequested = Effect.fnUntraced(function* () {
        const rows = yield* db
          .select()
          .from(agentSessions)
          .where(and(listedSession, isNotNull(agentSessions.removalRequestedAt)))
          .orderBy(asc(agentSessions.removalRequestedAt))
          .pipe(Effect.orDie);
        return rows.map(toSession);
      });
      return SessionsRepo.of({
        create,
        byId,
        viewById,
        setLabel,
        setLabelIfUnset,
        setSharedControl,
        setRequestedPlacement,
        remove,
        requestRemoval,
        listRemovalRequested,
      });
    });
  static readonly layer: Layer.Layer<SessionsRepo, never, MendDB | PgClient.PgClient> =
    Layer.effect(this, this.make);
}
