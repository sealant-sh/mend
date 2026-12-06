import {
  CurrentUser,
  MendApi,
  NotFound,
  SkillRejected,
  SkillStaleWrite,
  SkillsSyncReport,
} from "@mend/api-contracts";
import {
  ProjectsRepo,
  SkillsRepo,
  type SkillDuplicateNameError,
  type SkillInvalidError,
  type SkillLimitError,
  type SkillOwner,
} from "@mend/db";
import type { ProjectId, SkillId } from "@mend/domain";
import { MaintenanceActions } from "@mend/sessions";
import { Effect, Layer } from "effect";
import { HttpApiBuilder, type HttpApiGroup } from "effect/http-api";

import { ProjectAccess } from "../access.ts";

/**
 * Skill libraries over `SkillsRepo`. Authorization is by scope: user skills
 * belong to the authenticated account (anyone else's read as absent — 404,
 * never 403); project skills follow their project (docs/adr/0003): whoever
 * can see the project reads them, whoever manages it changes them.
 */

/** Repo write refusals as one readable 422; the message already says which rule bit. */
const rejected = (
  error: SkillInvalidError | SkillDuplicateNameError | SkillLimitError,
): SkillRejected =>
  new SkillRejected({
    message:
      error._tag === "SkillInvalidError"
        ? error.message
        : error._tag === "SkillDuplicateNameError"
          ? `a skill named ${error.name} already exists in that library`
          : `that library is capped at ${error.limit} skills`,
  });

/** New sessions read skills at provision, so pooled skeletons rebake on a library change. */
const rewarmForOwner = (owner: SkillOwner) =>
  Effect.gen(function* () {
    const maintenanceActions = yield* MaintenanceActions;
    const projects = yield* ProjectsRepo;
    if (owner.scope === "project") {
      yield* maintenanceActions.reconcileHotSessions(owner.projectId);
      return;
    }
    // A user's library feeds sessions in their own organization only.
    const viewer = yield* (yield* ProjectAccess).viewer();
    if (viewer === null) return;
    const all = yield* projects.listForOrganization(viewer.organizationId);
    yield* Effect.forEach(
      all.filter((project) => project.hotSessions > 0),
      (project) => maintenanceActions.reconcileHotSessions(project.id),
    );
  });

const resolveOwner = (
  caller: { readonly user: { readonly id: string } },
  payload: { readonly scope: "user" | "project"; readonly projectId: ProjectId | null },
): Effect.Effect<SkillOwner, SkillRejected> =>
  payload.scope === "user"
    ? Effect.succeed({ scope: "user", userId: caller.user.id })
    : payload.projectId === null
      ? Effect.fail(new SkillRejected({ message: "a project skill needs a projectId" }))
      : Effect.succeed({ scope: "project", projectId: payload.projectId });

/**
 * The skill when the caller may read it (their own user skill, or a project skill of a visible
 * project), or may change it (`manage`: a project skill of a project they manage).
 */
const reachableSkill = (skillId: SkillId, manage: boolean) =>
  Effect.gen(function* () {
    const caller = yield* CurrentUser;
    const repo = yield* SkillsRepo;
    const access = yield* ProjectAccess;
    const bundle = yield* repo
      .byId(skillId)
      .pipe(Effect.mapError(() => new NotFound({ id: skillId })));
    if (bundle.skill.scope === "user") {
      if (bundle.skill.ownerUserId !== caller.user.id) return yield* new NotFound({ id: skillId });
      return bundle;
    }
    const projectId = bundle.skill.projectId;
    if (projectId === null) return yield* new NotFound({ id: skillId });
    yield* (manage ? access.manageProject(projectId) : access.project(projectId)).pipe(
      Effect.mapError(() => new NotFound({ id: skillId })),
    );
    return bundle;
  });

/** A project library write needs to manage that project; a user library is the caller's own. */
const authorizeOwner = (owner: SkillOwner) =>
  Effect.gen(function* () {
    if (owner.scope === "project") yield* (yield* ProjectAccess).manageProject(owner.projectId);
  });

export const SkillsHandlers = HttpApiBuilder.group(MendApi, "skills", (handlers) =>
  handlers
    .handle("list", () =>
      Effect.gen(function* () {
        const caller = yield* CurrentUser;
        const repo = yield* SkillsRepo;
        return yield* repo.listForUser(caller.user.id);
      }),
    )
    .handle("forProject", ({ params }) =>
      Effect.gen(function* () {
        const repo = yield* SkillsRepo;
        yield* (yield* ProjectAccess).project(params.id);
        return yield* repo.listForProject(params.id);
      }),
    )
    .handle("detail", ({ params }) =>
      Effect.gen(function* () {
        return yield* reachableSkill(params.skillId, false);
      }),
    )
    .handle("create", ({ payload }) =>
      Effect.gen(function* () {
        const caller = yield* CurrentUser;
        const repo = yield* SkillsRepo;
        const owner = yield* resolveOwner(caller, payload);
        yield* authorizeOwner(owner);
        const bundle = yield* repo
          .create(owner, {
            name: payload.name,
            description: payload.description,
            files: payload.files,
          })
          .pipe(
            Effect.catchTag("ProjectNotFoundError", (error) =>
              Effect.fail(new NotFound({ id: error.projectId })),
            ),
            Effect.catchTags({
              SkillInvalidError: (error) => Effect.fail(rejected(error)),
              SkillDuplicateNameError: (error) => Effect.fail(rejected(error)),
              SkillLimitError: (error) => Effect.fail(rejected(error)),
            }),
          );
        yield* rewarmForOwner(owner);
        return bundle;
      }),
    )
    .handle("update", ({ params, payload }) =>
      Effect.gen(function* () {
        const caller = yield* CurrentUser;
        const repo = yield* SkillsRepo;
        yield* reachableSkill(params.skillId, true);
        const bundle = yield* repo
          .update(params.skillId, {
            name: payload.name,
            description: payload.description,
            files: payload.files,
            expectedRevision: payload.expectedRevision,
          })
          .pipe(
            Effect.catchTags({
              SkillNotFoundError: () => Effect.fail(new NotFound({ id: params.skillId })),
              SkillInvalidError: (error) => Effect.fail(rejected(error)),
              SkillDuplicateNameError: (error) => Effect.fail(rejected(error)),
              SkillStaleWriteError: (error) =>
                Effect.fail(
                  new SkillStaleWrite({
                    skillId: params.skillId,
                    currentRevision: error.currentRevision,
                  }),
                ),
            }),
          );
        yield* rewarmForOwner(
          bundle.skill.projectId === null
            ? { scope: "user", userId: caller.user.id }
            : { scope: "project", projectId: bundle.skill.projectId },
        );
        return bundle;
      }),
    )
    .handle("remove", ({ params }) =>
      Effect.gen(function* () {
        const caller = yield* CurrentUser;
        const repo = yield* SkillsRepo;
        const current = yield* reachableSkill(params.skillId, true);
        yield* repo
          .remove(params.skillId)
          .pipe(Effect.mapError(() => new NotFound({ id: params.skillId })));
        yield* rewarmForOwner(
          current.skill.projectId === null
            ? { scope: "user", userId: caller.user.id }
            : { scope: "project", projectId: current.skill.projectId },
        );
      }),
    )
    .handle("sync", ({ payload }) =>
      Effect.gen(function* () {
        const caller = yield* CurrentUser;
        const repo = yield* SkillsRepo;
        const owner = yield* resolveOwner(caller, payload);
        yield* authorizeOwner(owner);
        const report = yield* repo.sync(owner, payload.skills, { prune: payload.prune }).pipe(
          Effect.catchTag("ProjectNotFoundError", (error) =>
            Effect.fail(new NotFound({ id: error.projectId })),
          ),
          Effect.catchTags({
            SkillInvalidError: (error) => Effect.fail(rejected(error)),
            SkillDuplicateNameError: (error) => Effect.fail(rejected(error)),
            SkillLimitError: (error) => Effect.fail(rejected(error)),
          }),
        );
        yield* rewarmForOwner(owner);
        return new SkillsSyncReport(report);
      }),
    ),
).pipe(
  Layer.satisfiesSuccessType<HttpApiGroup.Service<"mend", "skills">>(),
  Layer.satisfiesErrorType<never>(),
);
