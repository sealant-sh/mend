import { constants as fsConstants } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";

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
} from "@mend/db";
import {
  type ExecutorAccess,
  type RetirementStopRecord,
  type ExecutorRetirementRecord,
  SessionsRepo,
  SessionProcessesRepo,
  ProjectsRepo,
  OrganizationsRepo,
  AuditEventsRepo,
  AgentConversationRepo,
  HarnessLayoutsRepo,
  SessionRunsRepo,
  ServicesRepo,
  ServiceForwardsRepo,
  WorktreesRepo,
  ScreensRepo,
  type EventPublisher,
} from "@mend/db";
import {
  SessionId,
  type OrganizationId,
  SealantWorkspaceId,
  type ProjectId,
  type WorktreeId,
  type ServiceForwardId,
} from "@mend/domain";
import {
  type Session,
  isLiveProcess,
  type CaptureDiscardFacts,
  isWaitingTurn,
  isLiveAgentProcess,
  isWorkspaceWakeLaunch,
  planExecutorCap,
  executorCapDue,
  type SessionProcess,
  PreReleaseMemory,
  WorkspaceRetirement,
  WorkspaceRetirementStop,
  isAgentProcessKind,
} from "@mend/domain/workbench";
import type { NetworkConfig } from "@mend/network";
import type { PersonLayoutPlatform } from "@mend/sealant";
import {
  asSealantUser,
  forkSealantBackground,
  withSealantRequestPriority,
  SealantClient,
} from "@mend/sealant";
import type {
  DeploymentConfig,
  SourcePolicy,
  MendKeys,
  AgentBridge,
  DotfilesStore,
  SecretCipher,
} from "@mend/store";
import {
  decodeManifest,
  listCaptureFiles,
  readCaptureFileBytes,
  BlobStore,
  harnessHomePathOf,
} from "@mend/store";
import { inOwnTrace, quietWhenIdle, survivePass } from "@mend/telemetry";
import {
  Effect,
  Option,
  Duration,
  Cause,
  Deferred,
  Exit,
  Result,
  Stream,
  Schema,
  Schedule,
  Clock,
  Context,
  Layer,
  Scope,
} from "effect";

import type { AccessPolicyStore, AccessPolicies } from "../access-policy.ts";
import type { CaptureRuntime } from "../capture-runtime.ts";
import {
  REPLACEMENT_AGE_SECONDS,
  LEASE_REAPER_INTERVAL_SECONDS,
  CaptureDrainPolicy,
} from "../capture-runtime.ts";
import type { DotfilesCloner } from "../dotfiles.ts";
import { LaunchExecutorSockets } from "../executor-sockets.ts";
import { portTarget, ForwardAdapter } from "../forward.ts";
import { HarnessLayoutConfig } from "../harness-layout-steps.ts";
import {
  HARNESS_STATE,
  parseCarriedTranscripts,
  locateLiveTranscript,
  hasLiveConversation,
} from "../harness-state.ts";
import type { WorkspaceHostUserNamespaces } from "../host-user-namespaces.ts";
import {
  type CapturedTranscript,
  type ConversationPlace,
  underPlace,
  capturedTranscriptsOf,
  SHARED_PLACE,
  personalPlaceOf,
} from "../person-readers.ts";
import {
  uncheckedStop,
  retirementStopsOf,
  retireCheckScript,
  parseRetireCheck,
  retireNotChecked,
  refusesManualReplacement,
  stopsWithin,
  notReplacedWords,
  REPLACE_TURN_RUNNING,
  REPLACE_STOPS_CHANGED,
  stopsForViewer,
  reasonForViewer,
  retirementFingerprintOf,
  REPLACE_NOT_MARKED,
  REPLACE_NOT_OWNER,
} from "../pre-release.ts";
import { ProtocolHost, protocolPipeOf } from "../protocol-host.ts";
import type { ResourceRuntime } from "../resources/runtime.ts";
import type { ResourceStatusReads } from "../resources/status-reads.ts";
import { validateServiceBindAddresses, ServiceHost } from "../service-host.ts";
import type { PreviewUrls } from "../service-launch.ts";
import { TCP_READY, checkReady } from "../service-launch.ts";
import type { SessionRepository } from "../session-repository.ts";
import { SessionSocketHost } from "../session-socket.ts";
import { retried } from "../storage-retry.ts";
import type { WorkspaceCaller } from "../workspace-caller.ts";
import { mayWorkIn } from "../workspace-caller.ts";
import type { WorkspaceGitHooks } from "../workspace-git-hooks.ts";
import type { WorktreeReads } from "../worktree-reads.ts";
import {
  CHECKPOINT_FLUSH_TIMEOUT,
  CAPTURE_STATUS_TIMEOUT,
  RelaunchPlan,
  readRelaunchPlan,
  planIdOf,
  workspaceIsLive,
  encodeRelaunchPlan,
  CaptureEvidence,
} from "./capture.ts";
import { ConversationState } from "./conversation-state.ts";
import {
  LAUNCH_STOP_UNOBSERVED_SUMMARY,
  type EndRecording,
  CaptureDrains,
  runIsGone,
  SUPERVISE_RETRY,
} from "./drains.ts";
import {
  NothingUnsavedError,
  ReplacementNotSavedError,
  WorkspaceReplaceRefusedError,
} from "./errors.ts";
import { Executors } from "./executors.ts";
import { HotPool } from "./hot-pool.ts";
import { SessionLaunches } from "./launches.ts";
import { agentLaunch, isEngineAgentProcess } from "./launches/launch-plan.ts";
import { TERMINAL_RETURN_GRACE } from "./launches/mode-switch.ts";
import { SessionPrincipals } from "./principals.ts";
import { WorkspaceProvisioning } from "./provisioning.ts";
import { platformShape } from "./provisioning/workspace-create.ts";
import { isLaunchUnderWay, StopNotObservedError } from "./refusals.ts";
import { ServiceStarts } from "./service-starts.ts";
import { type CaptureDiscardResult, type CaptureHold } from "./service.ts";
import { ServicesAndPreviews } from "./services-and-previews.ts";
import { SessionProvisioning } from "./session-provisioning.ts";
import { SessionScopeRegistry } from "./session-scope-registry.ts";
import { DISCARD_OVERTAKEN_SUMMARY, SessionWords } from "./session-words.ts";
import { failureWords, onFailureOrDefect } from "./unrecorded.ts";
import { refusalWordsIn, WorkspaceServices } from "./workspace-services.ts";

/** A planned launch's opening prompt no process accepted yet: its plan stays. */
const OPENING_PROMPT_NOT_DELIVERED = "opening prompt not delivered";

/** How many launches a planned relaunch tries in one process before it only keeps its plan. */
const PLANNED_LAUNCH_ATTEMPTS = 3;

/** How many passes a removed person's wind-down makes over what is still live, and the pause. */
const WIND_DOWN_ROUNDS = 3;

const WIND_DOWN_RETRY = Duration.seconds(5);

/** How often the lease reaper's tick also reconciles who may work where (`reconcileAccess`). */
const ACCESS_RECONCILE_MS = 60_000;

/** How many sessions a wind-down or an access reconciliation ends at once. */
const WIND_DOWN_CONCURRENCY = 4;

/** The line of a session stopped because its owner is no longer a member of the organization. */
export const STOPPED_NOT_MEMBER = "stopped · you are no longer a member of this organization";

/** The line of a joined session stopped because its owner can no longer see the project. */
export const STOPPED_LOST_SIGHT =
  "stopped · you can no longer see this project, and this session ran in another person's workspace";

/** The line of a session stopped because the person whose executor it ran in lost access. */
export const EXECUTOR_RETIRED =
  "stopped · the workspace creator is no longer an organization member · start again in a workspace of your own";

/**
 * What becomes of a person's live session in an executor once access changes (reconciliation and
 * the restore of a running agent; review 3 of mend#558, P1). Null: it keeps running. Only lending
 * ends a session here: a session in its owner's own executor runs on its owner's own logins and
 * keeps running when the project merely goes private, as the setting promises ("their sessions
 * keep running until they end"). So:
 * - its owner is no longer a member of the project's organization: stopped, wherever it runs;
 * - it runs in someone else's executor and its owner can no longer see the project: stopped;
 * - it runs in someone else's executor whose creator is no longer a member: stopped, and the
 *   creator's own sessions stop by the first rule, so the executor is saved and retired.
 * A creator who is still a member is never retired, whatever they can see.
 */
const accessStopReason = (
  access: ExecutorAccess,
  owner: string,
): { readonly code: string; readonly words: string } | null => {
  if (access.askerRole === null) return { code: "not_member", words: STOPPED_NOT_MEMBER };
  if (owner === access.creatorUserId) return null;
  if (!mayWorkIn(access.askerRole, owner, access.project)) {
    return { code: "no_standing", words: STOPPED_LOST_SIGHT };
  }
  if (access.creatorRole === null) return { code: "creator_not_member", words: EXECUTOR_RETIRED };
  return null;
};

/**
 * The observer's answer when the home could not be read this pass (a head that is not there or
 * still saving, a blob or manifest read that failed): no answer, so nothing is ended or started.
 */
const HOME_UNREAD = "unread" as const;

/**
 * Where the external-agent observer reads one session's agents run by hand, and what else writes
 * there (`SessionEngine.observationSightOf`).
 */
interface ObservationSight {
  /** Whose saved directory is read (docs/adr/0016); null for a shared home. */
  readonly person: string | null;
  /** The co-located home on disk, for the unreadable warning; null when read from captures. */
  readonly home: string | null;
  /**
   * The newest transcript of `harness` that could be this session's: conversation `following`'s
   * when named, else the newest no other session holds. The co-located home is the session's own
   * and takes its newest.
   */
  readonly locate: (
    harness: string,
    following: string | null,
  ) => Effect.Effect<
    | {
        readonly providerSessionId: string | null;
        readonly mtimeMs: number;
      }
    | null
    | typeof HOME_UNREAD
  >;
  /** Processes whose agents write into the same home: their writes are not external. */
  readonly writers: ReadonlyArray<SessionProcess>;
  /** Writes before this, less the skew, predate the session in a home that outlives it. */
  readonly sinceMs: number;
}

/**
 * A replacement's pickup that a launch under way held off: a plan of its own when none is
 * planned, else owed by the plan there, which is kept as it is. A launch plan's opening prompt
 * outlives the pickup; a plan that already owes one is left alone.
 */
const owingPickup = (stored: string | null, harness: string): string => {
  if (stored === null) {
    return encodeRelaunchPlan({ kind: "pickup", harness, id: crypto.randomUUID() });
  }
  const plan = readRelaunchPlan(stored);
  if (plan.kind === "pickup" || plan.pickup != null) return stored;
  return encodeRelaunchPlan({ ...plan, id: plan.id ?? stored, pickup: harness });
};

/** After the owner's Stop, nothing owes a pickup: one alone goes, one owed by a plan comes off. */
const withoutPickup = (stored: string | null): string | null => {
  if (stored === null) return null;
  const plan = readRelaunchPlan(stored);
  if (plan.kind === "pickup") return null;
  return plan.pickup == null ? stored : encodeRelaunchPlan({ ...plan, pickup: null });
};

/** What the service yields itself, its sibling services included. */
type RecoveryRequirementsNoDeps =
  | SessionScopeRegistry
  | SealantClient
  | AuditEventsRepo
  | AgentConversationRepo
  | CaptureDrainPolicy
  | ProtocolHost
  | SessionsRepo
  | SessionRunsRepo
  | SessionProcessesRepo
  | ScreensRepo
  | ServicesRepo
  | ServiceForwardsRepo
  | ServiceHost
  | ForwardAdapter
  | SessionSocketHost
  | ProjectsRepo
  | WorktreesRepo
  | OrganizationsRepo
  | HarnessLayoutsRepo
  | HarnessLayoutConfig
  | SessionPrincipals
  | SessionWords
  | CaptureEvidence
  | Executors
  | WorkspaceProvisioning
  | ConversationState
  | WorkspaceServices
  | CaptureDrains
  | ServiceStarts
  | SessionLaunches
  | HotPool
  | SessionProvisioning
  | ServicesAndPreviews;
/** The infrastructure the composition root provides. */
type RecoveryRequirements =
  | EventPublisher
  | SessionScopeRegistry
  | SealantClient
  | AuditEventsRepo
  | AgentConversationRepo
  | CaptureDrainPolicy
  | ProtocolHost
  | SessionsRepo
  | SessionRunsRepo
  | SessionProcessesRepo
  | ScreensRepo
  | ServicesRepo
  | ServiceForwardsRepo
  | ServiceHost
  | ForwardAdapter
  | SessionSocketHost
  | ProjectsRepo
  | WorktreesRepo
  | OrganizationsRepo
  | HarnessLayoutsRepo
  | HarnessLayoutConfig
  | DeploymentConfig
  | OrganizationSettingsRepo
  | CaptureRuntime
  | NetworkConfig
  | ResourceRuntime
  | SessionChannelTokensRepo
  | HotWorkspacesRepo
  | UserAgentLoginsRepo
  | AgentMemoryRepo
  | SetupRunsRepo
  | SessionRepository
  | UserGitAuthorRepo
  | McpServersRepo
  | DopplerRepo
  | SessionPagesRepo
  | ServiceObservationsRepo
  | PreviewsRepo
  | WorktreeChangesRepo
  | WorktreeReads
  | RemovalFencesRepo
  | CheckpointsRepo
  | SessionHistoryRepo
  | SourcePolicy
  | InstanceRolesRepo
  | MendKeys
  | AgentBridge
  | PersonLayoutPlatform
  | ResourceStatusReads
  | BoatKeysRepo
  | UserDotfilesRepo
  | DotfilesStore
  | DotfilesCloner
  | SkillsRepo
  | PiProfilesRepo
  | SecretFilesRepo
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
  | WorkspaceCaller
  | PreviewUrls
  | WorkspaceGitHooks
  | WorkspaceHostUserNamespaces
  | AccessPolicies
  | SessionGitOpsRepo
  | MessageSettingsRepo;
const build = Effect.gen(function* () {
  // Capture the layer's clock for synchronous protocol callbacks as well as engine effects.
  // Epoch milliseconds remain comparable with persisted records and platform timestamps.
  const clock = yield* Clock.Clock;

  const scope = yield* Effect.scope;

  // Each session's live state, locks and background fibers in this process.
  const sessionScopes = yield* SessionScopeRegistry;

  const sealant = yield* SealantClient;

  // Mend's own stops for lost access are on the organization's record (`reconcileAccess`).
  const audit = yield* AuditEventsRepo;

  const conversations = yield* AgentConversationRepo;

  const drainPolicy = yield* CaptureDrainPolicy;

  const protocolHost = yield* ProtocolHost;

  const sessions = yield* SessionsRepo;

  const sessionRuns = yield* SessionRunsRepo;

  const processes = yield* SessionProcessesRepo;

  const screens = yield* ScreensRepo;

  const services = yield* ServicesRepo;

  const serviceForwards = yield* ServiceForwardsRepo;

  const serviceHost = yield* ServiceHost;

  const forwardAdapter = yield* ForwardAdapter;

  const socketHost = yield* SessionSocketHost;

  const projects = yield* ProjectsRepo;

  const worktreesRepo = yield* WorktreesRepo;

  const organizations = yield* OrganizationsRepo;

  const launchSockets = yield* LaunchExecutorSockets;

  // Per-person harness homes (docs/adr/0016), `MEND_HARNESS_LAYOUT=person` unless the operator
  // opts out: with `MEND_HARNESS_LAYOUT=shared` and no worktree recorded `person`, a launch
  // reads one row here and runs as before.
  const harnessLayouts = yield* HarnessLayoutsRepo;

  const harnessLayoutConfig = yield* HarnessLayoutConfig;
  const { capture, owned, detach } = yield* SessionPrincipals;
  const { ACTIVE_STATUSES } = yield* SessionWords;
  const {
    drains,
    observeCaptureStatus,
    workspaceFinalFlushed,
    endedOutsideMend,
    keptDrains,
    keptDrainState,
    lookupWorkspace,
    executorAnswersOf,
    discards,
    discardSealed,
    stopTailsSettled,
    savedWhileDiscarding,
    runDeferred,
    deferredEvidence,
    lastReadings,
    removeIfRequested,
    observeCaptureFlush,
    stopTailRunning,
    launchUnresolved,
    judgeLapsedLease,
    owedBeforeRelease,
    creatingExecutors,
    stoppedDuringReplacement,
    stopUnderWay,
    updatePlan,
    replacing,
    relaunching,
    endPlannedLaunch,
    throughputs,
    launchGate,
    executorLaunchIdOf,
  } = yield* CaptureEvidence;
  const {
    harnessStateFor,
    investigatingEnds,
    pickups,
    identityAnswers,
    renewWorkspaceLease,
    inOneReadPass,
    layoutSteps,
    executorLayoutOf,
    turnsBeingQueued,
    forkMigration,
    withServiceLifecycle,
  } = yield* Executors;
  const { personBootstraps, dotfilesNotPerPerson } = yield* WorkspaceProvisioning;
  const { forkSelectionFor, agentIsLive } = yield* ConversationState;
  const {
    closeProcessPty,
    closeFailed,
    notStopped,
    markProcessExited,
    attemptReadyOf,
    recordReadiness,
    recordObservation,
  } = yield* WorkspaceServices;
  const {
    stopShell,
    terminateWorkspace,
    tidyAfterGone,
    endDrain,
    stopWorkspaceIfUnleased,
    drainThenTerminate,
    sweepWorkspace,
    settleIfStopping,
    stopWorkspaceQuietly,
    reconcileSession,
    confirmDeadExecutor,
    observeAgentEnd,
    finishIfRecorded,
    finishAgentProcess,
    releaseDisplayIfEnded,
    settleSession,
    watchProcess,
    reapWorkspaceProcesses,
  } = yield* CaptureDrains;
  const { stopServices } = yield* ServiceStarts;
  const {
    stop,
    resolveExecutorCreate,
    oneLaunch,
    resumeSession,
    launchInternalBody,
    settleInterruptedLaunch,
    queuedLaunch,
    rehydrateInputOf,
    launchProtocol,
    screenBesideAgent,
    forkSupervision,
    ownedByService,
    socketApiFor,
    returnToConversation,
  } = yield* SessionLaunches;
  const { rebindExecutorScopes, hotPoolSweep } = yield* HotPool;
  const { reconcileStaleRuns, reconcileLoginsAtStartup } = yield* SessionProvisioning;
  const { restartReplacedServices } = yield* ServicesAndPreviews;

  /**
   * A status read of a running session's own executor, at most once per `minIntervalMs`:
   * the executor holds the worktree's live lease and nothing is draining it.
   */
  const readCaptureStatusOf = Effect.fnUntraced(function* (
    sessionId: SessionId,
    minIntervalMs: number,
  ) {
    if (capture === null) return;
    const last = sessionScopes.peek(sessionId).statusReadAt;
    const nowMs = clock.currentTimeMillisUnsafe();
    if (last !== null && nowMs - last < minIntervalMs) return;
    const session = yield* sessions
      .byId(sessionId)
      .pipe(Effect.catchTag("SessionNotFoundError", () => Effect.succeed(null)));
    if (session === null || session.sealantWorkspaceId === null) return;
    if (session.captureDrain !== null || drains.has(session.sealantWorkspaceId)) return;
    const lease = yield* capture.repo.leaseOf(session.worktreeId);
    if (lease === null || !lease.live || lease.executorId !== session.id) return;
    yield* sessionScopes.update(sessionId, (state) => ({ ...state, statusReadAt: nowMs }));
    const workspaceId = session.sealantWorkspaceId;
    const known = yield* sealant
      .workspaceStatus(workspaceId)
      .pipe(Effect.option, asSealantUser(session.ownerUserId));
    if (Option.isNone(known)) return;
    const reading = yield* observeCaptureStatus(session, { id: workspaceId });
    // The executor runs a final flush Mend did not ask for (a `docker stop`, the platform
    // saving ahead of its cap): it is ending, and that flush has already ended every process
    // in it. The session stops as a stop would — its agent recorded ended, a stop drain
    // following the executor to its end — and reads `stopping · saving` from now on (e2e
    // run 5: it read `running` for the whole flush).
    if (
      reading !== null &&
      reading.complete === false &&
      reading.incompleteReason === "in-progress"
    ) {
      // Asked before Mend began to drain this executor and answered while Mend's own final
      // flush ran (a client's view asked as the person pressed Stop): that flush is the one
      // in progress, and the end is the person's Stop, not one made outside Mend (box,
      // 2026-10-05).
      const now = yield* sessions
        .byId(sessionId)
        .pipe(Effect.catchTag("SessionNotFoundError", () => Effect.succeed(null)));
      if (
        drains.has(workspaceId) ||
        (now !== null && now.captureDrain !== null) ||
        (yield* workspaceFinalFlushed(session.worktreeId, workspaceId))
      ) {
        yield* Effect.logDebug(
          "session engine: capture mode · a status read answered during Mend's own final flush",
        ).pipe(Effect.annotateLogs({ sessionId, workspaceId }));
        return;
      }
      yield* Effect.logInfo(
        "session engine: capture mode · the executor is running a final flush Mend did not ask for · stopping",
      ).pipe(Effect.annotateLogs({ sessionId, workspaceId: session.sealantWorkspaceId }));
      // Not the owner's stop: once saved it reads as the executor's own end does
      // (`stopped outside Mend · saved at …`), never a bare `stopped` (e2e run 9, D9).
      endedOutsideMend.add(session.sealantWorkspaceId);
      yield* forkSealantBackground(
        stop(sessionId).pipe(
          asSealantUser(session.ownerUserId),
          Effect.catchCause((cause) =>
            Effect.logWarning("session engine: stop after the executor's final flush failed").pipe(
              Effect.annotateLogs({ sessionId, cause: String(cause) }),
            ),
          ),
        ),
        scope,
      );
    }
  });

  /** Asked by a client's view: the read runs in the engine's scope, and the caller goes on. */
  const refreshCaptureStatus = (sessionId: SessionId): Effect.Effect<void> =>
    forkSealantBackground(
      readCaptureStatusOf(sessionId, Duration.toMillis(drainPolicy.statusMinInterval)).pipe(
        // One trace for the read and the fence it opens first (SLNT-1404).
        inOwnTrace("mend.session.read_capture_status", {
          attributes: { "mend.session_id": sessionId },
        }),
        Effect.catchCause((cause) =>
          Effect.logWarning("session engine: capture status read failed").pipe(
            Effect.annotateLogs({ sessionId, cause: String(cause) }),
          ),
        ),
      ),
      scope,
    ).pipe(Effect.asVoid);

  /**
   * Whether the reaper leaves a kept drain alone this tick: its wait has not run out and
   * nothing about it changed — the head, the reason, what is pending, the workspace still up.
   */
  const keptDrainWaits = Effect.fnUntraced(function* (session: Session) {
    const kept = keptDrains.get(session.id);
    if (kept === undefined || session.captureNotSavedAt === null) return false;
    if (session.sealantWorkspaceId === null || clock.currentTimeMillisUnsafe() >= kept.nextAtMs)
      return false;
    if ((yield* keptDrainState(session)) !== kept.state) return false;
    const lookup = yield* lookupWorkspace(session.sealantWorkspaceId).pipe(
      asSealantUser(session.ownerUserId),
    );
    return lookup.kind !== "gone";
  });

  /**
   * "Discard unsaved and stop" (the owner's, confirmed and audited by the caller): the one
   * path that ends a workspace while captures are still pending. The agent stops as any stop
   * stops it; a running drain yields; the workspace is terminated and the lease released
   * once that is observed. What the executor had not shipped is gone.
   */
  /**
   * One session's every live process ended, as its owner (the platform calls that end things
   * run as each workspace's creator, whoever that is): Services, then shells, then the agent,
   * with `summary` on the line. What the platform would not close stays live (`notStopped`).
   */
  const endEverythingOf = (sessionId: SessionId, summary: string | null) =>
    owned(sessionId)(
      Effect.gen(function* () {
        yield* stopServices(sessionId, { kind: "system", reason: "session-ended" }).pipe(
          Effect.ignore({ log: "Debug", message: "session engine: stop services failed; skipped" }),
        );
        for (const shell of yield* processes.listForSession(sessionId)) {
          if (shell.kind === "shell" && isLiveProcess(shell)) {
            yield* stopShell(shell.id).pipe(
              Effect.ignore({
                log: "Debug",
                message: "session engine: stop shell failed; skipped",
              }),
            );
          }
        }
        yield* stop(sessionId, summary).pipe(
          Effect.ignore({ log: "Debug", message: "session engine: stop failed; skipped" }),
        );
      }),
    );

  const windDownPerson = Effect.fnUntraced(function* (
    userId: string,
    organizationId: OrganizationId,
  ) {
    const stopped = new Set<SessionId>();
    const retired = new Set<SealantWorkspaceId>();
    let remaining = 0;
    const organizationOf = new Map<ProjectId, OrganizationId | null>();
    const inOrganization = (session: Session | null) =>
      Effect.gen(function* () {
        if (session === null) return false;
        if (!organizationOf.has(session.projectId)) {
          const project = yield* projects
            .byId(session.projectId)
            .pipe(Effect.catchTag("ProjectNotFoundError", () => Effect.succeed(null)));
          organizationOf.set(session.projectId, project?.organizationId ?? null);
        }
        return organizationOf.get(session.projectId) === organizationId;
      });
    for (let round = 0; round < WIND_DOWN_ROUNDS; round += 1) {
      if (round > 0) yield* Effect.sleep(WIND_DOWN_RETRY);
      // Added back meanwhile: nothing of theirs is ended from here on (review 2, P3-3).
      if ((yield* organizations.membershipIn(organizationId, userId)) !== null) {
        remaining = 0;
        break;
      }
      const live = yield* processes.listLive();
      const owners = new Map<SessionId, string | null>();
      const ownerOf = (sessionId: SessionId) =>
        Effect.gen(function* () {
          if (!owners.has(sessionId)) {
            const row = yield* sessions
              .byId(sessionId)
              .pipe(Effect.catchTag("SessionNotFoundError", () => Effect.succeed(null)));
            owners.set(sessionId, (yield* inOrganization(row)) ? (row?.ownerUserId ?? null) : null);
          }
          return owners.get(sessionId) ?? null;
        });
      const theirs = new Set<SealantWorkspaceId>();
      for (const workspaceId of new Set(live.map((process) => process.sealantWorkspaceId))) {
        const creator = yield* sessions.executorSessionOf(workspaceId);
        if (creator?.ownerUserId === userId && (yield* inOrganization(creator))) {
          theirs.add(workspaceId);
        }
      }
      const own = new Set<SessionId>();
      const others = new Set<SessionId>();
      for (const process of live) {
        if ((yield* ownerOf(process.sessionId)) === userId) own.add(process.sessionId);
        else if (theirs.has(process.sealantWorkspaceId)) others.add(process.sessionId);
      }
      if (round === 0) {
        // Unsettled sessions with nothing live yet (a launch under way) stop too.
        for (const session of yield* sessions.listUnsettledForOwner(userId)) {
          if (yield* inOrganization(session)) own.add(session.id);
        }
      }
      remaining = own.size + others.size;
      if (remaining === 0) break;
      // Others first, so the person's own stop finds the executor free and drains it.
      yield* endEach([...others].map((sessionId) => ({ sessionId, summary: EXECUTOR_RETIRED })));
      for (const sessionId of others) stopped.add(sessionId);
      for (const workspaceId of theirs) retired.add(workspaceId);
      yield* endEach([...own].map((sessionId) => ({ sessionId, summary: STOPPED_NOT_MEMBER })));
      for (const sessionId of own) stopped.add(sessionId);
      remaining = 0;
      for (const process of yield* processes.listLive()) {
        const owner = yield* ownerOf(process.sessionId);
        if (owner === userId || theirs.has(process.sealantWorkspaceId)) remaining += 1;
      }
      if (remaining === 0) break;
      yield* Effect.logWarning(
        "session engine: a removed person's processes are still running · trying again",
      ).pipe(Effect.annotateLogs({ userId, remaining, round }));
    }
    let ended = 0;
    for (const sessionId of stopped) if (yield* nothingLive(sessionId)) ended += 1;
    yield* Effect.logInfo("session engine: member wind-down attempted").pipe(
      Effect.annotateLogs({
        userId,
        stopped: ended,
        retired: [...retired].join(", "),
        remaining,
      }),
    );
    return { stopped: ended, retired: [...retired], remaining };
  });

  /**
   * Whether every process of `sessionId` is recorded ended: what a stop is reported by, never
   * the attempt (review 3 of mend#558, P3-1).
   */
  const nothingLive = (sessionId: SessionId) =>
    processes
      .listForSession(sessionId)
      .pipe(Effect.map((rows) => !rows.some((row) => row.exitedAt === null)));

  /**
   * `endEverythingOf` for many sessions, four at once, each on its own: one that dies is logged
   * and the others' stops go on (review 3 of mend#558, P3-4).
   */
  const endEach = (
    targets: ReadonlyArray<{ readonly sessionId: SessionId; readonly summary: string | null }>,
  ) =>
    Effect.forEach(
      targets,
      ({ sessionId, summary }) =>
        endEverythingOf(sessionId, summary).pipe(
          Effect.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause)
              ? Effect.interrupt
              : Effect.logWarning("session engine: a session could not be wound down").pipe(
                  Effect.annotateLogs({ sessionId, cause: Cause.pretty(cause) }),
                ),
          ),
        ),
      { concurrency: WIND_DOWN_CONCURRENCY, discard: true },
    );

  /**
   * The wind-down as a reconciliation (review 2 of mend#558, P2-1; scoped in review 3, P1): at
   * boot and once a minute, every session with a live process in an executor whose creator Mend
   * recorded is judged by `accessStopReason`, and only lending ends anything: a removed member's
   * sessions, a joiner who can no longer see the project, and the joiners of a creator who is
   * no longer a member (sessions in someone else's executor go first, so the last one's Stop
   * saves and ends it). A session in its owner's own executor never stops for a visibility
   * change. Each stop puts its reason on the session line, is logged with the session, person
   * and reason, and is recorded in the organization's audit log as Mend's.
   */
  const reconcileAccess = Effect.fn("SessionEngine.reconcileAccess")(function* () {
    const live = yield* processes.listLive();
    const inWorkspace = new Map<SealantWorkspaceId, Set<SessionId>>();
    for (const process of live) {
      const set = inWorkspace.get(process.sealantWorkspaceId) ?? new Set<SessionId>();
      set.add(process.sessionId);
      inWorkspace.set(process.sealantWorkspaceId, set);
    }
    const verdicts: Array<{
      readonly sessionId: SessionId;
      readonly owner: string;
      readonly organizationId: ExecutorAccess["project"]["organizationId"];
      readonly workspaceId: SealantWorkspaceId;
      readonly ownExecutor: boolean;
      readonly code: string;
      readonly words: string;
    }> = [];
    for (const [workspaceId, sessionIds] of inWorkspace) {
      for (const sessionId of sessionIds) {
        const row = yield* sessions
          .byId(sessionId)
          .pipe(Effect.catchTag("SessionNotFoundError", () => Effect.succeed(null)));
        const owner = row?.ownerUserId ?? null;
        if (owner === null) continue;
        const access = yield* sessions.executorAccessOf(workspaceId, owner);
        if (access === null) continue;
        const verdict = accessStopReason(access, owner);
        if (verdict === null) continue;
        verdicts.push({
          sessionId,
          owner,
          organizationId: access.project.organizationId,
          workspaceId,
          ownExecutor: owner === access.creatorUserId,
          ...verdict,
        });
      }
    }
    if (verdicts.length === 0) return { stopped: 0, refused: 0, retired: [] };
    // Sessions in someone else's executor first: the creator's own Stop then finds it free.
    yield* endEach(
      verdicts
        .filter((verdict) => !verdict.ownExecutor)
        .map(({ sessionId, words }) => ({ sessionId, summary: words })),
    );
    yield* endEach(
      verdicts
        .filter((verdict) => verdict.ownExecutor)
        .map(({ sessionId, words }) => ({ sessionId, summary: words })),
    );
    let stopped = 0;
    let refused = 0;
    const retired = new Set<SealantWorkspaceId>();
    for (const verdict of verdicts) {
      const ended = yield* nothingLive(verdict.sessionId);
      if (ended) stopped += 1;
      else refused += 1;
      if (ended && verdict.code === "creator_not_member") retired.add(verdict.workspaceId);
      yield* Effect.logInfo(
        ended
          ? "session engine: access reconciled · session stopped"
          : "session engine: access reconciled · session could not be stopped · retry next minute",
      ).pipe(
        Effect.annotateLogs({
          sessionId: verdict.sessionId,
          owner: verdict.owner,
          reason: verdict.code,
          workspaceId: verdict.workspaceId,
        }),
      );
      if (ended) {
        // Mend's own act: the person whose session it was is its subject's owner, as the row
        // shows them; the reason is Mend's words on the session line.
        yield* audit.record({
          organizationId: verdict.organizationId,
          actorUserId: verdict.owner,
          action: "session.stopped_no_access",
          subjectType: "session",
          subjectId: verdict.sessionId,
          data: { reason: verdict.code, words: verdict.words, by: "mend" },
        });
      }
    }
    return { stopped, refused, retired: [...retired] };
  });

  const discardUnsavedAndStop = Effect.fnUntraced(function* (
    sessionId: SessionId,
    discardedBy?: string | null,
  ) {
    const requestedAt = new Date(clock.currentTimeMillisUnsafe());
    const session = yield* sessions.byId(sessionId);
    const workspaceId = session.sealantWorkspaceId;
    if (session.captureDrain === null || workspaceId === null) {
      return yield* new NothingUnsavedError({ sessionId });
    }
    // What Mend knows now, before anything ends: the audit's substance.
    const head =
      capture === null ? null : ((yield* capture.repo.headOf(session.worktreeId))?.head ?? null);
    // The executor's completed final flush, whichever session observed it.
    const { saved } = yield* executorAnswersOf(session, workspaceId);
    const facts: CaptureDiscardFacts = {
      requestedAt,
      workspaceId,
      lastSaved: head === null ? null : { n: head.n, at: head.createdAt },
      finalCompleted:
        saved === null || saved.workspaceId !== workspaceId ? null : { n: saved.n, at: saved.at },
      failingSince: session.captureFailingSince,
      failingError: session.captureFailingError ?? session.captureIncompleteDetail,
      queue:
        session.capturePending === null || session.captureObservedAt === null
          ? null
          : {
              pending: session.capturePending,
              pendingBytes: session.capturePendingBytes,
              observedAt: session.captureObservedAt,
            },
    };
    let discardedAt: Date | null = requestedAt;
    discards.add(workspaceId);
    let sealed = false;
    // What is logged follows what happened (cross-repo decision 28, review 2026-09-28 (9)
    // #10): the request now; `discarded` only once the platform confirmed the end.
    const annotations = {
      sessionId,
      workspaceId,
      pending: session.capturePending,
      pendingBytes: session.capturePendingBytes,
    };
    yield* Effect.gen(function* () {
      yield* Effect.logWarning(
        "session engine: discard of unsaved captures requested by the owner · stopping",
      ).pipe(Effect.annotateLogs(annotations));
      yield* stop(sessionId, null);
      // From here a Stop is answered and starts nothing: the Stops in flight are waited for
      // below, and none may join them.
      discardSealed.set(sessionId, (discardSealed.get(sessionId) ?? 0) + 1);
      sealed = true;
      // The tail that stop forked harvests inline under a discard: waited for, so it never
      // reads under a successor once the lease below goes (Astra review, 2026-10-03).
      // Every tail, those a Stop meanwhile started included, until none is left.
      yield* stopTailsSettled(sessionId);
      const running = drains.get(workspaceId);
      if (running !== undefined) yield* Deferred.await(running);
      // A drain round already under way (the Stop's own included) finishes its flush first;
      // one that read the executor saved and stopped it left nothing unsaved to discard.
      const savedFirst = savedWhileDiscarding.has(workspaceId);
      // What the stop put off runs before the lease goes, on the evidence the drain kept,
      // every piece waited for: a harvest still reading when a successor registers would
      // read the successor's head (Astra review, 2026-10-03).
      yield* runDeferred(
        workspaceId,
        deferredEvidence.get(workspaceId) ?? lastReadings.get(workspaceId) ?? "refused",
        null,
        true,
      );
      const lookup = yield* lookupWorkspace(workspaceId);
      if (lookup.kind === "unknown") {
        // Nothing is known gone and nothing was stopped: the lease stays with the executor.
        return yield* new StopNotObservedError({
          reason: "workspace-unanswered",
          message: `the platform did not answer for the workspace · nothing stopped · ${lookup.error}`,
        });
      }
      // The discard asks the platform for a stop that does not drain (an audited force stop
      // on its side): a plain stop would drain, and a queue that does not move keeps the
      // workspace forever.
      // A kept executor (ended on its runtime, retained by the platform) is discarded by the
      // platform too: only its word ends it, never Mend's reading of a status.
      const ended =
        lookup.kind === "found" || lookup.kind === "kept"
          ? (yield* terminateWorkspace(sessionId, lookup.workspace, { discardUnsaved: true })).ended
          : yield* tidyAfterGone(sessionId, workspaceId).pipe(Effect.as(true));
      if (!ended) {
        // The platform kept it (or has not ended it yet): nothing is discarded, and the
        // session still reads what it holds.
        yield* Effect.logWarning(
          "session engine: discard asked · the platform has not ended the workspace · nothing discarded yet",
        ).pipe(Effect.annotateLogs(annotations));
        return yield* new StopNotObservedError({
          reason: "workspace-not-ended",
          message:
            "discard asked · the platform has not ended the workspace · nothing discarded yet · the lease stays with it",
        });
      }
      if (savedFirst) {
        discardedAt = null;
        yield* Effect.logInfo(
          "session engine: discard asked · the drain saved everything and ended the workspace first · nothing discarded",
        ).pipe(Effect.annotateLogs(annotations));
        yield* endDrain(sessionId);
        // The line says what became of the discard: `stopped · the save finished before the
        // discard, so nothing was discarded`. Words of the session's own stand.
        const settledFirst = yield* sessions
          .byId(sessionId)
          .pipe(Effect.catchTag("SessionNotFoundError", () => Effect.succeed(null)));
        if (
          settledFirst !== null &&
          settledFirst.settledAt !== null &&
          settledFirst.status === "stopped" &&
          settledFirst.summary === null
        ) {
          yield* sessions.setSummary(sessionId, DISCARD_OVERTAKEN_SUMMARY);
        }
        yield* removeIfRequested(sessionId);
        return;
      }
      discardedAt = new Date(clock.currentTimeMillisUnsafe());
      yield* Effect.logWarning(
        "session engine: unsaved captures discarded by the owner · the platform ended the workspace",
      ).pipe(Effect.annotateLogs(annotations));
      // The line says when the owner asked; the audit keeps both times.
      yield* endDrain(sessionId, {
        at: requestedAt,
        by:
          discardedBy === undefined || discardedBy === null || discardedBy.trim() === ""
            ? "the owner"
            : discardedBy.trim(),
      });
      yield* removeIfRequested(sessionId);
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          discards.delete(workspaceId);
          savedWhileDiscarding.delete(workspaceId);
          if (sealed) {
            const left = (discardSealed.get(sessionId) ?? 1) - 1;
            if (left <= 0) discardSealed.delete(sessionId);
            else discardSealed.set(sessionId, left);
          }
        }),
      ),
    );
    const after = yield* sessions
      .byId(sessionId)
      .pipe(Effect.catchTag("SessionNotFoundError", () => Effect.succeed(session)));
    return { session: after, facts, discardedAt } satisfies CaptureDiscardResult;
  });

  /**
   * What the session's own executor holds right now: a flush, recorded on the session. Null
   * outside capture mode, when the session does not hold its worktree, or when nobody
   * answered. The idle stop reads it before stopping (a `capture` hold).
   */
  const readCaptures = Effect.fnUntraced(function* (sessionId: SessionId) {
    if (capture === null) return null;
    const session = yield* sessions.byId(sessionId);
    if (session.sealantWorkspaceId === null) return null;
    const lease = yield* capture.repo.leaseOf(session.worktreeId);
    if (lease === null || !lease.live || lease.executorId !== session.id) return null;
    const lookup = yield* lookupWorkspace(session.sealantWorkspaceId);
    if (lookup.kind !== "found") return null;
    return yield* observeCaptureFlush(
      session,
      lookup.workspace,
      "capture reading",
      CHECKPOINT_FLUSH_TIMEOUT,
      (yield* workspaceFinalFlushed(session.worktreeId, session.sealantWorkspaceId))
        ? "final"
        : "suspend",
    );
  });

  /**
   * Removal after the sweep (never before: a session row removed under its own sweep leaves
   * the workspace unaddressable). No workspace, or one the platform already ended → the row
   * goes now. Otherwise the request is recorded and the sweep removes the row once the
   * workspace has gone — after its drain, in capture mode.
   */
  const removeWhenStopped = Effect.fn("SessionEngine.removeWhenStopped")(function* (
    sessionId: SessionId,
  ) {
    const session = yield* sessions.byId(sessionId);
    const workspaceId = session.sealantWorkspaceId;
    const inFlight =
      stopTailRunning(sessionId) || (workspaceId !== null && drains.has(workspaceId));
    if (!inFlight && session.captureDrain === null) {
      // Co-located: a workspace another session's live process runs in (a joined executor)
      // is theirs — it stays addressable through them, and this row may go. Capture mode:
      // this row IS the executor's identity — every capture call it makes (upload, register,
      // plan, heartbeat) resolves it — so it stays until the workspace has gone, whoever
      // still works in it; the sweep removes it then.
      const othersLive =
        capture === null &&
        workspaceId !== null &&
        (yield* processes.listLiveForWorkspace(workspaceId)).some(
          (process) => process.sessionId !== sessionId,
        );
      // No workspace on the row is gone only when no lease names the session either: a
      // launch cut short around its create may have left an executor (`launchUnresolved`).
      const gone =
        !(yield* launchUnresolved(session)) &&
        (workspaceId === null ||
          othersLive ||
          (yield* lookupWorkspace(workspaceId)).kind === "gone");
      if (gone) {
        yield* sessions.remove(sessionId);
        yield* sessionScopes.evict(sessionId);
        return "removed" as const;
      }
    }
    yield* sessions.requestRemoval(sessionId, new Date(clock.currentTimeMillisUnsafe()));
    if (!inFlight) {
      yield* forkSealantBackground(stopWorkspaceIfUnleased(sessionId), scope);
    }
    return "pending" as const;
  });

  const captureHolds = Effect.fnUntraced(function* (worktreeId: WorktreeId) {
    if (capture === null) return [];
    const members = yield* sessions.listForWorktree(worktreeId);
    const holds: Array<CaptureHold> = [];
    const looked = new Set<SealantWorkspaceId>();
    for (const member of members) {
      if (member.captureDrain !== null) {
        holds.push({
          sessionId: member.id,
          kind: member.captureNotSavedAt === null ? "saving" : "not-saved",
        });
        if (member.sealantWorkspaceId !== null) looked.add(member.sealantWorkspaceId);
      }
    }
    for (const member of members) {
      const workspaceId = member.sealantWorkspaceId;
      if (workspaceId === null || looked.has(workspaceId)) continue;
      looked.add(workspaceId);
      const lookup = yield* lookupWorkspace(workspaceId).pipe(asSealantUser(member.ownerUserId));
      // Found or not answered for: nobody observed it end, so it may hold what it did not ship.
      if (lookup.kind !== "gone") holds.push({ sessionId: member.id, kind: "executor" });
    }
    const lease = yield* capture.repo.leaseOf(worktreeId);
    // Mend's own short claim is saving while it is live.
    if (lease?.live === true && lease.executorId?.startsWith("mend:") === true) {
      holds.push({ sessionId: null, kind: "lease" });
    }
    if (
      lease !== null &&
      lease.executorId !== null &&
      !lease.executorId.startsWith("mend:") &&
      !holds.some((hold) => hold.sessionId === lease.executorId)
    ) {
      const holder = members.find((member) => member.id === lease.executorId) ?? null;
      // The lease's own executor (`leaseExecutorWorkspace`): none addressable, or a holder
      // with no workspace on its row (a launch cut short around its create,
      // `launchUnresolved`), may exist and hold work — a hold, never an end. A live lease is
      // never an end, even when its session's row is gone: something still renews it.
      const judged = lease.live ? null : yield* judgeLapsedLease(holder, lease, null);
      const workspaceId = judged?.workspaceId ?? null;
      if (judged?.state === "dead") {
        if (workspaceId !== null) yield* owedBeforeRelease(workspaceId);
        yield* capture.repo.release(worktreeId, lease.epoch);
      } else {
        holds.push({ sessionId: holder?.id ?? null, kind: "lease" });
      }
    }
    return holds;
  });

  /** Each executor's runtime deadline as last read (`runtimeDeadline`), and when. */
  const runtimeDeadlines = new Map<
    SealantWorkspaceId,
    { readonly at: Date | null; readonly readAtMs: number }
  >();

  /** Executors whose deadline is being read right now. */
  const deadlineReading = new Set<SealantWorkspaceId>();

  /**
   * Read when the platform itself ends this executor. A known deadline is kept (it does not
   * move); a null one is asked again on the status cadence (the runtime may not be launched
   * yet). A read that fails leaves what was known.
   */
  const readRuntimeDeadline = (session: Session, workspaceId: SealantWorkspaceId) =>
    Effect.gen(function* () {
      const at = yield* sealant.runtimeDeadline(workspaceId);
      const previous = runtimeDeadlines.get(workspaceId);
      runtimeDeadlines.set(workspaceId, { at, readAtMs: clock.currentTimeMillisUnsafe() });
      if (at !== null && previous?.at?.getTime() !== at.getTime()) {
        yield* Effect.logInfo(
          "session engine: capture mode · the platform's deadline · observed",
        ).pipe(
          Effect.annotateLogs({
            sessionId: session.id,
            workspaceId,
            deadline: at.toISOString(),
          }),
        );
      }
    }).pipe(
      Effect.timeout(CAPTURE_STATUS_TIMEOUT),
      Effect.catchCause((cause) =>
        Effect.logDebug("session engine: runtime deadline · not read").pipe(
          Effect.annotateLogs({ sessionId: session.id, workspaceId, cause: String(cause) }),
        ),
      ),
      Effect.ensuring(Effect.sync(() => deadlineReading.delete(workspaceId))),
    );

  /** Every create whose answer is not on its row and that no launch here is asking. */
  const resolveExecutorCreates = Effect.fnUntraced(function* () {
    if (capture === null) return;
    for (const pending of yield* sessions.listExecutorCreates()) {
      if (creatingExecutors.has(pending.sessionId)) continue;
      yield* resolveExecutorCreate(pending.sessionId, pending.key);
    }
  });

  /** Sessions whose capture status a reaper tick is reading right now. */
  const statusReading = new Set<SessionId>();

  /**
   * The owner stopped a session whose executor is being replaced: marked, or a Stop asked after
   * the replacement began and still closing its agent, which has not marked it yet (SLNT-111).
   * Either way the replacement's pickup starts nothing.
   */
  const stoppedReplacing = (sessionId: SessionId) =>
    stoppedDuringReplacement.has(sessionId) || stopUnderWay(sessionId);

  /**
   * An executor replacement's pickup: the holder's agent resumes, in the launch gate
   * (SLNT-167). A launch under way may yet start nothing (refused, or failed early), so the
   * pickup it held off is owed by the plan in the column (`owingPickup`), which the reaper
   * takes up once the gate is free (`resumeDrain`); the resume then refuses over an agent that
   * launch did start.
   *
   * The owner's Stop marks the replacement (`stoppedDuringReplacement`) before it clears the
   * column. So the pickup asks the mark before its write and again once the write landed: a
   * Stop that won while the write was on its way finds no pickup left after it.
   */
  const pickUpReplaced = (session: Session, failed: string) =>
    oneLaunch(session.id)(resumeSession(session.id, null)).pipe(
      Effect.catch((error) =>
        isLaunchUnderWay(error)
          ? Effect.gen(function* () {
              if (stoppedDuringReplacement.has(session.id)) return;
              yield* updatePlan(session.id, (stored) => owingPickup(stored, session.harness));
              if (stoppedDuringReplacement.has(session.id)) {
                yield* updatePlan(session.id, withoutPickup);
              }
            })
          : Effect.logWarning(failed).pipe(
              Effect.annotateLogs({ sessionId: session.id, error: String(error) }),
            ),
      ),
    );

  /**
   * Replacement ahead of the platform's cap (`planExecutorCap`): drain, then terminate, then a
   * pickup that launches anywhere with the head plan. Death, the cap, sandbox replacement and
   * platform moves are one path. A drain that does not save postpones the replacement: the
   * workspace is kept and the next sweep tries again.
   */
  // Untraced: it waits out a drain, which a stalled executor holds for ten minutes; the
  // drain and the launch after it are traces of their own (SLNT-1404).
  const replaceExecutor = Effect.fnUntraced(function* (session: Session) {
    if (capture === null || replacing.has(session.id)) return;
    replacing.add(session.id);
    const attempt = Effect.gen(function* () {
      yield* Effect.logInfo(
        "session engine: capture mode · replacing the executor before the cap",
      ).pipe(Effect.annotateLogs({ sessionId: session.id, worktreeId: session.worktreeId }));
      if (session.sealantWorkspaceId !== null) {
        const outcome = yield* drainThenTerminate(
          session.id,
          session.sealantWorkspaceId,
          "replacement",
          true,
        );
        // A stop taken whose end is not observed yet goes on too: the wait below is for the
        // lease, released on an observed end or lapsing with the executor's heartbeats.
        if (outcome !== "terminated" && outcome !== "stop-requested" && outcome !== "gone") {
          yield* Effect.logWarning(
            `session engine: capture mode · replacement postponed · ${outcome}`,
          ).pipe(Effect.annotateLogs({ sessionId: session.id }));
          return;
        }
      }
      // The lease is released once the termination is observed; when it was not, it lapses
      // with the executor's heartbeats. Wait for either, bounded.
      const deadline = clock.currentTimeMillisUnsafe() + 60_000;
      while (clock.currentTimeMillisUnsafe() < deadline && !stoppedReplacing(session.id)) {
        const lease = yield* capture.repo.leaseOf(session.worktreeId);
        if (lease === null || !lease.live) break;
        yield* Effect.sleep(Duration.seconds(2));
      }
      // The owner stopped the session while it was being saved: saved and ended, and that is
      // all — no new executor.
      if (stoppedReplacing(session.id)) {
        yield* Effect.logInfo(
          "session engine: capture mode · stopped during the replacement · nothing relaunched",
        ).pipe(Effect.annotateLogs({ sessionId: session.id }));
        return;
      }
      yield* pickUpReplaced(session, "session engine: replacement pickup failed");
    });
    yield* attempt.pipe(
      Effect.ensuring(
        Effect.sync(() => {
          replacing.delete(session.id);
          stoppedDuringReplacement.delete(session.id);
        }),
      ),
    );
  });

  /** Launches a planned relaunch has tried in this process, by session: bounded. */
  const plannedLaunchAttempts = new Map<SessionId, number>();

  /**
   * A planned `launch` after a restart (review 2026-09-28 #9). A process carrying its
   * correlation id says the launch ran, not that its opening turn arrived: only a turn with
   * the correlation, durably accepted, does. So:
   * - `done`: that turn exists, the launch had no opening turn and its process ran, or the
   *   opening turn was just accepted — by the correlated process while it is live and hosted,
   *   else by another live, hosted protocol agent of the session;
   * - otherwise, with no agent live, the launch runs again (under a fresh correlation id when
   *   a process already carries the planned one), at most `PLANNED_LAUNCH_ATTEMPTS` times
   *   here;
   * - `retained`: nothing could take the turn now, or the launch failed. The plan stays for
   *   the next try, and the session says `opening prompt not delivered · …`.
   * Only `done` or the owner's stop clears the plan.
   */
  const finishPlannedLaunch = (
    sessionId: SessionId,
    plan: Extract<RelaunchPlan, { readonly kind: "launch" }>,
  ): Effect.Effect<"done" | "retained"> => {
    const retain = (why: string) =>
      Effect.gen(function* () {
        const words = `${OPENING_PROMPT_NOT_DELIVERED} · ${why}`;
        const current = yield* sessions
          .byId(sessionId)
          .pipe(Effect.catchTag("SessionNotFoundError", () => Effect.succeed(null)));
        // Said once per reason: the reaper asks again every tick.
        if (current !== null && current.summary !== words) {
          yield* Effect.logWarning(`session engine: ${words}`).pipe(
            Effect.annotateLogs({ sessionId, launchCorrelationId: plan.launchCorrelationId }),
          );
          yield* sessions.setSummary(sessionId, words);
        }
        return "retained" as const;
      });
    return Effect.gen(function* () {
      const prompt = plan.start?.prompt?.trim() ?? "";
      const opening =
        prompt === ""
          ? null
          : yield* conversations.byLaunchCorrelation(sessionId, plan.launchCorrelationId);
      // An opening turn still waiting for a process (SLNT-1237) was recorded, not taken.
      if (opening !== null && !isWaitingTurn(opening)) return "done" as const;
      const correlated = yield* processes.byLaunchCorrelation(plan.launchCorrelationId);
      if (prompt === "" && correlated !== null) return "done" as const;
      if (prompt !== "") {
        // Whoever can take the opening turn now: the correlated process first, then any live
        // protocol agent of the session that is hosted here.
        const candidates = [
          ...(correlated === null ? [] : [correlated]),
          ...(yield* processes.listForSession(sessionId)),
        ];
        for (const candidate of candidates) {
          if (
            candidate.sessionId !== sessionId ||
            candidate.kind !== "agent-protocol" ||
            !isLiveAgentProcess(candidate) ||
            !(yield* protocolHost.has(candidate.id))
          ) {
            continue;
          }
          yield* protocolHost.submitTurn(
            sessionId,
            prompt,
            plan.author,
            plan.launchCorrelationId,
            yield* forkSelectionFor(sessionId, undefined),
          );
          plannedLaunchAttempts.delete(sessionId);
          return "done" as const;
        }
      }
      if (yield* agentIsLive(yield* sessions.byId(sessionId))) {
        return yield* retain("the agent runs but cannot take it now");
      }
      const attempts = (plannedLaunchAttempts.get(sessionId) ?? 0) + 1;
      if (attempts > PLANNED_LAUNCH_ATTEMPTS) {
        return yield* retain(`${PLANNED_LAUNCH_ATTEMPTS} launches did not take it`);
      }
      plannedLaunchAttempts.set(sessionId, attempts);
      // A correlation id a process already carries is spent (one process per id): the
      // relaunch plan takes the fresh one before the old executor drains (`launchInternal`).
      const correlation =
        correlated === null
          ? plan.launchCorrelationId
          : isWorkspaceWakeLaunch(plan.launchCorrelationId)
            ? `${plan.launchCorrelationId}:${crypto.randomUUID()}`
            : `relaunch:${crypto.randomUUID()}`;
      // A waiting opening turn goes with the fresh id, so the relaunch's submit finds it
      // rather than asking the same words again.
      if (opening !== null && correlation !== plan.launchCorrelationId)
        yield* conversations.rekeyWaitingTurn(sessionId, plan.launchCorrelationId, correlation);
      // The harness's saved state when there is one; a process that ended before anything
      // harvested it leaves none, and the opening prompt still goes (a protocol start resumes
      // by its own id).
      const state = yield* harnessStateFor(yield* sessions.byId(sessionId)).pipe(
        Effect.catchTag("HarnessStateNotFoundError", () => Effect.succeed(null)),
      );
      yield* launchInternalBody(
        sessionId,
        agentLaunch(plan.argv, {
          state,
          launchCorrelationId: correlation,
          resumeId: plan.resumeId,
          protocolStart: plan.start,
          protocolAuthor: plan.author,
        }),
      );
      plannedLaunchAttempts.delete(sessionId);
      return "done" as const;
    }).pipe(Effect.catch((error) => retain(`the launch failed · ${error.message}`)));
  };

  /**
   * Take up a durable drain intent no fiber in this process is running — after a restart, or
   * after a drain that kept its workspace: a stop finishes its tail (harvest, then the
   * drain); a relaunch or a replacement drains and terminates.
   */
  const resumeDrain = (session: Session) =>
    Effect.gen(function* () {
      const workspaceId = session.sealantWorkspaceId;
      // A relaunch's last step: the launch it planned (`RelaunchPlan`). Taken up only when no
      // launch here is carrying it out, and in the launch gate (SLNT-167): a launch admitted
      // while the plan ran would tear down what it started. One under way leaves the plan for
      // the next pass, read again then.
      const finishRelaunch = oneLaunch(session.id)(
        Effect.gen(function* () {
          const stored = yield* sessions.relaunchOf(session.id);
          if (stored === null || relaunching.has(session.id) || stopUnderWay(session.id)) {
            return;
          }
          const plan = readRelaunchPlan(stored);
          relaunching.set(session.id, planIdOf(stored));
          yield* Effect.logInfo(
            "session engine: capture mode · finishing a relaunch after a restart",
          ).pipe(Effect.annotateLogs({ sessionId: session.id, kind: plan.kind }));
          // Kept until the attempt has run its course, so a restart in the middle tries again;
          // the correlation id makes the launch and its opening turn happen once. A launch
          // whose opening turn was not accepted keeps its plan (`finishPlannedLaunch`).
          const attempt: Effect.Effect<"done" | "retained"> =
            plan.kind === "launch"
              ? finishPlannedLaunch(session.id, plan)
              : resumeSession(session.id, plan.harness).pipe(
                  Effect.as("done" as const),
                  Effect.catch((error) =>
                    Effect.logWarning("session engine: the relaunch could not be finished").pipe(
                      Effect.annotateLogs({ sessionId: session.id, error: String(error) }),
                      Effect.as("done" as const),
                    ),
                  ),
                );
          yield* attempt.pipe(
            Effect.onExit((exit) =>
              Effect.suspend(() => {
                // The plan carried out now: a launch it ran may have planned its own, and a
                // launch that ended took it out already (`launchInternal`).
                const own = relaunching.get(session.id);
                relaunching.delete(session.id);
                return own !== undefined && Exit.isSuccess(exit) && exit.value === "done"
                  ? endPlannedLaunch(session.id, own, true)
                  : Effect.void;
              }),
            ),
          );
        }),
      ).pipe(
        Effect.catch(() =>
          Effect.logInfo(
            "session engine: capture mode · the relaunch waits · a launch of the session is under way",
          ).pipe(Effect.annotateLogs({ sessionId: session.id })),
        ),
      );
      if (session.captureDrain === null) {
        yield* finishRelaunch;
        return;
      }
      if (workspaceId === null) {
        yield* endDrain(session.id);
        yield* removeIfRequested(session.id);
        yield* finishRelaunch;
        return;
      }
      if (session.captureDrain === "replacement") {
        // A pre-release executor's replacement taken up after a restart starts the holder's
        // `mend.toml` Services again, as one finished in this process does.
        const retiring =
          capture !== null && harnessLayoutConfig.flag === "person"
            ? yield* harnessLayouts.retirementOf(workspaceId)
            : null;
        yield* replaceExecutor(session);
        yield* restartReplacedServices(
          session,
          retiring?.sessionId === session.id ? retiring.restart : [],
        );
        // A pre-release executor's replacement taken up after a restart: its retirement ends
        // with it (docs/adr/0016, decision 14).
        if (capture !== null && harnessLayoutConfig.flag === "person") {
          const retirement = yield* harnessLayouts.retirementOf(workspaceId);
          const after = yield* sessions
            .byId(session.id)
            .pipe(Effect.catchTag("SessionNotFoundError", () => Effect.succeed(null)));
          if (retirement !== null && after?.sealantWorkspaceId !== workspaceId) {
            yield* harnessLayouts.clearRetirement(workspaceId);
          }
        }
        return;
      }
      // A relaunch the owner's stop cancelled drains as a stop does: whatever runs in the
      // workspace now is theirs.
      if (
        session.captureDrain === "relaunch" &&
        (yield* sessions.relaunchOf(session.id)) !== null
      ) {
        const outcome = yield* drainThenTerminate(session.id, workspaceId, "relaunch", true);
        if (outcome === "terminated" || outcome === "stop-requested" || outcome === "gone") {
          yield* finishRelaunch;
        }
        return;
      }
      yield* sweepWorkspace(session.id);
    }).pipe(
      asSealantUser(session.ownerUserId),
      Effect.catchCause((cause) =>
        Effect.logWarning("session engine: a drain could not be taken up").pipe(
          Effect.annotateLogs({ sessionId: session.id, cause: String(cause) }),
        ),
      ),
    );

  /**
   * The lease reaper (every 10 s):
   * - drains no fiber here is running are taken up again, and removals whose workspace has
   *   gone happen;
   * - a session that reads live whose lease expired is a dead or paused executor. A positively
   *   dead one (`workspaceState`) settles honestly — "executor lost · lease expired" — and the
   *   next resume is a pickup; an answering one paused itself on the lost heartbeat and resumes
   *   on its own once heartbeats land again, and one the platform did not answer for is looked
   *   at again next tick: nothing is killed either way;
   * - a live lease whose planned drain is due (`planExecutorCap`) is replaced.
   */
  const captureReaper = Effect.fn("SessionEngine.captureReaper")(function* () {
    if (capture === null) return;
    yield* reconcileStaleRuns();
    yield* resolveExecutorCreates();
    const unanswered = new Set(
      (yield* sessions.listExecutorCreates()).map((pending) => pending.sessionId),
    );
    for (const session of yield* sessions.listCaptureDrains()) {
      const workspaceId = session.sealantWorkspaceId;
      // A Stop owns its drain from the moment it takes the intent, while it still closes the
      // agent. Taken up here then, the agent's row ends without the fold and the session
      // reads `running` for good (SLNT-111).
      if (stopUnderWay(session.id) || stopTailRunning(session.id)) continue;
      if (replacing.has(session.id) || relaunching.has(session.id)) continue;
      if (workspaceId !== null && drains.has(workspaceId)) continue;
      // Kept, and nothing changed since: wait (10 s doubling to 5 min) rather than flush again.
      if (yield* keptDrainWaits(session)) continue;
      yield* Effect.logInfo("session engine: capture mode · a drain no fiber runs · taken up").pipe(
        Effect.annotateLogs({ sessionId: session.id, reason: session.captureDrain }),
      );
      yield* forkSealantBackground(resumeDrain(session), scope);
    }
    for (const session of yield* sessions.listRemovalRequested()) {
      const workspaceId = session.sealantWorkspaceId;
      if (session.captureDrain !== null || stopTailRunning(session.id)) continue;
      if (workspaceId !== null && drains.has(workspaceId)) continue;
      yield* forkSealantBackground(
        stopWorkspaceIfUnleased(session.id).pipe(asSealantUser(session.ownerUserId)),
        scope,
      );
    }
    const unsettled = yield* sessions.listUnsettled();
    // Saved and asked to stop, its termination not observed then: `stopping` until the
    // platform reports the workspace gone, and settled then.
    for (const session of unsettled) {
      if (session.status !== "stopping" || session.captureDrain !== null) continue;
      if (stopTailRunning(session.id) || investigatingEnds.has(session.id)) continue;
      const workspaceId = session.sealantWorkspaceId;
      if (workspaceId !== null && drains.has(workspaceId)) continue;
      const gone =
        workspaceId === null ||
        (yield* lookupWorkspace(workspaceId).pipe(asSealantUser(session.ownerUserId))).kind ===
          "gone";
      if (!gone) continue;
      // A lost create's executor whose stop was taken and not seen to end: ended now.
      if (workspaceId !== null && session.summary === LAUNCH_STOP_UNOBSERVED_SUMMARY) {
        yield* settleInterruptedLaunch(session.id, workspaceId, "gone");
      } else {
        yield* settleIfStopping(session.id);
      }
    }
    const active = unsettled.filter((session) => ACTIVE_STATUSES.has(session.status));
    for (const session of active) {
      if (session.sealantWorkspaceId === null) continue;
      // Its row names a previous executor while a create's answer is not on it: the lease is
      // the unseen one's (`resolveExecutorCreate`).
      if (unanswered.has(session.id)) continue;
      const lease = yield* capture.repo.leaseOf(session.worktreeId);
      if (lease === null || lease.executorId !== session.id) continue;
      if (lease.live) {
        if (drains.has(session.sealantWorkspaceId) || session.captureDrain !== null) continue;
        // What the executor holds between flushes, and whether its snaps are failing: a
        // status read every `statusInterval` (nothing flushed, nothing snapped).
        const lastRead = sessionScopes.peek(session.id).statusReadAt;
        if (
          !statusReading.has(session.id) &&
          (lastRead === null ||
            clock.currentTimeMillisUnsafe() - lastRead >=
              Duration.toMillis(drainPolicy.statusInterval))
        ) {
          statusReading.add(session.id);
          yield* forkSealantBackground(
            readCaptureStatusOf(session.id, Duration.toMillis(drainPolicy.statusInterval)).pipe(
              inOwnTrace("mend.session.read_capture_status", {
                attributes: { "mend.session_id": session.id },
              }),
              Effect.catchCause((cause) =>
                Effect.logWarning("session engine: capture status read failed").pipe(
                  Effect.annotateLogs({ sessionId: session.id, cause: String(cause) }),
                ),
              ),
              Effect.ensuring(Effect.sync(() => statusReading.delete(session.id))),
            ),
            scope,
          );
        }
        // The platform's own deadline for this executor (`runtimeDeadline`), read in the
        // background and kept once known; null until then, or where the runtime has none.
        const deadline = runtimeDeadlines.get(session.sealantWorkspaceId);
        if (
          !deadlineReading.has(session.sealantWorkspaceId) &&
          (deadline === undefined ||
            (deadline.at === null &&
              clock.currentTimeMillisUnsafe() - deadline.readAtMs >=
                Duration.toMillis(drainPolicy.statusInterval)))
        ) {
          deadlineReading.add(session.sealantWorkspaceId);
          yield* forkSealantBackground(
            readRuntimeDeadline(session, session.sealantWorkspaceId).pipe(
              inOwnTrace("mend.session.read_runtime_deadline", {
                attributes: { "mend.session_id": session.id },
              }),
              asSealantUser(session.ownerUserId),
            ),
            scope,
          );
        }
        // Rows from before the executor's start was stamped count from their latest run.
        const executorStartedAt =
          session.executorStartedAt ??
          (yield* sessionRuns.latestForSession(session.id))?.startedAt ??
          null;
        // What this executor was observed to ship (`observeCaptureThroughput`), against what
        // it was last seen holding: the lead grows with what is pending at that rate.
        const throughput = throughputs.get(session.sealantWorkspaceId) ?? null;
        const plan = planExecutorCap({
          executorStartedAt,
          // `workspace.runtimeDeadline()` once the SDK reports it (sealant's next SDK); SDK
          // 0.37.2 answers null and the configuration or the fallback age plans the drain
          // (PLATFORM-FEEDBACK.md 2026-09-27, "The runtime deadline").
          platformDeadline: deadline?.at ?? null,
          maxSeconds: drainPolicy.executorMaxSeconds,
          drainEstimateSeconds: drainPolicy.drainEstimateSeconds,
          marginSeconds: drainPolicy.deadlineMarginSeconds,
          fallbackAgeSeconds: REPLACEMENT_AGE_SECONDS,
          pendingBytes: session.capturePendingBytes,
          bytesPerSecond: throughput?.bytesPerSecond ?? null,
          pendingObjects: session.capturePending,
          objectsPerSecond: throughput?.objectsPerSecond ?? null,
        });
        if (executorCapDue(plan, clock.currentTimeMillisUnsafe())) {
          yield* Effect.logInfo("session engine: capture mode · planned drain due").pipe(
            Effect.annotateLogs({
              sessionId: session.id,
              source: plan.kind === "planned" ? plan.source : null,
              deadline: plan.kind === "planned" ? (plan.deadline?.toISOString() ?? null) : null,
            }),
          );
          yield* forkSealantBackground(
            replaceExecutor(session).pipe(asSealantUser(session.ownerUserId)),
            scope,
          );
        }
        continue;
      }
      if (lease.expiresAt === null) continue;
      const judged = yield* judgeLapsedLease(session, lease, null);
      if (judged.workspaceId !== session.sealantWorkspaceId) {
        // The lease is an earlier launch's, not the row's executor's: nothing of the row's is
        // picked up over it. Released only once that launch's own executor is judged ended.
        if (judged.state === "dead") {
          // Work put off for that executor runs first, as at every other release.
          if (judged.workspaceId !== null) yield* owedBeforeRelease(judged.workspaceId);
          yield* capture.repo.release(session.worktreeId, lease.epoch);
          yield* Effect.logInfo(
            "session engine: capture mode · a lapsed lease of an earlier launch · its executor ended · released",
          ).pipe(Effect.annotateLogs({ sessionId: session.id, epoch: lease.epoch }));
        }
        continue;
      }
      const state = judged.state;
      if (state === "kept") {
        // Ended on its runtime, kept by the platform for recovery (e2e run 5): not dead, not
        // picked up. Its lease and its token stay; the stop drain asks sealant what it is and
        // reads `not saved · executor kept for recovery` until sealant confirms an end.
        yield* Effect.logWarning(
          "session engine: capture mode · lease expired · the platform keeps the executor · nothing released",
        ).pipe(Effect.annotateLogs({ sessionId: session.id, epoch: lease.epoch }));
        // Folded after, as the dead-lease pickup is (`confirmDeadExecutor`): the reap ends the
        // agent's row, and a drain the platform ends at once never writes `stopping`.
        yield* forkSealantBackground(
          stopWorkspaceQuietly(session.id, { force: true, reason: "stop" }).pipe(
            Effect.andThen(
              reconcileSession(session.id, { sweep: false }).pipe(
                Effect.ignore({
                  log: "Warn",
                  message: "session engine: reconcile session failed; skipped",
                }),
              ),
            ),
            asSealantUser(session.ownerUserId),
          ),
          scope,
        );
        continue;
      }
      if (state !== "dead") {
        yield* Effect.logInfo(
          state === "answering"
            ? "session engine: capture mode · lease expired but the executor answers · paused until its heartbeat lands"
            : "session engine: capture mode · lease expired · the platform did not answer · looking again next tick",
        ).pipe(Effect.annotateLogs({ sessionId: session.id, epoch: lease.epoch }));
        continue;
      }
      yield* confirmDeadExecutor(session).pipe(
        asSealantUser(session.ownerUserId),
        Effect.catch((error) =>
          Effect.logWarning("session engine: capture reaper could not settle a lost executor").pipe(
            Effect.annotateLogs({ sessionId: session.id, error: String(error) }),
          ),
        ),
      );
    }
  });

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

  // ─── observed external agents (the harness home as a sensor) ──────────
  //
  // A coding agent the user runs by hand — in a mend shell, an SSH session, an editor
  // terminal — writes its state into the harness home like any engine-launched one. That makes
  // it observable server-side: transcript writes are the "an agent is working" signal, read
  // from the mounted home on disk (co-located) or from the worktree's head capture, which the
  // executor takes 2-10 s after a write (the capture store), per person in a per-person
  // executor (`observationSightOf`). opencode keeps no transcript file and is never observed.
  // Observed agents become `agent-external` process rows, so the session
  // fold reads `running`, the workspace lease holds, and the settle-time harvest captures
  // the conversation. Mend observes; it does not own the process — it cannot steer or
  // stop it, and the row records only what was seen.

  /**
   * A transcript this quiet no longer reads as a live agent. Generous on purpose: a user
   * reading output or composing the next message writes nothing, and an end here is an
   * inference — if the writes come back, the next pass simply observes a new row and the
   * session reopens.
   */
  const EXTERNAL_AGENT_QUIET_MS = 300_000;

  /** Writes older than the engine's own agent exit are its tail, not external work. */
  const EXTERNAL_AGENT_EXIT_SKEW_MS = 2_000;

  /**
   * Blindness is worth a warning, once per session+harness: a harness home the engine
   * cannot read (a root-owned 0700 dir written by the workspace — codex does this) makes
   * every external agent in it invisible, and the observer would otherwise stay silent
   * about it. The mode keeper in the relocate script is the countermeasure; this is the
   * alarm for when it is not enough.
   */
  const observerBlindnessWarned = new Set<string>();

  const warnIfHarnessHomeUnreadable = (
    harnessHome: string,
    harness: string,
    sessionId: SessionId,
  ) =>
    Effect.gen(function* () {
      const key = `${sessionId}:${harness}`;
      if (observerBlindnessWarned.has(key)) return;
      const blocked = yield* Effect.promise(async () => {
        for (const dir of HARNESS_STATE[harness]?.homeDirs ?? []) {
          const target = path.join(harnessHome, dir);
          try {
            await fs.access(target, fsConstants.R_OK | fsConstants.X_OK);
          } catch (cause) {
            const code =
              typeof cause === "object" && cause !== null && "code" in cause ? cause.code : null;
            if (code === "EACCES" || code === "EPERM") return target;
          }
        }
        return null;
      });
      if (blocked === null) return;
      observerBlindnessWarned.add(key);
      yield* Effect.logWarning(
        "session engine: harness home unreadable — external agents in it are invisible",
      ).pipe(Effect.annotateLogs({ sessionId, harness, path: blocked }));
    });

  /**
   * Head captures already read for transcripts, per worktree: the newest transcript under each
   * place and harness, kept while the head stands. An executor captures 2-10 s after a write,
   * so a head that has not moved has nothing new to say, and the pass reads nothing.
   */
  const observedHeads = new Map<
    WorktreeId,
    {
      readonly manifestKey: string;
      readonly found: Map<string, ReadonlyArray<CapturedTranscript>>;
      pass: number;
    }
  >();

  let observationPass = 0;

  /**
   * `harness`'s transcripts under `place` in the worktree's head capture, newest first. None
   * when the harness keeps no transcript file; `HOME_UNREAD` when the head cannot be read
   * (said once per worktree: blindness, never an error).
   */
  const capturedTranscriptsAt = (
    worktreeId: WorktreeId,
    head: { readonly manifestKey: string },
    place: ConversationPlace,
    harness: string,
  ): Effect.Effect<ReadonlyArray<CapturedTranscript> | typeof HOME_UNREAD> =>
    Effect.gen(function* () {
      const dir = HARNESS_STATE[harness]?.liveTranscriptDir ?? null;
      if (capture === null || dir === null) return [];
      let seen = observedHeads.get(worktreeId);
      if (seen === undefined || seen.manifestKey !== head.manifestKey) {
        seen = { manifestKey: head.manifestKey, found: new Map(), pass: observationPass };
        observedHeads.set(worktreeId, seen);
      }
      seen.pass = observationPass;
      const key = underPlace(place, dir);
      const known = seen.found.get(key);
      if (known !== undefined) return known;
      const blobs = capture.blobs;
      const read = yield* inOneReadPass(
        Effect.gen(function* () {
          const manifest = yield* decodeManifest(
            head.manifestKey,
            yield* blobs.get(head.manifestKey),
          );
          const files = yield* listCaptureFiles(manifest, "workspace", key);
          const carried =
            place.carried === null
              ? null
              : yield* readCaptureFileBytes(manifest, "workspace", place.carried).pipe(
                  Effect.map((bytes) => new TextDecoder().decode(bytes)),
                  Effect.orElseSucceed(() => null),
                );
          return capturedTranscriptsOf(place, harness, files, parseCarriedTranscripts(carried));
        }).pipe(Effect.provideService(BlobStore, blobs)),
      ).pipe(Effect.result);
      if (Result.isFailure(read)) {
        const warned = `${worktreeId}:capture`;
        if (!observerBlindnessWarned.has(warned)) {
          observerBlindnessWarned.add(warned);
          yield* Effect.logWarning(
            "session engine: head capture unreadable — external agents in it are invisible",
          ).pipe(Effect.annotateLogs({ worktreeId, error: String(read.failure) }));
        }
        return HOME_UNREAD;
      }
      seen.found.set(key, read.success);
      return read.success;
    });

  /**
   * Where an agent run by hand in this session's executor writes, as the observer reads it
   * (`ObservationSight`). Co-located: the session's own mounted harness home, on disk, which
   * only this session's processes write. The capture store (the default): the executor
   * mounts nothing of the store, so its home is read from the worktree's head capture, and
   * that home is the worktree's, written by every session in it — the shared home in a
   * `shared` executor, in a `person` one the session owner's saved directory
   * (docs/adr/0016). Only the owner's: a shell is the owner's and a Remote-SSH login is the
   * launcher's, so an agent run by hand runs as the owner of a session there, and one
   * person's agents are never read into another's session. Null: no one's to read.
   */
  const observationSightOf = Effect.fnUntraced(function* (
    session: Session,
    workspaceId: SealantWorkspaceId,
    rows: ReadonlyArray<SessionProcess>,
  ) {
    if (capture === null) {
      const project = yield* projects.byId(session.projectId);
      const home = harnessHomePathOf(project.storePath, session.id);
      return {
        person: null,
        home,
        locate: (harness) => locateLiveTranscript(home, harness),
        writers: rows,
        sinceMs: 0,
      } satisfies ObservationSight;
    }
    const layout = layoutSteps.personPossible()
      ? yield* executorLayoutOf(session, workspaceId)
      : "shared";
    const person = layout === "person" ? session.ownerUserId : null;
    if (layout === "person" && person === null) return null;
    const place = person === null ? SHARED_PLACE : personalPlaceOf(person);
    // The head as this pass finds it; one still saving its workspace says nothing yet.
    const found = (yield* capture.repo.headOf(session.worktreeId))?.head ?? null;
    const head =
      found === null ||
      (typeof found.sections === "object" &&
        found.sections !== null &&
        "workspace" in found.sections &&
        found.sections.workspace === "pending")
        ? null
        : found;
    const members = yield* sessions.listForWorktree(session.worktreeId);
    const known = yield* processes.listForSessions(members.map((member) => member.id));
    const ownerOf = new Map(members.map((member) => [member.id, member.ownerUserId]));
    // The home is the worktree's, so siblings read the same transcripts: a conversation
    // another session of the worktree carries is that session's.
    const elsewhere = new Set(
      known.flatMap((row) =>
        row.sessionId !== session.id && row.providerSessionId !== null
          ? [row.providerSessionId]
          : [],
      ),
    );
    return {
      person,
      home: null,
      locate: (harness, following) =>
        head === null
          ? Effect.succeed(HOME_UNREAD)
          : capturedTranscriptsAt(session.worktreeId, head, place, harness).pipe(
              Effect.map((transcripts) =>
                transcripts === HOME_UNREAD
                  ? HOME_UNREAD
                  : (transcripts.find((transcript) =>
                      following === null
                        ? transcript.providerSessionId === null ||
                          !elsewhere.has(transcript.providerSessionId)
                        : transcript.providerSessionId === following,
                    ) ?? null),
              ),
            ),
      // A person's saved directory is written by the processes that run as them; a shared
      // home by every process of the worktree.
      writers:
        person === null
          ? known
          : known.filter((row) => (row.runsAs ?? ownerOf.get(row.sessionId)) === person),
      // The home outlives the session: what it held before the session began is history.
      sinceMs: session.createdAt.getTime(),
    } satisfies ObservationSight;
  });

  const observeSessionExternalAgents = Effect.fnUntraced(function* (sessionId: SessionId) {
    const session = yield* sessions.byId(sessionId);
    if (session.sealantWorkspaceId === null) return;
    const workspaceId = session.sealantWorkspaceId;
    const rows = yield* processes.listForSession(sessionId);
    const sight = yield* observationSightOf(session, workspaceId, rows);
    if (sight === null) return;
    // While the engine runs its own agent in this home, transcript writes are presumed to
    // be its — observation only fills the gap where mend is otherwise blind.
    const engineAgentLive = sight.writers.some(
      (row) => isLiveAgentProcess(row) && isEngineAgentProcess(row),
    );
    // An engine agent's final writes stay fresh for a while after it exits; only
    // activity that postdates the newest engine-agent exit reads as external.
    const lastEngineExitMs = sight.writers.reduce(
      (latest, row) =>
        isEngineAgentProcess(row) && row.exitedAt !== null && row.exitedAt.getTime() > latest
          ? row.exitedAt.getTime()
          : latest,
      0,
    );
    const now = clock.currentTimeMillisUnsafe();
    for (const harness of Object.keys(HARNESS_STATE)) {
      const observed = rows.find(
        (row) =>
          row.kind === "agent-external" &&
          row.harness === harness &&
          row.exitedAt === null &&
          row.sealantWorkspaceId === workspaceId,
      );
      // While an agent of Mend's writes into the same home, an observed row follows its own
      // conversation: the newest transcript there may be the engine's.
      const transcript = yield* sight.locate(
        harness,
        engineAgentLive ? (observed?.providerSessionId ?? null) : null,
      );
      // No answer this pass (a read that failed, a head still saving): an observed row stays
      // as it is, and nothing new is observed, until a pass can read the home again.
      if (transcript === HOME_UNREAD) continue;
      const fresh = transcript !== null && now - transcript.mtimeMs < EXTERNAL_AGENT_QUIET_MS;
      if (observed !== undefined) {
        if (!fresh) {
          // The writes went quiet: record the observed end, harvest the conversation,
          // checkpoint the turn boundary — but never sweep the workspace. Quiet is an
          // inference, not an exit: the agent may sit between turns, and its next write
          // revives it as a fresh observed row. The workspace outlives the inference;
          // the platform TTL remains its backstop.
          yield* observeAgentEnd(
            observed,
            { how: "exited", exitCode: null, outcome: "completed", summary: null },
            finishIfRecorded(observed, "turn-boundary", false),
            { whenContinued: "skip" },
          );
        } else if (
          transcript.providerSessionId !== null &&
          observed.providerSessionId !== transcript.providerSessionId
        ) {
          yield* processes.setProviderSessionId(observed.id, transcript.providerSessionId);
        }
        continue;
      }
      if (engineAgentLive) continue;
      if (transcript === null) {
        if (sight.home !== null) {
          yield* warnIfHarnessHomeUnreadable(sight.home, harness, sessionId);
        }
        continue;
      }
      if (transcript.mtimeMs <= lastEngineExitMs + EXTERNAL_AGENT_EXIT_SKEW_MS) continue;
      // Within the skew, a write as the session began is not taken for history: the mtime is
      // the executor's coarse clock, the session's start Mend's.
      if (transcript.mtimeMs < sight.sinceMs - EXTERNAL_AGENT_EXIT_SKEW_MS) continue;
      // A settled session revives only on writes that POSTDATE the settle: its last
      // agent's tail writes stay fresh for a while, and a workspace stopped at settle
      // can never write again — only a genuinely live agent produces newer ones.
      if (
        session.settledAt !== null &&
        transcript.mtimeMs <= session.settledAt.getTime() + EXTERNAL_AGENT_EXIT_SKEW_MS
      ) {
        continue;
      }
      const { providerSessionId } = transcript;
      // A conversation some past row already carries needs no new row while quiet —
      // late observation is for work mend never saw, not a re-run of history.
      const alreadyObserved =
        providerSessionId !== null &&
        rows.some((row) => row.providerSessionId === providerSessionId);
      if (!fresh && alreadyObserved) continue;
      const created = yield* processes.create({
        sessionId,
        sealantWorkspaceId: workspaceId,
        sealantSessionId: null,
        sealantRunId: null,
        kind: "agent-external",
        harness,
        providerSessionId,
        label: `${harness} (observed)`,
        argv: [],
        status: "running",
        runsAs: sight.person,
      });
      yield* reconcileSession(sessionId, { sweep: false });
      if (!fresh) {
        // LATE observation: the conversation happened and went quiet before mend could
        // see it (an unreadable window, a mend restart). It still becomes part of the
        // record — the row is observed and immediately ends, and the end-path harvest
        // captures the conversation.
        yield* observeAgentEnd(
          created,
          { how: "exited", exitCode: null, outcome: "completed", summary: null },
          finishIfRecorded(created, "turn-boundary", false),
          { whenContinued: "skip" },
        );
      }
    }
  });

  /**
   * One observation pass over every session that could host an external agent: any session
   * holding a live process row (a shell keeping the workspace, a Service, an already
   * observed agent), plus recently settled sessions whose workspace pointer survives —
   * a quiet-settled session must revive when its agent writes again. Quiet per session —
   * one broken session never blinds the rest.
   */
  const observeExternalAgents = Effect.fn("SessionEngine.observeExternalAgents")(function* () {
    observationPass += 1;
    const live = yield* processes.listLive();
    const sessionIds = new Set(live.map((row) => row.sessionId));
    for (const settled of yield* sessions.listRecentlySettled()) {
      sessionIds.add(settled.id);
    }
    for (const sessionId of sessionIds) {
      yield* observeSessionExternalAgents(sessionId).pipe(
        Effect.catch((error) =>
          Effect.logWarning("session engine: external-agent observation failed").pipe(
            Effect.annotateLogs({ sessionId, error: String(error) }),
          ),
        ),
      );
    }
    // A worktree no pass read is no longer watched: its head is not kept.
    for (const [worktreeId, seen] of observedHeads) {
      if (seen.pass < observationPass) observedHeads.delete(worktreeId);
    }
  });

  /**
   * The pids sealantd reported when it started the executor's live recorded processes
   * (`processStarted` in each one's record): what the retire check counts as Mend's. A process
   * whose start cannot be read is something Mend cannot check.
   */
  const recordedPidsOf = Effect.fnUntraced(function* (live: ReadonlyArray<SessionProcess>) {
    // An adopted Service and an observed agent run no process of Mend's.
    const read = yield* Effect.forEach(
      live.filter((row) => row.sealantRunId !== null),
      (row) =>
        (row.sealantRunId === null
          ? Effect.succeed(Option.none())
          : sealant.recordTimeline(row.sealantRunId).pipe(
              Stream.filterMap((entry) =>
                entry.kind === "processStarted"
                  ? Result.succeed(entry.data)
                  : Result.fail(undefined),
              ),
              Stream.runHead,
            )
        ).pipe(
          Effect.timeout(RECORD_READ_TIMEOUT),
          Effect.map(Option.getOrNull),
          Effect.orElseSucceed(() => null),
          Effect.map((started) => ({ row, started })),
        ),
      { concurrency: 4 },
    );
    const known: Array<{ readonly pid: number; readonly startedAt: number | null }> = [];
    const unknown: Array<RetirementStopRecord> = [];
    for (const { row, started } of read) {
      if (started === null) {
        unknown.push(uncheckedStop(`the start of ${row.label ?? row.kind} is not in its record`));
        continue;
      }
      // Microseconds, as a decimal string: the second it started, for the pid-reuse guard.
      const micros = Number(started.startedAt);
      known.push({
        pid: started.pid,
        startedAt: Number.isFinite(micros) && micros > 0 ? Math.floor(micros / 1_000_000) : null,
      });
    }
    return { known, unknown };
  });

  /**
   * What would stop if the executor were replaced now (decision 14): what Mend recorded
   * (terminals, shells, hand-started Services, turns in flight), and, with `inside`, what runs
   * in it that Mend did not start and the sidecar's containers, checked by one root exec. A
   * check that cannot be made is an `unchecked` stop, never "nothing found".
   */
  const retirementStopsFor = Effect.fnUntraced(function* (
    holder: Session,
    workspaceId: SealantWorkspaceId,
    inside: boolean,
  ) {
    const live = yield* processes.listLiveForWorkspace(workspaceId);
    const serviceRows = new Map<
      string,
      { readonly name: string; readonly declarationSource: string }
    >();
    for (const serviceId of new Set(live.flatMap((row) => row.serviceId ?? []))) {
      const service = yield* services.byId(serviceId);
      if (service !== null) serviceRows.set(serviceId, service);
    }
    const labels = new Map<string, string>();
    for (const sessionId of new Set(live.map((row) => row.sessionId))) {
      const member = yield* sessions
        .byId(sessionId)
        .pipe(Effect.catchTag("SessionNotFoundError", () => Effect.succeed(null)));
      labels.set(sessionId, member?.label ?? member?.worktree ?? sessionId);
    }
    const quiet = new Map<string, boolean | null>();
    for (const row of live) {
      if (row.kind !== "agent-protocol") continue;
      const quiescence = yield* protocolHost.quiescence(row.id);
      quiet.set(row.id, quiescence?.quiescent ?? null);
    }
    // Starts and turns admitted before the executor was marked `retiring` and not yet a
    // process or a turn the agent reports: a launch under way for any session of the worktree,
    // a turn being queued, a queued turn not yet sent, an `install.sh` still running.
    const inFlight: Array<RetirementStopRecord> = [];
    for (const member of yield* sessions.listForWorktree(holder.worktreeId)) {
      const label = member.label ?? member.worktree;
      if (launchGate.underWay(member.id) || creatingExecutors.has(member.id)) {
        inFlight.push({ kind: "turn", label: `${label} · a start under way` });
      }
      if (member.sealantWorkspaceId === workspaceId) {
        const queued = (turnsBeingQueued.get(member.id) ?? 0) > 0;
        const open = live.some(
          (row) => row.sessionId === member.id && row.kind === "agent-protocol",
        )
          ? (yield* conversations.openTurns(member.id)).length > 0
          : false;
        if (queued || open) inFlight.push({ kind: "turn", label: `${label} · a turn queued` });
      }
    }
    for (const [key, bootstrap] of personBootstraps) {
      if (key.startsWith(`${workspaceId}\u0000`) && bootstrap !== undefined) {
        inFlight.push({ kind: "process", label: "install.sh (running)" });
      }
    }
    const recorded = [
      ...retirementStopsOf({
        processes: live,
        services: serviceRows,
        sessionLabel: (sessionId) => labels.get(sessionId) ?? sessionId,
        quiescent: (processId) => quiet.get(processId) ?? null,
      }),
      ...inFlight,
    ];
    if (!inside) return { live, stops: recorded, checkedAt: null };
    const { known, unknown } = yield* recordedPidsOf(live);
    const docker = holder.workspaceImage?.services.docker ?? true;
    const found = yield* sealant
      .exec(workspaceId, ["sh", "-c", retireCheckScript({ known, docker })])
      .pipe(
        Effect.map((result) => parseRetireCheck(result.stdout)),
        Effect.catch((error) => Effect.succeed(retireNotChecked(error.message))),
        Effect.timeoutOrElse({
          duration: RETIRE_CHECK_TIMEOUT,
          orElse: () =>
            Effect.succeed(
              retireNotChecked(`it did not answer in ${Duration.format(RETIRE_CHECK_TIMEOUT)}`),
            ),
        }),
      );
    const stops = [
      ...recorded,
      ...unknown,
      ...found.stops,
      ...(found.checked || found.stops.some((entry) => entry.kind === "unchecked")
        ? []
        : [uncheckedStop("what runs in it could not be checked: the check did not finish")]),
    ];
    return { live, stops, checkedAt: new Date(clock.currentTimeMillisUnsafe()) };
  });

  /**
   * The end of a replacement (decision 14): the final flush, and the executor goes only once it
   * is saved (`drainThenTerminate`); then its retirement is over and the holder's protocol agent
   * starts again, per person, with its `mend.toml` Services. Fails with why when it did not go.
   */
  const finishReplacement = Effect.fnUntraced(function* (
    holder: Session,
    workspaceId: SealantWorkspaceId,
    plan: {
      readonly relaunch: boolean;
      readonly restart: ReadonlyArray<string>;
      readonly manual: boolean;
    },
  ) {
    if (capture === null) return;
    const outcome = yield* drainThenTerminate(holder.id, workspaceId, "replacement", true);
    if (outcome !== "terminated" && outcome !== "stop-requested" && outcome !== "gone") {
      // Kept, never lost: the drain's own intent asks again, and nothing new starts in it.
      return yield* new ReplacementNotSavedError({
        workspaceId,
        outcome,
        message: `not replaced yet · the final flush was not saved (${outcome})`,
      });
    }
    yield* Effect.logInfo(
      "session engine: pre-release executor · saved · replaced · the next launch runs each person as themselves",
    ).pipe(Effect.annotateLogs({ sessionId: holder.id, workspaceId, manual: plan.manual }));
    const deadline = clock.currentTimeMillisUnsafe() + 60_000;
    while (clock.currentTimeMillisUnsafe() < deadline) {
      const lease = yield* capture.repo.leaseOf(holder.worktreeId);
      if (lease === null || !lease.live) break;
      yield* Effect.sleep(Duration.seconds(2));
    }
    yield* harnessLayouts.clearRetirement(workspaceId);
    if (plan.relaunch && !stoppedReplacing(holder.id)) {
      yield* pickUpReplaced(holder, "session engine: the replacement's relaunch failed");
    }
    yield* restartReplacedServices(holder, plan.restart);
  });

  /**
   * Replace a retiring executor (decision 14). Marked `retiring` first (every new start
   * refused, the launcher's included), then everything that would stop is checked again,
   * what runs in it included. On its own it goes ahead only when nothing would; for the
   * change's owner ("Replace this workspace now") only when nothing more would stop than they
   * were shown, and never with a turn in flight. Every way it does not finish, a crash
   * aside (the sweep recovers that), takes the executor back to `marked`, with why.
   */
  const replaceRetiring = Effect.fn("SessionEngine.replaceRetiring")(function* (
    holder: Session,
    workspaceId: SealantWorkspaceId,
    manual: { readonly shown: ReadonlyArray<RetirementStopRecord> } | null,
  ): Effect.fn.Return<"under-way" | "held", WorkspaceReplaceRefusedError> {
    if (capture === null) return "held";
    // One replacement per holder: another one, or a cap replacement, is already under way.
    if (replacing.has(holder.id) || drains.has(workspaceId)) return "held";
    if (!(yield* harnessLayouts.beginRetiring(workspaceId))) return "held";
    replacing.add(holder.id);
    const unmark = (
      stops: ReadonlyArray<RetirementStopRecord>,
      reason: string,
      checkedAt: Date | null,
    ) =>
      harnessLayouts
        .unmarkRetiring(workspaceId, { stops, reason, checkedAt })
        .pipe(
          Effect.andThen(
            Effect.logInfo(`session engine: pre-release executor · ${reason}`).pipe(
              Effect.annotateLogs({ sessionId: holder.id, workspaceId }),
            ),
          ),
        );
    const refuse = (message: string) =>
      new WorkspaceReplaceRefusedError({ sessionId: holder.id, message });
    const checked = yield* retirementStopsFor(holder, workspaceId, true).pipe(
      Effect.catchCause((cause) =>
        unmark(
          [],
          `not replaced · what would stop could not be read (${Cause.pretty(cause)})`,
          null,
        ).pipe(
          Effect.andThen(Effect.sync(() => replacing.delete(holder.id))),
          Effect.andThen(Effect.succeed(null)),
        ),
      ),
    );
    if (checked === null) {
      return manual === null
        ? "held"
        : yield* refuse("What would stop could not be read. Nothing was stopped; try again.");
    }
    const { live, stops } = checked;
    const holdsBack =
      manual === null
        ? stops.length > 0
        : refusesManualReplacement(stops) || !stopsWithin(stops, manual.shown);
    if (holdsBack) {
      yield* unmark(stops, notReplacedWords(stops), checked.checkedAt);
      replacing.delete(holder.id);
      if (manual === null) return "held";
      return yield* refuse(
        refusesManualReplacement(stops) ? REPLACE_TURN_RUNNING : REPLACE_STOPS_CHANGED,
      );
    }
    // The holder's own `mend.toml` Services start again with it; a joiner's session is not
    // relaunched, so its Services are not either (said in the log).
    const restart: Array<string> = [];
    for (const row of live) {
      if (row.kind !== "service" || row.serviceId === null) continue;
      const service = yield* services.byId(row.serviceId);
      if (
        service === null ||
        (service.declarationSource !== "recipe-file" &&
          service.declarationSource !== "recipe-project")
      ) {
        continue;
      }
      if (row.sessionId === holder.id) restart.push(service.name);
      else {
        yield* Effect.logInfo(
          "session engine: a joiner's .mend/mend.toml Service ends with the replaced workspace",
        ).pipe(Effect.annotateLogs({ sessionId: row.sessionId, service: service.name }));
      }
    }
    const relaunch = live.some(
      (row) => row.sessionId === holder.id && row.kind === "agent-protocol",
    );
    // Kept with the row, so a replacement taken up after a restart starts them too.
    yield* harnessLayouts.noteRetiring(workspaceId, { restart });
    const finish = finishReplacement(holder, workspaceId, {
      relaunch,
      restart,
      manual: manual !== null,
    }).pipe(
      Effect.onExit((exit) =>
        Effect.suspend(() => {
          replacing.delete(holder.id);
          stoppedDuringReplacement.delete(holder.id);
          if (Exit.isSuccess(exit)) return Effect.void;
          // Its final flush was sent: the executor admits nothing new and its drain asks
          // again, so it stays `retiring`, with why, as it would after a restart.
          const notSaved = Cause.findErrorOption(exit.cause).pipe(
            Option.filter(Schema.is(ReplacementNotSavedError)),
          );
          if (Option.isSome(notSaved)) {
            return harnessLayouts
              .noteRetiring(workspaceId, { reason: notSaved.value.message })
              .pipe(
                Effect.ignore({
                  log: "Warn",
                  message: "session engine: note retiring failed; skipped",
                }),
              );
          }
          return unmark(
            [],
            `not replaced · the replacement did not finish (${Cause.pretty(exit.cause)})`,
            null,
          ).pipe(Effect.ignore({ log: "Warn", message: "session engine: unmark failed; skipped" }));
        }),
      ),
      Effect.catchCause(() => Effect.void),
    );
    // The owner's answer comes once the replacement is under way; the drain runs on.
    if (manual !== null) {
      yield* finish.pipe(asSealantUser(holder.ownerUserId), forkSealantBackground(scope));
      return "under-way";
    }
    yield* finish;
    return "under-way";
  });

  /** How long the start of a recorded process is looked for in its record. */
  const RECORD_READ_TIMEOUT = Duration.seconds(5);

  /** How long the retire check's exec may take before it counts as unchecked. */
  const RETIRE_CHECK_TIMEOUT = Duration.seconds(30);

  /** Executors the sweep looked at, and when: a `shared` one is looked at once a minute. */
  const retirementLooks = new Map<string, number>();

  const RETIREMENT_LOOK_MS = 60_000;

  /** A `retiring` row nothing in this process moves is a crash's after this long. */
  const RETIRING_STALE_MS = 10 * 60_000;

  /**
   * One live `shared` executor (decision 14): when its worktree's next launch would be
   * `person`, it is marked to retire, the provisional migration of its home runs the first
   * time, what would stop is checked (what runs in it included, so the owner sees it all),
   * and it is replaced on its own once nothing would stop.
   */
  const considerRetirement = Effect.fnUntraced(function* (
    holder: Session,
    workspaceId: SealantWorkspaceId,
  ) {
    const owner = holder.ownerUserId;
    if (owner === null) return;
    const launchId = yield* executorLaunchIdOf(holder, workspaceId);
    const launch = launchId === null ? null : yield* harnessLayouts.launchLayout(launchId);
    if (launch?.layout === "person") return;
    const project = yield* projects.byId(holder.projectId);
    const image = Effect.suspend(() => Effect.succeed(project.workspaceImage));
    const next = yield* layoutSteps
      .nextLaunchPerson({
        worktreeId: holder.worktreeId,
        ownerUserId: owner,
        image,
        harness: platformShape(holder.harness).harness,
        launcherHasDotfiles: image.pipe(
          Effect.flatMap((resolved) => dotfilesNotPerPerson(project, resolved, owner)),
          Effect.map((found) => found.notApplied.length > 0),
        ),
      })
      .pipe(Effect.orElseSucceed(() => false));
    const existing = yield* harnessLayouts.retirementOf(workspaceId);
    if (!next) {
      if (existing !== null && existing.state === "marked") {
        yield* harnessLayouts.clearRetirement(workspaceId);
      }
      return;
    }
    if (existing?.state === "retiring") return;
    const { stops, checkedAt } = yield* retirementStopsFor(holder, workspaceId, true);
    yield* harnessLayouts.markRetirement({
      workspaceId,
      worktreeId: holder.worktreeId,
      sessionId: holder.id,
      launcher: owner,
      preRelease: launch === null,
      stops,
      reason: stops.length === 0 ? (existing?.reason ?? null) : notReplacedWords(stops),
      checkedAt,
    });
    if (existing === null) {
      yield* Effect.logInfo(
        "session engine: a shared executor · marked to retire · its worktree's next launch runs each person as themselves",
      ).pipe(Effect.annotateLogs({ sessionId: holder.id, workspaceId }));
      yield* forkMigration(holder.worktreeId);
    }
    if (stops.length > 0) return;
    yield* replaceRetiring(holder, workspaceId, null).pipe(
      Effect.ignore({ log: "Warn", message: "session engine: replace retiring failed; skipped" }),
    );
  });

  /**
   * A `retiring` row nothing moves any more (decision 14): a crash or a restart between its
   * start and its end. Under way means a replacement or a drain in this process, or a drain's
   * durable intent on the holder (the reaper takes that up). Otherwise it goes back to
   * `marked`, with why: at boot at once, on the sweep once it has not moved for
   * `RETIRING_STALE_MS`; an executor that ended loses its row.
   */
  const recoverRetiring = Effect.fn("SessionEngine.recoverRetiring")(function* (
    retirement: ExecutorRetirementRecord,
    live: boolean,
    atBoot: boolean,
  ) {
    if (replacing.has(SessionId.make(retirement.sessionId))) return;
    if (drains.has(SealantWorkspaceId.make(retirement.workspaceId))) return;
    const holder = yield* sessions
      .byId(SessionId.make(retirement.sessionId))
      .pipe(Effect.catchTag("SessionNotFoundError", () => Effect.succeed(null)));
    if (holder !== null && holder.captureDrain !== null) return;
    if (!live) {
      yield* harnessLayouts.clearRetirement(retirement.workspaceId);
      return;
    }
    if (
      !atBoot &&
      clock.currentTimeMillisUnsafe() - retirement.updatedAt.getTime() < RETIRING_STALE_MS
    )
      return;
    yield* harnessLayouts.unmarkRetiring(retirement.workspaceId, {
      stops: retirement.stops,
      reason: "not replaced · the replacement did not finish; looked at again",
      checkedAt: retirement.checkedAt,
    });
    yield* Effect.logWarning(
      "session engine: pre-release executor · a replacement that did not finish · marked again",
    ).pipe(Effect.annotateLogs({ workspaceId: retirement.workspaceId, atBoot }));
  });

  const sweepRetirements = Effect.fn("SessionEngine.sweepRetirements")(function* (
    /** The heartbeat looks at each executor once a minute; an asked-for pass looks at all. */
    throttled = false,
    atBoot = false,
  ) {
    if (capture === null || harnessLayoutConfig.flag !== "person") return;
    const live = new Set<string>();
    const now = clock.currentTimeMillisUnsafe();
    for (const session of yield* sessions.listUnsettled()) {
      const workspaceId = session.sealantWorkspaceId;
      if (workspaceId === null || !ACTIVE_STATUSES.has(session.status)) continue;
      const lease = yield* capture.repo.leaseOf(session.worktreeId);
      if (lease === null || !lease.live || lease.executorId !== session.id) continue;
      live.add(workspaceId);
      if (atBoot) continue;
      if (drains.has(workspaceId) || session.captureDrain !== null) continue;
      if (
        throttled &&
        now - (retirementLooks.get(workspaceId) ?? Number.NEGATIVE_INFINITY) < RETIREMENT_LOOK_MS
      ) {
        continue;
      }
      retirementLooks.set(workspaceId, now);
      yield* considerRetirement(session, workspaceId).pipe(
        asSealantUser(session.ownerUserId),
        Effect.catchCause((cause) =>
          Effect.logWarning(
            "session engine: a shared executor's retirement was not looked at",
          ).pipe(Effect.annotateLogs({ sessionId: session.id, cause: Cause.pretty(cause) })),
        ),
      );
    }
    for (const retirement of yield* harnessLayouts.listRetirements()) {
      const isLive = live.has(retirement.workspaceId);
      if (retirement.state === "retiring") {
        yield* recoverRetiring(retirement, isLive, atBoot).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("session engine: a retiring executor was not recovered").pipe(
              Effect.annotateLogs({
                workspaceId: retirement.workspaceId,
                cause: Cause.pretty(cause),
              }),
            ),
          ),
        );
        continue;
      }
      // An executor that ended, by its replacement or otherwise, retires no more.
      if (!isLive) {
        yield* harnessLayouts.clearRetirement(retirement.workspaceId);
        retirementLooks.delete(retirement.workspaceId);
      }
    }
  });

  /**
   * Whether a steered turn in this session runs as its sender (decisions 6 and 13), as the
   * worktree's executors actually run: its live executor is a person one, or, with none live,
   * the worktree is recorded person (its next launch is). A shared executor, the flag on or not,
   * spends the owner's logins. Unknown reads as the owner's logins. With the flag off and
   * nothing recorded, false with no read.
   */
  const steersPerPerson = Effect.fnUntraced(function* (session: Session) {
    if (capture === null || !layoutSteps.personPossible()) return false;
    // The worktree's live executor is the lease holder's, whatever this session's row names.
    const lease = yield* capture.repo.leaseOf(session.worktreeId);
    if (lease !== null && lease.live && lease.executorId !== null) {
      const holder =
        lease.executorId === session.id
          ? session
          : yield* sessions
              .byId(SessionId.make(lease.executorId))
              .pipe(Effect.catchTag("SessionNotFoundError", () => Effect.succeed(null)));
      if (holder !== null && holder.sealantWorkspaceId !== null) {
        const launchId = yield* executorLaunchIdOf(holder, holder.sealantWorkspaceId);
        return launchId !== null && (yield* layoutSteps.layoutOfLaunch(launchId)) === "person";
      }
      return false;
    }
    return (yield* harnessLayouts.worktreeLayout(session.worktreeId)).layout === "person";
  });

  const preReleaseMemory = Effect.fnUntraced(function* (worktreeId: WorktreeId) {
    // With the flag off and nothing recorded, there is no migration and nothing is read.
    if (capture === null || !layoutSteps.personPossible()) return null;
    const record = yield* harnessLayouts.preReleaseMigrationOf(worktreeId);
    return record === null
      ? null
      : new PreReleaseMemory({
          captureN: record.captureN,
          provisional: !record.final,
          creditedTo: record.creditedTo,
          decidedBy: record.decidedBy,
          notCredited: record.notCredited,
        });
  });

  const workspaceRetirement = Effect.fnUntraced(function* (sessionId: SessionId, viewer: string) {
    // With the flag off there is no retirement, and nothing is read.
    if (capture === null || harnessLayoutConfig.flag !== "person") return null;
    const session = yield* sessions.byId(sessionId);
    if (session.sealantWorkspaceId === null) return null;
    const retirement = yield* harnessLayouts.retirementOf(session.sealantWorkspaceId);
    if (retirement === null) return null;
    const isOwner = viewer === (yield* worktreesRepo.changeOwnerOf(session.worktreeId));
    const stops = stopsForViewer(retirement.stops, isOwner);
    return new WorkspaceRetirement({
      state: retirement.state,
      preRelease: retirement.preRelease,
      launcher: retirement.launcher,
      stops: stops.map((entry) => new WorkspaceRetirementStop(entry)),
      reason: reasonForViewer(retirement.reason, retirement.stops, isOwner),
      checkedAt: retirement.checkedAt,
      fingerprint: retirementFingerprintOf(retirement),
      canReplace:
        isOwner && retirement.state === "marked" && !refusesManualReplacement(retirement.stops),
    });
  });

  const replaceWorkspaceNow = Effect.fn("SessionEngine.replaceWorkspaceNow")(function* (
    sessionId: SessionId,
    actor: string,
    /** The `fingerprint` of the retirement the owner was shown. */
    seen: string,
  ) {
    const refuse = (message: string) => new WorkspaceReplaceRefusedError({ sessionId, message });
    if (capture === null || harnessLayoutConfig.flag !== "person") {
      return yield* refuse(REPLACE_NOT_MARKED);
    }
    const session = yield* sessions.byId(sessionId);
    const workspaceId =
      session.sealantWorkspaceId === null
        ? null
        : SealantWorkspaceId.make(session.sealantWorkspaceId);
    if (workspaceId === null) return yield* refuse(REPLACE_NOT_MARKED);
    let retirement = yield* harnessLayouts.retirementOf(workspaceId);
    if (retirement === null) return yield* refuse(REPLACE_NOT_MARKED);
    if (actor !== (yield* worktreesRepo.changeOwnerOf(session.worktreeId))) {
      return yield* refuse(REPLACE_NOT_OWNER);
    }
    if (retirement.state === "retiring") {
      // Under way only when something here moves it; a row a crash left is taken back first.
      if (replacing.has(SessionId.make(retirement.sessionId)) || drains.has(workspaceId)) {
        return;
      }
      yield* recoverRetiring(retirement, true, true);
      retirement = yield* harnessLayouts.retirementOf(workspaceId);
      if (retirement === null || retirement.state !== "marked") {
        return yield* refuse(REPLACE_NOT_MARKED);
      }
    }
    if (seen !== retirementFingerprintOf(retirement)) {
      return yield* refuse(REPLACE_STOPS_CHANGED);
    }
    if (refusesManualReplacement(retirement.stops)) return yield* refuse(REPLACE_TURN_RUNNING);
    const holder = yield* sessions.byId(SessionId.make(retirement.sessionId));
    yield* Effect.logInfo(
      "session engine: pre-release executor · replace now, asked by the change's owner",
    ).pipe(Effect.annotateLogs({ sessionId, workspaceId, stops: retirement.stops.length }));
    const started = yield* replaceRetiring(holder, workspaceId, {
      shown: retirement.stops,
    }).pipe(asSealantUser(holder.ownerUserId));
    if (started === "held") {
      return yield* refuse(
        "Another replacement of this workspace is under way, or it could not be started. Nothing more was stopped.",
      );
    }
  });

  /**
   * Restart policy v2: the pipe process survives a Mend restart (its stdio
   * terminates at the platform daemon, not at us), so re-attach a fresh
   * adapter to the surviving pipe and let it rebuild correlation state
   * from the durable record plus a full replay. When the pipe is beyond
   * reach or the adapter cannot start, end the row honestly and relaunch
   * by provider id instead of failing the session for our own restart.
   */
  const rehydrateProtocolProcess = Effect.fn("SessionEngine.rehydrateProtocolProcess")(function* (
    protocolProcess: SessionProcess,
  ) {
    // Until storage answers: a blip here used to end this agent's rehydrate, leaving it running
    // with nothing hosting it (SLNT-1478).
    yield* retried(
      Effect.suspend(() => conversations.recoverSendingSteers(protocolProcess.id)),
      "session engine: a rehydrate's steers caught mid-send were not recovered · retrying",
      { processId: protocolProcess.id },
    );
    const sealantSessionId = protocolProcess.sealantSessionId;
    if (sealantSessionId === null) return;
    // Only the platform's word that the run is gone (`runIsGone`) is an end. A probe it did not
    // answer (an outage, a daemon restarting, a timeout) says nothing of the agent, which may still
    // run: asked again on the watcher's schedule until it answers either way, so a blip at boot
    // never leaves a live agent with nothing hosting it.
    const probed = yield* sealant
      .sessionStatus(protocolProcess.sealantWorkspaceId, sealantSessionId)
      .pipe(
        // Only whether it answers: its `outputHighWater` is the run's telemetry sequence, not a
        // position in the output the attachment replays (SLNT-1469).
        Effect.as(
          Option.some(
            protocolPipeOf(sealant, protocolProcess.sealantWorkspaceId, sealantSessionId),
          ),
        ),
        Effect.tapError((error) =>
          runIsGone(error)
            ? Effect.void
            : Effect.logWarning(
                "session engine: protocol process unreachable at boot · asking again",
              ).pipe(
                Effect.annotateLogs({
                  processId: protocolProcess.id,
                  status: error.status,
                  error: error.message,
                }),
              ),
        ),
        Effect.retry({ while: (error) => !runIsGone(error), schedule: SUPERVISE_RETRY }),
        Effect.catchTag("SealantPlatformError", () => Effect.succeed(Option.none())),
      );
    if (Option.isNone(probed)) {
      // The workspace or the pipe is gone: the boot watcher records the end (and the sweep
      // releases the lease); nothing to rehydrate.
      return;
    }
    // Under the launch gate (SLNT-167): the relaunch behind a failed rehydrate ends this
    // agent and starts another, and a launch admitted in between would tear that one down.
    // A launch that ran first may have replaced this agent: it is read again, and one that
    // ended is not restored.
    yield* queuedLaunch(protocolProcess.sessionId)(
      Effect.gen(function* () {
        // Each read before the rehydrate waits out a storage blip: a defect here skips the
        // relaunch below, which only a typed failure reaches, and leaves the agent unhosted.
        const about = { processId: protocolProcess.id };
        const current = yield* retried(
          Effect.suspend(() => processes.byId(protocolProcess.id)),
          "session engine: a rehydrate could not read its process · retrying",
          about,
        );
        if (current === null || current.exitedAt !== null) {
          yield* Effect.logInfo(
            "session engine: protocol process not restored · it ended while a launch held the session",
          ).pipe(Effect.annotateLogs({ processId: protocolProcess.id }));
          return;
        }
        // A pipe whose session may no longer run where it does (`accessStopReason`: a removed
        // member, or a joiner who lost access) is not restored, and no further turn reaches it:
        // it is ended with the reason. A session in its owner's own executor is restored as
        // ever (review 3 of mend#558, P1).
        const owner =
          (yield* retried(
            Effect.suspend(() =>
              sessions
                .byId(protocolProcess.sessionId)
                .pipe(Effect.catchTag("SessionNotFoundError", () => Effect.succeed(null))),
            ),
            "session engine: a rehydrate could not read its session · retrying",
            about,
          ))?.ownerUserId ?? null;
        const access =
          owner === null
            ? null
            : yield* retried(
                Effect.suspend(() =>
                  sessions.executorAccessOf(protocolProcess.sealantWorkspaceId, owner),
                ),
                "session engine: a rehydrate could not read who may work in its executor · retrying",
                about,
              );
        const verdict = access === null || owner === null ? null : accessStopReason(access, owner);
        if (verdict !== null) {
          yield* Effect.logInfo("session engine: protocol process not restored · no access").pipe(
            Effect.annotateLogs({ processId: protocolProcess.id, reason: verdict.code }),
          );
          // The boot access sweep owns the Stop, capture and audit record. Do not end only
          // this agent here and leave its shells or Services out of that reconciliation.
          return;
        }
        const pipe = probed.value;
        const input = yield* retried(
          Effect.suspend(() => rehydrateInputOf(protocolProcess, pipe)),
          "session engine: a rehydrate could not read what it hosts · retrying",
          about,
        );
        yield* protocolHost
          .rehydrate(input)
          .pipe(
            Effect.tapError(() =>
              relaunchProtocolProcess(protocolProcess).pipe(
                Effect.ignore({
                  log: "Warn",
                  message: "session engine: relaunch protocol process failed; skipped",
                }),
              ),
            ),
          );
        if (yield* protocolHost.has(protocolProcess.id)) {
          yield* renewWorkspaceLease(
            protocolProcess.sessionId,
            protocolProcess.sealantWorkspaceId,
          ).pipe(
            Effect.ignore({
              log: "Warn",
              message: "session engine: renew workspace lease failed; skipped",
            }),
          );
          yield* Effect.logInfo("session engine: protocol process rehydrated").pipe(
            Effect.annotateLogs({
              processId: protocolProcess.id,
              sessionId: protocolProcess.sessionId,
            }),
          );
        }
      }),
    );
  });

  /**
   * Rehydrate fallback: end the unrecoverable row (queued turns move to
   * the replacement before the cancel sweep) and start a fresh pipe that
   * resumes by provider id. Only a failed relaunch leaves the session
   * settled — and then with the relaunch's own error, not ours. Runs in the launch gate its
   * caller holds, so it starts the agent with the gate-free `launchProtocol`.
   */
  const relaunchProtocolProcess = Effect.fn("SessionEngine.relaunchProtocolProcess")(function* (
    protocolProcess: SessionProcess,
  ) {
    yield* protocolHost.detach(protocolProcess.id);
    // The relaunch starts another agent in the same worktree: only once this one is closed. One
    // the platform would not close stays recorded live, with words on the session line, and its
    // watcher records its end; nothing is started beside it (SLNT-1478).
    if (
      protocolProcess.sealantSessionId !== null &&
      !(yield* closeProcessPty(
        protocolProcess.sealantWorkspaceId,
        protocolProcess.sealantSessionId,
      ).pipe(owned(protocolProcess.sessionId)))
    ) {
      yield* Effect.logError(
        "session engine: protocol process not relaunched after a failed rehydrate · it could not be closed",
      ).pipe(Effect.annotateLogs({ processId: protocolProcess.id }));
      yield* notStopped(protocolProcess);
      return;
    }
    const relaunchAfter = (recording: EndRecording) =>
      Effect.gen(function* () {
        const options = protocolProcess.protocolOptions;
        const relaunched = yield* launchProtocol(
          protocolProcess.sessionId,
          {
            mode: "protocol",
            model: options?.model ?? undefined,
            effort: options?.effort ?? undefined,
            permissionMode: options?.permissionMode ?? "bypass",
          },
          null,
        ).pipe(Effect.result);
        if (relaunched._tag === "Success") {
          // The replacement exists: still-queued turns follow it, then the
          // cancel sweep closes what remains open on the dead row (the
          // running turn, pending approvals).
          const rows = yield* processes.listForSession(protocolProcess.sessionId);
          const replacement = rows.findLast(
            (row) => row.kind === "agent-protocol" && row.exitedAt === null,
          );
          if (replacement !== undefined) {
            yield* conversations.requeueQueuedTurns(protocolProcess.id, replacement.id);
          }
        }
        yield* conversations.cancelOpenForProcess(protocolProcess.id);
        if (relaunched._tag === "Failure") {
          yield* Effect.logError("session engine: protocol relaunch after rehydrate failed").pipe(
            Effect.annotateLogs({
              processId: protocolProcess.id,
              sessionId: protocolProcess.sessionId,
              error: String(relaunched.failure),
            }),
          );
        }
        if (recording === "recorded") {
          yield* finishAgentProcess(protocolProcess, "turn-boundary");
        }
      });
    const recording = yield* observeAgentEnd(
      protocolProcess,
      {
        how: "exited",
        exitCode: null,
        outcome: "stopped",
        summary: "Rehydrate failed after a Mend restart — relaunched by provider id.",
      },
      relaunchAfter,
    ).pipe(Effect.catchTag("SessionNotFoundError", () => Effect.succeed<EndRecording>("held")));
    if (recording === "held") yield* relaunchAfter(recording);
  });

  /** Re-attach to sessions that were live when the last process died. */
  /** One bounded pass over settled-but-unclassified sessions (see classifyTranscript). */
  const classifyUnclassifiedSessions = Effect.gen(function* () {
    const rows = yield* sessions.listSettledUnclassified(500);
    for (const session of rows) {
      const shape = HARNESS_STATE[session.harness];
      if (shape === undefined) {
        // Not a harness Mend can resume (a shell, an arbitrary command): nothing to hide.
        yield* sessions.setHasTranscript(session.id, true);
        continue;
      }
      const project = yield* projects
        .byId(session.projectId)
        .pipe(Effect.catchTag("ProjectNotFoundError", () => Effect.succeed(null)));
      if (project === null) continue;
      const classification = yield* harnessStateFor(session).pipe(
        Effect.map((): "captured" => "captured"),
        Effect.catchTag("HarnessStateNotFoundError", () => Effect.succeed<"absent">("absent")),
        Effect.catch((error) =>
          Effect.logWarning("session engine: restart transcript classification unavailable").pipe(
            Effect.annotateLogs({ sessionId: session.id, error: String(error) }),
            Effect.map((): "unknown" => "unknown"),
          ),
        ),
      );
      if (classification === "unknown") continue;
      if (classification === "captured") {
        yield* sessions.setHasTranscript(session.id, true);
        continue;
      }
      if (capture !== null) {
        // Startup has no durable proof that a transcript-less capture came from the settle
        // barrier. Checkpoint and manual flushes also register same-epoch final captures.
        continue;
      }
      const live = yield* hasLiveConversation(
        harnessHomePathOf(project.storePath, session.id),
        session.harness,
      );
      yield* sessions.setHasTranscript(session.id, live);
    }
  }).pipe(Effect.withSpan("SessionEngine.classifyUnclassifiedSessions"));

  // Boot runs with no request context, and the platform answers for nobody: every piece of
  // boot work that reaches it runs as its session's owner (`owned`), forked in the engine's
  // scope, and the engine stands as soon as the rows are reconciled. Nothing here waits on an
  // executor — a flush it owes, a pipe that is slow to answer, a drain — because the engine is
  // what the HTTP server, the capture channel every executor ships through and the health check
  // that restarts the process are all built on (2026-10-03: a session stopped and resumed
  // seconds before a deploy, its old executor mid-drain, held `resume` for up to the drain's
  // ten-minute stall window; the bundle restarted Mend at four minutes).
  /** Sessions whose settle tail the boot pass forked itself: not the leftover sweep's. */
  const bootSwept = new Set<SessionId>();

  /** Sessions a protocol recovery holds (the rehydrate, or the relaunch behind it), counted. */
  const recovering = new Map<SessionId, number>();

  const enterRecovery = (sessionId: SessionId) =>
    recovering.set(sessionId, (recovering.get(sessionId) ?? 0) + 1);

  const leaveRecovery = (sessionId: SessionId) => {
    const left = (recovering.get(sessionId) ?? 1) - 1;
    if (left <= 0) recovering.delete(sessionId);
    else recovering.set(sessionId, left);
  };

  const resume = Effect.fn("SessionEngine.resume")(function* () {
    // The session line persists a refused close. Restore the guard before watchers and
    // drain recovery start; their platform observations clear it through markProcessExited.
    const liveProcesses = yield* processes.listLive();
    for (const process of liveProcesses) {
      const session = yield* sessions
        .byId(process.sessionId)
        .pipe(Effect.catchTag("SessionNotFoundError", () => Effect.succeed(null)));
      const words = refusalWordsIn(session?.summary ?? null, process.id);
      if (words !== null) {
        closeFailed.set(process.id, words);
      }
    }
    // A run left open under a session that settled is settled with the session's words
    // before anything re-attaches to it: it is not live work, and the next resume of its
    // session would otherwise meet the one-active-run index.
    yield* reconcileStaleRuns();
    // A display still held by a session that ended goes back: one an earlier Mend never
    // released, or a release a restart cut short. Forked, each between its session's
    // launches: a screen still running closes first, and a resume sent meanwhile waits.
    // A live session's screen runs again, without its agent asking (D7): one still running is
    // signed for again by `Screens`, and one that is not is started here.
    for (const screen of yield* screens.listHeld()) {
      yield* forkSealantBackground(
        launchGate.runBetween(screen.sessionId)(releaseDisplayIfEnded(screen.sessionId)),
        scope,
      );
      if (screen.life._tag !== "Live") yield* screenBesideAgent(screen.sessionId);
    }
    const activeRuns = yield* sessionRuns.listActive();
    const reattached = new Set<string>();
    for (const sessionRun of activeRuns) {
      const session = yield* sessions
        .byId(sessionRun.sessionId)
        .pipe(Effect.catchTag("SessionNotFoundError", () => Effect.succeed(null)));
      if (session === null || session.settledAt !== null) continue;
      reattached.add(session.id);
      yield* forkSupervision(session.id, sessionRun.sealantRunId);
      yield* Effect.logInfo("session engine: re-attached").pipe(
        Effect.annotateLogs({
          sessionId: session.id,
          sealantRunId: sessionRun.sealantRunId,
          from: String(sessionRun.lastSeenSequence),
        }),
      );
    }

    // Processes that were live when the last process died: their PTYs
    // kept running (a detached client is not intent to stop), so watch
    // them again — the watcher itself records the end if the workspace is
    // gone. Protocol rows are watched once their pipe is rehydrated, at
    // the end of this pass.
    const sessionsWithLiveProcesses = new Set(
      liveProcesses.map((liveProcess) => liveProcess.sessionId),
    );

    // Sessions settled before transcripts were classified: read the store once, bounded, so
    // the dashboard can hide dead ends from before this column existed. Forked: it reads
    // harness state under the harvest permit a supervisor forked above may be holding.
    yield* forkSealantBackground(
      classifyUnclassifiedSessions.pipe(
        Effect.ignore({
          log: "Warn",
          message: "session engine: classify unclassified sessions failed; skipped",
        }),
      ),
      scope,
    );
    // A launch a restart cut short reads `starting` with nothing left to end it: taken here
    // too, before any launch of this engine runs (SLNT-1478). One whose executor create is still
    // unanswered is the capture reaper's to resolve (`resolveExecutorCreates`).
    const createsUnanswered = new Set(
      capture === null
        ? []
        : (yield* sessions.listExecutorCreates()).map((pending) => pending.sessionId),
    );
    const unsettled = yield* sessions.listUnsettled({ startingIncluded: true });
    for (const session of unsettled) {
      if (reattached.has(session.id)) continue;
      if (session.status === "starting" && createsUnanswered.has(session.id)) continue;
      // A stop still saving (or kept) is the capture reaper's: it takes the drain up again,
      // and settles the session once the workspace's termination is observed.
      if (session.status === "stopping" && !sessionsWithLiveProcesses.has(session.id)) {
        continue;
      }
      // Live rows own the verdict: the re-forked watchers end them and the fold follows.
      if (sessionsWithLiveProcesses.has(session.id)) {
        yield* reconcileSession(session.id, { sweep: false }).pipe(
          Effect.ignore({
            log: "Warn",
            message: "session engine: reconcile session failed; skipped",
          }),
        );
        continue;
      }
      // Every process ended but nobody folded (the fiber died mid-tail): fold now — the row
      // inline, its workspace forked. The fold is a few reads and a write; the tail the dead
      // fiber owed (`sweepWorkspace`: a flush, the late harvest, then the drain that asks the
      // executor for its final flush and waits for it, up to the stall window) runs as the
      // owner once the engine stands, and is this pass's alone (`bootSwept`): the leftover
      // sweep leaves it be. A row that never reached a process died before the harness
      // started.
      const hadAgent = (yield* processes.listForSession(session.id)).some((process) =>
        isAgentProcessKind(process.kind),
      );
      if (hadAgent) {
        yield* reconcileSession(session.id, { sweep: false }).pipe(
          Effect.ignore({
            log: "Warn",
            message: "session engine: reconcile session failed; skipped",
          }),
        );
        const folded = yield* sessions.byId(session.id).pipe(Effect.option);
        if (Option.isSome(folded) && folded.value.settledAt !== null) {
          bootSwept.add(session.id);
          const tail: Effect.Effect<void> =
            folded.value.sealantWorkspaceId === null
              ? // No workspace to drain: a removal asked before, or a lease that still names
                // the row, as the sweep read them before.
                stopWorkspaceIfUnleased(session.id).pipe(Effect.asVoid)
              : sweepWorkspace(session.id);
          yield* forkSealantBackground(
            tail.pipe(
              Effect.catchCause((cause) =>
                Effect.logWarning(
                  "session engine: the boot sweep of a folded session's workspace failed",
                ).pipe(Effect.annotateLogs({ sessionId: session.id, cause: Cause.pretty(cause) })),
              ),
              asSealantUser(folded.value.ownerUserId),
            ),
            scope,
          );
        }
        continue;
      }
      yield* settleSession(session.id, "failed", "process restarted before the harness started");
    }

    const allServices = yield* services.listAll();
    // A crash after committing an attempt but before recording PTY acceptance leaves no
    // discoverable platform identity in the public SDK. Settle that row so it cannot hold the
    // one-live-attempt index forever; its command remains as honest retry context.
    for (const liveProcess of liveProcesses) {
      if (
        liveProcess.kind === "service" &&
        liveProcess.serviceId !== null &&
        liveProcess.sealantSessionId === null
      ) {
        yield* markProcessExited(liveProcess.id, "exited", null);
      }
    }
    const selectedForwardIds = new Set(
      allServices.flatMap((service) =>
        service.currentForwardId === null ? [] : [service.currentForwardId],
      ),
    );
    for (const forward of yield* serviceForwards.listOpen()) {
      if (!selectedForwardIds.has(forward.id)) {
        yield* serviceForwards.markClosed(forward.id);
      }
    }
    // Every session with a live workspace gets its socket re-bound: the
    // dir path is deterministic, so the running container's mount comes
    // back to life without touching it.
    const socketSessions = new Set<SessionId>([...reattached].map((id) => SessionId.make(id)));
    for (const liveProcess of liveProcesses) {
      socketSessions.add(liveProcess.sessionId);
    }
    for (const service of allServices) {
      if (service.currentForwardId !== null) socketSessions.add(service.sessionId);
    }
    for (const liveProcess of liveProcesses) {
      // Protocol rows are watched after their rehydrate, below: a watcher that read the pipe
      // the relaunch closes would end the row and cancel the turns the relaunch is moving.
      if (liveProcess.kind === "agent-protocol") continue;
      if (
        isAgentProcessKind(liveProcess.kind) ||
        liveProcess.kind === "shell" ||
        liveProcess.kind === "screen" ||
        (liveProcess.kind === "service" && liveProcess.serviceId !== null)
      ) {
        // As the owner: a watcher with no principal is refused its first lookup and retries
        // it forever, blind, and the process's end is never recorded.
        yield* forkSealantBackground(
          watchProcess(liveProcess).pipe(owned(liveProcess.sessionId)),
          scope,
        );
      }
    }

    // A host listener is process-local. Commit replacement intent and retire the stale
    // listener record before platform I/O, then retry transient workspace observation while
    // the Service honestly reads `binding`. The shared lifecycle permit prevents Stop or
    // Restart from interleaving with this transition. Forked: the observation retries for
    // seconds and the bind reaches into the workspace, and nothing below reads what it binds.
    for (const serviceStub of allServices) {
      const reconcileForward = withServiceLifecycle(
        Effect.gen(function* () {
          const service = yield* services.byId(serviceStub.id);
          if (service === null || service.currentForwardId === null) return;
          const previous = yield* serviceForwards.byId(service.currentForwardId);
          if (previous === null || (previous.state !== "binding" && previous.state !== "bound")) {
            return;
          }
          const forward = yield* serviceForwards.createAndSelect({
            serviceId: service.id,
            sealantWorkspaceId: previous.sealantWorkspaceId,
            preferredHostPort: previous.hostPort ?? previous.preferredHostPort,
            supersedesForwardId: previous.id,
          });
          yield* serviceForwards.markClosed(previous.id);

          const status = yield* sealant.workspaceStatus(previous.sealantWorkspaceId).pipe(
            Effect.retry({
              times: 4,
              schedule: Schedule.exponential("500 millis"),
            }),
            onFailureOrDefect((cause) =>
              serviceForwards
                .markFailed(forward.id, failureWords(cause))
                .pipe(
                  Effect.andThen(
                    services.compareAndSetCurrentForward(service.id, forward.id, null),
                  ),
                ),
            ),
          );
          if (!workspaceIsLive(status)) {
            yield* serviceForwards.markFailed(forward.id, `workspace observed ${status}`);
            yield* services.compareAndSetCurrentForward(service.id, forward.id, null);
            if (service.currentAttemptId !== null) {
              yield* markProcessExited(service.currentAttemptId, "exited", null);
            }
            return;
          }
          const recorded = service.bindAddresses ?? previous.boundAddresses;
          const bindAddresses =
            recorded !== null && validateServiceBindAddresses(recorded).ok
              ? recorded
              : yield* serviceHost
                  .bindAddresses()
                  .pipe(
                    onFailureOrDefect((cause) =>
                      serviceForwards
                        .markFailed(forward.id, failureWords(cause))
                        .pipe(
                          Effect.andThen(
                            services.compareAndSetCurrentForward(service.id, forward.id, null),
                          ),
                        ),
                    ),
                  );
          const ownerSession = yield* sessions.byId(service.sessionId).pipe(Effect.option);
          const binding = yield* serviceHost
            .start({
              serviceId: service.id,
              forwardId: forward.id,
              workspaceId: previous.sealantWorkspaceId,
              workspacePort: service.workspacePort,
              protocol: service.transport,
              bindAddresses,
              ready:
                service.transport === "tcp"
                  ? (yield* attemptReadyOf(service, service.currentAttemptId)).check
                  : TCP_READY,
              ownerUserId: Option.isSome(ownerSession) ? ownerSession.value.ownerUserId : null,
              ...(forward.preferredHostPort === null
                ? {}
                : { preferredHostPort: forward.preferredHostPort }),
            })
            .pipe(
              onFailureOrDefect((cause) =>
                serviceForwards
                  .markFailed(forward.id, failureWords(cause))
                  .pipe(
                    Effect.andThen(
                      services.compareAndSetCurrentForward(service.id, forward.id, null),
                    ),
                  ),
              ),
            );
          yield* serviceForwards.markBound(forward.id, binding.hostPort, binding.boundAddresses);
          if (service.transport === "tcp") {
            const current =
              service.currentAttemptId === null
                ? null
                : yield* processes.byId(service.currentAttemptId);
            const live = current !== null && current.exitedAt === null ? current : null;
            const verdict = yield* checkReady(
              forwardAdapter,
              portTarget(previous.sealantWorkspaceId, service.workspacePort),
              (yield* attemptReadyOf(service, live?.id ?? null)).check,
            );
            yield* live !== null
              ? recordReadiness(service.id, live.id, forward.id, verdict)
              : recordObservation(service.id, forward.id, verdict);
          }
        }),
      ).pipe(
        // Boot runs with no request context; the platform calls inside (workspace status,
        // the probe) must act as the Service's session owner.
        ownedByService(serviceStub.id),
        Effect.catch((error) =>
          Effect.logWarning("session engine: Service forward reconcile failed").pipe(
            Effect.annotateLogs({ serviceId: serviceStub.id, error: String(error) }),
          ),
        ),
      );
      yield* forkSealantBackground(reconcileForward, scope);
    }
    // Capture mode: an executor Mend is still saving, or one still holding its worktree's
    // lease, calls in through its session's channel whatever the session's status — a
    // stopped session drains after it settled. Without it every upload, register and
    // heartbeat is refused after a restart, and the drain can only stall.
    if (capture !== null) {
      const holders = [
        ...(yield* sessions.listCaptureDrains()),
        ...(yield* sessions.listRemovalRequested()),
        ...unsettled,
      ];
      for (const holder of holders) {
        if (holder.sealantWorkspaceId === null || socketSessions.has(holder.id)) continue;
        if (holder.captureDrain !== null) {
          socketSessions.add(holder.id);
          continue;
        }
        const lease = yield* capture.repo.leaseOf(holder.worktreeId);
        if (lease?.executorId === holder.id) socketSessions.add(holder.id);
      }
      // Every session a worktree lease still names, whatever the session reads: an owner
      // that stopped and settled while a joined session still works in its executor, or a
      // launch cut short around its create. The executor ships under that session's token
      // (upload, register, heartbeat); without its channel every call is refused and the
      // lease lapses under a live writer (review 2026-09-28 #16).
      for (const chain of yield* capture.repo.listChains()) {
        const lease = yield* capture.repo.leaseOf(chain.worktreeId);
        if (lease === null || lease.executorId === null) continue;
        if (lease.executorId.startsWith("mend:")) continue;
        const owner = SessionId.make(lease.executorId);
        if (socketSessions.has(owner)) continue;
        const row = yield* sessions
          .byId(owner)
          .pipe(Effect.catchTag("SessionNotFoundError", () => Effect.succeed(null)));
        if (row !== null) socketSessions.add(owner);
      }
    }
    // Expose in-workspace controls once the rows are reconciled; everything that reaches the
    // platform runs forked, after them.
    for (const socketSessionId of socketSessions) {
      yield* socketHost
        .start(socketSessionId, socketApiFor(socketSessionId))
        .pipe(Effect.ignore({ log: "Warn", message: "session engine: start failed; skipped" }));
    }
    // Restart policy v2: surviving protocol pipes are rehydrated in place — a Mend restart is
    // never, by itself, the end of a protocol session. Last, once the sockets are up (the
    // relaunch behind a failed rehydrate binds the session's socket itself, and two binds at
    // once leave one listener untracked), each forked and as its owner: the probe and the
    // rehydrate (or the relaunch), then the watch of the row, in that order in one fiber, so
    // no watcher reads the pipe the relaunch closes and cancels the turns it is moving. A row
    // the relaunch retired reads ended by then and is not watched. The session is nobody
    // else's to sweep meanwhile (`recovering`): the relaunch settles it for a moment before it
    // reopens it, and a sweep that read it then would reap its replacement.
    for (const protocolProcess of liveProcesses) {
      if (protocolProcess.kind !== "agent-protocol") continue;
      enterRecovery(protocolProcess.sessionId);
      yield* forkSealantBackground(
        rehydrateProtocolProcess(protocolProcess).pipe(
          Effect.catchCause((cause) =>
            Effect.logError("session engine: protocol rehydrate failed").pipe(
              Effect.annotateLogs({
                processId: protocolProcess.id,
                cause: String(cause),
              }),
            ),
          ),
          Effect.ensuring(Effect.sync(() => leaveRecovery(protocolProcess.sessionId))),
          Effect.andThen(processes.byId(protocolProcess.id)),
          Effect.flatMap((row) =>
            row === null || row.exitedAt !== null ? Effect.void : watchProcess(row),
          ),
          owned(protocolProcess.sessionId),
        ),
        scope,
      );
    }
  });

  /**
   * Settle-time sweeps are forked fibers; a process restart kills them and
   * the workspace outlives its session. Every boot finishes the job for
   * recently settled sessions whose workspace is still alive — a late
   * harvest rescues any transcript the dead fiber missed, then the reap
   * lands. The platform TTL remains the belt for anything older.
   */
  const sweepLeftovers = Effect.fn("SessionEngine.sweepLeftovers")(function* () {
    const settled = yield* sessions.listRecentlySettled();
    for (const session of settled) {
      if (session.sealantWorkspaceId === null) continue;
      // The boot pass forked this session's whole tail itself, or a protocol recovery holds
      // the session: neither is a leftover.
      if (bootSwept.has(session.id) || recovering.has(session.id)) continue;
      const workspaceId = session.sealantWorkspaceId;
      const sweepIfAlive = Effect.gen(function* () {
        const status = yield* sealant.workspaceStatus(workspaceId);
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
      Effect.catchCause((cause) =>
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
        Effect.catchCause((cause) =>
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
            Effect.catchCause((cause) =>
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
  return {
    observeExternalAgents,
    captureReaper,
    preReleaseMemory,
    steersPerPerson,
    sweepRetirements,
    workspaceRetirement,
    replaceWorkspaceNow,
    discardUnsavedAndStop,
    refreshCaptureStatus,
    readCaptures,
    removeWhenStopped,
    windDownPerson,
    reconcileAccess,
    captureHolds,
  };
});

/**
 * What a restart left behind and what the reaper finds: boot recovery, replacements, retirements,
 * access sweeps and orphaned executors.
 */
export class Recovery extends Context.Service<Recovery, Effect.Success<typeof build>>()(
  "@mend/sessions/engine/Recovery",
) {
  static readonly make: Effect.Effect<
    Effect.Success<typeof build>,
    never,
    RecoveryRequirementsNoDeps | Scope.Scope
  > = build;
  static readonly layerNoDeps: Layer.Layer<Recovery, never, RecoveryRequirementsNoDeps> =
    Layer.effect(this, this.make);
  static readonly layer: Layer.Layer<Recovery, never, RecoveryRequirements> = this.layerNoDeps.pipe(
    Layer.provide(
      Layer.mergeAll(
        SessionPrincipals.layer,
        SessionWords.layer,
        CaptureEvidence.layer,
        Executors.layer,
        WorkspaceProvisioning.layer,
        ConversationState.layer,
        WorkspaceServices.layer,
        CaptureDrains.layer,
        ServiceStarts.layer,
        SessionLaunches.layer,
        HotPool.layer,
        SessionProvisioning.layer,
        ServicesAndPreviews.layer,
      ),
    ),
  );
}
