import type { ProjectId } from "@mend/domain";
import { ProjectRepositoryId } from "@mend/domain";
import { Project, ProjectRepository } from "@mend/domain/workbench";
import { Effect, Layer, Option } from "effect";

import { ProjectRepositories } from "../src/repos/project-repositories.ts";
import { ProjectsRepo } from "../src/repos/projects/index.ts";
import { WorktreesRepo } from "../src/repos/worktrees.ts";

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

/** The repositories a test's projects have after their first. */
export type LaterRepositories = ReadonlyMap<string, ReadonlyArray<ProjectRepository>>;

export const repositoriesOf = (
  project: Project,
  later?: LaterRepositories,
): ReadonlyArray<ProjectRepository> => [repositoryOf(project), ...(later?.get(project.id) ?? [])];

/** `ProjectRepositories` for a test whose projects live in a `ProjectsRepo` of its own. */
export const projectRepositoriesTest = (
  later?: LaterRepositories,
): Layer.Layer<ProjectRepositories, never, ProjectsRepo> =>
  Layer.effect(
    ProjectRepositories,
    Effect.gen(function* () {
      const projects = yield* ProjectsRepo;
      const worktrees = yield* Effect.serviceOption(WorktreesRepo);
      const firstOf = (id: ProjectId) => projects.byId(id).pipe(Effect.map(repositoryOf));
      return ProjectRepositories.of({
        firstOf,
        ofProject: (project) =>
          project instanceof Project
            ? Effect.succeed(repositoryOf(project))
            : firstOf(project.id).pipe(Effect.orDie),
        ofWorktree: (id) =>
          Option.match(worktrees, {
            onNone: () => Effect.die(new Error("this test's worktrees are not in a WorktreesRepo")),
            onSome: (repo) =>
              repo.checkoutsOf(id).pipe(
                Effect.flatMap(({ checkouts }) => {
                  const own = checkouts.find(({ worktree }) => worktree.id === id) ?? checkouts[0];
                  return own === undefined
                    ? Effect.die(new Error(`worktree ${id} has no repository`))
                    : Effect.succeed(own.repository);
                }),
                Effect.orDie,
              ),
          }),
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
        laterOf: (ids) => Effect.sync(() => ids.flatMap((id) => later?.get(id) ?? [])),
        storeClaimed: () => Effect.succeed(true),
        // A removed project's too, as the table has them until a purge.
        listOf: (id) =>
          projects.byId(id).pipe(
            Effect.catchTag("ProjectNotFoundError", () =>
              projects.removedById(id).pipe(Effect.map((removed) => removed?.project ?? null)),
            ),
            Effect.map((project) => (project === null ? [] : repositoriesOf(project, later))),
          ),
        useOf: () => Effect.succeed(new Map()),
        add: () => Effect.die(new Error("this test's projects have one repository each")),
        update: () => Effect.die(new Error("this test's repositories never change")),
        remove: () => Effect.die(new Error("this test's projects keep their repository")),
      });
    }),
  );

/** The same, where each project has one repository. */
export const ProjectRepositoriesTest: Layer.Layer<ProjectRepositories, never, ProjectsRepo> =
  projectRepositoriesTest();
