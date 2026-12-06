import * as fs from "node:fs";

import {
  AccessPolicyOwnersOnly,
  AccessPolicyRejected,
  ChangeDiff,
  ChangedFileView,
  ChangeStats,
  CurrentUser,
  GitAccessView,
  GitAuthorView,
  GitBridgeStatusView,
  GitKeyCheckAccepted,
  GitKeyCheckNoKey,
  GitKeyCheckRefused,
  GitKeyCheckUnreachable,
  GitKeyView,
  EnvironmentLoadedEntry,
  EnvironmentLoadReport,
  EnvironmentRejected,
  EnvironmentRejectedEntry,
  EnvironmentStaleWrite,
  MendApi,
  NotFound,
  NothingUnsaved,
  PastedImage,
  PastedImageRejected,
  ProjectBranch,
  ProjectGitCheck,
  ProjectCapabilities,
  ProjectDetail,
  ProjectEnvironmentMutationResult,
  ProjectFileListing,
  ProjectHotSessionsStatus,
  ProjectInstallDetection,
  ProjectPullRequests,
  ProjectSecretMutationResult,
  ClusterBindingDuplicate,
  ClusterBindingMutationResult,
  ClusterBindingRejected,
  ClusterServiceAccountResult,
  ProjectClusterBindingsView,
  ProjectWorkspaceImageSaveResult,
  ProcessLogPage,
  DotfilesSnapshotFileView,
  DotfilesSnapshotView,
  DotfilesView,
  HandoffUnsupported,
  InvalidSessionMessage,
  MessageKeyConflict,
  MessageTargetAmbiguous,
  ObservationStamp,
  LastReview,
  OpenReviewResult,
  ReviewRangeRefused,
  ReviewReplyRefused,
  PathsOutsideGit,
  ProtocolSessionNotLive,
  AgentRequestResolved,
  RemovalReport,
  ReviewDiffFileView,
  ReviewDiffHunkView,
  ReviewDiffView,
  SendSessionMessageRequest,
  SessionActive,
  SessionAnnotation,
  SessionInboxMark,
  SessionInboxRow,
  SharedControlPerson,
  SharedControlRefused,
  ConversationItemsPage,
  ConversationTurnsPage,
  ConversationRequestsPage,
  InvalidHistoryCursor,
  WorktreeAnnotation,
  SessionDetail,
  SessionRepositoryView,
  SessionServicesStopped,
  SessionStopPreview,
  StopSessionRunning,
  StopSessionService,
  SessionNotSteerable,
  TurnSteerForbidden,
  InvalidTurnSteer,
  TurnSteerKeyConflict,
  WorkspaceReplaceRefused,
  SessionNotLive,
  ServiceSetupFailed,
  ServiceStartUnderWay,
  SettingsFailure,
  StoreFailure,
  SessionTranscript,
  TranscriptEvent,
  WorkspacePackageResolutionView,
  RemovedProjectsDisk,
} from "@mend/api-contracts";
import {
  CaptureSummariesRepo,
  ProjectLinksRepo,
  ConversationRequestsRepo,
  ConversationItemsRepo,
  ConversationTurnsRepo,
  SessionHistoryRepo,
  SessionMergeBacksRepo,
  SessionRollbacksRepo,
  AuditEventsRepo,
  SessionControlEventsRepo,
  SessionSharedControlRepo,
  type SharedControlSessionMissing,
  type SharedControlStepRefused,
  ChangePassesRepo,
  ChangeLandingsRepo,
  ChangeToursRepo,
  CheckpointsRepo,
  FollowUpsRepo,
  HotWorkspacesRepo,
  ImportedConversationsRepo,
  OrganizationSettingsRepo,
  OrganizationMembersRepo,
  ProjectClusterBindingsRepo,
  ProjectEnvironmentRepo,
  ProjectMountsRepo,
  ProjectNotFoundError,
  ProjectSecretsRepo,
  ProjectServiceRecipesRepo,
  ProjectsRepo,
  ProjectSettingsRepo,
  ProjectEnvironmentDuplicateNameError,
  ProjectEnvironmentInvalidInputError,
  ProjectEnvironmentLimitError,
  ReferencesRepo,
  ReviewCommentsRepo,
  ReviewSlicesRepo,
  ServiceForwardsRepo,
  ServiceObservationsRepo,
  ServicesRepo,
  SessionProcessesRepo,
  SessionRepositoriesRepo,
  WorktreeChangesRepo,
  WorktreesRepo,
  HarnessModelsRepo,
  SessionsRepo,
  SessionListsRepo,
  SessionExecutorsRepo,
  SessionInboxMarksRepo,
  type SessionAnnotationRow,
  type HistoryCursor,
  SettingsRepo,
  UserDotfilesRepo,
  UsersRepo,
  UserEvents,
  UserGitAccessRepo,
  UserGitAuthorRepo,
} from "@mend/db";
import {
  ClientMessageId,
  dotfilesRepositoryUrlCredentialIssue,
  MendSettings,
  observedSupport,
  reservedPortRefusal,
  runtimeSupportFor,
  type WorkspaceImage,
  workspaceImagesEqual,
  type ChangeId,
  ProjectId,
  ReferenceId,
  type ReviewSliceId,
  type SessionId,
  type WorktreeId,
} from "@mend/domain";
import {
  type BrokeredSecretBinding,
  brokeredSecretBindingProblems,
  PROJECT_NAME_PATTERN,
  ProjectName,
  DiffDigest,
  ReviewCommentAnchor,
  reviewTargetExists,
  reviewTargetFile,
  currentAgentProcess,
  holdsWorkspace,
  isAgentProcessKind,
  type Checkpoint,
  type ReviewSlice,
  formatProjectEnvironmentIssue,
  parseDotenv,
  resolveServiceEndpoints,
  routeDotenvName,
  validateProjectSecretValue,
  ServiceView,
  canChangeVisibility,
  canManageProject,
  canSeeProject,
  canToggleSharedControl,
  OPENCODE_NOT_STEERABLE,
  captureDiscardAuditData,
  captureStatusLine,
  type SessionControlKind,
  canRemoveProject,
  AMBIENT_REMOVED_GUIDANCE,
  type GitAuthMode,
  gitAuthorIssue,
  normalizeGitAuthor,
  resolveLaunchOptions,
  runsInTerminal,
  type Project,
  type Worktree,
  Session,
  agentActivity,
  sessionAsk,
  requestOfTurn,
  sessionTitleFrom,
  worktreeTitle,
  type SessionStatus,
  RECIPE_NAME,
  RepositoryCloneUrl,
  repositoryCloneUrlIssue,
  redactRepositoryUrl,
} from "@mend/domain/workbench";
import { JobRunner, queueReviewPass } from "@mend/jobs";
import { asSealantUser, WorkspaceRuntimesReport, SealantProcesses } from "@mend/sealant";
import {
  ResourceStatusReads,
  CaptureRuntime,
  detectInstall,
  DotfilesCloner,
  DotfilesResolveError,
  FollowUpDelivery,
  LAUNCH_ADMISSION,
  type ReadStamp,
  type SessionTurnRefusedError,
  startFromBase,
  WorkspaceCaller,
  WorktreeReads,
  type WorktreeReadError,
  stampLabel,
  LaunchActions,
  SessionCreateActions,
  TerminalActions,
  ConversationActions,
  ServiceActions,
  ChangeActions,
  MaintenanceActions,
} from "@mend/sessions";
import {
  AgentBridge,
  DeploymentConfig,
  MendKeys,
  SecretCipher,
  DotfilesStore,
  ChangeSummary,
  describeGitRemoteFailure,
  referenceDirectory,
  preparedRemoteEnvironment,
  checkGitAccess,
  checkMendKeyWithGitHub,
  type GitRemoteOperation,
  worktreePathOf,
  type DiffFileFact,
  type GitError,
  pathsBeyondGitWords,
  SourcePolicy,
  StoreReads,
  StoreRemotes,
  StoreRepositories,
} from "@mend/store";
import { Clock, Context, DateTime, Duration, Effect, Option, Result, Schema, Layer } from "effect";
import { HttpApiBuilder, type HttpApiGroup } from "effect/http-api";

import { ProjectAccess, signInOf } from "../access.ts";
import { removeAdoptedCloneUnlessRecorded } from "../adopted-clone.ts";
import { importAdoptedProjectSkills } from "../adoption-skills.ts";
import { type AdoptionReporter, Adoptions } from "../adoptions.ts";
import { Budgets } from "../budgets.ts";
import { engineFailureAsStoreFailure, isEngineFailure } from "../engine-failure.ts";
import { GithubIdentity, HOST_GH_RESERVED } from "../github-identity.ts";
import { LIVE_STATES } from "../live-states.ts";
import { listProjectBranches } from "../project-branch-reads.ts";
import { ProjectCreation } from "../project-creation.ts";
import { renameProject } from "../project-operations.ts";
import { Removal, RemovedProjects } from "../removal.ts";
import { HostEnvironment } from "../services/host-environment.ts";
import {
  resolveWorkspaceEnvironmentWithSealant,
  saveResolvedWorkspaceEnvironment,
  unresolvedPackagesMessage,
} from "../services/workspace-environment.ts";
import { budgetExceeded } from "../session-budgets.ts";
import { nameOnMessage } from "../session-naming.ts";
import { LAUNCH_ANSWER_WINDOW, SessionStart } from "../session-start.ts";
import {
  requireOwnerRuns,
  SessionSteering,
  sessionControlView,
  sharedControlView,
} from "../session-steering.ts";
import { TenancyConfig } from "../tenancy.ts";
import { classifyGhError, Gh, parseGithubRepo } from "./github.ts";
import {
  newProjectWorkspaceImageFor,
  refuseUnrunnableEnvironment,
  reservedPortRefusalFor,
} from "./organization-settings.ts";
import { projectContents, projectRawFile } from "./project-file-reads.ts";
import { digestReviewPatch, parseReviewDiff } from "./review-diff.ts";
import { reviewThreads } from "./review-threads.ts";

/**
 * The workbench handlers (plan §6): projects, sessions, and the session
 * change. Everything here is host-side — repos, the store, the engine; the
 * platform enters only when a session is launched, which is not an API
 * concern yet (the CLI launches; the API steers and reviews).
 */

/**
 * Directory-, mount-, and shell-safe store names (projects and references
 * both become store directories); the leading [a-z0-9] also keeps the store's
 * `_references/` dir collision-free.
 */
const STORE_NAME = PROJECT_NAME_PATTERN;

/** A file listing answers at most this many paths; `truncated` says when it bit. */
const FILE_LISTING_LIMIT = 20_000;

const decodeChangeSummaryJson = Schema.decodeUnknownEffect(Schema.fromJsonString(ChangeSummary));

const fileListingFailure = (error: { readonly stderr: string }) =>
  new StoreFailure({ message: error.stderr === "" ? "git could not list files" : error.stderr });

/** A worktree read that could not be served — the observed reason, in the read's own words. */

/**
 * A settled session whose launch verb is under way reads `starting`
 * (`SessionEngine.launchUnderWay`). A resume keeps the row settled until its agent runs; read
 * as it is, a phone kept offering Resume while the resume set up a machine, and each tap started
 * another (alpha 2026-09-30, 523ce2cb).
 */
const asLaunching =
  (launchUnderWay: (sessionId: SessionId) => boolean) =>
  (session: Session): Session =>
    session.settledAt !== null && launchUnderWay(session.id)
      ? new Session({ ...session, status: "starting", settledAt: null })
      : session;

export const readFailure = (error: WorktreeReadError): StoreFailure =>
  new StoreFailure({
    message:
      error._tag === "GitError"
        ? error.stderr === ""
          ? "git could not read the worktree"
          : error.stderr
        : error._tag === "WorktreeNotCapturedError"
          ? error.message
          : error._tag === "ProjectNotFoundError"
            ? `project ${error.projectId} not found`
            : `worktree ${error.id} not found`,
  });

/** The stamp every change read carries (ADR-0002 "Review"): where the bytes were observed. */
export const observationOf = (stamp: ReadStamp, state: "claimed" | "observed" = "observed") =>
  new ObservationStamp({
    state,
    source: stamp.source,
    captureN: stamp.captureN,
    captureId: stamp.captureId,
    seq: stamp.seq,
    partial: stamp.partial,
    observedAt: stamp.observedAt,
    label: state === "claimed" ? `claimed at capture ${stamp.captureN ?? "?"}` : stampLabel(stamp),
  });

/**
 * The worktree paths the change view cannot show because git cannot reach them (sealantd
 * carries them in the workspace class): null when there are none, or Mend cannot tell.
 */
const outsideGitOf = (
  reads: WorktreeReads["Service"],
  projectId: ProjectId,
  worktreeId: WorktreeId,
) =>
  reads.pathsBeyondGit(projectId, worktreeId).pipe(
    Effect.map((found) => {
      const label = found === null ? null : pathsBeyondGitWords(found.value);
      return found === null || label === null
        ? null
        : new PathsOutsideGit({
            count: found.value.count,
            paths: found.value.paths,
            captureN: found.stamp.captureN,
            label,
          });
    }),
  );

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

const reviewDiffViews = (patch: string, facts: ReadonlyArray<DiffFileFact>) =>
  parseReviewDiff(patch, facts).map(
    (file) =>
      new ReviewDiffFileView({
        ...file,
        hunks: file.hunks.map((hunk) => new ReviewDiffHunkView(hunk)),
      }),
  );

/** Live session states — removal refuses these; project removal stops them. */
/**
 * Refuse a git remote Mend may not reach for this caller (docs/adr/0003, "Multi mode gate"), before
 * any clone or fetch. The message names the rule, never the addresses a host resolved to.
 */
const reachableSource = <E>(source: string, toError: (message: string) => E) =>
  Effect.gen(function* () {
    const caller = yield* CurrentUser;
    const isOperator = yield* (yield* ProjectAccess).isOperator(caller.user.id);
    const policy = yield* SourcePolicy;
    yield* policy
      .check(source, { isOperator })
      .pipe(Effect.mapError((refused) => toError(refused.message)));
    // The git that runs next dials the address just checked (DNS rebinding).
    return (operation: Extract<GitRemoteOperation, { direction: "clone" }>) =>
      policy.prepare(source, { isOperator }, operation).pipe(
        Effect.map((cleared) => cleared.pinnedEnv(operation.env)),
        Effect.mapError((refused) => new DotfilesResolveError({ message: refused.message })),
      );
  });

/** The session rows returned by project detail and the number omitted from that response. */
interface ProjectSessionVisibility<SessionRow> {
  /** Sessions visible to this project detail request. */
  readonly sessions: ReadonlyArray<SessionRow>;
  /** Ended sessions omitted because Mend captured no transcript. */
  readonly hiddenEndedSessions: number;
}

/** Not ended: live, or `stopping` — its workspace still saving, or kept because it could not. */
const notEnded = (status: SessionStatus): boolean =>
  LIVE_STATES.has(status) || status === "stopping";

/**
 * Apply project detail's transcript filter and report how many ended sessions it omitted.
 * Sessions not ended (`notEnded`) and sessions whose transcript state is still unknown always
 * remain visible.
 */
const projectSessionVisibility = <
  SessionRow extends { readonly status: SessionStatus; readonly hasTranscript: boolean | null },
>(
  sessions: ReadonlyArray<SessionRow>,
  includeDeadEnds: boolean,
): ProjectSessionVisibility<SessionRow> => {
  if (includeDeadEnds) return { sessions, hiddenEndedSessions: 0 };

  const hiddenEndedSessions = sessions.filter(
    (session) => !notEnded(session.status) && session.hasTranscript === false,
  );
  return {
    sessions: sessions.filter(
      (session) => notEnded(session.status) || session.hasTranscript !== false,
    ),
    hiddenEndedSessions: hiddenEndedSessions.length,
  };
};

/**
 * Fingerprint-mutating handlers rewarm the project's hot pool: workspaces are created from these
 * inputs, so stale ready entries drain and rebuild. Coalesced and fire-and-forget in the engine —
 * the mutation's response never waits on a container.
 */
const rewarmHotSessions = (projectId: ProjectId) =>
  Effect.gen(function* () {
    const maintenanceActions = yield* MaintenanceActions;
    yield* maintenanceActions.reconcileHotSessions(projectId);
  });

/** Dotfiles are per-user, so a change touches every project that keeps hot workspaces. */
const rewarmAllHotSessions = Effect.gen(function* () {
  const projects = yield* ProjectsRepo;
  const maintenanceActions = yield* MaintenanceActions;
  const all = yield* projects.listAll();
  yield* Effect.forEach(
    all.filter((project) => project.hotSessions > 0),
    (project) => maintenanceActions.reconcileHotSessions(project.id),
  );
});

/**
 * `attempt` in a stopped conversation the request asks to resume. When `attempt` finds nothing
 * live, Mend resumes the session on its own harness and tries `attempt` once more. A resume
 * another request already made counts as made; one still under way is waited for. If that one
 * left nothing live, this request resumes the session itself, so its failure is this request's
 * to report. A session that resumes in a terminal is not resumed for a message: it is typed to
 * there.
 */
const resumingInto = <A, E, R>(
  sessionId: SessionId,
  attempt: Effect.Effect<A, E, R>,
  notLive: (error: E) => boolean,
) =>
  attempt.pipe(
    Effect.catchIf(notLive, (refused) =>
      Effect.gen(function* () {
        // The session's recorded mode (SLNT-1235): a terminal is typed to, never resumed for this.
        const mode = (yield* (yield* SessionsRepo).byId(sessionId).pipe(Effect.option)).pipe(
          Option.map((session) => session.mode),
          Option.getOrNull,
        );
        if (runsInTerminal(mode)) return yield* Effect.fail(refused);
        const launchActions = yield* LaunchActions;
        // Another request's resume got there first (its agent is live), or is still under way
        // (waited for): either way this request's resume is made.
        const joined = yield* resumeAgent(sessionId, null, false).pipe(
          Effect.as(false),
          Effect.catchTag("SessionResumeRefusedError", (refusal) =>
            refusal.reason === "agent-live"
              ? Effect.succeed(false)
              : launchActions.awaitLaunch(sessionId).pipe(Effect.as(true)),
          ),
        );
        if (!joined) return yield* attempt;
        return yield* attempt.pipe(
          Effect.catchIf(notLive, () =>
            resumeAgent(sessionId, null, false).pipe(
              Effect.catchTag("SessionResumeRefusedError", asStoreFailure),
              Effect.andThen(attempt),
            ),
          ),
        );
      }),
    ),
  );

/** A refusal a client shows as it is, in the engine's words. */
const asStoreFailure = (error: { readonly message: string }) =>
  Effect.fail(new StoreFailure({ message: error.message }));

/**
 * Relaunch the agent a session ended (`POST /sessions/:id/resume`, and a message that asks to
 * resume), its refusals in words a client shows as they are. A resume the session does not take
 * (`SessionResumeRefusedError`: already live, or a launch under way) keeps its tag, so a message
 * that asks to resume can tell the two apart.
 */
const resumeAgent = (sessionId: SessionId, harness: string | null, fresh: boolean) =>
  Effect.gen(function* () {
    const launchActions = yield* LaunchActions;
    return yield* launchActions.resumeSession(sessionId, harness, fresh).pipe(
      Effect.catchTag("SessionNotFoundError", () => Effect.fail(new NotFound({ id: sessionId }))),
      Effect.catchTag("LegacyBenchReadOnlyError", () =>
        Effect.fail(new StoreFailure({ message: "Legacy bench sessions are review-only." })),
      ),
      Effect.catchTag("ProjectNotFoundError", () => Effect.fail(new NotFound({ id: sessionId }))),
      Effect.catchTag("SessionNotLiveError", () =>
        Effect.fail(new StoreFailure({ message: "The retained workspace is not reachable." })),
      ),
      engineFailureAsStoreFailure,
    );
  });

/**
 * A remote git failure as a `StoreFailure`: a readable sentence when the
 * stderr matched a known ssh/auth shape (docs/GIT-ACCESS.md — permission
 * denied, unknown host key, timeout), the stderr verbatim when it didn't.
 */
const readableGitFailure = (
  error: GitError,
  mode: GitAuthMode,
  remote: string | null = null,
): StoreFailure => {
  if (error.stderr === "") return new StoreFailure({ message: String(error) });
  const described = describeGitRemoteFailure(error.stderr, mode, { remote });
  return new StoreFailure({ message: described ?? error.stderr });
};

/**
 * The resolved env for a remote git op under `mode`, as the HTTP surface
 * reports refusals: the shared seam's typed errors become one StoreFailure
 * with the same readable lines as before (a hung clone would be worse than
 * an honest no).
 */
const remoteEnvFor = (mode: GitAuthMode, userId: string | null, source: string | null) =>
  Effect.gen(function* () {
    const policy = yield* SourcePolicy;
    const caller = yield* CurrentUser;
    const isOperator = yield* (yield* ProjectAccess).isOperator(caller.user.id);
    if (source !== null)
      yield* policy
        .check(source, { isOperator })
        .pipe(Effect.mapError((refused) => new StoreFailure({ message: refused.message })));
    return yield* preparedRemoteEnvironment({
      policy,
      source,
      actor: { isOperator },
      mode,
      userId,
    });
  });

/**
 * Attribute a bridge-signed op while it runs, so the share CLI of `userId`'s
 * bridge can print what asked for the signature. Non-bridge modes pass through
 * untouched.
 */
export const withSignerContext = <A, E, R>(
  mode: GitAuthMode,
  userId: string,
  description: string,
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R | AgentBridge> =>
  mode === "bridge"
    ? Effect.gen(function* () {
        const bridge = yield* AgentBridge;
        const end = yield* bridge.begin(userId, description);
        return yield* effect.pipe(Effect.ensuring(Effect.sync(() => end())));
      })
    : effect;

/**
 * One settings document; PUT replaces it (clients edit what GET returned). Machine settings are
 * the operator's (docs/adr/0003); every member reads them. An organization's owners set their own
 * defaults over them at `/organization/settings` (routes/organization-settings.ts).
 */
/**
 * The instance's environment is what organizations that set none inherit; the operator saving it
 * is refused where their own organization's sessions could not run it, as an owner would be.
 */
const refuseUnrunnableForCaller = (image: WorkspaceImage) =>
  Effect.gen(function* () {
    const caller = yield* CurrentUser;
    const found = yield* (yield* OrganizationMembersRepo).activeMembership(signInOf(caller));
    if (found !== null) yield* refuseUnrunnableEnvironment(found.organization.id, image);
  });

export const SettingsHandlers = HttpApiBuilder.group(MendApi, "settings", (handlers) =>
  handlers
    .handle("get", () =>
      Effect.gen(function* () {
        const settings = yield* SettingsRepo;
        return yield* settings.get();
      }),
    )
    .handle("scanHostEnvironment", () =>
      Effect.gen(function* () {
        yield* (yield* ProjectAccess).requireOperator("settings");
        const hostEnvironment = yield* HostEnvironment;
        return yield* hostEnvironment.scan();
      }),
    )
    .handle("set", ({ payload }) =>
      Effect.gen(function* () {
        yield* (yield* ProjectAccess).requireOperator("settings");
        const settings = yield* SettingsRepo;
        const current = yield* settings.get();
        if (workspaceImagesEqual(current.workspaceImage, payload.workspaceImage)) {
          return yield* settings.modify(
            (latest) => new MendSettings({ ...payload, workspaceImage: latest.workspaceImage }),
          );
        }

        yield* refuseUnrunnableForCaller(payload.workspaceImage);
        const result = yield* saveResolvedWorkspaceEnvironment(
          payload.workspaceImage,
          (_latest, workspaceImage) => new MendSettings({ ...payload, workspaceImage }),
        );
        if (!result.saved) {
          return yield* new SettingsFailure({
            message: unresolvedPackagesMessage(payload.workspaceImage, result.resolutions),
          });
        }
        return result.settings;
      }),
    )
    .handle("setWorkspaceEnvironment", ({ payload }) =>
      Effect.gen(function* () {
        yield* (yield* ProjectAccess).requireOperator("settings");
        yield* refuseUnrunnableForCaller(payload);
        return yield* saveResolvedWorkspaceEnvironment(
          payload,
          (latest, workspaceImage) => new MendSettings({ ...latest, workspaceImage }),
        );
      }),
    ),
).pipe(
  Layer.satisfiesSuccessType<HttpApiGroup.Service<"mend", "settings">>(),
  Layer.satisfiesErrorType<never>(),
);

export const ProjectsHandlers = HttpApiBuilder.group(MendApi, "projects", (handlers) =>
  handlers
    .handle("checkGitAccess", ({ params }) =>
      Effect.gen(function* () {
        const project = yield* (yield* ProjectAccess).project(params.id);
        const caller = yield* CurrentUser;
        const remoteEnv = yield* remoteEnvFor(
          project.gitAuthMode,
          caller.user.id,
          project.originUrl,
        );
        const report = yield* withSignerContext(
          project.gitAuthMode,
          caller.user.id,
          `check Git access for ${project.name}`,
          checkGitAccess(project.storePath, remoteEnv),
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
            const membership = yield* organizations.activeMembership(signInOf(caller));
            if (membership === null) {
              return yield* new StoreFailure({
                message: "This account belongs to no organization, so it cannot adopt projects.",
              });
            }
            const organizationId = membership.organization.id;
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
                  visibility: payload.visibility ?? "private",
                  createdByUserId: caller.user.id,
                  name: payload.name,
                  originUrl: source,
                  storePath: adopted.storePath,
                  defaultBranch: adopted.defaultBranch,
                  adoptedSha: adopted.headSha,
                  gitAuthMode: mode,
                  workspaceImage,
                })
                .pipe(Effect.catchTag("ProjectNameTakenError", () => Effect.fail(nameTaken)));
            }).pipe(removeAdoptedCloneUnlessRecorded(adopted.storePath));
            yield* importAdoptedProjectSkills({
              projectId: created.id,
              storePath: created.storePath,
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
        const viewer = yield* access.viewer();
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
          annotations: annotations.map(
            (row) =>
              new SessionAnnotation({
                ...row,
                currentAgent: currentAgentProcess(bySession.get(row.sessionId) ?? []),
                liveServices: liveServices.get(row.sessionId) ?? 0,
              }),
          ),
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
        const viewer = yield* access.viewer();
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
        // Who may run here changed: standbys warmed for accounts that lost access drain.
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
        const branch = project.defaultBranch;
        // The ref a launch bases on (`resolveBase`): origin's branch as last fetched, else the
        // local one. A read never fetches; an unreadable store answers "not read".
        const read = (ref: string, shown: string) =>
          storeReads
            .listTopLevel(project.storePath, ref, FILE_LISTING_LIMIT)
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
        const caller = yield* CurrentUser;
        // Checked on use too: the policy may have tightened, or the name moved, since adoption.
        const remoteEnv = yield* remoteEnvFor(
          project.gitAuthMode,
          caller.user.id,
          project.originUrl,
        );
        yield* withSignerContext(
          project.gitAuthMode,
          caller.user.id,
          `refresh ${project.name} → origin`,
          storeRepositories
            .refreshFromOrigin(project.storePath, remoteEnv)
            .pipe(
              Effect.mapError((error) =>
                readableGitFailure(error, project.gitAuthMode, project.originUrl),
              ),
            ),
        );
        const branches = yield* listProjectBranches(project).pipe(Effect.mapError(readFailure));
        return branches.map((branch) => new ProjectBranch(branch));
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
                      ? worktreePathOf(project.storePath, directory)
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
          .listTreeFiles(project.storePath, project.defaultBranch, FILE_LISTING_LIMIT, query.after)
          .pipe(Effect.mapError(fileListingFailure));
        return new ProjectFileListing({
          source: "branch",
          label: project.defaultBranch,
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
        if (project.originUrl === null) return noPullRequests("none", "no-origin");
        const repo = parseGithubRepo(project.originUrl);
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

/**
 * The current user's dotfiles — repository knob + store snapshot. Contents arrive from the
 * machine that HAS them (CLI sync, web upload); the server's own home is never scanned.
 */
const dotfilesView = (userId: string) =>
  Effect.gen(function* () {
    const userDotfiles = yield* UserDotfilesRepo;
    const store = yield* DotfilesStore;
    const repository = yield* userDotfiles.repository(userId);
    const startAgentsAfterInstall = yield* userDotfiles.startAgentsAfterInstall(userId);
    const snapshot = yield* store
      .current(userId)
      .pipe(Effect.mapError((error) => new SettingsFailure({ message: error.message })));
    return new DotfilesView({
      repository,
      startAgentsAfterInstall,
      snapshot:
        snapshot === null
          ? null
          : new DotfilesSnapshotView({
              sha: snapshot.sha,
              source: snapshot.source,
              committedAt: snapshot.committedAt,
              files: snapshot.files.map((file) => new DotfilesSnapshotFileView(file)),
            }),
    });
  });

export const DotfilesHandlers = HttpApiBuilder.group(MendApi, "dotfiles", (handlers) =>
  handlers
    .handle("get", () =>
      Effect.gen(function* () {
        const caller = yield* CurrentUser;
        return yield* dotfilesView(caller.user.id).pipe(
          Effect.catchTag("SettingsFailure", (error) => Effect.die(error)),
        );
      }),
    )
    .handle("startAfterInstall", ({ payload }) =>
      Effect.gen(function* () {
        const caller = yield* CurrentUser;
        const userDotfiles = yield* UserDotfilesRepo;
        yield* userDotfiles.setStartAgentsAfterInstall(
          caller.user.id,
          payload.startAgentsAfterInstall,
        );
        return yield* dotfilesView(caller.user.id);
      }),
    )
    .handle("repository", ({ payload }) =>
      Effect.gen(function* () {
        const caller = yield* CurrentUser;
        const userDotfiles = yield* UserDotfilesRepo;
        if (payload.repository !== null) {
          const credentialIssue = dotfilesRepositoryUrlCredentialIssue(payload.repository.url);
          if (credentialIssue !== null) {
            return yield* new SettingsFailure({ message: credentialIssue });
          }
          const prepareCloneEnv = yield* reachableSource(
            payload.repository.url,
            (message) => new SettingsFailure({ message }),
          );
          // Tried before it is saved, through the launch's own clone and pack (same bounds, same
          // git environment, the caller's own git access): a repository that cannot be cloned,
          // has no such branch or subdirectory, or packs past the cap is refused here with that
          // reason, instead of being left out of every launch after it. The clone is a launch's
          // clone, so it holds one of the account's launch slots: saves cannot start clones past
          // that budget.
          const budgets = yield* Budgets;
          const cloner = yield* DotfilesCloner;
          const tried = yield* budgets.withLaunchSlot(
            caller.user.id,
            cloner.archive(caller.user.id, payload.repository, { prepareCloneEnv }).pipe(
              Effect.mapError((error) => new SettingsFailure({ message: error.message })),
              Effect.as(true),
            ),
          );
          if (tried === null) {
            return yield* budgetExceeded("accountLaunchesInFlight", budgets.limits);
          }
        }
        yield* userDotfiles.setRepository(caller.user.id, payload.repository);
        yield* rewarmAllHotSessions;
        return yield* dotfilesView(caller.user.id);
      }),
    )
    .handle("snapshot", ({ payload }) =>
      Effect.gen(function* () {
        const caller = yield* CurrentUser;
        const store = yield* DotfilesStore;
        yield* store
          .snapshot(caller.user.id, payload.files, {
            source: payload.source,
            merge: payload.merge,
          })
          .pipe(Effect.mapError((error) => new SettingsFailure({ message: error.message })));
        yield* rewarmAllHotSessions;
        return yield* dotfilesView(caller.user.id);
      }),
    )
    .handle("clearSnapshot", () =>
      Effect.gen(function* () {
        const caller = yield* CurrentUser;
        const store = yield* DotfilesStore;
        yield* store
          .clear(caller.user.id)
          .pipe(Effect.mapError((error) => new SettingsFailure({ message: error.message })));
        yield* rewarmAllHotSessions;
        return yield* dotfilesView(caller.user.id);
      }),
    ),
).pipe(
  Layer.satisfiesSuccessType<HttpApiGroup.Service<"mend", "dotfiles">>(),
  Layer.satisfiesErrorType<never>(),
);

/** The machine's Mend git key — public half only, ever (docs/GIT-ACCESS.md). */
export const GitKeysHandlers = HttpApiBuilder.group(MendApi, "gitKeys", (handlers) =>
  handlers
    .handle("show", () =>
      Effect.gen(function* () {
        const keys = yield* MendKeys;
        const caller = yield* CurrentUser;
        const key = yield* keys.read(caller.user.id, caller.user.email).pipe(Effect.orDie);
        return key === null
          ? new GitKeyView({ exists: false, publicKey: null, fingerprint: null })
          : new GitKeyView({
              exists: true,
              publicKey: key.publicKey,
              fingerprint: key.fingerprint,
            });
      }),
    )
    .handle("init", () =>
      Effect.gen(function* () {
        const keys = yield* MendKeys;
        const caller = yield* CurrentUser;
        const key = yield* keys
          .ensure(caller.user.id, caller.user.email)
          .pipe(
            Effect.mapError(
              (error) =>
                new StoreFailure({ message: `Could not create the Mend key: ${error.stderr}` }),
            ),
          );
        yield* gitAccessChanged(caller.user.id);
        return new GitKeyView({
          exists: true,
          publicKey: key.publicKey,
          fingerprint: key.fingerprint,
        });
      }),
    )
    .handle("check", () =>
      Effect.gen(function* () {
        const caller = yield* CurrentUser;
        const check = yield* checkMendKeyWithGitHub(caller.user.id, caller.user.email).pipe(
          Effect.orDie,
        );
        switch (check.state) {
          case "accepted":
            return new GitKeyCheckAccepted(check);
          case "refused":
            return new GitKeyCheckRefused(check);
          case "unreachable":
            return new GitKeyCheckUnreachable(check);
          case "no-key":
            return new GitKeyCheckNoKey(check);
        }
      }),
    )
    .handle("bridgeStatus", () =>
      Effect.gen(function* () {
        const bridge = yield* AgentBridge;
        const caller = yield* CurrentUser;
        const bridgeStatus = yield* bridge.status(caller.user.id);
        return new GitBridgeStatusView(bridgeStatus);
      }),
    )
    .handle("access", () => gitAccessView())
    .handle("setAccess", ({ payload }) =>
      Effect.gen(function* () {
        const caller = yield* CurrentUser;
        const gitAccess = yield* UserGitAccessRepo;
        yield* gitAccess.setMode(caller.user.id, payload.mode);
        // Choosing the key creates it, so the page can show what to add on the git host.
        if (payload.mode === "mend-key") {
          const keys = yield* MendKeys;
          yield* keys
            .ensure(caller.user.id, caller.user.email)
            .pipe(
              Effect.mapError(
                (error) =>
                  new StoreFailure({ message: `Could not create the Mend key: ${error.stderr}` }),
              ),
            );
        }
        yield* gitAccessChanged(caller.user.id);
        return yield* gitAccessView();
      }),
    )
    .handle("author", () => gitAuthorView())
    .handle("setAuthor", ({ payload }) =>
      Effect.gen(function* () {
        const caller = yield* CurrentUser;
        const issue = gitAuthorIssue(payload);
        if (issue !== null) {
          return yield* new SettingsFailure({ message: `git author not saved · ${issue}` });
        }
        yield* (yield* UserGitAuthorRepo).set(caller.user.id, normalizeGitAuthor(payload));
        return yield* gitAuthorView();
      }),
    )
    .handle("clearAuthor", () =>
      Effect.gen(function* () {
        const caller = yield* CurrentUser;
        yield* (yield* UserGitAuthorRepo).clear(caller.user.id);
        return yield* gitAuthorView();
      }),
    ),
).pipe(
  Layer.satisfiesSuccessType<HttpApiGroup.Service<"mend", "gitKeys">>(),
  Layer.satisfiesErrorType<never>(),
);

/**
 * The calling account's git author: its setting, else the name and email it registered with
 * (the session's own account row, which exists for every caller).
 */
const gitAuthorView = () =>
  Effect.gen(function* () {
    const caller = yield* CurrentUser;
    const resolved = yield* (yield* UserGitAuthorRepo).resolve(caller.user.id);
    return new GitAuthorView(
      resolved ?? { name: caller.user.name, email: caller.user.email, source: "account" },
    );
  });

/** The pointer the first-run checklist and Settings re-read this user's git access on. */
const gitAccessChanged = (userId: string) =>
  Effect.gen(function* () {
    const events = yield* UserEvents;
    yield* events.changed(userId, "git-access");
  });

/** The calling user's git access: mode, their key (public half), the bridge's presence. */
const gitAccessView = () =>
  Effect.gen(function* () {
    const caller = yield* CurrentUser;
    const gitAccess = yield* UserGitAccessRepo;
    const keys = yield* MendKeys;
    const bridge = yield* AgentBridge;
    const mode = (yield* gitAccess.mode(caller.user.id)) ?? "mend-key";
    const key = yield* keys.read(caller.user.id, caller.user.email).pipe(Effect.orDie);
    const bridgeStatus = yield* bridge.status(caller.user.id);
    return new GitAccessView({
      mode,
      key:
        key === null
          ? new GitKeyView({ exists: false, publicKey: null, fingerprint: null })
          : new GitKeyView({
              exists: true,
              publicKey: key.publicKey,
              fingerprint: key.fingerprint,
            }),
      bridge: new GitBridgeStatusView(bridgeStatus),
    });
  });

/** The blueprint's path shape, checked early so the failure names the field, not the launch. */
const isNormalizedAbsolutePath = (value: string): boolean =>
  value.startsWith("/") &&
  value !== "/" &&
  !value.endsWith("/") &&
  !value.includes("//") &&
  value.split("/").every((segment) => segment !== "." && segment !== "..");

export const ProjectMountsHandlers = HttpApiBuilder.group(MendApi, "projectMounts", (handlers) =>
  handlers
    .handle("list", ({ params }) =>
      Effect.gen(function* () {
        const mounts = yield* ProjectMountsRepo;
        yield* (yield* ProjectAccess).project(params.id);
        return yield* mounts.listForProject(params.id);
      }),
    )
    .handle("add", ({ params, payload }) =>
      Effect.gen(function* () {
        const mounts = yield* ProjectMountsRepo;
        // Host paths are the operator's to hand out, on a single-organization install only
        // (docs/adr/0003): project membership must not grant access to the machine's filesystem.
        // Folders replace them for everyone else.
        const access = yield* ProjectAccess;
        yield* access.manageProject(params.id);
        yield* access.requireOperator(params.id);
        if ((yield* TenancyConfig).mode !== "single") {
          return yield* new NotFound({ id: params.id });
        }
        if (!STORE_NAME.test(payload.name)) {
          return yield* new StoreFailure({
            message: `"${payload.name}" is not a usable mount name (lowercase letters, digits, ".", "_", "-").`,
          });
        }
        if (!isNormalizedAbsolutePath(payload.hostPath)) {
          return yield* new StoreFailure({
            message: `Host path must be absolute and normalized (no "..", no trailing slash): ${payload.hostPath}`,
          });
        }
        const isDirectory = yield* Effect.promise(() =>
          fs.promises.stat(payload.hostPath).then(
            (stat) => stat.isDirectory(),
            () => false,
          ),
        );
        if (!isDirectory) {
          return yield* new StoreFailure({
            message: `Not a directory on this machine: ${payload.hostPath}`,
          });
        }
        const existing = yield* mounts.listForProject(params.id);
        const clash = existing.find(
          (mount) => mount.name === payload.name || mount.hostPath === payload.hostPath,
        );
        if (clash !== undefined) {
          return yield* new StoreFailure({
            message: `Already declared on this project: ${clash.name} (${clash.hostPath})`,
          });
        }
        const created = yield* mounts.create({
          projectId: params.id,
          name: payload.name,
          hostPath: payload.hostPath,
          readOnly: payload.readOnly,
        });
        yield* rewarmHotSessions(params.id);
        return created;
      }),
    )
    .handle("remove", ({ params }) =>
      Effect.gen(function* () {
        yield* (yield* ProjectAccess).manageProject(params.id);
        const mounts = yield* ProjectMountsRepo;
        const mount = yield* mounts
          .byId(params.mountId)
          .pipe(Effect.mapError(() => new NotFound({ id: params.mountId })));
        if (mount.projectId !== params.id) {
          return yield* new NotFound({ id: params.mountId });
        }
        yield* mounts.remove(params.mountId);
        yield* rewarmHotSessions(params.id);
      }),
    ),
).pipe(
  Layer.satisfiesSuccessType<HttpApiGroup.Service<"mend", "projectMounts">>(),
  Layer.satisfiesErrorType<never>(),
);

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
        yield* access.manageProject(params.id);
        if (payload.linkedProjectId === params.id) {
          return yield* new StoreFailure({ message: "A project cannot link itself." });
        }
        // Same organization, and visible to the caller: a private target only to its creator.
        const linked = yield* access.project(payload.linkedProjectId);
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
          const viewer = yield* access.viewer();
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
        const target =
          worktreeName === ""
            ? yield* sessionCreateActions
                .ensureWorktree(
                  linked.id,
                  { name: linked.defaultBranch, start: startFromBase(null) },
                  (yield* CurrentUser).user.id,
                )
                .pipe(
                  Effect.mapError(
                    (error) =>
                      new StoreFailure({
                        message: `Could not prepare ${linked.name}'s ${linked.defaultBranch} worktree: ${error.message}`,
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

/** Repo write rejections → one 422 shape whose wording the settings UI shows verbatim. */
export const rejectEnvironment = (
  error:
    | ProjectEnvironmentInvalidInputError
    | ProjectEnvironmentDuplicateNameError
    | ProjectEnvironmentLimitError,
): EnvironmentRejected => {
  if (error instanceof ProjectEnvironmentInvalidInputError) {
    return new EnvironmentRejected({ issues: error.issues });
  }
  if (error instanceof ProjectEnvironmentDuplicateNameError) {
    return new EnvironmentRejected({
      issues: [
        {
          field: "name",
          rule: "duplicate-name",
          message: `A variable named ${error.name} already exists on this project.`,
        },
      ],
    });
  }
  return new EnvironmentRejected({
    issues: [
      {
        field: null,
        rule: error.kind === "entries" ? "entry-count" : "total-size",
        message:
          error.kind === "entries"
            ? `A project can have at most ${error.limit} environment variables.`
            : `A project's environment variables can total at most ${error.limit} bytes.`,
      },
    ],
  });
};

export const ProjectEnvironmentHandlers = HttpApiBuilder.group(
  MendApi,
  "projectEnvironment",
  (handlers) =>
    handlers
      .handle("get", ({ params }) =>
        Effect.gen(function* () {
          yield* (yield* ProjectAccess).project(params.id);
          const environment = yield* ProjectEnvironmentRepo;
          return yield* environment.snapshot(params.id).pipe(
            Effect.catchTags({
              ProjectNotFoundError: () => new NotFound({ id: params.id }),
              // A row that no longer parses is data corruption, not a client condition.
              ProjectEnvironmentCorruptRecordError: (error) => Effect.die(error),
            }),
          );
        }),
      )
      .handle("create", ({ params, payload }) =>
        Effect.gen(function* () {
          yield* (yield* ProjectAccess).manageProject(params.id);
          const environment = yield* ProjectEnvironmentRepo;
          yield* refusePlaintextOfSecret(params.id, payload.name);
          const result = yield* environment
            .create(params.id, { name: payload.name, value: payload.value })
            .pipe(
              Effect.catchTags({
                ProjectNotFoundError: () => new NotFound({ id: params.id }),
                ProjectEnvironmentInvalidInputError: (error) => rejectEnvironment(error),
                ProjectEnvironmentDuplicateNameError: (error) => rejectEnvironment(error),
                ProjectEnvironmentLimitError: (error) => rejectEnvironment(error),
              }),
            );
          yield* rewarmHotSessions(params.id);
          return new ProjectEnvironmentMutationResult({
            variable: result.variable,
            revision: result.revision,
          });
        }),
      )
      .handle("update", ({ params, payload }) =>
        Effect.gen(function* () {
          yield* (yield* ProjectAccess).manageProject(params.id);
          const environment = yield* ProjectEnvironmentRepo;
          yield* refusePlaintextOfSecret(params.id, payload.name);
          const result = yield* environment
            .update(params.id, params.variableId, {
              name: payload.name,
              value: payload.value,
              expectedRevision: payload.expectedRevision,
            })
            .pipe(
              Effect.catchTags({
                ProjectNotFoundError: () => new NotFound({ id: params.id }),
                ProjectEnvironmentVariableNotFoundError: () =>
                  new NotFound({ id: params.variableId }),
                ProjectEnvironmentStaleWriteError: (error) =>
                  new EnvironmentStaleWrite({
                    variableId: error.variableId,
                    currentRevision: error.currentRevision,
                  }),
                ProjectEnvironmentInvalidInputError: (error) => rejectEnvironment(error),
                ProjectEnvironmentDuplicateNameError: (error) => rejectEnvironment(error),
                ProjectEnvironmentLimitError: (error) => rejectEnvironment(error),
              }),
            );
          yield* rewarmHotSessions(params.id);
          return new ProjectEnvironmentMutationResult({
            variable: result.variable,
            revision: result.revision,
          });
        }),
      )
      .handle("remove", ({ params, payload }) =>
        Effect.gen(function* () {
          yield* (yield* ProjectAccess).manageProject(params.id);
          const environment = yield* ProjectEnvironmentRepo;
          const result = yield* environment
            .remove(params.id, params.variableId, payload.expectedRevision)
            .pipe(
              Effect.catchTags({
                ProjectNotFoundError: () => new NotFound({ id: params.id }),
                ProjectEnvironmentVariableNotFoundError: () =>
                  new NotFound({ id: params.variableId }),
                ProjectEnvironmentStaleWriteError: (error) =>
                  new EnvironmentStaleWrite({
                    variableId: error.variableId,
                    currentRevision: error.currentRevision,
                  }),
              }),
            );
          yield* rewarmHotSessions(params.id);
          return new ProjectEnvironmentMutationResult({
            variable: null,
            revision: result.revision,
          });
        }),
      )
      .handle("load", ({ params, payload }) =>
        Effect.gen(function* () {
          yield* (yield* ProjectAccess).manageProject(params.id);
          const environment = yield* ProjectEnvironmentRepo;
          const secrets = yield* ProjectSecretsRepo;
          const projects = yield* ProjectsRepo;
          yield* projects
            .byId(params.id)
            .pipe(Effect.mapError(() => new NotFound({ id: params.id })));
          const loaded: Array<EnvironmentLoadedEntry> = [];
          const rejected: Array<EnvironmentRejectedEntry> = [];
          // A name lives in exactly one lane. Loading into Secrets evicts a plaintext copy;
          // loading a plaintext name that is already a secret is refused — never a silent
          // downgrade from encrypted to plaintext.
          const [existingEnvironment, existingSecrets] = yield* Effect.all([
            environment.snapshot(params.id).pipe(
              Effect.catchTags({
                ProjectNotFoundError: () => new NotFound({ id: params.id }),
                ProjectEnvironmentCorruptRecordError: (error) => Effect.die(error),
              }),
            ),
            secrets
              .snapshot(params.id)
              .pipe(Effect.catchTag("ProjectNotFoundError", () => new NotFound({ id: params.id }))),
          ]);
          const secretNamesStored = new Set(existingSecrets.secrets.map((secret) => secret.name));
          const plaintextByName = new Map(
            existingEnvironment.variables.map((variable) => [variable.name, variable] as const),
          );
          const forcedSecret = new Set(payload.secretNames);
          // A repo-level rejection (limits, a name the lane refuses) becomes a per-name report
          // line, never a failed request: the rest of the file still lands.
          const reasonOf = (error: unknown): string => rejectEnvironmentAny(error);
          const parsed = parseDotenv(payload.contents);
          for (const entry of parsed.entries) {
            const route = routeDotenvName(entry.name);
            if (route.lane === "rejected") {
              rejected.push(
                new EnvironmentRejectedEntry({
                  name: entry.name,
                  reason: formatProjectEnvironmentIssue(route.issue),
                }),
              );
              continue;
            }
            const lane =
              payload.allSecret || forcedSecret.has(entry.name) || route.lane === "secret"
                ? "secret"
                : "configuration";
            if (lane === "configuration") {
              if (secretNamesStored.has(entry.name)) {
                rejected.push(
                  new EnvironmentRejectedEntry({
                    name: entry.name,
                    reason:
                      "Already stored as a secret. Load it with --secret to replace the secret, or remove the secret first to store it as plaintext configuration.",
                  }),
                );
                continue;
              }
              const outcome = yield* environment
                .upsertByName(params.id, { name: entry.name, value: entry.value })
                .pipe(Effect.result);
              if (Result.isSuccess(outcome)) {
                loaded.push(
                  new EnvironmentLoadedEntry({
                    name: entry.name,
                    lane,
                    action: outcome.success.action,
                  }),
                );
              } else if (outcome.failure instanceof ProjectNotFoundError) {
                return yield* new NotFound({ id: params.id });
              } else {
                rejected.push(
                  new EnvironmentRejectedEntry({
                    name: entry.name,
                    reason: reasonOf(outcome.failure),
                  }),
                );
              }
              continue;
            }
            const valueIssue = validateProjectSecretValue(entry.value);
            if (valueIssue !== null) {
              rejected.push(
                new EnvironmentRejectedEntry({
                  name: entry.name,
                  reason: formatProjectEnvironmentIssue(valueIssue),
                }),
              );
              continue;
            }
            const sealedValue = yield* sealSecret(entry.value);
            const outcome = yield* secrets
              .upsertByName(params.id, { name: entry.name, sealedValue })
              .pipe(Effect.result);
            if (Result.isSuccess(outcome)) {
              // Evict a plaintext copy of the same name: the secret now owns it.
              const plaintext = plaintextByName.get(entry.name);
              let action: "created" | "updated" | "moved" = outcome.success.action;
              if (plaintext !== undefined) {
                yield* environment
                  .remove(params.id, plaintext.id, plaintext.revision)
                  .pipe(
                    Effect.ignore({ log: "Warn", message: "workbench: remove failed; skipped" }),
                  );
                plaintextByName.delete(entry.name);
                action = "moved";
              }
              loaded.push(new EnvironmentLoadedEntry({ name: entry.name, lane, action }));
            } else if (outcome.failure instanceof ProjectNotFoundError) {
              return yield* new NotFound({ id: params.id });
            } else {
              rejected.push(
                new EnvironmentRejectedEntry({
                  name: entry.name,
                  reason: reasonOf(outcome.failure),
                }),
              );
            }
          }
          const [environmentSnapshot, secretSnapshot] = yield* Effect.all([
            environment.snapshot(params.id).pipe(
              Effect.catchTags({
                ProjectNotFoundError: () => new NotFound({ id: params.id }),
                ProjectEnvironmentCorruptRecordError: (error) => Effect.die(error),
              }),
            ),
            secrets
              .snapshot(params.id)
              .pipe(Effect.catchTag("ProjectNotFoundError", () => new NotFound({ id: params.id }))),
          ]);
          yield* rewarmHotSessions(params.id);
          return new EnvironmentLoadReport({
            loaded,
            rejected,
            malformedLines: parsed.malformed,
            environmentRevision: environmentSnapshot.revision,
            secretRevision: secretSnapshot.revision,
          });
        }),
      ),
).pipe(
  Layer.satisfiesSuccessType<HttpApiGroup.Service<"mend", "projectEnvironment">>(),
  Layer.satisfiesErrorType<never>(),
);

/** Wording for a lane-level rejection, whichever typed shape the repo raised. */
const rejectEnvironmentAny = (error: unknown): string => {
  if (
    error instanceof ProjectEnvironmentDuplicateNameError ||
    error instanceof ProjectEnvironmentLimitError ||
    error instanceof ProjectEnvironmentInvalidInputError
  ) {
    return rejectEnvironment(error)
      .issues.map((issue) => issue.message)
      .join(" ");
  }
  return "The entry could not be stored.";
};

/** Value bounds for a secret, checked on the plaintext BEFORE sealing; wording shared with the UI. */
const rejectSecretValue = (value: string) => {
  const issue = validateProjectSecretValue(value);
  return issue === null
    ? Effect.void
    : Effect.fail(
        new EnvironmentRejected({
          issues: [
            { field: "value", rule: issue.rule, message: formatProjectEnvironmentIssue(issue) },
          ],
        }),
      );
};

/** Seal a secret value with the machine key; a cipher failure is a server fault, not a 4xx. */
const sealSecret = (value: string) =>
  Effect.gen(function* () {
    const cipher = yield* SecretCipher;
    return yield* cipher.encrypt(value).pipe(Effect.catchTag("SecretCipherError", Effect.die));
  });

/**
 * A name lives in exactly one lane. When a SECRET takes a name, any plaintext Configuration copy is
 * evicted (the secret wins); best-effort, since the secret write already succeeded.
 */
const evictPlaintextCopy = (projectId: ProjectId, name: string) =>
  Effect.gen(function* () {
    const environment = yield* ProjectEnvironmentRepo;
    const snapshot = yield* environment.snapshot(projectId).pipe(Effect.option);
    if (Option.isNone(snapshot)) return;
    const copy = snapshot.value.variables.find((variable) => variable.name === name);
    if (copy === undefined) return;
    yield* environment
      .remove(projectId, copy.id, copy.revision)
      .pipe(Effect.ignore({ log: "Warn", message: "workbench: remove failed; skipped" }));
  });

/** …and a plaintext write may not take a name that is currently a secret (never a silent downgrade). */
const refusePlaintextOfSecret = (projectId: ProjectId, name: string) =>
  Effect.gen(function* () {
    const secrets = yield* ProjectSecretsRepo;
    const snapshot = yield* secrets.snapshot(projectId).pipe(Effect.option);
    if (Option.isSome(snapshot) && snapshot.value.secrets.some((secret) => secret.name === name)) {
      return yield* new EnvironmentRejected({
        issues: [
          {
            field: "name",
            rule: "name-is-secret",
            message:
              "This name is stored as a secret. Replace the secret, or remove it first to store the value as plaintext configuration.",
          },
        ],
      });
    }
  });

export const ProjectSecretsHandlers = HttpApiBuilder.group(MendApi, "projectSecrets", (handlers) =>
  handlers
    .handle("get", ({ params }) =>
      Effect.gen(function* () {
        yield* (yield* ProjectAccess).project(params.id);
        const secrets = yield* ProjectSecretsRepo;
        return yield* secrets
          .snapshot(params.id)
          .pipe(Effect.catchTag("ProjectNotFoundError", () => new NotFound({ id: params.id })));
      }),
    )
    .handle("create", ({ params, payload }) =>
      Effect.gen(function* () {
        const project = yield* (yield* ProjectAccess).manageProject(params.id);
        const secrets = yield* ProjectSecretsRepo;
        yield* rejectSecretValue(payload.value);
        const delivery = payload.delivery;
        if (delivery?.mode === "brokered") {
          const problems = brokeredSecretBindingProblems(delivery.binding);
          if (problems.length > 0) {
            return yield* new AccessPolicyRejected({
              message: "The secret was not added: fix what is listed and try again.",
              problems,
            });
          }
        }
        const sealedValue = yield* sealSecret(payload.value);
        // Brokered from its first write: no launch ever reads it as Direct.
        const result = yield* secrets
          .create(params.id, {
            name: payload.name,
            sealedValue,
            ...(delivery?.mode === "brokered"
              ? { delivery: { mode: "brokered" as const, binding: delivery.binding } }
              : {}),
          })
          .pipe(
            Effect.catchTags({
              ProjectNotFoundError: () => new NotFound({ id: params.id }),
              ProjectEnvironmentInvalidInputError: (error) => rejectEnvironment(error),
              ProjectEnvironmentDuplicateNameError: (error) => rejectEnvironment(error),
              ProjectEnvironmentLimitError: (error) => rejectEnvironment(error),
            }),
          );
        if (delivery?.mode === "brokered") {
          const caller = yield* CurrentUser;
          yield* (yield* AuditEventsRepo).record({
            organizationId: project.organizationId,
            actorUserId: caller.user.id,
            action: "project.secret_brokered",
            subjectType: "project",
            subjectId: project.id,
            data: {
              secret: payload.name,
              headerName: delivery.binding.headerName,
              bindHosts: delivery.binding.bindHosts.join(","),
              previousHeaderName: null,
              previousBindHosts: null,
            },
          });
        }
        // A name lives in exactly one lane: the secret now owns it.
        yield* evictPlaintextCopy(params.id, payload.name);
        yield* rewarmHotSessions(params.id);
        return new ProjectSecretMutationResult({
          secret: result.secret,
          revision: result.revision,
        });
      }),
    )
    .handle("update", ({ params, payload }) =>
      Effect.gen(function* () {
        yield* (yield* ProjectAccess).manageProject(params.id);
        const secrets = yield* ProjectSecretsRepo;
        if (payload.value !== null) yield* rejectSecretValue(payload.value);
        const sealedValue = payload.value === null ? null : yield* sealSecret(payload.value);
        const result = yield* secrets
          .update(params.id, params.secretId, {
            name: payload.name,
            sealedValue,
            expectedRevision: payload.expectedRevision,
          })
          .pipe(
            Effect.catchTags({
              ProjectNotFoundError: () => new NotFound({ id: params.id }),
              ProjectSecretNotFoundError: () => new NotFound({ id: params.secretId }),
              ProjectEnvironmentStaleWriteError: (error) =>
                new EnvironmentStaleWrite({
                  variableId: error.variableId,
                  currentRevision: error.currentRevision,
                }),
              ProjectEnvironmentInvalidInputError: (error) => rejectEnvironment(error),
              ProjectEnvironmentDuplicateNameError: (error) => rejectEnvironment(error),
              ProjectEnvironmentLimitError: (error) => rejectEnvironment(error),
            }),
          );
        // A name lives in exactly one lane: the secret now owns it.
        yield* evictPlaintextCopy(params.id, payload.name);
        yield* rewarmHotSessions(params.id);
        return new ProjectSecretMutationResult({
          secret: result.secret,
          revision: result.revision,
        });
      }),
    )
    .handle("remove", ({ params, payload }) =>
      Effect.gen(function* () {
        yield* (yield* ProjectAccess).manageProject(params.id);
        const secrets = yield* ProjectSecretsRepo;
        const result = yield* secrets
          .remove(params.id, params.secretId, payload.expectedRevision)
          .pipe(
            Effect.catchTags({
              ProjectNotFoundError: () => new NotFound({ id: params.id }),
              ProjectSecretNotFoundError: () => new NotFound({ id: params.secretId }),
              ProjectEnvironmentStaleWriteError: (error) =>
                new EnvironmentStaleWrite({
                  variableId: error.variableId,
                  currentRevision: error.currentRevision,
                }),
            }),
          );
        yield* rewarmHotSessions(params.id);
        return new ProjectSecretMutationResult({ secret: null, revision: result.revision });
      }),
    )
    .handle("setDelivery", ({ params, payload }) =>
      Effect.gen(function* () {
        const access = yield* ProjectAccess;
        const project = yield* access.manageProject(params.id);
        const caller = yield* CurrentUser;
        const secrets = yield* ProjectSecretsRepo;
        const { delivery } = payload;
        if (delivery.mode === "brokered") {
          const problems = brokeredSecretBindingProblems(delivery.binding);
          if (problems.length > 0) {
            return yield* new AccessPolicyRejected({
              message: "The secret was not made Brokered: fix what is listed and try again.",
              problems,
            });
          }
        }
        const current = yield* secrets.deliveryOf(params.id, params.secretId);
        if (current === null) return yield* new NotFound({ id: params.secretId });
        const isOwner = (yield* access.viewer())?.role === "owner";
        if (delivery.mode === "brokered") {
          // Where an approved Brokered secret goes is the approval: a new header or bind host
          // could hand the value to a host its owner never chose, so only an owner moves it.
          if (
            current.binding !== null &&
            !sameBrokeredBinding(current.binding, delivery.binding) &&
            !isOwner
          ) {
            return yield* new AccessPolicyOwnersOnly({
              message: `Only an Organization Owner changes where a Brokered secret's value goes. ${current.name} keeps its header and bind hosts; ask an owner to change them.`,
            });
          }
        } else {
          // Turning a Brokered secret back to Direct puts its value into the workspace's
          // environment, where the agent reads it: an Organization Owner's call.
          if (current.delivery === "brokered" && !isOwner) {
            return yield* new AccessPolicyOwnersOnly({
              message: `Only an Organization Owner turns a Brokered secret back to Direct, which puts ${current.name}'s value into the workspace's environment. Ask one to make this change.`,
            });
          }
        }
        const result = yield* secrets
          .setDelivery(params.id, params.secretId, {
            delivery:
              delivery.mode === "brokered"
                ? { mode: "brokered", binding: delivery.binding }
                : { mode: "direct" },
            expectedRevision: payload.expectedRevision,
          })
          .pipe(
            Effect.catchTags({
              ProjectNotFoundError: () => new NotFound({ id: params.id }),
              ProjectSecretNotFoundError: () => new NotFound({ id: params.secretId }),
              ProjectEnvironmentStaleWriteError: (error) =>
                new EnvironmentStaleWrite({
                  variableId: error.variableId,
                  currentRevision: error.currentRevision,
                }),
              ProjectEnvironmentInvalidInputError: (error) =>
                new AccessPolicyRejected({
                  message: "The secret was not made Brokered: fix what is listed and try again.",
                  problems: error.issues.map((issue) => issue.message),
                }),
            }),
          );
        const brokered = delivery.mode === "brokered";
        if (brokered || result.previous === "brokered") {
          yield* (yield* AuditEventsRepo).record({
            organizationId: project.organizationId,
            actorUserId: caller.user.id,
            action: brokered ? "project.secret_brokered" : "project.secret_unbrokered",
            subjectType: "project",
            subjectId: project.id,
            // The secret's name and where its value may go, never the value or placeholder.
            data:
              delivery.mode === "brokered"
                ? {
                    secret: result.secret.name,
                    headerName: delivery.binding.headerName,
                    bindHosts: delivery.binding.bindHosts.join(","),
                    previousHeaderName: current.binding?.headerName ?? null,
                    previousBindHosts: current.binding?.bindHosts.join(",") ?? null,
                  }
                : { secret: result.secret.name },
          });
        }
        yield* rewarmHotSessions(params.id);
        return new ProjectSecretMutationResult({
          secret: result.secret,
          revision: result.revision,
        });
      }),
    ),
).pipe(
  Layer.satisfiesSuccessType<HttpApiGroup.Service<"mend", "projectSecrets">>(),
  Layer.satisfiesErrorType<never>(),
);

/** Whether two Brokered bindings send a secret to the same places, in any order. */
const sameValues = (x: ReadonlyArray<string> | undefined, y: ReadonlyArray<string> | undefined) =>
  JSON.stringify((x ?? []).map((v) => v.toLowerCase()).toSorted()) ===
  JSON.stringify((y ?? []).map((v) => v.toLowerCase()).toSorted());

const sameBrokeredBinding = (a: BrokeredSecretBinding, b: BrokeredSecretBinding): boolean => {
  const same = sameValues;
  return (
    a.headerName.toLowerCase() === b.headerName.toLowerCase() &&
    same(a.bindHosts, b.bindHosts) &&
    same(a.methods, b.methods) &&
    same(a.pathPrefixes, b.pathPrefixes)
  );
};

/**
 * Cluster bindings (`.plans/cluster-env-sources.md`): names only, on every install. Mutations are
 * deliberately install-independent — a project whose data arrives on a non-cluster machine must
 * be able to REMOVE bindings to become launchable; only the panel's add affordance degrades,
 * guided by the read's `clusterCapable` hint (`DeploymentConfig.mode`, never enforcement).
 */
export const ProjectClusterBindingsHandlers = HttpApiBuilder.group(
  MendApi,
  "projectClusterBindings",
  (handlers) =>
    handlers
      .handle("get", ({ params }) =>
        Effect.gen(function* () {
          yield* (yield* ProjectAccess).project(params.id);
          const bindings = yield* ProjectClusterBindingsRepo;
          const deployment = yield* DeploymentConfig;
          const snapshot = yield* bindings
            .snapshot(params.id)
            .pipe(Effect.catchTag("ProjectNotFoundError", () => new NotFound({ id: params.id })));
          return new ProjectClusterBindingsView({
            revision: snapshot.revision,
            bindings: snapshot.bindings,
            serviceAccount: snapshot.serviceAccount,
            clusterCapable: deployment.mode === "kubernetes",
          });
        }),
      )
      .handle("add", ({ params, payload }) =>
        Effect.gen(function* () {
          yield* (yield* ProjectAccess).manageProject(params.id);
          const bindings = yield* ProjectClusterBindingsRepo;
          const result = yield* bindings
            .add(params.id, { kind: payload.kind, objectName: payload.objectName })
            .pipe(
              Effect.catchTags({
                ProjectNotFoundError: () => new NotFound({ id: params.id }),
                ClusterBindingInvalidInputError: (error) =>
                  new ClusterBindingRejected({ message: error.message }),
                ClusterBindingDuplicateError: (error) =>
                  new ClusterBindingDuplicate({
                    kind: error.kind,
                    objectName: error.objectName,
                  }),
              }),
            );
          yield* rewarmHotSessions(params.id);
          return new ClusterBindingMutationResult({
            binding: result.binding,
            revision: result.revision,
          });
        }),
      )
      .handle("remove", ({ params }) =>
        Effect.gen(function* () {
          yield* (yield* ProjectAccess).manageProject(params.id);
          const bindings = yield* ProjectClusterBindingsRepo;
          const result = yield* bindings.remove(params.id, params.bindingId).pipe(
            Effect.catchTags({
              ProjectNotFoundError: () => new NotFound({ id: params.id }),
              ClusterBindingNotFoundError: () => new NotFound({ id: params.bindingId }),
            }),
          );
          yield* rewarmHotSessions(params.id);
          return new ClusterBindingMutationResult({ binding: null, revision: result.revision });
        }),
      )
      .handle("setServiceAccount", ({ params, payload }) =>
        Effect.gen(function* () {
          yield* (yield* ProjectAccess).manageProject(params.id);
          const bindings = yield* ProjectClusterBindingsRepo;
          const result = yield* bindings.setServiceAccount(params.id, payload.serviceAccount).pipe(
            Effect.catchTags({
              ProjectNotFoundError: () => new NotFound({ id: params.id }),
              ClusterBindingInvalidInputError: (error) =>
                new ClusterBindingRejected({ message: error.message }),
            }),
          );
          yield* rewarmHotSessions(params.id);
          return new ClusterServiceAccountResult({
            serviceAccount: result.serviceAccount,
            revision: result.revision,
          });
        }),
      ),
).pipe(
  Layer.satisfiesSuccessType<HttpApiGroup.Service<"mend", "projectClusterBindings">>(),
  Layer.satisfiesErrorType<never>(),
);

export const ProjectRecipesHandlers = HttpApiBuilder.group(MendApi, "projectRecipes", (handlers) =>
  handlers
    .handle("list", ({ params }) =>
      Effect.gen(function* () {
        yield* (yield* ProjectAccess).project(params.id);
        const projects = yield* ProjectsRepo;
        const recipes = yield* ProjectServiceRecipesRepo;
        yield* projects
          .byId(params.id)
          .pipe(Effect.mapError(() => new NotFound({ id: params.id })));
        return yield* recipes.listForProject(params.id);
      }),
    )
    .handle("add", ({ params, payload }) =>
      Effect.gen(function* () {
        yield* (yield* ProjectAccess).manageProject(params.id);
        const projects = yield* ProjectsRepo;
        const recipes = yield* ProjectServiceRecipesRepo;
        const project = yield* projects
          .byId(params.id)
          .pipe(Effect.mapError(() => new NotFound({ id: params.id })));
        if (!RECIPE_NAME.test(payload.name)) {
          return yield* new StoreFailure({
            message: `"${payload.name}" is not a usable Service name (lowercase letters, digits, ".", "_", "-").`,
          });
        }
        if (payload.port < 1 || payload.port > 65535) {
          return yield* new StoreFailure({ message: `Port out of range: ${payload.port}` });
        }
        const reserved = yield* reservedPortRefusalFor(project.organizationId, payload.port);
        if (reserved !== null) return yield* new StoreFailure({ message: reserved });
        const command = payload.command?.trim();
        const protocol = payload.protocol ?? "tcp";
        const browserScheme = payload.browserScheme ?? null;
        if (protocol === "udp" && browserScheme !== null) {
          return yield* new StoreFailure({
            message: "UDP Services cannot declare an HTTP or HTTPS browser scheme.",
          });
        }
        return yield* recipes
          .create({
            projectId: params.id,
            name: payload.name,
            command: command === undefined || command === "" ? null : command,
            port: payload.port,
            protocol,
            browserScheme,
          })
          .pipe(
            Effect.catchTag("RecipeNameTakenError", () =>
              Effect.fail(
                new StoreFailure({ message: `Already declared on this project: ${payload.name}` }),
              ),
            ),
          );
      }),
    )
    .handle("remove", ({ params }) =>
      Effect.gen(function* () {
        yield* (yield* ProjectAccess).manageProject(params.id);
        const projects = yield* ProjectsRepo;
        const recipes = yield* ProjectServiceRecipesRepo;
        yield* projects
          .byId(params.id)
          .pipe(Effect.mapError(() => new NotFound({ id: params.id })));
        yield* recipes.remove(params.id, params.name);
      }),
    ),
).pipe(
  Layer.satisfiesSuccessType<HttpApiGroup.Service<"mend", "projectRecipes">>(),
  Layer.satisfiesErrorType<never>(),
);

/**
 * Refuse a Service on a port the runtime this session's worktree runs on holds for itself, with
 * the reason. The worktree keeps the runtime it was created on, whatever its organization chose
 * since. An unread report refuses nothing.
 */
const refuseReservedSessionPort = (session: Session, port: number) =>
  Effect.gen(function* () {
    const worktree = yield* (yield* WorktreesRepo).byId(session.worktreeId).pipe(Effect.orDie);
    const reading = yield* (yield* WorkspaceRuntimesReport).read();
    const support = observedSupport(runtimeSupportFor(reading, worktree.sessionRuntime));
    const refusal = support === null ? null : reservedPortRefusal(support, port);
    if (refusal !== null) return yield* new StoreFailure({ message: refusal });
  });

/** The caller's own git access: how references they add or refresh are fetched. */
const callerGitMode = Effect.gen(function* () {
  const caller = yield* CurrentUser;
  const gitAccess = yield* UserGitAccessRepo;
  const mode = (yield* gitAccess.mode(caller.user.id)) ?? "mend-key";
  return { userId: caller.user.id, mode };
});

/** A reference of the caller's organization that the caller owns; `NotFound` otherwise. */
const ownedReference = (id: ReferenceId) =>
  Effect.gen(function* () {
    const viewer = yield* (yield* ProjectAccess).requireOwner(id);
    const references = yield* ReferencesRepo;
    const reference = yield* references.byId(id).pipe(Effect.mapError(() => new NotFound({ id })));
    if (reference.organizationId !== viewer.organizationId) return yield* new NotFound({ id });
    return reference;
  });

/**
 * Reference repositories belong to an organization (docs/adr/0003-organizations-and-tenancy.md):
 * members list them and projects select from them; owners add, refresh and remove them, fetching
 * with their own git access, never the host's.
 */
export const ReferencesHandlers = HttpApiBuilder.group(MendApi, "references", (handlers) =>
  handlers
    .handle("list", () =>
      Effect.gen(function* () {
        const viewer = yield* (yield* ProjectAccess).viewer();
        if (viewer === null) return [];
        const references = yield* ReferencesRepo;
        return yield* references.listForOrganization(viewer.organizationId);
      }),
    )
    .handle("add", ({ payload }) =>
      Effect.gen(function* () {
        const viewer = yield* (yield* ProjectAccess).requireOwner("references");
        const references = yield* ReferencesRepo;
        const storeRemotes = yield* StoreRemotes;
        if (!STORE_NAME.test(payload.name)) {
          return yield* new StoreFailure({
            message: `"${payload.name}" is not a usable reference name (lowercase letters, digits, ".", "_", "-").`,
          });
        }
        yield* reachableSource(payload.source, (message) => new StoreFailure({ message }));
        if ((yield* references.byName(viewer.organizationId, payload.name)) !== null) {
          return yield* new StoreFailure({
            message: `A reference named "${payload.name}" already exists.`,
          });
        }
        const { userId, mode } = yield* callerGitMode;
        const remoteEnv = yield* remoteEnvFor(mode, userId, payload.source);
        const id = ReferenceId.make(crypto.randomUUID());
        const cloned = yield* withSignerContext(
          mode,
          userId,
          `reference ${payload.name} → ${payload.source}`,
          storeRemotes
            .cloneReference(
              referenceDirectory(viewer.organizationId, id),
              payload.source,
              payload.ref,
              remoteEnv,
            )
            .pipe(
              Effect.mapError((error) => readableGitFailure(error.cause, mode, payload.source)),
            ),
        );
        const created = yield* references.create({
          id,
          organizationId: viewer.organizationId,
          createdByUserId: userId,
          name: payload.name,
          originUrl: payload.source,
          path: cloned.path,
          pinnedRef: payload.ref,
          headSha: cloned.headSha,
        });
        yield* (yield* AuditEventsRepo).record({
          organizationId: viewer.organizationId,
          actorUserId: userId,
          action: "reference.added",
          subjectType: "reference",
          subjectId: created.id,
          data: { name: created.name },
        });
        return created;
      }),
    )
    .handle("remove", ({ params }) =>
      Effect.gen(function* () {
        const reference = yield* ownedReference(params.id);
        const references = yield* ReferencesRepo;
        const storeRemotes = yield* StoreRemotes;
        yield* storeRemotes.removeReference(reference.path);
        yield* references.remove(params.id);
        yield* (yield* AuditEventsRepo).record({
          organizationId: reference.organizationId,
          actorUserId: (yield* CurrentUser).user.id,
          action: "reference.removed",
          subjectType: "reference",
          subjectId: reference.id,
          data: { name: reference.name },
        });
      }),
    )
    .handle("refresh", ({ params }) =>
      Effect.gen(function* () {
        const reference = yield* ownedReference(params.id);
        const references = yield* ReferencesRepo;
        const storeRemotes = yield* StoreRemotes;
        const { userId, mode } = yield* callerGitMode;
        const remoteEnv = yield* remoteEnvFor(mode, userId, reference.originUrl);
        const refreshed = yield* withSignerContext(
          mode,
          userId,
          `reference ${reference.name} → origin`,
          storeRemotes
            .refreshReference(reference.path, reference.pinnedRef, remoteEnv)
            .pipe(Effect.mapError((error) => readableGitFailure(error, mode, reference.originUrl))),
        );
        yield* references.setHead(params.id, refreshed.headSha);
        return yield* references
          .byId(params.id)
          .pipe(Effect.mapError(() => new NotFound({ id: params.id })));
      }),
    )
    .handle("forProject", ({ params }) =>
      Effect.gen(function* () {
        yield* (yield* ProjectAccess).project(params.id);
        const references = yield* ReferencesRepo;
        return yield* references.listForProject(params.id);
      }),
    )
    .handle("selectForProject", ({ params, payload }) =>
      Effect.gen(function* () {
        const project = yield* (yield* ProjectAccess).manageProject(params.id);
        const references = yield* ReferencesRepo;
        // Only the project's own organization's references; any other id is not found.
        const found = new Set<string>(
          (yield* references.byIdsInOrganization(project.organizationId, payload.referenceIds)).map(
            (reference) => reference.id,
          ),
        );
        const missing = payload.referenceIds.find((id) => !found.has(id));
        if (missing !== undefined) return yield* new NotFound({ id: missing });
        yield* references.setForProject(params.id, payload.referenceIds);
        yield* rewarmHotSessions(params.id);
        return yield* references.listForProject(params.id);
      }),
    ),
).pipe(
  Layer.satisfiesSuccessType<HttpApiGroup.Service<"mend", "references">>(),
  Layer.satisfiesErrorType<never>(),
);

/** A session's shared control as the caller reads it now (docs/adr/0026, decision 7). */
const readSharedControl = (sessionId: SessionId) =>
  Effect.gen(function* () {
    const access = yield* ProjectAccess;
    const session = yield* access.session(sessionId);
    const people = yield* (yield* SessionSharedControlRepo).people(sessionId);
    return sharedControlView(
      session,
      yield* access.viewer(),
      people,
      yield* (yield* SessionCreateActions).steersPerPerson(session),
    );
  });

/** A refused step of shared control, in words the person who tried it can act on. */
const sharedControlRefusal = (sessionId: SessionId, error: SharedControlStepRefused) => {
  switch (error.reason) {
    case "ended":
      return new SharedControlRefused({
        sessionId,
        reason: error.reason,
        message: "This session has ended, so shared control of it can no longer be asked for.",
      });
    case "owner":
      return new SharedControlRefused({
        sessionId,
        reason: error.reason,
        message: "Only someone else's session can be asked for: you own this one, or nobody does.",
      });
    case "steers":
      return new SharedControlRefused({
        sessionId,
        reason: error.reason,
        message: "You can already send messages in this session.",
      });
    case "not-asked":
      return new SharedControlRefused({
        sessionId,
        reason: error.reason,
        message: "There is no open ask from this person: it was withdrawn or already answered.",
      });
    case "not-granted":
      return new SharedControlRefused({
        sessionId,
        reason: error.reason,
        message: "This person doesn't have shared control of this session.",
      });
  }
};

/** A step on one person's shared control, refused and missing in the API's words. */
const sharedControlStep = <A, R>(
  sessionId: SessionId,
  step: Effect.Effect<A, SharedControlStepRefused | SharedControlSessionMissing, R>,
) =>
  step.pipe(
    Effect.catchTags({
      SharedControlStepRefused: (error) => Effect.fail(sharedControlRefusal(sessionId, error)),
      SharedControlSessionMissing: () => Effect.fail(new NotFound({ id: sessionId })),
    }),
  );

/** Only the session's owner answers an ask for shared control of it. */
const requireOwnerDecides = (session: Session) =>
  Effect.gen(function* () {
    const caller = yield* CurrentUser;
    if (session.ownerUserId !== null && session.ownerUserId === caller.user.id) return;
    return yield* new SessionNotSteerable({
      sessionId: session.id,
      message: "only the session owner answers an ask for shared control of this session",
    });
  });

/** A refused turn as the API says it: the sender's own login named when it refused. */
const turnRefusal = (sessionId: SessionId, error: SessionTurnRefusedError) =>
  new SessionNotSteerable({
    sessionId,
    message: error.message,
    ...(error.login === undefined ? {} : { login: error.login }),
  });

/** Record who steered a session, after the act succeeded (docs/adr/0003). */
const recordControl = (sessionId: SessionId, kind: SessionControlKind, refId: string | null) =>
  Effect.gen(function* () {
    const caller = yield* CurrentUser;
    yield* (yield* SessionControlEventsRepo).record({
      sessionId,
      actorUserId: caller.user.id,
      kind,
      refId,
    });
  });

/**
 * How a read words resource lines: `list` from Mend's rows and one sealant observation per project
 * (a list of sessions, where reading every worktree's `mend.toml` meant a capture restore or a
 * workspace exec per worktree); `full` reads the file too (one session's own view); `none` leaves
 * them out (a client that reads them on their own, `GET /sessions/:id/resource-status`).
 */
type ResourceLines = "list" | "full" | "none";

/**
 * Which of `sessions` wait for their first message over an imported conversation
 * (`Session.importedConversationWaiting`): one read by the imported conversations' key. None while
 * a launch of the session is under way, so a session its first message is starting reads as
 * starting, not as still waiting. A session that settled before any agent took the conversation (a
 * first message refused for a missing login, a stop) still waits: nothing ran, and its first
 * message, launched over that settled attempt, is the only way its conversation carries on.
 */
const importedWaitingOf = (sessions: ReadonlyArray<Session>) =>
  Effect.gen(function* () {
    const undelivered = yield* (yield* ImportedConversationsRepo).undeliveredAmong(
      sessions.map((session) => session.id),
    );
    const launchActions = yield* LaunchActions;
    return (session: Session): boolean =>
      undelivered.has(session.id) && !launchActions.launchUnderWay(session.id);
  });

/**
 * Resource status lines for each worktree, and who launched each session's executor
 * (`Session.workspaceLauncherUserId`): the only person
 * Remote-SSH admits into it, in either harness layout. The view reads compute it in their own
 * statement; every other read that hands sessions out (the plain reads, retained additions) gets it
 * here, in one batched read, so a client never sees null for a launcher Mend knows.
 */
const withWorkspaceFacts = (rows: ReadonlyArray<Session>, lines: ResourceLines) =>
  Effect.gen(function* () {
    const missing = [
      ...new Set(
        rows.flatMap((row) =>
          row.workspaceLauncherUserId === null && row.sealantWorkspaceId !== null
            ? [row.sealantWorkspaceId]
            : [],
        ),
      ),
    ];
    const status = yield* ResourceStatusReads;
    const resourceLines = new Map<WorktreeId, ReadonlyArray<string>>();
    const byProject = new Map<ProjectId, Set<WorktreeId>>();
    for (const row of rows) {
      let worktrees = byProject.get(row.projectId);
      if (worktrees === undefined) {
        worktrees = new Set();
        byProject.set(row.projectId, worktrees);
      }
      worktrees.add(row.worktreeId);
    }
    const facts =
      lines === "none"
        ? []
        : yield* Effect.forEach(
            byProject,
            ([projectId, worktreeIds]) =>
              status.forWorktrees(projectId, [...worktreeIds], { files: lines === "full" }),
            { concurrency: 4 },
          );
    for (const project of facts) {
      for (const [worktreeId, statuses] of project) {
        resourceLines.set(
          worktreeId,
          statuses.map((each) => each.statusLine),
        );
      }
    }
    const launchers =
      missing.length === 0
        ? new Map<string, string>()
        : yield* (yield* SessionExecutorsRepo).launchersOf(missing);
    const importedWaiting = yield* importedWaitingOf(rows);
    return rows.map((row) => {
      const launcher =
        row.workspaceLauncherUserId === null && row.sealantWorkspaceId !== null
          ? launchers.get(row.sealantWorkspaceId)
          : undefined;
      return new Session({
        ...row,
        workspaceLauncherUserId: launcher ?? row.workspaceLauncherUserId,
        resourceStatusLines: resourceLines.get(row.worktreeId) ?? [],
        importedConversationWaiting: importedWaiting(row),
      });
    });
  });

const withWorkspaceFactsOf = (session: Session, lines: ResourceLines) =>
  withWorkspaceFacts([session], lines).pipe(Effect.map((rows) => rows[0] ?? session));

/** The latest of some times; null when there are none. */
const newestOf = (times: ReadonlyArray<Date | null>): Date | null =>
  times.reduce<Date | null>(
    (latest, time) => (time === null || (latest !== null && latest >= time) ? latest : time),
    null,
  );

/**
 * Inbox rows for `sessions`, from Mend's own rows alone: one statement per table for all of them,
 * and nothing from a worktree, a workspace or git. `members` are each worktree's listed sessions,
 * newest first (the title of a session in a worktree Mend named reads them). The worktree resource
 * lines and the per-person columns the session view carries are left to it.
 */
const inboxRowsOf = (input: {
  readonly projects: ReadonlyArray<Project>;
  readonly sessions: ReadonlyArray<Session>;
  readonly members: ReadonlyArray<Session>;
  readonly worktrees: ReadonlyArray<Worktree>;
  readonly annotations: ReadonlyArray<SessionAnnotationRow>;
}) =>
  Effect.gen(function* () {
    const sessionIds = input.sessions.map((session) => session.id);
    const launching = asLaunching((yield* LaunchActions).launchUnderWay);
    const conversationRequests = yield* ConversationRequestsRepo;
    const conversationItems = yield* ConversationItemsRepo;
    // What a running agent is doing: the newest item of only the running sessions, one index
    // step each.
    const running = input.sessions.flatMap((session) =>
      launching(session).status === "running" ? [session.id] : [],
    );
    const reader = yield* CurrentUser;
    // An unnamed session reads as its first message until Mend names it (`sessionTitleFrom`).
    const unnamed = input.sessions.flatMap((session) =>
      session.label === null ? [session.id] : [],
    );
    const [processes, liveServices, requests, newest, controlAsks, turnFacts, firstMessages] =
      yield* Effect.all(
        [
          (yield* SessionProcessesRepo).listForSessions(sessionIds),
          (yield* ServicesRepo).liveCountsForSessions(sessionIds),
          conversationRequests.oldestPendingRequests(sessionIds),
          conversationItems.newestItems(running),
          (yield* SessionSharedControlRepo).asksOnOwnSessions(reader.user.id, sessionIds),
          conversationItems.inboxTurnFacts(sessionIds),
          conversationItems.firstMessages(unnamed),
        ],
        { concurrency: "unbounded" },
      );
    const projectName = new Map<string, string>(input.projects.map((row) => [row.id, row.name]));
    const worktreeOf = new Map(input.worktrees.map((row) => [row.id, row]));
    const members = Map.groupBy(input.members, (session) => session.worktreeId);
    const processesOf = Map.groupBy(processes, (process) => process.sessionId);
    const annotationOf = new Map(input.annotations.map((row) => [row.sessionId, row]));
    const askOf = new Map(requests.map((request) => [request.sessionId, sessionAsk(request)]));
    const live = new Map<string, number>(liveServices);
    const activityOf = new Map(newest.map((item) => [item.sessionId, agentActivity(item)]));
    const turnFactsOf = new Map(turnFacts.map((fact) => [fact.sessionId, fact]));
    const firstMessageOf = new Map<string, string>(
      firstMessages.map((message) => [message.sessionId, requestOfTurn(message.input)]),
    );
    const importedWaiting = yield* importedWaitingOf(input.sessions);
    return input.sessions.map((session) => {
      const annotation = annotationOf.get(session.id);
      const shown = launching(session);
      const sessionProcesses = processesOf.get(session.id) ?? [];
      const agent = currentAgentProcess(sessionProcesses);
      const turns = turnFactsOf.get(session.id);
      const worktree = worktreeOf.get(session.worktreeId);
      const worktreeMembers = members.get(session.worktreeId) ?? [];
      return new SessionInboxRow({
        session: {
          id: shown.id,
          projectId: shown.projectId,
          worktreeId: shown.worktreeId,
          harness: shown.harness,
          label: shown.label,
          branch: shown.branch,
          status: shown.status,
          mode: shown.mode ?? null,
          ownerUserId: shown.ownerUserId,
          sharedControlEnabledAt: shown.sharedControlEnabledAt,
          sharedControlUserIds: shown.sharedControlUserIds,
          startedAt: shown.startedAt,
          settledAt: shown.settledAt,
          createdAt: shown.createdAt,
          updatedAt: shown.updatedAt,
          importedConversationWaiting: importedWaiting(session),
        },
        projectName: projectName.get(session.projectId) ?? "",
        title: sessionTitleFrom(session, firstMessageOf.get(session.id) ?? null),
        worktreeName: worktree === undefined ? null : worktreeTitle(worktree, worktreeMembers),
        annotation:
          annotation === undefined
            ? null
            : {
                changeId: annotation.changeId,
                totalComments: annotation.totalComments,
                pendingFollowUp: annotation.pendingFollowUp,
                liveServices: live.get(session.id) ?? 0,
                currentAgent: agent === null ? null : { kind: agent.kind },
                fileCount: annotation.fileCount,
                pullRequestState: annotation.pullRequest?.state ?? null,
              },
        ask: askOf.get(session.id) ?? null,
        sharedControlAsks: (controlAsks.get(session.id) ?? []).map(
          (person) => new SharedControlPerson(person),
        ),
        failure: shown.status === "failed" ? shown.summary : null,
        activity: shown.status === "running" ? (activityOf.get(session.id) ?? null) : null,
        // A conversation reads `running` between its turns; anything else running is on one.
        turnOpen:
          shown.status === "running" &&
          (agent?.kind !== "agent-protocol" || turns?.turnOpen === true),
        lastNewAt: newestOf([
          turns?.newestAt ?? null,
          // An agent starting is new too: a launch, or a resume of an ended session.
          ...sessionProcesses.flatMap((process) =>
            isAgentProcessKind(process.kind) ? [process.createdAt] : [],
          ),
        ]),
      });
    });
  });

/** The ended sessions the inbox lists, most recently changed first; older ones are on project pages. */
const INBOX_ENDED_SESSIONS = 100;

/**
 * The caller's inbox, across every project they can see: every session not ended, the most
 * recently changed ended ones, and those they keep in the inbox or snoozed. Each read is by an
 * index and bounded, however long the history.
 */
const sessionInbox = Effect.gen(function* () {
  const caller = yield* CurrentUser;
  const projects = yield* (yield* ProjectAccess).visibleProjects();
  const sessionRows = yield* (yield* SessionListsRepo).listForInbox(
    projects.map((project) => project.id),
    caller.user.id,
    INBOX_ENDED_SESSIONS,
  );
  // The project view's filter: an ended session with no transcript is not listed.
  const sessions = projectSessionVisibility(sessionRows, false).sessions;
  const [worktrees, annotations] = yield* Effect.all(
    [
      (yield* WorktreesRepo).listByIds([...new Set(sessions.map((session) => session.worktreeId))]),
      (yield* WorktreeChangesRepo).annotationsForSessions(sessions.map((session) => session.id)),
    ],
    { concurrency: "unbounded" },
  );
  return yield* inboxRowsOf({ projects, sessions, members: sessions, worktrees, annotations });
});

/** One inbox row, read as the list reads it; NotFound when the list would leave it out. */
const sessionInboxRow = (id: SessionId) =>
  Effect.gen(function* () {
    const access = yield* ProjectAccess;
    const session = yield* access.session(id);
    const project = yield* access.project(session.projectId);
    const [members, worktree, annotations] = yield* Effect.all(
      [
        (yield* SessionListsRepo).listForWorktree(session.worktreeId),
        (yield* WorktreesRepo)
          .byId(session.worktreeId)
          .pipe(Effect.catchTag("WorktreeNotFoundError", () => Effect.succeed(null))),
        (yield* WorktreeChangesRepo).annotationsForSessions([session.id]),
      ],
      { concurrency: "unbounded" },
    );
    const listed = projectSessionVisibility(members, false).sessions;
    if (!listed.some((row) => row.id === session.id)) return yield* new NotFound({ id });
    const [row] = yield* inboxRowsOf({
      projects: [project],
      sessions: [session],
      members: listed,
      worktrees: worktree === null ? [] : [worktree],
      annotations,
    });
    return row ?? (yield* new NotFound({ id }));
  });

/** How many items one history window holds by default, and at most. */
const HISTORY_ITEMS = 30;
const HISTORY_ITEMS_MAX = 100;

/** A history cursor as clients pass it back: `<created at, ISO>~<item id>~<turn ordinal>`. */
const historyCursorText = (cursor: HistoryCursor | null): string | null =>
  cursor === null ? null : `${cursor.createdAt.toISOString()}~${cursor.id}~${cursor.ordinal}`;

const historyCursorOf = (text: string): HistoryCursor | null => {
  const [at, id, ordinal] = text.split("~");
  const createdAt = new Date(at ?? "");
  const turn = Number(ordinal);
  return id === undefined ||
    id === "" ||
    Number.isNaN(createdAt.getTime()) ||
    !Number.isSafeInteger(turn)
    ? null
    : { createdAt, id, ordinal: turn };
};

/** The history window a request names, for a session the caller can see. */
const historyWindowOf = (
  id: SessionId,
  query: { readonly before?: string | undefined; readonly limit?: string | undefined },
) =>
  Effect.gen(function* () {
    yield* (yield* ProjectAccess).session(id);
    const before = query.before === undefined ? null : historyCursorOf(query.before);
    if (query.before !== undefined && before === null)
      return yield* new InvalidHistoryCursor({ cursor: query.before });
    const rawLimit = Number(query.limit ?? HISTORY_ITEMS);
    const limit =
      Number.isSafeInteger(rawLimit) && rawLimit > 0
        ? Math.min(rawLimit, HISTORY_ITEMS_MAX)
        : HISTORY_ITEMS;
    return yield* (yield* ConversationItemsRepo).historyWindow(id, before, limit);
  });

export const SessionsHandlers = HttpApiBuilder.group(MendApi, "sessions", (handlers) =>
  handlers
    .handle("inbox", () => sessionInbox)
    .handle("inboxRow", ({ params }) => sessionInboxRow(params.id))
    .handle("resourceStatus", ({ params }) =>
      Effect.gen(function* () {
        const session = yield* (yield* ProjectAccess).session(params.id);
        return (yield* withWorkspaceFactsOf(session, "full")).resourceStatusLines;
      }),
    )
    .handle("inboxMarks", () =>
      Effect.gen(function* () {
        const caller = yield* CurrentUser;
        const rows = yield* (yield* SessionInboxMarksRepo).forUser(
          caller.user.id,
          yield* DateTime.nowAsDate,
        );
        return rows.map((row) => new SessionInboxMark(row));
      }),
    )
    .handle("setInboxMark", ({ params, payload }) =>
      Effect.gen(function* () {
        const caller = yield* CurrentUser;
        yield* (yield* ProjectAccess).session(params.id);
        return new SessionInboxMark(
          yield* (yield* SessionInboxMarksRepo).set(caller.user.id, params.id, payload.mark),
        );
      }),
    )
    .handle("listActive", ({ query }) =>
      Effect.gen(function* () {
        const sessionLists = yield* SessionListsRepo;
        const sessions = yield* SessionsRepo;
        const access = yield* ProjectAccess;
        // With the people live in each executor (docs/adr/0016, decision 13), in the same query,
        // when per-person homes are possible at all; otherwise the plain read, at no cost.
        const active = yield* withWorkspaceFacts(
          yield* access.filterByProject(
            (yield* (yield* LaunchActions).personLayoutPossible())
              ? yield* sessionLists.listActiveView()
              : yield* sessionLists.listActive(),
          ),
          "list",
        );
        if (query.retained === undefined) return active;

        const ids = new Set(active.map((session) => session.id));
        const processes = yield* SessionProcessesRepo;
        for (const process of yield* processes.listLive()) {
          if (holdsWorkspace(process.kind) && !isAgentProcessKind(process.kind)) {
            ids.add(process.sessionId);
          }
        }
        const services = yield* ServicesRepo;
        const forwards = yield* ServiceForwardsRepo;
        for (const forward of yield* forwards.listOpen()) {
          const service = yield* services.byId(forward.serviceId);
          if (service !== null) ids.add(service.sessionId);
        }
        const retained = [...active];
        for (const id of ids) {
          if (retained.some((session) => session.id === id)) continue;
          const session = yield* sessions
            .byId(id)
            .pipe(Effect.catchTag("SessionNotFoundError", () => Effect.succeed(null)));
          if (session !== null) retained.push(session);
        }
        return yield* withWorkspaceFacts(yield* access.filterByProject(retained), "list");
      }),
    )
    .handle("create", ({ params, payload }) =>
      Effect.gen(function* () {
        // The auth middleware guarantees a real account here (the CLI's static token included).
        const caller = yield* CurrentUser;
        const start = yield* SessionStart;
        return yield* start.createAs(signInOf(caller), params.id, {
          harness: payload.harness,
          label: payload.label,
          name: payload.name,
          base: payload.base,
          origin: "mend",
          autoLand: payload.autoLand,
          ...(payload.purpose === undefined ? {} : { purpose: payload.purpose }),
          ...(payload.harnessLayout === undefined ? {} : { harnessLayout: payload.harnessLayout }),
        });
      }),
    )
    .handle("detail", ({ params, query }) =>
      Effect.gen(function* () {
        const checkpoints = yield* CheckpointsRepo;
        const changes = yield* WorktreeChangesRepo;
        const landings = yield* ChangeLandingsRepo;
        const session = yield* withWorkspaceFactsOf(
          (yield* (yield* LaunchActions).personLayoutPossible())
            ? yield* (yield* ProjectAccess).sessionView(params.id)
            : yield* (yield* ProjectAccess).session(params.id),
          query.resources === "omit" ? "none" : "full",
        );
        // Someone is looking: read the running executor's capture status (throttled, in the
        // background) so a failing snap shows now, not at the reaper's next read. The answer
        // reaches the view as a session event.
        yield* (yield* ChangeActions).refreshCaptureStatus(params.id);
        // The chain and the change belong to the worktree: this is what makes
        // slices spanning several conversations reviewable from any of them.
        const sessionCheckpoints = yield* checkpoints.listForWorktree(session.worktreeId);
        const change = yield* changes.byWorktree(session.worktreeId);
        const processes = yield* SessionProcessesRepo;
        const rows = yield* processes.listForSession(params.id);
        const viewer = yield* (yield* ProjectAccess).viewer();
        // The repositories the session holds beside its worktree (docs/adr/0011): each a worktree
        // of another project with a change of its own, and how far that chain has moved. Only
        // the ones whose project the caller can see: a private sibling stays private.
        const projectsRepo = yield* ProjectsRepo;
        const repositories = yield* Effect.forEach(
          yield* (yield* ProjectAccess).filterByProject(
            yield* (yield* SessionRepositoriesRepo).listForSession(params.id),
          ),
          (repository) =>
            Effect.gen(function* () {
              const project = yield* projectsRepo
                .byId(repository.projectId)
                .pipe(Effect.catchTag("ProjectNotFoundError", () => Effect.succeed(null)));
              const repositoryChange = yield* changes.byWorktree(repository.worktreeId);
              const count = yield* checkpoints.countForWorktree(repository.worktreeId);
              return new SessionRepositoryView({
                repository,
                projectName: project?.name ?? null,
                change: repositoryChange,
                checkpointsBeyondStart: Math.max(0, count - 1),
              });
            }),
        );
        return new SessionDetail({
          session: asLaunching((yield* LaunchActions).launchUnderWay)(session),
          control: sessionControlView(
            session,
            viewer,
            yield* (yield* SessionCreateActions).steersPerPerson(session),
          ),
          checkpoints: sessionCheckpoints,
          change,
          repositories,
          landings: change === null ? [] : yield* landings.listForChange(change.id),
          restores: yield* checkpoints.restoresForWorktree(session.worktreeId),
          processes: rows,
          currentAgent: currentAgentProcess(rows),
          liveServices:
            (yield* (yield* ServicesRepo).liveCountsForSessions([session.id])).get(session.id) ?? 0,
          preReleaseMemory: yield* (yield* SessionCreateActions).preReleaseMemory(
            session.worktreeId,
          ),
          launchAdmission: LAUNCH_ADMISSION,
        });
      }).pipe(
        // Clients poll this once a second while an agent starts; a read slower than that is
        // logged, to find what holds it while several workspaces start together.
        Effect.timed,
        Effect.tap(([took]) =>
          Duration.isGreaterThanOrEqualTo(took, Duration.seconds(1))
            ? Effect.logWarning("session detail read was slow").pipe(
                Effect.annotateLogs({ sessionId: params.id, ms: Duration.toMillis(took) }),
              )
            : Effect.void,
        ),
        Effect.map(([, detail]) => detail),
      ),
    )
    .handle("wakeScreen", ({ params }) =>
      Effect.gen(function* () {
        yield* (yield* SessionSteering).session(params.id);
        yield* (yield* TerminalActions)
          .wakeScreen(params.id)
          .pipe(
            Effect.mapError((error) =>
              error._tag === "SessionNotFoundError"
                ? new NotFound({ id: params.id })
                : new StoreFailure({ message: `The screen did not start: ${error.message}` }),
            ),
          );
      }),
    )
    .handleRaw("sendMessage", ({ params, request }) =>
      Effect.gen(function* () {
        const payload = yield* request.json.pipe(
          Effect.flatMap(
            Schema.decodeUnknownEffect(SendSessionMessageRequest, { onExcessProperty: "error" }),
          ),
          Effect.mapError(
            () =>
              new InvalidSessionMessage({
                message:
                  "A message needs nonblank input, an optional UUID clientMessageId, and optional queue: true and resume: true.",
              }),
          ),
        );
        // A keyed retry reaches the engine, which replays the caller's own message before it
        // checks steering rights: they may have lost them since the first attempt.
        const steered = yield* (yield* SessionSteering)
          .session(params.id)
          .pipe(
            Effect.catchTag("SessionNotSteerable", (refusal) =>
              payload.clientMessageId === undefined ? Effect.fail(refusal) : Effect.succeed(null),
            ),
          );
        const caller = yield* CurrentUser;
        const conversationActions = yield* ConversationActions;
        const send = conversationActions.sendMessage({
          sessionId: params.id,
          sender: caller.user.id,
          ...(payload.historyPosition === undefined
            ? {}
            : { historyPosition: payload.historyPosition }),
          input: payload.input,
          ...(payload.selection === undefined ? {} : { selection: payload.selection }),
          clientMessageId:
            payload.clientMessageId === undefined
              ? null
              : ClientMessageId.make(payload.clientMessageId.toLowerCase()),
          intent: payload.queue === true ? "queue" : "default",
        });
        // A message to a stopped conversation resumes it, then goes as its next turn: the
        // sender never resumes by hand. A keyed retry that meets the resume its first attempt
        // started waits for it, and the engine replays the message by its key before delivering.
        const resumingSend =
          payload.resume === true
            ? resumingInto(params.id, send, (error) => error._tag === "ProtocolHostNotLiveError")
            : send;
        return yield* resumingSend.pipe(
          // An unnamed session is named from the message it was sent.
          Effect.tap(() => (steered === null ? Effect.void : nameOnMessage(steered))),
          Effect.catchTags({
            SessionNotFoundError: () => Effect.fail(new NotFound({ id: params.id })),
            ProtocolHostNotLiveError: (error) =>
              Effect.fail(
                new ProtocolSessionNotLive({
                  processId: error.processId,
                  message: "This session has no live conversation; resume it first.",
                }),
              ),
            SessionTurnRefusedError: (error) => Effect.fail(turnRefusal(params.id, error)),
            MessageKeyConflictError: (error) =>
              Effect.fail(new MessageKeyConflict({ message: error.message })),
            MessageTargetAmbiguousError: (error) =>
              Effect.fail(
                new MessageTargetAmbiguous({ sessionId: params.id, message: error.message }),
              ),
          }),
        );
      }),
    )
    .handle("submitTurn", ({ params, payload }) =>
      Effect.gen(function* () {
        const steering = yield* SessionSteering;
        const session = yield* steering.session(params.id);
        const caller = yield* CurrentUser;
        // opencode is one person's harness (docs/adr/0016, decision 6), whatever the layout: an
        // opencode session whose shared control was on before this release takes its owner's
        // turns only. A field compare on the session already read (review of mend#572, P3-4).
        if (
          session.harness === "opencode" &&
          session.ownerUserId !== null &&
          caller.user.id !== session.ownerUserId
        ) {
          return yield* new SessionNotSteerable({
            sessionId: session.id,
            message: OPENCODE_NOT_STEERABLE,
          });
        }
        const conversationActions = yield* ConversationActions;
        return yield* conversationActions
          .submitTurn(params.id, payload.input, caller.user.id, payload.selection)
          .pipe(
            Effect.tap(() => nameOnMessage(session)),
            Effect.catchTag("ProtocolHostNotLiveError", (error) =>
              Effect.fail(new ProtocolSessionNotLive({ processId: error.processId })),
            ),
            // A person-layout executor takes turns from its owner only (docs/adr/0016).
            Effect.catchTag("SessionTurnRefusedError", (error) =>
              Effect.fail(
                new SessionNotSteerable({ sessionId: params.id, message: error.message }),
              ),
            ),
          );
      }),
    )
    .handle("pasteImage", ({ params, payload }) =>
      Effect.gen(function* () {
        // Storing an image types nothing: a conversation's composer attaches it to a turn, and a
        // terminal paste is a keystroke the terminal route drops for anyone but the owner
        // (docs/adr/0013).
        const steering = yield* SessionSteering;
        const session = yield* steering.session(params.id);
        const caller = yield* CurrentUser;
        const bytes = Buffer.from(payload.contentsBase64, "base64");
        const conversationActions = yield* ConversationActions;
        // Co-located: the mounted harness home on this machine. Capture mode: the live
        // workspace's own, through exec, as the caller in a person executor (docs/adr/0016); no
        // live workspace is `SessionNotLive`, unless the upload asks to resume a conversation.
        const store = conversationActions.storePastedImage(
          session.id,
          new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength),
          caller.user.id,
        );
        const stored = yield* (
          payload.resume === true
            ? resumingInto(session.id, store, (error) => error._tag === "SessionNotLiveError")
            : store
        ).pipe(
          engineFailureAsStoreFailure,
          Effect.catchTags({
            PastedImageError: (error) =>
              Effect.fail(
                error.reason === "write-failed"
                  ? new StoreFailure({ message: error.message })
                  : new PastedImageRejected({ message: error.message }),
              ),
            SessionNotLiveError: () => Effect.fail(new SessionNotLive({ id: session.id })),
            SessionNotFoundError: () => Effect.fail(new NotFound({ id: session.id })),
            ProjectNotFoundError: () => Effect.fail(new NotFound({ id: session.projectId })),
          }),
        );
        return new PastedImage({
          path: stored.path,
          mediaType: stored.mediaType,
          bytes: stored.bytes,
        });
      }),
    )
    .handle("workspaceRetirement", ({ params }) =>
      Effect.gen(function* () {
        yield* (yield* ProjectAccess).session(params.id);
        const caller = yield* CurrentUser;
        return yield* (yield* SessionCreateActions)
          .workspaceRetirement(params.id, caller.user.id)
          .pipe(
            Effect.catchTag("SessionNotFoundError", () =>
              Effect.fail(new NotFound({ id: params.id })),
            ),
          );
      }),
    )
    .handle("replaceWorkspace", ({ params, payload }) =>
      Effect.gen(function* () {
        yield* (yield* ProjectAccess).session(params.id);
        const caller = yield* CurrentUser;
        yield* (yield* LaunchActions)
          .replaceWorkspaceNow(params.id, caller.user.id, payload.seen)
          .pipe(
            Effect.catchTags({
              SessionNotFoundError: () => Effect.fail(new NotFound({ id: params.id })),
              WorkspaceReplaceRefusedError: (error) =>
                Effect.fail(
                  new WorkspaceReplaceRefused({ sessionId: params.id, message: error.message }),
                ),
            }),
          );
      }),
    )
    .handle("conversationWait", ({ params }) =>
      Effect.gen(function* () {
        yield* (yield* ProjectAccess).session(params.id);
        return yield* (yield* ConversationActions).conversationWait(params.id);
      }),
    )
    .handle("endBackgroundWork", ({ params, payload }) =>
      Effect.gen(function* () {
        const steering = yield* SessionSteering;
        const session = yield* steering.session(params.id);
        const caller = yield* CurrentUser;
        yield* (yield* ConversationActions)
          .endBackgroundWork(session.id, caller.user.id, { kind: payload.kind, id: payload.id })
          .pipe(
            Effect.catchTags({
              SessionNotFoundError: () => Effect.fail(new NotFound({ id: params.id })),
              ProtocolHostNotLiveError: (error) =>
                Effect.fail(new ProtocolSessionNotLive({ processId: error.processId })),
              SessionTurnRefusedError: (error) =>
                Effect.fail(
                  new SessionNotSteerable({ sessionId: params.id, message: error.message }),
                ),
            }),
          );
      }),
    )
    .handle("steerTurn", ({ params, payload }) =>
      Effect.gen(function* () {
        const { session } = yield* (yield* SessionSteering).turn(params.id);
        const caller = yield* CurrentUser;
        return yield* (yield* ConversationActions)
          .steerTurn({
            turnId: params.id,
            input: payload.input,
            sender: caller.user.id,
            clientSteerId: payload.clientSteerId ?? null,
            ...(payload.historyPosition === undefined
              ? {}
              : { historyPosition: payload.historyPosition }),
            ...(payload.selection === undefined ? {} : { selection: payload.selection }),
          })
          .pipe(
            Effect.catchTags({
              AgentTurnNotFoundError: () => Effect.fail(new NotFound({ id: params.id })),
              ProtocolHostNotLiveError: (error) =>
                Effect.fail(new ProtocolSessionNotLive({ processId: error.processId })),
              SessionTurnRefusedError: (error) => Effect.fail(turnRefusal(session.id, error)),
              TurnSteerForbiddenError: (error) =>
                Effect.fail(
                  new TurnSteerForbidden({
                    turnId: params.id,
                    reason: error.reason,
                    message: error.message,
                  }),
                ),
              InvalidTurnSteerError: (error) =>
                Effect.fail(new InvalidTurnSteer({ message: error.message })),
              TurnSteerKeyConflictError: (error) =>
                Effect.fail(
                  new TurnSteerKeyConflict({
                    clientSteerId: error.clientSteerId,
                    message: error.message,
                  }),
                ),
            }),
          );
      }),
    )
    .handle("interruptTurn", ({ params }) =>
      Effect.gen(function* () {
        const steering = yield* SessionSteering;
        const { session, turn } = yield* steering.turn(params.id);
        // A waiting turn is withdrawn by its sender or the session's owner (docs/adr/0016,
        // decision 6); a running turn is interrupted by anyone who steers.
        const caller = yield* CurrentUser;
        if (
          turn.status === "queued" &&
          turn.author !== null &&
          caller.user.id !== turn.author &&
          caller.user.id !== session.ownerUserId
        ) {
          return yield* new SessionNotSteerable({
            sessionId: session.id,
            message: "Only the person who sent this turn, or the session's owner, withdraws it.",
          });
        }
        const conversationActions = yield* ConversationActions;
        yield* conversationActions
          .interruptTurn(params.id)
          .pipe(
            Effect.catchTag("ProtocolHostNotLiveError", (error) =>
              Effect.fail(new ProtocolSessionNotLive({ processId: error.processId })),
            ),
          );
        yield* recordControl(session.id, "interrupt", params.id);
      }),
    )
    .handle("listTurns", ({ params }) =>
      Effect.gen(function* () {
        const conversation = yield* ConversationTurnsRepo;
        yield* (yield* ProjectAccess).session(params.id);
        return yield* conversation.listConversationTurns(params.id);
      }),
    )
    .handle("listItems", ({ params, query }) =>
      Effect.gen(function* () {
        const conversation = yield* ConversationItemsRepo;
        yield* (yield* ProjectAccess).session(params.id);
        const rawAfter = Number(query.after ?? "0");
        const rawLimit = Number(query.limit ?? "100");
        const after = Number.isSafeInteger(rawAfter) && rawAfter >= 0 ? rawAfter : 0;
        const limit =
          Number.isSafeInteger(rawLimit) && rawLimit > 0 ? Math.min(rawLimit, 500) : 100;
        return yield* conversation.listItems(params.id, after, limit);
      }),
    )
    .handle("historyItems", ({ params, query }) =>
      Effect.gen(function* () {
        const window = yield* historyWindowOf(params.id, query);
        return new ConversationItemsPage({
          items: window.items,
          next: historyCursorText(window.next),
          feed: window.feed,
        });
      }),
    )
    .handle("historyTurns", ({ params, query }) =>
      Effect.gen(function* () {
        const window = yield* historyWindowOf(params.id, query);
        return new ConversationTurnsPage({
          turns: yield* (yield* ConversationItemsRepo).turnsInRange(params.id, window.range),
          next: historyCursorText(window.next),
        });
      }),
    )
    .handle("historyRequests", ({ params, query }) =>
      Effect.gen(function* () {
        const window = yield* historyWindowOf(params.id, query);
        return new ConversationRequestsPage({
          requests: yield* (yield* ConversationItemsRepo).requestsInRange(params.id, window.range),
          next: historyCursorText(window.next),
        });
      }),
    )
    .handle("listAgentRequests", ({ params, query }) =>
      Effect.gen(function* () {
        const conversation = yield* ConversationRequestsRepo;
        yield* (yield* ProjectAccess).session(params.id);
        return yield* conversation
          .listRequests(params.id, query.pending === "1")
          .pipe(Effect.orDie);
      }),
    )
    .handle("respondAgentRequest", ({ params, payload }) =>
      Effect.gen(function* () {
        const steering = yield* SessionSteering;
        const asked = yield* steering.agentRequest(params.id);
        const conversationActions = yield* ConversationActions;
        const caller = yield* CurrentUser;
        return yield* conversationActions.respondRequest(params.id, payload, caller.user.id).pipe(
          Effect.catchTag("ProtocolHostNotLiveError", (error) =>
            Effect.fail(new ProtocolSessionNotLive({ processId: error.processId })),
          ),
          Effect.catchTag("AgentRequestNotFoundError", () =>
            Effect.fail(new NotFound({ id: params.id })),
          ),
          Effect.catchTag("AgentRequestAlreadyResolvedError", () =>
            Effect.fail(new AgentRequestResolved({ requestId: params.id })),
          ),
          // Only a person's process's own person answers its questions (docs/adr/0016).
          Effect.catchTag("SessionTurnRefusedError", (error) =>
            Effect.fail(
              new SessionNotSteerable({ sessionId: asked.session.id, message: error.message }),
            ),
          ),
        );
      }),
    )
    .handle("listProcesses", ({ params }) =>
      Effect.gen(function* () {
        const processes = yield* SessionProcessesRepo;
        yield* (yield* ProjectAccess).session(params.id);
        return yield* processes.listForSession(params.id);
      }),
    )
    .handle("openShell", ({ params }) =>
      Effect.gen(function* () {
        // A shell runs on whatever login the workspace holds, so it is the owner's even while
        // control is shared (docs/adr/0013, "Shells are the owner's").
        const steering = yield* SessionSteering;
        yield* steering.owned(params.id);
        const terminalActions = yield* TerminalActions;
        // In a person-layout executor the shell runs as whoever opened it (docs/adr/0016).
        const caller = yield* CurrentUser;
        const shell = yield* terminalActions.openShell(params.id, caller.user.id).pipe(
          Effect.catchTag("SessionNotFoundError", () =>
            Effect.fail(new NotFound({ id: params.id })),
          ),
          Effect.catchTag("LegacyBenchReadOnlyError", () =>
            Effect.fail(new StoreFailure({ message: "Legacy bench sessions are review-only." })),
          ),
          Effect.catchTag("SessionNotLiveError", () =>
            Effect.fail(new SessionNotLive({ id: params.id })),
          ),
          engineFailureAsStoreFailure,
        );
        yield* recordControl(params.id, "shell-open", shell.id);
        return shell;
      }),
    )
    .handle("stopShell", ({ params }) =>
      Effect.gen(function* () {
        const steering = yield* SessionSteering;
        yield* steering.process(params.id);
        const terminalActions = yield* TerminalActions;
        return yield* terminalActions
          .stopShell(params.id)
          .pipe(
            Effect.catchTag("ShellProcessNotFoundError", () =>
              Effect.fail(new NotFound({ id: params.id })),
            ),
          );
      }),
    )
    .handle("renameShell", ({ params, payload }) =>
      Effect.gen(function* () {
        const steering = yield* SessionSteering;
        yield* steering.process(params.id);
        const terminalActions = yield* TerminalActions;
        return yield* terminalActions.renameShell(params.id, payload.label).pipe(
          Effect.catchTag("ShellProcessNotFoundError", () =>
            Effect.fail(new NotFound({ id: params.id })),
          ),
          Effect.catchTag("ShellLabelError", (error) =>
            Effect.fail(new StoreFailure({ message: error.message })),
          ),
        );
      }),
    )
    .handle("addService", ({ params, payload }) =>
      Effect.gen(function* () {
        const steering = yield* SessionSteering;
        yield* refuseReservedSessionPort(yield* steering.session(params.id), payload.port);
        const serviceActions = yield* ServiceActions;
        return yield* serviceActions
          .addService(
            params.id,
            payload.port,
            payload.name,
            payload.protocol,
            payload.browserScheme,
          )
          .pipe(
            Effect.catchTag("SessionNotFoundError", () =>
              Effect.fail(new NotFound({ id: params.id })),
            ),
            Effect.catchTag("LegacyBenchReadOnlyError", () =>
              Effect.fail(new StoreFailure({ message: "Legacy bench sessions are review-only." })),
            ),
            Effect.catchTag("SessionNotLiveError", () =>
              Effect.fail(new SessionNotLive({ id: params.id })),
            ),
            engineFailureAsStoreFailure,
          );
      }),
    )
    .handle("runService", ({ params, payload }) =>
      Effect.gen(function* () {
        const steering = yield* SessionSteering;
        // Any argv, on whatever login the workspace holds: the owner's alone (docs/adr/0013).
        const session = yield* steering.session(params.id);
        yield* requireOwnerRuns(session, "command");
        yield* refuseReservedSessionPort(session, payload.port);
        const serviceActions = yield* ServiceActions;
        const caller = yield* CurrentUser;
        return yield* serviceActions
          .runService(
            params.id,
            payload.argv,
            payload.port,
            payload.name,
            payload.protocol,
            payload.browserScheme,
            { kind: "person", userId: caller.user.id },
            payload.startId,
          )
          .pipe(
            Effect.catchTag("SessionNotFoundError", () =>
              Effect.fail(new NotFound({ id: params.id })),
            ),
            Effect.catchTag("LegacyBenchReadOnlyError", () =>
              Effect.fail(new StoreFailure({ message: "Legacy bench sessions are review-only." })),
            ),
            Effect.catchTag("SessionNotLiveError", () =>
              Effect.fail(new SessionNotLive({ id: params.id })),
            ),
            engineFailureAsStoreFailure,
            Effect.catchTags({
              ServiceStartError: (error) =>
                Effect.fail(new StoreFailure({ message: error.message })),
            }),
          );
      }),
    )
    .handle("runServiceRecipe", ({ params, payload }) =>
      Effect.gen(function* () {
        const steering = yield* SessionSteering;
        // A recipe is a command, and the worktree's copy (which a turn may edit) wins.
        yield* requireOwnerRuns(yield* steering.session(params.id), "command");
        const serviceActions = yield* ServiceActions;
        const caller = yield* CurrentUser;
        return yield* serviceActions
          .runServiceRecipe(
            params.id,
            payload.name,
            { kind: "person", userId: caller.user.id },
            payload.startId,
            { setupAgain: payload.setup === "always" },
          )
          .pipe(
            Effect.catchTag("SessionNotFoundError", () =>
              Effect.fail(new NotFound({ id: params.id })),
            ),
            Effect.catchTag("LegacyBenchReadOnlyError", () =>
              Effect.fail(new StoreFailure({ message: "Legacy bench sessions are review-only." })),
            ),
            Effect.catchTag("SessionNotLiveError", () =>
              Effect.fail(new SessionNotLive({ id: params.id })),
            ),
            engineFailureAsStoreFailure,
            Effect.catchTags({
              ServiceStartError: (error) =>
                Effect.fail(
                  error.setupFailed === undefined
                    ? new StoreFailure({ message: error.message })
                    : new ServiceSetupFailed({ message: error.message, setup: error.setupFailed }),
                ),
              ServiceStartUnderWayError: (error) =>
                Effect.fail(new ServiceStartUnderWay({ message: error.message })),
            }),
          );
      }),
    )
    .handle("listRecipes", ({ params }) =>
      Effect.gen(function* () {
        const session = yield* (yield* ProjectAccess).session(params.id);
        // The session's own worktree copy wins — an agent's edit counts. The engine reads it
        // beside the worktree when co-located, else from the session's live workspace.
        const serviceActions = yield* ServiceActions;
        return yield* serviceActions.listServiceRecipes(session.id).pipe(
          engineFailureAsStoreFailure,
          Effect.catchTags({
            SessionNotFoundError: () => Effect.fail(new NotFound({ id: params.id })),
            ProjectNotFoundError: () => Effect.fail(new NotFound({ id: session.projectId })),
          }),
        );
      }),
    )
    .handle("serviceStart", ({ params }) =>
      Effect.gen(function* () {
        const session = yield* (yield* ProjectAccess).session(params.id);
        const progress = yield* (yield* ServiceActions)
          .serviceStartProgress(session.id, params.startId)
          .pipe(
            Effect.catchTag("SessionNotFoundError", () =>
              Effect.fail(new NotFound({ id: params.id })),
            ),
          );
        if (progress === null) return yield* new NotFound({ id: params.startId });
        return progress;
      }),
    )
    .handle("declarations", ({ params }) =>
      Effect.gen(function* () {
        const session = yield* (yield* ProjectAccess).session(params.id);
        return yield* (yield* ServiceActions).serviceDeclarations(session.id).pipe(
          engineFailureAsStoreFailure,
          Effect.catchTags({
            SessionNotFoundError: () => Effect.fail(new NotFound({ id: params.id })),
            ProjectNotFoundError: () => Effect.fail(new NotFound({ id: session.projectId })),
          }),
        );
      }),
    )
    .handle("listServices", ({ query }) =>
      Effect.gen(function* () {
        const services = yield* ServicesRepo;
        const sessions = yield* SessionsRepo;
        const processes = yield* SessionProcessesRepo;
        const forwards = yield* ServiceForwardsRepo;
        const observations = yield* ServiceObservationsRepo;
        const access = yield* ProjectAccess;
        // Drop what the caller cannot see before any forward or observation is read.
        const visible = new Set<string>((yield* access.visibleProjects()).map((row) => row.id));
        const all = yield* services.listAll();
        const rows: Array<(typeof all)[number]> = [];
        for (const service of all) {
          const owner = yield* sessions
            .byId(service.sessionId)
            .pipe(Effect.catchTag("SessionNotFoundError", () => Effect.succeed(null)));
          if (owner !== null && visible.has(owner.projectId)) rows.push(service);
        }
        const views = yield* Effect.forEach(rows, (service) =>
          Effect.gen(function* () {
            const attempts = yield* processes.listForService(service.id);
            const currentForward =
              service.currentForwardId === null
                ? null
                : yield* forwards.byId(service.currentForwardId);
            const previousForward =
              currentForward === null || currentForward.supersedesForwardId === null
                ? null
                : yield* forwards.byId(currentForward.supersedesForwardId);
            const latestObservation = yield* observations.latestForService(service.id);
            const session = yield* sessions.byId(service.sessionId).pipe(Effect.orDie);
            return new ServiceView({
              service,
              attempts,
              currentForward,
              previousForward,
              latestObservation,
              workspaceExpiresAt: session.workspaceExpiresAt,
              workspaceTtlRenewedAt: session.workspaceTtlRenewedAt,
              workspaceTtlRenewalFailedAt: session.workspaceTtlRenewalFailedAt,
              workspaceTtlRenewalError: session.workspaceTtlRenewalError,
              endpoints: resolveServiceEndpoints(service, currentForward),
              previousEndpoints: resolveServiceEndpoints(service, previousForward),
            });
          }),
        );
        if (query.all !== undefined) return views;
        return views.filter(
          (view) =>
            view.attempts.some((attempt) => attempt.exitedAt === null) ||
            view.currentForward?.state === "binding" ||
            view.currentForward?.state === "bound",
        );
      }),
    )
    .handle("processLogs", ({ params, query }) =>
      Effect.gen(function* () {
        const sealantProcesses = yield* SealantProcesses;
        const workspaces = yield* WorkspaceCaller;
        const { process: row, session } = yield* (yield* ProjectAccess).process(params.id);
        if (row.sealantSessionId === null) {
          return yield* new StoreFailure({
            message:
              "This process has no interactive-session pointer, so its PTY logs are unaddressed.",
          });
        }
        const from = query.from ?? "0";
        const limit = query.limit ?? "256";
        if (!/^(0|[1-9]\d*)$/.test(from)) {
          return yield* new StoreFailure({ message: `Invalid decimal log cursor: ${from}` });
        }
        if (!/^[1-9]\d*$/.test(limit) || BigInt(limit) > 1_000n) {
          return yield* new StoreFailure({ message: `Invalid log page limit: ${limit}` });
        }
        // Read as the session's owner, and the PTY's output as its workspace's creator: a joined
        // session's processes run in another person's executor (`WorkspaceCaller`).
        const page = yield* sealantProcesses
          .sessionOutput(row.sealantSessionId, { from, limit })
          .pipe(
            workspaces.observe(row.sealantWorkspaceId),
            asSealantUser(session.ownerUserId),
            Effect.mapError((error) => new StoreFailure({ message: error.message })),
          );
        return new ProcessLogPage({
          processId: row.id,
          sealantSessionId: row.sealantSessionId,
          sealantRunId: row.sealantRunId,
          requestedFrom: from,
          firstSequence: page.chunks[0]?.sequence ?? null,
          lastSequence: page.chunks.at(-1)?.sequence ?? null,
          nextFrom: page.nextFrom,
          status: page.status,
          chunks: page.chunks,
          telemetryLoss: "unknown" as const,
          telemetryNote:
            "Sealant does not report retained-range loss for interactive-session output.",
        });
      }),
    )
    .handle("restartService", ({ params }) =>
      Effect.gen(function* () {
        const steering = yield* SessionSteering;
        yield* steering.service(params.id);
        const serviceActions = yield* ServiceActions;
        const caller = yield* CurrentUser;
        return yield* serviceActions
          .restartService(params.id, { kind: "person", userId: caller.user.id })
          .pipe(
            Effect.catchTag("ServiceNotFoundError", () =>
              Effect.fail(new NotFound({ id: params.id })),
            ),
            engineFailureAsStoreFailure,
            Effect.catchTags({
              ServiceStartError: (error) =>
                Effect.fail(new StoreFailure({ message: error.message })),
            }),
          );
      }),
    )
    .handle("stopService", ({ params }) =>
      Effect.gen(function* () {
        const steering = yield* SessionSteering;
        yield* steering.service(params.id);
        const serviceActions = yield* ServiceActions;
        const caller = yield* CurrentUser;
        return yield* serviceActions
          .stopService(params.id, { kind: "person", userId: caller.user.id })
          .pipe(
            Effect.catchTag("ServiceNotFoundError", () =>
              Effect.fail(new NotFound({ id: params.id })),
            ),
          );
      }),
    )
    .handle("remove", ({ params }) =>
      Effect.gen(function* () {
        const steering = yield* SessionSteering;
        const session = yield* steering.owned(params.id);
        const sessions = yield* SessionsRepo;
        const sessionLists = yield* SessionListsRepo;
        const projects = yield* ProjectsRepo;
        const processes = yield* SessionProcessesRepo;
        const services = yield* ServicesRepo;
        const forwards = yield* ServiceForwardsRepo;
        const liveProcesses = (yield* processes.listForSession(params.id)).filter(
          (process) => process.exitedAt === null,
        );
        const serviceIds = new Set(
          (yield* services.listForSession(params.id)).map((service) => service.id),
        );
        const liveForwards = (yield* forwards.listOpen()).filter((forward) =>
          serviceIds.has(forward.serviceId),
        );
        // An agent still working is never removed from under it. An idle session — the agent
        // gone, the workspace held by a shell or by nothing — is what "remove after kill" means:
        // a stop here closes the shells and settles it, then the record goes.
        const agentLive = liveProcesses.some((process) => isAgentProcessKind(process.kind));
        if (agentLive || liveForwards.length > 0) {
          return yield* new SessionActive({ id: params.id });
        }
        let current = session;
        if (LIVE_STATES.has(current.status) || liveProcesses.length > 0) {
          const launchActions = yield* LaunchActions;
          yield* launchActions
            .stop(params.id)
            .pipe(Effect.mapError(() => new NotFound({ id: params.id })));
          current = yield* sessions
            .byId(params.id)
            .pipe(Effect.mapError(() => new NotFound({ id: params.id })));
          if (LIVE_STATES.has(current.status)) {
            return yield* new SessionActive({ id: params.id });
          }
        }
        const project = yield* projects
          .byId(session.projectId)
          .pipe(Effect.mapError(() => new NotFound({ id: session.projectId })));
        // The worktree-container split: deleting a conversation deletes the
        // conversation record only. The worktree — with its change, chain, and
        // review — is a durable place removed only by its own explicit verb
        // (DELETE /worktrees/:id). The legacy-bench diff guard still protects a
        // bench whose LAST conversation is leaving.
        if (session.harness === "shell" && session.label === "bench") {
          const siblings = yield* sessionLists.listForWorktree(session.worktreeId);
          if (siblings.every((sibling) => sibling.id === session.id)) {
            const reads = yield* WorktreeReads;
            const diff = (yield* reads
              .diffWorktree(project.id, session.worktreeId, session.baseSha)
              .pipe(Effect.mapError(readFailure))).value;
            if (diff.trim() !== "") {
              return yield* new StoreFailure({
                message:
                  "This legacy bench still contains a reviewable change. Review, land or discard it before removal.",
              });
            }
          }
        }
        // The row goes after the workspace does, never before: a row removed under its own sweep
        // leaves the workspace unaddressable (and, in capture mode, whatever it has not saved).
        const removal = yield* (yield* LaunchActions)
          .removeWhenStopped(params.id)
          .pipe(Effect.mapError(() => new NotFound({ id: params.id })));
        if (removal === "removed") return new RemovalReport({ removed: true, leftover: null });
        const pending = yield* sessions.byId(params.id).pipe(Effect.option);
        const line = Option.match(pending, {
          onNone: () => null,
          onSome: (row) => captureStatusLine(row),
        });
        return new RemovalReport({
          removed: false,
          leftover: `${line ?? "workspace stopping"} · removed once its workspace has stopped`,
        });
      }),
    )
    .handle("discardUnsaved", ({ params }) =>
      Effect.gen(function* () {
        // The owner's act alone, even while control is shared: it spends work, not credentials.
        const steering = yield* SessionSteering;
        const before = yield* steering.owned(params.id);
        const launchActions = yield* LaunchActions;
        const caller = yield* CurrentUser;
        const discarded = yield* launchActions
          .discardUnsavedAndStop(
            params.id,
            caller.user.name.trim() === "" ? caller.user.email : caller.user.name,
          )
          .pipe(
            Effect.catchTag("SessionNotFoundError", () =>
              Effect.fail(new NotFound({ id: params.id })),
            ),
            Effect.catchTag("NothingUnsavedError", () =>
              Effect.fail(
                new NothingUnsaved({
                  sessionId: params.id,
                  message: "nothing unsaved · no drain under way · stop the session instead",
                }),
              ),
            ),
            Effect.catchIf(isEngineFailure, (error) =>
              Effect.fail(
                new StoreFailure({ message: `the workspace was not stopped: ${error.message}` }),
              ),
            ),
          );
        yield* recordControl(params.id, "discard-unsaved-stop", before.sealantWorkspaceId);
        const viewer = yield* (yield* ProjectAccess).viewer();
        // Nothing to audit when the save under way finished first: nothing was discarded.
        if (viewer !== null && discarded.discardedAt !== null) {
          yield* (yield* AuditEventsRepo).record({
            organizationId: viewer.organizationId,
            actorUserId: viewer.userId,
            action: "session.unsaved_discarded",
            subjectType: "session",
            subjectId: params.id,
            // What Mend knew when it was asked, both times, and no count it did not observe.
            data: captureDiscardAuditData(discarded.facts, discarded.discardedAt),
          });
        }
        return discarded.session;
      }),
    )
    .handle("label", ({ params, payload }) =>
      Effect.gen(function* () {
        const steering = yield* SessionSteering;
        yield* steering.owned(params.id);
        const sessions = yield* SessionsRepo;
        const trimmed = payload.label === null ? null : payload.label.trim();
        yield* sessions.setLabel(params.id, trimmed === "" ? null : trimmed);
        return yield* sessions
          .byId(params.id)
          .pipe(Effect.mapError(() => new NotFound({ id: params.id })));
      }),
    )
    .handle("stop", ({ params }) =>
      Effect.gen(function* () {
        const steering = yield* SessionSteering;
        yield* steering.stop(params.id);
        const launchActions = yield* LaunchActions;
        const sessions = yield* SessionsRepo;
        const caller = yield* CurrentUser;
        yield* launchActions
          .stopSession(params.id, { kind: "person", userId: caller.user.id })
          .pipe(Effect.mapError(() => new NotFound({ id: params.id })));
        yield* recordControl(params.id, "stop", null);
        return yield* sessions
          .byId(params.id)
          .pipe(Effect.mapError(() => new NotFound({ id: params.id })));
      }),
    )
    .handle("stopPreview", ({ params }) =>
      Effect.gen(function* () {
        const session = yield* (yield* ProjectAccess).session(params.id);
        const reach = yield* (yield* LaunchActions)
          .stopSessionReach(session.id)
          .pipe(Effect.mapError(() => new NotFound({ id: params.id })));
        const members = yield* (yield* SessionListsRepo).listForWorktree(session.worktreeId);
        const users = yield* UsersRepo;
        const firstMessages = yield* (yield* ConversationItemsRepo).firstMessages(
          members.flatMap((member) =>
            member.label === null && reach.runningSessions.includes(member.id) ? [member.id] : [],
          ),
        );
        const firstMessageOf = new Map<string, string>(
          firstMessages.map((message) => [message.sessionId, requestOfTurn(message.input)]),
        );
        const runningSessions: Array<StopSessionRunning> = [];
        for (const id of reach.runningSessions) {
          const member = members.find((row) => row.id === id);
          if (member === undefined) continue;
          runningSessions.push(
            new StopSessionRunning({
              sessionId: member.id,
              title: sessionTitleFrom(member, firstMessageOf.get(member.id) ?? null),
              harness: member.harness,
              status: member.status,
              ownerUserId: member.ownerUserId,
              ownerName:
                member.ownerUserId === null
                  ? null
                  : ((yield* users.byId(member.ownerUserId))?.name ?? null),
            }),
          );
        }
        return new SessionStopPreview({
          sessionId: session.id,
          workspace: reach.workspace,
          runningSessions,
          services: reach.services.map(
            (service) =>
              new StopSessionService({
                serviceId: service.id,
                sessionId: service.sessionId,
                name: service.name,
                port: service.workspacePort,
              }),
          ),
          observedAt: new Date(yield* Clock.currentTimeMillis),
        });
      }),
    )
    .handle("stopServiceStarts", ({ params, payload }) =>
      Effect.gen(function* () {
        const steering = yield* SessionSteering;
        yield* steering.stop(params.id);
        const caller = yield* CurrentUser;
        const ended = yield* (yield* ServiceActions)
          .stopServiceStarts(params.id, payload.name, { kind: "person", userId: caller.user.id })
          .pipe(Effect.mapError(() => new NotFound({ id: params.id })));
        return { ended };
      }),
    )
    .handle("stopServices", ({ params }) =>
      Effect.gen(function* () {
        const steering = yield* SessionSteering;
        yield* steering.stop(params.id);
        const serviceActions = yield* ServiceActions;
        const sessions = yield* SessionsRepo;
        const caller = yield* CurrentUser;
        const stopped = yield* serviceActions
          .stopServices(params.id, { kind: "person", userId: caller.user.id })
          .pipe(Effect.mapError(() => new NotFound({ id: params.id })));
        yield* recordControl(params.id, "services-stop", null);
        const session = yield* sessions
          .byId(params.id)
          .pipe(Effect.mapError(() => new NotFound({ id: params.id })));
        return new SessionServicesStopped({ session, stopped });
      }),
    )
    .handle("sharedControl", ({ params, payload }) =>
      Effect.gen(function* () {
        const access = yield* ProjectAccess;
        const session = yield* access.session(params.id);
        const viewer = yield* access.viewer();
        if (viewer === null || !canToggleSharedControl(session, viewer, payload.enabled)) {
          return yield* new SessionNotSteerable({
            sessionId: session.id,
            message: "only the session owner can share control of this session",
          });
        }
        // opencode is one person's harness (docs/adr/0016, decision 6).
        if (payload.enabled && session.harness === "opencode") {
          return yield* new SessionNotSteerable({
            sessionId: session.id,
            message: OPENCODE_NOT_STEERABLE,
          });
        }
        const sessions = yield* SessionsRepo;
        const updated = yield* sessions
          .setSharedControl(params.id, payload.enabled ? viewer.userId : null)
          .pipe(Effect.mapError(() => new NotFound({ id: params.id })));
        // Turned off: the turns other people queued are not sent (decision 6).
        if (!payload.enabled) yield* (yield* ConversationActions).cancelSteeredTurns(params.id);
        yield* recordControl(
          params.id,
          payload.enabled ? "shared-control-on" : "shared-control-off",
          null,
        );
        yield* (yield* AuditEventsRepo).record({
          organizationId: viewer.organizationId,
          actorUserId: viewer.userId,
          action: payload.enabled ? "session.shared_control_on" : "session.shared_control_off",
          subjectType: "session",
          subjectId: params.id,
        });
        return updated;
      }),
    )
    .handle("sharedControlPeople", ({ params }) => readSharedControl(params.id))
    .handle("askSharedControl", ({ params }) =>
      Effect.gen(function* () {
        const session = yield* (yield* ProjectAccess).session(params.id);
        // opencode is one person's harness (docs/adr/0016, decision 6).
        if (session.harness === "opencode") {
          return yield* new SharedControlRefused({
            sessionId: session.id,
            reason: "opencode",
            message: OPENCODE_NOT_STEERABLE,
          });
        }
        const caller = yield* CurrentUser;
        const asked = yield* sharedControlStep(
          params.id,
          (yield* SessionSharedControlRepo).ask(params.id, caller.user.id),
        );
        if (asked) yield* recordControl(params.id, "shared-control-ask", caller.user.id);
        return yield* readSharedControl(params.id);
      }),
    )
    .handle("withdrawSharedControl", ({ params }) =>
      Effect.gen(function* () {
        yield* (yield* ProjectAccess).session(params.id);
        const caller = yield* CurrentUser;
        yield* sharedControlStep(
          params.id,
          (yield* SessionSharedControlRepo).withdraw(params.id, caller.user.id),
        );
        yield* recordControl(params.id, "shared-control-withdraw", caller.user.id);
        return yield* readSharedControl(params.id);
      }),
    )
    .handle("grantSharedControl", ({ params }) =>
      Effect.gen(function* () {
        const access = yield* ProjectAccess;
        const session = yield* access.session(params.id);
        yield* requireOwnerDecides(session);
        const caller = yield* CurrentUser;
        yield* sharedControlStep(
          params.id,
          (yield* SessionSharedControlRepo).grant(params.id, params.userId, caller.user.id),
        );
        yield* recordControl(params.id, "shared-control-grant", params.userId);
        const viewer = yield* access.viewer();
        if (viewer !== null) {
          yield* (yield* AuditEventsRepo).record({
            organizationId: viewer.organizationId,
            actorUserId: viewer.userId,
            action: "session.shared_control_granted",
            subjectType: "session",
            subjectId: params.id,
            data: { userId: params.userId },
          });
        }
        return yield* readSharedControl(params.id);
      }),
    )
    .handle("declineSharedControl", ({ params }) =>
      Effect.gen(function* () {
        const session = yield* (yield* ProjectAccess).session(params.id);
        yield* requireOwnerDecides(session);
        yield* sharedControlStep(
          params.id,
          (yield* SessionSharedControlRepo).decline(params.id, params.userId),
        );
        yield* recordControl(params.id, "shared-control-decline", params.userId);
        return yield* readSharedControl(params.id);
      }),
    )
    .handle("takeBackSharedControl", ({ params }) =>
      Effect.gen(function* () {
        const access = yield* ProjectAccess;
        const session = yield* access.session(params.id);
        const viewer = yield* access.viewer();
        // The owner, or an organization owner, as with the switch for everyone (`org-owner-off`).
        if (viewer === null || !canToggleSharedControl(session, viewer, false)) {
          return yield* new SessionNotSteerable({
            sessionId: session.id,
            message: "only the session owner or an organization owner takes shared control back",
          });
        }
        yield* sharedControlStep(
          params.id,
          (yield* SessionSharedControlRepo).takeBack(params.id, params.userId),
        );
        // Their queued turns are not sent, unless the switch for everyone still lets them steer.
        // A turn of theirs already running finishes, as when the switch is turned off.
        if (session.sharedControlEnabledAt === null) {
          yield* (yield* ConversationActions).cancelQueuedTurnsBy(params.userId, [params.id]);
        }
        yield* recordControl(params.id, "shared-control-take-back", params.userId);
        yield* (yield* AuditEventsRepo).record({
          organizationId: viewer.organizationId,
          actorUserId: viewer.userId,
          action: "session.shared_control_taken_back",
          subjectType: "session",
          subjectId: params.id,
          data: { userId: params.userId },
        });
        return yield* readSharedControl(params.id);
      }),
    )
    .handle("controlEvents", ({ params }) =>
      Effect.gen(function* () {
        yield* (yield* ProjectAccess).session(params.id);
        return yield* (yield* SessionControlEventsRepo).listForSession(params.id);
      }),
    )
    .handle("nativeHistory", ({ params }) =>
      Effect.gen(function* () {
        yield* (yield* ProjectAccess).session(params.id);
        const history = yield* SessionHistoryRepo;
        return yield* history.read(params.id);
      }),
    )
    .handle("fork", ({ params, payload }) =>
      Effect.gen(function* () {
        const caller = yield* CurrentUser;
        return yield* (yield* SessionCreateActions).forkSession({
          actor: caller.user.id,
          commandId: payload.commandId,
          request: {
            sourceSessionId: params.id,
            at: payload.at,
            title: payload.title,
            ...(payload.clientTarget === undefined ? {} : { clientTarget: payload.clientTarget }),
            ...(payload.clientSource === undefined ? {} : { clientSource: payload.clientSource }),
          },
        });
      }),
    )
    .handle("mergeBack", ({ params, payload }) =>
      Effect.gen(function* () {
        const caller = yield* CurrentUser;
        return yield* (yield* SessionMergeBacksRepo).mergeBack({
          actorId: caller.user.id,
          commandId: payload.commandId,
          sourceSessionId: params.id,
          targetSessionId: payload.targetSessionId,
          at: payload.at,
        });
      }),
    )
    .handle("rollback", ({ params, payload }) =>
      Effect.gen(function* () {
        yield* (yield* ProjectAccess).session(params.id);
        const caller = yield* CurrentUser;
        return yield* (yield* ChangeActions).rollbackSession({
          actor: caller.user.id,
          commandId: payload.commandId,
          request: {
            sessionId: params.id,
            at: payload.at,
            expected: payload.expected,
            ...(payload.restoreFiles === undefined ? {} : { restoreFiles: payload.restoreFiles }),
          },
        });
      }),
    )
    .handle("rollbackReceipt", ({ params }) =>
      Effect.gen(function* () {
        yield* (yield* ProjectAccess).session(params.id);
        const receipt = yield* (yield* SessionRollbacksRepo).rollback(params.operationId);
        if (receipt === null || receipt.intent.sessionId !== params.id)
          return yield* new NotFound({ id: params.operationId });
        return receipt;
      }),
    )
    .handle("recoverRollback", ({ params, payload }) =>
      Effect.gen(function* () {
        yield* (yield* ProjectAccess).session(params.id);
        const receipt = yield* (yield* SessionRollbacksRepo).rollback(params.operationId);
        if (receipt === null || receipt.intent.sessionId !== params.id)
          return yield* new NotFound({ id: params.operationId });
        const caller = yield* CurrentUser;
        return yield* (yield* ChangeActions).recoverRollback({
          actor: caller.user.id,
          operationId: params.operationId,
          ...payload,
        });
      }),
    )
    .handle("checkpoint", ({ params, payload }) =>
      Effect.gen(function* () {
        yield* (yield* ProjectAccess).session(params.id);
        const changeActions = yield* ChangeActions;
        return yield* changeActions.checkpointNow(params.id, payload.trigger).pipe(
          Effect.catchTag("SessionNotFoundError", () =>
            Effect.fail(new NotFound({ id: params.id })),
          ),
          Effect.catchTag("ProjectNotFoundError", () =>
            Effect.fail(new NotFound({ id: params.id })),
          ),
          Effect.catchTag("GitError", (error) =>
            Effect.fail(new StoreFailure({ message: error.stderr })),
          ),
          withinCheckpointLimit("The checkpoint"),
        );
      }),
    )
    .handle("restoreCheckpoint", ({ params }) =>
      Effect.gen(function* () {
        yield* (yield* ProjectAccess).session(params.id);
        const caller = yield* CurrentUser;
        return yield* (yield* ChangeActions).restoreCheckpoint(
          params.id,
          params.checkpointId,
          caller.user.id,
        );
      }),
    )
    .handle("transcript", ({ params }) =>
      Effect.gen(function* () {
        yield* (yield* ProjectAccess).session(params.id);
        const engineConversationActions = yield* ConversationActions;
        const result = yield* engineConversationActions
          .transcript(params.id)
          .pipe(
            Effect.catchTag("SessionNotFoundError", () =>
              Effect.fail(new NotFound({ id: params.id })),
            ),
          );
        return new SessionTranscript({
          sourceHarness: result.sourceHarness,
          events: result.events.map((event) =>
            event.kind === "page"
              ? new TranscriptEvent({
                  kind: "page",
                  text: null,
                  name: null,
                  command: null,
                  output: null,
                  page: event.page,
                })
              : new TranscriptEvent({
                  kind: event.kind,
                  text: "text" in event ? event.text : null,
                  name: event.kind === "tool" ? event.name : null,
                  command: event.kind === "tool" ? event.command : null,
                  output: event.kind === "tool" ? event.output : null,
                }),
          ),
        });
      }),
    )
    .handle("switchMode", ({ params, payload }) =>
      Effect.gen(function* () {
        const steering = yield* SessionSteering;
        const session = yield* steering.owned(params.id);
        const caller = yield* CurrentUser;
        const launchActions = yield* LaunchActions;
        // A switch to a conversation continues the same session: a model or effort it names
        // wins, else the ones the session was started with, else the harness's default; the engine
        // records them once it launches (docs/models-audit.md). A switch to a terminal resumes
        // the harness natively, on the conversation's own model: nothing is resolved or rewritten.
        const resolved =
          payload.to === "protocol"
            ? resolveLaunchOptions(yield* (yield* HarnessModelsRepo).forHarness(session.harness), {
                model: payload.model ?? session.model,
                effort: payload.effort ?? session.effort,
              })
            : null;
        return yield* launchActions
          .switchMode(
            params.id,
            payload.to,
            {
              mode: payload.to === "protocol" ? "protocol" : "pty",
              ...(payload.prompt === undefined ? {} : { prompt: payload.prompt }),
              ...(resolved === null || resolved.model === null ? {} : { model: resolved.model }),
              ...(resolved === null || resolved.effort === null ? {} : { effort: resolved.effort }),
              ...(payload.permissionMode === undefined
                ? {}
                : { permissionMode: payload.permissionMode }),
            },
            // The words a switch opens with are its caller's turn (SLNT-1235).
            caller.user.id,
          )
          .pipe(
            Effect.catchTag("SessionNotFoundError", () =>
              Effect.fail(new NotFound({ id: params.id })),
            ),
            Effect.catchTag("ProjectNotFoundError", () =>
              Effect.fail(new NotFound({ id: params.id })),
            ),
            Effect.catchTag("ModeSwitchUnsupportedError", (error) =>
              Effect.fail(
                new HandoffUnsupported({
                  sessionId: error.sessionId,
                  harness: error.harness,
                  to: error.to,
                }),
              ),
            ),
            Effect.catchTag("ProtocolHarnessUnsupportedError", (error) =>
              Effect.fail(
                new HandoffUnsupported({
                  sessionId: params.id,
                  harness: error.message,
                  to: payload.to,
                }),
              ),
            ),
            Effect.catchTag("LegacyBenchReadOnlyError", () =>
              Effect.fail(new StoreFailure({ message: "Legacy bench sessions are review-only." })),
            ),
            Effect.catchTag("SessionNotLiveError", () =>
              Effect.fail(
                new StoreFailure({ message: "The retained workspace is not reachable." }),
              ),
            ),
            engineFailureAsStoreFailure,
          );
      }),
    )
    .handle("resume", ({ params, payload }) =>
      Effect.gen(function* () {
        const steering = yield* SessionSteering;
        const session = yield* steering.session(params.id);
        // A resume relaunches the agent the session ended. Only a conversation on the same
        // harness comes back as one; anything else opens a terminal, on a prompt Mend distils when
        // the harness changes, and a terminal is the owner's (docs/adr/0013), as the engine decides.
        if (
          runsInTerminal(session.mode, (payload.harness ?? session.harness) !== session.harness)
        ) {
          yield* requireOwnerRuns(session, "terminal");
        }
        return yield* resumeAgent(params.id, payload.harness, payload.fresh ?? false).pipe(
          Effect.catchTag("SessionResumeRefusedError", asStoreFailure),
        );
      }),
    )
    .handle("launch", ({ params, payload }) =>
      Effect.gen(function* () {
        const steering = yield* SessionSteering;
        const session = yield* steering.session(params.id);
        // A terminal launch, a verbatim argv included, runs the caller's words on the
        // workspace's login: the owner's alone (docs/adr/0013). A conversation is anyone's.
        if (payload.mode !== "protocol") yield* requireOwnerRuns(session, "terminal");
        const caller = yield* CurrentUser;
        const start = yield* SessionStart;
        // Answers within the window; a longer launch goes on and the session says where it is.
        return yield* start.launchAs(caller.user.id, session, payload, {
          within: LAUNCH_ANSWER_WINDOW,
        });
      }),
    )
    .handle("followUpPending", ({ params }) =>
      Effect.gen(function* () {
        yield* (yield* ProjectAccess).session(params.id);
        const followUps = yield* FollowUpsRepo;
        return yield* followUps.activeForSession(params.id);
      }),
    )
    .handle("followUpDeliver", ({ params, payload }) =>
      Effect.gen(function* () {
        const steering = yield* SessionSteering;
        const session = yield* steering.session(params.id);
        // A conversation takes the reviewer's follow-up as a turn. Any other session starts its
        // terminal with it, which is typing there: the owner's alone (docs/adr/0013).
        if (runsInTerminal(session.mode)) yield* requireOwnerRuns(session, "terminal");
        const caller = yield* CurrentUser;
        const delivery = yield* FollowUpDelivery;
        return yield* delivery
          .deliver({
            sessionId: params.id,
            reviewSliceId: payload.reviewSliceId,
            checkpointAId: payload.checkpointAId,
            checkpointBId: payload.checkpointBId,
            diffDigest: payload.diffDigest,
            commentIds: payload.commentIds,
            instruction: payload.instruction,
            idempotencyKey: payload.idempotencyKey,
            // The turn is the reviewer's, so automatic landing checks it against the owner.
            author: caller.user.id,
          })
          .pipe(Effect.mapError((error) => new StoreFailure({ message: error.message })));
      }),
    ),
).pipe(
  Layer.satisfiesSuccessType<HttpApiGroup.Service<"mend", "sessions">>(),
  Layer.satisfiesErrorType<never>(),
);

const toFailure = (error: { readonly stderr: string }) =>
  new StoreFailure({ message: error.stderr });

/**
 * How long a request that takes a checkpoint (a flush of the executor, then the snapshot derived
 * from the registered head) may run before it answers that it did not finish. Every wait inside
 * is bounded on its own; this bounds the whole request, its locks included, so none hangs for
 * minutes. A reference so a test can shorten it.
 */
export const CheckpointRequestLimit: Context.Reference<Duration.Duration> =
  Context.Reference<Duration.Duration>("@mend/api-server/routes/CheckpointRequestLimit", {
    defaultValue: () => Duration.seconds(90),
  });

/**
 * A request that takes a checkpoint, refused honestly once `CheckpointRequestLimit` passes. What
 * it held is let go as it is interrupted: a transaction rolls back and its lock goes with it.
 */
export const withinCheckpointLimit =
  (what: string) =>
  <A, E, R>(self: Effect.Effect<A, E, R>): Effect.Effect<A, E | StoreFailure, R> =>
    Effect.gen(function* () {
      const limit = yield* CheckpointRequestLimit;
      return yield* self.pipe(
        Effect.timeoutOrElse({
          duration: limit,
          orElse: () =>
            Effect.fail(
              new StoreFailure({ message: `${what} did not finish in ${Duration.format(limit)}.` }),
            ),
        }),
      );
    });

/** Where a person last reviewed a change: the checkpoint their newest follow-up on it named. */
interface LastReviewed {
  readonly checkpoint: Checkpoint;
  readonly at: Date;
}

const openReviewResult = Effect.fn("SessionChanges.openReviewResult")(function* (
  slice: ReviewSlice,
  reused: boolean,
  lastReview: LastReviewed | null,
) {
  const checkpoints = yield* CheckpointsRepo;
  const checkpointA = yield* checkpoints.byId(slice.checkpointAId);
  const checkpointB = yield* checkpoints.byId(slice.checkpointBId);
  if (checkpointA === null || checkpointB === null) {
    return yield* new NotFound({ id: slice.id });
  }
  const kind =
    checkpointA.ordinal === 0
      ? "whole"
      : checkpointA.id === lastReview?.checkpoint.id
        ? "since-last-review"
        : "custom";
  return new OpenReviewResult({
    slice,
    checkpointA,
    checkpointB,
    reused,
    range: { kind },
    lastReview:
      lastReview === null
        ? null
        : new LastReview({
            checkpointId: lastReview.checkpoint.id,
            ordinal: lastReview.checkpoint.ordinal,
            at: lastReview.at,
          }),
  });
});

/** A range Mend can't open, in a sentence a person can act on. */
const refuseRange = (reason: "unknown-checkpoint" | "reversed") =>
  new ReviewRangeRefused({
    reason,
    message:
      reason === "reversed"
        ? "A review's first checkpoint can't come after its last."
        : "That checkpoint isn't in this change, so Mend can't review from or to it.",
  });

/**
 * The asker's last review of the change: where they last sent comments on it. Null when they never
 * have, or when that checkpoint is no longer in the worktree's chain.
 */
const lastReviewOf = Effect.fnUntraced(function* (
  changeId: ChangeId,
  worktreeId: WorktreeId,
  userId: string,
) {
  const sent = yield* (yield* FollowUpsRepo).lastSentBy(changeId, userId);
  if (sent === null) return null;
  const checkpoint = yield* (yield* CheckpointsRepo).byId(sent.checkpointBId);
  if (checkpoint === null || checkpoint.worktreeId !== worktreeId) return null;
  return { checkpoint, at: sent.sentAt } satisfies LastReviewed;
});

const loadReviewContext = Effect.fnUntraced(function* (changeId: ChangeId, sliceId: ReviewSliceId) {
  const changes = yield* WorktreeChangesRepo;
  const worktrees = yield* WorktreesRepo;
  const projects = yield* ProjectsRepo;
  const slices = yield* ReviewSlicesRepo;
  const checkpoints = yield* CheckpointsRepo;
  const change = yield* changes
    .byId(changeId)
    .pipe(Effect.mapError(() => new NotFound({ id: changeId })));
  const slice = yield* slices.byId(sliceId);
  if (slice === null || slice.changeId !== changeId) {
    return yield* new NotFound({ id: sliceId });
  }
  const worktreeRow = yield* worktrees
    .byId(change.worktreeId)
    .pipe(Effect.mapError(() => new NotFound({ id: change.worktreeId })));
  const project = yield* projects
    .byId(change.projectId)
    .pipe(Effect.mapError(() => new NotFound({ id: change.projectId })));
  const checkpointA = yield* checkpoints.byId(slice.checkpointAId);
  const checkpointB = yield* checkpoints.byId(slice.checkpointBId);
  // Ownership is worktree-level: any two checkpoints of the worktree's chain
  // define a slice, whichever conversations took them.
  if (
    checkpointA === null ||
    checkpointB === null ||
    checkpointA.worktreeId !== worktreeRow.id ||
    checkpointB.worktreeId !== worktreeRow.id
  ) {
    return yield* new NotFound({ id: slice.id });
  }
  return {
    change,
    worktreeRow,
    project,
    slice,
    checkpointA,
    checkpointB,
    worktree: worktreePathOf(project.storePath, worktreeRow.directory),
  };
});

export const SessionChangesHandlers = HttpApiBuilder.group(MendApi, "sessionChanges", (handlers) =>
  handlers
    .handle("openReview", ({ params, payload }) =>
      Effect.gen(function* () {
        yield* (yield* ProjectAccess).change(params.id);
        const key = payload.idempotencyKey.trim();
        if (key === "" || key.length > 200) {
          return yield* new StoreFailure({
            message: "Review idempotency keys must contain between 1 and 200 characters.",
          });
        }
        const slices = yield* ReviewSlicesRepo;
        const checkpoints = yield* CheckpointsRepo;
        const reads = yield* WorktreeReads;
        const changeActions = yield* ChangeActions;
        const caller = yield* CurrentUser;
        // No range is the whole change as it stands now: exactly what opening did before ranges.
        const range = payload.range;
        const changeRow = yield* (yield* WorktreeChangesRepo)
          .byId(params.id)
          .pipe(Effect.mapError(() => new NotFound({ id: params.id })));
        const lastReview = yield* lastReviewOf(params.id, changeRow.worktreeId, caller.user.id);
        // Under the change's lock: a slice this key already opened, or one that still spans the
        // worktree as it stands, answers at once. Otherwise the lock is let go before the
        // checkpoint: the engine's checkpoint flushes the executor and publishes its answer, and
        // inside this transaction that answer's fence was invisible to the drain, its rows held
        // until the review committed (packaged acceptance, arm64, 2026-10-10).
        const prepared = yield* slices.withChangeLock(
          params.id,
          Effect.gen(function* () {
            const changes = yield* WorktreeChangesRepo;
            const projects = yield* ProjectsRepo;
            const change = yield* changes
              .byId(params.id)
              .pipe(Effect.mapError(() => new NotFound({ id: params.id })));
            const existing = yield* slices.byIdempotencyKey(params.id, key);
            if (existing !== null) {
              return { opened: yield* openReviewResult(existing, true, lastReview) } as const;
            }

            const worktrees = yield* WorktreesRepo;
            const worktreeRow = yield* worktrees
              .byId(change.worktreeId)
              .pipe(Effect.mapError(() => new NotFound({ id: change.worktreeId })));
            const project = yield* projects
              .byId(change.projectId)
              .pipe(Effect.mapError(() => new NotFound({ id: change.projectId })));
            // The whole change starts at ordinal 0 — the worktree's base state — so the review
            // spans every conversation's work, not one session's slice of it.
            const chain = yield* checkpoints.listForWorktree(worktreeRow.id);
            const base = chain.find((checkpoint) => checkpoint.ordinal === 0);
            if (base === undefined) {
              return yield* new StoreFailure({
                message: "The worktree has no ordinal-0 checkpoint to anchor Review.",
              });
            }
            const from = range?.from;
            const checkpointA =
              from === undefined || from === "base"
                ? base
                : from === "last-review"
                  ? (lastReview?.checkpoint ?? base)
                  : chain.find((checkpoint) => checkpoint.id === from);
            if (checkpointA === undefined) return yield* refuseRange("unknown-checkpoint");
            const sliceTo = (checkpointB: Checkpoint, digest: DiffDigest | null) =>
              Effect.gen(function* () {
                const diffDigest =
                  digest ??
                  DiffDigest.make(
                    digestReviewPatch(
                      (yield* reads
                        .diffRange(project.id, worktreeRow.id, checkpointA.sha, checkpointB.sha)
                        .pipe(Effect.mapError(readFailure))).value,
                    ),
                  );
                return yield* slices.create({
                  changeId: params.id,
                  checkpointAId: checkpointA.id,
                  checkpointBId: checkpointB.id,
                  diffDigest,
                  idempotencyKey: key,
                });
              });

            // A range that ends at a checkpoint already taken needs no new one.
            if (range?.to !== undefined) {
              const to = range.to;
              const checkpointB = chain.find((checkpoint) => checkpoint.id === to);
              if (checkpointB === undefined) return yield* refuseRange("unknown-checkpoint");
              if (checkpointB.ordinal < checkpointA.ordinal) return yield* refuseRange("reversed");
              const ranged = yield* sliceTo(checkpointB, null);
              return { opened: yield* openReviewResult(ranged, true, lastReview) } as const;
            }

            const latest = yield* slices.latestForChange(params.id);
            if (latest !== null) {
              const latestB = yield* checkpoints.byId(latest.checkpointBId);
              if (latestB !== null && latestB.ordinal >= checkpointA.ordinal) {
                const worktreeMatches = (yield* reads
                  .worktreeMatchesCommit(project.id, worktreeRow.id, latestB.sha)
                  .pipe(Effect.mapError(readFailure))).value;
                if (worktreeMatches) {
                  const reused = yield* sliceTo(
                    latestB,
                    latest.checkpointAId === checkpointA.id ? latest.diffDigest : null,
                  );
                  return { opened: yield* openReviewResult(reused, true, lastReview) } as const;
                }
              }
            }

            const orphanedCheckpoint = chain
              .toReversed()
              .find((checkpoint) => checkpoint.trigger === "review-open");
            if (
              orphanedCheckpoint !== undefined &&
              orphanedCheckpoint.ordinal >= checkpointA.ordinal
            ) {
              const worktreeMatches = (yield* reads
                .worktreeMatchesCommit(project.id, worktreeRow.id, orphanedCheckpoint.sha)
                .pipe(Effect.mapError(readFailure))).value;
              if (worktreeMatches) {
                const recovered = yield* sliceTo(orphanedCheckpoint, null);
                return { opened: yield* openReviewResult(recovered, true, lastReview) } as const;
              }
            }

            // Snapshot through a conversation when one exists (newest live wins,
            // else the last contributor) — the checkpoint's provenance is honest
            // either way, and the chain is the worktree's.
            const viaSessionId =
              (yield* worktrees.newestLiveSessionId(worktreeRow.id)) ?? change.sessionId;
            if (viaSessionId === null) {
              return yield* new StoreFailure({
                message: "No conversation has inhabited this worktree yet — nothing to review.",
              });
            }
            return {
              opened: null,
              projectId: project.id,
              worktreeId: worktreeRow.id,
              checkpointA,
              viaSessionId,
            } as const;
          }),
        );
        if (prepared.opened !== null) return prepared.opened;
        const { projectId, worktreeId, checkpointA, viaSessionId } = prepared;
        // A checkpoint taken here and never sliced (the request gave up, or lost the race below)
        // is the orphan a later open recovers.
        const checkpointB = yield* changeActions.checkpointNow(viaSessionId, "review-open").pipe(
          Effect.catchTags({
            SessionNotFoundError: () => Effect.fail(new NotFound({ id: viaSessionId })),
            ProjectNotFoundError: () => Effect.fail(new NotFound({ id: projectId })),
            GitError: (error) => Effect.fail(toFailure(error)),
          }),
        );
        const patch = (yield* reads
          .diffRange(projectId, worktreeId, checkpointA.sha, checkpointB.sha)
          .pipe(Effect.mapError(readFailure))).value;
        return yield* slices.withChangeLock(
          params.id,
          Effect.gen(function* () {
            // Another open with this key answered while the checkpoint was taken: its slice.
            const existing = yield* slices.byIdempotencyKey(params.id, key);
            if (existing !== null) return yield* openReviewResult(existing, true, lastReview);
            const slice = yield* slices.create({
              changeId: params.id,
              checkpointAId: checkpointA.id,
              checkpointBId: checkpointB.id,
              diffDigest: DiffDigest.make(digestReviewPatch(patch)),
              idempotencyKey: key,
            });
            return yield* openReviewResult(slice, false, lastReview);
          }),
        );
      }).pipe(
        Effect.catchTag("ReviewChangeBusyError", (busy) =>
          Effect.fail(
            new StoreFailure({
              message: `Review did not open: another Review open on this change held its lock for ${busy.lockTimeoutSeconds} s. Nothing was opened; try again.`,
            }),
          ),
        ),
        withinCheckpointLimit("Review did not open: the request"),
      ),
    )
    .handle("reviewDiff", ({ params, query }) =>
      Effect.gen(function* () {
        yield* (yield* ProjectAccess).change(params.id);
        const context = yield* loadReviewContext(params.id, params.sliceId);
        const reads = yield* WorktreeReads;
        const { project, worktreeRow } = context;
        const canonicalPatch = (yield* reads
          .diffRange(project.id, worktreeRow.id, context.checkpointA.sha, context.checkpointB.sha)
          .pipe(Effect.mapError(readFailure))).value;
        if (digestReviewPatch(canonicalPatch) !== context.slice.diffDigest) {
          return yield* new StoreFailure({
            message: "The Review patch did not match its persisted diff digest.",
          });
        }
        const contextLines =
          query.context === undefined ? undefined : Number.parseInt(query.context, 10);
        if (
          contextLines !== undefined &&
          (!Number.isInteger(contextLines) ||
            contextLines < 0 ||
            contextLines > 100 ||
            String(contextLines) !== query.context)
        ) {
          return yield* new StoreFailure({
            message: "Review context must be a whole number from 0 to 100.",
          });
        }
        const patch =
          query.whitespace === "ignore" || contextLines !== undefined
            ? (yield* reads
                .diffRange(
                  project.id,
                  worktreeRow.id,
                  context.checkpointA.sha,
                  context.checkpointB.sha,
                  contextLines === undefined
                    ? { ignoreWhitespace: query.whitespace === "ignore" }
                    : { ignoreWhitespace: query.whitespace === "ignore", contextLines },
                )
                .pipe(Effect.mapError(readFailure))).value
            : canonicalPatch;
        const canonicalFacts = (yield* reads
          .diffFileFacts(
            project.id,
            worktreeRow.id,
            context.checkpointA.sha,
            context.checkpointB.sha,
          )
          .pipe(Effect.mapError(readFailure))).value;
        const renderedFacts =
          query.whitespace === "ignore"
            ? (yield* reads
                .diffFileFacts(
                  project.id,
                  worktreeRow.id,
                  context.checkpointA.sha,
                  context.checkpointB.sha,
                  { ignoreWhitespace: true },
                )
                .pipe(Effect.mapError(readFailure))).value
            : canonicalFacts;
        const anchorFiles = reviewDiffViews(canonicalPatch, canonicalFacts);
        const files =
          patch === canonicalPatch ? anchorFiles : reviewDiffViews(patch, renderedFacts);
        const worktreeMatches = yield* reads
          .worktreeMatchesCommit(project.id, worktreeRow.id, context.checkpointB.sha)
          .pipe(Effect.mapError(readFailure));
        // A range that starts after the base: the whole change's files it doesn't touch.
        const unchangedInRange =
          context.checkpointA.ordinal === 0
            ? undefined
            : yield* Effect.gen(function* () {
                const chain = yield* (yield* CheckpointsRepo).listForWorktree(worktreeRow.id);
                const base = chain.find((checkpoint) => checkpoint.ordinal === 0);
                if (base === undefined) return undefined;
                const whole = (yield* reads
                  .diffFileFacts(project.id, worktreeRow.id, base.sha, context.checkpointB.sha)
                  .pipe(Effect.mapError(readFailure))).value;
                const inRange = new Set(
                  canonicalFacts.flatMap((fact) => [fact.newPath, fact.oldPath]),
                );
                return whole
                  .map((fact) => fact.newPath ?? fact.oldPath ?? "")
                  .filter((path) => path !== "" && !inRange.has(path));
              });
        return new ReviewDiffView({
          change: context.change,
          slice: context.slice,
          checkpointA: context.checkpointA,
          checkpointB: context.checkpointB,
          patch,
          files,
          anchorFiles,
          worktreeChangedSinceSnapshot: !worktreeMatches.value,
          observation: observationOf(worktreeMatches.stamp),
          outsideGit: yield* outsideGitOf(reads, project.id, worktreeRow.id),
          ...(unchangedInRange === undefined ? {} : { unchangedInRange }),
        });
      }),
    )
    .handle("sliceComment", ({ params, payload }) =>
      Effect.gen(function* () {
        yield* (yield* ProjectAccess).change(params.id);
        const context = yield* loadReviewContext(params.id, params.sliceId);
        const comments = yield* ReviewCommentsRepo;
        const reads = yield* WorktreeReads;
        const user = yield* CurrentUser;
        const patch = (yield* reads
          .diffRange(
            context.project.id,
            context.worktreeRow.id,
            context.checkpointA.sha,
            context.checkpointB.sha,
          )
          .pipe(Effect.mapError(readFailure))).value;
        if (digestReviewPatch(patch) !== context.slice.diffDigest) {
          return yield* new StoreFailure({
            message: "The Review patch did not match its persisted diff digest.",
          });
        }
        const facts = (yield* reads
          .diffFileFacts(
            context.project.id,
            context.worktreeRow.id,
            context.checkpointA.sha,
            context.checkpointB.sha,
          )
          .pipe(Effect.mapError(readFailure))).value;
        const files = parseReviewDiff(patch, facts);
        const target = payload.target;
        const targetValid = reviewTargetExists(files, target);
        const body = payload.body.trim();
        if (!targetValid || body === "") {
          return yield* new StoreFailure({
            message:
              body === ""
                ? "Review comments cannot be empty."
                : "The comment anchor is not present in this Review slice.",
          });
        }
        const anchor = new ReviewCommentAnchor({
          reviewSliceId: context.slice.id,
          checkpointAId: context.checkpointA.id,
          checkpointBId: context.checkpointB.id,
          diffDigest: context.slice.diffDigest,
          oldPath: target.oldPath,
          newPath: target.newPath,
          side: target.side,
          startLine: target.startLine,
          endLine: target.endLine,
          hunkContextHash: target.hunkContextHash,
          mapping: "anchored",
        });
        return yield* comments.create({
          changeId: params.id,
          file: reviewTargetFile(target),
          line: target.startLine,
          endLine: target.endLine,
          anchor,
          authorKind: "reviewer",
          authorName: user.user.name === "" ? user.user.email : user.user.name,
          body,
          state: "open",
        });
      }),
    )
    .handle("diff", ({ params }) =>
      Effect.gen(function* () {
        yield* (yield* ProjectAccess).change(params.id);
        const changes = yield* WorktreeChangesRepo;
        const projects = yield* ProjectsRepo;
        const reads = yield* WorktreeReads;
        const capture = yield* CaptureRuntime;
        const captureSummaries = yield* CaptureSummariesRepo;
        const change = yield* changes
          .byId(params.id)
          .pipe(Effect.mapError(() => new NotFound({ id: params.id })));
        const worktrees = yield* WorktreesRepo;
        const worktreeRow = yield* worktrees
          .byId(change.worktreeId)
          .pipe(Effect.mapError(() => new NotFound({ id: change.worktreeId })));
        const project = yield* projects
          .byId(change.projectId)
          .pipe(Effect.mapError(() => new NotFound({ id: change.projectId })));
        // Summary first (ADR-0002 "Review"): the executor's posted summary for the chain head,
        // stamped `claimed` until the observed pass recomputes it on a runner; a head without
        // a summary is computed here — "compute it", never an error.
        if (capture.enabled) {
          const head = (yield* capture.chains.headOf(worktreeRow.id))?.head ?? null;
          const summaryRow = head === null ? null : yield* captureSummaries.summaryOf(head.id);
          if (head !== null && summaryRow !== null) {
            const posted = yield* capture.blobs.get(summaryRow.key).pipe(
              Effect.flatMap((bytes) =>
                decodeChangeSummaryJson(Buffer.from(bytes).toString("utf8")),
              ),
              Effect.option,
            );
            if (Option.isSome(posted)) {
              if (summaryRow.state === "claimed") {
                const jobs = yield* JobRunner;
                yield* jobs
                  .enqueue({
                    name: "summary-observe",
                    payload: { worktreeId: worktreeRow.id, captureId: head.id },
                    idempotencyKey: `summary-observe:${head.id}`,
                  })
                  .pipe(
                    Effect.ignore({ log: "Warn", message: "workbench: enqueue failed; skipped" }),
                  );
              }
              const stamp: ReadStamp = {
                source: "capture",
                captureN: head.n,
                captureId: head.id,
                seq: head.seq.toString(),
                kind: head.kind,
                partial: head.kind === "auto",
                observedAt: head.createdAt.toISOString(),
              };
              return new ChangeDiff({
                change,
                diff: posted.value.diff,
                files: posted.value.files.map((file) => new ChangedFileView(file)),
                observation: observationOf(stamp, summaryRow.state),
                outsideGit: yield* outsideGitOf(reads, project.id, worktreeRow.id),
              });
            }
          }
        }
        const diff = yield* reads
          .diffWorktree(project.id, worktreeRow.id, change.baseSha)
          .pipe(Effect.mapError(readFailure));
        const files = yield* reads
          .changedFiles(project.id, worktreeRow.id, change.baseSha)
          .pipe(Effect.mapError(readFailure));
        return new ChangeDiff({
          change,
          diff: diff.value,
          files: files.value.map((file) => new ChangedFileView(file)),
          observation: observationOf(diff.stamp),
          outsideGit: yield* outsideGitOf(reads, project.id, worktreeRow.id),
        });
      }),
    )
    .handle("read", ({ params }) =>
      Effect.gen(function* () {
        yield* (yield* ProjectAccess).change(params.id);
        const changes = yield* WorktreeChangesRepo;
        yield* changes.byId(params.id).pipe(Effect.mapError(() => new NotFound({ id: params.id })));
        // One pass at a time per change (`reviewPassKey`: a request while one is queued or
        // running is absorbed); a finished pass can be re-requested and reads the newer state.
        // It runs on the asker's own login, never the change owner's (ADR 0008).
        yield* queueReviewPass("read", params.id, (yield* CurrentUser).user.id).pipe(Effect.orDie);
        return { queued: true };
      }),
    )
    .handle("tour", ({ params }) =>
      Effect.gen(function* () {
        yield* (yield* ProjectAccess).change(params.id);
        const changes = yield* WorktreeChangesRepo;
        const tours = yield* ChangeToursRepo;
        yield* changes.byId(params.id).pipe(Effect.mapError(() => new NotFound({ id: params.id })));
        return yield* tours.byChange(params.id);
      }),
    )
    .handle("composeTour", ({ params }) =>
      Effect.gen(function* () {
        yield* (yield* ProjectAccess).change(params.id);
        const changes = yield* WorktreeChangesRepo;
        yield* changes.byId(params.id).pipe(Effect.mapError(() => new NotFound({ id: params.id })));
        // The same key review prep and landing use: one tour per change in flight.
        yield* queueReviewPass("tour", params.id, (yield* CurrentUser).user.id).pipe(Effect.orDie);
        return { queued: true };
      }),
    )
    .handle("suggest", ({ params }) =>
      Effect.gen(function* () {
        yield* (yield* ProjectAccess).change(params.id);
        const changes = yield* WorktreeChangesRepo;
        yield* changes.byId(params.id).pipe(Effect.mapError(() => new NotFound({ id: params.id })));
        // One pass at a time per change; a finished pass can be re-requested.
        yield* queueReviewPass("suggest", params.id, (yield* CurrentUser).user.id).pipe(
          Effect.orDie,
        );
        return { queued: true };
      }),
    )
    .handle("passes", ({ params }) =>
      Effect.gen(function* () {
        yield* (yield* ProjectAccess).change(params.id);
        const changes = yield* WorktreeChangesRepo;
        const passes = yield* ChangePassesRepo;
        yield* changes.byId(params.id).pipe(Effect.mapError(() => new NotFound({ id: params.id })));
        return yield* passes.listForChange(params.id);
      }),
    )
    .handle("stats", ({ params }) =>
      Effect.gen(function* () {
        yield* (yield* ProjectAccess).change(params.id);
        const changes = yield* WorktreeChangesRepo;
        const projects = yield* ProjectsRepo;
        const change = yield* changes
          .byId(params.id)
          .pipe(Effect.mapError(() => new NotFound({ id: params.id })));
        const worktrees = yield* WorktreesRepo;
        const worktreeRow = yield* worktrees
          .byId(change.worktreeId)
          .pipe(Effect.mapError(() => new NotFound({ id: change.worktreeId })));
        const project = yield* projects
          .byId(change.projectId)
          .pipe(Effect.mapError(() => new NotFound({ id: change.projectId })));
        const reads = yield* WorktreeReads;
        const files = yield* reads
          .changedFiles(project.id, worktreeRow.id, change.baseSha)
          .pipe(Effect.mapError(readFailure));
        return new ChangeStats({
          files: files.value.length,
          additions: files.value.reduce((sum, file) => sum + file.additions, 0),
          deletions: files.value.reduce((sum, file) => sum + file.deletions, 0),
          observation: observationOf(files.stamp),
        });
      }),
    )
    .handle("comments", ({ params, query }) =>
      Effect.gen(function* () {
        yield* (yield* ProjectAccess).change(params.id);
        const change = yield* (yield* WorktreeChangesRepo)
          .byId(params.id)
          .pipe(Effect.mapError(() => new NotFound({ id: params.id })));
        const sliceId = query.sliceId;
        const slice = sliceId === undefined ? null : yield* (yield* ReviewSlicesRepo).byId(sliceId);
        if (sliceId !== undefined && (slice === null || slice.changeId !== params.id)) {
          return yield* new NotFound({ id: sliceId });
        }
        return yield* reviewThreads(change, slice).pipe(Effect.mapError(readFailure));
      }),
    )
    .handle("reply", ({ params, payload }) =>
      Effect.gen(function* () {
        yield* (yield* ProjectAccess).change(params.id);
        const comments = yield* ReviewCommentsRepo;
        const user = yield* CurrentUser;
        const parent = yield* comments
          .byId(params.commentId)
          .pipe(Effect.mapError(() => new NotFound({ id: params.commentId })));
        if (parent.changeId !== params.id) {
          return yield* new NotFound({ id: params.commentId });
        }
        if (parent.parentId !== undefined && parent.parentId !== null) {
          return yield* new ReviewReplyRefused({
            reason: "reply-to-reply",
            message: "Replies are one level deep: reply to the comment instead.",
          });
        }
        if (parent.state === "draft") {
          return yield* new ReviewReplyRefused({
            reason: "draft",
            message: "This is one of Mend's drafts. Add it to your comments before replying.",
          });
        }
        const body = payload.body.trim();
        if (body === "") {
          return yield* new ReviewReplyRefused({
            reason: "empty",
            message: "A reply needs some words.",
          });
        }
        return yield* comments.createReply(parent, {
          authorName: user.user.name === "" ? user.user.email : user.user.name,
          body,
        });
      }),
    )
    .handle("commentState", ({ params, payload }) =>
      Effect.gen(function* () {
        yield* (yield* ProjectAccess).change(params.id);
        const comments = yield* ReviewCommentsRepo;
        const existing = yield* comments
          .byId(params.commentId)
          .pipe(Effect.mapError(() => new NotFound({ id: params.commentId })));
        // The comment must anchor to the change in the path — ids are not
        // interchangeable across changes.
        if (existing.changeId !== params.id) {
          return yield* Effect.fail(new NotFound({ id: params.commentId }));
        }
        yield* comments.setState(params.commentId, payload.state);
        return yield* comments
          .byId(params.commentId)
          .pipe(Effect.mapError(() => new NotFound({ id: params.commentId })));
      }),
    ),
).pipe(
  Layer.satisfiesSuccessType<HttpApiGroup.Service<"mend", "sessionChanges">>(),
  Layer.satisfiesErrorType<never>(),
);
