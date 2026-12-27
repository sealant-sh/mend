import { MendApi, StoreFailure, CurrentUser, NotFound } from "@mend/api-contracts";
import { ProjectLinksRepo, WorktreesRepo, ProjectRepositories, ProjectsRepo } from "@mend/db";
import { canSeeProject } from "@mend/domain/workbench";
import { SessionCreateActions, startFromBase } from "@mend/sessions";
import { Effect, Layer } from "effect";
import { HttpApiBuilder, type HttpApiGroup } from "effect/http-api";

import { ProjectAccess } from "../../access.ts";
import { rewarmHotSessions, STORE_NAME } from "./shared.ts";

/**
 * Linked projects (ADR-0001): sibling adopted projects this project's sessions work in,
 * read-write, at /workspace/repos/<name>. The engine mounts the linked project's worktrees root
 * as a bindable root and binds the named worktree at launch.
 */
export const ProjectLinksHandlers = HttpApiBuilder.group(MendApi, "projectLinks", (handlers) =>
  handlers
    .handle("list", ({ params }) =>
      Effect.gen(function* () {
        const links = yield* ProjectLinksRepo;
        yield* (yield* ProjectAccess).project(params.id);
        return yield* links.listForProject(params.id);
      }),
    )
    .handle("add", ({ params, payload }) =>
      Effect.gen(function* () {
        const links = yield* ProjectLinksRepo;
        const worktrees = yield* WorktreesRepo;
        const sessionCreateActions = yield* SessionCreateActions;
        const access = yield* ProjectAccess;
        const parent = yield* access.manageProject(params.id);
        if (payload.linkedProjectId === params.id) {
          return yield* new StoreFailure({ message: "A project cannot link itself." });
        }
        // Same organization, and visible to the caller: a private target only to its creator.
        const linked = yield* access.project(payload.linkedProjectId);
        if (linked.organizationId !== parent.organizationId)
          return yield* new NotFound({ id: payload.linkedProjectId });
        if (!STORE_NAME.test(payload.name)) {
          return yield* new StoreFailure({
            message: `"${payload.name}" is not a usable link name (lowercase letters, digits, ".", "_", "-").`,
          });
        }
        // A link to a removed project still holds its name and its target until it is deleted.
        const clash = (yield* links.listAllForProject(params.id)).find(
          ({ link }) =>
            link.name === payload.name || link.linkedProjectId === payload.linkedProjectId,
        );
        if (clash !== undefined && !clash.targetListed) {
          const removed = yield* (yield* ProjectsRepo).removedById(clash.link.linkedProjectId);
          const viewer = yield* access.viewer(params.id);
          const target =
            removed !== null && viewer !== null && canSeeProject(removed.project, viewer)
              ? `the removed project ${removed.project.name}`
              : "a removed project";
          return yield* new StoreFailure({
            message: `The link ${clash.link.name} on this project points at ${target}. Delete that link, or Restore the project, then link again.`,
          });
        }
        if (clash !== undefined) {
          return yield* new StoreFailure({
            message: `Already linked on this project: ${clash.link.name} (${linked.name})`,
          });
        }
        // The worktree bound at launch: a named one must exist; none named picks the linked
        // project's worktree named after its default branch, created now if it is missing.
        const worktreeName = payload.worktreeName?.trim() ?? "";
        if (worktreeName !== "") {
          const named = yield* worktrees.byName(linked.id, worktreeName);
          if (named === null) {
            return yield* new StoreFailure({
              message: `${linked.name} has no worktree named ${worktreeName}.`,
            });
          }
        }
        const { defaultBranch } = yield* (yield* ProjectRepositories).ofProject(linked);
        const target =
          worktreeName === ""
            ? yield* sessionCreateActions
                .ensureWorktree(
                  linked.id,
                  { name: defaultBranch, start: startFromBase(null) },
                  (yield* CurrentUser).user.id,
                )
                .pipe(
                  Effect.mapError(
                    (error) =>
                      new StoreFailure({
                        message: `Could not prepare ${linked.name}'s ${defaultBranch} worktree: ${error.message}`,
                      }),
                  ),
                  Effect.map((worktree) => worktree.name),
                )
            : worktreeName;
        const created = yield* links.create({
          projectId: params.id,
          linkedProjectId: linked.id,
          name: payload.name,
          worktreeName: target,
        });
        yield* rewarmHotSessions(params.id);
        return created;
      }),
    )
    .handle("remove", ({ params }) =>
      Effect.gen(function* () {
        yield* (yield* ProjectAccess).manageProject(params.id);
        const links = yield* ProjectLinksRepo;
        const link = yield* links
          .byId(params.linkId)
          .pipe(Effect.mapError(() => new NotFound({ id: params.linkId })));
        if (link.projectId !== params.id) {
          return yield* new NotFound({ id: params.linkId });
        }
        yield* links.remove(params.linkId);
        yield* rewarmHotSessions(params.id);
      }),
    ),
).pipe(
  Layer.satisfiesSuccessType<HttpApiGroup.Service<"mend", "projectLinks">>(),
  Layer.satisfiesErrorType<never>(),
);
