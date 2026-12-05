import { PgClient } from "@effect/sql-pg";
import { type OrganizationId, type ProjectId, type WorktreeId } from "@mend/domain";
import { Session, REVIEW_WAIT_MS } from "@mend/domain/workbench";
import {
  and,
  asc,
  desc,
  eq,
  gt,
  gte,
  inArray,
  isNotNull,
  isNull,
  ne,
  notExists,
  notInArray,
  or,
  sql,
} from "drizzle-orm";
import { DateTime, Effect, Layer } from "effect";
import * as Context from "effect/Context";

import { MendDB } from "../../client.ts";
import {
  agentSessions,
  followUps,
  projects,
  reviewComments,
  sessionInboxMarks,
  worktreeChanges,
} from "../../schema/workbench.ts";
import { projectListed } from "../projects.ts";
import {
  NOT_ENDED_STATUSES,
  listedSessionIn,
  sessionViewColumns,
  toSession,
  toSessionView,
} from "./internal.ts";

/** Sessions read in sets: a project's, a worktree's, a person's inbox, the live ones, the unsettled ones and the recently settled ones, each from an index. */
export interface SessionListsRepoShape {
  readonly listForProject: (projectId: ProjectId) => Effect.Effect<ReadonlyArray<Session>>;
  /** `listForProject` as the API's project view reads it: with each executor's live people. */
  readonly listForProjectView: (projectId: ProjectId) => Effect.Effect<ReadonlyArray<Session>>;
  /**
   * The sessions a person's inbox lists, in the projects they can see, newest first: every one
   * not yet ended, the `endedLimit` most recently changed ended ones, any they keep in the inbox
   * or snoozed, and every ended one still waiting for review that they did not settle (a pending
   * follow-up, or a change with no comment yet from a session that ended within
   * `REVIEW_WAIT_MS`), whatever the cap. Each part
   * reads by an index (status, `updated_at`, the marks' key), never the whole table.
   */
  readonly listForInbox: (
    projectIds: ReadonlyArray<ProjectId>,
    userId: string,
    endedLimit: number,
  ) => Effect.Effect<ReadonlyArray<Session>>;
  /** Every conversation in one worktree, newest first. */
  readonly listForWorktree: (worktreeId: WorktreeId) => Effect.Effect<ReadonlyArray<Session>>;
  /** Sessions in a live state, across projects — the Now inbox reads this. */
  readonly listActive: () => Effect.Effect<ReadonlyArray<Session>>;
  /**
   * `listActive` as the API's session list reads it: each session with the people live in its
   * executor as their own user (docs/adr/0016, decision 13), in the same query.
   */
  readonly listActiveView: () => Effect.Effect<ReadonlyArray<Session>>;
  /**
   * The latest `liveMark` any session has taken, 0 before the first. A reader that takes it before
   * it starts reading knows a session marked above it was live after that moment.
   */
  readonly liveMarkNow: () => Effect.Effect<number>;
  /**
   * Sessions that have not settled, oldest first, without those still `starting`: a launch in
   * flight in this engine owns its own row. The boot pass, which runs before any launch here,
   * asks for them too (`startingIncluded`): a launch a restart cut short has no fiber left to
   * end it, and its row would read `starting` for good (SLNT-1478).
   */
  readonly listUnsettled: (options?: {
    readonly startingIncluded?: boolean;
  }) => Effect.Effect<ReadonlyArray<Session>>;
  /** One account's sessions that have not settled, starting ones included: what removal stops. */
  readonly listUnsettledForOwner: (userId: string) => Effect.Effect<ReadonlyArray<Session>>;
  /**
   * How many sessions in one organization's projects have not settled, starting ones included:
   * what the organization's session budget counts (docs/adr/0004, "Budgets").
   */
  readonly countUnsettledForOrganization: (organizationId: OrganizationId) => Effect.Effect<number>;
  /** Recently settled sessions — the boot sweep reaps any workspace that outlived them. */
  readonly listRecentlySettled: () => Effect.Effect<ReadonlyArray<Session>>;
  /**
   * The accounts that started sessions in this project since `since`, most recent first. The
   * hot pool warms for them; setup sessions and those labelled `excludeLabel` do not count.
   */
  readonly recentOwnersForProject: (
    projectId: ProjectId,
    since: Date,
    excludeLabel: string,
  ) => Effect.Effect<ReadonlyArray<string>>;
  /** Settled sessions the boot sweep has not classified yet, oldest first, bounded. */
  readonly listSettledUnclassified: (limit: number) => Effect.Effect<ReadonlyArray<Session>>;
}

/** Sessions read in sets: a project's, a worktree's, a person's inbox, the live ones, the unsettled ones and the recently settled ones, each from an index. */
export class SessionListsRepo extends Context.Service<SessionListsRepo, SessionListsRepoShape>()(
  "@mend/db/repos/agent-sessions/SessionListsRepo",
) {
  static readonly make: Effect.Effect<SessionListsRepoShape, never, MendDB | PgClient.PgClient> =
    Effect.gen(function* () {
      const db = yield* MendDB;
      const pg = yield* PgClient.PgClient;
      const listForProject = Effect.fnUntraced(function* (projectId: ProjectId) {
        const rows = yield* db
          .select()
          .from(agentSessions)
          .where(eq(agentSessions.projectId, projectId))
          .orderBy(desc(agentSessions.createdAt))
          .pipe(Effect.orDie);
        return rows.map(toSession);
      });
      const listForInbox = Effect.fnUntraced(function* (
        projectIds: ReadonlyArray<ProjectId>,
        userId: string,
        endedLimit: number,
      ) {
        if (projectIds.length === 0) return [];
        const visible = inArray(agentSessions.projectId, [...projectIds]);
        const notEnded = inArray(agentSessions.status, [...NOT_ENDED_STATUSES]);
        const ended = notInArray(agentSessions.status, [...NOT_ENDED_STATUSES]);
        const reviewSince = new Date((yield* DateTime.nowAsDate).getTime() - REVIEW_WAIT_MS);
        // Ready to review, as the inbox reads it (apps/web lib/inbox.ts, To review): a
        // follow-up waits to be sent, or a session that ended within `REVIEW_WAIT_MS`, however it
        // ended, has a change with no review comment yet.
        // Listed whatever the cap, unless this person settled it by hand. Read from those two small
        // sets, by key into sessions (`agent_sessions_worktree_idx`), never across every session.
        const awaitsReview = and(
          or(
            inArray(
              agentSessions.id,
              db
                .select({ id: followUps.sessionId })
                .from(followUps)
                .where(eq(followUps.status, "pending")),
            ),
            and(
              gte(agentSessions.updatedAt, reviewSince),
              inArray(
                agentSessions.worktreeId,
                db
                  .select({ id: worktreeChanges.worktreeId })
                  .from(worktreeChanges)
                  .where(
                    notExists(
                      db
                        .select({ id: reviewComments.id })
                        .from(reviewComments)
                        .where(eq(reviewComments.changeId, worktreeChanges.id)),
                    ),
                  ),
              ),
            ),
          ),
          notExists(
            db
              .select({ id: sessionInboxMarks.sessionId })
              .from(sessionInboxMarks)
              .where(
                and(
                  eq(sessionInboxMarks.sessionId, agentSessions.id),
                  eq(sessionInboxMarks.userId, userId),
                  eq(sessionInboxMarks.state, "settled"),
                ),
              ),
          ),
        );
        const [open, newestEnded, marked, toReview] = yield* Effect.all(
          [
            db.select().from(agentSessions).where(and(visible, notEnded)).pipe(Effect.orDie),
            db
              .select()
              .from(agentSessions)
              .where(and(visible, ended))
              .orderBy(desc(agentSessions.updatedAt))
              .limit(endedLimit)
              .pipe(Effect.orDie),
            db
              .select()
              .from(agentSessions)
              .where(
                and(
                  visible,
                  inArray(
                    agentSessions.id,
                    db
                      .select({ id: sessionInboxMarks.sessionId })
                      .from(sessionInboxMarks)
                      .where(
                        and(
                          eq(sessionInboxMarks.userId, userId),
                          inArray(sessionInboxMarks.state, ["inbox", "snoozed"]),
                        ),
                      ),
                  ),
                ),
              )
              .pipe(Effect.orDie),
            db
              .select()
              .from(agentSessions)
              .where(and(visible, ended, awaitsReview))
              .pipe(Effect.orDie),
          ],
          { concurrency: "unbounded" },
        );
        const rows = new Map(
          [...open, ...newestEnded, ...marked, ...toReview].map((row) => [row.id, row]),
        );
        return [...rows.values()]
          .toSorted((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
          .map(toSession);
      });
      const listForWorktree = Effect.fnUntraced(function* (worktreeId: WorktreeId) {
        const rows = yield* db
          .select()
          .from(agentSessions)
          .where(eq(agentSessions.worktreeId, worktreeId))
          .orderBy(desc(agentSessions.createdAt))
          .pipe(Effect.orDie);
        return rows.map(toSession);
      });
      const listedSession = listedSessionIn(db);
      const listActive = Effect.fnUntraced(function* () {
        const rows = yield* db
          .select()
          .from(agentSessions)
          .where(
            and(
              listedSession,
              inArray(agentSessions.status, ["starting", "running", "waiting", "idle"]),
            ),
          )
          .orderBy(desc(agentSessions.createdAt))
          .pipe(Effect.orDie);
        return rows.map(toSession);
      });
      const liveMarkNow = Effect.fnUntraced(function* () {
        const [row] = yield* pg<{ readonly mark: string }>`
          SELECT COALESCE(pg_sequence_last_value('session_live_marks'), 0)::text AS mark`.pipe(
          Effect.orDie,
        );
        return Number(row?.mark ?? 0);
      });
      const listActiveView = Effect.fnUntraced(function* () {
        const rows = yield* db
          .select(sessionViewColumns)
          .from(agentSessions)
          .where(
            and(
              listedSession,
              inArray(agentSessions.status, ["starting", "running", "waiting", "idle"]),
            ),
          )
          .orderBy(desc(agentSessions.createdAt))
          .pipe(Effect.orDie);
        return rows.map(toSessionView);
      });
      const listForProjectView = Effect.fnUntraced(function* (projectId: ProjectId) {
        const rows = yield* db
          .select(sessionViewColumns)
          .from(agentSessions)
          .where(eq(agentSessions.projectId, projectId))
          .orderBy(desc(agentSessions.createdAt))
          .pipe(Effect.orDie);
        return rows.map(toSessionView);
      });
      const listUnsettled = Effect.fnUntraced(function* (options?: {
        readonly startingIncluded?: boolean;
      }) {
        const rows = yield* db
          .select()
          .from(agentSessions)
          .where(
            and(
              listedSession,
              isNull(agentSessions.settledAt),
              options?.startingIncluded === true ? undefined : ne(agentSessions.status, "starting"),
            ),
          )
          .orderBy(asc(agentSessions.createdAt))
          .pipe(Effect.orDie);
        return rows.map(toSession);
      });
      const recentOwnersForProject = Effect.fnUntraced(function* (
        projectId: ProjectId,
        since: Date,
        excludeLabel: string,
      ) {
        const latest = sql<Date>`max(${agentSessions.createdAt})`;
        const rows = yield* db
          .select({ ownerUserId: agentSessions.ownerUserId, latest })
          .from(agentSessions)
          .where(
            and(
              eq(agentSessions.projectId, projectId),
              isNotNull(agentSessions.ownerUserId),
              gt(agentSessions.createdAt, since),
              sql`${agentSessions.purpose} IS DISTINCT FROM 'setup'`,
              sql`${agentSessions.label} IS DISTINCT FROM ${excludeLabel}`,
            ),
          )
          .groupBy(agentSessions.ownerUserId)
          .orderBy(desc(latest))
          .pipe(Effect.orDie);
        return rows.flatMap((row) => (row.ownerUserId === null ? [] : [row.ownerUserId]));
      });
      const listUnsettledForOwner = Effect.fnUntraced(function* (userId: string) {
        const rows = yield* db
          .select()
          .from(agentSessions)
          .where(
            and(
              listedSession,
              eq(agentSessions.ownerUserId, userId),
              isNull(agentSessions.settledAt),
            ),
          )
          .orderBy(asc(agentSessions.createdAt))
          .pipe(Effect.orDie);
        return rows.map(toSession);
      });
      const countUnsettledForOrganization = Effect.fnUntraced(function* (
        organizationId: OrganizationId,
      ) {
        const rows = yield* db
          .select({ count: sql<number>`count(*)::int` })
          .from(agentSessions)
          .innerJoin(projects, and(projectListed, eq(projects.id, agentSessions.projectId)))
          .where(and(eq(projects.organizationId, organizationId), isNull(agentSessions.settledAt)))
          .pipe(Effect.orDie);
        return rows[0]?.count ?? 0;
      });
      const listRecentlySettled = Effect.fnUntraced(function* () {
        const rows = yield* db
          .select()
          .from(agentSessions)
          .where(
            and(
              listedSession,
              isNotNull(agentSessions.settledAt),
              gt(agentSessions.settledAt, sql`now() - interval '24 hours'`),
              isNotNull(agentSessions.sealantWorkspaceId),
            ),
          )
          .orderBy(desc(agentSessions.settledAt))
          .pipe(Effect.orDie);
        return rows.map(toSession);
      });
      const listSettledUnclassified = Effect.fnUntraced(function* (limit: number) {
        const rows = yield* db
          .select()
          .from(agentSessions)
          .where(
            and(
              listedSession,
              isNotNull(agentSessions.settledAt),
              isNull(agentSessions.hasTranscript),
            ),
          )
          .orderBy(asc(agentSessions.settledAt))
          .limit(limit)
          .pipe(Effect.orDie);
        return rows.map(toSession);
      });
      return SessionListsRepo.of({
        listForProject,
        listForProjectView,
        listForInbox,
        listForWorktree,
        listActive,
        listActiveView,
        liveMarkNow,
        listUnsettled,
        listUnsettledForOwner,
        countUnsettledForOrganization,
        listRecentlySettled,
        recentOwnersForProject,
        listSettledUnclassified,
      });
    });
  static readonly layer: Layer.Layer<SessionListsRepo, never, MendDB | PgClient.PgClient> =
    Layer.effect(this, this.make);
}
