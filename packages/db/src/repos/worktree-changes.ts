import { PgClient } from "@effect/sql-pg";
import {
  ChangeId,
  type ProjectId,
  type ProjectRepositoryId,
  type SessionId,
  type Sha,
  type WorktreeId,
} from "@mend/domain";
import { Change, type ChangePullRequest, type WorktreePullRequest } from "@mend/domain/workbench";
import {
  and,
  asc,
  count,
  desc,
  eq,
  inArray,
  isNotNull,
  isNull,
  ne,
  or,
  sql as query,
} from "drizzle-orm";
import { DateTime, Effect, Layer, Schema } from "effect";
import * as Context from "effect/Context";

import { MendDB } from "../client.ts";
import { notifyEvent } from "../events.ts";
import {
  agentSessions,
  changeLandings,
  followUps,
  projectRepositories,
  reviewComments,
  worktreeChanges,
  worktrees,
} from "../schema/workbench.ts";

export class SessionChangeNotFoundError extends Schema.TaggedError<SessionChangeNotFoundError>()(
  "SessionChangeNotFoundError",
  {
    id: Schema.String,
  },
) {}

/**
 * The DB-cheap facts a session list can carry without touching git: whether
 * the worktree's change row exists, how the review stands, whether a follow-up
 * waits. Still keyed per session — every session of a worktree carries the
 * same change annotation.
 */
export interface SessionAnnotationRow {
  readonly sessionId: string;
  readonly changeId: ChangeId | null;
  readonly openComments: number;
  readonly totalComments: number;
  readonly pendingFollowUp: boolean;
  /**
   * How many files the change has against its base, as last counted at a head refresh
   * (`recordFileCount`); null until one was counted.
   */
  readonly fileCount: number | null;
  /** The change's newest recorded pull request (docs/adr/0007-landing.md); null when none. */
  readonly pullRequest: ChangePullRequest | null;
  /**
   * The newest pull request of each repository's change in the session's worktree, in the project's
   * order (docs/adr/0032).
   */
  readonly pullRequests: ReadonlyArray<WorktreePullRequest>;
}

/** One repository's change in a worktree. */
export interface RepositoryChange {
  readonly change: Change;
  readonly repositoryId: ProjectRepositoryId;
  /**
   * The repository's name, which is also its folder in the workspace; null when the worktree is
   * that one repository and nothing else, as `PlacedCheckout.name` is.
   */
  readonly name: string | null;
  readonly baseRef: string | null;
}

/**
 * The reviewable object's identity row (plan §5.6) — one per worktree, table
 * `worktree_changes`. Git owns the diff; `head_sha` is an opportunistic cache
 * for display, refreshed by whoever looked last.
 */
export class WorktreeChangesRepo extends Context.Service<
  WorktreeChangesRepo,
  {
    /** Idempotent: the worktree's change row, created on first ask. */
    readonly ensureForWorktree: (
      projectId: ProjectId,
      worktreeId: WorktreeId,
      branch: string,
      baseSha: Sha,
    ) => Effect.Effect<Change>;
    readonly byId: (id: ChangeId) => Effect.Effect<Change, SessionChangeNotFoundError>;
    readonly byWorktree: (worktreeId: WorktreeId) => Effect.Effect<Change | null>;
    /**
     * The changes of the whole worktree `worktreeId` is a checkout in, one for each repository, in
     * the project's order (docs/adr/0032). The first is the worktree's own answer: its sessions
     * point at it, and what Mend writes about all of them together (the tour, a pass, a follow-up)
     * is kept on it.
     */
    readonly acrossWorktree: (
      worktreeId: WorktreeId,
    ) => Effect.Effect<ReadonlyArray<RepositoryChange>>;
    /** Phase-A compat: resolve through the session's worktree membership. */
    readonly bySession: (sessionId: SessionId) => Effect.Effect<Change | null>;
    /** Stamps the contributing session as the change's session mirror. */
    readonly refreshHead: (
      id: ChangeId,
      headSha: Sha,
      viaSessionId: SessionId | null,
    ) => Effect.Effect<void>;
    /**
     * Keep how many files the change has, counted at `headSha`: written only while `headSha` is
     * still the change's head, so a count that finishes after a newer refresh never replaces the
     * newer head's. A count that moved tells the change's session (`session-change`).
     */
    readonly recordFileCount: (
      id: ChangeId,
      headSha: Sha,
      fileCount: number,
    ) => Effect.Effect<void>;
    /** One row per session of the project — list decoration, no git involved. */
    readonly annotationsForProject: (
      projectId: ProjectId,
    ) => Effect.Effect<ReadonlyArray<SessionAnnotationRow>>;
    /** `annotationsForProject` for several projects in one statement: the inbox's read. */
    readonly annotationsForProjects: (
      projectIds: ReadonlyArray<ProjectId>,
    ) => Effect.Effect<ReadonlyArray<SessionAnnotationRow>>;
    /** The same facts for the named sessions only: one inbox row read again. */
    readonly annotationsForSessions: (
      sessionIds: ReadonlyArray<SessionId>,
    ) => Effect.Effect<ReadonlyArray<SessionAnnotationRow>>;
  }
>()("@mend/db/repos/WorktreeChangesRepo") {
  static readonly layer: Layer.Layer<WorktreeChangesRepo, never, MendDB | PgClient.PgClient> =
    Layer.effect(
      WorktreeChangesRepo,
      Effect.gen(function* () {
        const db = yield* MendDB;
        const sql = yield* PgClient.PgClient;

        const ensureForWorktree = Effect.fnUntraced(function* (
          projectId: ProjectId,
          worktreeId: WorktreeId,
          branch: string,
          baseSha: Sha,
        ) {
          const [row] = yield* db
            .insert(worktreeChanges)
            .values({
              id: ChangeId.make(crypto.randomUUID()),
              projectId,
              worktreeId,
              branch,
              baseSha,
            })
            .onConflictDoUpdate({
              target: worktreeChanges.worktreeId,
              set: { updatedAt: yield* DateTime.nowAsDate },
            })
            .returning()
            .pipe(Effect.orDie);
          if (row === undefined)
            return yield* Effect.die(new Error("worktree change upsert returned no row"));
          return toChange(row);
        });

        const byId = Effect.fnUntraced(function* (id: ChangeId) {
          const [row] = yield* db
            .select()
            .from(worktreeChanges)
            .where(eq(worktreeChanges.id, id))
            .limit(1)
            .pipe(Effect.orDie);
          if (row === undefined) return yield* new SessionChangeNotFoundError({ id });
          return toChange(row);
        });

        const byWorktree = Effect.fnUntraced(function* (worktreeId: WorktreeId) {
          const [row] = yield* db
            .select()
            .from(worktreeChanges)
            .where(eq(worktreeChanges.worktreeId, worktreeId))
            .limit(1)
            .pipe(Effect.orDie);
          return row === undefined ? null : toChange(row);
        });

        const acrossWorktree = Effect.fnUntraced(function* (worktreeId: WorktreeId) {
          const own = db
            .select({ setId: worktrees.setId })
            .from(worktrees)
            .where(eq(worktrees.id, worktreeId));
          const rows = yield* db
            .select({
              change: worktreeChanges,
              repositoryId: projectRepositories.id,
              name: projectRepositories.name,
              baseRef: worktrees.baseRef,
              rooted: query<boolean>`EXISTS (SELECT 1 FROM worktrees root
                WHERE root.set_id = ${worktrees.setId} AND root.repository_id IS NULL)`,
            })
            .from(worktrees)
            .innerJoin(projectRepositories, eq(projectRepositories.id, worktrees.repositoryId))
            .innerJoin(worktreeChanges, eq(worktreeChanges.worktreeId, worktrees.id))
            .where(inArray(worktrees.setId, own))
            .orderBy(asc(projectRepositories.position))
            .pipe(Effect.orDie);
          return rows.map(({ change, repositoryId, name, baseRef, rooted }) => ({
            change: toChange(change),
            repositoryId,
            name: rooted ? name : null,
            baseRef,
          }));
        });

        const bySession = Effect.fnUntraced(function* (sessionId: SessionId) {
          const [row] = yield* db
            .select({ change: worktreeChanges })
            .from(worktreeChanges)
            .innerJoin(agentSessions, eq(agentSessions.worktreeId, worktreeChanges.worktreeId))
            .where(eq(agentSessions.id, sessionId))
            .limit(1)
            .pipe(Effect.orDie);
          return row === undefined ? null : toChange(row.change);
        });

        const refreshHead = Effect.fnUntraced(function* (
          id: ChangeId,
          headSha: Sha,
          viaSessionId: SessionId | null,
        ) {
          const [row] = yield* db
            .update(worktreeChanges)
            .set({
              headSha,
              updatedAt: yield* DateTime.nowAsDate,
              ...(viaSessionId === null ? {} : { sessionId: viaSessionId }),
            })
            .where(
              and(
                eq(worktreeChanges.id, id),
                or(isNull(worktreeChanges.headSha), ne(worktreeChanges.headSha, headSha)),
              ),
            )
            .returning({
              sessionId: worktreeChanges.sessionId,
              worktreeId: worktreeChanges.worktreeId,
              projectId: worktreeChanges.projectId,
            })
            .pipe(Effect.orDie);
          if (row !== undefined && row.sessionId !== null) {
            yield* notifyEvent(sql, {
              type: "session-change",
              changeId: id,
              worktreeId: row.worktreeId,
              sessionId: row.sessionId,
              projectId: row.projectId,
            });
          }
        });

        const recordFileCount = Effect.fnUntraced(function* (
          id: ChangeId,
          headSha: Sha,
          fileCount: number,
        ) {
          const [row] = yield* db
            .update(worktreeChanges)
            .set({ fileCount })
            .where(
              and(
                eq(worktreeChanges.id, id),
                eq(worktreeChanges.headSha, headSha),
                or(isNull(worktreeChanges.fileCount), ne(worktreeChanges.fileCount, fileCount)),
              ),
            )
            .returning({
              sessionId: worktreeChanges.sessionId,
              worktreeId: worktreeChanges.worktreeId,
              projectId: worktreeChanges.projectId,
            })
            .pipe(Effect.orDie);
          if (row !== undefined && row.sessionId !== null) {
            yield* notifyEvent(sql, {
              type: "session-change",
              changeId: id,
              worktreeId: row.worktreeId,
              sessionId: row.sessionId,
              projectId: row.projectId,
            });
          }
        });

        /** Session annotations for the sessions `scope` picks (its project ids, or its session ids). */
        const annotationsIn = Effect.fnUntraced(function* (
          scope:
            | { readonly projectIds: ReadonlyArray<ProjectId> }
            | { readonly sessionIds: ReadonlyArray<SessionId> },
        ) {
          const sessionsIn =
            "projectIds" in scope
              ? inArray(agentSessions.projectId, [...scope.projectIds])
              : inArray(agentSessions.id, [...scope.sessionIds]);
          // Only the comments and follow-ups of the sessions read, never a count over every change.
          // Files and comments are the whole worktree's: a session may have changed only its
          // project's second repository (docs/adr/0032).
          const scopedSets = db
            .select({ id: agentSessions.worktreeSetId })
            .from(agentSessions)
            .where(sessionsIn);
          const fileCounts = db
            .select({
              setId: worktrees.setId,
              files: query<number | null>`sum(${worktreeChanges.fileCount})::int`.as("files"),
            })
            .from(worktreeChanges)
            .innerJoin(worktrees, eq(worktrees.id, worktreeChanges.worktreeId))
            .where(inArray(worktrees.setId, scopedSets))
            .groupBy(worktrees.setId)
            .as("file_counts");
          const commentCounts = db
            .select({
              setId: worktrees.setId,
              open: query<number>`count(*) filter (where ${reviewComments.state} = 'open')`
                .mapWith(Number)
                .as("open_comments"),
              total: count().as("total_comments"),
            })
            .from(reviewComments)
            .innerJoin(worktreeChanges, eq(worktreeChanges.id, reviewComments.changeId))
            .innerJoin(worktrees, eq(worktrees.id, worktreeChanges.worktreeId))
            // Comments only: a reply is part of its comment's thread (0232), and clients that predate
            // replies count what they list.
            .where(and(inArray(worktrees.setId, scopedSets), isNull(reviewComments.parentId)))
            .groupBy(worktrees.setId)
            .as("comment_counts");
          const sessionsWithPendingFollowUps = db
            .select({ sessionId: followUps.sessionId })
            .from(followUps)
            .where(
              and(
                eq(followUps.status, "pending"),
                inArray(
                  followUps.sessionId,
                  db.select({ id: agentSessions.id }).from(agentSessions).where(sessionsIn),
                ),
              ),
            )
            .groupBy(followUps.sessionId)
            .as("sessions_with_pending_follow_ups");
          const rooted = query<boolean>`EXISTS (SELECT 1 FROM worktrees root
            WHERE root.set_id = ${worktrees.setId} AND root.repository_id IS NULL)`;
          // The newest landing that recorded a pull request for each change of the sessions'
          // worktrees, by the partial index (0104).
          const pullRequests = yield* db
            .selectDistinctOn([changeLandings.changeId], {
              changeId: changeLandings.changeId,
              setId: worktrees.setId,
              name: projectRepositories.name,
              position: projectRepositories.position,
              rooted,
              number: changeLandings.pullRequestNumber,
              url: changeLandings.pullRequestUrl,
              state: changeLandings.pullRequestState,
              title: changeLandings.pullRequestTitle,
              observedAt: changeLandings.prObservedAt,
              trigger: changeLandings.trigger,
              conflict: changeLandings.prConflict,
            })
            .from(changeLandings)
            .innerJoin(worktreeChanges, eq(worktreeChanges.id, changeLandings.changeId))
            .innerJoin(worktrees, eq(worktrees.id, worktreeChanges.worktreeId))
            .innerJoin(projectRepositories, eq(projectRepositories.id, worktrees.repositoryId))
            .where(
              and(
                inArray(worktrees.setId, scopedSets),
                isNotNull(changeLandings.pullRequestNumber),
              ),
            )
            .orderBy(asc(changeLandings.changeId), desc(changeLandings.createdAt))
            .pipe(Effect.orDie);
          const pullRequestsOf = Map.groupBy(
            pullRequests.toSorted((a, b) => a.position - b.position),
            (row) => row.setId,
          );

          const rows = yield* db
            .select({
              sessionId: agentSessions.id,
              changeId: worktreeChanges.id,
              fileCount: fileCounts.files,
              openComments: commentCounts.open,
              totalComments: commentCounts.total,
              pendingSessionId: sessionsWithPendingFollowUps.sessionId,
              setId: agentSessions.worktreeSetId,
            })
            .from(agentSessions)
            .leftJoin(worktreeChanges, eq(worktreeChanges.worktreeId, agentSessions.worktreeId))
            .leftJoin(fileCounts, eq(fileCounts.setId, agentSessions.worktreeSetId))
            .leftJoin(commentCounts, eq(commentCounts.setId, agentSessions.worktreeSetId))
            .leftJoin(
              sessionsWithPendingFollowUps,
              eq(sessionsWithPendingFollowUps.sessionId, agentSessions.id),
            )
            .where(sessionsIn)
            .pipe(Effect.orDie);

          return rows.map((row): SessionAnnotationRow => {
            const recorded = pullRequestsOf.get(row.setId) ?? [];
            const own = recorded.find((each) => each.changeId === row.changeId);
            return {
              sessionId: row.sessionId,
              changeId: row.changeId,
              openComments: row.openComments ?? 0,
              totalComments: row.totalComments ?? 0,
              pendingFollowUp: row.pendingSessionId !== null,
              fileCount: row.fileCount,
              pullRequest:
                own === undefined ||
                own.number === null ||
                own.url === null ||
                own.state === null ||
                own.observedAt === null
                  ? null
                  : {
                      number: own.number,
                      url: own.url,
                      state: own.state,
                      title: own.title,
                      observedAt: own.observedAt,
                      ...(own.conflict ? { conflict: true } : {}),
                      adopted: own.trigger === "adopted",
                    },
              pullRequests: recorded.flatMap((each) =>
                each.number === null || each.url === null || each.state === null
                  ? []
                  : [
                      {
                        repository: each.rooted ? each.name : null,
                        number: each.number,
                        url: each.url,
                        state: each.state,
                        ...(each.conflict ? { conflict: true } : {}),
                      },
                    ],
              ),
            };
          });
        });

        const annotationsForProjects = (projectIds: ReadonlyArray<ProjectId>) =>
          projectIds.length === 0 ? Effect.succeed([]) : annotationsIn({ projectIds });
        const annotationsForSessions = (sessionIds: ReadonlyArray<SessionId>) =>
          sessionIds.length === 0 ? Effect.succeed([]) : annotationsIn({ sessionIds });
        const annotationsForProject = (projectId: ProjectId) => annotationsForProjects([projectId]);

        return {
          ensureForWorktree,
          byId,
          byWorktree,
          acrossWorktree,
          bySession,
          refreshHead,
          recordFileCount,
          annotationsForProject,
          annotationsForProjects,
          annotationsForSessions,
        };
      }),
    );
}

const toChange = (row: typeof worktreeChanges.$inferSelect): Change => new Change(row);
