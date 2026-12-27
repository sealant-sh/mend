import {
  SessionNotFoundError,
  whileAdmitted,
  SessionProcessesRepo,
  SessionExecutorsRepo,
  SessionsRepo,
  SessionCaptureDrainsRepo,
  SessionLaunchRecordsRepo,
  WorktreesRepo,
  ProjectRepositories,
  ProjectsRepo,
  HotWorkspacesRepo,
  SessionHistoryRepo,
  SharedConversationsRepo,
  ConversationDispatchRepo,
  ImportedConversationsRepo,
  RemovalFencesRepo,
  type ProjectNotFoundError,
  type OrganizationSettingsRepo,
  type ServiceForwardsRepo,
  type SetupRunsRepo,
  type EventPublisher,
  type DopplerRepo,
  type ServicesRepo,
  type ServiceObservationsRepo,
  type PreviewsRepo,
  type CheckpointsRepo,
  type OrganizationsRepo,
  type ProjectServiceRecipesRepo,
  type SessionChannelTokensRepo,
  type UserAgentLoginsRepo,
  type AgentMemoryRepo,
  type UserGitAuthorRepo,
  type McpServersRepo,
  type SessionRunsRepo,
  type SessionPagesRepo,
  type WorktreeChangesRepo,
  type InstanceRolesRepo,
  type BoatKeysRepo,
  type UserDotfilesRepo,
  type SkillsRepo,
  type PiProfilesRepo,
  type SecretFilesRepo,
  type ScreensRepo,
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
  type HarnessLayoutsRepo,
  type ExecutorRetirementsRepo,
  type LinuxIdentitiesRepo,
  type AgentMemoryHomesRepo,
  type SessionRollbacksRepo,
  type CaptureRetentionRepo,
  type SessionLifecycleRepo,
  type SessionListsRepo,
  type SessionCaptureObservationsRepo,
  type SessionExecutorEvidenceRepo,
  type ConversationAdmissionsRepo,
  type ConversationItemsRepo,
  type ConversationProtocolStateRepo,
  type ConversationRequestsRepo,
  type ConversationSteersRepo,
  type ConversationTerminalTurnsRepo,
  type ConversationTurnsRepo,
  type SessionRecoveryReadsRepo,
} from "@mend/db";
import { SessionId } from "@mend/domain";
import {
  agentStartingWords,
  LAUNCH_STARTING_AGENT,
  type Session,
  type HistoryAdmissionRefusedError,
} from "@mend/domain/workbench";
import type { NetworkConfig } from "@mend/network";
import {
  SealantPlatformError,
  forkSealantBackground,
  PersonLayoutPlatform,
  type SealantPlatformServices,
  SealantProcesses,
} from "@mend/sealant";
import {
  processStatePathOf,
  type DeploymentConfig,
  type SecretCipher,
  type SourcePolicy,
  type MendKeys,
  type AgentBridge,
  type DotfilesStore,
} from "@mend/store";
import { Effect, Cause, Exit, Clock, Context, Layer, type Scope } from "effect";

import type { AccessPolicyStore } from "../../access-policy.ts";
import { CaptureDrainPolicy, type CaptureRuntime } from "../../capture-runtime.ts";
import type { DotfilesResolveError, DotfilesCloner } from "../../dotfiles.ts";
import type { ForwardAdapter } from "../../forward.ts";
import { remoteSshRootWords, type HarnessLayoutConfig } from "../../harness-layout-steps.ts";
import { UNKNOWN_IMAGE_REASON } from "../../harness-layout.ts";
import {
  HarnessStateIOError,
  HarnessStateCommandError,
  type HarnessStateNotFoundError,
  type HarnessStateInvalidError,
} from "../../harness-state.ts";
import { WorkspaceHostUserNamespaces } from "../../host-user-namespaces.ts";
import { writeOpencodeLaunchSnapshot } from "../../opencode-state.ts";
import { ProtocolHost } from "../../protocol-host.ts";
import { protocolPipeOf } from "../../protocol-host/shared.ts";
import { ProtocolTurns } from "../../protocol-host/turns.ts";
import { ResourceRuntime } from "../../resources/runtime.ts";
import type { ResourceStatusReads } from "../../resources/status-reads.ts";
import type { ServiceHost } from "../../service-host.ts";
import type { PreviewUrls } from "../../service-launch.ts";
import type { SessionRepository } from "../../session-repository.ts";
import { SessionSocketHost } from "../../session-socket.ts";
import { WorkspaceCaller } from "../../workspace-caller.ts";
import type { WorkspaceGitHooks } from "../../workspace-git-hooks.ts";
import type { WorktreeReads } from "../../worktree-reads.ts";
import { DrainRegistry } from "../capture/drain-registry.ts";
import { ExecutorEndWrites } from "../capture/executor-end-writes.ts";
import { LaunchRegistry } from "../capture/launch-registry.ts";
import { CaptureLaunchSetup } from "../capture/launch-setup.ts";
import { SessionGates } from "../capture/session-gates.ts";
import { WorkspaceLookups } from "../capture/workspace-lookups.ts";
import { WorktreeLeases } from "../capture/worktree-leases.ts";
import { AgentEnds } from "../drains/agent-ends.ts";
import { ProcessWatch } from "../drains/process-watch.ts";
import { SessionReconciles } from "../drains/session-reconciles.ts";
import { LegacyBenchReadOnlyError, type SessionLaunchSetupError } from "../errors.ts";
import { CaptureHarvests } from "../executors/capture-harvests.ts";
import { CapturedHomes } from "../executors/captured-homes.ts";
import { ExecutorLayouts } from "../executors/layouts.ts";
import { SessionRunWrites } from "../executors/session-runs.ts";
import { ExecutorWiring } from "../executors/wiring.ts";
import { repositoryJoinedWords, WorktreeCreation } from "../executors/worktree-creation.ts";
import { memoizedLayer } from "../memoized-layer.ts";
import { type ComputePlacement } from "../placement/index.ts";
import { SessionPrincipals } from "../principals.ts";
import { AgentMemoryDelivery } from "../provisioning/agent-memory-delivery.ts";
import { ConversationCarries } from "../provisioning/conversation-carry.ts";
import { ConversationStarts } from "../provisioning/conversation-start.ts";
import { DotfilesBootstraps } from "../provisioning/dotfiles-bootstraps.ts";
import { setupSkippedWords, ExecutorPrep } from "../provisioning/executor-prep.ts";
import { LaunchSteps } from "../provisioning/launch-steps.ts";
import { LinkedProjects } from "../provisioning/linked-projects.ts";
import { NativeHistories } from "../provisioning/native-histories.ts";
import { PersonDeliveries } from "../provisioning/person-delivery.ts";
import { PersonDotfiles } from "../provisioning/person-dotfiles.ts";
import { PersonHomeDeliveries } from "../provisioning/person-home-deliveries.ts";
import { PersonalMcpDelivery } from "../provisioning/personal-mcp.ts";
import { SecretFilesDelivery } from "../provisioning/secret-files-delivery.ts";
import { SessionRepositoryLinks } from "../provisioning/session-repositories.ts";
import { SkillsDelivery } from "../provisioning/skills-delivery.ts";
import { WorkspaceCreates } from "../provisioning/workspace-create.ts";
import { WorkspaceFiles } from "../provisioning/workspace-files.ts";
import { ProtocolProcessError, type EngineRefusal } from "../refusals.ts";
import type { SessionScopeRegistry } from "../session-scope-registry.ts";
import { SessionWords } from "../session-words.ts";
import { Standbys } from "../standbys.ts";
import { failureWords, onFailureOrDefect } from "../unrecorded.ts";
import { ProcessExits } from "../workspace-services/process-exits.ts";
import { ClaimedStandbyStarts } from "./claimed-standby.ts";
import { ColdExecutors } from "./cold-executors.ts";
import { ExecutorCreates } from "./executor-create.ts";
import { FreshLaunchAdmissions } from "./fresh-admission.ts";
import { FreshAgentStarts } from "./fresh-agent-start.ts";
import { FreshExecutorClaims } from "./fresh-executor-claim.ts";
import {
  type ClaimedPerson,
  type FreshLaunchContext,
  type FreshLaunchHold,
  type ProvisionedExecutor,
  type UnrecordedExecutor,
} from "./fresh-launch-state.ts";
import { FreshWorkspaceSetups } from "./fresh-workspace-setup.ts";
import { HarnessStateRestores } from "./harness-state-restore.ts";
import { LaunchHooksLink } from "./hooks-link.ts";
import {
  type LaunchPlan,
  OPENCODE_SNAPSHOT_MISSING,
  agentLaunch,
  protocolLoginOf,
} from "./launch-plan.ts";
import { RetainedLaunches } from "./retained-launch.ts";
import { LaunchSupervision } from "./supervision.ts";

/** An exit that is nothing but an interruption: a shutdown, not an outcome. */
const interruptedOnly = <A, E>(exit: Exit.Exit<A, E>): boolean =>
  Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause);

/** A launch that makes a new workspace for its session, or claims a standby, and starts its agent there. */
export interface FreshLaunchesShape {
  readonly launchInternal: (
    sessionId: SessionId,
    ...rest: [requested: LaunchPlan]
  ) => Effect.Effect<
    Session,
    | SessionNotFoundError
    | LegacyBenchReadOnlyError
    | SealantPlatformError
    | EngineRefusal
    | ProjectNotFoundError
    | HarnessStateIOError
    | HarnessStateNotFoundError
    | HarnessStateInvalidError
    | HarnessStateCommandError
    | DotfilesResolveError
    | SessionLaunchSetupError
    | HistoryAdmissionRefusedError
  >;
  /**
   * A launch, with one exit handler over every step between its executor's provision and its
   * process row (`holdUnrecorded`): however the launch ends there — a failure, a defect, an
   * interruption — what it holds is ended by construction, not by each step remembering to.
   */
  readonly launchInternalBody: (
    sessionId: SessionId,
    requested: LaunchPlan,
  ) => Effect.Effect<
    Session,
    | SessionNotFoundError
    | LegacyBenchReadOnlyError
    | SealantPlatformError
    | EngineRefusal
    | ProjectNotFoundError
    | HarnessStateIOError
    | HarnessStateNotFoundError
    | HarnessStateInvalidError
    | HarnessStateCommandError
    | DotfilesResolveError
    | SessionLaunchSetupError
    | HistoryAdmissionRefusedError
  >;
  readonly launch: (
    sessionId: SessionId,
    argv: ReadonlyArray<string>,
    deviceId?: string | null,
  ) => Effect.Effect<
    Session,
    | SessionNotFoundError
    | LegacyBenchReadOnlyError
    | SealantPlatformError
    | EngineRefusal
    | ProjectNotFoundError
    | HarnessStateIOError
    | HarnessStateNotFoundError
    | HarnessStateInvalidError
    | HarnessStateCommandError
    | DotfilesResolveError
    | SessionLaunchSetupError
    | HistoryAdmissionRefusedError
  >;
}

/** A launch that makes a new workspace for its session, or claims a standby, and starts its agent there. */
export class FreshLaunches extends Context.Service<FreshLaunches, FreshLaunchesShape>()(
  "@mend/sessions/engine/launches/FreshLaunches",
) {
  static readonly make: Effect.Effect<
    FreshLaunchesShape,
    never,
    | LaunchSupervision
    | LaunchHooksLink
    | Scope.Scope
    | SealantPlatformServices
    | ConversationDispatchRepo
    | ProtocolHost
    | ProtocolTurns
    | SessionsRepo
    | WorktreesRepo
    | RemovalFencesRepo
    | ImportedConversationsRepo
    | SessionPrincipals
    | SessionWords
    | ExecutorEndWrites
    | LaunchRegistry
    | SessionGates
    | ExecutorWiring
    | DotfilesBootstraps
    | LaunchSteps
    | ConversationStarts
    | ProcessWatch
    | AgentEnds
    | FreshLaunchAdmissions
    | FreshExecutorClaims
    | ColdExecutors
    | ClaimedStandbyStarts
    | FreshWorkspaceSetups
    | FreshAgentStarts
  > = Effect.gen(function* () {
    const { screenBesideAgent } = yield* LaunchSupervision;
    const { protocolHooksFor } = yield* LaunchHooksLink;
    // Capture the layer's clock for synchronous protocol callbacks as well as engine effects.
    // Epoch milliseconds remain comparable with persisted records and platform timestamps.
    const clock = yield* Clock.Clock;
    const scope = yield* Effect.scope;
    const sealantProcesses = yield* SealantProcesses;
    const conversations = yield* ConversationDispatchRepo;
    const protocolHost = yield* ProtocolHost;
    const protocolTurns = yield* ProtocolTurns;
    const sessions = yield* SessionsRepo;
    const worktreesRepo = yield* WorktreesRepo;
    const removalFences = yield* RemovalFencesRepo;
    const importedConversations = yield* ImportedConversationsRepo;
    const { capture } = yield* SessionPrincipals;
    const { noteLaunchWords, clearStaleStartSummary, beginLaunchLog, sayLaunchPhase } =
      yield* SessionWords;
    const { noteExecutorResource } = yield* ExecutorEndWrites;
    const { relaunching, endPlannedLaunch } = yield* LaunchRegistry;
    const { stoppedDuringLaunch } = yield* SessionGates;
    const { renewWorkspaceLease } = yield* ExecutorWiring;
    const { watchBootstrap } = yield* DotfilesBootstraps;
    const { timeLaunchStep } = yield* LaunchSteps;
    const { claudePlanFileFor } = yield* ConversationStarts;
    const { endBrokenStart, watchProcess } = yield* ProcessWatch;
    const { finishIfRecorded } = yield* AgentEnds;
    const { admit } = yield* FreshLaunchAdmissions;
    const { claim } = yield* FreshExecutorClaims;
    const { provisionCold } = yield* ColdExecutors;
    const { startClaimedStandby } = yield* ClaimedStandbyStarts;
    const { setUpWorkspace } = yield* FreshWorkspaceSetups;
    const { startAgent } = yield* FreshAgentStarts;

    const launchBody = Effect.fnUntraced(function* (
      sessionId: SessionId,
      requested: LaunchPlan,
      unrecorded: UnrecordedExecutor,
    ) {
      // This launch's log replaces the last one's, from its first wait on.
      yield* beginLaunchLog(sessionId);
      const asked = yield* admit(sessionId, requested);
      const claimed = yield* claim(sessionId, asked);
      if (claimed.kind === "joined") return claimed.session;
      const admitted = { ...asked, session: claimed.session };
      const { claimedEntry, adopted, coldLaunchKey } = claimed;
      const { session, repository, correlationId } = admitted;
      const { protocolStart, protocolAuthor } = admitted.plan;
      const launchWorktree = yield* worktreesRepo.byId(session.worktreeId).pipe(Effect.orDie);
      const hold: FreshLaunchHold = {
        socketDir: admitted.socketDir,
        launchLayout: claimed.launchLayout,
        launchClaim: claimed.launchClaim,
        // What the platform's cap counts from: a claimed standby's own creation (it has been
        // running since it warmed), else the moment before the create — never later than the
        // executor's real start.
        executorStartedAt:
          adopted !== null && claimedEntry !== null
            ? claimedEntry.createdAt
            : new Date(clock.currentTimeMillisUnsafe()),
        executorCreated: false,
        launchId: null,
        workspaceRecorded: false,
        createKey: null,
        setupSkippedFrom: null,
        heldFence: null,
      };
      const ctx: FreshLaunchContext = {
        sessionId,
        admitted,
        hold,
        unrecorded,
        adopted: adopted !== null,
        launchWorktree,
      };
      let provisioned: ProvisionedExecutor = adopted ?? (yield* provisionCold(ctx, coldLaunchKey));
      let claimedPerson: ClaimedPerson | null = null;
      // Capture mode, a claimed standby (`hot-pool.ts` "Capture-mode standby"): its executor
      // booted on the project base under a placeholder; `capture.replan` makes it fetch the
      // plan again — the channel answers this session's worktree, the epoch the claim took
      // and the head — and materialise the head as a delta.
      //
      // The standby is this session's executor before it is asked anything (review 2026-09-28
      // (3) #1): on the row under its own launch, its pool row gone, so it is drained, kept or
      // recovered like any executor and keeps its token while its end is not confirmed. A
      // replan that never answered is asked again, and one that took and lost its answer is
      // adopted on the executor's own word (`replanClaimedStandby`). Otherwise the standby
      // ends as a relaunch ends it, and only once its end is observed does a cold executor
      // start — under a fresh epoch and its own launch, never the standby's. A standby that
      // still answers under its placeholder, in which nothing ever ran, is discarded rather
      // than drained: it holds nothing of any session and can never save (`runDrain`,
      // SLNT-1053). Kept: the launch is refused and nothing else starts.
      if (capture !== null && adopted !== null && claimedEntry !== null) {
        ({ provisioned, claimedPerson } = yield* startClaimedStandby(
          ctx,
          claimedEntry,
          provisioned,
        ));
      }
      const setUp = yield* setUpWorkspace(ctx, provisioned, claimedPerson);
      const {
        remoteSsh,
        workspace,
        interactiveShell,
        executorLayout,
        layoutFallback,
        startAs,
        dependencyInstallSkipped,
      } = setUp;
      yield* sayLaunchPhase(sessionId, LAUNCH_STARTING_AGENT);
      const {
        opencodeAtLaunch,
        personal,
        bootstrapWaited,
        inConversation,
        nativeBootstrap,
        importedDelivery,
        records,
        onScreen,
        pty,
        sealantRunId,
        agentProcess: launchedProcess,
      } = yield* startAgent(ctx, setUp);
      if (opencodeAtLaunch !== null) {
        yield* writeOpencodeLaunchSnapshot(
          processStatePathOf(repository.storePath, sessionId, launchedProcess.id),
          opencodeAtLaunch,
        ).pipe(
          Effect.catch((error) =>
            Effect.logWarning("session engine: opencode launch snapshot not kept").pipe(
              Effect.annotateLogs({ sessionId, error: error.message }),
            ),
          ),
        );
      }
      if (protocolStart !== null) {
        yield* protocolHost
          .attach({
            process: launchedProcess,
            pipe: protocolPipeOf(sealantProcesses, launchedProcess.sealantWorkspaceId, pty.id),
            cwd: "/workspace/repo",
            claudePlanFile: yield* claudePlanFileFor(launchedProcess),
            model: protocolStart.model,
            effort: protocolStart.effort,
            permissionMode: protocolStart.permissionMode ?? "bypass",
            hooks: protocolHooksFor(
              launchedProcess,
              session.providerSessionId === null &&
                inConversation?.resumePath == null &&
                importedDelivery === undefined,
            ),
            // The session's own workspace, created or claimed with its owner's login.
            launchedWithLoginOf: session.ownerUserId,
            nativeBootstrap,
            resumePath: inConversation?.resumePath ?? importedDelivery?.resumePath ?? null,
            runsAs: launchedProcess.runsAs,
            login: protocolLoginOf(session.harness, startAs?.logins, inConversation),
          })
          .pipe(
            timeLaunchStep(sessionId, "protocol-initialize"),
            // A defect too. An interruption (a shutdown) leaves the process row for recovery.
            onFailureOrDefect((cause) =>
              Effect.gen(function* () {
                // Hosted, if the attach got that far, until its end is observed (`detachAfter`).
                yield* protocolHost.detachAfter(
                  launchedProcess.id,
                  endBrokenStart(
                    launchedProcess,
                    pty.id,
                    {
                      how: stoppedDuringLaunch(sessionId) ? "stopped" : "exited",
                      exitCode: null,
                      outcome: stoppedDuringLaunch(sessionId) ? "stopped" : "failed",
                      summary: stoppedDuringLaunch(sessionId)
                        ? null
                        : `protocol initialization failed: ${failureWords(cause)}`,
                    },
                    finishIfRecorded(launchedProcess, "turn-boundary"),
                    conversations.cancelOpenForProcess(launchedProcess.id).pipe(Effect.orDie),
                  ).pipe(Effect.catchTag("SessionNotFoundError", () => Effect.succeed(true))),
                  (ended) => ended,
                );
              }).pipe(
                Effect.ignore({
                  log: "Warn",
                  message: "session engine: a failed protocol start was not settled",
                }),
              ),
            ),
          );
      }
      // The agent runs and its process row exists: the session reads `running` now, before any
      // bookkeeping that asks the platform something (its resource id, its TTL), so a slow or
      // unanswered call there never leaves a running agent reading `starting` (alpha
      // 2026-09-30, cc05cb8a and 48763b65).
      //
      // Always reopen, not only for follow-ups: a plain launch on a row that
      // already settled (a failed first attempt retried) must clear
      // settled_at, or the first-settle-wins guard ignores this run's exit
      // and the row reads "running" forever — unstoppable and undeletable.
      yield* records.opened(sessionId);
      // The agent runs over the delivered files: a later launch resumes its saved state, and
      // the import is never delivered again.
      if (importedDelivery !== undefined) yield* importedConversations.markDelivered(sessionId);
      if (onScreen !== null) yield* screenBesideAgent(sessionId);
      yield* clearStaleStartSummary(sessionId);
      if (
        admitted.resolvedPlacement.kind === "server" &&
        admitted.resolvedPlacement.fallbackNote !== null
      ) {
        yield* noteLaunchWords(sessionId, admitted.resolvedPlacement.fallbackNote).pipe(
          Effect.ignore({
            log: "Warn",
            message: "session engine: note launch words failed; skipped",
          }),
        );
      }
      // After the stale words go, as the setup line does: said before, it went with them.
      if (opencodeAtLaunch === null && session.harness === "opencode" && !interactiveShell) {
        yield* noteLaunchWords(sessionId, OPENCODE_SNAPSHOT_MISSING).pipe(
          Effect.ignore({
            log: "Warn",
            message: "session engine: note launch words failed; skipped",
          }),
        );
      }
      if (personal.words !== null) {
        yield* noteLaunchWords(sessionId, personal.words).pipe(
          Effect.ignore({
            log: "Warn",
            message: "session engine: note launch words failed; skipped",
          }),
        );
      }
      yield* watchBootstrap(sessionId, bootstrapWaited);
      // An optional login sealant left out (pi's or opencode's ChatGPT), said once it started.
      for (const words of startAs?.loginsLeftOut ?? []) {
        yield* noteLaunchWords(sessionId, words).pipe(
          Effect.ignore({
            log: "Warn",
            message: "session engine: note launch words failed; skipped",
          }),
        );
      }
      for (const { name, from } of claimed.joined) {
        yield* noteLaunchWords(sessionId, repositoryJoinedWords(name, from));
      }
      if (hold.setupSkippedFrom !== null) {
        yield* noteLaunchWords(sessionId, setupSkippedWords(hold.setupSkippedFrom));
      }
      // Why this workspace takes one person, when it was not just the flag (docs/adr/0016). An
      // image still being checked says nothing: that is the start's own business.
      const layoutWords =
        layoutFallback ?? (hold.launchLayout.layout === "shared" ? hold.launchLayout.reason : null);
      if (layoutWords !== null && layoutWords !== UNKNOWN_IMAGE_REASON) {
        yield* noteLaunchWords(sessionId, layoutWords).pipe(
          Effect.ignore({
            log: "Warn",
            message: "session engine: note launch words failed; skipped",
          }),
        );
      }
      // Remote-SSH runs as root while the agent runs as the person: said, whatever the reason.
      if (executorLayout === "person" && remoteSsh !== "owner") {
        yield* noteLaunchWords(sessionId, remoteSshRootWords(remoteSsh)).pipe(
          Effect.ignore({
            log: "Warn",
            message: "session engine: note launch words failed; skipped",
          }),
        );
      }
      if (dependencyInstallSkipped !== null) {
        yield* noteLaunchWords(sessionId, dependencyInstallSkipped);
      }
      // Until its record carries output, the agent reads as starting on its new machine, not
      // as a blank screen; supervision takes the words off at its first output
      // (`noteFirstOutput`). A protocol agent draws nothing until asked: it never says so.
      const startingWords =
        protocolStart === null && !interactiveShell
          ? agentStartingWords(session.harness, true)
          : null;
      if (startingWords !== null) yield* noteLaunchWords(sessionId, startingWords);
      yield* records.supervise(sessionId, sealantRunId);

      // The agent process ends on its own; the fold over every process decides the session.
      yield* forkSealantBackground(watchProcess(launchedProcess), scope);
      // The runtime is launched by now, where it may not have been at the create.
      yield* noteExecutorResource(sessionId, workspace);
      yield* renewWorkspaceLease(sessionId, launchedProcess.sealantWorkspaceId);
      if (protocolStart !== null) {
        const openingInput = protocolStart.prompt?.trim() ?? "";
        if (openingInput !== "") {
          yield* protocolTurns
            .submitTurn(sessionId, openingInput, protocolAuthor, correlationId)
            .pipe(
              timeLaunchStep(sessionId, "opening-turn"),
              Effect.mapError(
                (error) =>
                  new ProtocolProcessError({
                    reason: "not-live",
                    message:
                      error._tag === "HistoryAdmissionRefusedError"
                        ? error.message
                        : `Protocol process did not accept its opening turn: ${error.processId}`,
                    cause: error,
                  }),
              ),
            );
        }
      }
      return yield* sessions.byId(sessionId);
    });

    /**
     * A launch, with one exit handler over every step between its executor's provision and its
     * process row (`holdUnrecorded`): however the launch ends there — a failure, a defect, an
     * interruption — what it holds is ended by construction, not by each step remembering to.
     */
    const launchInternalBody = (sessionId: SessionId, requested: LaunchPlan) =>
      Effect.suspend(() => {
        const unrecorded: UnrecordedExecutor = { cleanup: null };
        return launchBody(sessionId, requested, unrecorded).pipe(
          Effect.onExit((exit) => {
            const cleanup = unrecorded.cleanup;
            return Exit.isFailure(exit) && cleanup !== null ? cleanup(exit.cause) : Effect.void;
          }),
        );
      });

    /**
     * A launch, and the end of any relaunch it planned: once it has run its course — launched,
     * refused or failed — nothing of its plan is left for a restart to finish, but a pickup it
     * owed and did not start is (`endPlannedLaunch`). A process that dies first leaves the plan
     * for the reaper (`resumeDrain`).
     */
    // A launch runs the agent on the platform before the session reads live again: admitted
    // first (0166), so a removal that marks the session's worktree meanwhile reads it as
    // starting, and refused before anything runs while one already does.
    const launchInternal: typeof launchInternalBody = (sessionId, ...rest) =>
      whileAdmitted(removalFences, sessionId, launchInternalBody(sessionId, ...rest)).pipe(
        timeLaunchStep(sessionId, "total"),
        Effect.onExit((exit) =>
          Effect.suspend(() => {
            const own = relaunching.get(sessionId);
            relaunching.delete(sessionId);
            // Interrupted (a shutdown, a scope closing): the plan stays for the next start.
            return own === undefined || interruptedOnly(exit)
              ? Effect.void
              : endPlannedLaunch(sessionId, own, Exit.isSuccess(exit));
          }),
        ),
      );

    const launch = (
      sessionId: SessionId,
      argv: ReadonlyArray<string>,
      deviceId: string | null = null,
    ) => launchInternal(sessionId, agentLaunch(argv, { deviceId }));

    return FreshLaunches.of({ launchInternal, launchInternalBody, launch });
  });
  static readonly layerNoDeps: Layer.Layer<
    FreshLaunches,
    never,
    | LaunchSupervision
    | LaunchHooksLink
    | SealantPlatformServices
    | ConversationDispatchRepo
    | ProtocolHost
    | ProtocolTurns
    | SessionsRepo
    | WorktreesRepo
    | RemovalFencesRepo
    | ImportedConversationsRepo
    | SessionPrincipals
    | SessionWords
    | ExecutorEndWrites
    | LaunchRegistry
    | SessionGates
    | ExecutorWiring
    | DotfilesBootstraps
    | LaunchSteps
    | ConversationStarts
    | ProcessWatch
    | AgentEnds
    | FreshLaunchAdmissions
    | FreshExecutorClaims
    | ColdExecutors
    | ClaimedStandbyStarts
    | FreshWorkspaceSetups
    | FreshAgentStarts
  > = Layer.effect(this, this.make);
  static readonly layer: Layer.Layer<
    FreshLaunches,
    never,
    | SealantPlatformServices
    | ResourceRuntime
    | WorkspaceCaller
    | CaptureDrainPolicy
    | WorkspaceHostUserNamespaces
    | ProtocolHost
    | ProtocolTurns
    | HotWorkspacesRepo
    | SessionSocketHost
    | WorktreesRepo
    | RemovalFencesRepo
    | ImportedConversationsRepo
    | PersonLayoutPlatform
    | SessionScopeRegistry
    | DeploymentConfig
    | OrganizationSettingsRepo
    | CaptureRuntime
    | NetworkConfig
    | ServiceForwardsRepo
    | SetupRunsRepo
    | EventPublisher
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
    | SessionChannelTokensRepo
    | UserAgentLoginsRepo
    | UserGitAuthorRepo
    | McpServersRepo
    | SessionRunsRepo
    | SessionPagesRepo
    | WorktreeChangesRepo
    | WorktreeReads
    | SourcePolicy
    | InstanceRolesRepo
    | MendKeys
    | AgentBridge
    | HarnessLayoutConfig
    | ResourceStatusReads
    | BoatKeysRepo
    | UserDotfilesRepo
    | DotfilesStore
    | DotfilesCloner
    | SkillsRepo
    | PiProfilesRepo
    | SecretFilesRepo
    | ScreensRepo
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
    | OrganizationsRepo
    | OrganizationMembersRepo
    | PreviewsRepo
    | PreviewControlsRepo
    | HarnessLayoutsRepo
    | SharedConversationsRepo
    | ExecutorRetirementsRepo
    | LinuxIdentitiesRepo
    | AgentMemoryRepo
    | AgentMemoryHomesRepo
    | SessionHistoryRepo
    | SessionRollbacksRepo
    | CaptureRetentionRepo
    | SessionExecutorsRepo
    | SessionLaunchRecordsRepo
    | SessionLifecycleRepo
    | SessionListsRepo
    | SessionsRepo
    | SessionCaptureDrainsRepo
    | SessionCaptureObservationsRepo
    | SessionExecutorEvidenceRepo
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
      // The launch's phases, then what the standby and setup phases yield of each other.
      Layer.provide(
        Layer.mergeAll(
          FreshLaunchAdmissions.layerNoDeps,
          FreshExecutorClaims.layerNoDeps,
          ColdExecutors.layerNoDeps,
          ClaimedStandbyStarts.layerNoDeps,
          FreshWorkspaceSetups.layerNoDeps,
          FreshAgentStarts.layerNoDeps,
        ),
      ),
      Layer.provide(
        Layer.mergeAll(
          ColdExecutors.layerNoDeps,
          FreshExecutorClaims.layerNoDeps,
          HarnessStateRestores.layerNoDeps,
        ),
      ),
      Layer.provide(
        Layer.mergeAll(
          SessionPrincipals.layer,
          LaunchRegistry.layer,
          ExecutorCreates.layer,
          ProcessWatch.layer,
          ExecutorLayouts.layer,
          SessionRunWrites.layer,
          CaptureLaunchSetup.layer,
          CaptureHarvests.layer,
          SessionReconciles.layer,
          SessionGates.layer,
          LaunchHooksLink.layer,
          PersonDeliveries.layer,
          PersonDotfiles.layer,
          LinkedProjects.layer,
          WorktreeCreation.layer,
          Standbys.layer,
          WorktreeLeases.layer,
          DrainRegistry.layer,
          RetainedLaunches.layer,
          ExecutorEndWrites.layer,
          LaunchSteps.layer,
          WorkspaceCreates.layer,
          SessionWords.layer,
          WorkspaceLookups.layer,
          ExecutorPrep.layer,
          WorkspaceFiles.layer,
          PersonHomeDeliveries.layer,
          DotfilesBootstraps.layer,
          SecretFilesDelivery.layer,
          SkillsDelivery.layer,
          AgentMemoryDelivery.layer,
          ConversationCarries.layer,
          SessionRepositoryLinks.layer,
          ConversationStarts.layer,
          CapturedHomes.layer,
          PersonalMcpDelivery.layer,
          NativeHistories.layer,
          LaunchSupervision.layer,
          ProcessExits.layer,
          AgentEnds.layer,
          ExecutorWiring.layer,
        ),
      ),
    ),
  );
}
