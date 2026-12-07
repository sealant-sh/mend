import { PgClient } from "@effect/sql-pg";
import { SessionId, WorkspaceImage } from "@mend/domain";
import {
  captureAnswerReplaces,
  decodeOptionalComputePlacementTarget,
  OrganizationRole,
  LivePerson,
  Session,
  SessionDotfiles,
  type SessionStatus,
  withUnsavedAnswer,
} from "@mend/domain/workbench";
import { eq, getTableColumns, inArray, isNull, sql } from "drizzle-orm";
import { Effect, Schema } from "effect";

import { type MendDatabase } from "../../client.ts";
import { notifyEvent } from "../../events.ts";
import {
  agentSessions,
  executorCaptureEvidence,
  projects,
  type StoredUnsavedAnswer,
} from "../../schema/workbench.ts";
import {
  type CaptureObservation,
  type CaptureSavedObservation,
  type CaptureUnsavedObservation,
  type ExecutorCaptureAnswer,
  type ExecutorCaptureEvidence,
} from "../agent-sessions.ts";
import { projectListed } from "../projects.ts";

/**
 * The executor's evidence once `answer` is weighed against what it keeps: a saved answer replaces
 * the kept one unless the executor made it before (`captureAnswerReplaces`); an unsaved one is
 * added to the kept ones, and only an answer made strictly after one ever removes it
 * (`withUnsavedAnswer`, cross-repo decision 25).
 */
export const mergedEvidence = (
  kept: ExecutorCaptureEvidence | null,
  answer: ExecutorCaptureAnswer,
): {
  readonly saved: CaptureSavedObservation | null;
  readonly unsaved: ReadonlyArray<CaptureUnsavedObservation>;
} => ({
  saved:
    answer.saved !== undefined &&
    (kept?.saved === null ||
      kept === null ||
      captureAnswerReplaces(answer.saved.position, kept.saved?.position))
      ? answer.saved
      : (kept?.saved ?? null),
  unsaved:
    answer.unsaved === undefined
      ? (kept?.unsaved ?? [])
      : withUnsavedAnswer(kept?.unsaved ?? [], answer.unsaved),
});

/**
 * The columns that keep an executor's unsaved answers: all of them (`unsaved_answers`), and the
 * latest received again in `unsaved_*` for display.
 */
export const unsavedColumns = (unsaved: ReadonlyArray<CaptureUnsavedObservation>) => {
  const latest = unsaved.at(-1) ?? null;
  return {
    unsavedAt: latest?.at ?? null,
    unsavedDetail: latest?.words ?? null,
    unsavedPosition: latest?.position ?? null,
    unsavedAnswers: unsaved.map(
      (answer): StoredUnsavedAnswer => ({
        at: answer.at.toISOString(),
        words: answer.words,
        position: answer.position ?? null,
      }),
    ),
  };
};

export const decodeWorkspaceImage = Schema.decodeUnknownSync(WorkspaceImage);

export const decodeSessionDotfiles = Schema.decodeUnknownSync(SessionDotfiles);

/** The overdue step an observation reports, as the session's columns hold it (0093). */
export const overdueColumns = (observation: CaptureObservation) =>
  observation.overdue === undefined
    ? {}
    : observation.overdue === null
      ? {
          captureOverdueStep: null,
          captureOverdueSince: null,
          captureOverdueRunningMs: null,
          captureOverdueBoundMs: null,
        }
      : {
          captureOverdueStep: observation.overdue.step,
          captureOverdueSince: observation.overdue.since,
          captureOverdueRunningMs: observation.overdue.runningMs,
          captureOverdueBoundMs: observation.overdue.boundMs,
        };

export const decodeRole = Schema.decodeUnknownSync(Schema.NullOr(OrganizationRole));

/** A person's role in the joined project's organization, as a subquery; null: not a member. */
export const roleIn = (userId: unknown) =>
  sql<string | null>`(SELECT m.role FROM organization_members m
    WHERE m.user_id = ${userId} AND m.organization_id = ${projects.organizationId})`;

export const LIVE_STATUSES: ReadonlySet<SessionStatus> = new Set([
  "starting",
  "running",
  "waiting",
]);

/** Every write of a live status takes the next `liveMark`, in the same statement. */
export const liveMarkFor = (status: SessionStatus) =>
  LIVE_STATUSES.has(status) ? { liveMark: sql`nextval('session_live_marks')` } : {};

/** The statuses of a session that has not ended: live, or still stopping. */
export const NOT_ENDED_STATUSES = ["starting", "running", "waiting", "idle", "stopping"] as const;

export const toSession = (row: typeof agentSessions.$inferSelect): Session =>
  new Session({
    ...row,
    workspaceImage: row.workspaceImage === null ? null : decodeWorkspaceImage(row.workspaceImage),
    dotfiles: row.dotfiles === null ? null : decodeSessionDotfiles(row.dotfiles),
    requestedPlacement:
      row.requestedPlacement === null
        ? null
        : decodeOptionalComputePlacementTarget(row.requestedPlacement),
  });

/**
 * The people with a process live in a session's executor as their own user (docs/adr/0016,
 * decision 13): `runs_as` is recorded only in a per-person executor, so a shared one lists nobody.
 * One correlated subquery on the live-process index (`session_processes_live_idx`), read in the
 * same statement as the session row.
 */
export const decodeLivePeople = Schema.decodeUnknownSync(Schema.Array(LivePerson));

export const decodeRetirementState = Schema.decodeUnknownSync(
  Schema.NullOr(Schema.Literals(["marked", "retiring"])),
);

export const toSessionView = (
  row: typeof agentSessions.$inferSelect & {
    readonly livePeople: unknown;
    readonly workspaceRetirement: unknown;
    readonly workspaceLauncherUserId: unknown;
  },
): Session => {
  const { livePeople, workspaceRetirement, workspaceLauncherUserId, ...session } = row;
  return new Session({
    ...session,
    workspaceImage:
      session.workspaceImage === null ? null : decodeWorkspaceImage(session.workspaceImage),
    dotfiles: session.dotfiles === null ? null : decodeSessionDotfiles(session.dotfiles),
    requestedPlacement:
      session.requestedPlacement === null
        ? null
        : decodeOptionalComputePlacementTarget(session.requestedPlacement),
    // Nobody live is the common case: no decode at all.
    livePeople:
      Array.isArray(livePeople) && livePeople.length === 0 ? [] : decodeLivePeople(livePeople),
    workspaceRetirement:
      workspaceRetirement === null ? null : decodeRetirementState(workspaceRetirement),
    workspaceLauncherUserId:
      typeof workspaceLauncherUserId === "string" ? workspaceLauncherUserId : null,
  });
};

/** The row's relaunch plan is still the one its writer read (null: none). */
export const plannedAs = (expected: string | null) =>
  expected === null
    ? isNull(agentSessions.captureDrainResume)
    : eq(agentSessions.captureDrainResume, expected);

/**
 * The people with a process live in the session's executor as their own user (docs/adr/0016,
 * decision 13), and its retirement's state (decision 14): correlated subqueries on the viewed
 * session rows only (the live-process index, `executor_retirements`' key), in the same
 * statement. `runs_as` is recorded only in a per-person executor, so a shared one lists
 * nobody. A person with no name reads "a member": their email is not shown.
 */
export const sessionViewColumns = {
  ...getTableColumns(agentSessions),
  livePeople: sql<unknown>`coalesce((
    select json_agg(json_build_object(
             'accountId', p.runs_as,
             'name', coalesce(nullif((select u.name from "user" u where u.id = p.runs_as), ''),
                              'a member')) order by p.runs_as)
    from (select distinct sp.runs_as from session_processes sp
          where sp.sealant_workspace_id = "agent_sessions"."sealant_workspace_id"
            and sp.exited_at is null and sp.runs_as is not null) p), '[]'::json)`,
  workspaceRetirement: sql<unknown>`(select r.state from executor_retirements r
    where r.workspace_id = "agent_sessions"."sealant_workspace_id")`,
  // Who launched the executor, as `executorSessionOf` finds it (0114's partial index).
  workspaceLauncherUserId: sql<unknown>`(select e.owner_user_id from agent_sessions e
    where e.sealant_workspace_id = "agent_sessions"."sealant_workspace_id"
      and e.executor_launch_id is not null
    order by e.executor_started_at desc nulls last limit 1)`,
};

/** An `executor_capture_evidence` row as the evidence it holds. */
export const evidenceOfRow = (
  workspaceId: string,
  row: typeof executorCaptureEvidence.$inferSelect,
): ExecutorCaptureEvidence => {
  return {
    workspaceId: row.workspaceId,
    launchId: row.launchId,
    saved:
      row.savedAt === null
        ? null
        : {
            workspaceId,
            at: row.savedAt,
            n: row.savedN,
            epoch: row.savedEpoch,
            position: row.savedPosition,
          },
    unsaved: row.unsavedAnswers.map((answer) => ({
      workspaceId,
      at: new Date(answer.at),
      words: answer.words,
      position: answer.position,
    })),
    version: row.version,
  } satisfies ExecutorCaptureEvidence;
};

export const projectIdOfIn = (db: MendDatabase) =>
  Effect.fnUntraced(function* (id: SessionId) {
    const [row] = yield* db
      .select({ projectId: agentSessions.projectId })
      .from(agentSessions)
      .where(eq(agentSessions.id, id))
      .limit(1)
      .pipe(Effect.orDie);
    return row?.projectId ?? "";
  });

export const notifyIn = (db: MendDatabase, pg: PgClient.PgClient) => {
  const projectIdOf = projectIdOfIn(db);
  const notify = Effect.fnUntraced(function* (id: SessionId) {
    const projectId = yield* projectIdOf(id);
    yield* notifyEvent(pg, { type: "session", sessionId: id, projectId });
  });
  return notify;
};

export const listedSessionIn = (db: MendDatabase) =>
  inArray(
    agentSessions.projectId,
    db.select({ id: projects.id }).from(projects).where(projectListed),
  );
