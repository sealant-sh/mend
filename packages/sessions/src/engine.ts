import {
  EngineLease,
  type ProjectsRepo,
  type WorktreesRepo,
  type SessionRunsRepo,
  type SessionProcessesRepo,
  type PreviewsRepo,
  type HarnessLayoutsRepo,
  type ConversationAdmissionsRepo,
  type ConversationDispatchRepo,
  type ConversationSteersRepo,
  type ConversationTurnsRepo,
  type ConversationItemsRepo,
  type ConversationRequestsRepo,
  type ConversationTerminalTurnsRepo,
  type ConversationProtocolStateRepo,
  type HotWorkspacesRepo,
  type AgentMemoryRepo,
  type ServiceForwardsRepo,
  type SetupRunsRepo,
  type RemovalFencesRepo,
  type CheckpointsRepo,
  type WorktreeChangesRepo,
  type InstanceRolesRepo,
  type ServicesRepo,
  type OrganizationsRepo,
  type SessionChannelTokensRepo,
  type UserAgentLoginsRepo,
  type SessionHistoryRepo,
  type UserGitAuthorRepo,
  type BoatKeysRepo,
  type UserDotfilesRepo,
  type SkillsRepo,
  type PiProfilesRepo,
  type SecretFilesRepo,
  type McpServersRepo,
  type DopplerRepo,
  type ScreensRepo,
  type ImportedConversationsRepo,
  type ReferencesRepo,
  type ProjectMountsRepo,
  type ProjectLinksRepo,
  type SessionRepositoriesRepo,
  type FoldersRepo,
  type ProjectEnvironmentRepo,
  type ProjectSecretsRepo,
  type ProjectClusterBindingsRepo,
  type ProjectServiceRecipesRepo,
  type SessionPagesRepo,
  type ServiceObservationsRepo,
  type EventPublisher,
  type SessionGitOpsRepo,
  type SessionsRepo,
  type OrganizationSettingsRepo,
  type MessageSettingsRepo,
  type AuditEventsRepo,
  type SessionProcessObservationsRepo,
  type OrganizationMembersRepo,
  type PreviewControlsRepo,
  type LinuxIdentitiesRepo,
  type SharedConversationsRepo,
  type ExecutorRetirementsRepo,
  type AgentMemoryHomesRepo,
  type SessionRollbackWorkersRepo,
  type SessionRollbacksRepo,
  type CaptureRetentionRepo,
  type SessionLaunchRecordsRepo,
  type SessionLifecycleRepo,
  type SessionListsRepo,
  type SessionExecutorsRepo,
  type SessionCaptureDrainsRepo,
  type SessionCaptureObservationsRepo,
  type SessionExecutorEvidenceRepo,
} from "@mend/db";
import { type NetworkConfig } from "@mend/network";
import { type SealantClient, type PersonLayoutPlatform } from "@mend/sealant";
import {
  type SourcePolicy,
  type MendKeys,
  type AgentBridge,
  type DotfilesStore,
  type SecretCipher,
  type DeploymentConfig,
} from "@mend/store";
import { Effect, Layer } from "effect";

import { type AccessPolicyStore, type AccessPolicies } from "./access-policy.ts";
import { type CaptureDrainPolicy, type CaptureRuntime } from "./capture-runtime.ts";
import { type DotfilesCloner } from "./dotfiles.ts";
import { ChangeActions } from "./engine/actions/change-actions.ts";
import { ConversationActions } from "./engine/actions/conversation-actions.ts";
import { LaunchActions } from "./engine/actions/launch-actions.ts";
import { MaintenanceActions } from "./engine/actions/maintenance-actions.ts";
import { ServiceActions } from "./engine/actions/service-actions.ts";
import { SessionCreateActions } from "./engine/actions/session-create-actions.ts";
import { TerminalActions } from "./engine/actions/terminal-actions.ts";
import { HandOvers } from "./engine/launches/hand-over.ts";
import { SocketApis } from "./engine/launches/socket-api.ts";
import { RecoveryBootLayer } from "./engine/recovery/boot.ts";
import { SessionScopeRegistry } from "./engine/session-scope-registry.ts";
import { type ForwardAdapter } from "./forward.ts";
import { type HarnessLayoutConfig } from "./harness-layout-steps.ts";
import { type WorkspaceHostUserNamespaces } from "./host-user-namespaces.ts";
import { type ProtocolHost } from "./protocol-host.ts";
import { type ResourceRuntime } from "./resources/runtime.ts";
import { type ResourceStatusReads } from "./resources/status-reads.ts";
import { type ServiceHost } from "./service-host.ts";
import { type PreviewUrls } from "./service-launch.ts";
import { type SessionRepository } from "./session-repository.ts";
import { type SessionSocketHost } from "./session-socket.ts";
import { type WorkspaceCaller } from "./workspace-caller.ts";
import { type WorkspaceGitHooks } from "./workspace-git-hooks.ts";
import { type WorktreeReads } from "./worktree-reads.ts";

/** What the composition root provides the engine. */
type SessionEngineRequirements =
  | ProjectsRepo
  | WorktreesRepo
  | SealantClient
  | SessionRunsRepo
  | SessionProcessesRepo
  | PreviewsRepo
  | HarnessLayoutsRepo
  | ResourceRuntime
  | CaptureDrainPolicy
  | ConversationAdmissionsRepo
  | ConversationDispatchRepo
  | ConversationSteersRepo
  | ConversationTurnsRepo
  | ConversationItemsRepo
  | ConversationRequestsRepo
  | ConversationTerminalTurnsRepo
  | ConversationProtocolStateRepo
  | SessionRepository
  | HotWorkspacesRepo
  | AgentMemoryRepo
  | ServiceForwardsRepo
  | SetupRunsRepo
  | RemovalFencesRepo
  | CheckpointsRepo
  | WorktreeChangesRepo
  | WorktreeReads
  | SourcePolicy
  | InstanceRolesRepo
  | MendKeys
  | AgentBridge
  | ServicesRepo
  | OrganizationsRepo
  | SessionChannelTokensRepo
  | UserAgentLoginsRepo
  | SessionHistoryRepo
  | UserGitAuthorRepo
  | PersonLayoutPlatform
  | HarnessLayoutConfig
  | ResourceStatusReads
  | BoatKeysRepo
  | UserDotfilesRepo
  | DotfilesStore
  | DotfilesCloner
  | SkillsRepo
  | PiProfilesRepo
  | SecretFilesRepo
  | McpServersRepo
  | DopplerRepo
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
  | ProjectServiceRecipesRepo
  | SessionPagesRepo
  | ServiceObservationsRepo
  | ServiceHost
  | SessionSocketHost
  | EventPublisher
  | WorkspaceCaller
  | WorkspaceHostUserNamespaces
  | ProtocolHost
  | WorkspaceGitHooks
  | AccessPolicies
  | SessionGitOpsRepo
  | PreviewUrls
  | ForwardAdapter
  | SessionsRepo
  | DeploymentConfig
  | OrganizationSettingsRepo
  | CaptureRuntime
  | NetworkConfig
  | MessageSettingsRepo
  | AuditEventsRepo;

/**
 * The engine services the API, the jobs and the tests yield: the verbs a person calls, each run as
 * the session's owner, and the engine services they call directly.
 */
export type SessionEngineServices =
  | SessionCreateActions
  | LaunchActions
  | ConversationActions
  | ChangeActions
  | TerminalActions
  | ServiceActions
  | MaintenanceActions;

/**
 * The engine's action services, each built once, with the services that bind the launches'
 * hooks (`HandOvers`, `SocketApis`) and boot recovery with its sweeps (`RecoveryBootLayer`).
 */
const SessionEngineServicesLayer = Layer.mergeAll(
  SessionCreateActions.layer,
  LaunchActions.layer,
  ConversationActions.layer,
  ChangeActions.layer,
  TerminalActions.layer,
  ServiceActions.layer,
  MaintenanceActions.layer,
  HandOvers.layer,
  SocketApis.layer,
  RecoveryBootLayer,
);

/**
 * The engine with its own services and per-session registry; the rest is the composition root's to
 * provide. Built only once this process holds the database's engine lock (`EngineLease`): boot
 * recovery, the reapers and every launch run under it, never beside another server's engine.
 */
export const SessionEngineLayer: Layer.Layer<
  SessionEngineServices,
  never,
  | SessionEngineRequirements
  | EngineLease
  | SessionProcessObservationsRepo
  | SessionProcessesRepo
  | ProjectsRepo
  | SessionProcessesRepo
  | OrganizationMembersRepo
  | OrganizationsRepo
  | ProjectsRepo
  | SessionProcessesRepo
  | OrganizationsRepo
  | PreviewControlsRepo
  | PreviewsRepo
  | ProjectsRepo
  | SessionProcessesRepo
  | HarnessLayoutsRepo
  | LinuxIdentitiesRepo
  | OrganizationsRepo
  | PreviewsRepo
  | ProjectsRepo
  | SessionProcessesRepo
  | SharedConversationsRepo
  | ExecutorRetirementsRepo
  | HarnessLayoutsRepo
  | OrganizationsRepo
  | PreviewsRepo
  | ProjectsRepo
  | SessionProcessesRepo
  | AgentMemoryHomesRepo
  | AgentMemoryRepo
  | HarnessLayoutsRepo
  | OrganizationsRepo
  | PreviewsRepo
  | ProjectsRepo
  | SessionProcessesRepo
  | AgentMemoryRepo
  | HarnessLayoutsRepo
  | OrganizationsRepo
  | PreviewsRepo
  | ProjectsRepo
  | SessionHistoryRepo
  | SessionProcessesRepo
  | SessionRollbackWorkersRepo
  | SessionRollbacksRepo
  | AgentMemoryRepo
  | CaptureRetentionRepo
  | HarnessLayoutsRepo
  | OrganizationsRepo
  | PreviewsRepo
  | ProjectsRepo
  | SessionHistoryRepo
  | SessionProcessesRepo
  | AgentMemoryRepo
  | HarnessLayoutsRepo
  | OrganizationsRepo
  | PreviewsRepo
  | ProjectsRepo
  | SessionHistoryRepo
  | SessionLaunchRecordsRepo
  | SessionLifecycleRepo
  | SessionListsRepo
  | SessionProcessesRepo
  | SessionsRepo
  | AgentMemoryRepo
  | HarnessLayoutsRepo
  | OrganizationsRepo
  | PreviewsRepo
  | ProjectsRepo
  | SessionExecutorsRepo
  | SessionHistoryRepo
  | SessionProcessesRepo
  | SessionsRepo
  | AgentMemoryRepo
  | HarnessLayoutsRepo
  | OrganizationsRepo
  | PreviewsRepo
  | ProjectsRepo
  | SessionCaptureDrainsRepo
  | SessionHistoryRepo
  | SessionProcessesRepo
  | SessionsRepo
  | AgentMemoryRepo
  | HarnessLayoutsRepo
  | OrganizationsRepo
  | PreviewsRepo
  | ProjectsRepo
  | SessionCaptureObservationsRepo
  | SessionExecutorEvidenceRepo
  | SessionHistoryRepo
  | SessionProcessesRepo
  | SessionsRepo
> = Layer.unwrap(
  Effect.gen(function* () {
    yield* EngineLease;
    return SessionEngineServicesLayer.pipe(Layer.provide(SessionScopeRegistry.layer));
  }),
);
