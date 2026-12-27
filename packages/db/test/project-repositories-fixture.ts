import type { ProjectId } from "@mend/domain";
import { ProjectRepositoryId } from "@mend/domain";
import { Project, ProjectRepository } from "@mend/domain/workbench";
import { Effect, Layer } from "effect";

import { ProjectRepositories } from "../src/repos/project-repositories.ts";
import { ProjectsRepo } from "../src/repos/projects/index.ts";

/** The one repository of a test's project, as the database makes it from the project's row. */
export const repositoryOf = (project: Project): ProjectRepository =>
  new ProjectRepository({
    id: ProjectRepositoryId.make(project.id),
    projectId: project.id,
    name: project.name,
    originUrl: project.originUrl,
    storePath: project.storePath,
    defaultBranch: project.defaultBranch,
    adoptedSha: project.adoptedSha,
    gitAuthMode: project.gitAuthMode,
    installCommand: project.installCommand,
    position: 0,
    createdAt: project.createdAt,
    updatedAt: project.updatedAt,
  });

/** `ProjectRepositories` for a test whose projects live in a `ProjectsRepo` of its own. */
export const ProjectRepositoriesTest: Layer.Layer<ProjectRepositories, never, ProjectsRepo> =
  Layer.effect(
    ProjectRepositories,
    Effect.gen(function* () {
      const projects = yield* ProjectsRepo;
      const firstOf = (id: ProjectId) => projects.byId(id).pipe(Effect.map(repositoryOf));
      return ProjectRepositories.of({
        firstOf,
        ofProject: (project) =>
          project instanceof Project
            ? Effect.succeed(repositoryOf(project))
            : firstOf(project.id).pipe(Effect.orDie),
        firstOfEach: (ids) =>
          Effect.forEach(ids, (id) => firstOf(id).pipe(Effect.option)).pipe(
            Effect.map(
              (found) =>
                new Map(
                  found.flatMap((repository) =>
                    repository._tag === "Some"
                      ? [[repository.value.projectId, repository.value] as const]
                      : [],
                  ),
                ),
            ),
          ),
        storeClaimed: () => Effect.succeed(true),
        // A removed project's too, as the table has them until a purge.
        listOf: (id) =>
          projects.byId(id).pipe(
            Effect.catchTag("ProjectNotFoundError", () =>
              projects.removedById(id).pipe(Effect.map((removed) => removed?.project ?? null)),
            ),
            Effect.map((project) => (project === null ? [] : [repositoryOf(project)])),
          ),
        useOf: () => Effect.succeed(new Map()),
        add: () => Effect.die(new Error("this test's projects have one repository each")),
        update: () => Effect.die(new Error("this test's repositories never change")),
        remove: () => Effect.die(new Error("this test's projects keep their repository")),
      });
    }),
  );
