import { PgClient } from "@effect/sql-pg";
import {
  type SealantRunId,
  type SealantWorkspaceId,
  SessionId,
  WorkspaceImage,
} from "@mend/domain";
import {
  type BoatKeyChoice,
  type ComputeNodeRuntime,
  type EffortLevel,
  SessionDotfiles,
  type NativeIngestCursor,
  type SessionExtraMount,
  type SessionReferenceMount,
  type SessionMode,
} from "@mend/domain/workbench";
import { and, eq, sql } from "drizzle-orm";
import { DateTime, Effect, Layer } from "effect";
import * as Context from "effect/Context";

import { MendDB } from "../../client.ts";
import { notifyEvent } from "../../events.ts";
import { agentSessions } from "../../schema/workbench.ts";
import { notifyIn } from "./internal.ts";
import { makeSessionLaunchLog, type SessionLaunchLogShape } from "./session-launch-log.ts";

/** What each launch recorded on its session: the run and workspace, the workspace's TTL, the image, dotfiles, Boat key, mounts, harness, model and mode, the native ingest cursor, and the launch log. */
export interface SessionLaunchRecordsRepoShape extends SessionLaunchLogShape {
  /** The session's run (null: a workspace held with no agent, which has none) and workspace. */
  readonly setSealantIds: (
    id: SessionId,
    sealantRunId: SealantRunId | null,
    workspaceId: SealantWorkspaceId,
    executorNode?: {
      readonly nodeId: string;
      readonly nodeName: string | null;
      readonly runtime: ComputeNodeRuntime | null;
    } | null,
  ) => Effect.Effect<void>;
  /** Persist the platform-returned expiry only if this is still the session's workspace. */
  readonly recordWorkspaceTtlRenewal: (
    id: SessionId,
    workspaceId: SealantWorkspaceId,
    expiresAt: Date | null,
    renewedAt: Date,
  ) => Effect.Effect<void>;
  /** Preserve the last known expiry while recording a failed renewal for the same workspace. */
  readonly recordWorkspaceTtlRenewalFailure: (
    id: SessionId,
    workspaceId: SealantWorkspaceId,
    error: string,
    failedAt: Date,
  ) => Effect.Effect<void>;
  /** The PTY session id — how a client reattaches to the live terminal. */
  readonly setSealantSessionId: (id: SessionId, sealantSessionId: string) => Effect.Effect<void>;
  /** The image this session actually launched with — stamped at launch, a recorded fact. */
  readonly setWorkspaceImage: (id: SessionId, image: WorkspaceImage) => Effect.Effect<void>;
  /** The dotfiles this session actually launched with — stamped at launch, a recorded fact. */
  readonly setDotfiles: (id: SessionId, dotfiles: SessionDotfiles) => Effect.Effect<void>;
  /** Which Boat key this session's workspace was created on (SLNT-797), stamped at launch. */
  readonly setBoatKey: (id: SessionId, boatKey: BoatKeyChoice | null) => Effect.Effect<void>;
  readonly setProviderSessionId: (id: SessionId, providerId: string) => Effect.Effect<void>;
  /**
   * How the session's agent runs (SLNT-1235): written when a launch starts and at every
   * switch between conversation and terminal.
   */
  readonly setMode: (id: SessionId, mode: SessionMode) => Effect.Effect<void>;
  /** Mode-switch backfill bookkeeping — not part of the Session surface. */
  readonly nativeIngestCursor: (id: SessionId) => Effect.Effect<NativeIngestCursor | null>;
  readonly setNativeIngestCursor: (
    id: SessionId,
    cursor: NativeIngestCursor,
  ) => Effect.Effect<void>;
  /** What launch actually mounted beside the worktree — recorded once, at launch. */
  readonly setReferenceMounts: (
    id: SessionId,
    mounts: ReadonlyArray<SessionReferenceMount>,
  ) => Effect.Effect<void>;
  /** The project folders launch actually bound — recorded once, at launch. */
  readonly setExtraMounts: (
    id: SessionId,
    mounts: ReadonlyArray<SessionExtraMount>,
  ) => Effect.Effect<void>;
  readonly setHarness: (id: SessionId, harness: string) => Effect.Effect<void>;
  /**
   * The model and effort a launch resolved for the session (docs/models-audit.md): written
   * before the harness starts, so the row says what runs even while the workspace builds.
   */
  readonly setLaunchOptions: (
    id: SessionId,
    options: { readonly model: string | null; readonly effort: EffortLevel | null },
  ) => Effect.Effect<void>;
  /** Stamp the current executor's start — what the platform's cap counts from. */
  readonly setExecutorStartedAt: (id: SessionId, at: Date) => Effect.Effect<void>;
}

/** What each launch recorded on its session: the run and workspace, the workspace's TTL, the image, dotfiles, Boat key, mounts, harness, model and mode, the native ingest cursor, and the launch log. */
export class SessionLaunchRecordsRepo extends Context.Service<
  SessionLaunchRecordsRepo,
  SessionLaunchRecordsRepoShape
>()("@mend/db/repos/agent-sessions/SessionLaunchRecordsRepo") {
  static readonly make: Effect.Effect<
    SessionLaunchRecordsRepoShape,
    never,
    MendDB | PgClient.PgClient
  > = Effect.gen(function* () {
    const db = yield* MendDB;
    const pg = yield* PgClient.PgClient;
    const notify = notifyIn(db, pg);
    const setSealantIds = Effect.fnUntraced(function* (
      id: SessionId,
      sealantRunId: SealantRunId | null,
      workspaceId: SealantWorkspaceId,
      executorNode?: {
        readonly nodeId: string;
        readonly nodeName: string | null;
        readonly runtime: ComputeNodeRuntime | null;
      } | null,
    ) {
      // The launch and runtime recorded for the executor stay only while the row still names
      // its workspace: a session that joins another's executor names none of its own, unless
      // joining a paired-node executor (whose node identity propagates so single-owner guards
      // and UI badges remain accurate on every joined conversation).
      const sameExecutor = sql`${agentSessions.sealantWorkspaceId} IS NOT DISTINCT FROM ${workspaceId}`;
      yield* db
        .update(agentSessions)
        .set({
          sealantRunId,
          sealantWorkspaceId: workspaceId,
          executorLaunchId: sql`CASE WHEN ${sameExecutor} THEN ${agentSessions.executorLaunchId} END`,
          executorResourceId: sql`CASE WHEN ${sameExecutor} THEN ${agentSessions.executorResourceId} END`,
          ...(executorNode === undefined
            ? {
                executorNodeId: sql`CASE WHEN ${sameExecutor} THEN ${agentSessions.executorNodeId} END`,
                executorNodeName: sql`CASE WHEN ${sameExecutor} THEN ${agentSessions.executorNodeName} END`,
                executorNodeRuntime: sql`CASE WHEN ${sameExecutor} THEN ${agentSessions.executorNodeRuntime} END`,
              }
            : {
                executorNodeId: executorNode?.nodeId ?? null,
                executorNodeName: executorNode?.nodeName ?? null,
                executorNodeRuntime: executorNode?.runtime ?? null,
              }),
          workspaceExpiresAt: null,
          workspaceTtlRenewedAt: null,
          workspaceTtlRenewalFailedAt: null,
          workspaceTtlRenewalError: null,
          lastSeenSequence: 0n,
          updatedAt: yield* DateTime.nowAsDate,
        })
        .where(eq(agentSessions.id, id))
        .pipe(Effect.orDie);
    });
    const recordWorkspaceTtlRenewal = Effect.fnUntraced(function* (
      id: SessionId,
      workspaceId: SealantWorkspaceId,
      expiresAt: Date | null,
      renewedAt: Date,
    ) {
      const rows = yield* db
        .update(agentSessions)
        .set({
          workspaceExpiresAt: expiresAt,
          workspaceTtlRenewedAt: renewedAt,
          workspaceTtlRenewalFailedAt: null,
          workspaceTtlRenewalError: null,
          updatedAt: renewedAt,
        })
        .where(and(eq(agentSessions.id, id), eq(agentSessions.sealantWorkspaceId, workspaceId)))
        .returning({ id: agentSessions.id })
        .pipe(Effect.orDie);
      if (rows.length > 0) yield* notify(id);
    });
    const recordWorkspaceTtlRenewalFailure = Effect.fnUntraced(function* (
      id: SessionId,
      workspaceId: SealantWorkspaceId,
      error: string,
      failedAt: Date,
    ) {
      const rows = yield* db
        .update(agentSessions)
        .set({
          workspaceTtlRenewalFailedAt: failedAt,
          workspaceTtlRenewalError: error,
          updatedAt: failedAt,
        })
        .where(and(eq(agentSessions.id, id), eq(agentSessions.sealantWorkspaceId, workspaceId)))
        .returning({ id: agentSessions.id })
        .pipe(Effect.orDie);
      if (rows.length > 0) yield* notify(id);
    });
    const setSealantSessionId = Effect.fnUntraced(function* (
      id: SessionId,
      sealantSessionId: string,
    ) {
      yield* db
        .update(agentSessions)
        .set({ sealantSessionId, updatedAt: yield* DateTime.nowAsDate })
        .where(eq(agentSessions.id, id))
        .pipe(Effect.orDie);
    });
    const setWorkspaceImage = Effect.fnUntraced(function* (id: SessionId, image: WorkspaceImage) {
      yield* db
        .update(agentSessions)
        .set({ workspaceImage: image, updatedAt: yield* DateTime.nowAsDate })
        .where(eq(agentSessions.id, id))
        .pipe(Effect.orDie);
    });
    const setDotfiles = Effect.fnUntraced(function* (id: SessionId, dotfiles: SessionDotfiles) {
      yield* db
        .update(agentSessions)
        .set({ dotfiles, updatedAt: yield* DateTime.nowAsDate })
        .where(eq(agentSessions.id, id))
        .pipe(Effect.orDie);
    });
    const setBoatKey = Effect.fnUntraced(function* (id: SessionId, boatKey: BoatKeyChoice | null) {
      yield* db
        .update(agentSessions)
        .set({ boatKey, updatedAt: yield* DateTime.nowAsDate })
        .where(eq(agentSessions.id, id))
        .pipe(Effect.orDie);
    });
    const setProviderSessionId = Effect.fnUntraced(function* (id: SessionId, providerId: string) {
      yield* db
        .update(agentSessions)
        .set({ providerSessionId: providerId, updatedAt: yield* DateTime.nowAsDate })
        .where(eq(agentSessions.id, id))
        .pipe(Effect.orDie);
    });
    const nativeIngestCursor = Effect.fnUntraced(function* (id: SessionId) {
      const [row] = yield* db
        .select({ nativeIngestCursor: agentSessions.nativeIngestCursor })
        .from(agentSessions)
        .where(eq(agentSessions.id, id))
        .limit(1)
        .pipe(Effect.orDie);
      return row?.nativeIngestCursor ?? null;
    });
    const setMode = Effect.fnUntraced(function* (id: SessionId, mode: SessionMode) {
      const rows = yield* db
        .update(agentSessions)
        .set({ mode, updatedAt: yield* DateTime.nowAsDate })
        .where(and(eq(agentSessions.id, id), sql`${agentSessions.mode} IS DISTINCT FROM ${mode}`))
        .returning({ projectId: agentSessions.projectId })
        .pipe(Effect.orDie);
      const row = rows[0];
      if (row !== undefined)
        yield* notifyEvent(pg, { type: "session", sessionId: id, projectId: row.projectId });
    });
    const setNativeIngestCursor = Effect.fnUntraced(function* (
      id: SessionId,
      cursor: NativeIngestCursor,
    ) {
      yield* db
        .update(agentSessions)
        .set({ nativeIngestCursor: cursor, updatedAt: yield* DateTime.nowAsDate })
        .where(eq(agentSessions.id, id))
        .pipe(Effect.orDie);
    });
    const setReferenceMounts = Effect.fnUntraced(function* (
      id: SessionId,
      mounts: ReadonlyArray<SessionReferenceMount>,
    ) {
      yield* db
        .update(agentSessions)
        .set({ referenceMounts: mounts, updatedAt: yield* DateTime.nowAsDate })
        .where(eq(agentSessions.id, id))
        .pipe(Effect.orDie);
    });
    const setExtraMounts = Effect.fnUntraced(function* (
      id: SessionId,
      mounts: ReadonlyArray<SessionExtraMount>,
    ) {
      yield* db
        .update(agentSessions)
        .set({ extraMounts: mounts, updatedAt: yield* DateTime.nowAsDate })
        .where(eq(agentSessions.id, id))
        .pipe(Effect.orDie);
    });
    const setHarness = Effect.fnUntraced(function* (id: SessionId, harness: string) {
      yield* db
        .update(agentSessions)
        .set({ harness, updatedAt: yield* DateTime.nowAsDate })
        .where(eq(agentSessions.id, id))
        .pipe(Effect.orDie);
      yield* notify(id);
    });
    const setLaunchOptions = Effect.fnUntraced(function* (
      id: SessionId,
      options: { readonly model: string | null; readonly effort: EffortLevel | null },
    ) {
      yield* db
        .update(agentSessions)
        .set({
          model: options.model,
          effort: options.effort,
          updatedAt: yield* DateTime.nowAsDate,
        })
        .where(eq(agentSessions.id, id))
        .pipe(Effect.orDie);
      yield* notify(id);
    });
    const setExecutorStartedAt = Effect.fnUntraced(function* (id: SessionId, at: Date) {
      yield* db
        .update(agentSessions)
        .set({ executorStartedAt: at })
        .where(eq(agentSessions.id, id))
        .pipe(Effect.orDie);
    });
    return SessionLaunchRecordsRepo.of({
      ...makeSessionLaunchLog(db),
      setSealantIds,
      recordWorkspaceTtlRenewal,
      recordWorkspaceTtlRenewalFailure,
      setSealantSessionId,
      setWorkspaceImage,
      setDotfiles,
      setBoatKey,
      setProviderSessionId,
      setMode,
      nativeIngestCursor,
      setNativeIngestCursor,
      setReferenceMounts,
      setExtraMounts,
      setHarness,
      setLaunchOptions,
      setExecutorStartedAt,
    });
  });
  static readonly layer: Layer.Layer<SessionLaunchRecordsRepo, never, MendDB | PgClient.PgClient> =
    Layer.effect(this, this.make);
}
