import { type AuthenticatedSession, CurrentUser } from "@mend/api-contracts";
import {
  OrganizationSettingsRepo,
  OrganizationMembersRepo,
  ProjectRepositories,
  ProjectsRepo,
  SettingsRepo,
  UserGitAccessRepo,
  UserGitAuthorRepo,
} from "@mend/db";
import { type OrganizationId, ProjectId } from "@mend/domain";
import { capturedServices } from "@mend/domain/captured-services";
import {
  firstCommitAuthor,
  type Project,
  type ProjectName,
  projectNameCandidates,
  scratchProjectName,
} from "@mend/domain/workbench";
import { WorkspaceRuntimesReport } from "@mend/sealant";
import { DeploymentConfig, StoreRepositories, type StoreServices } from "@mend/store";
import { Clock, Context, DateTime, Duration, Effect, Layer, Schema } from "effect";

import { signInOf } from "./access.ts";
import { newProjectWorkspaceImageFor } from "./routes/organization-settings.ts";

/** A creation refusal a caller can display without persistence or Git details. */
export class ProjectCreationRefused extends Schema.TaggedError<ProjectCreationRefused>()(
  "ProjectCreationRefused",
  { message: Schema.String },
) {}

/** Creation is the only project operation with no existing organization to authorize against. */
export const projectDestination = Effect.fnUntraced(function* (
  caller: AuthenticatedSession,
  organizations: OrganizationMembersRepo["Service"],
) {
  if (caller.projectScope === "account") {
    const destination = yield* organizations.t3Destination(caller.user.id);
    if (destination !== null) return destination;
    return yield* new ProjectCreationRefused({
      message: "Choose a default organization for T3 Code in Mend under Settings → Profile.",
    });
  }
  const membership = yield* organizations.activeMembership(signInOf(caller));
  if (membership === null)
    return yield* new ProjectCreationRefused({
      message: "This account belongs to no organization, so it cannot create projects.",
    });
  return membership.organization.id;
});

export interface ProjectCreationShape {
  readonly createNew: (
    name: ProjectName,
  ) => Effect.Effect<Project, ProjectCreationRefused, CurrentUser>;
  readonly ensureScratch: () => Effect.Effect<Project, ProjectCreationRefused, CurrentUser>;
}

/** Request identity is read per operation, never captured when the layer is built. */
export const make: Effect.Effect<ProjectCreationShape, never, ProjectCreationRequirements> =
  Effect.gen(function* () {
    const organizations = yield* OrganizationMembersRepo;
    const projects = yield* ProjectsRepo;
    const authors = yield* UserGitAuthorRepo;
    const access = yield* UserGitAccessRepo;
    const storeRepositories = yield* StoreRepositories;
    const imageContext = yield* capturedServices<
      OrganizationSettingsRepo | SettingsRepo | DeploymentConfig | WorkspaceRuntimesReport
    >();
    const refuse = (message: string) => Effect.fail(new ProjectCreationRefused({ message }));
    const exhausted = refuse("No project name is available for this request. Choose another name.");

    const currentCreator: Effect.Effect<Creator, ProjectCreationRefused, CurrentUser> = Effect.gen(
      function* () {
        const caller = yield* CurrentUser;
        return {
          user: caller.user,
          organizationId: yield* projectDestination(caller, organizations),
        };
      },
    );

    /** The repository is the attempt's until SQL takes it; "lost" means another request won. */
    const attempt = (creator: Creator, name: ProjectName, purpose: "named" | "scratch") =>
      Effect.gen(function* () {
        const author = firstCommitAuthor((yield* authors.resolve(creator.user.id)) ?? creator.user);
        const gitAuthMode = (yield* access.mode(creator.user.id)) ?? "mend-key";
        const id = ProjectId.make(crypto.randomUUID());
        // Keep the ownership handoff to SQL uninterrupted; only confirmed rollback permits cleanup.
        return yield* Effect.uninterruptible(
          Effect.gen(function* () {
            const repository = yield* storeRepositories
              .createRepository(id, {
                readme: `# ${name}\n`,
                author,
                at: yield* DateTime.nowAsDate,
              })
              .pipe(
                Effect.mapError((error) => new ProjectCreationRefused({ message: error.message })),
              );
            const inserted = yield* projects
              .publishInitialized({
                id,
                organizationId: creator.organizationId,
                createdByUserId: creator.user.id,
                name,
                storePath: repository.storePath,
                defaultBranch: repository.defaultBranch,
                headSha: repository.headSha,
                gitAuthMode,
                purpose,
                // What its organization inherits, unless that cannot run where its sessions run.
                workspaceImage: yield* newProjectWorkspaceImageFor(creator.organizationId).pipe(
                  Effect.provideContext(imageContext),
                ),
              })
              .pipe(
                Effect.map((project) => ({ kind: "created" as const, project })),
                Effect.catchTags({
                  ProjectNameTakenError: () => Effect.succeed({ kind: "lost" as const }),
                  ScratchProjectExistsError: () => Effect.succeed({ kind: "lost" as const }),
                  ProjectMembershipChanged: () => Effect.succeed({ kind: "departed" as const }),
                  ProjectNotPublished: () => Effect.succeed({ kind: "unpublished" as const }),
                  // The repository stays marked: the startup sweep keeps it if the row exists.
                  ProjectPublicationUnconfirmed: () =>
                    refuse(
                      "Project creation could have completed, but Mend could not confirm it. Refresh projects before trying again.",
                    ),
                }),
              );
            if (inserted.kind === "created") {
              yield* storeRepositories.settleCreatedRepository(repository.storePath);
              return inserted.project;
            }
            const removed = yield* storeRepositories.removeProjectStore(repository.storePath);
            if (removed.leftover !== null)
              return yield* refuse(
                "The unused project repository could not be removed. Ask the operator to inspect the store.",
              );
            if (inserted.kind === "departed")
              return yield* refuse("Organization membership changed during project creation.");
            if (inserted.kind === "unpublished")
              return yield* refuse(
                "Mend could not register the project, so it made nothing. Try again.",
              );
            return "lost" as const;
          }),
        );
      });

    const scratchOf = (creator: Creator) =>
      projects
        .byScratchOwner(creator.user.id)
        .pipe(
          Effect.flatMap((project) =>
            project === null || project.organizationId === creator.organizationId
              ? Effect.succeed(project)
              : refuse(
                  "The scratch project belongs to a different organization. Ask an organization owner to recover it.",
                ),
          ),
        );

    /**
     * The project made from the first free candidate of `base`; null when every one is taken. A
     * scratch request answers with the person's scratch project once a concurrent first use has
     * made it, whichever name it took.
     */
    const allocate = (creator: Creator, base: ProjectName, purpose: "named" | "scratch") =>
      Effect.gen(function* () {
        for (const name of projectNameCandidates(base)) {
          const taken = yield* projects.byName(creator.organizationId, name);
          if (taken !== null) {
            if (purpose === "scratch" && taken.scratchOwnerUserId === creator.user.id) return taken;
            continue;
          }
          const made = yield* attempt(creator, name, purpose);
          if (made !== "lost") return made;
          if (purpose === "scratch") {
            const winner = yield* scratchOf(creator);
            if (winner !== null) return winner;
          }
        }
        return null;
      });

    return ProjectCreation.of({
      createNew: Effect.fn("ProjectCreation.createNew")(function* (name: ProjectName) {
        return (yield* allocate(yield* currentCreator, name, "named")) ?? (yield* exhausted);
      }),
      ensureScratch: Effect.fnUntraced(function* () {
        const caller = yield* CurrentUser;
        if (caller.projectScope === "account") {
          const existing = yield* projects.byScratchOwner(caller.user.id);
          if (existing !== null) {
            if (
              (yield* organizations.membershipIn(existing.organizationId, caller.user.id)) === null
            )
              return yield* refuse("Ask an organization owner to recover your scratch project.");
            return existing;
          }
        }
        const creator = yield* currentCreator;
        return (
          (yield* scratchOf(creator)) ??
          (yield* allocate(creator, scratchProjectName(creator.user), "scratch")) ??
          (yield* exhausted)
        );
      }),
    });
  });

/** Owns name allocation and repository publication for both source-free entrypoints. */
export class ProjectCreation extends Context.Service<ProjectCreation, ProjectCreationShape>()(
  "@mend/api-server/ProjectCreation",
) {
  static readonly layer: Layer.Layer<ProjectCreation, never, ProjectCreationRequirements> =
    Layer.effect(ProjectCreation, make);
}

/** The person creating a project, and the organization it goes into. */
interface Creator {
  readonly user: AuthenticatedSession["user"];
  readonly organizationId: OrganizationId;
}

type ProjectCreationRequirements =
  | OrganizationSettingsRepo
  | SettingsRepo
  | WorkspaceRuntimesReport
  | UserGitAccessRepo
  | UserGitAuthorRepo
  | StoreServices
  | DeploymentConfig
  | OrganizationMembersRepo
  | ProjectsRepo;

/**
 * Decides each repository `createRepository` left unsettled, after a crash or an unconfirmed
 * publication. One a project row names is settled and kept; one no row names is removed once it
 * is older than `minimumAge`; one whose row cannot be read waits for the next sweep.
 */
export const sweepUnsettledRepositories = Effect.fn("mend.project.sweep_unsettled_repositories")(
  function* (minimumAge: Duration.Duration) {
    const storeRepositories = yield* StoreRepositories;
    const projectRepositories = yield* ProjectRepositories;
    const now = yield* Clock.currentTimeMillis;
    const settled: Array<string> = [];
    const removed: Array<string> = [];
    for (const repository of yield* storeRepositories.unsettledRepositories()) {
      const { storePath } = repository;
      const row = yield* projectRepositories.storeClaimed(storePath).pipe(
        Effect.map((claimed) => (claimed ? ("registered" as const) : ("absent" as const))),
        Effect.catch((error) =>
          Effect.as(
            Effect.logWarning(
              "project creation: an unsettled repository's row was not read",
              error,
            ).pipe(Effect.annotateLogs({ storePath })),
            "unknown" as const,
          ),
        ),
      );
      if (row === "registered") {
        yield* storeRepositories.settleCreatedRepository(storePath);
        settled.push(storePath);
      } else if (row === "absent" && now - repository.markedAtMs >= Duration.toMillis(minimumAge)) {
        const { leftover } = yield* storeRepositories.removeProjectStore(storePath);
        if (leftover === null) removed.push(storePath);
        else
          yield* Effect.logWarning(
            "project creation: an unclaimed repository was not removed",
          ).pipe(Effect.annotateLogs({ storePath, leftover }));
      }
    }
    return { settled, removed };
  },
);
