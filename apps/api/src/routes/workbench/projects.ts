import {
  StoreFailure,
  ProjectPullRequests,
  MendApi,
  CurrentUser,
  ProjectGitCheck,
  RemovedProjectsDisk,
  NotFound,
  ProjectDetail,
  SessionAnnotation,
  WorktreeAnnotation,
  ProjectCapabilities,
  ProjectWorkspaceImageSaveResult,
  WorkspacePackageResolutionView,
  ProjectInstallDetection,
  ProjectBranch,
  ProjectFileListing,
  ProjectHotSessionsStatus,
} from "@mend/api-contracts";
import {
  ProjectRepositories,
  ProjectsRepo,
  OrganizationMembersRepo,
  UserGitAccessRepo,
  SessionListsRepo,
  ImportedConversationsRepo,
  WorktreeChangesRepo,
  WorktreesRepo,
  SessionProcessesRepo,
  ServicesRepo,
  AuditEventsRepo,
  ProjectSettingsRepo,
  OrganizationSettingsRepo,
  SessionsRepo,
  HotWorkspacesRepo,
} from "@mend/db";
import { ProjectId, workspaceImagesEqual, type WorktreeId } from "@mend/domain";
import { applyCharterEdit, applyOutlineEdit } from "@mend/domain/feature-interview";
import { isOpen, shortId } from "@mend/domain/feature-map-model";
import {
  AMBIENT_REMOVED_GUIDANCE,
  repositoryCloneUrlIssue,
  RepositoryCloneUrl,
  redactRepositoryUrl,
  ProjectName,
  currentAgentProcess,
  canManageProject,
  canChangeVisibility,
  canRemoveProject,
} from "@mend/domain/workbench";
import { JobRunner } from "@mend/jobs";
import {
  LaunchActions,
  MaintenanceActions,
  detectInstall,
  WorktreeReads,
  writeFeatureMap,
} from "@mend/sessions";
import {
  checkGitAccess,
  StoreRepositories,
  DeploymentConfig,
  MendKeys,
  StoreReads,
  worktreePathOf,
} from "@mend/store";
import { Effect, Schema, Clock, Layer } from "effect";
import { HttpApiBuilder, type HttpApiGroup } from "effect/http-api";

import { ProjectAccess } from "../../access.ts";
import { removeAdoptedCloneUnlessRecorded } from "../../adopted-clone.ts";
import { importAdoptedProjectSkills } from "../../adoption-skills.ts";
import { type AdoptionReporter, Adoptions } from "../../adoptions.ts";
import { readFeatureUpdate } from "../../feature-update.ts";
import { authorizedRuns, reviewsAreCurrent } from "../../feature-workflows.ts";
import { GithubIdentity, HOST_GH_RESERVED } from "../../github-identity.ts";
import { LIVE_STATES } from "../../live-states.ts";
import { listProjectBranches } from "../../project-branch-reads.ts";
import { projectDestination } from "../../project-creation.ts";
import { ProjectCreation } from "../../project-creation.ts";
import { renameProject } from "../../project-operations.ts";
import { RemovedProjects, Removal } from "../../removal.ts";
import { resolveWorkspaceEnvironmentWithSealant } from "../../services/workspace-environment.ts";
import { TenancyConfig } from "../../tenancy.ts";
import { Gh, parseGithubRepo, classifyGhError } from "../github.ts";
import {
  newProjectWorkspaceImageFor,
  refuseUnrunnableEnvironment,
} from "../organization-settings.ts";
import { projectContents, projectRawFile } from "../project-file-reads.ts";
import {
  asLaunching,
  observationOf,
  projectSessionVisibility,
  readableGitFailure,
  readFailure,
  remoteEnvFor,
  rewarmHotSessions,
  STORE_NAME,
  withSignerContext,
  withWorkspaceFacts,
} from "./shared.ts";

/** A file listing answers at most this many paths; `truncated` says when it bit. */
const FILE_LISTING_LIMIT = 20_000;

const fileListingFailure = (error: { readonly stderr: string }) =>
  new StoreFailure({ message: error.stderr === "" ? "git could not list files" : error.stderr });

/** The pull-request answer for a project that cannot have any on GitHub. */
const noPullRequests = (origin: "none" | "not-github", availability: "no-origin" | "not-github") =>
  new ProjectPullRequests({
    origin,
    repo: null,
    availability,
    detail: null,
    pullRequests: [],
    fetchedAt: null,
  });

export const ProjectsHandlers = HttpApiBuilder.group(MendApi, "projects", (handlers) =>
  handlers
    .handle("checkGitAccess", ({ params }) =>
      Effect.gen(function* () {
        const project = yield* (yield* ProjectAccess).project(params.id);
        const repository = yield* (yield* ProjectRepositories).ofProject(project);
        const caller = yield* CurrentUser;
        const remoteEnv = yield* remoteEnvFor(
          repository.gitAuthMode,
          caller.user.id,
          repository.originUrl,
        );
        const report = yield* withSignerContext(
          repository.gitAuthMode,
          caller.user.id,
          `check Git access for ${project.name}`,
          checkGitAccess(repository.storePath, remoteEnv),
        );
        return new ProjectGitCheck(report);
      }),
    )
    .handle("removedDisk", () =>
      Effect.gen(function* () {
        const viewer = yield* (yield* ProjectAccess).viewer();
        return viewer === null
          ? new RemovedProjectsDisk({ projects: 0, bytes: 0, sharedBytes: 0 })
          : yield* (yield* RemovedProjects).disk(viewer);
      }),
    )
    .handle("removed", () =>
      Effect.gen(function* () {
        const viewer = yield* (yield* ProjectAccess).viewer();
        return viewer === null ? [] : yield* (yield* RemovedProjects).removed(viewer);
      }),
    )
    .handle("restore", ({ params, payload }) =>
      Effect.gen(function* () {
        const viewer = yield* (yield* ProjectAccess).viewer();
        if (viewer === null) return yield* new NotFound({ id: params.id });
        return yield* (yield* RemovedProjects).restore(params.id, viewer, payload.name);
      }),
    )
    .handle("purge", ({ params, payload }) =>
      Effect.gen(function* () {
        const viewer = yield* (yield* ProjectAccess).viewer();
        if (viewer === null) return yield* new NotFound({ id: params.id });
        return yield* (yield* RemovedProjects).purge(params.id, viewer, payload.confirm);
      }),
    )
    .handle("list", () =>
      Effect.gen(function* () {
        const access = yield* ProjectAccess;
        return yield* access.visibleProjects();
      }),
    )
    .handle("adopt", ({ payload }) =>
      Effect.gen(function* () {
        const caller = yield* CurrentUser;
        // Git's own words when the clone fails, beside the sentence Mend makes of them.
        let gitSaid: string | null = null;
        // New stores are laid out by project id: names are unique only within an organization.
        // Chosen before the clone, so a session queued while it clones knows its project.
        const id = ProjectId.make(crypto.randomUUID());
        const adopt = (report: AdoptionReporter) =>
          Effect.gen(function* () {
            const projects = yield* ProjectsRepo;
            const storeRepositories = yield* StoreRepositories;
            if (!STORE_NAME.test(payload.name)) {
              return yield* new StoreFailure({
                message: `"${payload.name}" is not a usable project name (lowercase letters, digits, ".", "_", "-").`,
              });
            }
            // An older client may still ask for ambient: it hears why, and what to ask for instead.
            if (payload.gitAuthMode === "ambient") {
              return yield* new StoreFailure({ message: AMBIENT_REMOVED_GUIDANCE });
            }
            const requestedMode = payload.gitAuthMode;
            // The route refuses what the schema does not (AdoptProject): the reason, never the URL.
            const sourceIssue = repositoryCloneUrlIssue(payload.source);
            if (sourceIssue !== null) return yield* new StoreFailure({ message: sourceIssue });
            const source = RepositoryCloneUrl.make(payload.source);
            const organizations = yield* OrganizationMembersRepo;
            const organizationId = yield* projectDestination(caller, organizations).pipe(
              Effect.mapError(({ message }) => new StoreFailure({ message })),
            );
            const nameTaken = new StoreFailure({
              message: `A project named "${payload.name}" already exists.`,
            });
            if ((yield* projects.byName(organizationId, payload.name)) !== null) {
              return yield* nameTaken;
            }
            // The user's git access default decides a new project's mode unless the request says.
            const gitAccess = yield* UserGitAccessRepo;
            const mode = requestedMode ?? (yield* gitAccess.mode(caller.user.id)) ?? "mend-key";
            const remoteEnv = yield* remoteEnvFor(mode, caller.user.id, source);
            const adopted = yield* withSignerContext(
              mode,
              caller.user.id,
              `adopt ${payload.name} → ${source}`,
              storeRepositories.adopt(id, source, remoteEnv, report.store).pipe(
                Effect.tapError((error) =>
                  Effect.sync(() => {
                    gitSaid = error.cause.stderr === "" ? null : error.cause.stderr;
                  }),
                ),
                Effect.mapError((error) => readableGitFailure(error.cause, mode, source)),
              ),
            );
            report.recording();
            // Until the project row holds the clone, a failure of any kind (another adoption of
            // the same name winning the race, the database, an interruption) removes it.
            const created = yield* Effect.gen(function* () {
              const workspaceImage = yield* newProjectWorkspaceImageFor(organizationId);
              return yield* projects
                .create({
                  id,
                  organizationId,
                  // Private unless the request says otherwise (docs/adr/0003): only the adopter
                  // sees a new project until they or an owner share it. Every adopt surface offers
                  // the choice.
                  visibility:
                    caller.projectScope === "account"
                      ? "private"
                      : (payload.visibility ?? "private"),
                  createdByUserId: caller.user.id,
                  name: payload.name,
                  originUrl: source,
                  storePath: adopted.storePath,
                  defaultBranch: adopted.defaultBranch,
                  adoptedSha: adopted.headSha,
                  gitAuthMode: mode,
                  workspaceImage,
                })
                .pipe(
                  Effect.catchTags({
                    ProjectNameTakenError: () => Effect.fail(nameTaken),
                    ProjectMembershipChanged: () =>
                      Effect.fail(
                        new StoreFailure({
                          message: "You left this organization while the repository was cloning.",
                        }),
                      ),
                  }),
                );
            }).pipe(removeAdoptedCloneUnlessRecorded(adopted.storePath));
            yield* importAdoptedProjectSkills({
              projectId: created.id,
              storePath: adopted.storePath,
              headSha: adopted.headSha,
            }).pipe(
              Effect.catch((error) =>
                Effect.logWarning("Adopted project skills import failed; keeping project").pipe(
                  Effect.annotateLogs({ projectId: created.id, error: String(error) }),
                ),
              ),
            );
            return created;
          });
        if (payload.adoptionId === undefined)
          return yield* adopt({ store: () => undefined, recording: () => undefined });
        return yield* (yield* Adoptions).run(
          {
            id: payload.adoptionId.toLowerCase(),
            ownerUserId: caller.user.id,
            name: payload.name,
            source: redactRepositoryUrl(payload.source),
            projectId: id,
          },
          adopt,
          (failure) => ({ failure: failure.message, gitSaid }),
        );
      }),
    )
    .handle("adoption", ({ params }) =>
      Effect.gen(function* () {
        const caller = yield* CurrentUser;
        const progress = yield* (yield* Adoptions).read(caller.user.id, params.id.toLowerCase());
        if (progress === null) return yield* new NotFound({ id: params.id });
        return progress;
      }),
    )
    .handle("createNew", ({ payload }) =>
      Effect.gen(function* () {
        const name = yield* Schema.decodeUnknownEffect(ProjectName)(payload.name).pipe(
          Effect.mapError(
            () =>
              new StoreFailure({
                message: `"${payload.name}" is not a usable project name (lowercase letters, digits, ".", "_", "-").`,
              }),
          ),
        );
        return yield* (yield* ProjectCreation)
          .createNew(name)
          .pipe(Effect.mapError((error) => new StoreFailure({ message: error.message })));
      }),
    )
    .handle("ensureScratch", () =>
      Effect.gen(function* () {
        return yield* (yield* ProjectCreation)
          .ensureScratch()
          .pipe(Effect.mapError((error) => new StoreFailure({ message: error.message })));
      }),
    )
    .handle("detail", ({ params, query }) =>
      Effect.gen(function* () {
        const access = yield* ProjectAccess;
        const sessions = yield* SessionListsRepo;
        const changes = yield* WorktreeChangesRepo;
        const worktrees = yield* WorktreesRepo;
        const project = yield* access.project(params.id);
        const viewer = yield* access.viewer(project.id);
        // A settled session with no transcript cannot be resumed or switched to another mode: hidden
        // by default, listed only on request (`mend sessions --all`). Its worktree still lists.
        // With per-person homes possible, each session with the people live in its executor and
        // its retirement (docs/adr/0016, decision 13); otherwise the plain read, at no cost.
        const launchActions = yield* LaunchActions;
        const sessionVisibility = projectSessionVisibility(
          yield* withWorkspaceFacts(
            (yield* launchActions.personLayoutPossible())
              ? yield* sessions.listForProjectView(params.id)
              : yield* sessions.listForProject(params.id),
            "list",
          ),
          query.deadEnds === "include",
        );
        const projectSessions = sessionVisibility.sessions;
        const waiting = projectSessions.filter((session) => session.importedConversationWaiting);
        const threadStates =
          waiting.length === 0 || viewer === null
            ? undefined
            : yield* (yield* ImportedConversationsRepo).threadStatesAmong(
                viewer.userId,
                waiting.map((session) => session.id),
              );
        const histories =
          waiting.length === 0
            ? undefined
            : yield* (yield* ImportedConversationsRepo).waitingHistoryAmong(
                waiting.map((session) => session.id),
              );
        const worktreeRows = yield* worktrees.listForProject(params.id);
        const annotations = yield* changes.annotationsForProject(params.id);
        // One read for every session's processes; `currentAgent` is derived per session.
        const processes = yield* SessionProcessesRepo;
        const rows = yield* processes.listForSessions(projectSessions.map((session) => session.id));
        const liveServices = new Map<string, number>(
          yield* (yield* ServicesRepo).liveCountsForSessions(
            projectSessions.map((session) => session.id),
          ),
        );
        const bySession = new Map<string, Array<(typeof rows)[number]>>();
        for (const row of rows) {
          const list = bySession.get(row.sessionId);
          if (list === undefined) bySession.set(row.sessionId, [row]);
          else list.push(row);
        }
        const launching = asLaunching((yield* LaunchActions).launchUnderWay);
        return new ProjectDetail({
          project,
          sessions: projectSessions.map(launching),
          hiddenEndedSessions: sessionVisibility.hiddenEndedSessions,
          annotations: annotations.map((row) => {
            const importedThreadState = threadStates?.get(row.sessionId);
            const importedHistory = histories?.get(row.sessionId);
            return new SessionAnnotation({
              ...row,
              ...(importedThreadState === undefined ? {} : { importedThreadState }),
              ...(importedHistory === undefined ? {} : { importedHistory }),
              currentAgent: currentAgentProcess(bySession.get(row.sessionId) ?? []),
              liveServices: liveServices.get(row.sessionId) ?? 0,
            });
          }),
          // Embedded so worktree-aware lists never need a second fetch; the
          // key's presence is how clients detect a worktree-aware server.
          worktrees: worktreeRows,
          worktreeAnnotations: worktreeRows.map((row) => {
            const members = projectSessions.filter((session) => session.worktreeId === row.id);
            const memberIds = new Set<string>(members.map((session) => session.id));
            const facts = annotations.find((annotation) => memberIds.has(annotation.sessionId));
            return new WorktreeAnnotation({
              worktreeId: row.id,
              changeId: facts?.changeId ?? null,
              sessions: members.length,
              liveSessions: members.filter((session) => LIVE_STATES.has(session.status)).length,
              openComments: facts?.openComments ?? 0,
              totalComments: facts?.totalComments ?? 0,
              pendingFollowUp: annotations.some(
                (annotation) => memberIds.has(annotation.sessionId) && annotation.pendingFollowUp,
              ),
              currentAgent: currentAgentProcess(
                rows.filter((process) => memberIds.has(process.sessionId)),
              ),
              pullRequest: facts?.pullRequest ?? null,
            });
          }),
          capabilities: new ProjectCapabilities({
            manage: viewer !== null && canManageProject(project, viewer),
            changeVisibility: viewer !== null && canChangeVisibility(project, viewer),
            remove: viewer !== null && canRemoveProject(project, viewer),
            hostMounts:
              viewer !== null &&
              canManageProject(project, viewer) &&
              (yield* TenancyConfig).mode === "single" &&
              (yield* (yield* ProjectAccess).isOperator(viewer.userId)),
          }),
          mountDelivery: (yield* DeploymentConfig).sessionStore === "captured" ? "sources" : "bind",
        });
      }),
    )
    .handle("remove", ({ params }) =>
      Effect.gen(function* () {
        // Removal deletes everyone's worktrees, so it is narrower than managing the project.
        const access = yield* ProjectAccess;
        const project = yield* access.manageProject(params.id);
        const viewer = yield* access.viewer(project.id);
        if (viewer === null || !canRemoveProject(project, viewer)) {
          return yield* new NotFound({ id: params.id });
        }
        return yield* (yield* Removal).project(project, {
          userId: viewer.userId,
          managesProject: true,
        });
      }),
    )
    .handle("rename", ({ params, payload }) => renameProject(params.id, payload.name))
    .handle("visibility", ({ params, payload }) =>
      Effect.gen(function* () {
        const projects = yield* ProjectsRepo;
        yield* (yield* ProjectAccess).changeVisibility(params.id);
        const project = yield* projects.setVisibility(params.id, payload.visibility).pipe(
          Effect.catchTags({
            ProjectNotFoundError: () => Effect.fail(new NotFound({ id: params.id })),
            ScratchProjectPrivate: () =>
              Effect.fail(new StoreFailure({ message: "Scratch projects are private." })),
          }),
        );
        yield* (yield* AuditEventsRepo).record({
          organizationId: project.organizationId,
          actorUserId: (yield* CurrentUser).user.id,
          action: "project.visibility_changed",
          subjectType: "project",
          subjectId: project.id,
          data: { visibility: project.visibility },
        });
        // Who may run here changed: standbys warmed for accounts that lost access drain. Their
        // embed links and grants already ended, in the same transaction (docs/adr/0031).
        yield* (yield* MaintenanceActions).reconcileHotSessions(params.id);
        return project;
      }),
    )
    .handle("automation", ({ params, payload }) =>
      Effect.gen(function* () {
        yield* (yield* ProjectAccess).manageProject(params.id);
        const projects = yield* ProjectSettingsRepo;
        return yield* projects
          .setAutomation(params.id, {
            autoTour: payload.autoTour,
            autoSuggest: payload.autoSuggest,
            autoName: payload.autoName,
            backgroundSessions: payload.backgroundSessions,
            ...(payload.autoLand === undefined ? {} : { autoLand: payload.autoLand }),
          })
          .pipe(Effect.mapError(() => new NotFound({ id: params.id })));
      }),
    )
    .handle("gitAuth", ({ params, payload }) =>
      Effect.gen(function* () {
        yield* (yield* ProjectAccess).manageProject(params.id);
        if (payload.gitAuthMode === "ambient") {
          return yield* new StoreFailure({ message: AMBIENT_REMOVED_GUIDANCE });
        }
        const mode = payload.gitAuthMode;
        const projects = yield* ProjectSettingsRepo;
        // Resolving the env generates the key on first mend-key use, so the
        // settings card can show a public key the moment the mode lands.
        // Bridge is NOT resolved here: switching to it must work before the
        // signer connects — the card reports presence as an observation.
        if (mode === "mend-key") {
          const caller = yield* CurrentUser;
          yield* (yield* MendKeys).ensure(caller.user.id).pipe(
            Effect.mapError(
              (error) =>
                new StoreFailure({
                  message: `Could not create the Mend key: ${error.stderr}`,
                }),
            ),
          );
        }
        return yield* projects
          .setGitAuthMode(params.id, mode)
          .pipe(Effect.mapError(() => new NotFound({ id: params.id })));
      }),
    )
    .handle("workspaceImage", ({ params, payload }) =>
      Effect.gen(function* () {
        yield* (yield* ProjectAccess).manageProject(params.id);
        const projects = yield* ProjectsRepo;
        const projectSettings = yield* ProjectSettingsRepo;
        const current = yield* projects
          .byId(params.id)
          .pipe(Effect.mapError(() => new NotFound({ id: params.id })));
        if (payload.workspaceImage === null) {
          // An old client's "use the default": what it would have resolved to, a copy of the
          // organization's starting image now, which later changes to that image don't follow.
          const starting = (yield* (yield* OrganizationSettingsRepo).get(current.organizationId))
            .workspaceImage;
          const project = yield* projectSettings
            .setWorkspaceImage(params.id, starting)
            .pipe(Effect.mapError(() => new NotFound({ id: params.id })));
          yield* rewarmHotSessions(params.id);
          return new ProjectWorkspaceImageSaveResult({ saved: true, project, resolutions: [] });
        }
        if (!workspaceImagesEqual(current.workspaceImage, payload.workspaceImage))
          yield* refuseUnrunnableEnvironment(current.organizationId, payload.workspaceImage);
        const resolved = yield* resolveWorkspaceEnvironmentWithSealant(payload.workspaceImage);
        const resolutions = resolved.resolutions.map(
          (resolution) => new WorkspacePackageResolutionView(resolution),
        );
        if (resolved.workspaceImage === null) {
          return new ProjectWorkspaceImageSaveResult({ saved: false, project: null, resolutions });
        }
        const project = yield* projectSettings
          .setWorkspaceImage(params.id, resolved.workspaceImage)
          .pipe(Effect.mapError(() => new NotFound({ id: params.id })));
        yield* rewarmHotSessions(params.id);
        return new ProjectWorkspaceImageSaveResult({ saved: true, project, resolutions });
      }),
    )
    .handle("applyDotfiles", ({ params, payload }) =>
      Effect.gen(function* () {
        yield* (yield* ProjectAccess).manageProject(params.id);
        const projects = yield* ProjectSettingsRepo;
        const maintenanceActions = yield* MaintenanceActions;
        const project = yield* projects
          .setApplyDotfiles(params.id, payload.applyDotfiles)
          .pipe(Effect.mapError(() => new NotFound({ id: params.id })));
        // Dotfiles are a create-time workspace input — rewarm the pool.
        yield* maintenanceActions.reconcileHotSessions(params.id);
        return project;
      }),
    )
    .handle("defaultShellProfile", ({ params, payload }) =>
      Effect.gen(function* () {
        yield* (yield* ProjectAccess).manageProject(params.id);
        const projects = yield* ProjectSettingsRepo;
        // Written at launch, not at workspace creation: a ready standby picks it up at claim, so
        // the pool keeps its workspaces.
        return yield* projects
          .setDefaultShellProfile(params.id, payload.defaultShellProfile)
          .pipe(Effect.mapError(() => new NotFound({ id: params.id })));
      }),
    )
    .handle("newWorktreesUseProjectResources", ({ params, payload }) =>
      Effect.gen(function* () {
        yield* (yield* ProjectAccess).manageProject(params.id);
        const projects = yield* ProjectSettingsRepo;
        // Written at launch, not at workspace creation: a ready standby picks it up at claim, so
        // the pool keeps its workspaces.
        return yield* projects
          .setNewWorktreesUseProjectResources(params.id, payload.newWorktreesUseProjectResources)
          .pipe(Effect.mapError(() => new NotFound({ id: params.id })));
      }),
    )
    .handle("inheritUserSkills", ({ params, payload }) =>
      Effect.gen(function* () {
        yield* (yield* ProjectAccess).manageProject(params.id);
        const projects = yield* ProjectSettingsRepo;
        const maintenanceActions = yield* MaintenanceActions;
        const project = yield* projects
          .setInheritUserSkills(params.id, payload.inheritUserSkills)
          .pipe(Effect.mapError(() => new NotFound({ id: params.id })));
        // Skills are materialized before workspace boot, so ready skeletons must be rebuilt.
        yield* maintenanceActions.reconcileHotSessions(params.id);
        return project;
      }),
    )
    .handle("hotSessions", ({ params, payload }) =>
      Effect.gen(function* () {
        yield* (yield* ProjectAccess).manageProject(params.id);
        const projects = yield* ProjectSettingsRepo;
        const maintenanceActions = yield* MaintenanceActions;
        const project = yield* projects
          .setHotSessions(params.id, payload.hotSessions)
          .pipe(Effect.mapError(() => new NotFound({ id: params.id })));
        yield* maintenanceActions.reconcileHotSessions(params.id);
        return project;
      }),
    )
    .handle("installCommand", ({ params, payload }) =>
      Effect.gen(function* () {
        yield* (yield* ProjectAccess).manageProject(params.id);
        const caller = yield* CurrentUser;
        const projects = yield* ProjectSettingsRepo;
        const jobs = yield* JobRunner;
        const project = yield* projects
          .setInstallCommand(params.id, payload.installCommand?.trim() ?? null)
          .pipe(Effect.mapError(() => new NotFound({ id: params.id })));
        // The shared cache is fed only by the Mend-controlled install (ADR-0002 decision 9):
        // a changed command re-runs it, unless automatic install is off; the key dedups a run
        // already queued.
        if (project.installEnabled) {
          yield* jobs
            .enqueue({
              name: "dependency-install",
              payload: { projectId: project.id, requestedByUserId: caller.user.id },
              idempotencyKey: `dependency-install:${project.id}:${project.updatedAt.toISOString()}`,
            })
            .pipe(Effect.ignore({ log: "Warn", message: "workbench: enqueue failed; skipped" }));
        }
        return project;
      }),
    )
    .handle("installDetection", ({ params }) =>
      Effect.gen(function* () {
        const storeReads = yield* StoreReads;
        const project = yield* (yield* ProjectAccess).project(params.id);
        const repository = yield* (yield* ProjectRepositories).ofProject(project);
        const branch = repository.defaultBranch;
        // The ref a launch bases on (`resolveBase`): origin's branch as last fetched, else the
        // local one. A read never fetches; an unreadable store answers "not read".
        const read = (ref: string, shown: string) =>
          storeReads
            .listTopLevel(repository.storePath, ref, FILE_LISTING_LIMIT)
            .pipe(
              Effect.map((listing) => ({ ref: shown, detected: detectInstall(listing.files) })),
            );
        const answer = yield* read(`refs/remotes/origin/${branch}`, `origin/${branch}`).pipe(
          Effect.catch(() => read(branch, branch)),
          Effect.catch(() => Effect.succeed(null)),
        );
        return new ProjectInstallDetection({
          ref: answer?.ref ?? branch,
          read: answer !== null,
          command: answer?.detected?.command ?? null,
          from: answer?.detected?.from ?? null,
        });
      }),
    )
    .handle("installEnabled", ({ params, payload }) =>
      Effect.gen(function* () {
        const before = yield* (yield* ProjectAccess).manageProject(params.id);
        const caller = yield* CurrentUser;
        const projects = yield* ProjectSettingsRepo;
        const jobs = yield* JobRunner;
        const project = yield* projects
          .setInstallEnabled(params.id, payload.installEnabled)
          .pipe(Effect.mapError(() => new NotFound({ id: params.id })));
        // Turned on from off, the install job fills the shared cache as a changed command would.
        // A repeated "on" queues nothing; turned off, nothing is queued, and a job already queued
        // finds it off and runs nothing.
        if (!before.installEnabled && project.installEnabled) {
          yield* jobs
            .enqueue({
              name: "dependency-install",
              payload: { projectId: project.id, requestedByUserId: caller.user.id },
              idempotencyKey: `dependency-install:${project.id}:${project.updatedAt.toISOString()}`,
            })
            .pipe(Effect.ignore({ log: "Warn", message: "workbench: enqueue failed; skipped" }));
        }
        return project;
      }),
    )
    .handle("branches", ({ params }) =>
      Effect.gen(function* () {
        const project = yield* (yield* ProjectAccess).project(params.id);
        const branches = yield* listProjectBranches(project).pipe(Effect.mapError(readFailure));
        // The success schema is a Schema.Class: encoding demands instances, not shape-alikes.
        return branches.map((branch) => new ProjectBranch(branch));
      }),
    )
    .handle("refresh", ({ params }) =>
      Effect.gen(function* () {
        const storeRepositories = yield* StoreRepositories;
        const project = yield* (yield* ProjectAccess).project(params.id);
        const repository = yield* (yield* ProjectRepositories).ofProject(project);
        const caller = yield* CurrentUser;
        // Checked on use too: the policy may have tightened, or the name moved, since adoption.
        const remoteEnv = yield* remoteEnvFor(
          repository.gitAuthMode,
          caller.user.id,
          repository.originUrl,
        );
        yield* withSignerContext(
          repository.gitAuthMode,
          caller.user.id,
          `refresh ${project.name} → origin`,
          storeRepositories
            .refreshFromOrigin(repository.storePath, remoteEnv)
            .pipe(
              Effect.mapError((error) =>
                readableGitFailure(error, repository.gitAuthMode, repository.originUrl),
              ),
            ),
        );
        const branches = yield* listProjectBranches(project).pipe(Effect.mapError(readFailure));
        return branches.map((branch) => new ProjectBranch(branch));
      }),
    )
    .handle("featureMapSummary", () =>
      Effect.gen(function* () {
        const projects = yield* (yield* ProjectAccess).visibleProjects();
        if (projects.length === 0) return [];
        const maps = yield* (yield* ProjectSettingsRepo).featureMapsForProjects(
          projects.map((project) => project.id),
        );
        const nameById = new Map(projects.map((project) => [project.id, project.name] as const));
        return maps.map(({ projectId, map }) => {
          const featureById = new Map(map.features.map((f) => [f.id, f] as const));
          return {
            projectId,
            projectName: nameById.get(projectId) ?? "",
            featureCount: map.features.filter((f) => !f.archived).length,
            openBugs: map.bugs.filter(isOpen).length,
            generating: Boolean(map.discovery),
            changes: map.changes.map((change) => {
              const primaryFeatureId = change.features[0] ?? null;
              const primaryFeature = primaryFeatureId ? featureById.get(primaryFeatureId) : null;
              const sessionIds = [
                ...new Set(change.attempts.flatMap((a) => (a.session ? [a.session] : []))),
              ];
              const lastCheck = change.checks?.at(-1);
              return {
                id: change.id,
                shortId: shortId(map, change),
                title: change.title,
                featureId: primaryFeature?.id ?? primaryFeatureId,
                featureName: primaryFeature?.name ?? null,
                worktree: change.worktree,
                sessionIds,
                running: Boolean(change.run),
                checkVerdict: lastCheck?.review?.verdict ?? null,
                updatedAt: change.updatedAt,
              };
            }),
          };
        });
      }),
    )
    .handle("featureFile", ({ params }) =>
      Effect.gen(function* () {
        yield* (yield* ProjectAccess).project(params.id);
        return { data: yield* (yield* ProjectSettingsRepo).featureFile(params.id, params.file) };
      }),
    )
    .handle("featureMap", ({ params }) =>
      Effect.gen(function* () {
        yield* (yield* ProjectAccess).project(params.id);
        return yield* (yield* ProjectSettingsRepo).featureMap(params.id);
      }),
    )
    .handle("featureUpdate", ({ params, payload }) =>
      Effect.gen(function* () {
        yield* (yield* ProjectAccess).project(params.id);
        const snapshot = yield* (yield* ProjectSettingsRepo).featureMap(params.id);
        const feature = snapshot.map.features.find((f) => f.id === payload.feature);
        if (!feature || snapshot.revision !== payload.revision)
          return { answer: null, failure: "changed" as const };
        const answer = yield* readFeatureUpdate(
          (yield* CurrentUser).user.id,
          feature.name,
          payload,
        );
        return { answer, failure: answer ? null : ("unavailable" as const) };
      }),
    )
    .handle("featureMapCharter", ({ params }) =>
      Effect.gen(function* () {
        yield* (yield* ProjectAccess).project(params.id);
        const { map } = yield* (yield* ProjectSettingsRepo).featureMap(params.id);
        return { charter: map.charter ?? null };
      }),
    )
    .handle("editFeatureMapCharter", ({ params, payload }) =>
      Effect.gen(function* () {
        yield* (yield* ProjectAccess).manageProject(params.id);
        const now = yield* Clock.currentTimeMillis;
        const written = yield* writeFeatureMap(params.id, (map) => {
          const next = applyCharterEdit(map, payload, now);
          return next?.charter === undefined
            ? { error: "This map has no charter." }
            : { map: next, output: next.charter };
        });
        return { charter: written.ok ? written.output : null };
      }),
    )
    .handle("editFeatureMapOutline", ({ params, payload }) =>
      Effect.gen(function* () {
        yield* (yield* ProjectAccess).manageProject(params.id);
        const written = yield* writeFeatureMap(params.id, (map) => {
          const next = applyOutlineEdit(map, payload);
          return next === null
            ? { error: "No outline waits for a person." }
            : { map: next, output: null };
        });
        return { saved: written.ok };
      }),
    )
    .handle("saveFeatureMap", ({ params, payload }) =>
      Effect.gen(function* () {
        yield* (yield* ProjectAccess).manageProject(params.id);
        const repo = yield* ProjectSettingsRepo;
        const previous = yield* repo.featureMap(params.id);
        if (
          previous.revision !== payload.revision ||
          !reviewsAreCurrent(previous, payload.map) ||
          !authorizedRuns(previous.map, payload.map, (yield* CurrentUser).user.id)
        )
          return { revision: null };
        return { revision: yield* repo.saveFeatureMap(params.id, payload) };
      }),
    )
    .handle("contents", ({ params, query }) => projectContents(params.id, query))
    .handle("raw", ({ params, query }) => projectRawFile(params.id, query))
    .handle("rawHead", ({ params, query }) => projectRawFile(params.id, query))
    .handle("files", ({ params, query }) =>
      Effect.gen(function* () {
        const sessions = yield* SessionsRepo;
        const storeReads = yield* StoreReads;
        const reads = yield* WorktreeReads;
        const project = yield* (yield* ProjectAccess).project(params.id);
        const repository = yield* (yield* ProjectRepositories).ofProject(project);
        // A worktree listing comes from wherever the authority is: beside Mend (a host path
        // the desktop can open) or the chain head's tree (no path — a capture, stamped).
        const worktreeListing = (worktreeId: WorktreeId, label: string, directory: string) =>
          reads.listWorktreeFiles(project.id, worktreeId, FILE_LISTING_LIMIT, query.after).pipe(
            Effect.mapError(readFailure),
            Effect.map(
              (listing) =>
                new ProjectFileListing({
                  source: "worktree",
                  label,
                  rootPath:
                    listing.stamp.source === "worktree"
                      ? worktreePathOf(repository.storePath, directory)
                      : null,
                  files: listing.value.files,
                  truncated: listing.value.truncated,
                  observation: observationOf(listing.stamp),
                }),
            ),
          );
        if (query.worktree !== undefined) {
          const worktrees = yield* WorktreesRepo;
          const worktreeRow = yield* worktrees
            .byId(query.worktree)
            .pipe(Effect.mapError(() => new NotFound({ id: query.worktree ?? params.id })));
          if (worktreeRow.projectId !== project.id) {
            return yield* new NotFound({ id: query.worktree });
          }
          return yield* worktreeListing(worktreeRow.id, worktreeRow.name, worktreeRow.directory);
        }
        if (query.session !== undefined) {
          const session = yield* sessions
            .byId(query.session)
            .pipe(Effect.mapError(() => new NotFound({ id: query.session ?? params.id })));
          if (session.projectId !== project.id) {
            return yield* new NotFound({ id: query.session });
          }
          return yield* worktreeListing(session.worktreeId, session.worktree, session.worktree);
        }
        const listing = yield* storeReads
          .listTreeFiles(
            repository.storePath,
            repository.defaultBranch,
            FILE_LISTING_LIMIT,
            query.after,
          )
          .pipe(Effect.mapError(fileListingFailure));
        return new ProjectFileListing({
          source: "branch",
          label: repository.defaultBranch,
          rootPath: null,
          files: listing.files,
          truncated: listing.truncated,
        });
      }),
    )
    .handle("pullRequests", ({ params }) =>
      Effect.gen(function* () {
        const cli = yield* Gh;
        const project = yield* (yield* ProjectAccess).project(params.id);
        const repository = yield* (yield* ProjectRepositories).ofProject(project);
        if (repository.originUrl === null) return noPullRequests("none", "no-origin");
        const repo = parseGithubRepo(repository.originUrl);
        if (repo === null) return noPullRequests("not-github", "not-github");
        // This read asks the host's gh only, so a caller's own GitHub login doesn't open it.
        const authority = yield* (yield* GithubIdentity).forCaller();
        const hostGh =
          authority.kind === "host-gh" || (authority.kind === "caller" && authority.hostGh);
        if (!hostGh) {
          return new ProjectPullRequests({
            origin: "github",
            repo,
            availability: "no-identity",
            detail: authority.kind === "none" ? authority.detail : HOST_GH_RESERVED,
            pullRequests: [],
            fetchedAt: null,
          });
        }
        return yield* cli.pullRequests(repo).pipe(
          Effect.flatMap((pullRequests) =>
            Clock.currentTimeMillis.pipe(
              Effect.map(
                (fetchedAt) =>
                  new ProjectPullRequests({
                    origin: "github",
                    repo,
                    availability: "ok",
                    detail: null,
                    pullRequests,
                    fetchedAt: new Date(fetchedAt).toISOString(),
                  }),
              ),
            ),
          ),
          Effect.catch((error) =>
            Effect.succeed(
              new ProjectPullRequests({
                origin: "github",
                repo,
                availability: classifyGhError(error),
                detail: error.stderr === "" ? String(error) : error.stderr,
                pullRequests: [],
                fetchedAt: null,
              }),
            ),
          ),
        );
      }),
    )
    .handle("hotSessionsStatus", ({ params }) =>
      Effect.gen(function* () {
        const hotWorkspaces = yield* HotWorkspacesRepo;
        const project = yield* (yield* ProjectAccess).project(params.id);
        const caller = yield* CurrentUser;
        // The pool is kept per person (docs/adr/0003): the caller's own standbys, and never
        // another account's failure text.
        const entries = (yield* hotWorkspaces.listForProject(params.id)).filter(
          (entry) => entry.ownerUserId === caller.user.id,
        );
        const countOf = (status: string) =>
          entries.filter((entry) => entry.status === status).length;
        // The latest failure, when one exists — the setup page shows it verbatim.
        const failed = entries
          .toReversed()
          .find((entry) => entry.status === "failed" && entry.error !== null);
        return new ProjectHotSessionsStatus({
          hotSessions: project.hotSessions,
          ready: countOf("ready"),
          warming: countOf("warming"),
          failed: countOf("failed"),
          error: failed?.error ?? null,
        });
      }),
    ),
).pipe(
  Layer.satisfiesSuccessType<HttpApiGroup.Service<"mend", "projects">>(),
  Layer.satisfiesErrorType<never>(),
);
