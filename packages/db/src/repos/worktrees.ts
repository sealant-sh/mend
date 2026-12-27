import { createHash } from "node:crypto";

import { PgClient } from "@effect/sql-pg";
import {
  SessionId,
  WorktreeId,
  WorktreeSetId,
  type ProjectId,
  type ProjectRepositoryId,
  type Sha,
} from "@mend/domain";
import {
  type AccessPolicySource,
  type AccessPolicyRules,
  canonicalAccessPolicyJson,
  ProjectAccessPolicy,
  Worktree,
  type WorktreeCheckouts,
  WorktreeAccessPolicyPin,
  WorktreeHandoff,
} from "@mend/domain/workbench";
import { and, asc, desc, eq, inArray, isNotNull, isNull, ne, notInArray, sql } from "drizzle-orm";
import { DateTime, Effect, Layer, Schema } from "effect";
import * as Context from "effect/Context";

import { MendDB } from "../client.ts";
import { notifyEvent } from "../events.ts";
import {
  projects,
  agentSessions,
  worktrees,
  projectRepositories,
  worktreeSets,
} from "../schema/workbench.ts";
import { checkHistoryFence } from "./history-fence.ts";
import { toProjectRepository } from "./project-repositories.ts";
import { projectListed } from "./projects.ts";
import { uniqueViolationConstraint } from "./unique-violation.ts";

export class WorktreeNotFoundError extends Schema.TaggedError<WorktreeNotFoundError>()(
  "WorktreeNotFoundError",
  {
    id: Schema.String,
  },
) {}

export interface NewWorktreeRow {
  /** Caller-supplied: the engine derives the anonymous directory/branch from it. */
  readonly id: WorktreeId;
  readonly projectId: ProjectId;
  readonly name: string;
  /** Fixed when the worktree is created; omitted preserves the pre-choice runtime path. */
  readonly sessionRuntime?: "docker" | "host-vm" | "boat" | null;
  /**
   * The Access policy the worktree pins. Omitted, it pins a copy of its project's own policy as
   * the insert reads it.
   */
  readonly accessPolicy?: WorktreeAccessPolicyPin;
  readonly directory: string;
  readonly branch: string;
  readonly baseSha: Sha;
  readonly baseRef: string | null;
  readonly handoff: WorktreeHandoff | null;
  /** The repository it is a checkout of; omitted, the project's first. */
  readonly repositoryId?: ProjectRepositoryId;
  /**
   * The worktree set it joins, whose name, Access policy, runtime, resources and change owner it
   * takes; omitted, it makes a set of its own.
   */
  readonly setId?: WorktreeSetId;
}

/** Session states that count as live for removal guards and follow-up targeting. */
const LIVE_SESSION_STATUSES = ["starting", "running", "waiting", "idle"] as const;

/**
 * The index of durable worktree containers (plan §5.5/§5.6) — table `worktrees`.
 * The git worktree itself lives in the project store; this row carries identity
 * (display name vs immutable directory), the base facts, and the membership key
 * sessions/changes/checkpoints hang off.
 */
/** A worktree row not made: another row holds its name in the project, or its handoff checkpoint. */
export class WorktreeKeyTakenError extends Schema.TaggedError<WorktreeKeyTakenError>()(
  "WorktreeKeyTakenError",
  { key: Schema.Literals(["name", "handoff-checkpoint"]), cause: Schema.Defect() },
) {}

const takenKeyOf = (error: unknown): WorktreeKeyTakenError["key"] | null => {
  switch (uniqueViolationConstraint(error)) {
    case "worktree_sets_project_name_key":
      return "name";
    case "worktrees_project_handoff_checkpoint_key":
      return "handoff-checkpoint";
    default:
      return null;
  }
};

export class WorktreesRepo extends Context.Service<
  WorktreesRepo,
  {
    /**
     * Fails `WorktreeKeyTakenError` when another row holds the worktree's name in its project, or
     * (a handoff) its handoff checkpoint.
     */
    readonly create: (worktree: NewWorktreeRow) => Effect.Effect<Worktree, WorktreeKeyTakenError>;
    readonly byId: (id: WorktreeId) => Effect.Effect<Worktree, WorktreeNotFoundError>;
    /** The set of that name's worktree of the project's first repository. */
    readonly byName: (projectId: ProjectId, name: string) => Effect.Effect<Worktree | null>;
    /** The handed-off worktree, as `listForProject` lists it, whichever repository was handed off. */
    readonly byHandoffCheckpoint: (
      projectId: ProjectId,
      checkpoint: Sha,
    ) => Effect.Effect<Worktree | null>;
    /**
     * The delta pack every handoff seed names. Retention keeps each while its row stands: before
     * capture 0 is laid down nothing else names it, and capture 0 keeps it after.
     */
    readonly handoffPacks: (excludingProject?: ProjectId) => Effect.Effect<ReadonlyArray<string>>;
    /** Directory names are the store-path key pre-pivot rows are matched by. */
    readonly byDirectory: (
      projectId: ProjectId,
      directory: string,
    ) => Effect.Effect<Worktree | null>;
    /**
     * The project's worktrees as people know them: each set's first repository's checkout, with
     * the handoff the worktree was made from in any of them.
     */
    readonly listForProject: (projectId: ProjectId) => Effect.Effect<ReadonlyArray<Worktree>>;
    /** Every row that holds stored work: each checkout of each set, and each set's root. */
    readonly listEveryForProject: (projectId: ProjectId) => Effect.Effect<ReadonlyArray<Worktree>>;
    /** The set a checkout or a root belongs to, whole. */
    readonly checkoutsOf: (
      id: WorktreeId,
    ) => Effect.Effect<WorktreeCheckouts, WorktreeNotFoundError>;
    /**
     * Makes the root of the set `id` belongs to, unless it has one, and points every session in the
     * set at it. The next executor lays the checkouts out side by side.
     */
    readonly ensureRoot: (id: WorktreeId) => Effect.Effect<WorktreeId, WorktreeNotFoundError>;
    /**
     * Hands what a set keeps on its first checkout, its sessions included, to `to`: `from`'s
     * repository is leaving the project, and the set goes on without it.
     */
    readonly handOver: (from: WorktreeId, to: WorktreeId) => Effect.Effect<void>;
    /** The worktrees that are a checkout of one repository of a project. */
    readonly listForRepository: (
      repositoryId: ProjectRepositoryId,
    ) => Effect.Effect<ReadonlyArray<Worktree>>;
    /** The named worktrees, by their key. */
    readonly listByIds: (ids: ReadonlyArray<WorktreeId>) => Effect.Effect<ReadonlyArray<Worktree>>;
    /** Hot-claim reset: the pooled worktree re-bases to what the claim asked for. */
    readonly setBase: (id: WorktreeId, baseSha: Sha, baseRef: string | null) => Effect.Effect<void>;
    /** Mirror an observed checkout on the worktree and all its sessions in one transaction. */
    readonly setBranch: (id: WorktreeId, branch: string) => Effect.Effect<void>;
    readonly remove: (id: WorktreeId) => Effect.Effect<void>;
    /**
     * The change's owner (docs/adr/0007-landing.md, "Who lands"), as the first session's insert
     * stored it; null for a worktree with none, or one that is gone.
     */
    readonly changeOwnerOf: (id: WorktreeId) => Effect.Effect<string | null>;
    /**
     * Repositories added with `mend repo add` whose files are saved only with this worktree, kept
     * after the session that added them is deleted (0166).
     */
    readonly nestedRepositories: (
      id: WorktreeId,
    ) => Effect.Effect<ReadonlyArray<{ readonly path: string; readonly branch: string }>>;
    /**
     * The follow-up target resolver: the newest live conversation in the
     * worktree, or null when none is live.
     */
    readonly newestLiveSessionId: (id: WorktreeId) => Effect.Effect<SessionId | null>;
  }
>()("@mend/db/repos/WorktreesRepo") {
  static readonly layer: Layer.Layer<WorktreesRepo, never, MendDB | PgClient.PgClient> =
    Layer.effect(
      WorktreesRepo,
      Effect.gen(function* () {
        const db = yield* MendDB;
        const pg = yield* PgClient.PgClient;

        const create = Effect.fnUntraced(function* (worktree: NewWorktreeRow) {
          const [project] = yield* db
            .select({
              uses: projects.newWorktreesUseProjectResources,
              accessPolicy: projects.accessPolicy,
            })
            .from(projects)
            .where(and(eq(projects.id, worktree.projectId), projectListed))
            .pipe(Effect.orDie);
          const now = yield* DateTime.nowAsDate;
          const pin =
            worktree.accessPolicy ??
            (project === undefined
              ? null
              : (() => {
                  const policy = decodeProjectPolicy(project.accessPolicy);
                  return accessPolicyPin(policy.rules, policy.source, now);
                })());
          const { repositoryId: chosen, setId: joined, ...values } = worktree;
          const [first] =
            chosen === undefined
              ? yield* db
                  .select({ id: projectRepositories.id })
                  .from(projectRepositories)
                  .where(eq(projectRepositories.projectId, worktree.projectId))
                  .orderBy(asc(projectRepositories.position))
                  .limit(1)
                  .pipe(Effect.orDie)
              : [];
          const repositoryId = chosen ?? first?.id;
          if (repositoryId === undefined)
            return yield* Effect.die(new Error(`project ${worktree.projectId} has no repository`));
          const accessPolicy = pin === null ? null : encodePin(pin);
          const [row] = yield* pg
            .withTransaction(
              Effect.gen(function* () {
                if (joined !== undefined) {
                  const [sibling] = yield* db
                    .select()
                    .from(worktrees)
                    .where(eq(worktrees.setId, joined))
                    .orderBy(asc(worktrees.createdAt), asc(worktrees.id))
                    .limit(1);
                  if (sibling === undefined)
                    return yield* Effect.die(new Error(`worktree set ${joined} has no checkout`));
                  // Two launches may both find the repository missing: the second takes the first's.
                  const added = yield* db
                    .insert(worktrees)
                    .values({ ...values, ...sharedInSet(sibling), setId: joined, repositoryId })
                    .onConflictDoNothing({ target: [worktrees.setId, worktrees.repositoryId] })
                    .returning();
                  return added.length > 0
                    ? added
                    : yield* db
                        .select()
                        .from(worktrees)
                        .where(
                          and(
                            eq(worktrees.setId, joined),
                            eq(worktrees.repositoryId, repositoryId),
                          ),
                        );
                }
                const setId = WorktreeSetId.make(worktree.id);
                yield* db.insert(worktreeSets).values({
                  id: setId,
                  projectId: worktree.projectId,
                  name: worktree.name,
                  accessPolicy,
                });
                return yield* db
                  .insert(worktrees)
                  .values({
                    ...values,
                    setId,
                    repositoryId,
                    accessPolicy,
                    usesProjectResources: project?.uses ?? true,
                  })
                  .returning();
              }),
            )
            .pipe(
              Effect.catch((error) => {
                const key = takenKeyOf(error);
                return key === null
                  ? Effect.die(error)
                  : Effect.fail(new WorktreeKeyTakenError({ key, cause: error }));
              }),
            );
          if (row === undefined)
            return yield* Effect.die(new Error("worktree insert returned no row"));
          yield* notifyEvent(pg, {
            type: "worktree",
            worktreeId: row.id,
            projectId: row.projectId,
          });
          return toWorktree(row);
        });

        const byId = Effect.fnUntraced(function* (id: WorktreeId) {
          const [row] = yield* db
            .select()
            .from(worktrees)
            .where(eq(worktrees.id, id))
            .limit(1)
            .pipe(Effect.orDie);
          if (row === undefined) return yield* new WorktreeNotFoundError({ id });
          return toWorktree(row);
        });

        const byName = Effect.fnUntraced(function* (projectId: ProjectId, name: string) {
          const [row] = yield* db
            .select({ worktree: worktrees })
            .from(worktreeSets)
            .innerJoin(worktrees, eq(worktrees.setId, worktreeSets.id))
            .innerJoin(projectRepositories, eq(projectRepositories.id, worktrees.repositoryId))
            .where(and(eq(worktreeSets.projectId, projectId), eq(worktreeSets.name, name)))
            .orderBy(asc(projectRepositories.position))
            .limit(1)
            .pipe(Effect.orDie);
          return row === undefined ? null : toWorktree(row.worktree);
        });

        const byHandoffCheckpoint = Effect.fnUntraced(function* (
          projectId: ProjectId,
          checkpoint: Sha,
        ) {
          const [row] = yield* db
            .select()
            .from(worktrees)
            .where(
              and(
                eq(worktrees.projectId, projectId),
                sql`${worktrees.handoff}->>'checkpoint' = ${checkpoint}`,
              ),
            )
            .limit(1)
            .pipe(Effect.orDie);
          if (row === undefined) return null;
          const handed = toWorktree(row);
          const { checkouts } = yield* checkoutsOf(handed.id).pipe(Effect.orDie);
          const first = checkouts[0]?.worktree ?? handed;
          return new Worktree({ ...first, handoff: handed.handoff });
        });

        const handoffPacks = Effect.fnUntraced(function* (excludingProject?: ProjectId) {
          const rows = yield* db
            .select({ deltaPack: sql<string>`${worktrees.handoff}->>'deltaPack'` })
            .from(worktrees)
            .where(
              and(
                isNotNull(worktrees.handoff),
                excludingProject === undefined
                  ? undefined
                  : ne(worktrees.projectId, excludingProject),
              ),
            )
            .pipe(Effect.orDie);
          return rows.map((row) => row.deltaPack);
        });

        const byDirectory = Effect.fnUntraced(function* (projectId: ProjectId, directory: string) {
          const [row] = yield* db
            .select()
            .from(worktrees)
            .where(and(eq(worktrees.projectId, projectId), eq(worktrees.directory, directory)))
            .limit(1)
            .pipe(Effect.orDie);
          return row === undefined ? null : toWorktree(row);
        });

        const listForProject = Effect.fnUntraced(function* (projectId: ProjectId) {
          const firsts = db
            .selectDistinctOn([worktrees.setId], { id: worktrees.id })
            .from(worktrees)
            .innerJoin(projectRepositories, eq(projectRepositories.id, worktrees.repositoryId))
            .where(eq(worktrees.projectId, projectId))
            .orderBy(asc(worktrees.setId), asc(projectRepositories.position));
          const rows = yield* db
            .select()
            .from(worktrees)
            .where(inArray(worktrees.id, firsts))
            .orderBy(desc(worktrees.createdAt))
            .pipe(Effect.orDie);
          // A handoff of a later repository is on that repository's checkout.
          const handedOff = yield* db
            .select({ setId: worktrees.setId, handoff: worktrees.handoff })
            .from(worktrees)
            .where(
              and(
                eq(worktrees.projectId, projectId),
                isNotNull(worktrees.handoff),
                notInArray(worktrees.id, firsts),
              ),
            )
            .pipe(Effect.orDie);
          const handoffOf = new Map(handedOff.map(({ setId, handoff }) => [setId, handoff]));
          return rows.map((row) =>
            toWorktree({ ...row, handoff: row.handoff ?? handoffOf.get(row.setId) ?? null }),
          );
        });

        const listEveryForProject = Effect.fnUntraced(function* (projectId: ProjectId) {
          const rows = yield* db
            .select()
            .from(worktrees)
            .where(eq(worktrees.projectId, projectId))
            .orderBy(desc(worktrees.createdAt))
            .pipe(Effect.orDie);
          return rows.map(toWorktree);
        });

        const checkoutsOf = Effect.fnUntraced(function* (id: WorktreeId) {
          const rows = yield* db
            .select({ worktree: worktrees, repository: projectRepositories })
            .from(worktrees)
            .leftJoin(projectRepositories, eq(projectRepositories.id, worktrees.repositoryId))
            .where(eq(worktrees.setId, sql`(SELECT w.set_id FROM worktrees w WHERE w.id = ${id})`))
            .orderBy(asc(projectRepositories.position))
            .pipe(Effect.orDie);
          const setId = rows[0]?.worktree.setId;
          if (setId === undefined) return yield* new WorktreeNotFoundError({ id });
          return {
            setId,
            rootId: rows.find((row) => row.repository === null)?.worktree.id ?? null,
            checkouts: rows.flatMap(({ worktree, repository }) =>
              repository === null
                ? []
                : [{ worktree: toWorktree(worktree), repository: toProjectRepository(repository) }],
            ),
          } satisfies WorktreeCheckouts;
        });

        const ensureRoot = Effect.fnUntraced(function* (id: WorktreeId) {
          const [first] = (yield* checkoutsOf(id)).checkouts;
          if (first === undefined) return yield* new WorktreeNotFoundError({ id });
          return yield* pg
            .withTransaction(
              Effect.gen(function* () {
                const [checkout] = yield* db
                  .select()
                  .from(worktrees)
                  .where(eq(worktrees.id, first.worktree.id));
                if (checkout === undefined) return yield* new WorktreeNotFoundError({ id });
                const at = yield* DateTime.nowAsDate;
                const rootId = WorktreeId.make(crypto.randomUUID());
                // Its branch and base are the first checkout's, and nothing reads them.
                yield* db
                  .insert(worktrees)
                  .values({
                    ...sharedInSet(checkout),
                    id: rootId,
                    projectId: checkout.projectId,
                    setId: checkout.setId,
                    repositoryId: null,
                    directory: `root-${rootId}`,
                    branch: checkout.branch,
                    baseSha: checkout.baseSha,
                    baseRef: checkout.baseRef,
                    createdAt: at,
                    updatedAt: at,
                  })
                  .onConflictDoNothing();
                const [root] = yield* db
                  .select({ id: worktrees.id })
                  .from(worktrees)
                  .where(and(eq(worktrees.setId, checkout.setId), isNull(worktrees.repositoryId)));
                if (root === undefined)
                  return yield* Effect.die(new Error("a worktree set's root was not stored"));
                yield* db
                  .update(agentSessions)
                  .set({ rootWorktreeId: root.id })
                  .where(eq(agentSessions.worktreeSetId, checkout.setId));
                return root.id;
              }),
            )
            .pipe(
              Effect.catch((error) =>
                error._tag === "WorktreeNotFoundError" ? Effect.fail(error) : Effect.die(error),
              ),
            );
        });

        const handOver = Effect.fnUntraced(function* (from: WorktreeId, to: WorktreeId) {
          yield* pg
            .withTransaction(
              Effect.gen(function* () {
                yield* pg`UPDATE agent_sessions s
                  SET worktree_id = w.id, worktree = w.directory, branch = w.branch,
                      base_sha = w.base_sha, base_ref = w.base_ref
                  FROM worktrees w WHERE w.id = ${to} AND s.worktree_id = ${from}`;
                for (const table of KEPT_ON_FIRST_CHECKOUT)
                  yield* pg`UPDATE ${pg(table)} SET worktree_id = ${to} WHERE worktree_id = ${from}`;
              }),
            )
            .pipe(Effect.orDie);
        });

        const listForRepository = Effect.fnUntraced(function* (repositoryId: ProjectRepositoryId) {
          const rows = yield* db
            .select()
            .from(worktrees)
            .where(eq(worktrees.repositoryId, repositoryId))
            .orderBy(desc(worktrees.createdAt))
            .pipe(Effect.orDie);
          return rows.map(toWorktree);
        });

        const listByIds = Effect.fnUntraced(function* (ids: ReadonlyArray<WorktreeId>) {
          if (ids.length === 0) return [];
          const rows = yield* db
            .select()
            .from(worktrees)
            .where(inArray(worktrees.id, [...ids]))
            .pipe(Effect.orDie);
          return rows.map(toWorktree);
        });

        const setBase = Effect.fnUntraced(function* (
          id: WorktreeId,
          baseSha: Sha,
          baseRef: string | null,
        ) {
          yield* db
            .update(worktrees)
            .set({ baseSha, baseRef, updatedAt: yield* DateTime.nowAsDate })
            .where(eq(worktrees.id, id))
            .pipe(Effect.orDie);
        });

        const setBranch = Effect.fnUntraced(function* (id: WorktreeId, branch: string) {
          yield* pg
            .withTransaction(
              Effect.gen(function* () {
                const at = yield* DateTime.nowAsDate;
                const [row] = yield* db
                  .update(worktrees)
                  .set({ branch, updatedAt: at })
                  .where(eq(worktrees.id, id))
                  .returning({ projectId: worktrees.projectId });
                if (row === undefined) return;
                const members = yield* db
                  .update(agentSessions)
                  .set({ branch, updatedAt: at })
                  .where(eq(agentSessions.worktreeId, id))
                  .returning({ id: agentSessions.id });
                yield* notifyEvent(pg, {
                  type: "worktree",
                  worktreeId: id,
                  projectId: row.projectId,
                });
                for (const member of members)
                  yield* notifyEvent(pg, {
                    type: "session",
                    sessionId: member.id,
                    projectId: row.projectId,
                  });
              }),
            )
            .pipe(Effect.orDie);
        });

        const remove = Effect.fnUntraced(function* (id: WorktreeId) {
          return yield* pg
            .withTransaction(
              Effect.gen(function* () {
                const [member] = yield* pg<{
                  readonly id: string;
                }>`SELECT id FROM agent_sessions WHERE worktree_id=${id} ORDER BY id LIMIT 1`;
                if (member !== undefined)
                  yield* checkHistoryFence(pg, SessionId.make(member.id)).pipe(Effect.orDie);
                const [row] = yield* db
                  .delete(worktrees)
                  .where(eq(worktrees.id, id))
                  .returning({ projectId: worktrees.projectId })
                  .pipe(Effect.orDie);
                if (row !== undefined) {
                  yield* notifyEvent(pg, {
                    type: "worktree",
                    worktreeId: id,
                    projectId: row.projectId,
                  });
                }
              }),
            )
            .pipe(Effect.orDie);
        });

        const changeOwnerOf = Effect.fnUntraced(function* (id: WorktreeId) {
          const [row] = yield* db
            .select({ owner: worktreeSets.changeOwnerUserId })
            .from(worktrees)
            .innerJoin(worktreeSets, eq(worktreeSets.id, worktrees.setId))
            .where(eq(worktrees.id, id))
            .limit(1)
            .pipe(Effect.orDie);
          return row?.owner ?? null;
        });

        const nestedRepositories = Effect.fnUntraced(function* (id: WorktreeId) {
          return yield* pg<{ readonly path: string; readonly branch: string }>`
          SELECT path, branch FROM worktree_nested_repositories
          WHERE worktree_id = ${id} ORDER BY path`.pipe(Effect.orDie);
        });

        const newestLiveSessionId = Effect.fnUntraced(function* (id: WorktreeId) {
          const [row] = yield* db
            .select({ id: agentSessions.id })
            .from(agentSessions)
            .where(
              and(
                eq(agentSessions.worktreeId, id),
                inArray(agentSessions.status, [...LIVE_SESSION_STATUSES]),
              ),
            )
            .orderBy(desc(agentSessions.createdAt), asc(agentSessions.id))
            .limit(1)
            .pipe(Effect.orDie);
          return row === undefined ? null : SessionId.make(row.id);
        });

        return {
          setBranch,
          create,
          byId,
          byName,
          byHandoffCheckpoint,
          handoffPacks,
          byDirectory,
          listForProject,
          listEveryForProject,
          checkoutsOf,
          ensureRoot,
          handOver,
          listForRepository,
          listByIds,
          setBase,
          remove,
          changeOwnerOf,
          nestedRepositories,
          newestLiveSessionId,
        };
      }),
    );
}

/** What every row of a set has the same: a checkout added later takes it from one already there. */
const sharedInSet = (row: typeof worktrees.$inferSelect) => ({
  name: row.name,
  sessionRuntime: row.sessionRuntime,
  usesProjectResources: row.usesProjectResources,
  accessPolicy: row.accessPolicy,
  changeOwnerUserId: row.changeOwnerUserId,
  changeOwnerRecorded: row.changeOwnerRecorded,
  changeOwnerProven: row.changeOwnerProven,
  removalPhase: row.removalPhase,
  removalId: row.removalId,
  removalSince: row.removalSince,
});

/**
 * The tables that say something of a whole worktree and are keyed by its first checkout, where its
 * sessions point. What belongs to one repository (its change, checkpoints and chain) stays, and so
 * do the databases named after the checkout, which its removal archives.
 */
export const KEPT_ON_FIRST_CHECKOUT = [
  "agent_memory_homes",
  "executor_layouts",
  "executor_retirements",
  "pre_release_migrations",
  "preview_preparations",
  "previews",
  "project_local_worktrees",
  "resource_selections",
  "session_embeds",
  "setup_runs",
  "worktree_nested_repositories",
  "worktree_owner_gaps",
  "worktree_session_owners",
];

const decodeHandoff = Schema.decodeUnknownSync(WorktreeHandoff);
const decodePin = Schema.decodeUnknownSync(WorktreeAccessPolicyPin);
const encodePin = Schema.encodeSync(WorktreeAccessPolicyPin);
const decodeProjectPolicy = Schema.decodeUnknownSync(ProjectAccessPolicy);

/** The canonical hash of a policy's rules: what a worktree pins and the hot pool compares. */
export const accessPolicyHash = (rules: AccessPolicyRules): string =>
  `sha256:${createHash("sha256").update(canonicalAccessPolicyJson(rules)).digest("hex")}`;

/** A pin of `rules` from `source`, taken now. */
export const accessPolicyPin = (
  rules: AccessPolicyRules,
  source: AccessPolicySource,
  pinnedAt: Date,
): WorktreeAccessPolicyPin => ({ rules, source, policyHash: accessPolicyHash(rules), pinnedAt });

const toWorktree = ({
  removalPhase: _phase,
  removalId: _id,
  removalSince: _since,
  changeOwnerRecorded: _recorded,
  setId: _set,
  repositoryId: _repository,
  ...row
}: typeof worktrees.$inferSelect): Worktree =>
  new Worktree({
    ...row,
    handoff: row.handoff === null ? null : decodeHandoff(row.handoff),
    accessPolicy: row.accessPolicy === null ? null : decodePin(row.accessPolicy),
  });

// Compile-time seam tripwire (same discipline as SessionsRepo): a column added
// to `worktrees` must land in @mend/domain's Worktree in the same change. A removal's mark and
// whether the change owner is recorded are exceptions: only the database's triggers and
// RemovalFencesRepo read them. So are its set and its repository, which `WorktreeSets` and
// `ProjectRepositories` answer for.
type WorktreeRowShape = Omit<
  typeof worktrees.$inferSelect,
  "removalPhase" | "removalId" | "removalSince" | "changeOwnerRecorded" | "setId" | "repositoryId"
>;
type ExactKeys<A, B> = [Exclude<keyof A, keyof B> | Exclude<keyof B, keyof A>] extends [never]
  ? true
  : never;
const worktreeSeamIntact: ExactKeys<WorktreeRowShape, Worktree> = true;
void worktreeSeamIntact;
