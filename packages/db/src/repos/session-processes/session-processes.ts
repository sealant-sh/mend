import { PgClient } from "@effect/sql-pg";
import {
  SessionProcessId,
  type ServiceId,
  type SealantWorkspaceId,
  type SessionId,
} from "@mend/domain";
import {
  type ServiceLaunch,
  SessionProcess,
  type SessionProcessKind,
  type SessionProcessStatus,
} from "@mend/domain/workbench";
import { and, asc, desc, eq, inArray, isNull } from "drizzle-orm";
import { DateTime, Effect, Layer, Option } from "effect";
import * as Context from "effect/Context";

import { MendDB } from "../../client.ts";
import { notifyEvent } from "../../events.ts";
import { agentSessions, sessionProcesses } from "../../schema/workbench.ts";
import { checkHistoryFence } from "../history-fence.ts";
import { sessionInListedProject } from "../projects.ts";
import { type NewSessionProcess, toSessionProcess } from "../session-processes.ts";
import { decodeLaunch } from "./internal.ts";

/** The plural process index over a session's workspace (docs/SESSION-SERVICES.md): the agent, shells, and Services are each one row, independently attachable and independently settled. Live rows (`exitedAt IS NULL`) are the workspace's leases — the engine reclaims the container only when the last one ends. */
export interface SessionProcessesRepoShape {
  readonly create: (input: NewSessionProcess) => Effect.Effect<SessionProcess>;
  readonly byId: (id: SessionProcessId) => Effect.Effect<SessionProcess | null>;
  /** A Service attempt's recorded launch; null for other kinds and attempts from before 0143. */
  readonly launchOf: (id: SessionProcessId) => Effect.Effect<ServiceLaunch | null>;
  readonly byLaunchCorrelation: (correlationId: string) => Effect.Effect<SessionProcess | null>;
  readonly listForSession: (sessionId: SessionId) => Effect.Effect<ReadonlyArray<SessionProcess>>;
  /** Every row of several sessions in one read — list surfaces derive `currentAgent` from it. */
  readonly listForSessions: (
    sessionIds: ReadonlyArray<SessionId>,
  ) => Effect.Effect<ReadonlyArray<SessionProcess>>;
  readonly listForService: (serviceId: ServiceId) => Effect.Effect<ReadonlyArray<SessionProcess>>;
  readonly listLiveForWorkspace: (
    workspaceId: SealantWorkspaceId,
  ) => Effect.Effect<ReadonlyArray<SessionProcess>>;
  /**
   * Whether any process, live or ended, was ever recorded in the workspace: what Mend started in
   * it, by any session (a join's included).
   */
  readonly existsForWorkspace: (workspaceId: SealantWorkspaceId) => Effect.Effect<boolean>;
  /** Every live row across all workspaces — boot re-attaches watchers from this. */
  readonly listLive: () => Effect.Effect<ReadonlyArray<SessionProcess>>;
  /** Services newest-first, live AND recently ended — post-mortem logs address the dead. */
  readonly listRecentServices: () => Effect.Effect<ReadonlyArray<SessionProcess>>;
  /** Flip a LIVE row's observed state (reachable ⇄ unreachable, starting → running). */
  readonly setStatus: (id: SessionProcessId, status: SessionProcessStatus) => Effect.Effect<void>;
  /** Rename a live supporting process. The engine owns kind and label validation. */
  readonly setLabel: (id: SessionProcessId, label: string) => Effect.Effect<void>;
  readonly markExited: (
    id: SessionProcessId,
    outcome: "exited" | "stopped",
    exitCode: number | null,
  ) => Effect.Effect<void>;
  /** Reconcile: end every live row for a workspace (optionally some kinds). Exit codes unknown. */
  readonly reapLiveForWorkspace: (
    workspaceId: SealantWorkspaceId,
    kinds?: ReadonlyArray<SessionProcessKind>,
  ) => Effect.Effect<void>;
}

/** The plural process index over a session's workspace (docs/SESSION-SERVICES.md): the agent, shells, and Services are each one row, independently attachable and independently settled. Live rows (`exitedAt IS NULL`) are the workspace's leases — the engine reclaims the container only when the last one ends. */
export class SessionProcessesRepo extends Context.Service<
  SessionProcessesRepo,
  SessionProcessesRepoShape
>()("@mend/db/repos/session-processes/SessionProcessesRepo") {
  static readonly make: Effect.Effect<
    SessionProcessesRepoShape,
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
    const create = Effect.fnUntraced(function* ({ launch, ...input }: NewSessionProcess) {
      return yield* pg
        .withTransaction(
          Effect.gen(function* () {
            yield* checkHistoryFence(pg, input.sessionId).pipe(Effect.orDie);
            const [created] = yield* db
              .insert(sessionProcesses)
              .values({
                ...input,
                launchCwd: launch?.cwd ?? null,
                launchEnv: launch?.env ?? null,
                launchReady: launch?.ready ?? null,
                launchDepends: launch?.depends ?? null,
                id: input.id ?? SessionProcessId.make(crypto.randomUUID()),
                harness: input.harness ?? null,
                providerSessionId: input.providerSessionId ?? null,
                launchCorrelationId: input.launchCorrelationId ?? null,
                serviceId: input.serviceId ?? null,
                attemptOrdinal: input.attemptOrdinal ?? null,
                protocolOptions: input.protocolOptions ?? null,
                status: input.status ?? "running",
                runsAs: input.runsAs ?? null,
              })
              .returning()
              .pipe(Effect.orDie);
            if (created === undefined)
              return yield* Effect.die(new Error("session process insert returned no row"));
            yield* notify(created.sessionId);
            return toSessionProcess(created);
          }),
        )
        .pipe(Effect.orDie);
    });
    const setStatus = Effect.fnUntraced(function* (
      id: SessionProcessId,
      status: SessionProcessStatus,
    ) {
      const rows = yield* db
        .update(sessionProcesses)
        .set({ status, updatedAt: yield* DateTime.nowAsDate })
        .where(and(eq(sessionProcesses.id, id), isNull(sessionProcesses.exitedAt)))
        .returning({ sessionId: sessionProcesses.sessionId })
        .pipe(Effect.orDie);
      const first = rows[0];
      if (first !== undefined) yield* notify(first.sessionId);
    });
    const byId = Effect.fnUntraced(function* (id: SessionProcessId) {
      const [row] = yield* db
        .select()
        .from(sessionProcesses)
        .where(eq(sessionProcesses.id, id))
        .limit(1)
        .pipe(Effect.orDie);
      return row === undefined ? null : toSessionProcess(row);
    });
    const launchOf = Effect.fnUntraced(function* (id: SessionProcessId) {
      const [row] = yield* db
        .select({
          cwd: sessionProcesses.launchCwd,
          env: sessionProcesses.launchEnv,
          ready: sessionProcesses.launchReady,
          depends: sessionProcesses.launchDepends,
        })
        .from(sessionProcesses)
        .where(eq(sessionProcesses.id, id))
        .limit(1)
        .pipe(Effect.orDie);
      if (row === undefined || row.ready === null) return null;
      return Option.getOrNull(
        Option.map(
          decodeLaunch(row),
          (launch): ServiceLaunch => ({
            ...launch,
            env: launch.env ?? {},
            depends: launch.depends ?? [],
          }),
        ),
      );
    });
    const byLaunchCorrelation = Effect.fnUntraced(function* (correlationId: string) {
      const [row] = yield* db
        .select()
        .from(sessionProcesses)
        .where(eq(sessionProcesses.launchCorrelationId, correlationId))
        .limit(1)
        .pipe(Effect.orDie);
      return row === undefined ? null : toSessionProcess(row);
    });
    const listForSession = Effect.fnUntraced(function* (sessionId: SessionId) {
      const rows = yield* db
        .select()
        .from(sessionProcesses)
        .where(eq(sessionProcesses.sessionId, sessionId))
        .orderBy(asc(sessionProcesses.createdAt))
        .pipe(Effect.orDie);
      return rows.map(toSessionProcess);
    });
    const listForSessions = Effect.fnUntraced(function* (sessionIds: ReadonlyArray<SessionId>) {
      if (sessionIds.length === 0) return [];
      const rows = yield* db
        .select()
        .from(sessionProcesses)
        .where(inArray(sessionProcesses.sessionId, [...sessionIds]))
        .orderBy(asc(sessionProcesses.createdAt))
        .pipe(Effect.orDie);
      return rows.map(toSessionProcess);
    });
    const listForService = Effect.fnUntraced(function* (serviceId: ServiceId) {
      const rows = yield* db
        .select()
        .from(sessionProcesses)
        .where(eq(sessionProcesses.serviceId, serviceId))
        .orderBy(asc(sessionProcesses.attemptOrdinal))
        .pipe(Effect.orDie);
      return rows.map(toSessionProcess);
    });
    const listLiveForWorkspace = Effect.fnUntraced(function* (workspaceId: SealantWorkspaceId) {
      const rows = yield* db
        .select()
        .from(sessionProcesses)
        .where(
          and(
            eq(sessionProcesses.sealantWorkspaceId, workspaceId),
            isNull(sessionProcesses.exitedAt),
          ),
        )
        .orderBy(asc(sessionProcesses.createdAt))
        .pipe(Effect.orDie);
      return rows.map(toSessionProcess);
    });
    const existsForWorkspace = Effect.fnUntraced(function* (workspaceId: SealantWorkspaceId) {
      const rows = yield* db
        .select({ id: sessionProcesses.id })
        .from(sessionProcesses)
        .where(eq(sessionProcesses.sealantWorkspaceId, workspaceId))
        .limit(1)
        .pipe(Effect.orDie);
      return rows.length > 0;
    });
    const listRecentServices = Effect.fnUntraced(function* () {
      const rows = yield* db
        .select()
        .from(sessionProcesses)
        .where(eq(sessionProcesses.kind, "service"))
        .orderBy(desc(sessionProcesses.createdAt))
        .limit(100)
        .pipe(Effect.orDie);
      return rows.map(toSessionProcess);
    });
    const listLive = Effect.fnUntraced(function* () {
      const rows = yield* db
        .select()
        .from(sessionProcesses)
        .where(
          and(
            isNull(sessionProcesses.exitedAt),
            sessionInListedProject(db, sessionProcesses.sessionId),
          ),
        )
        .orderBy(asc(sessionProcesses.createdAt))
        .pipe(Effect.orDie);
      return rows.map(toSessionProcess);
    });
    const setLabel = Effect.fnUntraced(function* (id: SessionProcessId, label: string) {
      const rows = yield* db
        .update(sessionProcesses)
        .set({ label, updatedAt: yield* DateTime.nowAsDate })
        .where(and(eq(sessionProcesses.id, id), isNull(sessionProcesses.exitedAt)))
        .returning({ sessionId: sessionProcesses.sessionId })
        .pipe(Effect.orDie);
      const first = rows[0];
      if (first !== undefined) yield* notify(first.sessionId);
    });
    const markExited = Effect.fnUntraced(function* (
      id: SessionProcessId,
      outcome: "exited" | "stopped",
      exitCode: number | null,
    ) {
      const now = yield* DateTime.nowAsDate;
      const rows = yield* db
        .update(sessionProcesses)
        .set({ status: outcome, exitCode, exitedAt: now, updatedAt: now, waiting: null })
        .where(and(eq(sessionProcesses.id, id), isNull(sessionProcesses.exitedAt)))
        .returning({ sessionId: sessionProcesses.sessionId })
        .pipe(Effect.orDie);
      const first = rows[0];
      if (first !== undefined) yield* notify(first.sessionId);
    });
    const reapLiveForWorkspace = Effect.fnUntraced(function* (
      workspaceId: SealantWorkspaceId,
      kinds?: ReadonlyArray<SessionProcessKind>,
    ) {
      const now = yield* DateTime.nowAsDate;
      const rows = yield* db
        .update(sessionProcesses)
        .set({ status: "exited", exitedAt: now, updatedAt: now, waiting: null })
        .where(
          and(
            eq(sessionProcesses.sealantWorkspaceId, workspaceId),
            isNull(sessionProcesses.exitedAt),
            ...(kinds === undefined ? [] : [inArray(sessionProcesses.kind, [...kinds])]),
          ),
        )
        .returning({ sessionId: sessionProcesses.sessionId })
        .pipe(Effect.orDie);
      for (const sessionId of new Set(rows.map((row) => row.sessionId))) {
        yield* notify(sessionId);
      }
    });
    return SessionProcessesRepo.of({
      create,
      byId,
      launchOf,
      byLaunchCorrelation,
      listForSession,
      listForSessions,
      listForService,
      listLiveForWorkspace,
      existsForWorkspace,
      listLive,
      listRecentServices,
      setStatus,
      setLabel,
      markExited,
      reapLiveForWorkspace,
    });
  });
  static readonly layer: Layer.Layer<SessionProcessesRepo, never, MendDB | PgClient.PgClient> =
    Layer.effect(this, this.make);
}
