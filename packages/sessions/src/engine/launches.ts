import type {
  OrganizationSettingsRepo,
  SessionChannelTokensRepo,
  UserAgentLoginsRepo,
  AgentMemoryRepo,
  SetupRunsRepo,
  UserGitAuthorRepo,
  McpServersRepo,
  DopplerRepo,
  SessionPagesRepo,
  ServiceObservationsRepo,
  PreviewsRepo,
  WorktreeChangesRepo,
  CheckpointsRepo,
  InstanceRolesRepo,
  BoatKeysRepo,
  SkillsRepo,
  PiProfilesRepo,
  ScreensRepo,
  ReferencesRepo,
  ProjectMountsRepo,
  ProjectLinksRepo,
  FoldersRepo,
  ProjectEnvironmentRepo,
  ProjectSecretsRepo,
  ProjectClusterBindingsRepo,
  ProjectServiceRecipesRepo,
  SessionNotFoundError,
  ProjectNotFoundError,
} from "@mend/db";
import {
  SessionProcessesRepo,
  ServicesRepo,
  SessionsRepo,
  SessionRunsRepo,
  WorktreesRepo,
  ProjectsRepo,
  HotWorkspacesRepo,
  SessionHistoryRepo,
  HarnessLayoutsRepo,
  AgentConversationRepo,
  ImportedConversationsRepo,
  RemovalFencesRepo,
  OrganizationsRepo,
  SecretFilesRepo,
  UserDotfilesRepo,
  SessionRepositoriesRepo,
  ServiceForwardsRepo,
  SessionGitOpsRepo,
  type EventPublisher,
} from "@mend/db";
import {
  SessionProcessId,
  type ServiceId,
  type SessionId,
  type SealantRunId,
  type WorktreeId,
  type SealantWorkspaceId,
} from "@mend/domain";
import {
  type LaunchStart,
  type Session,
  type ProtocolHarnessUnsupportedError,
  type SessionProcess,
  type ServiceStopCause,
  type Service,
} from "@mend/domain/workbench";
import type { NetworkConfig } from "@mend/network";
import {
  asSealantUser,
  SealantClient,
  PersonLayoutPlatform,
  type SealantPlatformError,
} from "@mend/sealant";
import type { DeploymentConfig, SourcePolicy, DotfilesStore } from "@mend/store";
import { SecretCipher, MendKeys, AgentBridge } from "@mend/store";
import { Effect, Context, Layer, Scope, type Fiber, type Duration, type Option } from "effect";

import type { AccessPolicyStore } from "../access-policy.ts";
import { AccessPolicies } from "../access-policy.ts";
import type { CaptureRuntime } from "../capture-runtime.ts";
import { CaptureDrainPolicy } from "../capture-runtime.ts";
import type { DotfilesCloner, DotfilesResolveError } from "../dotfiles.ts";
import type { ForwardAdapter } from "../forward.ts";
import type { HarnessLayoutConfig } from "../harness-layout-steps.ts";
import {
  type HarnessStateIOError,
  type HarnessStateCommandError,
  type HarnessStateNotFoundError,
  type HarnessStateInvalidError,
} from "../harness-state.ts";
import { WorkspaceHostUserNamespaces } from "../host-user-namespaces.ts";
import {
  type LaunchAdmission,
  type SessionMovedOnError,
  type SessionAgentLiveError,
} from "../launch-admission.ts";
import { type ProtocolHostHooks, ProtocolHost, type ProtocolPipe } from "../protocol-host.ts";
import { ResourceRuntime } from "../resources/runtime.ts";
import type { ResourceStatusReads } from "../resources/status-reads.ts";
import type { ServiceHost } from "../service-host.ts";
import type { PreviewUrls } from "../service-launch.ts";
import type { SessionRepository } from "../session-repository.ts";
import { type SessionSocketApi, SessionSocketHost } from "../session-socket.ts";
import { WorkspaceCaller } from "../workspace-caller.ts";
import { WorkspaceGitHooks } from "../workspace-git-hooks.ts";
import type { WorktreeReads } from "../worktree-reads.ts";
import { type DrainOutcome } from "./capture.ts";
import { CaptureApis } from "./capture/capture-apis.ts";
import { DeferredWork } from "./capture/deferred-work.ts";
import { DrainRegistry } from "./capture/drain-registry.ts";
import { ExecutorEndWrites } from "./capture/executor-end-writes.ts";
import { ExecutorIdentity } from "./capture/executor-identity.ts";
import { LaunchRegistry } from "./capture/launch-registry.ts";
import { CaptureLaunchSetup } from "./capture/launch-setup.ts";
import { SessionGates } from "./capture/session-gates.ts";
import { WorkspaceLookups } from "./capture/workspace-lookups.ts";
import { WorktreeLeases } from "./capture/worktree-leases.ts";
import { ConversationWaits } from "./conversation-state/conversation-waits.ts";
import { SessionLiveness } from "./conversation-state/session-liveness.ts";
import { SteeringRefusals } from "./conversation-state/steering-refusals.ts";
import { TurnBoundaries } from "./conversation-state/turn-boundaries.ts";
import { AgentEnds } from "./drains/agent-ends.ts";
import { ProcessWatch } from "./drains/process-watch.ts";
import { SessionReconciles } from "./drains/session-reconciles.ts";
import { WorkspaceTermination } from "./drains/workspace-termination.ts";
import {
  type SessionLaunchSetupError,
  type LegacyBenchReadOnlyError,
  type SessionNotLiveError,
  type ModeSwitchUnsupportedError,
} from "./errors.ts";
import { AgentMemoryReads } from "./executors/agent-memory-reads.ts";
import { CaptureHarvests } from "./executors/capture-harvests.ts";
import { CapturedHomes } from "./executors/captured-homes.ts";
import { Checkpoints } from "./executors/checkpoints.ts";
import { ExecutorEnds } from "./executors/executor-ends.ts";
import { Harvests } from "./executors/harvests.ts";
import { ExecutorLayouts } from "./executors/layouts.ts";
import { ExecutorPickups } from "./executors/pickups.ts";
import { ServiceLifecycles } from "./executors/service-lifecycles.ts";
import { SessionRunWrites } from "./executors/session-runs.ts";
import { ExecutorWiring } from "./executors/wiring.ts";
import { makeExecutorCreates } from "./launches/executor-create.ts";
import { makeFreshLaunches } from "./launches/fresh-launch.ts";
import { makeGating } from "./launches/gate.ts";
import { makeHandOvers } from "./launches/hand-over.ts";
import { type LaunchPlan, type RetainedLaunch } from "./launches/launch-plan.ts";
import { makeModeSwitches } from "./launches/mode-switch.ts";
import { makeProtocolLaunches, type TerminalSwitch } from "./launches/protocol-launch.ts";
import { makeRetainedLaunches } from "./launches/retained-launch.ts";
import { makeSocketApis } from "./launches/socket-api.ts";
import { makeStops } from "./launches/stop.ts";
import { makeSupervision } from "./launches/supervision.ts";
import { SessionPrincipals } from "./principals.ts";
import { AgentMemoryDelivery } from "./provisioning/agent-memory-delivery.ts";
import { ConversationCarries } from "./provisioning/conversation-carry.ts";
import { ConversationStarts } from "./provisioning/conversation-start.ts";
import { DotfilesBootstraps } from "./provisioning/dotfiles-bootstraps.ts";
import { ExecutorPrep } from "./provisioning/executor-prep.ts";
import { LaunchSteps } from "./provisioning/launch-steps.ts";
import { LinkedProjects } from "./provisioning/linked-projects.ts";
import { NativeHistories } from "./provisioning/native-histories.ts";
import { PersonDeliveries } from "./provisioning/person-delivery.ts";
import { PersonDotfiles } from "./provisioning/person-dotfiles.ts";
import { PersonHomeDeliveries } from "./provisioning/person-home-deliveries.ts";
import { PersonalMcpDelivery } from "./provisioning/personal-mcp.ts";
import { SecretFilesDelivery } from "./provisioning/secret-files-delivery.ts";
import { SessionRepositoryLinks } from "./provisioning/session-repositories.ts";
import { SkillsDelivery } from "./provisioning/skills-delivery.ts";
import { WorkspaceCreates } from "./provisioning/workspace-create.ts";
import { WorkspaceFiles } from "./provisioning/workspace-files.ts";
import {
  type EngineRefusal,
  type SessionBusyError,
  type LaunchCancelledError,
  type LaunchRefusedError,
} from "./refusals.ts";
import { ServiceAttempts } from "./service-starts/service-attempts.ts";
import { ServiceDependencies } from "./service-starts/service-dependencies.ts";
import { ServicePlanRuns } from "./service-starts/service-plan-runs.ts";
import { ServiceStops } from "./service-starts/service-stops.ts";
import { SessionScopeRegistry } from "./session-scope-registry.ts";
import { SessionWords } from "./session-words.ts";
import { Standbys } from "./standbys.ts";
import { ProcessExits } from "./workspace-services/process-exits.ts";
import { ServicePlanRegistry } from "./workspace-services/service-plan-registry.ts";
import { ServiceRecipes } from "./workspace-services/service-recipes.ts";
import { ServiceRecords } from "./workspace-services/service-records.ts";
import { SessionAgentAccess } from "./workspace-services/session-agent-access.ts";
import { TerminalTurns } from "./workspace-services/terminal-turns.ts";

/** What the service yields itself, its sibling services included. */
type SessionLaunchesRequirementsNoDeps =
  | SessionScopeRegistry
  | SealantClient
  | ResourceRuntime
  | WorkspaceCaller
  | AgentConversationRepo
  | CaptureDrainPolicy
  | WorkspaceHostUserNamespaces
  | ProtocolHost
  | SessionsRepo
  | HotWorkspacesRepo
  | UserDotfilesRepo
  | WorkspaceGitHooks
  | SecretFilesRepo
  | SessionRunsRepo
  | SessionProcessesRepo
  | ServicesRepo
  | ServiceForwardsRepo
  | SessionSocketHost
  | ProjectsRepo
  | WorktreesRepo
  | RemovalFencesRepo
  | SessionHistoryRepo
  | ImportedConversationsRepo
  | SessionRepositoriesRepo
  | OrganizationsRepo
  | AccessPolicies
  | SecretCipher
  | SessionGitOpsRepo
  | MendKeys
  | AgentBridge
  | HarnessLayoutsRepo
  | PersonLayoutPlatform
  | SessionPrincipals
  | SessionWords
  | SessionGates
  | ExecutorIdentity
  | DrainRegistry
  | WorkspaceLookups
  | LaunchRegistry
  | DeferredWork
  | CaptureApis
  | ExecutorEndWrites
  | CaptureLaunchSetup
  | WorktreeLeases
  | SessionRunWrites
  | Checkpoints
  | ExecutorEnds
  | ExecutorLayouts
  | ExecutorPickups
  | ServiceLifecycles
  | ExecutorWiring
  | CapturedHomes
  | AgentMemoryReads
  | CaptureHarvests
  | Harvests
  | PersonDeliveries
  | PersonHomeDeliveries
  | ConversationStarts
  | NativeHistories
  | WorkspaceFiles
  | LaunchSteps
  | PersonDotfiles
  | DotfilesBootstraps
  | LinkedProjects
  | WorkspaceCreates
  | ExecutorPrep
  | SecretFilesDelivery
  | SkillsDelivery
  | AgentMemoryDelivery
  | ConversationCarries
  | SessionRepositoryLinks
  | PersonalMcpDelivery
  | Standbys
  | SessionLiveness
  | SteeringRefusals
  | ConversationWaits
  | TurnBoundaries
  | ProcessExits
  | ServiceRecipes
  | ServiceRecords
  | ServicePlanRegistry
  | TerminalTurns
  | SessionAgentAccess
  | ProcessWatch
  | AgentEnds
  | SessionReconciles
  | WorkspaceTermination
  | ServiceStops
  | ServicePlanRuns
  | ServiceDependencies
  | ServiceAttempts;

/** The infrastructure the composition root provides. */
type SessionLaunchesRequirements =
  | EventPublisher
  | SessionScopeRegistry
  | SealantClient
  | ResourceRuntime
  | WorkspaceCaller
  | AgentConversationRepo
  | CaptureDrainPolicy
  | WorkspaceHostUserNamespaces
  | ProtocolHost
  | SessionsRepo
  | HotWorkspacesRepo
  | UserDotfilesRepo
  | WorkspaceGitHooks
  | SecretFilesRepo
  | SessionRunsRepo
  | SessionProcessesRepo
  | ServicesRepo
  | ServiceForwardsRepo
  | SessionSocketHost
  | ProjectsRepo
  | WorktreesRepo
  | RemovalFencesRepo
  | SessionHistoryRepo
  | ImportedConversationsRepo
  | SessionRepositoriesRepo
  | OrganizationsRepo
  | AccessPolicies
  | SecretCipher
  | SessionGitOpsRepo
  | MendKeys
  | AgentBridge
  | HarnessLayoutsRepo
  | PersonLayoutPlatform
  | DeploymentConfig
  | OrganizationSettingsRepo
  | CaptureRuntime
  | NetworkConfig
  | SessionChannelTokensRepo
  | UserAgentLoginsRepo
  | AgentMemoryRepo
  | SetupRunsRepo
  | SessionRepository
  | UserGitAuthorRepo
  | McpServersRepo
  | DopplerRepo
  | SessionPagesRepo
  | ServiceObservationsRepo
  | PreviewsRepo
  | ServiceHost
  | WorktreeChangesRepo
  | WorktreeReads
  | CheckpointsRepo
  | SourcePolicy
  | InstanceRolesRepo
  | HarnessLayoutConfig
  | ResourceStatusReads
  | BoatKeysRepo
  | DotfilesStore
  | DotfilesCloner
  | SkillsRepo
  | PiProfilesRepo
  | ScreensRepo
  | ReferencesRepo
  | ProjectMountsRepo
  | ProjectLinksRepo
  | FoldersRepo
  | AccessPolicyStore
  | ProjectEnvironmentRepo
  | ProjectSecretsRepo
  | ProjectClusterBindingsRepo
  | ProjectServiceRecipesRepo
  | PreviewUrls
  | ForwardAdapter;

const build = Effect.gen(function* () {
  const processes = yield* SessionProcessesRepo;

  const services = yield* ServicesRepo;

  const { owned } = yield* SessionPrincipals;

  const ownedByProcess =
    (processId: SessionProcessId) =>
    <A, E, R>(self: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
      processes
        .byId(processId)
        .pipe(
          Effect.flatMap((process) =>
            process === null ? self.pipe(asSealantUser(null)) : owned(process.sessionId)(self),
          ),
        );

  const ownedByService =
    (serviceId: ServiceId) =>
    <A, E, R>(self: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
      services
        .byId(serviceId)
        .pipe(
          Effect.flatMap((service) =>
            service === null ? self.pipe(asSealantUser(null)) : owned(service.sessionId)(self),
          ),
        );

  const { resolveExecutorCreate, settleInterruptedLaunch } = yield* makeExecutorCreates;

  const { awaitStopSettled, executorStopping, stop, stopSession, stopAfterStoppedLaunch } =
    yield* makeStops;

  const { forkSupervision, screenBesideAgent, launchRecords } = yield* makeSupervision;

  const { detached, oneLaunch, queuedLaunch, admittedLaunch, gatedLaunch } = yield* makeGating({
    stopAfterStoppedLaunch,
  });

  // A launch hands its agent the session's socket and protocol hooks, and both reach back into
  // the launch verbs below: they are bound here and called only once a launch runs.
  const { launchInRetainedWorkspace } = yield* makeRetainedLaunches({
    launchRecords,
    protocolHooksFor: (agentProcess, fresh): ProtocolHostHooks =>
      protocolHooksFor(agentProcess, fresh),
    screenBesideAgent,
    socketApiFor: (sessionId): SessionSocketApi => socketApiFor(sessionId),
  });

  const { launchInternal, launchInternalBody, launch } = yield* makeFreshLaunches({
    launchInRetainedWorkspace,
    launchRecords,
    protocolHooksFor: (agentProcess, fresh): ProtocolHostHooks =>
      protocolHooksFor(agentProcess, fresh),
    resolveExecutorCreate,
    screenBesideAgent,
    socketApiFor: (sessionId): SessionSocketApi => socketApiFor(sessionId),
  });

  const { rehydrateInputOf, protocolHooksFor, launchConversation } = yield* makeHandOvers({
    gatedLaunch,
    launchInRetainedWorkspace,
  });

  const { launchProtocol, resumeSession } = yield* makeProtocolLaunches({
    launchInRetainedWorkspace,
    launchInternal,
  });

  const { returnLater, returnToConversation, switchMode, agentHook } = yield* makeModeSwitches({
    launchConversation,
    launchProtocol,
    rehydrateInputOf,
    resumeSession,
  });

  const { socketApiFor } = yield* makeSocketApis({ agentHook, stopSession });

  return {
    socketApiFor,
    detached,
    forkSupervision,
    launchProtocol,
    launchInRetainedWorkspace,
    launchInternal,
    oneLaunch,
    awaitStopSettled,
    executorStopping,
    returnLater,
    ownedByProcess,
    stop,
    resolveExecutorCreate,
    resumeSession,
    launchInternalBody,
    settleInterruptedLaunch,
    queuedLaunch,
    rehydrateInputOf,
    screenBesideAgent,
    ownedByService,
    returnToConversation,
    admittedLaunch,
    launch,
    stopSession,
    gatedLaunch,
    switchMode,
  };
});

/** What SessionLaunches offers the rest of the engine. */
export interface SessionLaunchesShape {
  readonly socketApiFor: (sessionId: SessionId) => SessionSocketApi;
  readonly detached: <A, E>(effect: Effect.Effect<A, E>) => Effect.Effect<A, E>;
  readonly forkSupervision: (
    sessionId: SessionId,
    sealantRunId: SealantRunId,
  ) => Effect.Effect<Option.Option<Fiber.Fiber<void>>>;
  readonly launchProtocol: (
    sessionId: SessionId,
    requested: LaunchStart,
    author: string | null,
    launchCorrelationId?: string | null,
    forceFreshWorkspace?: boolean,
    handedOver?: boolean,
  ) => Effect.Effect<
    Session,
    | SessionNotFoundError
    | ProjectNotFoundError
    | HarnessStateIOError
    | SealantPlatformError
    | DotfilesResolveError
    | HarnessStateCommandError
    | HarnessStateNotFoundError
    | HarnessStateInvalidError
    | EngineRefusal
    | SessionLaunchSetupError
    | LegacyBenchReadOnlyError
    | ProtocolHarnessUnsupportedError
  >;
  readonly launchInRetainedWorkspace: (
    sessionId: SessionId,
    plan: LaunchPlan,
    retained?: RetainedLaunch,
  ) => Effect.Effect<
    Session,
    | SessionNotFoundError
    | ProjectNotFoundError
    | HarnessStateIOError
    | SealantPlatformError
    | SessionNotLiveError
    | HarnessStateCommandError
    | EngineRefusal
  >;
  readonly launchInternal: (
    sessionId: SessionId,
    requested: LaunchPlan,
  ) => Effect.Effect<
    Session,
    | SessionNotFoundError
    | ProjectNotFoundError
    | HarnessStateIOError
    | SealantPlatformError
    | DotfilesResolveError
    | HarnessStateCommandError
    | HarnessStateNotFoundError
    | HarnessStateInvalidError
    | EngineRefusal
    | SessionLaunchSetupError
    | LegacyBenchReadOnlyError
  >;
  readonly oneLaunch: (
    sessionId: SessionId,
  ) => <A, E, R>(
    effect: Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, SessionBusyError | LaunchCancelledError | E, R>;
  readonly awaitStopSettled: (
    worktreeId: WorktreeId,
    wait: Duration.Duration,
  ) => Effect.Effect<boolean>;
  readonly executorStopping: (worktreeId: WorktreeId) => Effect.Effect<SealantWorkspaceId | null>;
  readonly returnLater: (processId: SessionProcessId) => Effect.Effect<void>;
  readonly ownedByProcess: (
    processId: SessionProcessId,
  ) => <A, E, R>(self: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
  readonly stop: (
    sessionId: SessionId,
    summary?: string | null,
  ) => Effect.Effect<void, SessionNotFoundError>;
  readonly resolveExecutorCreate: (
    sessionId: SessionId,
    key: string,
    options?: { readonly drain?: boolean },
  ) => Effect.Effect<"gone" | "reserved" | "cancelled" | "unsupported" | "unknown" | "adopted">;
  readonly resumeSession: (
    sessionId: SessionId,
    harness: string | null,
    fresh?: boolean,
    switched?: TerminalSwitch | null,
  ) => Effect.Effect<
    Session,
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
    | LegacyBenchReadOnlyError
  >;
  readonly launchInternalBody: (
    sessionId: SessionId,
    requested: LaunchPlan,
  ) => Effect.Effect<
    Session,
    | SessionNotFoundError
    | ProjectNotFoundError
    | HarnessStateIOError
    | SealantPlatformError
    | DotfilesResolveError
    | HarnessStateCommandError
    | HarnessStateNotFoundError
    | HarnessStateInvalidError
    | EngineRefusal
    | SessionLaunchSetupError
    | LegacyBenchReadOnlyError
  >;
  readonly settleInterruptedLaunch: (
    sessionId: SessionId,
    workspaceId: SealantWorkspaceId,
    outcome: DrainOutcome | "none",
  ) => Effect.Effect<void>;
  readonly queuedLaunch: (
    sessionId: SessionId,
  ) => <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, LaunchCancelledError | E, R>;
  readonly rehydrateInputOf: (
    protocolProcess: SessionProcess,
    pipe: ProtocolPipe,
  ) => Effect.Effect<
    {
      process: SessionProcess;
      pipe: ProtocolPipe;
      cwd: string;
      claudePlanFile:
        | ((filePath: string, blockedPath: string) => Effect.Effect<boolean>)
        | undefined;
      model: string | undefined;
      effort: "low" | "medium" | "high" | "xhigh" | "max" | "ultra" | undefined;
      permissionMode: "bypass" | "ask";
      hooks: ProtocolHostHooks;
      launchedWithLoginOf: string | null;
      runsAs: string | null;
    },
    SessionNotFoundError | LaunchRefusedError
  >;
  readonly screenBesideAgent: (sessionId: SessionId) => Effect.Effect<void>;
  readonly ownedByService: (
    serviceId: ServiceId,
  ) => <A, E, R>(self: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
  readonly returnToConversation: (
    processId: SessionProcessId,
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
    | LegacyBenchReadOnlyError
    | ProtocolHarnessUnsupportedError
    | ModeSwitchUnsupportedError
  >;
  readonly admittedLaunch: (
    sessionId: SessionId,
    { over, onAdmitted }?: LaunchAdmission,
  ) => <A, E, R>(
    effect: Effect.Effect<A, E, R>,
  ) => Effect.Effect<
    A,
    SessionNotFoundError | LaunchCancelledError | E | SessionMovedOnError | SessionAgentLiveError,
    R
  >;
  readonly launch: (
    sessionId: SessionId,
    argv: ReadonlyArray<string>,
  ) => Effect.Effect<
    Session,
    | SessionNotFoundError
    | ProjectNotFoundError
    | HarnessStateIOError
    | SealantPlatformError
    | DotfilesResolveError
    | HarnessStateCommandError
    | HarnessStateNotFoundError
    | HarnessStateInvalidError
    | EngineRefusal
    | SessionLaunchSetupError
    | LegacyBenchReadOnlyError
  >;
  readonly stopSession: (
    sessionId: SessionId,
    cause: ServiceStopCause,
  ) => Effect.Effect<
    | { workspace: "none"; runningSessions: never[]; services: never[] }
    | { workspace: "keeps-running"; runningSessions: SessionId[]; services: Service[] }
    | { workspace: "stops"; runningSessions: never[]; services: Service[] },
    SessionNotFoundError
  >;
  readonly gatedLaunch: <A2, E2, R2>(
    sessionId: SessionId,
    refused: Effect.Effect<A2, E2, R2>,
  ) => <A, E, R>(
    effect: Effect.Effect<A, E, R>,
  ) => Effect.Effect<A2 | A, LaunchCancelledError | E2 | E, R2 | R>;
  readonly switchMode: (
    sessionId: SessionId,
    to: "protocol" | "pty",
    start: LaunchStart,
    author: string | null,
  ) => Effect.Effect<
    Session,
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
    | LegacyBenchReadOnlyError
    | ProtocolHarnessUnsupportedError
    | ModeSwitchUnsupportedError
  >;
}

/**
 * Starting, resuming, stopping and draining sessions, and handing a session between its terminal
 * and its conversation: one launch at a time per session (`SessionScopeRegistry`).
 */
export class SessionLaunches extends Context.Service<SessionLaunches, SessionLaunchesShape>()(
  "@mend/sessions/engine/SessionLaunches",
) {
  static readonly make: Effect.Effect<
    SessionLaunchesShape,
    never,
    SessionLaunchesRequirementsNoDeps | Scope.Scope
  > = build;
  static readonly layerNoDeps: Layer.Layer<
    SessionLaunches,
    never,
    SessionLaunchesRequirementsNoDeps
  > = Layer.effect(this, this.make);
  static readonly layer: Layer.Layer<SessionLaunches, never, SessionLaunchesRequirements> =
    this.layerNoDeps.pipe(
      Layer.provide(
        Layer.mergeAll(
          SessionPrincipals.layer,
          SessionWords.layer,
          SessionGates.layer,
          ExecutorIdentity.layer,
          DrainRegistry.layer,
          WorkspaceLookups.layer,
          LaunchRegistry.layer,
          DeferredWork.layer,
          CaptureApis.layer,
          ExecutorEndWrites.layer,
          CaptureLaunchSetup.layer,
          WorktreeLeases.layer,
          SessionRunWrites.layer,
          Checkpoints.layer,
          ExecutorEnds.layer,
          ExecutorLayouts.layer,
          ExecutorPickups.layer,
          ServiceLifecycles.layer,
          ExecutorWiring.layer,
          CapturedHomes.layer,
          AgentMemoryReads.layer,
          CaptureHarvests.layer,
          Harvests.layer,
          Layer.mergeAll(PersonDeliveries.layer, PersonHomeDeliveries.layer),
          PersonHomeDeliveries.layer,
          Layer.mergeAll(ConversationStarts.layer, NativeHistories.layer),
          NativeHistories.layer,
          WorkspaceFiles.layer,
          LaunchSteps.layer,
          Layer.mergeAll(PersonDotfiles.layer, DotfilesBootstraps.layer),
          DotfilesBootstraps.layer,
          LinkedProjects.layer,
          Layer.mergeAll(LinkedProjects.layer, WorkspaceCreates.layer),
          ExecutorPrep.layer,
          SecretFilesDelivery.layer,
          SkillsDelivery.layer,
          AgentMemoryDelivery.layer,
          ConversationCarries.layer,
          SessionRepositoryLinks.layer,
          PersonalMcpDelivery.layer,
          Standbys.layer,
          SessionLiveness.layer,
          SteeringRefusals.layer,
          ConversationWaits.layer,
          TurnBoundaries.layer,
          ProcessExits.layer,
          ServiceRecipes.layer,
          ServiceRecords.layer,
          ServicePlanRegistry.layer,
          TerminalTurns.layer,
          SessionAgentAccess.layer,
          ProcessWatch.layer,
          AgentEnds.layer,
          SessionReconciles.layer,
          WorkspaceTermination.layer,
          ServiceStops.layer,
          Layer.mergeAll(ServicePlanRuns.layer, ServiceDependencies.layer),
          ServiceDependencies.layer,
          ServiceAttempts.layer,
        ),
      ),
    );
}
