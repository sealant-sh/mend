import type {
  OrganizationSettingsRepo,
  SessionChannelTokensRepo,
  HotWorkspacesRepo,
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
  RemovalFencesRepo,
  CheckpointsRepo,
  SessionHistoryRepo,
  InstanceRolesRepo,
  BoatKeysRepo,
  UserDotfilesRepo,
  SkillsRepo,
  PiProfilesRepo,
  SecretFilesRepo,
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
  SessionProcessObservationsRepo,
  OrganizationMembersRepo,
  PreviewControlsRepo,
  ExecutorRetirementsRepo,
  LinuxIdentitiesRepo,
  SharedConversationsRepo,
  AgentMemoryHomesRepo,
  SessionRollbacksRepo,
  CaptureRetentionRepo,
  SessionExecutorsRepo,
  SessionLaunchRecordsRepo,
  SessionLifecycleRepo,
  SessionCaptureDrainsRepo,
  SessionCaptureObservationsRepo,
  SessionExecutorEvidenceRepo,
  SessionRecoveryReadsRepo,
  SessionControlEventsRepo,
  ProjectRepositories,
} from "@mend/db";
import {
  SessionListsRepo,
  SessionsRepo,
  SessionProcessesRepo,
  type ProjectsRepo,
  type OrganizationsRepo,
  AuditEventsRepo,
  type ConversationAdmissionsRepo,
  type ConversationDispatchRepo,
  type ConversationSteersRepo,
  type ConversationTurnsRepo,
  type ConversationItemsRepo,
  type ConversationRequestsRepo,
  type ConversationTerminalTurnsRepo,
  type ConversationProtocolStateRepo,
  HarnessLayoutsRepo,
  SessionRunsRepo,
  ServicesRepo,
  ServiceForwardsRepo,
  WorktreesRepo,
  ScreensRepo,
  type EventPublisher,
} from "@mend/db";
import { SessionId, SealantWorkspaceId, type ServiceForwardId } from "@mend/domain";
import type { NetworkConfig } from "@mend/network";
import { SealantWorkspaces } from "@mend/sealant";
import type { PersonLayoutPlatform, SealantPlatformServices } from "@mend/sealant";
import { asSealantUser, forkSealantBackground, withSealantRequestPriority } from "@mend/sealant";
import type {
  DeploymentConfig,
  SourcePolicy,
  MendKeys,
  AgentBridge,
  DotfilesStore,
  SecretCipher,
} from "@mend/store";
import { catchUnlessInterrupted, inOwnTrace, quietWhenIdle, survivePass } from "@mend/telemetry";
import { Effect, Duration, Cause, Schedule, Clock, Layer, Scope } from "effect";

import type { AccessPolicyStore, AccessPolicies } from "../../access-policy.ts";
import type { CaptureRuntime } from "../../capture-runtime.ts";
import { LEASE_REAPER_INTERVAL_SECONDS, CaptureDrainPolicy } from "../../capture-runtime.ts";
import type { DotfilesCloner } from "../../dotfiles.ts";
import { LaunchExecutorSockets } from "../../executor-sockets.ts";
import { ForwardAdapter } from "../../forward.ts";
import { HarnessLayoutConfig } from "../../harness-layout-steps.ts";
import type { WorkspaceHostUserNamespaces } from "../../host-user-namespaces.ts";
import { ProtocolHost } from "../../protocol-host.ts";
import type { ProtocolTurns } from "../../protocol-host/turns.ts";
import type { ResourceRuntime } from "../../resources/runtime.ts";
import type { ResourceStatusReads } from "../../resources/status-reads.ts";
import { ServiceHost } from "../../service-host.ts";
import type { PreviewUrls } from "../../service-launch.ts";
import type { SessionRepository } from "../../session-repository.ts";
import { SessionSocketHost } from "../../session-socket.ts";
import type { WorkspaceCaller } from "../../workspace-caller.ts";
import type { WorkspaceGitHooks } from "../../workspace-git-hooks.ts";
import type { WorktreeReads } from "../../worktree-reads.ts";
import { ExecutorEndWrites } from "../capture/executor-end-writes.ts";
import { ProcessWatch } from "../drains/process-watch.ts";
import { SessionReconciles } from "../drains/session-reconciles.ts";
import { ExecutorLayouts } from "../executors/layouts.ts";
import { ExecutorPickups } from "../executors/pickups.ts";
import { PreReleaseMigration } from "../executors/pre-release-migration.ts";
import { ExecutorWiring } from "../executors/wiring.ts";
import { HotPoolReconciles } from "../hot-pool/hot-pool-reconciles.ts";
import { HotSessionClaims } from "../hot-pool/hot-session-claims.ts";
import { TERMINAL_RETURN_GRACE, ModeSwitches } from "../launches/mode-switch.ts";
import { type ComputePlacement } from "../placement/index.ts";
import { SessionPrincipals } from "../principals.ts";
import { ACCESS_RECONCILE_MS } from "../recovery.ts";
import { SessionProvisioning } from "../session-provisioning.ts";
import { SessionScopeRegistry } from "../session-scope-registry.ts";
import { AccessWindDown } from "./access-wind-down.ts";
import { BootResume } from "./boot-resume.ts";
import { CaptureReaper } from "./capture-reaper.ts";
import { ExternalAgentObserver } from "./external-agents.ts";
import { Retirements } from "./retirements.ts";

/** Builds RecoveryBoot: runs its boot work, then forks its sweeps into the layer's scope. */
const boot: Effect.Effect<
  void,
  never,
  | SessionPrincipals
  | Scope.Scope
  | SealantPlatformServices
  | CaptureDrainPolicy
  | ServiceForwardsRepo
  | ExecutorEndWrites
  | ServicesRepo
  | ExecutorWiring
  | ExecutorPickups
  | HarnessLayoutConfig
  | PreReleaseMigration
  | ExecutorLayouts
  | ProcessWatch
  | SessionReconciles
  | ModeSwitches
  | AccessWindDown
  | SessionProvisioning
  | HotSessionClaims
  | HotPoolReconciles
  | BootResume
  | Retirements
  | CaptureReaper
  | ExternalAgentObserver
  | HarnessLayoutsRepo
  | SessionListsRepo
  | SessionsRepo
  | SessionProcessesRepo
> = Effect.gen(function* () {
  // Capture the layer's clock for synchronous protocol callbacks as well as engine effects.
  // Epoch milliseconds remain comparable with persisted records and platform timestamps.
  const clock = yield* Clock.Clock;
  const scope = yield* Effect.scope;
  const sealantWorkspaces = yield* SealantWorkspaces;
  const drainPolicy = yield* CaptureDrainPolicy;
  const sessionLists = yield* SessionListsRepo;
  const sessions = yield* SessionsRepo;
  const processes = yield* SessionProcessesRepo;
  const services = yield* ServicesRepo;
  const serviceForwards = yield* ServiceForwardsRepo;
  const launchSockets = yield* LaunchExecutorSockets;
  // Per-person harness homes (docs/adr/0016), `MEND_HARNESS_LAYOUT=person` unless the operator
  // opts out: with `MEND_HARNESS_LAYOUT=shared` and no worktree recorded `person`, a launch
  // reads one row here and runs as before.
  const harnessLayouts = yield* HarnessLayoutsRepo;
  const harnessLayoutConfig = yield* HarnessLayoutConfig;
  const { capture, owned, detach } = yield* SessionPrincipals;
  const { returnToConversation } = yield* ModeSwitches;
  const { rebindExecutorScopes } = yield* HotSessionClaims;
  const { hotPoolSweep } = yield* HotPoolReconciles;
  const { reconcileLoginsAtStartup } = yield* SessionProvisioning;
  const { pickups, identityAnswers } = yield* ExecutorPickups;
  const { renewWorkspaceLease } = yield* ExecutorWiring;
  const { bootSwept, recovering, resume } = yield* BootResume;
  const { reapWorkspaceProcesses } = yield* ProcessWatch;
  const { removeIfRequested } = yield* ExecutorEndWrites;
  const { sweepWorkspace, stopWorkspaceIfUnleased } = yield* SessionReconciles;
  const { layoutSteps } = yield* ExecutorLayouts;
  const { forkMigration } = yield* PreReleaseMigration;
  const { sweepRetirements } = yield* Retirements;
  const { captureReaper } = yield* CaptureReaper;
  const { reconcileAccess } = yield* AccessWindDown;
  const { observeExternalAgents } = yield* ExternalAgentObserver;

  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      pickups.clear();
      identityAnswers.clear();
    }),
  );

  /** Renew each current workspace exactly once when any process or selected forward leases it. */
  const retainedWorkspaceSweep = Effect.fn("SessionEngine.retainedWorkspaceSweep")(function* () {
    const owners = new Map<SealantWorkspaceId, SessionId>();
    for (const process of yield* processes.listLive()) {
      owners.set(process.sealantWorkspaceId, process.sessionId);
    }

    const allServices = yield* services.listAll();
    const selectedForwardOwners = new Map<ServiceForwardId, SessionId>();
    for (const service of allServices) {
      if (service.currentForwardId !== null) {
        selectedForwardOwners.set(service.currentForwardId, service.sessionId);
      }
    }
    for (const forward of yield* serviceForwards.listOpen()) {
      const sessionId = selectedForwardOwners.get(forward.id);
      if (sessionId !== undefined) owners.set(forward.sealantWorkspaceId, sessionId);
    }

    yield* Effect.forEach(
      owners,
      ([workspaceId, sessionId]) => owned(sessionId)(renewWorkspaceLease(sessionId, workspaceId)),
      { concurrency: 4, discard: true },
    );
  });

  /**
   * Settle-time sweeps are forked fibers; a process restart kills them and
   * the workspace outlives its session. Every boot finishes the job for
   * recently settled sessions whose workspace is still alive — a late
   * harvest rescues any transcript the dead fiber missed, then the reap
   * lands. The platform TTL remains the belt for anything older.
   */
  const sweepLeftovers = Effect.fn("SessionEngine.sweepLeftovers")(function* () {
    const settled = yield* sessionLists.listRecentlySettled();
    for (const session of settled) {
      if (session.sealantWorkspaceId === null) continue;
      // The boot pass forked this session's whole tail itself, or a protocol recovery holds
      // the session: neither is a leftover.
      if (bootSwept.has(session.id) || recovering.has(session.id)) continue;
      const workspaceId = session.sealantWorkspaceId;
      const sweepIfAlive = Effect.gen(function* () {
        const status = yield* sealantWorkspaces.workspaceStatus(workspaceId);
        // Read again once the platform answered: a session a recovery reopened meanwhile, or
        // whose row moved to another executor, is live work, not a leftover.
        const current = yield* sessions.byId(session.id);
        if (
          current.settledAt === null ||
          current.sealantWorkspaceId !== workspaceId ||
          recovering.has(session.id)
        ) {
          return;
        }
        if (status !== "queued" && status !== "running" && status !== "ready") {
          // The container is gone (stopped externally or reaped by TTL) —
          // no process row for it can still be live. Reconcile the leases.
          yield* reapWorkspaceProcesses(workspaceId);
          yield* removeIfRequested(session.id);
          return;
        }
        yield* Effect.logInfo("session engine: reaping leftover workspace").pipe(
          Effect.annotateLogs({ sessionId: session.id, workspaceId }),
        );
        yield* sweepWorkspace(session.id);
      }).pipe(
        asSealantUser(session.ownerUserId),
        survivePass("session engine: leftover workspace check failed", {
          sessionId: session.id,
          workspaceId,
        }),
        // One trace per leftover, linked to the boot pass that found it.
        inOwnTrace("mend.workspace.check_leftover", {
          attributes: { "mend.session_id": session.id, "sealant.workspace_id": workspaceId },
        }),
      );
      yield* forkSealantBackground(sweepIfAlive, scope);
    }
    // A removal asked before the restart waits on its workspace; the co-located store has no
    // reaper to take it up (capture mode's does, after its drain).
    if (capture === null) {
      for (const session of yield* sessions.listRemovalRequested()) {
        yield* forkSealantBackground(
          stopWorkspaceIfUnleased(session.id).pipe(asSealantUser(session.ownerUserId)),
          scope,
        );
      }
    }
  });

  // A restarted Mend (an upgrade recreates its container) serves again the sockets of every
  // executor still running: its own executors' channels to it, which nothing else re-opens.
  // Done before `resume`, which talks to those executors; bounded, so a control plane that does
  // not answer delays the boot by at most a minute and the rest bind at their next claim.
  if (launchSockets !== null) {
    yield* rebindExecutorScopes().pipe(
      withSealantRequestPriority("normal"),
      Effect.timeoutOption(Duration.minutes(1)),
      catchUnlessInterrupted((cause) =>
        Effect.logWarning("session engine: executor sockets not all served again at boot").pipe(
          Effect.annotateLogs({ cause: String(cause) }),
        ),
      ),
    );
  }

  yield* resume();

  yield* forkSealantBackground(sweepLeftovers(), scope);

  // Ordinary retained workspaces have their own boot-and-heartbeat renewal. This pass runs
  // immediately, then every ten minutes, independently of hot-pool reconciliation.
  yield* forkSealantBackground(
    retainedWorkspaceSweep().pipe(
      survivePass("session engine: retained workspace sweep failed"),
      Effect.repeat(Schedule.spaced(Duration.minutes(10))),
      quietWhenIdle,
    ),
    scope,
  );

  // The pool's boot pass runs after `resume` has settled stranded sessions (so abandoned
  // claims read as settled), then repeats as the TTL-refresh heartbeat.
  yield* forkSealantBackground(
    hotPoolSweep().pipe(
      survivePass("session engine: hot pool sweep failed"),
      Effect.repeat(Schedule.spaced(Duration.minutes(10))),
      quietWhenIdle,
    ),
    scope,
  );

  // Per-person harness homes (docs/adr/0016, decision 5): at startup, what sealant keeps in the
  // homes of each live person executor is what Mend knows it holds, and a home whose person
  // has nothing live there is released. With the flag off and nothing recorded, nothing runs.
  if (capture !== null && layoutSteps.personPossible()) {
    yield* forkSealantBackground(
      reconcileLoginsAtStartup().pipe(inOwnTrace("mend.session.reconcile_logins")),
      scope,
    );
    // The migration of old shared homes (decision 14): a worktree that runs per person and
    // has no final run yet (a restart between its first person launch and the run) is
    // migrated now, off every launch path.
    yield* forkSealantBackground(
      harnessLayouts
        .worktreesAwaitingMigration()
        .pipe(Effect.flatMap((worktreeIds) => Effect.forEach(worktreeIds, forkMigration))),
      scope,
    );
  }

  // Pre-release executors (decision 14): with the flag on, every live shared executor whose
  // worktree's next launch would be person is marked to retire, and replaced once nothing
  // would stop that anyone would miss. With the flag off, nothing runs.
  if (capture !== null && harnessLayoutConfig.flag === "person") {
    // A replacement a crash or a restart left `retiring` goes back to `marked` at once.
    yield* forkSealantBackground(
      sweepRetirements(false, true).pipe(
        catchUnlessInterrupted((cause) =>
          Effect.logWarning("session engine: retiring executors were not recovered").pipe(
            Effect.annotateLogs({ cause: Cause.pretty(cause) }),
          ),
        ),
      ),
      scope,
    );
    // The first look one interval after boot: a launch resumed at boot is never raced.
    yield* forkSealantBackground(
      Effect.sleep(Duration.seconds(LEASE_REAPER_INTERVAL_SECONDS)).pipe(
        Effect.andThen(
          sweepRetirements(true).pipe(
            survivePass("session engine: the retirement sweep failed"),
            Effect.repeat(Schedule.spaced(Duration.seconds(LEASE_REAPER_INTERVAL_SECONDS))),
          ),
        ),
        // A pass that retired nothing leaves no trace (SLNT-1404).
        quietWhenIdle,
      ),
      scope,
    );
  }

  let lastAccessReconcile = Number.NEGATIVE_INFINITY;

  // Capture mode: the lease reaper (expiry → confirmed platform termination → the session
  // settles honestly; the next resume is a pickup) and replacement before the 8 h cap.
  if (capture !== null) {
    yield* forkSealantBackground(
      captureReaper().pipe(
        // Whoever lost access has nothing left running (review 2 of mend#558, P2-1): at boot,
        // then once a minute, not on every tick.
        Effect.andThen(
          Effect.suspend(() => {
            const now = clock.currentTimeMillisUnsafe();
            if (now - lastAccessReconcile < ACCESS_RECONCILE_MS) return Effect.void;
            lastAccessReconcile = now;
            return reconcileAccess();
          }).pipe(
            catchUnlessInterrupted((cause) =>
              Effect.logWarning("session engine: access reconciliation failed").pipe(
                Effect.annotateLogs({ cause: Cause.pretty(cause) }),
              ),
            ),
          ),
        ),
        survivePass("session engine: capture reaper failed"),
        Effect.repeat(Schedule.spaced(drainPolicy.reaperInterval)),
        // A pass that reaped nothing leaves no trace (SLNT-1404).
        quietWhenIdle,
      ),
      scope,
    );
  }

  // The external-agent sensor: cheap fs stats over mounted harness homes, or a head capture's
  // listing read only when the head moved, so a tight cadence — an observed agent should
  // appear well before its first turn completes.
  yield* forkSealantBackground(
    observeExternalAgents().pipe(
      survivePass("session engine: external-agent observation failed"),
      Effect.repeat(Schedule.spaced(Duration.seconds(20))),
      // A look that saw no new agent leaves no trace (SLNT-1404).
      quietWhenIdle,
    ),
    scope,
  );

  // After a restart no terminal is open on anything yet (SLNT-1235): every session taken over
  // from a conversation whose terminal stays closed past the grace goes back to being one.
  yield* detach(
    Effect.sleep(TERMINAL_RETURN_GRACE).pipe(
      Effect.andThen(processes.listLive()),
      Effect.flatMap((live) =>
        Effect.forEach(
          live.filter((process) => process.kind === "agent-pty"),
          (process) =>
            returnToConversation(process.id).pipe(
              Effect.ignore({
                log: "Warn",
                message: "session engine: return to conversation failed; skipped",
              }),
            ),
          { discard: true },
        ),
      ),
    ),
  );
});

/**
 * Boot recovery and the engine's background sweeps: executor sockets served again, sessions
 * resumed, leftovers swept, then the reapers and observers on their schedules.
 */
export const RecoveryBootLayer: Layer.Layer<
  never,
  never,
  | SessionControlEventsRepo
  | SessionScopeRegistry
  | DeploymentConfig
  | OrganizationSettingsRepo
  | CaptureRuntime
  | NetworkConfig
  | SealantPlatformServices
  | CaptureDrainPolicy
  | ServiceForwardsRepo
  | SessionChannelTokensRepo
  | ServicesRepo
  | SetupRunsRepo
  | McpServersRepo
  | DopplerRepo
  | UserGitAuthorRepo
  | HarnessLayoutConfig
  | WorktreesRepo
  | HotWorkspacesRepo
  | SessionRepository
  | UserAgentLoginsRepo
  | PersonLayoutPlatform
  | ResourceRuntime
  | EventPublisher
  | WorkspaceCaller
  | PreviewUrls
  | ServiceObservationsRepo
  | ServiceHost
  | ForwardAdapter
  | CheckpointsRepo
  | SecretCipher
  | ProjectServiceRecipesRepo
  | SessionRunsRepo
  | SessionPagesRepo
  | WorktreeChangesRepo
  | WorktreeReads
  | RemovalFencesRepo
  | SourcePolicy
  | InstanceRolesRepo
  | MendKeys
  | AgentBridge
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
  | ProtocolHost
  | ProtocolTurns
  | WorkspaceGitHooks
  | SessionSocketHost
  | WorkspaceHostUserNamespaces
  | AccessPolicies
  | SessionGitOpsRepo
  | AuditEventsRepo
  | MessageSettingsRepo
  | OrganizationMembersRepo
  | OrganizationsRepo
  | PreviewsRepo
  | PreviewControlsRepo
  | HarnessLayoutsRepo
  | ExecutorRetirementsRepo
  | LinuxIdentitiesRepo
  | SharedConversationsRepo
  | AgentMemoryRepo
  | AgentMemoryHomesRepo
  | SessionHistoryRepo
  | SessionRollbacksRepo
  | CaptureRetentionRepo
  | SessionExecutorsRepo
  | SessionLaunchRecordsRepo
  | SessionLifecycleRepo
  | SessionListsRepo
  | SessionCaptureDrainsRepo
  | SessionCaptureObservationsRepo
  | SessionExecutorEvidenceRepo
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
  | ComputePlacement
  | ProjectRepositories
> = Layer.effectDiscard(boot).pipe(
  Layer.provide(
    Layer.mergeAll(
      SessionPrincipals.layer,
      ExecutorEndWrites.layer,
      ExecutorWiring.layer,
      ExecutorPickups.layer,
      PreReleaseMigration.layer,
      ExecutorLayouts.layer,
      ProcessWatch.layer,
      SessionReconciles.layer,
      ModeSwitches.layer,
      AccessWindDown.layer,
      SessionProvisioning.layer,
      HotSessionClaims.layer,
      HotPoolReconciles.layer,
      BootResume.layer,
      Retirements.layer,
      CaptureReaper.layer,
      ExternalAgentObserver.layer,
    ),
  ),
);
