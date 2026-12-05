import { createHash } from "node:crypto";
import * as path from "node:path";

import { type AgentStartOptions, nativeBootstrapArgv } from "@mend/agent-protocol";
import type {
  OrganizationSettingsRepo,
  SessionChannelTokensRepo,
  HotWorkspacesRepo,
  UserAgentLoginsRepo,
  AgentMemoryRepo,
  SetupRunsRepo,
  ServiceForwardsRepo,
  UserGitAuthorRepo,
  McpServersRepo,
  DopplerRepo,
  SessionPagesRepo,
  ServiceObservationsRepo,
  PreviewsRepo,
  WorktreeChangesRepo,
  InstanceRolesRepo,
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
  ProjectServiceRecipesRepo,
  SessionGitOpsRepo,
  MessageSettingsRepo,
  SessionNotFoundError,
  ProjectNotFoundError,
} from "@mend/db";
import {
  whileAdmittedOrRefused,
  SessionsRepo,
  ProjectsRepo,
  WorktreesRepo,
  SessionRunsRepo,
  RemovalFencesRepo,
  AgentConversationRepo,
  SessionProcessesRepo,
  CheckpointsRepo,
  SessionHistoryRepo,
  HarnessLayoutsRepo,
  ServicesRepo,
  OrganizationsRepo,
  type EventPublisher,
} from "@mend/db";
import {
  type SessionId,
  SealantWorkspaceId,
  type ServiceId,
  Sha,
  SessionProcessId,
  SealantRunId,
  type OrganizationId,
  type ProjectId,
  type WorktreeId,
  type AgentTurnId,
  type CheckpointId,
} from "@mend/domain";
import {
  type CheckpointTrigger,
  type Worktree,
  type Session,
  WorktreeGitRefused,
  type RollbackOperation,
  type SessionProcess,
  type HistoryNativeBinding,
  type LaunchStart,
  composeProtocolArgv,
  ProtocolHarnessUnsupportedError,
  type RollbackRefusedError,
  type RollbackRequest,
  type HistoryOperationId,
  captureSaved,
  type ServiceStartCause,
  type TurnBoundaryId,
  type RollbackRecoveryId,
  type Checkpoint,
  type WorktreeBranchAction,
  type WorktreeBranchResult,
  type WorktreeCommitRequest,
  type WorktreeCommitResult,
  type CheckpointRestore,
  type WorktreePullResult,
} from "@mend/domain/workbench";
import type { NetworkConfig } from "@mend/network";
import {
  withInteractiveSealant,
  SealantClient,
  PersonLayoutPlatform,
  type WorkspaceRef,
  type SealantPlatformError,
} from "@mend/sealant";
import type {
  DeploymentConfig,
  SourcePolicy,
  MendKeys,
  AgentBridge,
  DotfilesStore,
  SecretCipher,
  GitError,
} from "@mend/store";
import { worktreePathOf, makeFsBlobStore } from "@mend/store";
import { Effect, Result, Schema, Duration, Context, Layer } from "effect";

import type { AccessPolicyStore, AccessPolicies } from "../access-policy.ts";
import type { CaptureRuntime } from "../capture-runtime.ts";
import { CaptureDrainPolicy } from "../capture-runtime.ts";
import {
  terminalAgentWorking,
  restoreCheckpointExec,
  restoreFailureWords,
  RestoreOutcome,
} from "../checkpoint-restore.ts";
import {
  isConversationHarness,
  conversationDirOf,
  conversationQuiescenceScript,
  parseConversationReport,
  conversationArgv,
  type ConversationHarness,
} from "../conversation-home.ts";
import type { DotfilesCloner } from "../dotfiles.ts";
import type { ForwardAdapter } from "../forward.ts";
import type { HarnessLayoutConfig } from "../harness-layout-steps.ts";
import { savedDirOf } from "../harness-layout.ts";
import { HARNESS_HOME_MOUNT_PATH } from "../harness-state.ts";
import { historyBindingPaths } from "../history-binding.ts";
import type { WorkspaceHostUserNamespaces } from "../host-user-namespaces.ts";
import { MEND_AGENT_PROCESS_ENV } from "../mend-mcp/caller.ts";
import { mcpPersonOf } from "../mend-mcp/personal.ts";
import { personPlacesOf } from "../person-deliveries.ts";
import { ProtocolHost, protocolPipeOf } from "../protocol-host.ts";
import type { ResourceRuntime } from "../resources/runtime.ts";
import type { ResourceStatusReads } from "../resources/status-reads.ts";
import {
  type RollbackFileAuthority,
  hydrateRollbackTarget,
  hydrateRollbackRecovery,
} from "../rollback-files.ts";
import type { ServiceHost } from "../service-host.ts";
import type { PreviewUrls } from "../service-launch.ts";
import { SessionRepository } from "../session-repository.ts";
import {
  continueSessionRollback,
  type RollbackRuntime,
  recoverSessionRollback,
} from "../session-rollback.ts";
import type { SessionSocketHost } from "../session-socket.ts";
import type { WorkspaceCaller } from "../workspace-caller.ts";
import { WorkspaceFileError } from "../workspace-files.ts";
import type { WorkspaceGitHooks } from "../workspace-git-hooks.ts";
import {
  type WorktreeGitExec,
  commitWorktree,
  type WorktreeCommitContext,
} from "../worktree-commit.ts";
import { writeWorktreeFileOnHost } from "../worktree-file-write.ts";
import { changeWorktreeBranch } from "../worktree-git.ts";
import { pullWorktree } from "../worktree-pull.ts";
import type { WorktreeReads } from "../worktree-reads.ts";
import { withEnvArgv } from "./capture.ts";
import { CaptureObservations } from "./capture/capture-observations.ts";
import { DrainRegistry } from "./capture/drain-registry.ts";
import { EvidenceFences } from "./capture/evidence-fences.ts";
import { ExecutorEndWrites } from "./capture/executor-end-writes.ts";
import { ExecutorIdentity } from "./capture/executor-identity.ts";
import { LeaseHolderFlushes } from "./capture/lease-holder-flushes.ts";
import { WorkspaceLookups } from "./capture/workspace-lookups.ts";
import { WorktreeLeases } from "./capture/worktree-leases.ts";
import { Conversations } from "./conversations.ts";
import { ProcessWatch } from "./drains/process-watch.ts";
import { SessionReconciles } from "./drains/session-reconciles.ts";
import { CapturesBehindError } from "./errors.ts";
import { type PersonExec, sourcedOf, rollbackRefused, neverShared } from "./executors.ts";
import { Checkpoints } from "./executors/checkpoints.ts";
import { ExecutorLayouts } from "./executors/layouts.ts";
import { SessionLaunches } from "./launches.ts";
import { SessionPrincipals } from "./principals.ts";
import { WorkspaceProvisioning } from "./provisioning.ts";
import { type LaunchStepFailedError, type LaunchRefusedError } from "./refusals.ts";
import { WORKSPACE_STOP, ServiceStarts } from "./service-starts.ts";
import { type CaptureFlushObservation, SessionEngine } from "./service.ts";
import { SessionProvisioning } from "./session-provisioning.ts";
import type { SessionScopeRegistry } from "./session-scope-registry.ts";
import { WorkspaceServices } from "./workspace-services.ts";

/** A landing asks the executor this many times for its captures before it says they are behind. */
export const LANDING_FLUSH_ATTEMPTS = 4;

export const LANDING_FLUSH_PAUSE = Duration.seconds(2);

export const SYSTEM_START = { kind: "system", runsAs: null } as const satisfies ServiceStartCause;

/** Going back to a checkpoint refused before or while it ran, in words a person reads. */
export const restoreRefused = (message: string) =>
  new WorktreeGitRefused({ code: "unavailable", message });

/** What a rollback's continuation holds when it prepares the agent's native history. */
export interface RollbackNativeRun {
  readonly claimed: RollbackOperation;
  readonly actor: string;
  readonly check: (
    files?: boolean,
  ) => Effect.Effect<undefined, SessionNotFoundError | RollbackRefusedError>;
  readonly harness: ConversationHarness;
  readonly workspace: WorkspaceRef;
  readonly workspaceId: SealantWorkspaceId;
  readonly launchId: string;
  readonly session: Session;
  readonly liveSession: Session;
  readonly binding: HistoryNativeBinding | null;
  readonly stopWriters: (
    rows: ReadonlyArray<SessionProcess>,
  ) => Effect.Effect<undefined, RollbackRefusedError>;
  readonly flush: Effect.Effect<string | null, RollbackRefusedError>;
  /** Records the process started to replace the agent, for the publish step to bind. */
  readonly setCandidate: (process: SessionProcess) => void;
}
