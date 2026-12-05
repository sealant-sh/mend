import {
  whileAdmitted,
  RemovalFencesRepo,
  type AuditEventsRepo,
  type SessionChannelTokensRepo,
  AgentConversationRepo,
  type MessageSettingsRepo,
  SessionsRepo,
  type HotWorkspacesRepo,
  type BoatKeysRepo,
  type UserDotfilesRepo,
  type UserGitAuthorRepo,
  type UserAgentLoginsRepo,
  type SkillsRepo,
  type PiProfilesRepo,
  type AgentMemoryRepo,
  type SecretFilesRepo,
  type McpServersRepo,
  type DopplerRepo,
  type SessionRunsRepo,
  SessionProcessesRepo,
  type SessionPagesRepo,
  type ServicesRepo,
  type SetupRunsRepo,
  type ServiceForwardsRepo,
  type ServiceObservationsRepo,
  ProjectsRepo,
  type WorktreeChangesRepo,
  WorktreesRepo,
  type CheckpointsRepo,
  type SessionHistoryRepo,
  type ImportedConversationsRepo,
  type ReferencesRepo,
  type ProjectMountsRepo,
  type ProjectLinksRepo,
  type SessionRepositoriesRepo,
  type OrganizationSettingsRepo,
  type OrganizationsRepo,
  type FoldersRepo,
  type ProjectClusterBindingsRepo,
  type ProjectEnvironmentRepo,
  type ProjectSecretsRepo,
  type ProjectServiceRecipesRepo,
  type PreviewsRepo,
  type ScreensRepo,
  type SessionGitOpsRepo,
  type InstanceRolesRepo,
  type HarnessLayoutsRepo,
  type EventPublisher,
  EngineLease,
} from "@mend/db";
import { type SessionId } from "@mend/domain";
import { WAITING_TURN_IN_TERMINAL } from "@mend/domain/workbench";
import { type NetworkConfig } from "@mend/network";
import {
  withInteractiveSealant,
  asSealantUser,
  type SealantClient,
  type PersonLayoutPlatform,
} from "@mend/sealant";
import {
  type DeploymentConfig,
  type DotfilesStore,
  type SecretCipher,
  type MendKeys,
  type AgentBridge,
  type SourcePolicy,
} from "@mend/store";
import { Effect, Fiber, Layer, Scope } from "effect";

import { type AccessPolicies, type AccessPolicyStore } from "./access-policy.ts";
import { type CaptureRuntime, type CaptureDrainPolicy } from "./capture-runtime.ts";
import { type DotfilesCloner } from "./dotfiles.ts";
import { LaunchRegistry } from "./engine/capture/launch-registry.ts";
import { SessionGates } from "./engine/capture/session-gates.ts";
import { SessionLiveness } from "./engine/conversation-state/session-liveness.ts";
import { SteeringRefusals } from "./engine/conversation-state/steering-refusals.ts";
import { Conversations } from "./engine/conversations.ts";
import { ConversationMessages } from "./engine/conversations/conversation-messages.ts";
import { WorkspaceWakes } from "./engine/conversations/workspace-wakes.ts";
import { SYSTEM_START } from "./engine/deliveries.ts";
import { ChangeCheckpoints } from "./engine/deliveries/change-checkpoints.ts";
import { SessionRollbacks } from "./engine/deliveries/session-rollbacks.ts";
import { WorktreeGitActions } from "./engine/deliveries/worktree-git-actions.ts";
import { ProcessWatch } from "./engine/drains/process-watch.ts";
import { SessionReconciles } from "./engine/drains/session-reconciles.ts";
import { HoldUnsupportedError, SessionResumeRefusedError } from "./engine/errors.ts";
import { ExecutorLayouts } from "./engine/executors/layouts.ts";
import { PreReleaseMigration } from "./engine/executors/pre-release-migration.ts";
import { Transcripts } from "./engine/executors/transcripts.ts";
import { WorktreeCreation } from "./engine/executors/worktree-creation.ts";
import { HotPoolReconciles } from "./engine/hot-pool/hot-pool-reconciles.ts";
import { FreshLaunches } from "./engine/launches/fresh-launch.ts";
import { LaunchGating } from "./engine/launches/gate.ts";
import { ModeSwitches } from "./engine/launches/mode-switch.ts";
import { ProcessOwnership } from "./engine/launches/process-ownership.ts";
import { ProtocolLaunches } from "./engine/launches/protocol-launch.ts";
import { StopRuns } from "./engine/launches/stop-runs.ts";
import { SessionStops } from "./engine/launches/stop.ts";
import { SessionPrincipals } from "./engine/principals.ts";
import {
  refuseUnsupportedProject,
  SessionRepositoryLinks,
} from "./engine/provisioning/session-repositories.ts";
import { AccessWindDown } from "./engine/recovery/access-wind-down.ts";
import { RecoveryBootLayer } from "./engine/recovery/boot.ts";
import { CaptureReaper } from "./engine/recovery/capture-reaper.ts";
import { CaptureStatusReads } from "./engine/recovery/capture-status-reads.ts";
import { ExternalAgentObserver } from "./engine/recovery/external-agents.ts";
import { RetirementChecks } from "./engine/recovery/retirement-checks.ts";
import { Retirements } from "./engine/recovery/retirements.ts";
import { SessionDiscards } from "./engine/recovery/session-discards.ts";
import { type SessionBusyError } from "./engine/refusals.ts";
import { planKey } from "./engine/service-starts.ts";
import { ServiceAttempts } from "./engine/service-starts/service-attempts.ts";
import { ServicePlanRuns } from "./engine/service-starts/service-plan-runs.ts";
import { ServiceStops } from "./engine/service-starts/service-stops.ts";
import { SessionEngine } from "./engine/service.ts";
import { IdlePreviewStops } from "./engine/services-and-previews/idle-preview-stops.ts";
import { PreviewPreparations } from "./engine/services-and-previews/preview-preparations.ts";
import { PreviewStarts } from "./engine/services-and-previews/preview-starts.ts";
import { SessionShells } from "./engine/services-and-previews/session-shells.ts";
import { SessionProvisioning } from "./engine/session-provisioning.ts";
import { SessionForks } from "./engine/session-provisioning/session-forks.ts";
import { SessionScopeRegistry } from "./engine/session-scope-registry.ts";
import { ServicePlanRegistry } from "./engine/workspace-services/service-plan-registry.ts";
import { ServiceRecipes } from "./engine/workspace-services/service-recipes.ts";
import { ServiceRecords } from "./engine/workspace-services/service-records.ts";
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

/**
 * A resume refused because the session's agent is live or another launch of it is under way,
 * with the resume's own tag; any other busy session as it is.
 */
const resumeRefusalOf = (
  sessionId: SessionId,
  error: SessionBusyError,
): SessionResumeRefusedError | SessionBusyError =>
  error.reason === "agent-live" || error.reason === "launch-under-way"
    ? new SessionResumeRefusedError({ sessionId, reason: error.reason, message: error.message })
    : error;

type SessionEngineRequirements =
  | AccessPolicies
  | EventPublisher
  | AccessPolicyStore
  | ResourceRuntime
  | ResourceStatusReads
  | RemovalFencesRepo
  | SealantClient
  | WorkspaceCaller
  | AuditEventsRepo
  | CaptureRuntime
  | CaptureDrainPolicy
  | SessionChannelTokensRepo
  | DeploymentConfig
  | AgentConversationRepo
  | MessageSettingsRepo
  | ProtocolHost
  | SessionsRepo
  | HotWorkspacesRepo
  | BoatKeysRepo
  | UserDotfilesRepo
  | UserGitAuthorRepo
  | UserAgentLoginsRepo
  | DotfilesStore
  | DotfilesCloner
  | SkillsRepo
  | PiProfilesRepo
  | AgentMemoryRepo
  | SecretFilesRepo
  | McpServersRepo
  | DopplerRepo
  | SessionRunsRepo
  | SessionProcessesRepo
  | SessionPagesRepo
  | ServicesRepo
  | SetupRunsRepo
  | ServiceForwardsRepo
  | ServiceObservationsRepo
  | ServiceHost
  | ForwardAdapter
  | SessionSocketHost
  | ProjectsRepo
  | WorktreeChangesRepo
  | WorktreesRepo
  | CheckpointsRepo
  | SessionHistoryRepo
  | ImportedConversationsRepo
  | ReferencesRepo
  | ProjectMountsRepo
  | ProjectLinksRepo
  | SessionRepositoriesRepo
  | OrganizationSettingsRepo
  | OrganizationsRepo
  | FoldersRepo
  | ProjectClusterBindingsRepo
  | ProjectEnvironmentRepo
  | ProjectSecretsRepo
  | SecretCipher
  | ProjectServiceRecipesRepo
  | PreviewsRepo
  | ScreensRepo
  | SessionRepository
  | SessionGitOpsRepo
  | MendKeys
  | AgentBridge
  | SourcePolicy
  | InstanceRolesRepo
  | WorkspaceGitHooks
  | HarnessLayoutsRepo
  | PersonLayoutPlatform
  | HarnessLayoutConfig
  | WorkspaceHostUserNamespaces
  | PreviewUrls
  | NetworkConfig
  | WorktreeReads;

const interactive =
  <Args extends Array<unknown>, A, E, R>(call: (...args: Args) => Effect.Effect<A, E, R>) =>
  (...args: Args) =>
    call(...args).pipe(withInteractiveSealant);

const make: Effect.Effect<
  SessionEngine["Service"],
  never,
  | AgentConversationRepo
  | SessionsRepo
  | SessionProcessesRepo
  | ProjectsRepo
  | WorktreesRepo
  | RemovalFencesRepo
  | SessionPrincipals
  | SessionGates
  | LaunchRegistry
  | WorktreeCreation
  | PreReleaseMigration
  | ExecutorLayouts
  | Transcripts
  | SessionRepositoryLinks
  | SteeringRefusals
  | SessionLiveness
  | ServiceRecords
  | ServiceRecipes
  | ServicePlanRegistry
  | ProcessWatch
  | ServiceAttempts
  | ServicePlanRuns
  | ServiceStops
  | LaunchGating
  | FreshLaunches
  | ProtocolLaunches
  | StopRuns
  | SessionStops
  | ProcessOwnership
  | ModeSwitches
  | HotPoolReconciles
  | SessionForks
  | SessionProvisioning
  | Conversations
  | ConversationMessages
  | WorkspaceWakes
  | SessionRollbacks
  | ChangeCheckpoints
  | WorktreeGitActions
  | SessionShells
  | PreviewPreparations
  | IdlePreviewStops
  | PreviewStarts
  | ExternalAgentObserver
  | CaptureReaper
  | RetirementChecks
  | Retirements
  | SessionDiscards
  | CaptureStatusReads
  | AccessWindDown
  | Scope.Scope
> = Effect.gen(function* () {
  const scope = yield* Effect.scope;

  const conversations = yield* AgentConversationRepo;

  const sessions = yield* SessionsRepo;

  const processes = yield* SessionProcessesRepo;

  const projects = yield* ProjectsRepo;

  const worktreesRepo = yield* WorktreesRepo;

  const removalFences = yield* RemovalFencesRepo;
  const { owned, detach, capture } = yield* SessionPrincipals;
  const { launchGate, stoppedDuringLaunch } = yield* SessionGates;
  const { screenPasswords } = yield* LaunchRegistry;
  const { completeWorktreeCreation } = yield* WorktreeCreation;
  const { migratePreReleaseMemory } = yield* PreReleaseMigration;
  const { layoutSteps } = yield* ExecutorLayouts;
  const { transcript } = yield* Transcripts;
  const { listRepositories, addableProjects, addRepository } = yield* SessionRepositoryLinks;
  const { steeringRefusal } = yield* SteeringRefusals;
  const { stopSessionReachOf } = yield* SessionLiveness;
  const { addService } = yield* ServiceRecords;
  const { listServiceRecipes } = yield* ServiceRecipes;
  const { servicePlans, stopPlans } = yield* ServicePlanRegistry;
  const { screenProcess, stopShell } = yield* ProcessWatch;
  const { runService } = yield* ServiceAttempts;
  const { runServiceRecipe } = yield* ServicePlanRuns;
  const { restartService, stopService, stopServices } = yield* ServiceStops;
  const { detached, admittedLaunch, oneLaunch, queuedLaunch, gatedLaunch } = yield* LaunchGating;
  const { launch } = yield* FreshLaunches;
  const { launchProtocol, resumeSession } = yield* ProtocolLaunches;
  const { stop } = yield* StopRuns;
  const { stopSession } = yield* SessionStops;
  const { ownedByProcess, ownedByService } = yield* ProcessOwnership;
  const { switchMode } = yield* ModeSwitches;
  const { requestHotReconcile, changingBoatKey } = yield* HotPoolReconciles;
  const { forkSession } = yield* SessionForks;
  const {
    provision,
    ensureWorktreeIn,
    provisionInWorktree,
    attachRun,
    withWorktreeGit,
    acceptStart,
  } = yield* SessionProvisioning;
  const {
    submitTurn,
    steerTurn,
    interruptTurn,
    respondRequest,
    conversationWait,
    endBackgroundWork,
    cancelSteeredTurns,
    cancelQueuedTurnsBy,
    storePastedImage,
  } = yield* Conversations;
  const { sendMessage, launchFollowUp } = yield* ConversationMessages;
  const { wakeWorkspace, holdWorkspace } = yield* WorkspaceWakes;
  const { rollbackSession, recoverRollback } = yield* SessionRollbacks;
  const { checkpointNow, landingCheckpoint, flushCaptures } = yield* ChangeCheckpoints;
  const {
    changeWorktreeBranch: editWorktreeBranch,
    commitWorktree: commitWorktreeAsOwner,
    restoreCheckpoint: restoreCheckpointAsOwner,
    pullWorktree: pullWorktreeAsOwner,
    writeWorktreeFile,
  } = yield* WorktreeGitActions;
  const { openShell, wakeScreen, renameShell, terminalClient, personTyped } = yield* SessionShells;
  const { serviceDeclarations, preparePreview } = yield* PreviewPreparations;
  const { stopIdlePreview } = yield* IdlePreviewStops;
  const { ensurePreviewRunning } = yield* PreviewStarts;
  const { observeExternalAgents } = yield* ExternalAgentObserver;
  const { captureReaper } = yield* CaptureReaper;
  const { preReleaseMemory, steersPerPerson, workspaceRetirement } = yield* RetirementChecks;
  const { sweepRetirements, replaceWorkspaceNow } = yield* Retirements;
  const { discardUnsavedAndStop, removeWhenStopped } = yield* SessionDiscards;
  const { refreshCaptureStatus, readCaptures, captureHolds } = yield* CaptureStatusReads;
  const { windDownPerson, reconcileAccess } = yield* AccessWindDown;

  // Every public verb about a session runs AS ITS OWNER (docs/SEALANT-IDENTITY.md): the
  // platform resources belong to the owner's Sealant user, whoever is at the keyboard.
  // Fibers forked underneath inherit the principal.
  return {
    rollbackSession: interactive(rollbackSession),
    recoverRollback: interactive(recoverRollback),
    forkSession: interactive(forkSession),
    provision: interactive(provision),
    ensureWorktree: (projectId, input, ownerUserId) =>
      projects
        .byId(projectId)
        .pipe(Effect.flatMap((project) => ensureWorktreeIn(project, input, ownerUserId)))
        .pipe(withInteractiveSealant),
    provisionSessionIn: (worktreeId, input) =>
      Effect.gen(function* () {
        const worktree = yield* worktreesRepo.byId(worktreeId);
        const project = yield* projects.byId(worktree.projectId);
        yield* refuseUnsupportedProject(project);
        yield* completeWorktreeCreation(project, worktree);
        return yield* provisionInWorktree(project, worktree, input);
      })
        .pipe(asSealantUser(input.ownerUserId))
        .pipe(withInteractiveSealant),
    attachRun: (sessionId, sealantRunId, workspaceId) =>
      owned(sessionId)(attachRun(sessionId, sealantRunId, workspaceId)),
    detach,
    // A launch the owner stopped is not read as starting: the stop settled the session, and
    // the launch only stands down (RC 3: `starting` for minutes after `✓ stopped`, while
    // its image build ran on). A new launch waiting for that teardown does read starting.
    launchUnderWay: (sessionId) =>
      launchGate.waitingForRelease(sessionId) ||
      (launchGate.underWay(sessionId) && !stoppedDuringLaunch(sessionId)),
    awaitLaunch: (sessionId) => launchGate.runWhenFree(sessionId)(Effect.void),
    launch: (sessionId, argv, admission) =>
      detached(
        owned(sessionId)(
          admittedLaunch(
            sessionId,
            admission,
          )(
            // The agent runs in a terminal: what waited for a conversation never goes to it.
            conversations
              .endWaitingTurns(sessionId, { status: "failed", error: WAITING_TURN_IN_TERMINAL })
              .pipe(Effect.andThen(launch(sessionId, argv))),
          ),
        ),
      ).pipe(withInteractiveSealant),
    launchProtocol: (
      sessionId,
      start,
      author,
      launchCorrelationId,
      forceFreshWorkspace,
      admission,
    ) =>
      detached(
        owned(sessionId)(
          admittedLaunch(
            sessionId,
            admission,
          )(launchProtocol(sessionId, start, author, launchCorrelationId, forceFreshWorkspace)),
        ),
      ).pipe(withInteractiveSealant),
    submitTurn: (sessionId, input, author, selection) =>
      submitTurn(sessionId, input, author, selection).pipe(withInteractiveSealant),
    sendMessage: interactive(sendMessage),
    steerTurn: interactive(steerTurn),
    interruptTurn: interactive(interruptTurn),
    respondRequest: interactive(respondRequest),
    conversationWait,
    endBackgroundWork: interactive(endBackgroundWork),
    cancelSteeredTurns,
    cancelQueuedTurnsBy,
    steeringRefusal,
    launchFollowUp: (sessionId, instruction, launchCorrelationId, author) =>
      detached(
        owned(sessionId)(
          oneLaunch(sessionId)(launchFollowUp(sessionId, instruction, launchCorrelationId, author)),
        ),
      ).pipe(withInteractiveSealant),
    reconcileHotSessions: requestHotReconcile,
    changingBoatKey,
    checkpointNow: (sessionId, trigger) =>
      owned(sessionId)(checkpointNow(sessionId, trigger)).pipe(withInteractiveSealant),
    landingCheckpoint: (sessionId, trigger) =>
      owned(sessionId)(landingCheckpoint(sessionId, trigger)).pipe(withInteractiveSealant),
    flushCaptures: (sessionId, why) =>
      owned(sessionId)(flushCaptures(sessionId, why)).pipe(withInteractiveSealant),
    stop: (sessionId, summary) =>
      owned(sessionId)(
        launchGate.cancelWaiting(sessionId).pipe(Effect.andThen(stop(sessionId, summary ?? null))),
      ).pipe(withInteractiveSealant),
    stopSession: (sessionId, cause) =>
      owned(sessionId)(
        launchGate.cancelWaiting(sessionId).pipe(Effect.andThen(stopSession(sessionId, cause))),
      ).pipe(withInteractiveSealant),
    stopSessionReach: (sessionId) =>
      sessions.byId(sessionId).pipe(Effect.flatMap(stopSessionReachOf)),
    changeWorktreeBranch: editWorktreeBranch,
    commitWorktree: commitWorktreeAsOwner,
    restoreCheckpoint: restoreCheckpointAsOwner,
    pullWorktree: pullWorktreeAsOwner,
    withWorktreeGit,
    openShell: (sessionId, openedBy) =>
      owned(sessionId)(openShell(sessionId, openedBy)).pipe(withInteractiveSealant),
    // Detached like the other launch verbs: a caller that goes away (a preview request whose
    // client hung up) only stops waiting, and the workspace it started still comes up.
    wakeWorkspace: (sessionId, options) =>
      detached(
        whileAdmitted(
          removalFences,
          sessionId,
          oneLaunch(sessionId)(wakeWorkspace(sessionId, options)),
        ),
      ).pipe(withInteractiveSealant),
    startScreen: (sessionId) =>
      owned(sessionId)(
        whileAdmitted(removalFences, sessionId, screenProcess.start(sessionId)),
      ).pipe(withInteractiveSealant),
    wakeScreen: (sessionId) =>
      detached(owned(sessionId)(queuedLaunch(sessionId)(wakeScreen(sessionId)))).pipe(
        withInteractiveSealant,
      ),
    stopScreen: (sessionId, reason) =>
      owned(sessionId)(screenProcess.stop(sessionId, reason)).pipe(withInteractiveSealant),
    screenPasswords: (sessionId) => Effect.sync(() => screenPasswords.of(sessionId)),
    rekeyScreen: (sessionId) =>
      owned(sessionId)(screenProcess.rekey(sessionId)).pipe(withInteractiveSealant),
    stopShell: (processId) =>
      ownedByProcess(processId)(stopShell(processId)).pipe(withInteractiveSealant),
    renameShell: (processId, label) => ownedByProcess(processId)(renameShell(processId, label)),
    terminalClient,
    personTyped: (processId, typedAt) =>
      Effect.gen(function* () {
        const process = yield* processes.byId(processId);
        return process === null
          ? false
          : yield* whileAdmitted(removalFences, process.sessionId, personTyped(processId, typedAt));
      }),
    addService: (sessionId, ...rest) =>
      owned(sessionId)(
        whileAdmitted(removalFences, sessionId, addService(sessionId, ...rest)),
      ).pipe(withInteractiveSealant),
    runService: (sessionId, argv, port, name, protocol, browserScheme, cause, startId) =>
      owned(sessionId)(
        detached(
          Effect.flatMap(acceptStart(cause ?? SYSTEM_START), (accepted) =>
            runService(
              sessionId,
              argv,
              port,
              name,
              protocol ?? "tcp",
              browserScheme ?? null,
              "explicit-run",
              accepted,
              startId ?? null,
            ),
          ),
        ),
      ).pipe(withInteractiveSealant),
    listServiceRecipes: (sessionId) => owned(sessionId)(listServiceRecipes(sessionId)),
    serviceDeclarations: (sessionId) => owned(sessionId)(serviceDeclarations(sessionId)),
    runServiceRecipe: (sessionId, name, cause, startId, options) =>
      owned(sessionId)(
        Effect.flatMap(acceptStart(cause), (accepted) =>
          runServiceRecipe(
            sessionId,
            name,
            accepted,
            startId ?? null,
            options?.setupAgain === true,
          ),
        ),
      ).pipe(withInteractiveSealant),
    serviceStartProgress: (sessionId, startId) =>
      owned(sessionId)(
        sessions
          .byId(sessionId)
          .pipe(Effect.as(servicePlans.get(planKey(sessionId, startId))?.progress ?? null)),
      ),
    // A start's two halves are one transition: a caller that leaves interrupts only its wait.
    restartService: (serviceId, cause) =>
      ownedByService(serviceId)(
        detached(
          Effect.flatMap(acceptStart(cause), (accepted) => restartService(serviceId, accepted)),
        ),
      ).pipe(withInteractiveSealant),
    stopIdlePreview,
    stopService: (serviceId, cause) =>
      ownedByService(serviceId)(stopService(serviceId, cause)).pipe(withInteractiveSealant),
    stopServices: (sessionId, cause) =>
      owned(sessionId)(stopServices(sessionId, cause)).pipe(withInteractiveSealant),
    stopServiceStarts: (sessionId, name, cause) =>
      owned(sessionId)(
        sessions.byId(sessionId).pipe(Effect.andThen(stopPlans(sessionId, name, cause))),
      ).pipe(withInteractiveSealant),
    ensurePreviewRunning: interactive(ensurePreviewRunning),
    // Detached like the other verbs, but a caller that gives up (its claim lost) ends its
    // preparation too, so the plan it follows starts nothing more (`abandonPlan`).
    preparePreview: (sessionId, turnId, report) =>
      owned(sessionId)(
        Effect.forkIn(preparePreview(sessionId, turnId, report), scope).pipe(
          Effect.flatMap((fiber) =>
            Fiber.join(fiber).pipe(Effect.onInterrupt(() => Fiber.interrupt(fiber))),
          ),
        ),
      ).pipe(withInteractiveSealant),
    storePastedImage: (sessionId, bytes, sender) =>
      owned(sessionId)(storePastedImage(sessionId, bytes, sender)).pipe(withInteractiveSealant),
    writeWorktreeFile: (sessionId, relative, contents, sender) =>
      owned(sessionId)(writeWorktreeFile(sessionId, relative, contents, sender)).pipe(
        withInteractiveSealant,
      ),
    listRepositories: (sessionId) => owned(sessionId)(listRepositories(sessionId)),
    addableProjects: (sessionId) => owned(sessionId)(addableProjects(sessionId)),
    addRepository: (sessionId, input) =>
      owned(sessionId)(addRepository(sessionId, input)).pipe(withInteractiveSealant),
    resumeSession: (sessionId, harness, fresh) =>
      detached(
        owned(sessionId)(oneLaunch(sessionId)(resumeSession(sessionId, harness, fresh))),
      ).pipe(
        Effect.catchTag("SessionBusyError", (error) =>
          Effect.fail(resumeRefusalOf(sessionId, error)),
        ),
        withInteractiveSealant,
      ),
    // A hold that finds another launch verb under way answers the session as it stands, and
    // settles nothing: that launch is the session's.
    holdWorkspace: (sessionId, slot) =>
      Effect.gen(function* () {
        if (capture === null)
          return yield* new HoldUnsupportedError({
            sessionId,
            message:
              "this server keeps worktrees in the co-located store, where a workspace is not held without its agent · nothing was started",
          });
        return yield* detached(
          owned(sessionId)(
            gatedLaunch(sessionId, sessions.byId(sessionId))(holdWorkspace(sessionId, slot)),
          ),
        );
      }).pipe(withInteractiveSealant),
    switchMode: (sessionId, to, start, author) =>
      detached(
        owned(sessionId)(oneLaunch(sessionId)(switchMode(sessionId, to, start, author))),
      ).pipe(withInteractiveSealant),
    observeExternalAgents,
    reapCaptureLeases: captureReaper,
    migratePreReleaseMemory,
    preReleaseMemory,
    steersPerPerson,
    personLayoutPossible: () => Effect.sync(() => capture !== null && layoutSteps.personPossible()),
    sweepRetirements: () => sweepRetirements(false),
    workspaceRetirement,
    replaceWorkspaceNow: interactive(replaceWorkspaceNow),
    discardUnsavedAndStop: (sessionId, discardedBy) =>
      owned(sessionId)(discardUnsavedAndStop(sessionId, discardedBy)).pipe(withInteractiveSealant),
    refreshCaptureStatus,
    readCaptures: (sessionId) => owned(sessionId)(readCaptures(sessionId)),
    removeWhenStopped: (sessionId) =>
      owned(sessionId)(removeWhenStopped(sessionId)).pipe(withInteractiveSealant),
    windDownPerson,
    reconcileAccess,
    captureHolds,
    transcript,
  };
});

/** The engine over its services, each built once: the facade callers yield. */
export const SessionEngineNoDeps: Layer.Layer<
  SessionEngine,
  never,
  | AgentConversationRepo
  | SessionsRepo
  | SessionProcessesRepo
  | ProjectsRepo
  | WorktreesRepo
  | RemovalFencesRepo
  | SessionPrincipals
  | SessionGates
  | LaunchRegistry
  | WorktreeCreation
  | PreReleaseMigration
  | ExecutorLayouts
  | Transcripts
  | SessionRepositoryLinks
  | SteeringRefusals
  | SessionLiveness
  | ServiceRecords
  | ServiceRecipes
  | ServicePlanRegistry
  | ProcessWatch
  | ServiceAttempts
  | ServicePlanRuns
  | ServiceStops
  | LaunchGating
  | FreshLaunches
  | ProtocolLaunches
  | StopRuns
  | SessionStops
  | ProcessOwnership
  | ModeSwitches
  | HotPoolReconciles
  | SessionForks
  | SessionProvisioning
  | Conversations
  | ConversationMessages
  | WorkspaceWakes
  | SessionRollbacks
  | ChangeCheckpoints
  | WorktreeGitActions
  | SessionShells
  | PreviewPreparations
  | IdlePreviewStops
  | PreviewStarts
  | ExternalAgentObserver
  | CaptureReaper
  | RetirementChecks
  | Retirements
  | SessionDiscards
  | CaptureStatusReads
  | AccessWindDown
> = Layer.effect(SessionEngine, make);

/**
 * The engine with its own services and per-session registry; the rest is the composition root's to
 * provide. Built only once this process holds the database's engine lock (`EngineLease`): boot
 * recovery, the reapers and every launch run under it, never beside another server's engine.
 */
export const SessionEngineLive: Layer.Layer<
  SessionEngine,
  never,
  SessionEngineRequirements | EngineLease
> = Layer.unwrap(
  Effect.gen(function* () {
    yield* EngineLease;
    return SessionEngineNoDeps.pipe(
      Layer.provide(
        Layer.mergeAll(
          SessionPrincipals.layer,
          SessionGates.layer,
          LaunchRegistry.layer,
          WorktreeCreation.layer,
          PreReleaseMigration.layer,
          ExecutorLayouts.layer,
          Transcripts.layer,
          SessionRepositoryLinks.layer,
          SteeringRefusals.layer,
          SessionLiveness.layer,
          ServiceRecords.layer,
          ServiceRecipes.layer,
          ServicePlanRegistry.layer,
          ProcessWatch.layer,
          SessionReconciles.layer,
          ServiceAttempts.layer,
          ServicePlanRuns.layer,
          ServiceStops.layer,
          LaunchGating.layer,
          FreshLaunches.layer,
          ProtocolLaunches.layer,
          StopRuns.layer,
          Layer.mergeAll(StopRuns.layer, SessionStops.layer),
          ProcessOwnership.layer,
          ModeSwitches.layer,
          HotPoolReconciles.layer,
          SessionForks.layer,
          Layer.mergeAll(SessionForks.layer, SessionProvisioning.layer),
          Layer.mergeAll(Conversations.layer, ConversationMessages.layer, WorkspaceWakes.layer),
          ConversationMessages.layer,
          WorkspaceWakes.layer,
          SessionRollbacks.layer,
          ChangeCheckpoints.layer,
          WorktreeGitActions.layer,
          SessionShells.layer,
          Layer.mergeAll(PreviewPreparations.layer, IdlePreviewStops.layer),
          IdlePreviewStops.layer,
          PreviewStarts.layer,
          ExternalAgentObserver.layer,
          CaptureReaper.layer,
          RetirementChecks.layer,
          Retirements.layer,
          SessionDiscards.layer,
          CaptureStatusReads.layer,
          AccessWindDown.layer,
          RecoveryBootLayer,
        ),
      ),
      Layer.provide(SessionScopeRegistry.layer),
    );
  }),
);
