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
import { SessionProcessId, type ServiceId } from "@mend/domain";
import type { NetworkConfig } from "@mend/network";
import { asSealantUser, SealantClient, PersonLayoutPlatform } from "@mend/sealant";
import type { DeploymentConfig, SourcePolicy, DotfilesStore } from "@mend/store";
import { SecretCipher, MendKeys, AgentBridge } from "@mend/store";
import { Effect, Context, Layer, Scope } from "effect";

import type { AccessPolicyStore } from "../access-policy.ts";
import { AccessPolicies } from "../access-policy.ts";
import type { CaptureRuntime } from "../capture-runtime.ts";
import { CaptureDrainPolicy } from "../capture-runtime.ts";
import type { DotfilesCloner } from "../dotfiles.ts";
import type { ForwardAdapter } from "../forward.ts";
import type { HarnessLayoutConfig } from "../harness-layout-steps.ts";
import { WorkspaceHostUserNamespaces } from "../host-user-namespaces.ts";
import { type ProtocolHostHooks, ProtocolHost } from "../protocol-host.ts";
import { ResourceRuntime } from "../resources/runtime.ts";
import type { ResourceStatusReads } from "../resources/status-reads.ts";
import type { ServiceHost } from "../service-host.ts";
import type { PreviewUrls } from "../service-launch.ts";
import type { SessionRepository } from "../session-repository.ts";
import { type SessionSocketApi, SessionSocketHost } from "../session-socket.ts";
import { WorkspaceCaller } from "../workspace-caller.ts";
import { WorkspaceGitHooks } from "../workspace-git-hooks.ts";
import type { WorktreeReads } from "../worktree-reads.ts";
import { CaptureEvidence } from "./capture.ts";
import { ConversationState } from "./conversation-state.ts";
import { CaptureDrains } from "./drains.ts";
import { Executors } from "./executors.ts";
import { makeExecutorCreates } from "./launches/executor-create.ts";
import { makeFreshLaunches } from "./launches/fresh-launch.ts";
import { makeGating } from "./launches/gate.ts";
import { makeHandOvers } from "./launches/hand-over.ts";
import { makeModeSwitches } from "./launches/mode-switch.ts";
import { makeProtocolLaunches } from "./launches/protocol-launch.ts";
import { makeRetainedLaunches } from "./launches/retained-launch.ts";
import { makeSocketApis } from "./launches/socket-api.ts";
import { makeStops } from "./launches/stop.ts";
import { makeSupervision } from "./launches/supervision.ts";
import { SessionPrincipals } from "./principals.ts";
import { WorkspaceProvisioning } from "./provisioning.ts";
import { ServiceStarts } from "./service-starts.ts";
import { SessionScopeRegistry } from "./session-scope-registry.ts";
import { SessionWords } from "./session-words.ts";
import { Standbys } from "./standbys.ts";
import { WorkspaceServices } from "./workspace-services.ts";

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
  | CaptureEvidence
  | Executors
  | WorkspaceProvisioning
  | Standbys
  | ConversationState
  | WorkspaceServices
  | CaptureDrains
  | ServiceStarts;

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

/**
 * Starting, resuming, stopping and draining sessions, and handing a session between its terminal
 * and its conversation: one launch at a time per session (`SessionScopeRegistry`).
 */
export class SessionLaunches extends Context.Service<
  SessionLaunches,
  Effect.Success<typeof build>
>()("@mend/sessions/engine/SessionLaunches") {
  static readonly make: Effect.Effect<
    Effect.Success<typeof build>,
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
          CaptureEvidence.layer,
          Executors.layer,
          WorkspaceProvisioning.layer,
          Standbys.layer,
          ConversationState.layer,
          WorkspaceServices.layer,
          CaptureDrains.layer,
          ServiceStarts.layer,
        ),
      ),
    );
}
