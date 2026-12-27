import { PgClient } from "@effect/sql-pg";
import type { ProjectId, ProjectRepositoryId, Sha, WorktreeId } from "@mend/domain";
import {
  type GitAuthMode,
  type Project,
  ProjectRepository,
  redactNullableUrlCredentials,
} from "@mend/domain/workbench";
import { and, asc, countDistinct, eq, inArray, isNotNull, max, ne, sql as raw } from "drizzle-orm";
import { DateTime, Effect, Layer, Schema } from "effect";
import * as Context from "effect/Context";

import { MendDB } from "../client.ts";
import { notifyEvent } from "../events.ts";
import { agentSessions, projectRepositories, projects, worktrees } from "../schema/workbench.ts";
import { ProjectNotFoundError, projectListed } from "./projects.ts";
import { uniqueViolationConstraint } from "./unique-violation.ts";

/** Another repository of the project has the name. */
export class RepositoryNameTakenError extends Schema.TaggedError<RepositoryNameTakenError>()(
  "RepositoryNameTakenError",
  { name: Schema.String },
) {}

/** A repository adopted into a project after its first. */
export interface NewProjectRepository {
  /** Caller-supplied: its store directory is named after it. */
  readonly id: ProjectRepositoryId;
  readonly projectId: ProjectId;
  readonly name: string;
  readonly originUrl: string | null;
  readonly storePath: string;
  readonly defaultBranch: string;
  readonly adoptedSha: Sha | null;
  readonly gitAuthMode: GitAuthMode;
  readonly installCommand: string | null;
}

/** What a person changes about a repository; an absent field keeps its value. */
export interface ProjectRepositoryChange {
  readonly name?: string;
  readonly defaultBranch?: string;
  readonly gitAuthMode?: GitAuthMode;
  readonly installCommand?: string | null;
}

/** How much work sits in a repository: the worktrees with a checkout of it, and their sessions. */
export interface RepositoryUse {
  readonly worktrees: number;
  readonly sessions: number;
}

export interface ProjectRepositoriesShape {
  /**
   * A listed project's first repository, for work that knows one repository per project: every
   * caller of this and of `ofProject` is a place to choose one once a project may have several.
   */
  readonly firstOf: (
    projectId: ProjectId,
  ) => Effect.Effect<ProjectRepository, ProjectNotFoundError>;
  /**
   * The first repository of a project the caller has read, removed since or not: it is there as
   * long as the project's row is.
   */
  readonly ofProject: (project: Pick<Project, "id">) => Effect.Effect<ProjectRepository>;
  /**
   * The repository a worktree is a checkout of; for a set's root, the set's first. Dies for a
   * worktree that is not there.
   */
  readonly ofWorktree: (id: WorktreeId) => Effect.Effect<ProjectRepository>;
  /** `ofProject` for many projects at once. */
  readonly firstOfEach: (
    projectIds: ReadonlyArray<ProjectId>,
  ) => Effect.Effect<ReadonlyMap<ProjectId, ProjectRepository>>;
  /** The repositories each of these projects has after its first, in order. */
  readonly laterOf: (
    projectIds: ReadonlyArray<ProjectId>,
  ) => Effect.Effect<ReadonlyArray<ProjectRepository>>;
  /** Every repository of a project, in order. */
  readonly listOf: (projectId: ProjectId) => Effect.Effect<ReadonlyArray<ProjectRepository>>;
  /**
   * The use of each of a project's repositories that has any: its checkouts, and the sessions that
   * have no other checkout to go on in.
   */
  readonly useOf: (
    projectId: ProjectId,
  ) => Effect.Effect<ReadonlyMap<ProjectRepositoryId, RepositoryUse>>;
  /** Adds a repository to a listed project, after the ones it has. */
  readonly add: (
    repository: NewProjectRepository,
  ) => Effect.Effect<ProjectRepository, ProjectNotFoundError | RepositoryNameTakenError>;
  /** Null when the project has no such repository. The first one's change is mirrored on its project. */
  readonly update: (
    projectId: ProjectId,
    id: ProjectRepositoryId,
    change: ProjectRepositoryChange,
  ) => Effect.Effect<ProjectRepository | null, RepositoryNameTakenError>;
  /**
   * Removes a repository, leaving the next one first when it was. False when it is the project's
   * only one, or is not there; its worktrees' rows must be gone already.
   */
  readonly remove: (projectId: ProjectId, id: ProjectRepositoryId) => Effect.Effect<boolean>;
  /** Whether a repository of any project, in any state, claims the store directory. */
  readonly storeClaimed: (storePath: string) => Effect.Effect<boolean>;
}

/** The Git repositories of each project (docs/adr/0032): where each is stored and reached. */
export class ProjectRepositories extends Context.Service<
  ProjectRepositories,
  ProjectRepositoriesShape
>()("@mend/db/repos/ProjectRepositories") {
  static readonly make: Effect.Effect<ProjectRepositoriesShape, never, MendDB | PgClient.PgClient> =
    Effect.gen(function* () {
      const db = yield* MendDB;
      const sql = yield* PgClient.PgClient;

      const firstOf = Effect.fnUntraced(function* (projectId: ProjectId) {
        const [row] = yield* db
          .select({ repository: projectRepositories })
          .from(projectRepositories)
          .innerJoin(projects, eq(projects.id, projectRepositories.projectId))
          .where(and(eq(projectRepositories.projectId, projectId), projectListed))
          .orderBy(asc(projectRepositories.position))
          .limit(1)
          .pipe(Effect.orDie);
        if (row === undefined) return yield* new ProjectNotFoundError({ projectId });
        return toProjectRepository(row.repository);
      });

      const ofProject = Effect.fnUntraced(function* (project: Pick<Project, "id">) {
        const [row] = yield* db
          .select()
          .from(projectRepositories)
          .where(eq(projectRepositories.projectId, project.id))
          .orderBy(asc(projectRepositories.position))
          .limit(1)
          .pipe(Effect.orDie);
        if (row === undefined)
          return yield* Effect.die(new Error(`project ${project.id} has no repository`));
        return toProjectRepository(row);
      });

      const ofWorktree = Effect.fnUntraced(function* (id: WorktreeId) {
        const [row] = yield* db
          .select({ repository: projectRepositories })
          .from(worktrees)
          .innerJoin(projectRepositories, eq(projectRepositories.id, worktrees.repositoryId))
          .where(
            raw`${worktrees.setId} = (SELECT w.set_id FROM worktrees w WHERE w.id = ${id})
              AND (${worktrees.id} = ${id} OR EXISTS (SELECT 1 FROM worktrees w
                WHERE w.id = ${id} AND w.repository_id IS NULL))`,
          )
          .orderBy(asc(projectRepositories.position))
          .limit(1)
          .pipe(Effect.orDie);
        if (row === undefined)
          return yield* Effect.die(new Error(`worktree ${id} has no repository`));
        return toProjectRepository(row.repository);
      });

      const firstOfEach = Effect.fnUntraced(function* (projectIds: ReadonlyArray<ProjectId>) {
        if (projectIds.length === 0) return new Map<ProjectId, ProjectRepository>();
        const rows = yield* db
          .selectDistinctOn([projectRepositories.projectId])
          .from(projectRepositories)
          .where(inArray(projectRepositories.projectId, [...projectIds]))
          .orderBy(asc(projectRepositories.projectId), asc(projectRepositories.position))
          .pipe(Effect.orDie);
        return new Map(rows.map((row) => [row.projectId, toProjectRepository(row)]));
      });

      const laterOf = Effect.fnUntraced(function* (projectIds: ReadonlyArray<ProjectId>) {
        if (projectIds.length === 0) return [];
        const rows = yield* db
          .select()
          .from(projectRepositories)
          .where(inArray(projectRepositories.projectId, [...projectIds]))
          .orderBy(asc(projectRepositories.projectId), asc(projectRepositories.position))
          .pipe(Effect.orDie);
        return rows
          .filter((row, at) => rows[at - 1]?.projectId === row.projectId)
          .map(toProjectRepository);
      });

      const storeClaimed = Effect.fnUntraced(function* (storePath: string) {
        const rows = yield* db
          .select({ id: projectRepositories.id })
          .from(projectRepositories)
          .where(eq(projectRepositories.storePath, storePath))
          .limit(1)
          .pipe(Effect.orDie);
        return rows.length > 0;
      });

      const listOf = Effect.fnUntraced(function* (projectId: ProjectId) {
        const rows = yield* db
          .select()
          .from(projectRepositories)
          .where(eq(projectRepositories.projectId, projectId))
          .orderBy(asc(projectRepositories.position))
          .pipe(Effect.orDie);
        return rows.map(toProjectRepository);
      });

      const useOf = Effect.fnUntraced(function* (projectId: ProjectId) {
        const rows = yield* db
          .select({
            id: worktrees.repositoryId,
            worktrees: countDistinct(worktrees.id),
            sessions: countDistinct(agentSessions.id),
          })
          .from(worktrees)
          .leftJoin(
            agentSessions,
            and(
              eq(agentSessions.worktreeId, worktrees.id),
              raw`NOT EXISTS (SELECT 1 FROM worktrees other WHERE other.set_id = ${worktrees.setId}
                AND other.id <> ${worktrees.id} AND other.repository_id IS NOT NULL)`,
            ),
          )
          .where(and(eq(worktrees.projectId, projectId), isNotNull(worktrees.repositoryId)))
          .groupBy(worktrees.repositoryId)
          .pipe(Effect.orDie);
        return new Map(rows.flatMap(({ id, ...use }) => (id === null ? [] : [[id, use] as const])));
      });

      /** Takes the project's row, so its repositories' order changes one writer at a time. */
      const lockListed = (projectId: ProjectId) =>
        db
          .select({ id: projects.id })
          .from(projects)
          .where(and(eq(projects.id, projectId), projectListed))
          .for("no key update");

      const nameTaken = (name: string) => (error: unknown) =>
        uniqueViolationConstraint(error) === "project_repositories_project_name_key"
          ? Effect.fail(new RepositoryNameTakenError({ name }))
          : Effect.die(error);

      const add = Effect.fnUntraced(function* (repository: NewProjectRepository) {
        const { projectId } = repository;
        const row = yield* sql
          .withTransaction(
            Effect.gen(function* () {
              if ((yield* lockListed(projectId)).length === 0) return null;
              const [last] = yield* db
                .select({ position: max(projectRepositories.position) })
                .from(projectRepositories)
                .where(eq(projectRepositories.projectId, projectId));
              const [added] = yield* db
                .insert(projectRepositories)
                .values({ ...repository, position: (last?.position ?? -1) + 1 })
                .returning();
              yield* notifyEvent(sql, { type: "project", projectId });
              return added ?? null;
            }),
          )
          .pipe(Effect.catch(nameTaken(repository.name)));
        if (row === null) return yield* new ProjectNotFoundError({ projectId });
        return toProjectRepository(row);
      });

      /** The first repository of the project, whose fields `projects` mirrors for one release. */
      const mirrorFirst = Effect.fnUntraced(function* (projectId: ProjectId) {
        const [first] = yield* db
          .select()
          .from(projectRepositories)
          .where(eq(projectRepositories.projectId, projectId))
          .orderBy(asc(projectRepositories.position))
          .limit(1);
        if (first === undefined) return;
        yield* db
          .update(projects)
          .set({
            originUrl: first.originUrl,
            storePath: first.storePath,
            defaultBranch: first.defaultBranch,
            adoptedSha: first.adoptedSha,
            gitAuthMode: first.gitAuthMode,
            installCommand: first.installCommand,
            updatedAt: yield* DateTime.nowAsDate,
          })
          .where(and(eq(projects.id, projectId), projectListed));
      });

      const update = Effect.fnUntraced(function* (
        projectId: ProjectId,
        id: ProjectRepositoryId,
        change: ProjectRepositoryChange,
      ) {
        const row = yield* sql
          .withTransaction(
            Effect.gen(function* () {
              if ((yield* lockListed(projectId)).length === 0) return null;
              const [updated] = yield* db
                .update(projectRepositories)
                .set({ ...change, updatedAt: yield* DateTime.nowAsDate })
                .where(
                  and(eq(projectRepositories.id, id), eq(projectRepositories.projectId, projectId)),
                )
                .returning();
              if (updated === undefined) return null;
              yield* mirrorFirst(projectId);
              yield* notifyEvent(sql, { type: "project", projectId });
              return updated;
            }),
          )
          .pipe(Effect.catch(nameTaken(change.name ?? "")));
        return row === null ? null : toProjectRepository(row);
      });

      const remove = Effect.fnUntraced(function* (projectId: ProjectId, id: ProjectRepositoryId) {
        return yield* sql
          .withTransaction(
            Effect.gen(function* () {
              if ((yield* lockListed(projectId)).length === 0) return false;
              const others = yield* db
                .select({ id: projectRepositories.id })
                .from(projectRepositories)
                .where(
                  and(eq(projectRepositories.projectId, projectId), ne(projectRepositories.id, id)),
                );
              if (others.length === 0) return false;
              const removed = yield* db
                .delete(projectRepositories)
                .where(
                  and(eq(projectRepositories.id, id), eq(projectRepositories.projectId, projectId)),
                )
                .returning({ id: projectRepositories.id });
              if (removed.length === 0) return false;
              yield* mirrorFirst(projectId);
              yield* notifyEvent(sql, { type: "project", projectId });
              return true;
            }),
          )
          .pipe(Effect.orDie);
      });

      return ProjectRepositories.of({
        firstOf,
        ofProject,
        ofWorktree,
        firstOfEach,
        laterOf,
        listOf,
        useOf,
        add,
        update,
        remove,
        storeClaimed,
      });
    });

  static readonly layer: Layer.Layer<ProjectRepositories, never, MendDB | PgClient.PgClient> =
    Layer.effect(this, this.make);
}

// Everyone who can see the project can read its repositories: a credential in the URL never
// leaves here, whatever an older server stored.
export const toProjectRepository = ({
  removalPhase: _phase,
  removalId: _id,
  removalSince: _since,
  ...row
}: typeof projectRepositories.$inferSelect): ProjectRepository =>
  new ProjectRepository({ ...row, originUrl: redactNullableUrlCredentials(row.originUrl) });
