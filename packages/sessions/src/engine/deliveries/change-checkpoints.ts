import {
  type SessionNotFoundError,
  type ProjectNotFoundError,
  SessionsRepo,
  WorktreesRepo,
  SessionRunsRepo,
  type OrganizationSettingsRepo,
  type EventPublisher,
  type ConversationAdmissionsRepo,
  type ConversationDispatchRepo,
  type ConversationSteersRepo,
  type ConversationTurnsRepo,
  type ConversationItemsRepo,
  type ConversationRequestsRepo,
  type ConversationTerminalTurnsRepo,
  type ConversationProtocolStateRepo,
  type HotWorkspacesRepo,
  type UserDotfilesRepo,
  type SecretFilesRepo,
  type SessionProcessesRepo,
  type ServicesRepo,
  type ServiceForwardsRepo,
  ProjectRepositories,
  type ProjectsRepo,
  type RemovalFencesRepo,
  type SessionHistoryRepo,
  type ImportedConversationsRepo,
  type SessionRepositoriesRepo,
  type OrganizationsRepo,
  type SessionGitOpsRepo,
  type HarnessLayoutsRepo,
  type SessionChannelTokensRepo,
  type UserAgentLoginsRepo,
  type AgentMemoryRepo,
  type SetupRunsRepo,
  type UserGitAuthorRepo,
  type McpServersRepo,
  type DopplerRepo,
  type SessionPagesRepo,
  type ServiceObservationsRepo,
  type PreviewsRepo,
  type WorktreeChangesRepo,
  type CheckpointsRepo,
  type InstanceRolesRepo,
  type BoatKeysRepo,
  type SkillsRepo,
  type PiProfilesRepo,
  type ScreensRepo,
  type ReferencesRepo,
  type ProjectMountsRepo,
  type ProjectLinksRepo,
  type FoldersRepo,
  type ProjectEnvironmentRepo,
  type ProjectSecretsRepo,
  type ProjectClusterBindingsRepo,
  type ProjectServiceRecipesRepo,
  type SessionProcessObservationsRepo,
  type OrganizationMembersRepo,
  type PreviewControlsRepo,
  type LinuxIdentitiesRepo,
  type SharedConversationsRepo,
  type ExecutorRetirementsRepo,
  type AgentMemoryHomesRepo,
  type CaptureRetentionRepo,
  type SessionListsRepo,
  type SessionLifecycleRepo,
  type SessionExecutorsRepo,
  type SessionCaptureDrainsRepo,
  type SessionExecutorEvidenceRepo,
  type SessionLaunchRecordsRepo,
  type SessionCaptureObservationsRepo,
  type SessionRecoveryReadsRepo,
} from "@mend/db";
import { type SessionId, Sha } from "@mend/domain";
import {
  type CheckpointTrigger,
  type Checkpoint,
  type HistoryAdmissionRefusedError,
} from "@mend/domain/workbench";
import { type NetworkConfig } from "@mend/network";
import { type PersonLayoutPlatform, type SealantPlatformServices } from "@mend/sealant";
import {
  type GitError,
  type DeploymentConfig,
  type SecretCipher,
  type MendKeys,
  type AgentBridge,
  type SourcePolicy,
  type DotfilesStore,
} from "@mend/store";
import { Effect, Result, Context, Layer } from "effect";

import { type AccessPolicies, type AccessPolicyStore } from "../../access-policy.ts";
import { CaptureDrainPolicy, type CaptureRuntime } from "../../capture-runtime.ts";
import { type DotfilesCloner } from "../../dotfiles.ts";
import { type ForwardAdapter } from "../../forward.ts";
import { type HarnessLayoutConfig } from "../../harness-layout-steps.ts";
import { type WorkspaceHostUserNamespaces } from "../../host-user-namespaces.ts";
import { type ProtocolHost } from "../../protocol-host.ts";
import { type ResourceRuntime } from "../../resources/runtime.ts";
import { type ResourceStatusReads } from "../../resources/status-reads.ts";
import { type ServiceHost } from "../../service-host.ts";
import { type PreviewUrls } from "../../service-launch.ts";
import { type SessionRepository } from "../../session-repository.ts";
import { type SessionSocketHost } from "../../session-socket.ts";
import { type WorkspaceCaller } from "../../workspace-caller.ts";
import { type WorkspaceGitHooks } from "../../workspace-git-hooks.ts";
import { type WorktreeReads } from "../../worktree-reads.ts";
import { LeaseHolderFlushes } from "../capture/lease-holder-flushes.ts";
import { LANDING_FLUSH_ATTEMPTS, LANDING_FLUSH_PAUSE } from "../deliveries.ts";
import { CapturesBehindError } from "../errors.ts";
import { sourcedOf } from "../executors.ts";
import { Checkpoints } from "../executors/checkpoints.ts";
import { SessionStops } from "../launches/stop.ts";
import { memoizedLayer } from "../memoized-layer.ts";
import { SessionPrincipals } from "../principals.ts";
import { type CaptureFlushObservation } from "../service.ts";
import { type SessionScopeRegistry } from "../session-scope-registry.ts";

/** The checkpoints a session's change takes on request, and the capture flush before them. */
export interface ChangeCheckpointsShape {
  readonly checkpointNow: (
    sessionId: SessionId,
    trigger: CheckpointTrigger,
  ) => Effect.Effect<
    Checkpoint,
    SessionNotFoundError | GitError | ProjectNotFoundError | HistoryAdmissionRefusedError
  >;
  /**
   * A landing's step 1 in capture mode: the checkpoint is taken only once the registered head
   * has caught up with the executor (`requireCaughtUp`), asked again after a pause while it has
   * not; `CapturesBehindError` after the last attempt. Answers the capture the checkpoint was
   * derived from, so the landing reads exactly that capture and nothing registered after it.
   */
  readonly landingCheckpoint: (
    sessionId: SessionId,
    trigger: CheckpointTrigger,
  ) => Effect.Effect<
    {
      readonly checkpoint: Checkpoint;
      readonly captureId: string | null;
      readonly gitHead: Sha | null;
    },
    | SessionNotFoundError
    | GitError
    | ProjectNotFoundError
    | CapturesBehindError
    | HistoryAdmissionRefusedError
  >;
  /**
   * Bring the worktree's registered captures up to its disk: the lease holder's flush, after
   * any checkpoint under way for the worktree (the checkpoint writer's permit), so a turn's own
   * boundary checkpoint finishes first. Takes no checkpoint and records nothing.
   */
  readonly flushCaptures: (
    sessionId: SessionId,
    why: string,
  ) => Effect.Effect<CaptureFlushObservation, SessionNotFoundError>;
}

/** The checkpoints a session's change takes on request, and the capture flush before them. */
export class ChangeCheckpoints extends Context.Service<ChangeCheckpoints, ChangeCheckpointsShape>()(
  "@mend/sessions/engine/deliveries/ChangeCheckpoints",
) {
  static readonly make: Effect.Effect<
    ChangeCheckpointsShape,
    never,
    | CaptureDrainPolicy
    | SessionRunsRepo
    | WorktreesRepo
    | SessionPrincipals
    | LeaseHolderFlushes
    | Checkpoints
    | SessionStops
    | SessionsRepo
  > = Effect.gen(function* () {
    const drainPolicy = yield* CaptureDrainPolicy;
    const sessions = yield* SessionsRepo;
    const sessionRuns = yield* SessionRunsRepo;
    const worktreesRepo = yield* WorktreesRepo;
    const { capture } = yield* SessionPrincipals;
    const { flushLeaseHolder } = yield* LeaseHolderFlushes;

    const { withCheckpointWriter, takeWorktreeSnapshot, refreshChangeHead, takeCheckpoint } =
      yield* Checkpoints;

    const { awaitStopSettled, executorStopping } = yield* SessionStops;

    /**
     * Bring the worktree's registered captures up to its disk: the lease holder's flush, after
     * any checkpoint under way for the worktree (the checkpoint writer's permit), so a turn's own
     * boundary checkpoint finishes first. Takes no checkpoint and records nothing.
     */
    const flushCaptures = Effect.fn("SessionEngine.flushCaptures")(function* (
      sessionId: SessionId,
      why: string,
    ) {
      const session = yield* sessions.byId(sessionId);
      if (capture === null) return "none" satisfies CaptureFlushObservation;
      // A Stop under way is waited out first, outside the writer: its own checkpoint needs it.
      if (!(yield* awaitStopSettled(session.worktreeId, drainPolicy.landingStopWait))) {
        yield* Effect.logInfo(
          `session engine: ${why} · the session is still stopping · not caught up`,
        ).pipe(Effect.annotateLogs({ sessionId, worktreeId: session.worktreeId }));
        return "incomplete" satisfies CaptureFlushObservation;
      }
      return yield* withCheckpointWriter(
        session.worktreeId,
        flushLeaseHolder(session.worktreeId, why, "barrier").pipe(
          Effect.map((look) => sourcedOf(look).observed),
        ),
      );
    });

    /**
     * A landing's step 1 in capture mode: the checkpoint is taken only once the registered head
     * has caught up with the executor (`requireCaughtUp`), asked again after a pause while it has
     * not; `CapturesBehindError` after the last attempt. Answers the capture the checkpoint was
     * derived from, so the landing reads exactly that capture and nothing registered after it.
     */
    const landingCheckpoint = Effect.fn("SessionEngine.landingCheckpoint")(function* (
      sessionId: SessionId,
      trigger: CheckpointTrigger,
    ) {
      const session = yield* sessions.byId(sessionId);
      const worktree = yield* worktreesRepo.byId(session.worktreeId).pipe(Effect.orDie);
      const latestRun = yield* sessionRuns.latestForSession(sessionId);
      const cursor = {
        sealantRunId: latestRun?.sealantRunId ?? null,
        sequence: latestRun?.lastSeenSequence ?? 0n,
      };
      // A Stop under way is waited out first, outside the checkpoint writer (the Stop's own
      // checkpoint needs it before the executor can end): the landing then reads the chain as
      // the Stop saved it, or the executor as before. Still stopping: refused, honestly.
      if (
        capture !== null &&
        !(yield* awaitStopSettled(worktree.id, drainPolicy.landingStopWait))
      ) {
        yield* Effect.logWarning(
          "session engine: landing checkpoint · the session is still stopping · nothing taken",
        ).pipe(Effect.annotateLogs({ sessionId, worktreeId: worktree.id }));
        return yield* new CapturesBehindError({
          worktreeId: worktree.id,
          attempts: 0,
          stopping: true,
        });
      }
      for (let attempt = 1; ; attempt += 1) {
        const taken = yield* takeWorktreeSnapshot(
          worktree,
          trigger,
          session.id,
          cursor,
          capture !== null,
        ).pipe(Effect.result);
        if (Result.isSuccess(taken)) {
          yield* refreshChangeHead(session).pipe(
            Effect.ignore({
              log: "Warn",
              message: "session engine: refresh change head failed; skipped",
            }),
          );
          return taken.success;
        }
        if (taken.failure._tag !== "CapturesBehindError") return yield* taken.failure;
        if (attempt >= LANDING_FLUSH_ATTEMPTS) {
          yield* Effect.logWarning(
            "session engine: landing checkpoint · the captures did not catch up · nothing taken",
          ).pipe(Effect.annotateLogs({ sessionId, worktreeId: worktree.id, attempts: attempt }));
          return yield* new CapturesBehindError({
            worktreeId: worktree.id,
            attempts: attempt,
            stopping: (yield* executorStopping(worktree.id)) !== null,
          });
        }
        yield* Effect.logInfo(
          "session engine: landing checkpoint · the captures have not caught up",
        ).pipe(Effect.annotateLogs({ sessionId, attempt, attempts: LANDING_FLUSH_ATTEMPTS }));
        yield* Effect.sleep(LANDING_FLUSH_PAUSE);
      }
    });

    const checkpointNow = Effect.fn("SessionEngine.checkpointNow")(function* (
      sessionId: SessionId,
      trigger: CheckpointTrigger,
    ) {
      const session = yield* sessions.byId(sessionId);
      const latestRun = yield* sessionRuns.latestForSession(sessionId);
      const checkpoint = yield* takeCheckpoint(session, trigger, {
        sealantRunId: latestRun?.sealantRunId ?? null,
        sequence: latestRun?.lastSeenSequence ?? 0n,
      });
      yield* refreshChangeHead(session).pipe(
        Effect.ignore({
          log: "Warn",
          message: "session engine: refresh change head failed; skipped",
        }),
      );
      return checkpoint;
    });

    return ChangeCheckpoints.of({ checkpointNow, landingCheckpoint, flushCaptures });
  });
  static readonly layerNoDeps: Layer.Layer<
    ChangeCheckpoints,
    never,
    | CaptureDrainPolicy
    | SessionRunsRepo
    | WorktreesRepo
    | SessionPrincipals
    | LeaseHolderFlushes
    | Checkpoints
    | SessionStops
    | SessionsRepo
  > = Layer.effect(this, this.make);
  static readonly layer: Layer.Layer<
    ChangeCheckpoints,
    never,
    | CaptureDrainPolicy
    | SessionRunsRepo
    | WorktreesRepo
    | SessionScopeRegistry
    | DeploymentConfig
    | OrganizationSettingsRepo
    | CaptureRuntime
    | NetworkConfig
    | EventPublisher
    | SealantPlatformServices
    | ResourceRuntime
    | WorkspaceCaller
    | WorkspaceHostUserNamespaces
    | ProtocolHost
    | HotWorkspacesRepo
    | UserDotfilesRepo
    | WorkspaceGitHooks
    | SecretFilesRepo
    | ServicesRepo
    | ServiceForwardsRepo
    | SessionSocketHost
    | RemovalFencesRepo
    | ImportedConversationsRepo
    | SessionRepositoriesRepo
    | AccessPolicies
    | SecretCipher
    | SessionGitOpsRepo
    | MendKeys
    | AgentBridge
    | PersonLayoutPlatform
    | SessionChannelTokensRepo
    | UserAgentLoginsRepo
    | SetupRunsRepo
    | SessionRepository
    | UserGitAuthorRepo
    | McpServersRepo
    | DopplerRepo
    | SessionPagesRepo
    | ServiceObservationsRepo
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
    | ForwardAdapter
    | OrganizationsRepo
    | OrganizationMembersRepo
    | PreviewsRepo
    | PreviewControlsRepo
    | HarnessLayoutsRepo
    | LinuxIdentitiesRepo
    | SharedConversationsRepo
    | ExecutorRetirementsRepo
    | AgentMemoryRepo
    | AgentMemoryHomesRepo
    | SessionHistoryRepo
    | CaptureRetentionRepo
    | SessionListsRepo
    | SessionLifecycleRepo
    | SessionExecutorsRepo
    | SessionCaptureDrainsRepo
    | SessionExecutorEvidenceRepo
    | SessionLaunchRecordsRepo
    | SessionCaptureObservationsRepo
    | SessionsRepo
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
    | ProjectRepositories
  > = memoizedLayer(() =>
    this.layerNoDeps.pipe(
      Layer.provide(
        Layer.mergeAll(
          SessionPrincipals.layer,
          SessionStops.layer,
          Checkpoints.layer,
          LeaseHolderFlushes.layer,
        ),
      ),
    ),
  );
}
