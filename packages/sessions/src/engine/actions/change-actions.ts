import type {
  SessionNotFoundError,
  ProjectNotFoundError,
  ProjectRepositories,
  ProjectsRepo,
  WorktreesRepo,
  SessionRunsRepo,
  SessionProcessesRepo,
  PreviewsRepo,
  HarnessLayoutsRepo,
  ConversationAdmissionsRepo,
  ConversationDispatchRepo,
  ConversationSteersRepo,
  ConversationTurnsRepo,
  ConversationItemsRepo,
  ConversationRequestsRepo,
  ConversationTerminalTurnsRepo,
  ConversationProtocolStateRepo,
  HotWorkspacesRepo,
  AgentMemoryRepo,
  ServiceForwardsRepo,
  SetupRunsRepo,
  RemovalFencesRepo,
  CheckpointsRepo,
  WorktreeChangesRepo,
  InstanceRolesRepo,
  ServicesRepo,
  OrganizationsRepo,
  SessionChannelTokensRepo,
  UserAgentLoginsRepo,
  SessionHistoryRepo,
  UserGitAuthorRepo,
  BoatKeysRepo,
  UserDotfilesRepo,
  SkillsRepo,
  PiProfilesRepo,
  SecretFilesRepo,
  McpServersRepo,
  DopplerRepo,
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
  SessionPagesRepo,
  ServiceObservationsRepo,
  EventPublisher,
  SessionGitOpsRepo,
  SessionsRepo,
  OrganizationSettingsRepo,
  MessageSettingsRepo,
  SessionProcessObservationsRepo,
  OrganizationMembersRepo,
  PreviewControlsRepo,
  LinuxIdentitiesRepo,
  ExecutorRetirementsRepo,
  SharedConversationsRepo,
  AgentMemoryHomesRepo,
  SessionRollbackWorkersRepo,
  SessionRollbacksRepo,
  CaptureRetentionRepo,
  SessionLifecycleRepo,
  SessionExecutorsRepo,
  SessionListsRepo,
  SessionLaunchRecordsRepo,
  SessionCaptureDrainsRepo,
  SessionExecutorEvidenceRepo,
  SessionCaptureObservationsRepo,
  SessionRecoveryReadsRepo,
  SessionControlEventsRepo,
} from "@mend/db";
import type { SessionId, CheckpointId, WorktreeId } from "@mend/domain";
import type {
  RollbackRequest,
  RollbackOperation,
  RollbackRefusedError,
  HistoryOperationId,
  CheckpointTrigger,
  Checkpoint,
  CaptureReading,
  WorktreeBranchAction,
  WorktreeBranchResult,
  WorktreeGitRefused,
  WorktreeCommitRequest,
  WorktreeCommitResult,
  CheckpointRestore,
  WorktreePullResult,
  HistoryAdmissionRefusedError,
} from "@mend/domain/workbench";
import type { NetworkConfig } from "@mend/network";
import {
  withInteractiveSealant,
  type SealantPlatformError,
  type PersonLayoutPlatform,
  type SealantPlatformServices,
} from "@mend/sealant";
import type {
  GitError,
  SourcePolicy,
  MendKeys,
  AgentBridge,
  DotfilesStore,
  SecretCipher,
  DeploymentConfig,
} from "@mend/store";
import { Effect, Layer, Context } from "effect";

import type { AccessPolicyStore, AccessPolicies } from "../../access-policy.ts";
import type { CaptureDrainPolicy, CaptureRuntime } from "../../capture-runtime.ts";
import type { DotfilesCloner } from "../../dotfiles.ts";
import type { ForwardAdapter } from "../../forward.ts";
import type { HarnessLayoutConfig } from "../../harness-layout-steps.ts";
import type { WorkspaceHostUserNamespaces } from "../../host-user-namespaces.ts";
import type { ProtocolHost } from "../../protocol-host.ts";
import type { ProtocolTurns } from "../../protocol-host/turns.ts";
import type { ResourceRuntime } from "../../resources/runtime.ts";
import type { ResourceStatusReads } from "../../resources/status-reads.ts";
import type { ServiceHost } from "../../service-host.ts";
import type { PreviewUrls } from "../../service-launch.ts";
import type { SessionRepository } from "../../session-repository.ts";
import type { SessionSocketHost } from "../../session-socket.ts";
import type { WorkspaceCaller } from "../../workspace-caller.ts";
import type { WorkspaceFileError } from "../../workspace-file-error.ts";
import type { WorkspaceGitHooks } from "../../workspace-git-hooks.ts";
import type { WorktreeCommitContext } from "../../worktree-commit.ts";
import type { WorktreeReads } from "../../worktree-reads.ts";
import { ChangeCheckpoints } from "../deliveries/change-checkpoints.ts";
import { SessionRollbacks } from "../deliveries/session-rollbacks.ts";
import { WorktreeGitActions } from "../deliveries/worktree-git-actions.ts";
import type { CapturesBehindError, SessionNotLiveError } from "../errors.ts";
import { memoizedLayer } from "../memoized-layer.ts";
import { type ComputePlacement } from "../placement/index.ts";
import { SessionPrincipals } from "../principals.ts";
import { CaptureStatusReads } from "../recovery/capture-status-reads.ts";
import type { EngineRefusal } from "../refusals.ts";
import type { CaptureFlushObservation, CaptureHold } from "../service.ts";
import { SessionProvisioning } from "../session-provisioning.ts";
import type { SessionScopeRegistry } from "../session-scope-registry.ts";
import { interactive } from "./owner-calls.ts";

/** A person's actions on a session's change: checkpoints, captures flushed and read, files written, and rollbacks, each run as the session's owner. */
export interface ChangeActionsShape {
  /** A person's explicit branch action, against the one authoritative worktree. */
  readonly changeWorktreeBranch: (
    sessionId: SessionId,
    actor: string,
    action: WorktreeBranchAction,
  ) => Effect.Effect<WorktreeBranchResult, WorktreeGitRefused>;
  /** Commit locally as the change owner; generation runs only after admission and preview. */
  readonly commitWorktree: (
    sessionId: SessionId,
    actor: string,
    input: WorktreeCommitRequest,
    generate: (context: WorktreeCommitContext) => Effect.Effect<string, WorktreeGitRefused>,
  ) => Effect.Effect<WorktreeCommitResult, WorktreeGitRefused>;
  /**
   * Going back to a checkpoint (SLNT-1259): the worktree's files go back to how they were at
   * `checkpointId`. Mend saves the files as they are first, as a checkpoint of their own, and
   * refuses while any session in the worktree has an agent at work. Every session in the
   * worktree tells its agent on its next message. The change's owner only.
   */
  readonly restoreCheckpoint: (
    sessionId: SessionId,
    checkpointId: CheckpointId,
    actor: string,
  ) => Effect.Effect<CheckpointRestore, WorktreeGitRefused>;
  /** Fast-forward the owner's current branch from its configured upstream, without a turn. */
  readonly pullWorktree: (
    sessionId: SessionId,
    actor: string,
  ) => Effect.Effect<WorktreePullResult, WorktreeGitRefused>;
  /** Orders a whole landing against the same worktree's explicit Git actions. */
  readonly withWorktreeGit: <A, E, R>(
    worktreeId: WorktreeId,
    effect: Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, E | WorktreeGitRefused, R>;
  /**
   * Capture mode: read the session's running executor's capture status (nothing flushed) and
   * record it — a snap that is failing reads `capture failing since … · <error>` on every
   * surface. At most once per `statusMinInterval` per session; skipped outside capture mode,
   * for a session that does not hold its worktree, and while a drain runs. The reaper does the
   * same on its own every `statusInterval`; this is the read a client's view asks for. Returns
   * at once; the read runs in the engine's scope.
   */
  readonly refreshCaptureStatus: (sessionId: SessionId) => Effect.Effect<void>;
  /**
   * Capture mode: what still holds the worktree's durable identity (`CaptureHold`). A removal
   * that deletes rows goes only when this is empty — once every drain saved and every executor
   * was observed ended — or after the owner's "discard unsaved and stop". Empty co-located.
   */
  readonly captureHolds: (worktreeId: WorktreeId) => Effect.Effect<ReadonlyArray<CaptureHold>>;
  readonly rollbackSession: (input: {
    readonly actor: string;
    readonly commandId: string;
    readonly request: RollbackRequest;
  }) => Effect.Effect<RollbackOperation, RollbackRefusedError>;
  readonly recoverRollback: (input: {
    readonly actor: string;
    readonly operationId: HistoryOperationId;
    readonly expectedProgressVersion: number;
    readonly action: "finish" | "restoreSaved";
  }) => Effect.Effect<RollbackOperation, RollbackRefusedError>;
  /** Snapshot the worktree now — review-open and user-mark come through here. */
  readonly checkpointNow: (
    sessionId: SessionId,
    trigger: CheckpointTrigger,
  ) => Effect.Effect<
    Checkpoint,
    SessionNotFoundError | ProjectNotFoundError | GitError | HistoryAdmissionRefusedError
  >;
  /**
   * A landing's checkpoint (docs/adr/0007-landing.md, step 1): in capture mode taken only once
   * the executor's captures caught up — a flush that registered what it holds, or a known
   * absence of anything more — and refused with `CapturesBehindError` otherwise, never taken
   * from a stale head. `captureId` is the capture it was derived from (null co-located): the
   * landing reads that capture and nothing newer.
   */
  readonly landingCheckpoint: (
    sessionId: SessionId,
    trigger: CheckpointTrigger,
  ) => Effect.Effect<
    { readonly checkpoint: Checkpoint; readonly captureId: string | null },
    | SessionNotFoundError
    | ProjectNotFoundError
    | GitError
    | CapturesBehindError
    | HistoryAdmissionRefusedError
  >;
  /**
   * Ask the executor holding the session's worktree to ship and register what its disk holds
   * (`capture.flush`), once any checkpoint under way has finished, and say what was observed.
   * Automatic landing asks before it reads a turn's change, so a stale head is neither landed
   * nor called empty (docs/adr/0007-landing.md, "When a completed turn lands").
   */
  readonly flushCaptures: (
    sessionId: SessionId,
    why: string,
  ) => Effect.Effect<CaptureFlushObservation, SessionNotFoundError | HistoryAdmissionRefusedError>;
  /** Write a worktree file, waking its executor when needed and observing its capture afterward. */
  readonly writeWorktreeFile: (
    sessionId: SessionId,
    path: string,
    contents: string,
    sender: string,
  ) => Effect.Effect<
    void,
    | SessionNotFoundError
    | SessionNotLiveError
    | ProjectNotFoundError
    | WorkspaceFileError
    | SealantPlatformError
    | EngineRefusal
    | HistoryAdmissionRefusedError
  >;
  /**
   * Capture mode: flush the session's own executor and answer what it still holds, recorded on
   * the session. Null outside capture mode, when the session does not hold its worktree, or
   * when nobody answered.
   */
  readonly readCaptures: (
    sessionId: SessionId,
  ) => Effect.Effect<CaptureReading | null, SessionNotFoundError>;
}

/** A person's actions on a session's change: checkpoints, captures flushed and read, files written, and rollbacks, each run as the session's owner. */
export class ChangeActions extends Context.Service<ChangeActions, ChangeActionsShape>()(
  "@mend/sessions/engine/actions/ChangeActions",
) {
  static readonly make: Effect.Effect<
    ChangeActionsShape,
    never,
    | WorktreeGitActions
    | SessionProvisioning
    | CaptureStatusReads
    | SessionPrincipals
    | SessionRollbacks
    | ChangeCheckpoints
  > = Effect.gen(function* () {
    const { changeWorktreeBranch, commitWorktree, restoreCheckpoint, pullWorktree } =
      yield* WorktreeGitActions;
    const { withWorktreeGit } = yield* SessionProvisioning;
    const { refreshCaptureStatus, captureHolds } = yield* CaptureStatusReads;
    const { owned } = yield* SessionPrincipals;
    const { rollbackSession, recoverRollback } = yield* SessionRollbacks;
    const { checkpointNow, landingCheckpoint, flushCaptures } = yield* ChangeCheckpoints;
    const { writeWorktreeFile } = yield* WorktreeGitActions;
    const { readCaptures } = yield* CaptureStatusReads;

    return ChangeActions.of({
      changeWorktreeBranch,
      commitWorktree,
      restoreCheckpoint,
      pullWorktree,
      withWorktreeGit,
      refreshCaptureStatus,
      captureHolds,

      rollbackSession: interactive(rollbackSession),
      recoverRollback: interactive(recoverRollback),
      checkpointNow: (sessionId, trigger) =>
        owned(sessionId)(checkpointNow(sessionId, trigger)).pipe(withInteractiveSealant),
      landingCheckpoint: (sessionId, trigger) =>
        owned(sessionId)(landingCheckpoint(sessionId, trigger)).pipe(withInteractiveSealant),
      flushCaptures: (sessionId, why) =>
        owned(sessionId)(flushCaptures(sessionId, why)).pipe(withInteractiveSealant),
      writeWorktreeFile: (sessionId, relative, contents, sender) =>
        owned(sessionId)(writeWorktreeFile(sessionId, relative, contents, sender)).pipe(
          withInteractiveSealant,
        ),
      readCaptures: (sessionId) => owned(sessionId)(readCaptures(sessionId)),
    });
  });
  static readonly layerNoDeps: Layer.Layer<
    ChangeActions,
    never,
    | WorktreeGitActions
    | SessionProvisioning
    | CaptureStatusReads
    | SessionPrincipals
    | SessionRollbacks
    | ChangeCheckpoints
  > = Layer.effect(this, this.make);
  static readonly layer: Layer.Layer<
    ChangeActions,
    never,
    | SessionControlEventsRepo
    | SealantPlatformServices
    | ServicesRepo
    | ServiceForwardsRepo
    | ServiceHost
    | WorkspaceCaller
    | SessionChannelTokensRepo
    | UserAgentLoginsRepo
    | UserGitAuthorRepo
    | PersonLayoutPlatform
    | HarnessLayoutConfig
    | ResourceStatusReads
    | CaptureDrainPolicy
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
    | WorktreesRepo
    | RemovalFencesRepo
    | ImportedConversationsRepo
    | ReferencesRepo
    | ProjectMountsRepo
    | ProjectLinksRepo
    | SessionRepositoriesRepo
    | FoldersRepo
    | SourcePolicy
    | InstanceRolesRepo
    | AccessPolicyStore
    | ProjectEnvironmentRepo
    | ProjectSecretsRepo
    | ProjectClusterBindingsRepo
    | SecretCipher
    | ProjectServiceRecipesRepo
    | ResourceRuntime
    | HotWorkspacesRepo
    | SetupRunsRepo
    | SessionRepository
    | SessionRunsRepo
    | SessionPagesRepo
    | ServiceObservationsRepo
    | WorktreeChangesRepo
    | WorktreeReads
    | CheckpointsRepo
    | MendKeys
    | AgentBridge
    | PreviewUrls
    | EventPublisher
    | ForwardAdapter
    | ProtocolHost
    | ProtocolTurns
    | WorkspaceGitHooks
    | SessionSocketHost
    | MessageSettingsRepo
    | WorkspaceHostUserNamespaces
    | AccessPolicies
    | SessionGitOpsRepo
    | (
        | SessionsRepo
        | SessionScopeRegistry
        | DeploymentConfig
        | OrganizationSettingsRepo
        | CaptureRuntime
        | NetworkConfig
      )
    | OrganizationsRepo
    | OrganizationMembersRepo
    | PreviewsRepo
    | PreviewControlsRepo
    | HarnessLayoutsRepo
    | LinuxIdentitiesRepo
    | ExecutorRetirementsRepo
    | SharedConversationsRepo
    | AgentMemoryRepo
    | AgentMemoryHomesRepo
    | SessionHistoryRepo
    | SessionRollbackWorkersRepo
    | SessionRollbacksRepo
    | CaptureRetentionRepo
    | SessionLifecycleRepo
    | SessionExecutorsRepo
    | SessionListsRepo
    | SessionLaunchRecordsRepo
    | SessionCaptureDrainsRepo
    | SessionExecutorEvidenceRepo
    | SessionCaptureObservationsRepo
    | ConversationAdmissionsRepo
    | ConversationDispatchRepo
    | ConversationItemsRepo
    | ConversationProtocolStateRepo
    | ConversationRequestsRepo
    | ConversationSteersRepo
    | ConversationTerminalTurnsRepo
    | ConversationTurnsRepo
    | ProjectsRepo
    | SessionProcessesRepo
    | SessionProcessObservationsRepo
    | SessionRecoveryReadsRepo
    | ComputePlacement
    | ProjectRepositories
  > = memoizedLayer(() =>
    this.layerNoDeps.pipe(
      Layer.provide(
        Layer.mergeAll(
          WorktreeGitActions.layer,
          SessionProvisioning.layer,
          CaptureStatusReads.layer,
          SessionRollbacks.layer,
          SessionPrincipals.layer,
          ChangeCheckpoints.layer,
          WorktreeGitActions.layer,
          CaptureStatusReads.layer,
        ),
      ),
    ),
  );
}
