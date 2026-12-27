import {
  SessionNotFoundError,
  SessionProcessesRepo,
  SessionsRepo,
  SessionRunsRepo,
  type ConversationAdmissionsRepo,
  type ConversationDispatchRepo,
  type ConversationSteersRepo,
  type ConversationTurnsRepo,
  type ConversationItemsRepo,
  type ConversationRequestsRepo,
  type ConversationTerminalTurnsRepo,
  type ConversationProtocolStateRepo,
  ServiceForwardsRepo,
  type OrganizationSettingsRepo,
  type SetupRunsRepo,
  type EventPublisher,
  type DopplerRepo,
  type ServicesRepo,
  type ServiceObservationsRepo,
  type PreviewsRepo,
  ProjectRepositories,
  type ProjectsRepo,
  type CheckpointsRepo,
  type OrganizationsRepo,
  type ProjectServiceRecipesRepo,
  type HarnessLayoutsRepo,
  type SessionChannelTokensRepo,
  type HotWorkspacesRepo,
  type UserAgentLoginsRepo,
  type AgentMemoryRepo,
  type WorktreesRepo,
  type UserGitAuthorRepo,
  type McpServersRepo,
  type SessionPagesRepo,
  type WorktreeChangesRepo,
  type RemovalFencesRepo,
  type SessionHistoryRepo,
  type InstanceRolesRepo,
  type BoatKeysRepo,
  type UserDotfilesRepo,
  type SkillsRepo,
  type PiProfilesRepo,
  type SecretFilesRepo,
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
import { type WorktreeId, SessionId, type SealantWorkspaceId } from "@mend/domain";
import {
  isLiveAgentProcess,
  isWakeShell,
  type ServiceStopCause,
  type Service,
} from "@mend/domain/workbench";
import type { NetworkConfig } from "@mend/network";
import type { PersonLayoutPlatform, SealantPlatformServices } from "@mend/sealant";
import type {
  DeploymentConfig,
  SecretCipher,
  SourcePolicy,
  MendKeys,
  AgentBridge,
  DotfilesStore,
} from "@mend/store";
import { catchUnlessInterrupted } from "@mend/telemetry";
import { Effect, Duration, Cause, Clock, Context, Layer } from "effect";

import type { AccessPolicyStore } from "../../access-policy.ts";
import type { CaptureRuntime, CaptureDrainPolicy } from "../../capture-runtime.ts";
import type { DotfilesCloner } from "../../dotfiles.ts";
import type { ForwardAdapter } from "../../forward.ts";
import type { HarnessLayoutConfig } from "../../harness-layout-steps.ts";
import { ProtocolHost } from "../../protocol-host.ts";
import type { ResourceRuntime } from "../../resources/runtime.ts";
import type { ResourceStatusReads } from "../../resources/status-reads.ts";
import type { ServiceHost } from "../../service-host.ts";
import type { PreviewUrls } from "../../service-launch.ts";
import type { SessionRepository } from "../../session-repository.ts";
import type { SessionSocketHost } from "../../session-socket.ts";
import type { WorkspaceCaller } from "../../workspace-caller.ts";
import type { WorkspaceGitHooks } from "../../workspace-git-hooks.ts";
import type { WorktreeReads } from "../../worktree-reads.ts";
import { DrainRegistry } from "../capture/drain-registry.ts";
import { ExecutorIdentity } from "../capture/executor-identity.ts";
import { SessionGates } from "../capture/session-gates.ts";
import { SessionLiveness } from "../conversation-state/session-liveness.ts";
import { ProcessWatch } from "../drains/process-watch.ts";
import { SessionReconciles } from "../drains/session-reconciles.ts";
import { memoizedLayer } from "../memoized-layer.ts";
import { SessionPrincipals } from "../principals.ts";
import { ServiceStops } from "../service-starts/service-stops.ts";
import { SessionScopeRegistry } from "../session-scope-registry.ts";
import { StopRuns } from "./stop-runs.ts";

/** Between two looks at whether a Stop under way has settled. */
const STOP_SETTLE_LOOK = Duration.millis(250);

/** A session stopped as its owner asks, its workspace with it when nothing else runs there, a stop's tail awaited, and a launch the owner stopped stood down. */
export interface SessionStopsShape {
  /**
   * Wait, at most `wait`, for a Stop under way on the worktree's executor to settle (saved
   * and ended, or kept): a landing then reads the chain as the Stop left it, or asks the
   * executor as before. False when it has not settled in time. Asked outside the checkpoint
   * writer, which the Stop's own checkpoint needs before the executor can end.
   */
  readonly awaitStopSettled: (
    worktreeId: WorktreeId,
    wait: Duration.Duration,
  ) => Effect.Effect<boolean>;
  /** The executor holding `worktreeId`'s lease, when a Stop is under way on it; else null. */
  readonly executorStopping: (worktreeId: WorktreeId) => Effect.Effect<SealantWorkspaceId | null>;
  /**
   * The rest of a person's Stop session once its own `stop` has run: when nothing else in the
   * workspace is running, every live Service there stops (each session's, as `stopServices`
   * stops them), then every live supporting shell, and the workspace ends as after its last
   * lease (`stopWorkspaceIfUnleased`: in capture mode a drain, saved before it terminates).
   * A session whose agent this stop could not close still runs: nothing more stops.
   */
  readonly stopSession: (
    sessionId: SessionId,
    cause: ServiceStopCause,
  ) => Effect.Effect<
    | { workspace: "none"; runningSessions: never[]; services: never[] }
    | { workspace: "keeps-running"; runningSessions: SessionId[]; services: Service[] }
    | { workspace: "stops"; runningSessions: never[]; services: Service[] },
    SessionNotFoundError
  >;
  readonly stopAfterStoppedLaunch: (sessionId: SessionId) => Effect.Effect<void>;
}

/** A session stopped as its owner asks, its workspace with it when nothing else runs there, a stop's tail awaited, and a launch the owner stopped stood down. */
export class SessionStops extends Context.Service<SessionStops, SessionStopsShape>()(
  "@mend/sessions/engine/launches/SessionStops",
) {
  static readonly make: Effect.Effect<
    SessionStopsShape,
    never,
    | SessionScopeRegistry
    | SessionPrincipals
    | ExecutorIdentity
    | DrainRegistry
    | SessionGates
    | SessionLiveness
    | ProcessWatch
    | SessionReconciles
    | ServiceStops
    | StopRuns
    | SessionsRepo
    | SessionProcessesRepo
  > = Effect.gen(function* () {
    // Capture the layer's clock for synchronous protocol callbacks as well as engine effects.
    // Epoch milliseconds remain comparable with persisted records and platform timestamps.
    const clock = yield* Clock.Clock;

    // Each session's live state, locks and background fibers in this process.
    const sessionScopes = yield* SessionScopeRegistry;
    const sessions = yield* SessionsRepo;
    const processes = yield* SessionProcessesRepo;
    const { owned, capture } = yield* SessionPrincipals;
    const { workspaceFinalFlushed } = yield* ExecutorIdentity;
    const { stopUnderWayOn } = yield* DrainRegistry;
    const { stoppedDuringLaunch, stopTailsSettled } = yield* SessionGates;
    const { stopSessionReachOf } = yield* SessionLiveness;
    const { stopShell } = yield* ProcessWatch;
    const { stopWorkspaceIfUnleased } = yield* SessionReconciles;
    const { stopServices } = yield* ServiceStops;
    const { stop } = yield* StopRuns;

    /** The executor holding `worktreeId`'s lease, when a Stop is under way on it; else null. */
    const executorStopping = Effect.fnUntraced(function* (worktreeId: WorktreeId) {
      if (capture === null) return null;
      const lease = yield* capture.chains.leaseOf(worktreeId);
      if (lease === null || lease.executorId === null || lease.executorId.startsWith("mend:")) {
        return null;
      }
      const holder = yield* sessions
        .byId(SessionId.make(lease.executorId))
        .pipe(Effect.catchTag("SessionNotFoundError", () => Effect.succeed(null)));
      const workspaceId = holder?.sealantWorkspaceId ?? null;
      if (workspaceId === null) return null;
      const ending = yield* workspaceFinalFlushed(worktreeId, workspaceId);
      return stopUnderWayOn(workspaceId, ending) ? workspaceId : null;
    });

    /**
     * Wait, at most `wait`, for a Stop under way on the worktree's executor to settle (saved
     * and ended, or kept): a landing then reads the chain as the Stop left it, or asks the
     * executor as before. False when it has not settled in time. Asked outside the checkpoint
     * writer, which the Stop's own checkpoint needs before the executor can end.
     */
    const awaitStopSettled = Effect.fnUntraced(function* (
      worktreeId: WorktreeId,
      wait: Duration.Duration,
    ) {
      const startedAt = clock.currentTimeNanosUnsafe();
      const waitMs = Duration.toMillis(wait);
      while ((yield* executorStopping(worktreeId)) !== null) {
        if (Number(clock.currentTimeNanosUnsafe() - startedAt) / 1_000_000 >= waitMs) return false;
        yield* Effect.sleep(STOP_SETTLE_LOOK);
      }
      return true;
    });

    /**
     * The rest of a person's Stop session once its own `stop` has run: when nothing else in the
     * workspace is running, every live Service there stops (each session's, as `stopServices`
     * stops them), then every live supporting shell, and the workspace ends as after its last
     * lease (`stopWorkspaceIfUnleased`: in capture mode a drain, saved before it terminates).
     * A session whose agent this stop could not close still runs: nothing more stops.
     */
    const stopSession = Effect.fn("SessionEngine.stopSession")(function* (
      sessionId: SessionId,
      cause: ServiceStopCause,
    ) {
      yield* stop(sessionId, null);
      const session = yield* sessions.byId(sessionId);
      const reach = yield* stopSessionReachOf(session);
      if (reach.workspace !== "stops" || session.sealantWorkspaceId === null) return reach;
      if ((yield* processes.listForSession(sessionId)).some(isLiveAgentProcess)) return reach;
      const workspaceId = session.sealantWorkspaceId;
      const members = new Set([
        sessionId,
        ...(yield* processes.listLiveForWorkspace(workspaceId)).map((row) => row.sessionId),
        ...reach.services.map((service) => service.sessionId),
      ]);
      for (const memberId of members) {
        yield* owned(memberId)(stopServices(memberId, cause)).pipe(
          Effect.catchTag("SessionNotFoundError", () => Effect.succeed(0)),
        );
      }
      for (const shell of yield* processes.listLiveForWorkspace(workspaceId)) {
        if (shell.kind !== "shell" || isWakeShell(shell)) continue;
        yield* owned(shell.sessionId)(stopShell(shell.id)).pipe(
          Effect.catchTag("ShellProcessNotFoundError", () => Effect.void),
        );
      }
      // Each end above asked for the workspace's end already; asked once more for an end that
      // raced them (a Service whose forward closed under its own stop). It ends only what nothing
      // holds, and a drain already under way is the one that ends it.
      yield* stopWorkspaceIfUnleased(sessionId);
      yield* Effect.logInfo("session engine: stop session · the workspace stops with it").pipe(
        Effect.annotateLogs({ sessionId, workspaceId, services: reach.services.length }),
      );
      return reach;
    });

    const stopAfterStoppedLaunch = (sessionId: SessionId) =>
      Effect.suspend(() =>
        stoppedDuringLaunch(sessionId)
          ? stop(sessionId).pipe(
              Effect.andThen(stopTailsSettled(sessionId)),
              catchUnlessInterrupted((cause) =>
                Effect.logWarning(
                  "session engine: the stop after a stopped launch did not finish",
                ).pipe(Effect.annotateLogs({ sessionId, cause: Cause.pretty(cause) })),
              ),
              Effect.ensuring(
                sessionScopes.update(sessionId, (state) => ({
                  ...state,
                  stoppedDuringLaunch: false,
                })),
              ),
            )
          : Effect.void,
      );

    return SessionStops.of({
      awaitStopSettled,
      executorStopping,
      stopSession,
      stopAfterStoppedLaunch,
    });
  });
  static readonly layerNoDeps: Layer.Layer<
    SessionStops,
    never,
    | SessionScopeRegistry
    | SessionPrincipals
    | ExecutorIdentity
    | DrainRegistry
    | SessionGates
    | SessionLiveness
    | ProcessWatch
    | SessionReconciles
    | ServiceStops
    | StopRuns
    | SessionsRepo
    | SessionProcessesRepo
  > = Layer.effect(this, this.make);
  static readonly layer: Layer.Layer<
    SessionStops,
    never,
    | (
        | SessionScopeRegistry
        | SessionsRepo
        | DeploymentConfig
        | OrganizationSettingsRepo
        | CaptureRuntime
        | NetworkConfig
      )
    | CaptureDrainPolicy
    | ServiceForwardsRepo
    | SetupRunsRepo
    | ProtocolHost
    | SessionRunsRepo
    | SealantPlatformServices
    | EventPublisher
    | WorkspaceCaller
    | PreviewUrls
    | DopplerRepo
    | ServicesRepo
    | ServiceObservationsRepo
    | ServiceHost
    | ForwardAdapter
    | CheckpointsRepo
    | SecretCipher
    | ProjectServiceRecipesRepo
    | SessionRepository
    | ResourceRuntime
    | SessionChannelTokensRepo
    | HotWorkspacesRepo
    | UserAgentLoginsRepo
    | WorktreesRepo
    | UserGitAuthorRepo
    | McpServersRepo
    | SessionPagesRepo
    | WorktreeChangesRepo
    | WorktreeReads
    | RemovalFencesRepo
    | SourcePolicy
    | InstanceRolesRepo
    | MendKeys
    | AgentBridge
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
    | WorkspaceGitHooks
    | SessionSocketHost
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
          ExecutorIdentity.layer,
          DrainRegistry.layer,
          StopRuns.layer,
          SessionLiveness.layer,
          ServiceStops.layer,
          ProcessWatch.layer,
          SessionReconciles.layer,
          SessionGates.layer,
          SessionScopeRegistry.layer,
        ),
      ),
    ),
  );
}
