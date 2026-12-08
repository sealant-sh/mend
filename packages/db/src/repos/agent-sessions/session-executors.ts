import { PgClient } from "@effect/sql-pg";
import { type SealantWorkspaceId, SessionId } from "@mend/domain";
import { type ComputeNodeRuntime, Session } from "@mend/domain/workbench";
import { and, eq, inArray, isNotNull, sql } from "drizzle-orm";
import { DateTime, Effect, Layer } from "effect";
import * as Context from "effect/Context";

import { MendDB } from "../../client.ts";
import { failTransientStorage, type StorageUnavailable } from "../../errors.ts";
import { agentSessions, projects } from "../../schema/workbench.ts";
import { type ExecutorAccess } from "../agent-sessions.ts";
import { projectListed } from "../projects.ts";
import { decodeRole, listedSessionIn, notifyIn, roleIn, toSession } from "./internal.ts";

/** The executors behind sessions: the workspace each launch accepted, its resource and create, who launched it, and who may reach it. */
export interface SessionExecutorsRepoShape {
  /**
   * The platform accepted this session's executor (capture mode): its workspace is the
   * session's from now on, before anything runs in it — a setup command, the harness — so a
   * launch that fails or is cut short after this still names the executor that may hold its
   * work. The run and the PTY follow once the harness starts (`setSealantIds`).
   */
  readonly recordAcceptedWorkspace: (
    id: SessionId,
    workspaceId: SealantWorkspaceId,
    executorStartedAt: Date,
    /** Its launch identity: the create's idempotency key (cross-repo decision 5). */
    launchId: string,
    /** Paired compute node hosting this executor (ADR 0030); null/omitted when on server compute. */
    node?: {
      readonly nodeId: string;
      readonly nodeName: string;
      readonly runtime: ComputeNodeRuntime;
    } | null,
  ) => Effect.Effect<void>;
  /**
   * The runtime identity of the executor in `workspaceId` (`details().runtime.resourceId`),
   * recorded only while that is still the session's workspace.
   */
  readonly recordExecutorResource: (
    id: SessionId,
    workspaceId: SealantWorkspaceId,
    resourceId: string,
  ) => Effect.Effect<void>;
  /**
   * An executor create is about to be asked under `key` (idempotent on the platform): until its
   * answer is on the row (`recordAcceptedWorkspace`) or it was refused (`clearExecutorCreate`),
   * an executor may exist that Mend has not seen.
   */
  readonly recordExecutorCreate: (id: SessionId, key: string) => Effect.Effect<void>;
  /** The create was refused: nothing was made under `key`. Only while `key` still stands. */
  readonly clearExecutorCreate: (id: SessionId, key: string) => Effect.Effect<void>;
  /**
   * Unplanned offline PC takeover (`ADR 0030 §5.C`, `SLNT-1589`): detach the fenced PC's workspace
   * pointer from the session row once `fenced_node_preservations` holds it durably, so the server
   * resume boots from capture `N` immediately instead of attempting a 10-minute drain of the
   * offline PC. CAS-guarded on `workspaceId`.
   */
  readonly clearFencedExecutor: (
    id: SessionId,
    workspaceId: SealantWorkspaceId,
  ) => Effect.Effect<void>;
  /** The key of the session's create not yet answered on the row, or null. */
  readonly executorCreateOf: (id: SessionId) => Effect.Effect<string | null>;
  /** Every session with a create not yet answered on its row. */
  readonly listExecutorCreates: () => Effect.Effect<
    ReadonlyArray<{ readonly sessionId: SessionId; readonly key: string }>
  >;
  /**
   * The session's current executor's runtime identity, with the workspace and the launch it
   * belongs to.
   */
  readonly executorResourceOf: (id: SessionId) => Effect.Effect<{
    readonly workspaceId: SealantWorkspaceId;
    readonly resourceId: string;
    readonly launchId: string | null;
  } | null>;
  /**
   * The session's current executor's launch identity, with its workspace (0083): what its
   * token and its `final_seal.executor` name. Null while the row names no workspace or no
   * launch was recorded for it.
   */
  readonly executorLaunchOf: (id: SessionId) => Effect.Effect<{
    readonly workspaceId: SealantWorkspaceId;
    readonly launchId: string;
  } | null>;
  /**
   * The session whose own launch made the executor in `workspaceId` (0083): its row names the
   * workspace under a launch of its own. A session that joined the executor names it with no
   * launch, so it is never the answer. Null when no row does: a create not recorded yet, a
   * standby before its claim, the co-located store. Whose platform identity a call about the
   * workspace runs as (`@mend/sessions` `WorkspaceCaller`).
   */
  readonly executorSessionOf: (
    workspaceId: SealantWorkspaceId,
  ) => Effect.Effect<Session | null, StorageUnavailable>;
  /**
   * Who launched each of these executors, by `executorSessionOf`'s rule, in one read: the owner
   * of the session whose own launch made it. The API fills `Session.workspaceLauncherUserId` with
   * it on every read that carries the field and did not compute it in the same statement (the
   * plain reads, retained additions). A workspace no row names a creator for is absent.
   */
  readonly launchersOf: (
    workspaceIds: ReadonlyArray<SealantWorkspaceId>,
  ) => Effect.Effect<ReadonlyMap<string, string>>;
  /**
   * In one read: who created the executor in `workspaceId` (as `executorSessionOf`), the facts
   * of its project that decide who may see it, and the creator's and `askerUserId`'s roles in
   * that project's organization (null: not a member of it). What `WorkspaceCaller` decides
   * whether to lend the creator's platform identity from. Null when no row names a creator.
   */
  readonly executorAccessOf: (
    workspaceId: SealantWorkspaceId,
    askerUserId: string,
  ) => Effect.Effect<ExecutorAccess | null, StorageUnavailable>;
}

/** The executors behind sessions: the workspace each launch accepted, its resource and create, who launched it, and who may reach it. */
export class SessionExecutorsRepo extends Context.Service<
  SessionExecutorsRepo,
  SessionExecutorsRepoShape
>()("@mend/db/repos/agent-sessions/SessionExecutorsRepo") {
  static readonly make: Effect.Effect<
    SessionExecutorsRepoShape,
    never,
    MendDB | PgClient.PgClient
  > = Effect.gen(function* () {
    const db = yield* MendDB;
    const pg = yield* PgClient.PgClient;
    const notify = notifyIn(db, pg);
    const listedSession = listedSessionIn(db);
    const recordAcceptedWorkspace = Effect.fnUntraced(function* (
      id: SessionId,
      workspaceId: SealantWorkspaceId,
      executorStartedAt: Date,
      launchId: string,
      node?: {
        readonly nodeId: string;
        readonly nodeName: string;
        readonly runtime: ComputeNodeRuntime;
      } | null,
    ) {
      yield* db
        .update(agentSessions)
        .set({
          sealantWorkspaceId: workspaceId,
          executorStartedAt,
          executorResourceId: null,
          executorCreateKey: null,
          executorLaunchId: launchId,
          executorNodeId: node?.nodeId ?? null,
          executorNodeName: node?.nodeName ?? null,
          executorNodeRuntime: node?.runtime ?? null,
          workspaceExpiresAt: null,
          workspaceTtlRenewedAt: null,
          workspaceTtlRenewalFailedAt: null,
          workspaceTtlRenewalError: null,
          updatedAt: yield* DateTime.nowAsDate,
        })
        .where(eq(agentSessions.id, id))
        .pipe(Effect.orDie);
      yield* notify(id);
    });
    const recordExecutorResource = Effect.fnUntraced(function* (
      id: SessionId,
      workspaceId: SealantWorkspaceId,
      resourceId: string,
    ) {
      yield* db
        .update(agentSessions)
        .set({ executorResourceId: resourceId })
        .where(and(eq(agentSessions.id, id), eq(agentSessions.sealantWorkspaceId, workspaceId)))
        .pipe(Effect.orDie);
    });
    const recordExecutorCreate = Effect.fnUntraced(function* (id: SessionId, key: string) {
      yield* db
        .update(agentSessions)
        .set({ executorCreateKey: key })
        .where(eq(agentSessions.id, id))
        .pipe(Effect.orDie);
    });
    const clearExecutorCreate = Effect.fnUntraced(function* (id: SessionId, key: string) {
      yield* db
        .update(agentSessions)
        .set({ executorCreateKey: null })
        .where(and(eq(agentSessions.id, id), eq(agentSessions.executorCreateKey, key)))
        .pipe(Effect.orDie);
    });
    const clearFencedExecutor = Effect.fnUntraced(function* (
      id: SessionId,
      workspaceId: SealantWorkspaceId,
    ) {
      yield* db
        .update(agentSessions)
        .set({
          sealantWorkspaceId: null,
          sealantRunId: null,
          sealantSessionId: null,
          executorLaunchId: null,
          executorResourceId: null,
          executorNodeId: null,
          executorNodeName: null,
          executorNodeRuntime: null,
          workspaceExpiresAt: null,
          workspaceTtlRenewedAt: null,
          workspaceTtlRenewalFailedAt: null,
          workspaceTtlRenewalError: null,
          updatedAt: yield* DateTime.nowAsDate,
        })
        .where(and(eq(agentSessions.id, id), eq(agentSessions.sealantWorkspaceId, workspaceId)))
        .pipe(Effect.orDie);
      yield* notify(id);
    });
    const executorCreateOf = Effect.fnUntraced(function* (id: SessionId) {
      const [row] = yield* db
        .select({ key: agentSessions.executorCreateKey })
        .from(agentSessions)
        .where(eq(agentSessions.id, id))
        .limit(1)
        .pipe(Effect.orDie);
      return row?.key ?? null;
    });
    const listExecutorCreates = Effect.fnUntraced(function* () {
      const rows = yield* db
        .select({ sessionId: agentSessions.id, key: agentSessions.executorCreateKey })
        .from(agentSessions)
        .where(and(listedSession, isNotNull(agentSessions.executorCreateKey)))
        .pipe(Effect.orDie);
      return rows.flatMap((row) =>
        row.key === null ? [] : [{ sessionId: row.sessionId, key: row.key }],
      );
    });
    const executorResourceOf = Effect.fnUntraced(function* (id: SessionId) {
      const [row] = yield* db
        .select({
          workspaceId: agentSessions.sealantWorkspaceId,
          resourceId: agentSessions.executorResourceId,
          launchId: agentSessions.executorLaunchId,
        })
        .from(agentSessions)
        .where(eq(agentSessions.id, id))
        .limit(1)
        .pipe(Effect.orDie);
      if (row === undefined || row.workspaceId === null || row.resourceId === null) return null;
      return { workspaceId: row.workspaceId, resourceId: row.resourceId, launchId: row.launchId };
    });
    const executorLaunchOf = Effect.fnUntraced(function* (id: SessionId) {
      const [row] = yield* db
        .select({
          workspaceId: agentSessions.sealantWorkspaceId,
          launchId: agentSessions.executorLaunchId,
        })
        .from(agentSessions)
        .where(eq(agentSessions.id, id))
        .limit(1)
        .pipe(Effect.orDie);
      if (row === undefined || row.workspaceId === null || row.launchId === null) return null;
      return { workspaceId: row.workspaceId, launchId: row.launchId };
    });
    const executorSessionOf = Effect.fnUntraced(function* (workspaceId: SealantWorkspaceId) {
      const [row] = yield* db
        .select()
        .from(agentSessions)
        .where(
          and(
            eq(agentSessions.sealantWorkspaceId, workspaceId),
            isNotNull(agentSessions.executorLaunchId),
          ),
        )
        .orderBy(sql`${agentSessions.executorStartedAt} DESC NULLS LAST`)
        .limit(1);
      return row === undefined ? null : toSession(row);
    }, failTransientStorage("SessionExecutorsRepo.executorSessionOf"));
    const launchersOf = Effect.fnUntraced(function* (
      workspaceIds: ReadonlyArray<SealantWorkspaceId>,
    ) {
      if (workspaceIds.length === 0) return new Map<string, string>();
      const rows = yield* db
        .selectDistinctOn([agentSessions.sealantWorkspaceId], {
          workspaceId: agentSessions.sealantWorkspaceId,
          ownerUserId: agentSessions.ownerUserId,
        })
        .from(agentSessions)
        .where(
          and(
            inArray(agentSessions.sealantWorkspaceId, [...workspaceIds]),
            isNotNull(agentSessions.executorLaunchId),
          ),
        )
        .orderBy(
          agentSessions.sealantWorkspaceId,
          sql`${agentSessions.executorStartedAt} DESC NULLS LAST`,
        )
        .pipe(Effect.orDie);
      const launchers = new Map<string, string>();
      for (const row of rows) {
        if (row.workspaceId !== null && row.ownerUserId !== null) {
          launchers.set(row.workspaceId, row.ownerUserId);
        }
      }
      return launchers;
    });
    const executorAccessOf = Effect.fnUntraced(function* (
      workspaceId: SealantWorkspaceId,
      askerUserId: string,
    ) {
      const [row] = yield* db
        .select({
          creatorUserId: agentSessions.ownerUserId,
          organizationId: projects.organizationId,
          visibility: projects.visibility,
          createdByUserId: projects.createdByUserId,
          creatorRole: roleIn(agentSessions.ownerUserId),
          askerRole: roleIn(askerUserId),
        })
        .from(agentSessions)
        .innerJoin(projects, and(projectListed, eq(projects.id, agentSessions.projectId)))
        .where(
          and(
            eq(agentSessions.sealantWorkspaceId, workspaceId),
            isNotNull(agentSessions.executorLaunchId),
          ),
        )
        .orderBy(sql`${agentSessions.executorStartedAt} DESC NULLS LAST`)
        .limit(1);
      if (row === undefined || row.creatorUserId === null) return null;
      return {
        creatorUserId: row.creatorUserId,
        project: {
          organizationId: row.organizationId,
          visibility: row.visibility,
          createdByUserId: row.createdByUserId,
        },
        creatorRole: decodeRole(row.creatorRole),
        askerRole: decodeRole(row.askerRole),
      } satisfies ExecutorAccess;
    }, failTransientStorage("SessionExecutorsRepo.executorAccessOf"));
    return SessionExecutorsRepo.of({
      recordAcceptedWorkspace,
      recordExecutorResource,
      recordExecutorCreate,
      clearExecutorCreate,
      clearFencedExecutor,
      executorCreateOf,
      listExecutorCreates,
      executorResourceOf,
      executorLaunchOf,
      executorSessionOf,
      launchersOf,
      executorAccessOf,
    });
  });
  static readonly layer: Layer.Layer<SessionExecutorsRepo, never, MendDB | PgClient.PgClient> =
    Layer.effect(this, this.make);
}
