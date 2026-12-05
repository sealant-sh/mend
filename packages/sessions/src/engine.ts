import {
  EngineLease,
  type ProjectsRepo,
  type WorktreesRepo,
  type SessionRunsRepo,
  type SessionProcessesRepo,
  type PreviewsRepo,
  type HarnessLayoutsRepo,
  type AgentConversationRepo,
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
} from "@mend/db";
import type { NetworkConfig } from "@mend/network";
import type { SealantClient, PersonLayoutPlatform } from "@mend/sealant";
import type {
  SourcePolicy,
  MendKeys,
  AgentBridge,
  DotfilesStore,
  SecretCipher,
  DeploymentConfig,
} from "@mend/store";
import { Effect, Layer } from "effect";

import type { AccessPolicyStore, AccessPolicies } from "./access-policy.ts";
import type { CaptureDrainPolicy, CaptureRuntime } from "./capture-runtime.ts";
import type { DotfilesCloner } from "./dotfiles.ts";
import { ChangeActions } from "./engine/actions/change-actions.ts";
import { ConversationActions } from "./engine/actions/conversation-actions.ts";
import { LaunchActions } from "./engine/actions/launch-actions.ts";
import { ServiceActions } from "./engine/actions/service-actions.ts";
import { SessionCreateActions } from "./engine/actions/session-create-actions.ts";
import { TerminalActions } from "./engine/actions/terminal-actions.ts";
import { SteeringRefusals } from "./engine/conversation-state/steering-refusals.ts";
import { Conversations } from "./engine/conversations.ts";
import { WorktreeGitActions } from "./engine/deliveries/worktree-git-actions.ts";
import { PreReleaseMigration } from "./engine/executors/pre-release-migration.ts";
import { Transcripts } from "./engine/executors/transcripts.ts";
import { HotPoolReconciles } from "./engine/hot-pool/hot-pool-reconciles.ts";
import { HandOvers } from "./engine/launches/hand-over.ts";
import { SocketApis } from "./engine/launches/socket-api.ts";
import { SessionPrincipals } from "./engine/principals.ts";
import { AccessWindDown } from "./engine/recovery/access-wind-down.ts";
import { RecoveryBootLayer } from "./engine/recovery/boot.ts";
import { CaptureReaper } from "./engine/recovery/capture-reaper.ts";
import { CaptureStatusReads } from "./engine/recovery/capture-status-reads.ts";
import { ExternalAgentObserver } from "./engine/recovery/external-agents.ts";
import { RetirementChecks } from "./engine/recovery/retirement-checks.ts";
import { IdlePreviewStops } from "./engine/services-and-previews/idle-preview-stops.ts";
import { SessionShells } from "./engine/services-and-previews/session-shells.ts";
import { SessionProvisioning } from "./engine/session-provisioning.ts";
import { SessionScopeRegistry } from "./engine/session-scope-registry.ts";
import type { ForwardAdapter } from "./forward.ts";
import type { HarnessLayoutConfig } from "./harness-layout-steps.ts";
import type { WorkspaceHostUserNamespaces } from "./host-user-namespaces.ts";
import type { ProtocolHost } from "./protocol-host.ts";
import type { ResourceRuntime } from "./resources/runtime.ts";
import type { ResourceStatusReads } from "./resources/status-reads.ts";
import type { ServiceHost } from "./service-host.ts";
import type { PreviewUrls } from "./service-launch.ts";
import type { SessionRepository } from "./session-repository.ts";
import type { SessionSocketHost } from "./session-socket.ts";
import type { WorkspaceCaller } from "./workspace-caller.ts";
import type { WorkspaceGitHooks } from "./workspace-git-hooks.ts";
import type { WorktreeReads } from "./worktree-reads.ts";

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
  | AgentConversationRepo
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
  | SessionPrincipals
  | Conversations
  | SteeringRefusals
  | HotPoolReconciles
  | WorktreeGitActions
  | SessionProvisioning
  | SessionShells
  | IdlePreviewStops
  | ExternalAgentObserver
  | CaptureReaper
  | PreReleaseMigration
  | RetirementChecks
  | CaptureStatusReads
  | AccessWindDown
  | Transcripts;

/**
 * Every engine service a caller yields, each built once, with the ones that bind the launches'
 * hooks (`HandOvers`, `SocketApis`) and boot recovery with its sweeps (`RecoveryBootLayer`).
 */
const SessionEngineServicesLayer = Layer.mergeAll(
  SessionCreateActions.layer,
  LaunchActions.layer,
  ConversationActions.layer,
  ChangeActions.layer,
  TerminalActions.layer,
  ServiceActions.layer,
  SessionPrincipals.layer,
  Conversations.layer,
  SteeringRefusals.layer,
  HotPoolReconciles.layer,
  WorktreeGitActions.layer,
  SessionProvisioning.layer,
  SessionShells.layer,
  IdlePreviewStops.layer,
  ExternalAgentObserver.layer,
  CaptureReaper.layer,
  PreReleaseMigration.layer,
  RetirementChecks.layer,
  CaptureStatusReads.layer,
  AccessWindDown.layer,
  Transcripts.layer,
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
  SessionEngineRequirements | EngineLease
> = Layer.unwrap(
  Effect.gen(function* () {
    yield* EngineLease;
    return SessionEngineServicesLayer.pipe(Layer.provide(SessionScopeRegistry.layer));
  }),
);
