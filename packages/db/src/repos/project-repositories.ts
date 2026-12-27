import type { ProjectId } from "@mend/domain";
import {
  type Project,
  ProjectRepository,
  redactNullableUrlCredentials,
} from "@mend/domain/workbench";
import { and, asc, eq, inArray } from "drizzle-orm";
import { Effect, Layer } from "effect";
import * as Context from "effect/Context";

import { MendDB } from "../client.ts";
import { projectRepositories, projects } from "../schema/workbench.ts";
import { ProjectNotFoundError, projectListed } from "./projects.ts";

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
  /** `ofProject` for many projects at once. */
  readonly firstOfEach: (
    projectIds: ReadonlyArray<ProjectId>,
  ) => Effect.Effect<ReadonlyMap<ProjectId, ProjectRepository>>;
  /** Whether a repository of any project, in any state, claims the store directory. */
  readonly storeClaimed: (storePath: string) => Effect.Effect<boolean>;
}

/** The Git repositories of each project (docs/adr/0032): where each is stored and reached. */
export class ProjectRepositories extends Context.Service<
  ProjectRepositories,
  ProjectRepositoriesShape
>()("@mend/db/repos/ProjectRepositories") {
  static readonly make: Effect.Effect<ProjectRepositoriesShape, never, MendDB> = Effect.gen(
    function* () {
      const db = yield* MendDB;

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

      const storeClaimed = Effect.fnUntraced(function* (storePath: string) {
        const rows = yield* db
          .select({ id: projectRepositories.id })
          .from(projectRepositories)
          .where(eq(projectRepositories.storePath, storePath))
          .limit(1)
          .pipe(Effect.orDie);
        return rows.length > 0;
      });

      return ProjectRepositories.of({ firstOf, ofProject, firstOfEach, storeClaimed });
    },
  );

  static readonly layer: Layer.Layer<ProjectRepositories, never, MendDB> = Layer.effect(
    this,
    this.make,
  );
}

// Everyone who can see the project can read its repositories: a credential in the URL never
// leaves here, whatever an older server stored.
const toProjectRepository = ({
  removalPhase: _phase,
  removalId: _id,
  removalSince: _since,
  ...row
}: typeof projectRepositories.$inferSelect): ProjectRepository =>
  new ProjectRepository({ ...row, originUrl: redactNullableUrlCredentials(row.originUrl) });
