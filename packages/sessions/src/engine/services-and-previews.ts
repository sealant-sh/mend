import type {
  OrganizationSettingsRepo,
  SessionChannelTokensRepo,
  HotWorkspacesRepo,
  UserAgentLoginsRepo,
  AgentMemoryRepo,
  SetupRunsRepo,
  WorktreesRepo,
  UserGitAuthorRepo,
  McpServersRepo,
  DopplerRepo,
  SessionRunsRepo,
  SessionPagesRepo,
  ServiceObservationsRepo,
  ProjectsRepo,
  WorktreeChangesRepo,
  CheckpointsRepo,
  SessionHistoryRepo,
  OrganizationsRepo,
  InstanceRolesRepo,
  HarnessLayoutsRepo,
  BoatKeysRepo,
  UserDotfilesRepo,
  SkillsRepo,
  PiProfilesRepo,
  SecretFilesRepo,
  ScreensRepo,
  ImportedConversationsRepo,
  ReferencesRepo,
  ProjectMountsRepo,
  ProjectLinksRepo,
  SessionRepositoriesRepo,
  FoldersRepo,
  ProjectEnvironmentRepo,
  ProjectSecretsRepo,
  ProjectClusterBindingsRepo,
  SessionGitOpsRepo,
  MessageSettingsRepo,
  SessionNotFoundError,
  ProjectNotFoundError,
  ScreenDisplaysFullError,
} from "@mend/db";
import {
  whileAdmitted,
  SessionsRepo,
  SessionProcessesRepo,
  RemovalFencesRepo,
  ServicesRepo,
  PreviewsRepo,
  ProjectServiceRecipesRepo,
  AgentConversationRepo,
  ServiceForwardsRepo,
  type EventPublisher,
} from "@mend/db";
import {
  type SessionId,
  SealantWorkspaceId,
  SealantRunId,
  type SessionProcessId,
  type PreviewId,
  type AgentTurnId,
  type ServiceId,
} from "@mend/domain";
import {
  ServiceDeclarations,
  RecipeDigestView,
  type Session,
  serviceStartCorrelation,
  type PreviewPreparationHold,
  type PreviewPrepared,
  type PreviewPreparationNote,
  previewTurnStartId,
  type PreviewPhase,
  previewPhaseOf,
  type SetupDeclaration,
  keyAnswers,
  isWakeShell,
  type PreviewStartRequest,
  previewStartId,
  DEFAULT_SERVICE_LAUNCH,
  type Service,
  type SessionProcess,
  type PreviewStartRefusal,
} from "@mend/domain/workbench";
import type { NetworkConfig } from "@mend/network";
import type { PersonLayoutPlatform, WorkspaceRef, SealantPlatformError } from "@mend/sealant";
import { forkSealantBackground, asSealantUser, SealantClient } from "@mend/sealant";
import type {
  DeploymentConfig,
  SourcePolicy,
  MendKeys,
  AgentBridge,
  DotfilesStore,
  SecretCipher,
} from "@mend/store";
import {
  Effect,
  Exit,
  Cause,
  Option,
  Result,
  Deferred,
  Duration,
  Scope,
  Clock,
  Context,
  Layer,
} from "effect";

import type { AccessPolicyStore, AccessPolicies } from "../access-policy.ts";
import type { CaptureRuntime, CaptureDrainPolicy } from "../capture-runtime.ts";
import type { DotfilesCloner, DotfilesResolveError } from "../dotfiles.ts";
import { portTarget, forwardStartupAction, ForwardAdapter } from "../forward.ts";
import type { HarnessLayoutConfig } from "../harness-layout-steps.ts";
import {
  type HarnessStateIOError,
  type HarnessStateCommandError,
  type HarnessStateNotFoundError,
  type HarnessStateInvalidError,
} from "../harness-state.ts";
import type { WorkspaceHostUserNamespaces } from "../host-user-namespaces.ts";
import { ProtocolHost } from "../protocol-host.ts";
import { recipeDigestsOf } from "../recipe-digest.ts";
import { sameLaunch, type RecipePlan, type PlanSetup } from "../recipe-plan.ts";
import { resolveDeclarations, type RecipeFileError } from "../recipes.ts";
import type { ResourceRuntime } from "../resources/runtime.ts";
import type { ResourceStatusReads } from "../resources/status-reads.ts";
import { type ScreenNeedsPersonError } from "../screen-process.ts";
import type { ServiceHost } from "../service-host.ts";
import type { PreviewUrls } from "../service-launch.ts";
import { type DependencyAddress } from "../service-launch.ts";
import type { SessionRepository } from "../session-repository.ts";
import type { SessionSocketHost } from "../session-socket.ts";
import { WorkspaceCaller } from "../workspace-caller.ts";
import type { WorkspaceGitHooks } from "../workspace-git-hooks.ts";
import type { WorktreeReads } from "../worktree-reads.ts";
import { workspaceMissing } from "./capture.ts";
import { DrainRegistry } from "./capture/drain-registry.ts";
import { LaunchRegistry } from "./capture/launch-registry.ts";
import { SessionGates } from "./capture/session-gates.ts";
import { Conversations } from "./conversations.ts";
import { ProcessWatch } from "./drains/process-watch.ts";
import { SessionReconciles } from "./drains/session-reconciles.ts";
import {
  LegacyBenchReadOnlyError,
  ShellProcessNotFoundError,
  ShellLabelError,
  PreviewStartRefused,
  PreviewStartDeclined,
  SessionNotLiveError,
  ServiceStartError,
  type SessionLaunchSetupError,
} from "./errors.ts";
import { ExecutorLayouts } from "./executors/layouts.ts";
import { ServiceLifecycles } from "./executors/service-lifecycles.ts";
import { ExecutorWiring } from "./executors/wiring.ts";
import { SessionLaunches } from "./launches.ts";
import { interactiveShellArgv } from "./launches/launch-plan.ts";
import { SessionPrincipals } from "./principals.ts";
import { WorkspaceProvisioning } from "./provisioning.ts";
import { WorkspaceRetiringError, type EngineRefusal } from "./refusals.ts";
import { PLAN_REFUSAL_WORDS, WORKSPACE_STOP, planKey } from "./service-starts.ts";
import { ServiceAttempts } from "./service-starts/service-attempts.ts";
import { ServiceDependencies } from "./service-starts/service-dependencies.ts";
import { ServicePlanRuns } from "./service-starts/service-plan-runs.ts";
import { ServiceStops } from "./service-starts/service-stops.ts";
import type { SessionScopeRegistry } from "./session-scope-registry.ts";
import { SessionWords } from "./session-words.ts";
import {
  isLegacyBench,
  type ServicePlan,
  type PlanEnd,
  type PlanFailure,
  type PlanFollower,
} from "./workspace-services.ts";
import { ProcessExits } from "./workspace-services/process-exits.ts";
import { ServicePlanRegistry } from "./workspace-services/service-plan-registry.ts";
import { ServiceRecipes } from "./workspace-services/service-recipes.ts";
import { ServiceRecords } from "./workspace-services/service-records.ts";
import { TerminalTurns } from "./workspace-services/terminal-turns.ts";

const firstPhaseOf = (gated: {
  readonly steps: ReadonlyArray<unknown>;
  readonly setup: PlanSetup;
}): PreviewPhase =>
  gated.setup._tag === "Declared" ? "setup" : gated.steps.length > 1 ? "depends" : "service";

/**
 * Its follower gave up (the preparation lost its claim): the plan starts nothing more and ends the
 * setup step it runs. What already runs, a dependency included, keeps running. A plan another
 * caller follows by now, or one that ended, is left as it is.
 */
const abandonPlan = (plan: ServicePlan, follower: PlanFollower) =>
  Effect.sync(() => {
    if (plan.follower !== follower || Deferred.isDoneUnsafe(plan.done)) return;
    plan.refused = "claim-lost";
    plan.stopped = true;
    Deferred.doneUnsafe(plan.stopping, Effect.void);
  });

/** An attempt's recorded dependencies at their addresses, looked up for a replay of it. */
interface AttemptDependencies {
  readonly attemptId: SessionProcessId;
  readonly addresses: ReadonlyArray<DependencyAddress>;
}

const PREVIEW_REFUSAL_DETAIL_CHARS = 500;

const previewRefused = (reason: PreviewStartRefusal, detail?: string) =>
  new PreviewStartRefused({
    reason,
    ...(detail === undefined ? {} : { detail: detail.slice(0, PREVIEW_REFUSAL_DETAIL_CHARS) }),
  });

const PREVIEW_JOIN_POLL_MS = 250;

type PreviewStartStep =
  | { readonly _tag: "Preparation" }
  | { readonly _tag: "Join"; readonly attemptId: SessionProcessId }
  | {
      readonly _tag: "Start";
      readonly serviceId: ServiceId;
      readonly source: SessionProcess;
      readonly correlation: string;
    };

const joinStep = (attemptId: SessionProcessId): PreviewStartStep => ({ _tag: "Join", attemptId });

const awaitPreviewRecipe = (plan: ServicePlan) =>
  Effect.gen(function* () {
    const ended = yield* Deferred.await(plan.done).pipe(
      Effect.mapError(
        (error) =>
          new PreviewStartRefused({
            reason: "command-failed",
            detail: error.message,
            ...(error instanceof ServiceStartError && error.resourceStopped !== undefined
              ? { resourceStopped: error.resourceStopped }
              : {}),
          }),
      ),
    );
    if (ended.outcome._tag !== "Ready" || ended.view.service.currentAttemptId === null)
      return yield* previewRefused("command-failed");
    return ended.view.service.currentAttemptId;
  });

/** What the service yields itself, its sibling services included. */
type ServicesAndPreviewsRequirementsNoDeps =
  | SealantClient
  | WorkspaceCaller
  | AgentConversationRepo
  | ProtocolHost
  | SessionsRepo
  | SessionProcessesRepo
  | ServicesRepo
  | ServiceForwardsRepo
  | PreviewsRepo
  | ForwardAdapter
  | RemovalFencesRepo
  | ProjectServiceRecipesRepo
  | SessionPrincipals
  | SessionWords
  | SessionGates
  | LaunchRegistry
  | DrainRegistry
  | ExecutorLayouts
  | ExecutorWiring
  | ServiceLifecycles
  | WorkspaceProvisioning
  | ServiceRecipes
  | ProcessExits
  | ServiceRecords
  | TerminalTurns
  | ServicePlanRegistry
  | SessionReconciles
  | ProcessWatch
  | ServicePlanRuns
  | ServiceDependencies
  | ServiceStops
  | ServiceAttempts
  | SessionLaunches
  | Conversations;
/** The infrastructure the composition root provides. */
type ServicesAndPreviewsRequirements =
  | EventPublisher
  | SealantClient
  | WorkspaceCaller
  | AgentConversationRepo
  | ProtocolHost
  | SessionsRepo
  | SessionProcessesRepo
  | ServicesRepo
  | ServiceForwardsRepo
  | PreviewsRepo
  | ForwardAdapter
  | RemovalFencesRepo
  | ProjectServiceRecipesRepo
  | SessionScopeRegistry
  | DeploymentConfig
  | OrganizationSettingsRepo
  | CaptureRuntime
  | NetworkConfig
  | ResourceRuntime
  | CaptureDrainPolicy
  | SessionChannelTokensRepo
  | HotWorkspacesRepo
  | UserAgentLoginsRepo
  | AgentMemoryRepo
  | SetupRunsRepo
  | WorktreesRepo
  | SessionRepository
  | UserGitAuthorRepo
  | McpServersRepo
  | DopplerRepo
  | SessionRunsRepo
  | SessionPagesRepo
  | ServiceObservationsRepo
  | ServiceHost
  | ProjectsRepo
  | WorktreeChangesRepo
  | WorktreeReads
  | CheckpointsRepo
  | SessionHistoryRepo
  | OrganizationsRepo
  | SourcePolicy
  | InstanceRolesRepo
  | MendKeys
  | AgentBridge
  | HarnessLayoutsRepo
  | HarnessLayoutConfig
  | PersonLayoutPlatform
  | ResourceStatusReads
  | BoatKeysRepo
  | UserDotfilesRepo
  | DotfilesStore
  | DotfilesCloner
  | SkillsRepo
  | PiProfilesRepo
  | SecretFilesRepo
  | ScreensRepo
  | ImportedConversationsRepo
  | ReferencesRepo
  | ProjectMountsRepo
  | ProjectLinksRepo
  | SessionRepositoriesRepo
  | FoldersRepo
  | AccessPolicyStore
  | ProjectEnvironmentRepo
  | ProjectSecretsRepo
  | ProjectClusterBindingsRepo
  | SecretCipher
  | PreviewUrls
  | WorkspaceGitHooks
  | SessionSocketHost
  | WorkspaceHostUserNamespaces
  | AccessPolicies
  | SessionGitOpsRepo
  | MessageSettingsRepo;
const build = Effect.gen(function* () {
  // Capture the layer's clock for synchronous protocol callbacks as well as engine effects.
  // Epoch milliseconds remain comparable with persisted records and platform timestamps.
  const clock = yield* Clock.Clock;

  const scope = yield* Effect.scope;

  const sealant = yield* SealantClient;

  // Whose platform identity a call about a workspace runs as (`workspace-caller.ts`): the
  // engine tells it when a creator is recorded, and asks it before restoring a process.
  const workspaceCaller = yield* WorkspaceCaller;

  const conversations = yield* AgentConversationRepo;

  const protocolHost = yield* ProtocolHost;

  const sessions = yield* SessionsRepo;

  const processes = yield* SessionProcessesRepo;

  const services = yield* ServicesRepo;

  const serviceForwards = yield* ServiceForwardsRepo;

  const previews = yield* PreviewsRepo;

  const forwardAdapter = yield* ForwardAdapter;

  const removalFences = yield* RemovalFencesRepo;

  const projectRecipes = yield* ProjectServiceRecipesRepo;
  const { capture } = yield* SessionPrincipals;
  const { resourceEnvOf } = yield* SessionWords;
  const { launchGate } = yield* SessionGates;
  const { creatingExecutors } = yield* LaunchRegistry;
  const { drains } = yield* DrainRegistry;
  const { retirementRefusalFor, turnsBeingQueued } = yield* ExecutorLayouts;
  const { renewWorkspaceLease, setupRunner } = yield* ExecutorWiring;
  const { withServiceLifecycle, recordStop } = yield* ServiceLifecycles;
  const { workspaceForSupportingProcess, startAsPerson } = yield* WorkspaceProvisioning;
  const { declarationsOf, mendTomlOf, recipePlanFrom, worktreeCopyOf, recipePlanOf } =
    yield* ServiceRecipes;
  const { closeProcessPty, notStopped, markProcessExited } = yield* ProcessExits;
  const { liveServiceNamed, bindServiceForward, recordReadiness } = yield* ServiceRecords;
  const { terminalClients, terminalClosedAt, returnsPending, terminalTypedAt } =
    yield* TerminalTurns;
  const { servicePlans } = yield* ServicePlanRegistry;
  const { reconcileSession } = yield* SessionReconciles;
  const { watchProcess, screenProcess } = yield* ProcessWatch;
  const { runServiceRecipe, beginRecipePlan } = yield* ServicePlanRuns;
  const { attemptDependencyAddressesOf } = yield* ServiceDependencies;
  const { stopService, stopServiceUnlocked } = yield* ServiceStops;
  const { openServiceAttemptAsOwner, awaitServicePort } = yield* ServiceAttempts;
  const { returnLater, ownedByProcess, oneLaunch } = yield* SessionLaunches;
  const { wakeWorkspace } = yield* Conversations;

  const serviceDeclarations = Effect.fnUntraced(function* (sessionId: SessionId) {
    const session = yield* sessions.byId(sessionId);
    const declared = yield* declarationsOf(session);
    const digests = recipeDigestsOf(declared);
    return new ServiceDeclarations({
      ...declared,
      digests: declared.recipes.flatMap((recipe) => {
        const digest = digests.get(recipe.name);
        if (recipe.shadowedBy !== null || recipe.command === null || digest === undefined) {
          return [];
        }
        return [new RecipeDigestView({ name: recipe.name, digest })];
      }),
    });
  });

  const openShellBody = Effect.fn("SessionEngine.openShell")(function* (
    sessionId: SessionId,
    openedBy?: string,
  ) {
    const session = yield* sessions.byId(sessionId);
    if (isLegacyBench(session)) {
      return yield* new LegacyBenchReadOnlyError({ sessionId });
    }
    const workspace = yield* workspaceForSupportingProcess(session);
    // Nothing new starts in an executor being replaced; a shell is the launcher's or nobody's
    // while it is marked (docs/adr/0016, decision 14).
    const retired = yield* retirementRefusalFor(
      SealantWorkspaceId.make(workspace.id),
      openedBy ?? session.ownerUserId,
    );
    if (retired !== null) {
      return yield* new WorkspaceRetiringError({ message: retired });
    }
    const existing = yield* processes.listForSession(sessionId);
    const shellNumber =
      existing.reduce((largest, process) => {
        if (process.kind !== "shell" || process.label === null) return largest;
        const match = /^shell (\d+)$/.exec(process.label);
        const value = match?.[1] === undefined ? 0 : Number(match[1]);
        return Number.isSafeInteger(value) ? Math.max(largest, value) : largest;
      }, 0) + 1;
    // The image stamped at launch names the login shell this tab should run.
    const shellArgv = interactiveShellArgv(session.workspaceImage);
    // A shell runs as the person who opened it (docs/adr/0016, decision 1).
    const startAs = yield* startAsPerson(
      session,
      workspace,
      Effect.succeed(openedBy ?? session.ownerUserId),
      "shell",
    );
    const resourceEnv = yield* resourceEnvOf(session, workspace, openedBy ?? null, false);
    const shellEnv = { ...resourceEnv, ...startAs?.env };
    const pty = yield* sealant.openSession(workspace.id, shellArgv, {
      ...(startAs === null ? {} : { user: startAs.user }),
      ...(Object.keys(shellEnv).length === 0 ? {} : { env: shellEnv }),
    });
    const shellWorkspaceId = session.sealantWorkspaceId ?? SealantWorkspaceId.make(workspace.id);
    const shellProcess = yield* processes
      .create({
        sessionId,
        sealantWorkspaceId: shellWorkspaceId,
        sealantSessionId: pty.id,
        sealantRunId: SealantRunId.make(pty.runId),
        kind: "shell",
        label: `shell ${shellNumber}`,
        argv: shellArgv,
        // Recorded as an agent's is (docs/adr/0016, decision 1): the person it runs as.
        runsAs: startAs === null ? null : (openedBy ?? session.ownerUserId),
      })
      .pipe(
        Effect.onError(() =>
          closeProcessPty(shellWorkspaceId, pty.id).pipe(
            Effect.ignore({
              log: "Debug",
              message: "session engine: close process pty failed; skipped",
            }),
          ),
        ),
      );
    yield* renewWorkspaceLease(sessionId, shellProcess.sealantWorkspaceId);
    // A shell rejoining a settled session's retained workspace makes it idle again.
    yield* reconcileSession(sessionId, { sweep: false });
    yield* forkSealantBackground(watchProcess(shellProcess), scope);
    return shellProcess;
  });

  // A shell opens on the platform before its row exists: admitted first (0166), so a removal
  // that marks the session's worktree meanwhile reads it as starting.
  const openShell: typeof openShellBody = (sessionId, openedBy) =>
    whileAdmitted(removalFences, sessionId, openShellBody(sessionId, openedBy));

  const renameShell = Effect.fnUntraced(function* (
    processId: SessionProcessId,
    requestedLabel: string,
  ) {
    const shell = yield* processes.byId(processId);
    if (shell === null || shell.kind !== "shell" || shell.exitedAt !== null) {
      return yield* new ShellProcessNotFoundError({ processId });
    }
    const label = requestedLabel.trim();
    if (label.length === 0 || label.length > 64) {
      return yield* new ShellLabelError({
        processId,
        message: "A shell label must contain between 1 and 64 characters.",
      });
    }
    const siblings = yield* processes.listForSession(shell.sessionId);
    if (
      siblings.some(
        (process) =>
          process.id !== processId &&
          process.kind === "shell" &&
          process.exitedAt === null &&
          process.label === label,
      )
    ) {
      return yield* new ShellLabelError({
        processId,
        message: `A live shell named "${label}" already exists in this session.`,
      });
    }
    yield* processes.setLabel(processId, label);
    return (yield* processes.byId(processId)) ?? shell;
  });

  const wakeScreen = Effect.fn("SessionEngine.wakeScreen")(function* (sessionId: SessionId) {
    yield* wakeWorkspace(sessionId, { reason: "screen" });
    yield* screenProcess.start(sessionId);
  });

  const runsLaunch = Effect.fnUntraced(function* (
    live: NonNullable<Effect.Success<ReturnType<typeof liveServiceNamed>>>,
    launch: Parameters<typeof sameLaunch>[1],
  ) {
    if (live.attempt === null) return false;
    const recorded = yield* processes.launchOf(live.attempt.id);
    return recorded !== null && sameLaunch({ ...recorded, argv: live.attempt.argv }, launch);
  });

  const restartReplacedServices = Effect.fnUntraced(function* (
    holder: Session,
    names: ReadonlyArray<string>,
  ) {
    if (holder.purpose === "setup") return;
    for (const name of names) {
      const service = yield* services.byName(holder.id, name);
      const runsAs = service === null ? null : yield* services.startedByOf(service.id);
      yield* runServiceRecipe(holder.id, name, { kind: "system", runsAs }, null).pipe(
        Effect.catch((error) =>
          Effect.logInfo(
            "session engine: a .mend/mend.toml Service was not started again after the replacement",
          ).pipe(Effect.annotateLogs({ sessionId: holder.id, service: name, why: error.message })),
        ),
      );
    }
  });

  const previewNow = Effect.fnUntraced(function* (
    session: Session,
    name: string,
    previewId: PreviewId | null,
  ) {
    // Admission observes attempts, not the preparation's own gateway hold.
    const view = previewId === null ? null : yield* previews.resolveById(previewId);
    if (view?.binding._tag === "Bound") {
      return { _tag: "Running" } as const;
    }
    const control = previewId === null ? null : yield* previews.controlOf(previewId);
    if (control?._tag === "Stopped") return { _tag: "Stopped" } as const;
    const snapshot =
      previewId === null ? null : yield* previews.gatewaySnapshot(previewId).pipe(Effect.orDie);
    const sourceId =
      snapshot?.resolution._tag === "Dormant"
        ? snapshot.resolution.source.serviceId
        : ((yield* services.byName(session.id, name))?.id ?? null);
    return {
      _tag: "Free",
      startedBy: sourceId === null ? null : yield* services.startedByOf(sourceId),
    } as const;
  });

  const staleRecipeService = Effect.fnUntraced(function* (
    previewId: PreviewId | null,
    recipePlan: Extract<RecipePlan, { readonly _tag: "Planned" }>,
  ) {
    const launch = recipePlan.steps.at(-1)?.launch ?? null;
    if (launch === null) return null;
    const view = previewId === null ? null : yield* previews.resolveById(previewId);
    if (view?.binding._tag !== "Bound") return null;
    const service = yield* services.byId(view.binding.serviceId);
    if (service === null) return null;
    const live = { service, attempt: yield* processes.byId(view.binding.attemptId) };
    if (
      live.attempt === null ||
      (live.service.declarationSource !== "recipe-file" &&
        live.service.declarationSource !== "recipe-project")
    ) {
      return null;
    }
    return (yield* runsLaunch(live, launch)) ? null : live.service;
  });

  const workspaceLive = (session: Session) =>
    workspaceForSupportingProcess(session).pipe(
      Effect.as(true),
      Effect.catchTag("SessionNotLiveError", () => Effect.succeed(false)),
    );

  const startedUnder = Effect.fnUntraced(function* (
    session: Session,
    name: string,
    startId: string,
  ) {
    const service = yield* services.byName(session.id, name);
    if (service === null) return false;
    const earlier = yield* processes.byLaunchCorrelation(
      serviceStartCorrelation(service.id, startId),
    );
    return earlier !== null;
  });

  const previewStartOutcome = Effect.fnUntraced(function* (
    session: Session,
    name: string,
    previewId: PreviewId | null,
    plan: ServicePlan,
    ended: Exit.Exit<PlanEnd, PlanFailure>,
  ) {
    const stopped = { _tag: "Stopped", service: name, previewId } as const;
    if (Exit.isSuccess(ended)) {
      return ended.value.outcome._tag === "Ended"
        ? stopped
        : ({ _tag: "Started", service: name, previewId, note: null } as const);
    }
    switch (plan.refused) {
      case "stopped":
        return stopped;
      case "taken":
      case "claim-lost":
        return {
          _tag: "Skipped",
          why: PLAN_REFUSAL_WORDS[plan.refused],
        } as const;
      case null:
        break;
    }
    const failure = Cause.findErrorOption(ended.cause);
    if (Option.isSome(failure) && failure.value._tag === "SessionNotFoundError") {
      return yield* failure.value;
    }
    if (plan.stopped) return stopped;
    if (previewId !== null && (yield* previews.controlOf(previewId))._tag === "Stopped") {
      return stopped;
    }
    if (!(yield* workspaceLive(session))) return { _tag: "SessionEnded" } as const;
    return {
      _tag: "Refused",
      service: name,
      previewId,
      reason: Option.isSome(failure)
        ? failure.value.message
        : Cause.hasInterruptsOnly(ended.cause)
          ? "the start was interrupted before it ended"
          : "the start failed unexpectedly",
    } as const;
  });

  const preparePreview = Effect.fnUntraced(function* (
    sessionId: SessionId,
    turnId: AgentTurnId,
    hold: PreviewPreparationHold,
  ) {
    const session = yield* sessions.byId(sessionId);
    if (session.purpose === "setup") {
      return {
        _tag: "Skipped",
        why: "setup sessions write instructions; nothing starts",
      } satisfies PreviewPrepared;
    }
    if (!(yield* workspaceLive(session))) {
      return { _tag: "SessionEnded" } satisfies PreviewPrepared;
    }
    const read = yield* mendTomlOf(session).pipe(
      Effect.map((file) => ({ _tag: "Read", file }) as const),
      Effect.catchTags({
        SessionNotLiveError: () => Effect.succeed({ _tag: "NotLive" } as const),
        RecipeFileError: (error) =>
          Effect.succeed({ _tag: "Unreadable", reason: error.message } as const),
      }),
    );
    if (read._tag === "NotLive") return { _tag: "SessionEnded" } satisfies PreviewPrepared;
    if (read._tag === "Unreadable") {
      return {
        _tag: "Refused",
        service: null,
        previewId: null,
        reason: read.reason,
      } satisfies PreviewPrepared;
    }
    const name = read.file.preview;
    if (name === null) return { _tag: "NoPreview" } satisfies PreviewPrepared;
    const previewId = yield* previews
      .ensureNamed(session.worktreeId, name)
      .pipe(Effect.catchTag("WorktreeNotFoundError", () => Effect.succeed(null)));
    const seen = yield* withServiceLifecycle(previewNow(session, name, previewId));
    if (seen._tag === "Stopped") {
      return { _tag: "Stopped", service: name, previewId } satisfies PreviewPrepared;
    }
    const planned = yield* recipePlanFrom(session, read.file, name).pipe(Effect.result);
    const changedService =
      seen._tag === "Running" && Result.isSuccess(planned)
        ? yield* withServiceLifecycle(staleRecipeService(previewId, planned.success.recipePlan))
        : null;
    if (seen._tag === "Running" && changedService === null) {
      const declared = resolveDeclarations(
        read.file,
        yield* projectRecipes.listForProject(session.projectId),
      );
      const note: PreviewPreparationNote | null =
        declared.setup !== null && (yield* runningSetupInputsChanged(session, declared.setup))
          ? "setup-inputs-changed"
          : null;
      return { _tag: "Running", service: name, previewId, note } satisfies PreviewPrepared;
    }
    if (Result.isFailure(planned)) {
      return {
        _tag: "Refused",
        service: name,
        previewId,
        reason: planned.failure.message,
      } satisfies PreviewPrepared;
    }
    const startSession =
      changedService === null ? session : yield* sessions.byId(changedService.sessionId);
    const startId = previewTurnStartId(turnId);
    if (yield* startedUnder(startSession, name, startId)) {
      return {
        _tag: "Started",
        service: name,
        previewId,
        note: null,
      } satisfies PreviewPrepared;
    }
    const runsAs =
      (yield* conversations.byTurnId(turnId))?.author ??
      (changedService !== null
        ? yield* services.startedByOf(changedService.id)
        : seen._tag === "Free"
          ? seen.startedBy
          : null);
    let phase = firstPhaseOf(planned.success.recipePlan);
    const starting = (at: PreviewPhase) =>
      ({ _tag: "Starting", service: name, previewId, phase: at, note: null }) as const;
    if (!(yield* hold.report(starting(phase)))) {
      return {
        _tag: "Skipped",
        why: `another start of ${name} holds the preview`,
      } satisfies PreviewPrepared;
    }
    const follower: PlanFollower = {
      progress: (progress) =>
        Effect.suspend(() => {
          const next = previewPhaseOf(progress);
          if (next === null || next === phase) return Effect.void;
          phase = next;
          return Effect.asVoid(hold.report(starting(next)));
        }),
      admit: Effect.gen(function* () {
        if (!(yield* hold.holds)) return "claim-lost";
        const now = yield* previewNow(session, name, previewId);
        return now._tag === "Stopped" ? "stopped" : now._tag === "Running" ? "taken" : null;
      }),
    };
    if (changedService !== null) {
      yield* stopService(changedService.id, WORKSPACE_STOP).pipe(
        Effect.catchTag("ServiceNotFoundError", () => Effect.void),
      );
    }
    const begun = yield* beginRecipePlan(
      startSession,
      name,
      { kind: "system", runsAs },
      startId,
      planned.success,
      false,
      follower,
    ).pipe(Effect.result);
    if (Result.isFailure(begun)) {
      return {
        _tag: "Refused",
        service: name,
        previewId,
        reason: begun.failure.message,
      } satisfies PreviewPrepared;
    }
    const plan = begun.success;
    const ended = yield* Deferred.await(plan.done).pipe(
      Effect.onInterrupt(() => abandonPlan(plan, follower)),
      Effect.exit,
    );
    return yield* previewStartOutcome(session, name, previewId, plan, ended);
  });

  const runningSetupInputsChanged = Effect.fnUntraced(
    function* (session: Session, setup: SetupDeclaration) {
      const copy = yield* worktreeCopyOf(session);
      const workspace =
        copy._tag === "Workspace" ? copy.workspace : yield* workspaceForSupportingProcess(session);
      return yield* setupRunner.inputsChanged({
        setup,
        worktreeId: session.worktreeId,
        copy,
        workspace,
        person: null,
      });
    },
    Effect.catch(() => Effect.succeed(false)),
  );

  /**
   * One of the owner's terminals open on a terminal agent, for as long as the scope lasts
   * (the terminal route's socket). The last one to close starts the grace.
   */
  const terminalClient = (processId: SessionProcessId) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        terminalClients.set(processId, (terminalClients.get(processId) ?? 0) + 1);
        terminalClosedAt.delete(processId);
        returnsPending.delete(processId);
      }),
      () =>
        Effect.suspend(() => {
          const left = (terminalClients.get(processId) ?? 1) - 1;
          if (left > 0) {
            terminalClients.set(processId, left);
            return Effect.void;
          }
          terminalClients.delete(processId);
          terminalClosedAt.set(processId, clock.currentTimeMillisUnsafe());
          return Effect.asVoid(returnLater(processId));
        }),
    );

  const personTyped = Effect.fnUntraced(function* (processId: SessionProcessId, typedAt: Date) {
    // A line typed and not sent holds a message from the composer (SLNT-1235).
    const before = terminalTypedAt.get(processId);
    if (before === undefined || before.getTime() < typedAt.getTime())
      terminalTypedAt.set(processId, typedAt);
    const process = yield* processes.byId(processId);
    if (process === null || process.kind !== "agent-pty" || !keyAnswers(process.waiting, typedAt)) {
      return false;
    }
    if (!(yield* processes.setWaiting(process.id, process.sessionId, process.waiting, null))) {
      return false;
    }
    yield* reconcileSession(process.sessionId, { sweep: false }).pipe(Effect.orDie);
    return true;
  });

  const stopIdlePreview = (
    previewId: PreviewId,
    attemptId: SessionProcessId,
    idleMs: number,
    beforeStop: Effect.Effect<void>,
  ) =>
    ownedByProcess(attemptId)(
      withServiceLifecycle(
        Effect.gen(function* () {
          const read = yield* previews.gatewaySnapshot(previewId).pipe(Effect.orDie);
          if (read?.resolution._tag !== "Bound" || read.resolution.attempt.attemptId !== attemptId)
            return false;
          if ((yield* previews.controlOf(previewId))._tag === "Stopped") return false;
          const attempt = yield* processes.byId(attemptId);
          if (attempt === null || attempt.exitedAt !== null) return false;
          const activity = yield* previews.activityOf(previewId);
          const now = clock.currentTimeMillisUnsafe();
          if (
            now - Math.max(attempt.createdAt.getTime(), activity?.lastAdmittedAt?.getTime() ?? 0) <
            idleMs
          )
            return false;
          const service = yield* services.byId(read.resolution.attempt.serviceId);
          if (service === null) return false;
          const session = yield* sessions
            .byId(service.sessionId)
            .pipe(Effect.catchTag("SessionNotFoundError", () => Effect.succeed(null)));
          if (session === null) return false;
          for (const member of yield* sessions.listForWorktree(session.worktreeId)) {
            if (member.captureDrain !== null) return false;
            if (
              launchGate.underWay(member.id) ||
              creatingExecutors.has(member.id) ||
              (turnsBeingQueued.get(member.id) ?? 0) > 0
            )
              return false;
            if ((yield* conversations.openTurns(member.id)).length > 0) return false;
          }
          for (const live of yield* processes.listLiveForWorkspace(attempt.sealantWorkspaceId)) {
            if (live.kind === "service" || isWakeShell(live)) continue;
            if (live.kind !== "agent-protocol") return false;
            if (!(yield* protocolHost.quiescence(live.id))?.quiescent) return false;
          }
          if (drains.has(attempt.sealantWorkspaceId)) return false;
          if (
            [...servicePlans.values()].some(
              (plan) => plan.sessionId === session.id && plan.progress.state === "running",
            )
          )
            return false;
          yield* beforeStop;
          yield* recordStop(service.id, { kind: "system", reason: "idle" });
          yield* stopServiceUnlocked(service.id);
          if ((yield* processes.byId(attemptId))?.exitedAt == null) return false;
          const aliases = yield* previews.previewsOfService(service.id);
          for (const id of new Set([previewId, ...aliases])) {
            yield* previews.recordIdleStop(
              id,
              attemptId,
              Math.ceil(idleMs / 60_000),
              new Date(now),
            );
          }
          return true;
        }),
      ),
    ).pipe(
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.interrupt
          : Effect.logWarning("preview: idle stop could not complete").pipe(
              Effect.annotateLogs({ previewId, cause: Cause.pretty(cause) }),
              Effect.as(false),
            ),
      ),
    );

  const previewLaunches = new Map<
    string,
    Deferred.Deferred<SessionProcessId, PreviewStartRefused | PreviewStartDeclined>
  >();

  const previewRemainingMs = (deadline: number) =>
    Math.max(0, deadline - clock.currentTimeMillisUnsafe());

  const joinPreviewAttempt = Effect.fnUntraced(function* (
    attemptId: SessionProcessId,
    deadline: number,
  ) {
    for (;;) {
      const attempt = yield* processes.byId(attemptId);
      if (attempt === null || attempt.exitedAt !== null) {
        return yield* previewRefused("command-failed", "the attempt ended before it answered");
      }
      if (attempt.status !== "starting") return attempt.id;
      const left = previewRemainingMs(deadline);
      if (left === 0) return yield* previewRefused("start-expired");
      yield* Effect.sleep(Duration.millis(Math.min(PREVIEW_JOIN_POLL_MS, left)));
    }
  });

  const previewStartStep = Effect.fnUntraced(function* (request: PreviewStartRequest) {
    const snapshot = yield* previews.gatewaySnapshot(request.previewId).pipe(Effect.orDie);
    if (snapshot === null || snapshot.preview.state !== "kept") {
      return yield* previewRefused("preview-gone");
    }
    const resolution = snapshot.resolution;
    if (resolution._tag === "Stopped") return yield* previewRefused("stopped");
    if (resolution._tag !== "Refused" && resolution.revision !== request.revision) {
      return yield* previewRefused("control-changed");
    }
    if (resolution._tag === "Starting" && resolution.attemptId === null) {
      return { _tag: "Preparation" } satisfies PreviewStartStep;
    }
    const source = yield* processes.byId(request.sourceAttemptId);
    if (source === null || source.serviceId === null) {
      return yield* previewRefused("preview-gone", "the source attempt is not recorded");
    }
    const correlation = serviceStartCorrelation(source.serviceId, previewStartId(request));
    const earlier = yield* processes.byLaunchCorrelation(correlation);
    if (earlier !== null) {
      if (earlier.exitedAt === null) {
        // No recorded handle: a crash between its row and its handle, not known to run or not.
        return earlier.sealantSessionId === null
          ? yield* previewRefused("start-unconfirmed")
          : joinStep(earlier.id);
      }
      // One that answered and then ended is the newer source: this request's is stale.
      return yield* (yield* processes.reached(earlier.id))
        ? previewRefused("control-changed")
        : previewRefused("command-failed", "an earlier start of this intent never answered");
    }
    switch (resolution._tag) {
      case "Bound":
        return joinStep(resolution.attempt.attemptId);
      case "Starting":
        return resolution.attemptId === null
          ? yield* previewRefused("start-expired")
          : joinStep(resolution.attemptId);
      case "Dormant":
        if (resolution.source.sourceAttemptId !== request.sourceAttemptId) {
          return yield* previewRefused("control-changed");
        }
        return {
          _tag: "Start",
          serviceId: source.serviceId,
          source,
          correlation,
        } satisfies PreviewStartStep;
      case "Refused":
        return yield* previewRefused("preview-gone", resolution.reason);
    }
  });

  // Capture wakes share the screen's workspace resume. Live executors work
  // with a paused lease too; co-located worktrees keep their restart path.
  const workspaceForPreview = (session: Session, starter: string | null) =>
    workspaceForSupportingProcess(session).pipe(
      Effect.catchTag("SealantPlatformError", (error) =>
        Effect.fail(
          workspaceMissing(error) ? new SessionNotLiveError({ sessionId: session.id }) : error,
        ),
      ),
      Effect.catchTag("SessionNotLiveError", () =>
        Effect.gen(function* () {
          if (capture !== null) {
            if (starter === null) return yield* previewRefused("starter-no-standing");
            if (session.sealantWorkspaceId !== null) {
              yield* workspaceCaller.mayAct(session.sealantWorkspaceId).pipe(
                asSealantUser(starter),
                Effect.mapError(() => previewRefused("starter-no-standing")),
              );
              const retired = yield* retirementRefusalFor(session.sealantWorkspaceId, starter);
              if (retired !== null) return yield* previewRefused("workspace-retiring", retired);
            }
            return yield* oneLaunch(session.id)(
              wakeWorkspace(session.id, { reason: "preview", runsAs: starter }),
            ).pipe(Effect.flatMap(workspaceForSupportingProcess));
          }
          if (session.sealantWorkspaceId === null)
            return yield* previewRefused("workspace-not-live");
          const workspaceId = session.sealantWorkspaceId;
          const status = yield* sealant.workspaceStatus(workspaceId);
          yield* workspaceCaller.mayAct(workspaceId).pipe(
            asSealantUser(starter),
            Effect.mapError(() => previewRefused("starter-no-standing")),
          );
          const retired = yield* retirementRefusalFor(workspaceId, starter);
          if (retired !== null) return yield* previewRefused("workspace-retiring", retired);
          if (status !== "stopped") return yield* previewRefused("workspace-not-live");
          const workspace: WorkspaceRef = { id: workspaceId };
          return yield* sealant.restartWorkspace(workspaceId).pipe(
            Effect.as(workspace),
            Effect.mapError(() => previewRefused("workspace-not-live")),
          );
        }),
      ),
      Effect.mapError((error) =>
        error instanceof PreviewStartRefused
          ? error
          : previewRefused("workspace-not-live", error._tag),
      ),
    );

  const acceptPreviewStart = Effect.fnUntraced(function* (
    step: Extract<PreviewStartStep, { readonly _tag: "Start" }>,
    lookedUp: AttemptDependencies | null,
  ) {
    const service = yield* services.byId(step.serviceId);
    if (service === null) return yield* previewRefused("preview-gone");
    const session = yield* sessions
      .byId(service.sessionId)
      .pipe(Effect.mapError(() => previewRefused("preview-gone")));
    const starter = (yield* services.startedByOf(service.id)) ?? session.ownerUserId;
    const workspace = yield* workspaceForSupportingProcess(session).pipe(
      Effect.mapError(() => previewRefused("workspace-not-live")),
    );
    const workspaceId = SealantWorkspaceId.make(workspace.id);
    const retired = yield* retirementRefusalFor(workspaceId, starter);
    if (retired !== null) return yield* previewRefused("workspace-retiring", retired);
    yield* workspaceCaller.mayAct(workspaceId).pipe(
      asSealantUser(starter),
      Effect.mapError((error) => previewRefused("starter-no-standing", error.code)),
    );
    const occupied = yield* forwardAdapter.probe(portTarget(workspaceId, service.workspacePort), {
      purpose: "readiness",
    });
    if (occupied.kind === "ready") {
      return yield* previewRefused(
        "port-occupied",
        `:${service.workspacePort} answered before anything started`,
      );
    }
    const { attempt, pty, ready } = yield* openServiceAttemptAsOwner({
      session,
      workspace,
      service,
      argv: step.source.argv,
      launch: (yield* processes.launchOf(step.source.id)) ?? DEFAULT_SERVICE_LAUNCH,
      filePreview: null,
      dependencies:
        lookedUp?.attemptId === step.source.id
          ? lookedUp.addresses
          : yield* attemptDependencyAddressesOf(step.source.id, service.sessionId).pipe(
              Effect.mapError((error) => previewRefused("command-failed", error.message)),
            ),
      runsAs: starter,
      launchCorrelationId: step.correlation,
    }).pipe(Effect.mapError((error) => previewRefused("command-failed", error.message)));
    return { service, attempt, pty, workspaceId, ready };
  });

  const endPreviewAttempt = Effect.fnUntraced(function* (
    service: Service,
    attempt: SessionProcess,
  ) {
    if (
      attempt.sealantSessionId !== null &&
      !(yield* closeProcessPty(attempt.sealantWorkspaceId, attempt.sealantSessionId))
    ) {
      return yield* notStopped(attempt);
    }
    yield* markProcessExited(attempt.id, "stopped", null);
    yield* services.compareAndSetCurrentAttempt(service.id, attempt.id, null);
    yield* reconcileSession(service.sessionId, { sweep: true }).pipe(
      Effect.catchTag("SessionNotFoundError", () => Effect.void),
    );
  });

  const finishPreviewStart = Effect.fnUntraced(function* (
    request: PreviewStartRequest,
    accepted: Effect.Success<ReturnType<typeof acceptPreviewStart>>,
  ) {
    const { service, attempt, pty, workspaceId, ready } = accepted;
    // The attempt's own timeout, as any start of it waits: the browser's hold is the
    // gateway's (`ensurePreviewRunning`), and the start goes on past it.
    const readiness = yield* awaitServicePort(
      pty.id,
      workspaceId,
      service.workspacePort,
      attempt.id,
      service.sessionId,
      clock.currentTimeMillisUnsafe() + ready.timeoutMs,
      ready.check,
    ).pipe(
      Effect.map((verdict) => ({ exited: null, verdict })),
      Effect.catchTag("ServiceStartError", (error) =>
        Effect.succeed({ exited: error.message, verdict: null }),
      ),
    );
    return yield* withServiceLifecycle(
      Effect.gen(function* () {
        const control = yield* previews.controlOf(request.previewId);
        const current = yield* processes.byId(attempt.id);
        const live = current !== null && current.exitedAt === null;
        if (control._tag === "Stopped" || control.revision !== request.revision) {
          if (live) yield* endPreviewAttempt(service, current);
          return yield* previewRefused(control._tag === "Stopped" ? "stopped" : "control-changed");
        }
        if (readiness.verdict === null || !live) {
          return yield* previewRefused(
            "command-failed",
            readiness.exited ?? "the attempt ended before it answered",
          );
        }
        yield* processes.setStatus(attempt.id, "running");
        const latest = (yield* services.byId(service.id)) ?? service;
        const currentForward =
          latest.currentForwardId === null
            ? null
            : yield* serviceForwards.byId(latest.currentForwardId);
        // The gateway dials through its own forward: a host port that cannot bind is the
        // Service view's problem, not this request's.
        const forwardId =
          currentForward !== null &&
          currentForward.state === "bound" &&
          currentForward.sealantWorkspaceId === workspaceId
            ? currentForward.id
            : yield* bindServiceForward(service.id, workspaceId, service.workspacePort, "tcp").pipe(
                Effect.catchTag("ServiceBindError", (error) =>
                  Effect.logWarning("session engine: a preview start bound no host port").pipe(
                    Effect.annotateLogs({ serviceId: service.id, why: error.message }),
                    Effect.as(null),
                  ),
                ),
              );
        const { verdict } = readiness;
        yield* recordReadiness(service.id, attempt.id, forwardId, verdict);
        if (verdict._tag === "Ready") return attempt.id;
        const { issue } = verdict;
        if (issue === null) return yield* previewRefused("start-expired", verdict.reason);
        return yield* previewRefused(
          forwardStartupAction(issue) === "retry"
            ? "start-expired"
            : issue.reason === "not-found"
              ? "workspace-not-live"
              : "command-failed",
          issue.message,
        );
      }),
    );
  });

  const joinPreviewPreparation = Effect.fnUntraced(function* (request: PreviewStartRequest) {
    for (;;) {
      const snapshot = yield* previews.gatewaySnapshot(request.previewId).pipe(Effect.orDie);
      if (snapshot === null) return yield* previewRefused("preview-gone");
      const resolution = snapshot.resolution;
      if (resolution._tag === "Stopped") return yield* previewRefused("stopped");
      if (resolution._tag === "Refused") return yield* previewRefused("command-failed");
      if (resolution.revision !== request.revision) return yield* previewRefused("control-changed");
      if (resolution._tag === "Bound") return resolution.attempt.attemptId;
      if (resolution._tag === "Dormant") return yield* previewRefused("command-failed");
      if (resolution.attemptId !== null)
        return yield* joinPreviewAttempt(resolution.attemptId, request.deadline);
      const left = previewRemainingMs(request.deadline);
      if (left === 0) return yield* previewRefused("start-expired");
      yield* Effect.sleep(Duration.millis(Math.min(PREVIEW_JOIN_POLL_MS, left)));
    }
  });

  const runPreviewStart = Effect.fn("SessionEngine.runPreviewStart")(function* (
    request: PreviewStartRequest,
    claim: Effect.Effect<void, PreviewStartDeclined, Scope.Scope>,
  ) {
    const step = yield* previewStartStep(request);
    if (step._tag === "Preparation") return yield* joinPreviewPreparation(request);
    if (step._tag === "Join") return yield* joinPreviewAttempt(step.attemptId, request.deadline);
    const service = yield* services.byId(step.serviceId);
    if (service === null) return yield* previewRefused("preview-gone");
    const session = yield* sessions
      .byId(service.sessionId)
      .pipe(Effect.mapError(() => previewRefused("preview-gone")));
    const runsAs = (yield* services.startedByOf(service.id)) ?? session.ownerUserId;
    const kept = servicePlans.get(planKey(service.sessionId, previewStartId(request)));
    if (kept !== undefined && kept.refused !== "claim-lost") return yield* awaitPreviewRecipe(kept);
    const admitted = yield* withServiceLifecycle(
      Effect.gen(function* () {
        const current = yield* previewStartStep(request);
        if (current._tag === "Start") yield* claim;
        return current;
      }),
    );
    if (admitted._tag === "Preparation") return yield* joinPreviewPreparation(request);
    if (admitted._tag === "Join")
      return yield* joinPreviewAttempt(admitted.attemptId, request.deadline);
    // Resume may drain old Services, so it cannot hold their lifecycle permit.
    yield* workspaceForPreview(session, runsAs);
    const resumed = yield* sessions
      .byId(service.sessionId)
      .pipe(Effect.mapError(() => previewRefused("preview-gone")));
    if (
      service.declarationSource === "recipe-file" ||
      service.declarationSource === "recipe-project"
    ) {
      const planned = yield* recipePlanOf(resumed, service.name).pipe(
        Effect.mapError((error) => previewRefused("command-failed", error.message)),
      );
      const follower: PlanFollower = {
        progress: () => Effect.void,
        admit: Effect.gen(function* () {
          if (previewRemainingMs(request.deadline) === 0) return "claim-lost";
          const control = yield* previews.controlOf(request.previewId);
          return control._tag === "Stopped" || control.revision !== request.revision
            ? "stopped"
            : null;
        }),
      };
      const plan = yield* withServiceLifecycle(
        Effect.gen(function* () {
          const again = yield* previewStartStep(request);
          if (again._tag !== "Start") return null;
          return yield* beginRecipePlan(
            resumed,
            service.name,
            { kind: "system", runsAs },
            previewStartId(request),
            planned,
            false,
            follower,
          ).pipe(Effect.mapError((error) => previewRefused("command-failed", error.message)));
        }),
      );
      if (plan === null) return yield* joinPreviewPreparation(request);
      return yield* awaitPreviewRecipe(plan);
    }
    // Outside the permit: a docker dependency's address is a probe of the workspace.
    const lookedUp: AttemptDependencies = {
      attemptId: step.source.id,
      addresses: yield* attemptDependencyAddressesOf(step.source.id, step.source.sessionId).pipe(
        Effect.mapError((error) => previewRefused("command-failed", error.message)),
      ),
    };
    const accepted = yield* withServiceLifecycle(
      Effect.gen(function* () {
        if (previewRemainingMs(request.deadline) === 0) {
          return yield* previewRefused("start-expired", "other Service work held the start");
        }
        const again = yield* previewStartStep(request);
        if (again._tag !== "Start") return again;
        return yield* acceptPreviewStart(again, lookedUp);
      }),
    );
    if ("_tag" in accepted) {
      if (accepted._tag === "Preparation") return yield* joinPreviewPreparation(request);
      return yield* joinPreviewAttempt(accepted.attemptId, request.deadline);
    }
    return yield* finishPreviewStart(request, accepted);
  });

  const ensurePreviewRunning = Effect.fnUntraced(function* (
    request: PreviewStartRequest,
    claim: Effect.Effect<void, PreviewStartDeclined, Scope.Scope>,
  ) {
    const key = previewStartId(request);
    let launch = previewLaunches.get(key);
    if (launch === undefined) {
      const started = Deferred.makeUnsafe<
        SessionProcessId,
        PreviewStartRefused | PreviewStartDeclined
      >();
      previewLaunches.set(key, started);
      launch = started;
      yield* ownedByProcess(request.sourceAttemptId)(
        Effect.scoped(runPreviewStart(request, claim)),
      ).pipe(
        Effect.onExit((exit) =>
          Effect.sync(() => previewLaunches.delete(key)).pipe(
            Effect.andThen(Deferred.done(started, exit)),
          ),
        ),
        Effect.forkIn(scope),
      );
    }
    const settled = yield* Deferred.await(launch).pipe(
      Effect.timeoutOption(Duration.millis(previewRemainingMs(request.deadline))),
    );
    return Option.isSome(settled) ? settled.value : yield* previewRefused("start-expired");
  });
  return {
    restartReplacedServices,
    openShell,
    wakeScreen,
    renameShell,
    terminalClient,
    personTyped,
    serviceDeclarations,
    stopIdlePreview,
    ensurePreviewRunning,
    preparePreview,
  };
});

/** What ServicesAndPreviews offers the rest of the engine. */
export interface ServicesAndPreviewsShape {
  readonly restartReplacedServices: (
    holder: Session,
    names: readonly string[],
  ) => Effect.Effect<void>;
  readonly openShell: (
    sessionId: SessionId,
    openedBy?: string,
  ) => Effect.Effect<
    SessionProcess,
    | SessionNotFoundError
    | SealantPlatformError
    | SessionNotLiveError
    | EngineRefusal
    | LegacyBenchReadOnlyError
  >;
  readonly wakeScreen: (
    sessionId: SessionId,
  ) => Effect.Effect<
    void,
    | SessionNotFoundError
    | ProjectNotFoundError
    | HarnessStateIOError
    | SealantPlatformError
    | DotfilesResolveError
    | SessionNotLiveError
    | HarnessStateCommandError
    | HarnessStateNotFoundError
    | HarnessStateInvalidError
    | EngineRefusal
    | SessionLaunchSetupError
    | ScreenDisplaysFullError
    | LegacyBenchReadOnlyError
    | ScreenNeedsPersonError
  >;
  readonly renameShell: (
    processId: SessionProcessId,
    requestedLabel: string,
  ) => Effect.Effect<SessionProcess, ShellProcessNotFoundError | ShellLabelError>;
  readonly terminalClient: (processId: SessionProcessId) => Effect.Effect<void, never, Scope.Scope>;
  readonly personTyped: (processId: SessionProcessId, typedAt: Date) => Effect.Effect<boolean>;
  readonly serviceDeclarations: (
    sessionId: SessionId,
  ) => Effect.Effect<
    ServiceDeclarations,
    SessionNotFoundError | ProjectNotFoundError | SealantPlatformError | RecipeFileError
  >;
  readonly stopIdlePreview: (
    previewId: PreviewId,
    attemptId: SessionProcessId,
    idleMs: number,
    beforeStop: Effect.Effect<void>,
  ) => Effect.Effect<boolean>;
  readonly ensurePreviewRunning: (
    request: PreviewStartRequest,
    claim: Effect.Effect<void, PreviewStartDeclined, Scope.Scope>,
  ) => Effect.Effect<SessionProcessId, PreviewStartRefused | PreviewStartDeclined>;
  readonly preparePreview: (
    sessionId: SessionId,
    turnId: AgentTurnId,
    hold: PreviewPreparationHold,
  ) => Effect.Effect<
    | { readonly _tag: "Stopped"; readonly service: string; readonly previewId: PreviewId | null }
    | {
        readonly _tag: "Started";
        readonly service: string;
        readonly previewId: PreviewId | null;
        readonly note: null;
        readonly why?: never;
        readonly reason?: never;
      }
    | {
        readonly _tag: "Skipped";
        readonly why: string;
        readonly service?: never;
        readonly previewId?: never;
        readonly note?: never;
        readonly reason?: never;
      }
    | {
        readonly _tag: "SessionEnded";
        readonly service?: never;
        readonly previewId?: never;
        readonly note?: never;
        readonly why?: never;
        readonly reason?: never;
      }
    | {
        readonly _tag: "Refused";
        readonly service: string;
        readonly previewId: PreviewId | null;
        readonly reason: string;
        readonly note?: never;
        readonly why?: never;
      }
    | { _tag: "Refused"; service: null; previewId: null; reason: string; readonly note?: never }
    | {
        _tag: "NoPreview";
        readonly service?: never;
        readonly previewId?: never;
        readonly reason?: never;
        readonly note?: never;
      }
    | {
        _tag: "Running";
        service: string;
        previewId: PreviewId | null;
        note: "setup-inputs-changed" | null;
        readonly reason?: never;
      },
    SessionNotFoundError | ProjectNotFoundError | SealantPlatformError
  >;
}

/**
 * Services, previews, shells and terminals of a running session.
 */
export class ServicesAndPreviews extends Context.Service<
  ServicesAndPreviews,
  ServicesAndPreviewsShape
>()("@mend/sessions/engine/ServicesAndPreviews") {
  static readonly make: Effect.Effect<
    ServicesAndPreviewsShape,
    never,
    ServicesAndPreviewsRequirementsNoDeps | Scope.Scope
  > = build;
  static readonly layerNoDeps: Layer.Layer<
    ServicesAndPreviews,
    never,
    ServicesAndPreviewsRequirementsNoDeps
  > = Layer.effect(this, this.make);
  static readonly layer: Layer.Layer<ServicesAndPreviews, never, ServicesAndPreviewsRequirements> =
    this.layerNoDeps.pipe(
      Layer.provide(
        Layer.mergeAll(
          SessionPrincipals.layer,
          SessionWords.layer,
          SessionGates.layer,
          LaunchRegistry.layer,
          DrainRegistry.layer,
          ExecutorLayouts.layer,
          ExecutorWiring.layer,
          ServiceLifecycles.layer,
          WorkspaceProvisioning.layer,
          ServiceRecipes.layer,
          ProcessExits.layer,
          ServiceRecords.layer,
          TerminalTurns.layer,
          ServicePlanRegistry.layer,
          SessionReconciles.layer,
          ProcessWatch.layer,
          Layer.mergeAll(ServicePlanRuns.layer, ServiceDependencies.layer),
          ServiceDependencies.layer,
          ServiceStops.layer,
          ServiceAttempts.layer,
          SessionLaunches.layer,
          Conversations.layer,
        ),
      ),
    );
}
