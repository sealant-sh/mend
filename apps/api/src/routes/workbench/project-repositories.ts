import { CurrentUser, MendApi, NotFound, ProjectBranch } from "@mend/api-contracts";
import { AuditEventsRepo, ProjectRepositories } from "@mend/db";
import { canRemoveProject } from "@mend/domain/workbench";
import { StoreRepositories } from "@mend/store";
import { Effect, Layer } from "effect";
import { HttpApiBuilder, type HttpApiGroup } from "effect/http-api";

import { ProjectAccess } from "../../access.ts";
import { addRepository, listRepositories, updateRepository } from "../../project-repositories.ts";
import { Removal } from "../../removal.ts";
import { readFailure } from "./shared.ts";

/** The Git repositories a project owns (docs/adr/0032): reading, adding, changing and removing them. */
export const ProjectRepositoriesHandlers = HttpApiBuilder.group(
  MendApi,
  "projectRepositories",
  (handlers) =>
    handlers
      .handle("list", ({ params }) =>
        Effect.gen(function* () {
          const project = yield* (yield* ProjectAccess).project(params.id);
          return yield* listRepositories(project.id);
        }),
      )
      .handle("add", ({ params, payload }) =>
        Effect.gen(function* () {
          return yield* addRepository(
            yield* (yield* ProjectAccess).manageProject(params.id),
            payload,
          );
        }),
      )
      .handle("update", ({ params, payload }) =>
        Effect.gen(function* () {
          return yield* updateRepository(
            yield* (yield* ProjectAccess).manageProject(params.id),
            params.repositoryId,
            payload,
          );
        }),
      )
      .handle("remove", ({ params, query }) =>
        Effect.gen(function* () {
          // It deletes everyone's worktrees of the repository, so it asks what removing the project does.
          const access = yield* ProjectAccess;
          const project = yield* access.manageProject(params.id);
          const viewer = yield* access.viewer(project.id);
          if (viewer === null || !canRemoveProject(project, viewer))
            return yield* new NotFound({ id: params.id });
          const report = yield* (yield* Removal).repository(
            project,
            params.repositoryId,
            { userId: viewer.userId, managesProject: true },
            query.force === "true",
          );
          yield* (yield* AuditEventsRepo).record({
            organizationId: project.organizationId,
            actorUserId: (yield* CurrentUser).user.id,
            action: "project.repository_removed",
            subjectType: "project",
            subjectId: project.id,
            data: {
              name: report.name,
              project: project.name,
              worktrees: report.worktrees,
              dropped: report.dropped.length,
            },
          });
          return report;
        }),
      )
      .handle("branches", ({ params }) =>
        Effect.gen(function* () {
          const project = yield* (yield* ProjectAccess).project(params.id);
          const repository = (yield* (yield* ProjectRepositories).listOf(project.id)).find(
            ({ id }) => id === params.repositoryId,
          );
          if (repository === undefined) return yield* new NotFound({ id: params.repositoryId });
          const branches = yield* (yield* StoreRepositories)
            .listBranches(repository.storePath)
            .pipe(Effect.mapError(readFailure));
          return branches.map((branch) => new ProjectBranch(branch));
        }),
      ),
).pipe(
  Layer.satisfiesSuccessType<HttpApiGroup.Service<"mend", "projectRepositories">>(),
  Layer.satisfiesErrorType<never>(),
);
