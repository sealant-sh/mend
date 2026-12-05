import type {
  SessionNotFoundError,
  ProjectNotFoundError,
  ProjectsRepo,
  WorktreesRepo,
  SessionRunsRepo,
  SessionProcessesRepo,
  PreviewsRepo,
  HarnessLayoutsRepo,
  AgentConversationRepo,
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
} from "@mend/db";
import type { SessionId } from "@mend/domain";
import type {
  RollbackRequest,
  RollbackOperation,
  RollbackRefusedError,
  HistoryOperationId,
  CheckpointTrigger,
  Checkpoint,
  CaptureReading,
} from "@mend/domain/workbench";
import type { NetworkConfig } from "@mend/network";
import {
  withInteractiveSealant,
  type SealantPlatformError,
  type SealantClient,
  type PersonLayoutPlatform,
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
import type { ResourceRuntime } from "../../resources/runtime.ts";
import type { ResourceStatusReads } from "../../resources/status-reads.ts";
import type { ServiceHost } from "../../service-host.ts";
import type { PreviewUrls } from "../../service-launch.ts";
import type { SessionRepository } from "../../session-repository.ts";
import type { SessionSocketHost } from "../../session-socket.ts";
import type { WorkspaceCaller } from "../../workspace-caller.ts";
import type { WorkspaceFileError } from "../../workspace-file-error.ts";
import type { WorkspaceGitHooks } from "../../workspace-git-hooks.ts";
import type { WorktreeReads } from "../../worktree-reads.ts";
import { ChangeCheckpoints } from "../deliveries/change-checkpoints.ts";
import { SessionRollbacks } from "../deliveries/session-rollbacks.ts";
import { WorktreeGitActions } from "../deliveries/worktree-git-actions.ts";
import type { CapturesBehindError, SessionNotLiveError } from "../errors.ts";
import { memoizedLayer } from "../memoized-layer.ts";
import { SessionPrincipals } from "../principals.ts";
import { CaptureStatusReads } from "../recovery/capture-status-reads.ts";
import type { EngineRefusal } from "../refusals.ts";
import type { CaptureFlushObservation } from "../service.ts";
import type { SessionScopeRegistry } from "../session-scope-registry.ts";
import { interactive } from "./owner-calls.ts";

/** A person's actions on a session's change: checkpoints, captures flushed and read, files written, and rollbacks, each run as the session's owner. */
export interface ChangeActionsShape {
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
  ) => Effect.Effect<Checkpoint, SessionNotFoundError | ProjectNotFoundError | GitError>;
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
    SessionNotFoundError | ProjectNotFoundError | GitError | CapturesBehindError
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
  ) => Effect.Effect<CaptureFlushObservation, SessionNotFoundError>;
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
    | SessionPrincipals
    | SessionRollbacks
    | ChangeCheckpoints
    | WorktreeGitActions
    | CaptureStatusReads
  > = Effect.gen(function* () {
    const { owned } = yield* SessionPrincipals;
    const { rollbackSession, recoverRollback } = yield* SessionRollbacks;
    const { checkpointNow, landingCheckpoint, flushCaptures } = yield* ChangeCheckpoints;
    const { writeWorktreeFile } = yield* WorktreeGitActions;
    const { readCaptures } = yield* CaptureStatusReads;

    return ChangeActions.of({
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
    | SessionPrincipals
    | SessionRollbacks
    | ChangeCheckpoints
    | WorktreeGitActions
    | CaptureStatusReads
  > = Layer.effect(this, this.make);
  static readonly layer: Layer.Layer<
    ChangeActions,
    never,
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
    | (
        | SessionsRepo
        | SessionScopeRegistry
        | DeploymentConfig
        | OrganizationSettingsRepo
        | CaptureRuntime
        | NetworkConfig
      )
    | MessageSettingsRepo
  > = memoizedLayer(() =>
    this.layerNoDeps.pipe(
      Layer.provide(
        Layer.mergeAll(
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
