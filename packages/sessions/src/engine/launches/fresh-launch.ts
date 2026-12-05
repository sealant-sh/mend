import * as fs from "node:fs/promises";
import * as path from "node:path";

import { nativeBootstrapArgv } from "@mend/agent-protocol";
import {
  SessionNotFoundError,
  whileAdmitted,
  SessionProcessesRepo,
  SessionExecutorsRepo,
  SessionsRepo,
  SessionCaptureDrainsRepo,
  SessionLaunchRecordsRepo,
  WorktreesRepo,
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
} from "@mend/db";
import {
  SessionProcessId,
  SessionId,
  SealantWorkspaceId,
  SealantRunId,
  workspaceOnThisServersDocker,
  imageHasScreen,
} from "@mend/domain";
import {
  isWorkspaceWakeLaunch,
  hostUserNamespacesRefusal,
  captureStatusLine,
  type HarnessLayout,
  type LinuxIdentity,
  type SessionDotfiles,
  type SessionRepository as SessionRepositoryRow,
  withPermissionDefaults,
  agentStartingWords,
  type LaunchStart,
  BOAT_LAUNCH_REFUSAL_CODES,
  type Session,
} from "@mend/domain/workbench";
import type { NetworkConfig } from "@mend/network";
import {
  SealantPlatformError,
  forkSealantBackground,
  withSealantRequestPriority,
  SealantClient,
  PersonLayoutPlatform,
  type WorkspaceRef,
} from "@mend/sealant";
import {
  worktreePathOf,
  sessionStatePathOf,
  harnessHomePathOf,
  processStatePathOf,
  type DeploymentConfig,
  type SecretCipher,
  type SourcePolicy,
  type MendKeys,
  type AgentBridge,
  type DotfilesStore,
} from "@mend/store";
import {
  Effect,
  Duration,
  Option,
  Cause,
  Fiber,
  Exit,
  Clock,
  Context,
  Layer,
  type Scope,
} from "effect";

import type { AccessPolicyStore } from "../../access-policy.ts";
import { LAUNCH_CLAIM_TTL_SECONDS } from "../../capture-channel.ts";
import { CaptureDrainPolicy, type CaptureRuntime } from "../../capture-runtime.ts";
import { withClaudeSessionId } from "../../claude-settings.ts";
import { withCodexLogin } from "../../codex-login.ts";
import { conversationArgv } from "../../conversation-home.ts";
import type {
  ResolvedDotfilesArchive,
  DotfilesResolveError,
  DotfilesCloner,
} from "../../dotfiles.ts";
import type { ForwardAdapter } from "../../forward.ts";
import {
  layoutRefused,
  SHARED_AS_BEFORE,
  type LaunchLayout,
  remoteSshRootWords,
  type HarnessLayoutConfig,
} from "../../harness-layout-steps.ts";
import { processUserOf, UNKNOWN_IMAGE_REASON } from "../../harness-layout.ts";
import { withCodexMemoryOff, withHarnessSetup } from "../../harness-seeds.ts";
import {
  hasLiveHarnessState,
  HarnessStateIOError,
  HarnessStateCommandError,
  HARNESS_HOME_MOUNT_PATH,
  type HarnessStateNotFoundError,
  type HarnessStateInvalidError,
} from "../../harness-state.ts";
import { WorkspaceHostUserNamespaces } from "../../host-user-namespaces.ts";
import { PersonalMcp, mcpPersonOf } from "../../mend-mcp/personal.ts";
import { convertNativeSession } from "../../native-convert.ts";
import { writeOpencodeLaunchSnapshot } from "../../opencode-state.ts";
import { personPlacesOf } from "../../person-deliveries.ts";
import { personalPlaceOf, SHARED_PLACE } from "../../person-readers.ts";
import { ProtocolHost, protocolPipeOf } from "../../protocol-host.ts";
import { ResourceRuntime } from "../../resources/runtime.ts";
import type { ResourceStatusReads } from "../../resources/status-reads.ts";
import { onScreenPath, screenEnvOf } from "../../screen/script.ts";
import type { ServiceHost } from "../../service-host.ts";
import type { PreviewUrls } from "../../service-launch.ts";
import type { SessionRepository } from "../../session-repository.ts";
import { SessionSocketHost } from "../../session-socket.ts";
import { WorkspaceCaller } from "../../workspace-caller.ts";
import type { WorkspaceGitHooks } from "../../workspace-git-hooks.ts";
import type { WorktreeReads } from "../../worktree-reads.ts";
import {
  encodeRelaunchPlan,
  planIdOf,
  standbyLaunchIdOf,
  launchCancelled,
  RelaunchPlan,
  readRelaunchPlan,
  pickupOwedBy,
} from "../capture.ts";
import { DrainRegistry } from "../capture/drain-registry.ts";
import { ExecutorEndWrites } from "../capture/executor-end-writes.ts";
import { LaunchRegistry } from "../capture/launch-registry.ts";
import { CaptureLaunchSetup } from "../capture/launch-setup.ts";
import { SessionGates } from "../capture/session-gates.ts";
import { WorkspaceLookups } from "../capture/workspace-lookups.ts";
import { WorktreeLeases } from "../capture/worktree-leases.ts";
import { CLAIMED_STANDBY_NEVER_RAN } from "../drains.ts";
import { AgentEnds } from "../drains/agent-ends.ts";
import { ProcessWatch } from "../drains/process-watch.ts";
import { SessionReconciles } from "../drains/session-reconciles.ts";
import { LegacyBenchReadOnlyError, type SessionLaunchSetupError } from "../errors.ts";
import { neverShared } from "../executors.ts";
import { CaptureHarvests } from "../executors/capture-harvests.ts";
import { CapturedHomes } from "../executors/captured-homes.ts";
import { ExecutorLayouts } from "../executors/layouts.ts";
import { SessionRunWrites } from "../executors/session-runs.ts";
import { ExecutorWiring } from "../executors/wiring.ts";
import { memoizedLayer } from "../memoized-layer.ts";
import { SessionPrincipals } from "../principals.ts";
import { AgentMemoryDelivery } from "../provisioning/agent-memory-delivery.ts";
import { ConversationCarries } from "../provisioning/conversation-carry.ts";
import { ConversationStarts } from "../provisioning/conversation-start.ts";
import { DotfilesBootstraps } from "../provisioning/dotfiles-bootstraps.ts";
import { setupSkippedWords, ExecutorPrep } from "../provisioning/executor-prep.ts";
import { LaunchSteps } from "../provisioning/launch-steps.ts";
import { LinkedProjects } from "../provisioning/linked-projects.ts";
import { NativeHistories } from "../provisioning/native-histories.ts";
import { type PersonDelivered, PersonDeliveries } from "../provisioning/person-delivery.ts";
import { PersonDotfiles } from "../provisioning/person-dotfiles.ts";
import { PersonHomeDeliveries } from "../provisioning/person-home-deliveries.ts";
import { PersonalMcpDelivery } from "../provisioning/personal-mcp.ts";
import { SecretFilesDelivery } from "../provisioning/secret-files-delivery.ts";
import { SessionRepositoryLinks } from "../provisioning/session-repositories.ts";
import { SkillsDelivery } from "../provisioning/skills-delivery.ts";
import { WorkspaceCreates } from "../provisioning/workspace-create.ts";
import { WorkspaceFiles } from "../provisioning/workspace-files.ts";
import {
  platformShape,
  standbyOwnerMapOf,
  withDotfilesNotApplied,
} from "../provisioning/workspace-inputs.ts";
import {
  SessionBusyError,
  CapturesNotSavedError,
  LaunchCancelledError,
  LaunchRefusedError,
  LaunchStepFailedError,
  ProtocolProcessError,
  type EngineRefusal,
} from "../refusals.ts";
import type { SessionScopeRegistry } from "../session-scope-registry.ts";
import { SECRET_FILES_SUMMARY_PREFIX, SessionWords } from "../session-words.ts";
import { Standbys } from "../standbys.ts";
import {
  failureWords,
  onFailureOrDefect,
  untilRecorded,
  warnUnlessInterrupted,
} from "../unrecorded.ts";
import { isLegacyBench } from "../workspace-services.ts";
import { ProcessExits } from "../workspace-services/process-exits.ts";
import { ExecutorCreates } from "./executor-create.ts";
import { LaunchHooksLink } from "./hooks-link.ts";
import {
  type LaunchPlan,
  OPENCODE_SNAPSHOT_MISSING,
  agentLaunch,
  asksInteractiveShell,
  interactiveShellArgv,
  launchModeOf,
  launchOpenOptions,
  protocolLoginOf,
  savedConversationArgv,
  withHarnessBootstrap,
} from "./launch-plan.ts";
import { RetainedLaunches } from "./retained-launch.ts";
import { LaunchSupervision } from "./supervision.ts";

/**
 * An executor create sealant refused (a 4xx), so it made nothing under that attempt: its own
 * refusal, or Mend's words for one (a login or layout the create was refused for).
 */
const createRefused = (error: unknown): boolean =>
  error instanceof SealantPlatformError
    ? error.status !== null && error.status >= 400 && error.status < 500
    : error instanceof LaunchRefusedError && error.reason !== "no-one-to-run-as";

/** Boat workspaces sealant refused before anything ran, by sealant's code for them. */
const BOAT_REFUSED_CODES: ReadonlySet<string> = new Set(BOAT_LAUNCH_REFUSAL_CODES);

/**
 * A launch that did not start, for its session line: refused before anything ran (a login the
 * person has not connected, a layout Mend cannot run, a Boat workspace sealant refused), in a join's
 * words, failed in Boat (the Boat failure table's words), or failed.
 */
export const launchEndWords = (error: unknown): string => {
  const message = error instanceof Error ? error.message : String(error);
  const refused =
    (error instanceof LaunchRefusedError &&
      (error.reason === "person-login" || error.reason === "harness-layout")) ||
    (error instanceof SealantPlatformError && BOAT_REFUSED_CODES.has(error.code));
  if (refused) return `launch refused · ${message}`;
  if (error instanceof SealantPlatformError && error.boat !== undefined) {
    return `launch failed · ${message}`;
  }
  return `launch failed: ${message}`;
};

/** The key an executor create is asked under: the session, when it was asked, a nonce. */
const executorCreateKeyFor = (sessionId: SessionId, askedAt: Date) =>
  `launch:${sessionId}:${askedAt.getTime()}:${crypto.randomUUID()}`;

/**
 * The executor a launch holds between its provision and its process row: what the launch's one exit
 * handler ends when the launch does not reach the row (`launchInternalBody`). Null outside that
 * window.
 */
interface UnrecordedExecutor {
  cleanup: ((cause: Cause.Cause<unknown>) => Effect.Effect<void>) | null;
}

/** An exit that is nothing but an interruption: a shutdown, not an outcome. */
const interruptedOnly = <A, E>(exit: Exit.Exit<A, E>): boolean =>
  Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause);

/**
 * A launch asked while a previous executor still has to drain: a `launch` plan when anything was
 * asked of the agent (a correlation id, a protocol start), else a plain `resume`.
 */
const relaunchPlanOf = (input: {
  readonly harness: string;
  readonly argv: ReadonlyArray<string>;
  readonly hasNativeImport: boolean;
  readonly launchCorrelationId: string | null;
  readonly start: LaunchStart | null;
  readonly author: string | null;
  readonly resumeId: string | null;
}): Exclude<RelaunchPlan, { readonly kind: "pickup" }> & { readonly id: string } => {
  const id = crypto.randomUUID();
  const resume: Extract<RelaunchPlan, { readonly kind: "resume" }> & { readonly id: string } = {
    kind: "resume",
    harness: input.argv[0] === "bash" ? "shell" : input.harness,
    id,
  };
  if (input.hasNativeImport) return resume;
  if (input.launchCorrelationId === null && input.start === null) return resume;
  return {
    kind: "launch",
    argv: [...input.argv],
    launchCorrelationId: input.launchCorrelationId ?? `relaunch:${crypto.randomUUID()}`,
    start: input.start,
    author: input.author,
    resumeId: input.resumeId,
    id,
  };
};

/**
 * The pickup a launch's plan takes over from the plan it replaces: whatever that plan owed. A
 * pickup plan this very launch is carrying out (`carrying`) is not owed again: it is this launch.
 */
const pickupTakenOver = (stored: string | null, carrying: string | undefined): string | null => {
  if (stored === null) return null;
  const plan = readRelaunchPlan(stored);
  if (plan.kind === "pickup" && planIdOf(stored) === carrying) return null;
  return pickupOwedBy(plan);
};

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
  >;
  readonly launch: (
    sessionId: SessionId,
    argv: ReadonlyArray<string>,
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
  >;
}

/** A launch that makes a new workspace for its session, or claims a standby, and starts its agent there. */
export class FreshLaunches extends Context.Service<FreshLaunches, FreshLaunchesShape>()(
  "@mend/sessions/engine/launches/FreshLaunches",
) {
  static readonly make: Effect.Effect<
    FreshLaunchesShape,
    never,
    | RetainedLaunches
    | LaunchSupervision
    | LaunchHooksLink
    | ExecutorCreates
    | Scope.Scope
    | SealantClient
    | ResourceRuntime
    | WorkspaceCaller
    | CaptureDrainPolicy
    | WorkspaceHostUserNamespaces
    | ProtocolHost
    | HotWorkspacesRepo
    | SessionSocketHost
    | WorktreesRepo
    | RemovalFencesRepo
    | ImportedConversationsRepo
    | PersonLayoutPlatform
    | SessionPrincipals
    | SessionWords
    | WorkspaceLookups
    | ExecutorEndWrites
    | LaunchRegistry
    | CaptureLaunchSetup
    | SessionGates
    | WorktreeLeases
    | DrainRegistry
    | ExecutorLayouts
    | SessionRunWrites
    | CaptureHarvests
    | CapturedHomes
    | ExecutorWiring
    | PersonDeliveries
    | PersonHomeDeliveries
    | PersonDotfiles
    | DotfilesBootstraps
    | LinkedProjects
    | WorkspaceCreates
    | LaunchSteps
    | ExecutorPrep
    | WorkspaceFiles
    | SecretFilesDelivery
    | SkillsDelivery
    | AgentMemoryDelivery
    | ConversationCarries
    | SessionRepositoryLinks
    | ConversationStarts
    | NativeHistories
    | PersonalMcpDelivery
    | Standbys
    | ProcessExits
    | ProcessWatch
    | SessionReconciles
    | AgentEnds
    | SharedConversationsRepo
    | SessionHistoryRepo
    | SessionCaptureDrainsRepo
    | SessionExecutorsRepo
    | SessionLaunchRecordsRepo
    | SessionsRepo
    | ConversationDispatchRepo
    | ProjectsRepo
    | SessionProcessesRepo
  > = Effect.gen(function* () {
    const { launchInRetainedWorkspace } = yield* RetainedLaunches;
    const { launchRecords, screenBesideAgent } = yield* LaunchSupervision;
    const { protocolHooksFor, socketApiFor } = yield* LaunchHooksLink;
    const { resolveExecutorCreate } = yield* ExecutorCreates;

    // Capture the layer's clock for synchronous protocol callbacks as well as engine effects.
    // Epoch milliseconds remain comparable with persisted records and platform timestamps.
    const clock = yield* Clock.Clock;
    const scope = yield* Effect.scope;
    const sealant = yield* SealantClient;
    const resourceRuntime = yield* ResourceRuntime;

    // Whose platform identity a call about a workspace runs as (`workspace-caller.ts`): the
    // engine tells it when a creator is recorded, and asks it before restoring a process.
    const workspaceCaller = yield* WorkspaceCaller;
    const conversations = yield* ConversationDispatchRepo;
    const drainPolicy = yield* CaptureDrainPolicy;

    // Whether the host whose Docker runs the workspaces lets their Docker services start, read
    // at each launch (`launchInternal`).
    const hostUserNamespaces = yield* WorkspaceHostUserNamespaces;
    const protocolHost = yield* ProtocolHost;
    const sessionExecutors = yield* SessionExecutorsRepo;
    const sessions = yield* SessionsRepo;
    const sessionCaptureDrains = yield* SessionCaptureDrainsRepo;
    const sessionLaunchRecords = yield* SessionLaunchRecordsRepo;
    const hotWorkspaces = yield* HotWorkspacesRepo;
    const processes = yield* SessionProcessesRepo;
    const socketHost = yield* SessionSocketHost;
    const projects = yield* ProjectsRepo;
    const worktreesRepo = yield* WorktreesRepo;
    const removalFences = yield* RemovalFencesRepo;
    const history = yield* SessionHistoryRepo;
    const importedConversations = yield* ImportedConversationsRepo;

    // Per-person harness homes (docs/adr/0016), `MEND_HARNESS_LAYOUT=person` unless the operator
    // opts out: with `MEND_HARNESS_LAYOUT=shared` and no worktree recorded `person`, a launch
    // reads one row here and runs as before.
    const harnessLayouts = yield* SharedConversationsRepo;
    const personPlatform = yield* PersonLayoutPlatform;
    const { owned, capture } = yield* SessionPrincipals;
    const {
      watchLaunchPhase,
      noteLaunchWords,
      resourceEnvOf,
      remoteSshResetLine,
      clearStaleStartSummary,
    } = yield* SessionWords;
    const { workspaceState } = yield* WorkspaceLookups;
    const { noteExecutorResource } = yield* ExecutorEndWrites;
    const { creatingExecutors, relaunching, standbyLogins, endPlannedLaunch } =
      yield* LaunchRegistry;
    const { selectedOnlyOf, ensureCaptureZero, restoredCaptureOf, installDependenciesIfNeeded } =
      yield* CaptureLaunchSetup;
    const { stopUnderWay, stoppedDuringLaunch, refuseIfStoppedDuringLaunch } = yield* SessionGates;
    const { awaitWorktreeHolder, leaseHolderWorkspace } = yield* WorktreeLeases;
    const { enterJoin, leaveJoin } = yield* DrainRegistry;
    const { requireReplacementSender, layoutSteps, bindConversationProcess } =
      yield* ExecutorLayouts;
    const { settleRunsOfSettled, createSessionRun } = yield* SessionRunWrites;
    const { harnessStateFor } = yield* CaptureHarvests;
    const { opencodeLaunchSnapshot } = yield* CapturedHomes;
    const { renewWorkspaceLease } = yield* ExecutorWiring;
    const { headHoldsPeople, peopleLiveIn } = yield* PersonDeliveries;
    const { deliverToPerson, scrubOpencodeAs } = yield* PersonHomeDeliveries;
    const { dotfilesNotPerPerson, resolveDotfiles } = yield* PersonDotfiles;
    const { personDeliveryLock, awaitBootstrap, watchBootstrap } = yield* DotfilesBootstraps;
    const { refuseWorkspaceRepositories, bindLinkedProjects } = yield* LinkedProjects;
    const { provisionWorkspace } = yield* WorkspaceCreates;
    const { timeLaunchStep, displayOfLaunch } = yield* LaunchSteps;
    const { prepareExecutor } = yield* ExecutorPrep;
    const {
      applyGitAuthor,
      applyDefaultShellProfile,
      placeConvertedFiles,
      relocateHarnessHome,
      appendWorkspaceNote,
    } = yield* WorkspaceFiles;
    const { evictReservedSecretFiles, deliverSecretFiles } = yield* SecretFilesDelivery;
    const { deliverSkillsToWorkspace, deliverPiProfile } = yield* SkillsDelivery;
    const { handOverAgentMemory, deliverAgentMemory } = yield* AgentMemoryDelivery;
    const { carryCodexConversations, withholdCodexThreads } = yield* ConversationCarries;
    const { relinkRepositories } = yield* SessionRepositoryLinks;
    const {
      withClaudeSettings,
      conversationOf,
      undeliveredImportOf,
      startInConversation,
      prepareImportedConversation,
      claudePlanFileFor,
    } = yield* ConversationStarts;
    const { prepareNativeFork } = yield* NativeHistories;
    const { personalMcpFor } = yield* PersonalMcpDelivery;
    const { drainHotWorkspace, adoptClaimedWorkspace, replanClaimedStandby } = yield* Standbys;
    const { closeProcessPty } = yield* ProcessExits;
    const { settleSession, endBrokenStart, watchProcess } = yield* ProcessWatch;
    const { stopWorkspaceIfUnleased, stopWorkspaceQuietly } = yield* SessionReconciles;
    const { finishIfRecorded } = yield* AgentEnds;

    const launchBody = Effect.fnUntraced(function* (
      sessionId: SessionId,
      requested: LaunchPlan,
      unrecorded: UnrecordedExecutor,
    ) {
      const waking = isWorkspaceWakeLaunch(requested.launchCorrelationId);
      const plan: LaunchPlan = waking ? { ...requested, role: "hold", state: null } : requested;
      const {
        argv,
        nativeImport,
        state: stateOverride,
        launchCorrelationId,
        protocolStart,
        protocolAuthor,
        resumeId: protocolResumeId,
      } = plan;
      // Capture mode: a create of this session whose answer is not on its row holds the
      // session's ownership until it is reconciled (review 2026-09-28 (3) #5) — whoever
      // relaunches, the owning session included. Its key is asked first: an executor it made
      // goes on the row and the relaunch below drains it like any other; nothing on record
      // yet is not proof, so this launch asks the very same create again under that key (its
      // launch identity and its token with it); a platform that cannot say refuses the launch.
      let reusedCreateKey: string | null = null;
      if (capture !== null) {
        const pending = yield* sessionExecutors.executorCreateOf(sessionId);
        if (pending !== null) {
          const resolved = creatingExecutors.has(sessionId)
            ? ("in-flight" as const)
            : yield* resolveExecutorCreate(sessionId, pending, { drain: false });
          if (resolved === "reserved") reusedCreateKey = pending;
          else if (resolved !== "adopted" && resolved !== "cancelled" && resolved !== "gone") {
            const error = new SessionBusyError({
              reason: "executor-create-unresolved",
              message:
                resolved === "in-flight"
                  ? "executor create in flight · this session's create has not answered yet · nothing started"
                  : `executor create unresolved · the platform ${resolved === "unsupported" ? "cannot say" : "did not say"} whether this session's last create made an executor · nothing started · it may hold work not yet saved`,
            });
            yield* settleSession(sessionId, "failed", error.message).pipe(
              Effect.ignore({
                log: "Warn",
                message: "session engine: settle session failed; skipped",
              }),
            );
            return yield* error;
          }
        }
      }
      if (plan.role === "agent")
        yield* requireReplacementSender(
          yield* sessions.byId(sessionId),
          protocolAuthor ?? (yield* sessions.byId(sessionId)).ownerUserId,
        ).pipe(Effect.mapError((error) => layoutRefused(error.message)));
      const session = yield* sessions.byId(sessionId);
      if (isLegacyBench(session)) {
        return yield* new LegacyBenchReadOnlyError({ sessionId });
      }
      // A launch over a settled row (a failed first attempt retried) records a new run: one
      // the settle left open takes the session's words first.
      yield* settleRunsOfSettled(sessionId);
      // A host that refuses unprivileged user namespaces stops every workspace's rootless
      // Docker service, after minutes of image build and a workspace created for nothing: the
      // launch fails here instead, before anything is built or created or any earlier workspace
      // is replaced, in doctor's words and with the fix. Read now, so a host the operator just
      // fixed launches without a restart. Only a workspace on this server's Docker runs on this
      // host's kernel; one elsewhere (a Boat VM) brings its own.
      const onThisHost = workspaceOnThisServersDocker(
        (yield* worktreesRepo.byId(session.worktreeId).pipe(Effect.orDie)).sessionRuntime,
      );
      const userNamespaces = onThisHost ? yield* hostUserNamespaces.observe() : null;
      if (userNamespaces !== null && !userNamespaces.allowed) {
        const error = new LaunchRefusedError({
          reason: "host-user-namespaces",
          message: hostUserNamespacesRefusal(userNamespaces.setting),
        });
        yield* settleSession(sessionId, "failed", `launch failed: ${error.message}`).pipe(
          Effect.ignore({ log: "Warn", message: "session engine: settle session failed; skipped" }),
        );
        return yield* error;
      }
      const project = yield* projects.byId(session.projectId);
      const worktree = worktreePathOf(project.storePath, session.worktree);
      // A bash launch (shell session, shell resume) is an open workbench:
      // shape by what actually launches, not the session's harness identity.
      const shapedAs = argv[0] === "bash" ? "shell" : session.harness;
      const selectedOnly = yield* selectedOnlyOf(
        waking ? (plan.protocolAuthor ?? session.ownerUserId) : session.ownerUserId,
        shapedAs,
      );
      const shape = platformShape(shapedAs, selectedOnly);
      // An explicit null skips both the read and the restore (a shell
      // resume tolerates a session that never harvested state).
      const located =
        stateOverride === undefined
          ? yield* harnessStateFor(session).pipe(
              Effect.catchTag("HarnessStateNotFoundError", (error) =>
                session.sealantRunId === null ? Effect.succeed(null) : Effect.fail(error),
              ),
            )
          : stateOverride;
      const manifest = located?.manifest ?? null;
      const stateDir = located?.stateDir ?? sessionStatePathOf(project.storePath, session.id);
      // A relaunch is about to overwrite the row's workspace pointer; stop
      // the previous workspace first or it becomes unaddressable and leaks
      // until the platform TTL. Forced: leases cannot hold a workspace that
      // is being replaced. This must precede socket creation because teardown
      // removes the old socket directory.
      //
      // The id the process row and the opening turn carry; a relaunch planned below may mint one,
      // so a restart that finishes it launches and asks exactly once.
      let correlationId = launchCorrelationId;
      // Capture mode: the old executor drains first — the relaunch waits until nothing is
      // pending (the session reads `saving`), and a drain that does not save refuses the
      // relaunch and keeps the old workspace. A workspace another session's live process
      // runs in is not this session's to replace: it stays, and this launch goes cold.
      if (session.sealantWorkspaceId !== null) {
        const oldWorkspaceId = session.sealantWorkspaceId;
        const othersLive =
          capture !== null &&
          (yield* processes.listLiveForWorkspace(oldWorkspaceId)).some(
            (process) => process.sessionId !== sessionId,
          );
        if (!othersLive) {
          // Capture mode: the whole transition is durable — drain, terminate, then this launch —
          // so a restart in between finishes it (`resumeDrain`). Cleared when this launch has
          // run its course, whichever way (`launchInternal`).
          if (capture !== null) {
            const relaunch = relaunchPlanOf({
              harness: session.harness,
              argv,
              hasNativeImport: nativeImport !== null,
              launchCorrelationId,
              start: protocolStart,
              author: protocolAuthor,
              resumeId: protocolResumeId,
            });
            if (relaunch.kind === "launch") correlationId = relaunch.launchCorrelationId;
            // This launch's plan replaces what is planned (it was admitted in the gate), and
            // owes the pickup that plan owed.
            const carrying = relaunching.get(sessionId);
            const at = new Date(clock.currentTimeMillisUnsafe());
            while (true) {
              const stored = yield* sessionCaptureDrains.relaunchOf(sessionId);
              const next = encodeRelaunchPlan({
                ...relaunch,
                pickup: pickupTakenOver(stored, carrying),
              });
              const wrote = yield* sessionCaptureDrains.planRelaunch(sessionId, stored, next, at);
              if (wrote === "written") break;
              if (wrote === "gone") return yield* new SessionNotFoundError({ sessionId });
            }
            relaunching.set(sessionId, relaunch.id);
          }
          const outcome = yield* stopWorkspaceQuietly(sessionId, {
            force: true,
            reason: "relaunch",
          });
          if (outcome === "kept" || outcome === "discarded") {
            const drained = yield* sessions.byId(sessionId);
            const error = new CapturesNotSavedError({
              message: `${captureStatusLine(drained) ?? "not saved · workspace kept"} · the previous workspace holds captures not yet saved · resume again once it saves, or discard unsaved and stop`,
            });
            yield* settleSession(sessionId, "stopped", error.message).pipe(
              Effect.ignore({
                log: "Warn",
                message: "session engine: settle session failed; skipped",
              }),
            );
            return yield* error;
          }
          // The owner stopped the session while its old executor saved: nothing relaunches.
          const planned =
            capture === null ? null : yield* sessionCaptureDrains.relaunchOf(sessionId);
          if (
            capture !== null &&
            (stopUnderWay(sessionId) ||
              planned === null ||
              planIdOf(planned) !== relaunching.get(sessionId))
          ) {
            return yield* new LaunchCancelledError({
              reason: "relaunch",
              message: "stopped while the previous workspace saved · nothing relaunched",
            });
          }
        }
      }
      // The in-workspace control surface: the session's socket + helper,
      // bound AFTER old-workspace teardown but before the replacement exists
      // so the newly created directory is the one provisioning mounts.
      let socketDir = yield* socketHost
        .start(sessionId, socketApiFor(sessionId))
        .pipe(withSealantRequestPriority("normal"));
      // A failed provision settles the session — fire-and-forget launchers
      // (the web) must never strand a row in "starting" with no error. A defect too (a call
      // that throws, as an SDK refusal of Mend's own options does): only an interruption (a
      // shutdown) leaves the row for the next start.
      const settleOnFailure = <A>(effect: Effect.Effect<A, SealantPlatformError | EngineRefusal>) =>
        effect.pipe(
          Effect.tapCause((cause) =>
            Cause.hasInterruptsOnly(cause) || stoppedDuringLaunch(sessionId)
              ? Effect.void
              : settleSession(sessionId, "failed", launchEndWords(Cause.squash(cause))).pipe(
                  Effect.ignore({
                    log: "Warn",
                    message: "session engine: settle session failed; skipped",
                  }),
                ),
          ),
        );
      /** Settles the session failed after a step's failure or defect; an interruption leaves it. */
      const settleFailedUnlessInterrupted = (cause: Cause.Cause<unknown>, words: string) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.void
          : settleSession(sessionId, "failed", `${words}: ${failureWords(cause)}`).pipe(
              Effect.ignore({
                log: "Warn",
                message: "session engine: settle session failed; skipped",
              }),
            );
      // Agent launches use the session owner. A wake may name its initiating account;
      // neither borrows an account when none is recorded.
      const ownerUserId = waking
        ? (plan.protocolAuthor ?? session.ownerUserId)
        : session.ownerUserId;
      if (ownerUserId === null) {
        return yield* settleOnFailure(
          Effect.fail(
            new LaunchRefusedError({
              reason: "no-one-to-run-as",
              message: "this session has no owner to run as; start a new session",
            }),
          ),
        );
      }
      // A brand-new session may have claimed a hot workspace at provision — the
      // pre-provisioned skeleton whose id this session adopted. Adopt its live workspace and
      // skip the create entirely; a dead or half-stamped entry drains (keeping the worktree,
      // which the session owns) and the launch falls through to the cold path.
      // Per-person harness homes (docs/adr/0016, decision 14): the layout is decided before the
      // create, which commits to it. A refusal leaves nothing behind: no claim, no executor.
      // The co-located store runs as before.
      // The image the create will ask for, read only when the layout decision needs it.
      const launchImage = Effect.suspend(() => Effect.succeed(project.workspaceImage));
      const decideLayout = (layoutLaunchId: string, standby: HarnessLayout | null) =>
        capture === null
          ? Effect.succeed(SHARED_AS_BEFORE)
          : layoutSteps
              .decide({
                worktreeId: session.worktreeId,
                sessionId,
                launchId: layoutLaunchId,
                ownerUserId,
                organizationId: project.organizationId,
                harness: platformShape(session.harness).harness,
                image: launchImage,
                headHasPeople: headHoldsPeople(session.worktreeId),
                // A claimed standby's claim found this launch runs in the layout it booted
                // in, and that stands.
                ...(standby === null ? {} : { standby }),
                // Decision 1's fallback for dotfiles until the platform applies them per person.
                launcherHasDotfiles: launchImage.pipe(
                  Effect.flatMap((image) => dotfilesNotPerPerson(project, image, ownerUserId)),
                  Effect.map((found) => found.notApplied.length > 0),
                ),
              })
              .pipe(settleOnFailure);
      const claimedEntry =
        manifest === null && nativeImport === null ? yield* hotWorkspaces.byId(sessionId) : null;
      // A standby claimed before this check existed, or before its repositories changed, is
      // checked as a cold launch is before it runs anything: refused, it goes, worktree kept.
      if (claimedEntry !== null && claimedEntry.status === "claimed") {
        yield* refuseWorkspaceRepositories(project, ownerUserId).pipe(
          onFailureOrDefect((cause) =>
            drainHotWorkspace(claimedEntry, { keepWorktree: true }).pipe(
              Effect.andThen(
                settleSession(sessionId, "failed", `launch failed: ${failureWords(cause)}`),
              ),
              Effect.ignore({
                log: "Warn",
                message: "session engine: drain hot workspace failed; skipped",
              }),
            ),
          ),
        );
      }
      const adoptedStandby =
        claimedEntry !== null && claimedEntry.status === "claimed"
          ? yield* adoptClaimedWorkspace(claimedEntry)
          : null;
      // A claimed standby's layout, decided before anything is asked of it: its claim's
      // decision stands against what was learnt of the image since (`decide`'s `standby`).
      const standbyLayout =
        adoptedStandby !== null && claimedEntry !== null
          ? yield* decideLayout(standbyLaunchIdOf(claimedEntry.id), claimedEntry.harnessLayout)
          : null;
      // A standby serves only a launch decided in the layout it booted in (`standbyLayoutFor`).
      // A person standby's owner map is complete only for a fresh worktree of its owner's: a
      // decision for any other reason (the worktree turned person, or its head gained `people/`,
      // between the claim and now) would restore someone's saved directory under a map that
      // does not name them (review of mend#596, N1). Either way nothing has run in it yet: it
      // goes, and the launch goes on cold.
      // A standby holds every login its owner connected (`platformShape("shell")`). An owner
      // who chose their selected agent's login only after the claim, before this launch, gets
      // the narrower create: the standby goes the same way (review of mend#684, round 1).
      const standbyMismatch =
        standbyLayout !== null &&
        claimedEntry !== null &&
        (standbyLayout.layout !== claimedEntry.harnessLayout ||
          (standbyLayout.layout === "person" && standbyLayout.source !== "flag") ||
          selectedOnly);
      if (standbyMismatch && claimedEntry !== null) {
        yield* Effect.logInfo(
          selectedOnly
            ? "session engine: claimed standby holds more logins than its owner now gives · cold launch"
            : "session engine: claimed standby's layout does not serve this launch · cold launch",
        ).pipe(
          Effect.annotateLogs({
            sessionId,
            standby: claimedEntry.harnessLayout,
            decided: standbyLayout?.layout ?? null,
            source: standbyLayout?.source ?? null,
          }),
        );
        yield* drainHotWorkspace(claimedEntry, { keepWorktree: true }).pipe(
          Effect.ignore({
            log: "Warn",
            message: "session engine: drain hot workspace failed; skipped",
          }),
        );
      }
      const adopted = standbyMismatch ? null : adoptedStandby;
      // An unusable standby (dead, half-stamped) was never replanned: nothing of the session's
      // is on it, so its claim is released at once rather than waited out by the cold path.
      if (capture !== null && claimedEntry !== null && adopted === null) {
        const lease = yield* capture.chains.leaseOf(session.worktreeId);
        if (
          lease !== null &&
          lease.executorId === sessionId &&
          lease.launchId === standbyLaunchIdOf(claimedEntry.id)
        ) {
          yield* capture.chains.release(session.worktreeId, lease.epoch);
          yield* Effect.logInfo(
            "session engine: capture mode · claimed standby unusable · its claim released · cold launch",
          ).pipe(Effect.annotateLogs({ sessionId, epoch: lease.epoch }));
        }
      }
      // Capture mode: one executor per worktree (ADR-0002 "The key is the worktree"). A join,
      // a sibling shell or a phone pickup runs as another process inside the lease holder's
      // executor; a launch that would need a second executor for a leased worktree is refused
      // with `worktree_leased`.
      if (capture !== null && adopted === null) {
        const waitStartedAt = clock.currentTimeMillisUnsafe();
        const waitDeadline = waitStartedAt + Duration.toMillis(drainPolicy.leaseWait);
        let holder = yield* awaitWorktreeHolder(session, reusedCreateKey, waitDeadline);
        // The join counts as in use first (`workspaceHolds`), then looks at its holder once more: a
        // drain that began before it was counted reads here, and the launch waits for it again,
        // then joins what holds the worktree or runs on a fresh executor.
        let joinedWorkspace: SealantWorkspaceId | null = null;
        while (holder.kind === "held" && joinedWorkspace === null) {
          const workspaceId = SealantWorkspaceId.make(holder.workspace.id);
          yield* enterJoin(workspaceId);
          const again = yield* leaseHolderWorkspace(session, reusedCreateKey).pipe(
            Effect.onError(() => leaveJoin(workspaceId)),
          );
          if (again.kind === "held" && again.workspace.id === holder.workspace.id) {
            joinedWorkspace = workspaceId;
            break;
          }
          yield* leaveJoin(workspaceId);
          yield* Effect.logInfo(
            `session engine: capture mode · the lease holder is ${again.kind} at the join · the launch waits`,
          ).pipe(Effect.annotateLogs({ sessionId, holderSessionId: holder.sessionId }));
          if (clock.currentTimeMillisUnsafe() >= waitDeadline) {
            holder = again;
            break;
          }
          holder = yield* awaitWorktreeHolder(session, reusedCreateKey, waitDeadline);
        }
        if (holder.kind === "held" && joinedWorkspace !== null) {
          const joinedId = joinedWorkspace;
          const holderSessionId = SessionId.make(holder.sessionId);
          yield* Effect.logInfo("session engine: capture mode · joining the lease holder").pipe(
            Effect.annotateLogs({ sessionId, holderSessionId: holder.sessionId }),
          );
          // Whose home the join runs in (docs/adr/0010): unknown reads as another person's.
          const holderOwner = yield* sessions.byId(SessionId.make(holder.sessionId)).pipe(
            Effect.map((held) => held.ownerUserId),
            Effect.orElseSucceed(() => null),
          );
          // A resume through a join opens the conversation it names, as a cold one does.
          return yield* launchInRetainedWorkspace(
            sessionId,
            {
              ...plan,
              argv: savedConversationArgv(session.harness, manifest, protocolStart, argv),
              nativeImport: null,
              launchCorrelationId: correlationId,
              resumeId:
                manifest !== null && manifest.harness === session.harness
                  ? manifest.providerSessionId
                  : protocolResumeId,
            },
            { workspace: holder.workspace, executorOwnerUserId: holderOwner },
          ).pipe(
            Effect.catchTag("SessionNotLiveError", (error) =>
              Effect.fail(
                new SessionBusyError({
                  reason: "worktree-leased",
                  message: `the lease holder's executor went away while joining: ${error.sessionId}`,
                  cause: error,
                }),
              ),
            ),
            Effect.ensuring(leaveJoin(joinedId)),
            // A failed join may have kept a Stop from ending the holder's executor (it counted
            // as in use): that Stop is asked again, and it drains only what nothing holds. A join
            // that died or was interrupted may have kept it as well.
            Effect.onError(() =>
              forkSealantBackground(stopWorkspaceIfUnleased(holderSessionId), scope),
            ),
          );
        }
        if (holder.kind !== "free") {
          const message =
            holder.kind === "held"
              ? `worktree leased · session ${holder.sessionId}'s executor is saving before it ends · start again once it has`
              : holder.kind === "unreachable"
                ? `worktree leased · held by session ${holder.sessionId} under epoch ${holder.epoch} · the lease expires at ${holder.expiresAt} unless its heartbeat continues`
                : holder.kind === "ending"
                  ? `worktree leased · session ${holder.sessionId}'s executor is saving before it ends · start again once it has`
                  : `worktree leased · session ${holder.sessionId}'s lease lapsed under epoch ${holder.epoch} · its executor ${holder.state === "answering" ? "still answers" : "was not answered for"} · nothing stopped · it may hold work not yet saved`;
          const waitedMinutes = Math.round(
            (clock.currentTimeMillisUnsafe() - waitStartedAt) / 60_000,
          );
          const error = new SessionBusyError({
            reason: "worktree-leased",
            message: waitedMinutes >= 1 ? `${message} · waited ${waitedMinutes} min` : message,
          });
          yield* settleSession(sessionId, "failed", error.message).pipe(
            Effect.ignore({
              log: "Warn",
              message: "session engine: settle session failed; skipped",
            }),
          );
          return yield* error;
        }
      }
      // Capture mode: a worktree without a chain was made before captures — attach it now,
      // so capture 0 carries its directory's current files (a claimed standby did this at
      // claim, before its lease was taken).
      if (capture !== null && adopted === null) {
        yield* ensureCaptureZero(project.id, session.worktreeId).pipe(
          Effect.mapError(
            (error) =>
              new LaunchStepFailedError({
                reason: "capture-zero-not-registered",
                message: `capture 0 could not be registered for worktree ${session.worktree}: ${error._tag === "GitError" ? error.stderr : error.message}`,
                cause: error,
              }),
          ),
          settleOnFailure,
        );
      }
      let launchClaim: { readonly epoch: number } | null = null;
      // The cold executor's launch identity, minted before its lease is claimed: the lease is
      // bound to it (cross-repo decision 11), and so are its token and its create.
      const coldLaunchKey =
        reusedCreateKey ??
        executorCreateKeyFor(sessionId, new Date(clock.currentTimeMillisUnsafe()));
      let launchLayout: LaunchLayout =
        adopted !== null && standbyLayout !== null
          ? standbyLayout
          : yield* decideLayout(coldLaunchKey, null);
      // Capture mode: Mend claims the lease at launch (epoch + 1, the chain fenced in the
      // same statement) with a boot-sized TTL, bound to the launch; the executor learns the
      // epoch from its first plan and the first heartbeat brings the TTL back to the 30 s
      // cadence. The same create asked again (`reusedCreateKey`) is the same launch and keeps
      // that epoch — the executor it makes, whichever request commits, plans under it — for as
      // long as its ownership is unresolved: a claim that lapsed meanwhile is renewed under
      // its own epoch, never fenced by a new one (review 2026-09-28 (4) #14). Only a confirmed
      // cancellation or end (which releases the lease) lets a new epoch be taken.
      const reusedClaim =
        capture === null || reusedCreateKey === null
          ? null
          : yield* capture.chains.leaseOf(session.worktreeId);
      const reusedHeld =
        reusedClaim !== null &&
        reusedClaim.executorId === sessionId &&
        ((reusedClaim.launchId ?? null) === null || reusedClaim.launchId === reusedCreateKey);
      const renewedReserved =
        capture !== null &&
        adopted === null &&
        reusedClaim !== null &&
        reusedHeld &&
        !reusedClaim.live &&
        (yield* capture.chains.heartbeat(
          session.worktreeId,
          reusedClaim.epoch,
          LAUNCH_CLAIM_TTL_SECONDS,
          { executorId: sessionId, launchId: coldLaunchKey },
        ));
      if (
        capture !== null &&
        adopted === null &&
        reusedClaim !== null &&
        reusedHeld &&
        (reusedClaim.live || renewedReserved)
      ) {
        launchClaim = { epoch: reusedClaim.epoch };
      } else if (capture !== null && adopted === null) {
        launchClaim = yield* capture.chains
          .claim(session.worktreeId, sessionId, LAUNCH_CLAIM_TTL_SECONDS, coldLaunchKey)
          .pipe(
            Effect.mapError(
              () =>
                new SessionBusyError({
                  reason: "worktree-leased",
                  message: "worktree leased · another executor claimed it first",
                }),
            ),
            settleOnFailure,
          );
      }
      // A cold provision that failed before the platform accepted its create ran no executor:
      // the launch's own claim is released, or it would refuse the next launch of this very
      // worktree for its whole TTL. After the create, an executor may exist and keeps the lease.
      let executorCreated = false;
      // Capture mode: the executor the platform accepted is the session's at once — its
      // workspace on the row before any setup command, relocation, install or harness runs in
      // it (review 2026-09-28 #7). Whatever fails after that leaves an addressable executor that
      // holds removal and its worktree until its end is observed, and it is drained, never
      // stopped outright: it may hold work nothing else has.
      // The launch identity of the executor this launch is asking for (cross-repo decision 5):
      // set by each create before it is asked, never shared with another executor.
      let launchId: string | null = null;
      const acceptExecutor = (workspace: WorkspaceRef, launch: string) =>
        Effect.gen(function* () {
          executorCreated = true;
          if (capture === null) return;
          yield* sessionExecutors.recordAcceptedWorkspace(
            sessionId,
            SealantWorkspaceId.make(workspace.id),
            executorStartedAt,
            launch,
          );
          yield* workspaceCaller.recorded(workspace.id, ownerUserId);
          yield* noteExecutorResource(sessionId, workspace);
        });
      const abandonExecutor = (workspace: WorkspaceRef, message: string) =>
        capture === null
          ? sealant.stopWorkspace(workspace.id).pipe(
              Effect.ignore({
                log: "Warn",
                message: "session engine: stop workspace failed; skipped",
              }),
            )
          : Effect.logWarning(
              "session engine: capture mode · the launch failed after its executor was created · draining it",
            ).pipe(
              Effect.annotateLogs({ sessionId, workspaceId: workspace.id, message }),
              Effect.andThen(
                forkSealantBackground(
                  owned(sessionId)(
                    stopWorkspaceIfUnleased(sessionId, { force: true, reason: "stop" }),
                  ),
                  scope,
                ),
              ),
              Effect.asVoid,
            );
      // Set once the session's row names this co-located launch's workspace
      // (`recordAcceptedWorkspace`).
      let workspaceRecorded = false;
      /**
       * What an ended launch step leaves of its executor. A failure or a defect abandons it, as a
       * failed launch always has. An interruption (a shutdown) leaves an executor a row names — the
       * session's (`acceptExecutor` in capture mode, `recordAcceptedWorkspace`) or the pool's (a
       * claimed standby) — to whatever reads that row at the next start, and reaps one nothing
       * names, which would otherwise run until the platform's TTL.
       */
      const abandonAfter = (workspace: WorkspaceRef, cause: Cause.Cause<unknown>) =>
        Cause.hasInterruptsOnly(cause) &&
        (capture !== null || adopted !== null || workspaceRecorded)
          ? Effect.void
          : abandonExecutor(workspace, failureWords(cause));
      // The key this launch's create is asked under, written on the row right before it is
      // asked (`createKey.onAsking`); null until then.
      let createKey: string | null = null;
      const releaseUnusedClaim = Effect.gen(function* () {
        if (capture === null || launchClaim === null || executorCreated) return;
        // A create asked again under a key whose earlier attempt never answered holds that
        // attempt's claim (review 2026-09-28 (5) #13): this attempt's failure says nothing of
        // the earlier one, which may still commit. The claim stays until the key resolves —
        // an executor found under it, or the platform's fence (`resolveExecutorCreate`).
        if (
          reusedCreateKey !== null &&
          (yield* sessionExecutors.executorCreateOf(sessionId)) === reusedCreateKey
        ) {
          return;
        }
        const lease = yield* capture.chains.leaseOf(session.worktreeId);
        if (lease?.executorId !== sessionId || lease.epoch !== launchClaim.epoch) return;
        yield* capture.chains.release(session.worktreeId, launchClaim.epoch);
        yield* Effect.logInfo(
          "session engine: capture mode · launch failed before any executor · lease released",
        ).pipe(Effect.annotateLogs({ sessionId, epoch: launchClaim.epoch }));
      });
      // The capture this launch's setup commands were skipped for (`prepareExecutor`): said on
      // the session line once the launch starts.
      let setupSkippedFrom: number | null = null;
      // The fence of the take on the session's conversation this launch holds once it has one
      // (`startInConversation`), until its process row is recorded with it.
      let heldFence: number | null = null;
      /**
       * From the moment a provision answers with its executor until the process row names it, the
       * executor is this launch's alone, and one handler (`launchInternalBody`) ends what it holds
       * however the launch stops short, at whichever step: the take on its conversation given back,
       * the executor abandoned as after any failed launch (`abandonAfter`: an interruption leaves
       * one a row names for the next start), and the session settled failed unless the launch was
       * interrupted or its owner stopped it. A step that settles in its own words settles first.
       */
      const holdUnrecorded = (workspace: WorkspaceRef) => {
        unrecorded.cleanup = (cause) =>
          Effect.gen(function* () {
            const fence = heldFence;
            if (fence !== null) yield* harnessLayouts.releaseConversation(sessionId, { fence });
            yield* abandonAfter(workspace, cause);
            if (Cause.hasInterruptsOnly(cause) || stoppedDuringLaunch(sessionId)) return;
            yield* settleSession(sessionId, "failed", launchEndWords(Cause.squash(cause))).pipe(
              Effect.ignore({
                log: "Warn",
                message: "session engine: settle session failed; skipped",
              }),
            );
          });
      };
      const provisionCold = (key: string) => {
        // One launch per physical executor: a fresh key, or — for a create whose answer was
        // lost and that nothing is on record for yet — the same key asked again, which can
        // only ever make that one executor. Minted before the lease is claimed for it.
        launchId = key;
        // Read after this launch's lease claim: the head the executor's plan lays down, and
        // whether the worktree binds a resource at this create.
        return Effect.all([
          restoredCaptureOf(session.worktreeId),
          resourceRuntime.bindsAny(project.id, session.worktreeId),
        ]).pipe(
          Effect.flatMap(([restoredFrom, bindsResources]) =>
            provisionColdFrom(key, restoredFrom, bindsResources),
          ),
          timeLaunchStep(sessionId, "provision"),
          Effect.tap((provisioned) =>
            Effect.sync(() => {
              setupSkippedFrom = provisioned.setupSkippedFrom;
              holdUnrecorded(provisioned.workspace);
            }),
          ),
        );
      };
      const launchWorktree = yield* worktreesRepo.byId(session.worktreeId).pipe(Effect.orDie);
      const sessionRuntime = launchWorktree.sessionRuntime;
      const provisionColdFrom = (
        key: string,
        restoredFrom: number | null,
        bindsResources: boolean,
      ) => {
        // The executor this provision's create answered with, once it has.
        let created: WorkspaceRef | null = null;
        return provisionWorkspace({
          project,
          purpose: session.purpose,
          runtime: sessionRuntime,
          accessPolicy: launchWorktree.accessPolicy,
          restoredFrom,
          ...(sessionRuntime === "boat" && !bindsResources ? { resources: "none" as const } : {}),
          sessionId,
          layout: { launch: launchLayout, worktreeId: session.worktreeId },
          socketDir,
          shape,
          ownerUserId,
          // A launch the owner stopped keeps the stop's words: its build failing afterwards
          // (stood down, or given up on) is not how the session ended.
          onFailure: (message, failure) =>
            stoppedDuringLaunch(sessionId)
              ? Effect.void
              : settleSession(
                  sessionId,
                  "failed",
                  launchEndWords(failure === undefined ? message : failure),
                ).pipe(
                  Effect.ignore({
                    log: "Warn",
                    message: "session engine: settle session failed; skipped",
                  }),
                ),
          onCreated: (workspace) =>
            Effect.suspend(() => {
              created = workspace;
              return acceptExecutor(workspace, key);
            }),
          abandon: abandonExecutor,
          launchId: key,
          watchCreate: watchLaunchPhase(sessionId),
          ...(waking ? {} : { warmHarness: session.harness }),
          ...(capture === null
            ? {}
            : {
                createKey: {
                  key,
                  onAsking: Effect.gen(function* () {
                    creatingExecutors.add(sessionId);
                    yield* sessionExecutors.recordExecutorCreate(sessionId, key);
                    createKey = key;
                  }),
                },
              }),
        }).pipe(
          // A defect too: the claim or the key is released or resolved as after any failure. An
          // interruption (a shutdown) leaves both as the row says, for the next start: the claim
          // lapses with its TTL and a key asked is resolved by the platform's fence.
          onFailureOrDefect((cause) => {
            const error = Cause.findErrorOption(cause);
            return createKey === null || executorCreated
              ? releaseUnusedClaim
              : // The create was asked and did not answer with a workspace. A refusal (4xx)
                // made none under THIS attempt; anything else may have made one Mend has not
                // seen. A key asked again after an earlier attempt that never answered stays
                // reserved whatever this attempt heard (review 2026-09-28 (5) #13): a
                // refusal — a validation sealant runs before its idempotent replay, an access
                // check — disproves nothing of that earlier request, which may still commit.
                // Only an executor found under the key or the platform's fence releases it.
                Option.isSome(error) && createRefused(error.value)
                ? createKey === reusedCreateKey
                  ? Effect.logWarning(
                      "session engine: capture mode · executor create · asked again and refused · the earlier attempt is still unresolved · the key stays reserved",
                    ).pipe(
                      Effect.annotateLogs({
                        sessionId,
                        key: createKey,
                        status:
                          error.value._tag === "SealantPlatformError" ? error.value.status : null,
                        error: error.value.message,
                      }),
                    )
                  : sessionExecutors
                      .clearExecutorCreate(sessionId, createKey)
                      .pipe(Effect.andThen(releaseUnusedClaim))
                : resolveExecutorCreate(sessionId, createKey).pipe(Effect.asVoid);
          }),
          // A provision that failed after its create answered abandons the executor itself
          // (`stop`). One that died or was interrupted there would leave it running.
          Effect.onError((cause) => {
            const workspace = created;
            return workspace === null || Option.isSome(Cause.findErrorOption(cause))
              ? Effect.void
              : abandonAfter(workspace, cause);
          }),
          Effect.ensuring(Effect.sync(() => creatingExecutors.delete(sessionId))),
        );
      };
      // What the platform's cap counts from: a claimed standby's own creation (it has been
      // running since it warmed), else the moment before the create — never later than the
      // executor's real start.
      let executorStartedAt =
        adopted !== null && claimedEntry !== null
          ? claimedEntry.createdAt
          : new Date(clock.currentTimeMillisUnsafe());
      let provisioned = adopted ?? (yield* provisionCold(coldLaunchKey));
      let claimedPerson: {
        readonly executorLayout: HarnessLayout;
        readonly layoutFallback: string | null;
        readonly opencodeRestored: ReadonlyArray<LinuxIdentity>;
        readonly personDotfiles: ReadonlyArray<ResolvedDotfilesArchive>;
        readonly dotfiles: SessionDotfiles;
      } | null = null;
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
        const standbyLaunch = standbyLaunchIdOf(claimedEntry.id);
        launchId = standbyLaunch;
        yield* acceptExecutor(provisioned.workspace, standbyLaunch);
        yield* hotWorkspaces.remove(claimedEntry.id);
        // A person standby applied no dotfiles at boot: its owner's are resolved beside the
        // replan, off its critical path, and applied as them once prepare has made them.
        const standbyDotfiles =
          launchLayout.layout === "person"
            ? yield* Effect.forkChild(
                personPlatform.dotfilesUser
                  ? resolveDotfiles(sessionId, project, provisioned.workspaceImage, ownerUserId)
                  : dotfilesNotPerPerson(project, provisioned.workspaceImage, ownerUserId),
              )
            : null;
        // Its dotfiles serve only this standby's prepare: a replan that fails, or answers nothing
        // and leaves the standby, ends them, rather than leave them resolving beside a cold launch.
        const endStandbyDotfiles =
          standbyDotfiles === null ? Effect.void : Fiber.interrupt(standbyDotfiles);
        const replanned = yield* replanClaimedStandby(
          session,
          provisioned.workspace,
          launchLayout.layout === "person" ? standbyOwnerMapOf(launchLayout.launcher) : null,
        ).pipe(Effect.onError(() => endStandbyDotfiles));
        if (replanned === null) yield* endStandbyDotfiles;
        // Stopped while it was asked: the Stop ends the standby with its own drain, and the
        // launch starts nothing (SLNT-1053).
        if (replanned === null && stoppedDuringLaunch(sessionId)) {
          return yield* launchCancelled();
        }
        if (replanned === null) {
          const outcome = yield* stopWorkspaceQuietly(sessionId, {
            force: true,
            reason: "relaunch",
          });
          if (outcome === "kept" || outcome === "discarded") {
            const drained = yield* sessions.byId(sessionId);
            // True whatever the drain found (SLNT-1053): the launch ran nothing in the standby,
            // and Mend could not confirm it took this session's worktree.
            const error = new CapturesNotSavedError({
              message: `${captureStatusLine(drained) ?? "not saved · workspace kept"} · ${CLAIMED_STANDBY_NEVER_RAN} · start again once it has ended, or discard unsaved and stop`,
            });
            yield* settleSession(sessionId, "failed", error.message).pipe(
              Effect.ignore({
                log: "Warn",
                message: "session engine: settle session failed; skipped",
              }),
            );
            return yield* error;
          }
          // Only an end the platform confirmed lets another executor start: then its lease is
          // released and the next executor takes a fresh epoch.
          const standbyState = yield* workspaceState(
            SealantWorkspaceId.make(provisioned.workspace.id),
          );
          if (standbyState !== "dead") {
            const error = new CapturesNotSavedError({
              message: `the claimed standby's end is not observed yet · ${CLAIMED_STANDBY_NEVER_RAN} · nothing else started · start again once it has ended`,
            });
            yield* settleSession(sessionId, "failed", error.message).pipe(
              Effect.ignore({
                log: "Warn",
                message: "session engine: settle session failed; skipped",
              }),
            );
            return yield* error;
          }
          // Stopped while the standby ended: no cold executor for a session its owner stopped.
          if (stoppedDuringLaunch(sessionId)) return yield* launchCancelled();
          executorCreated = false;
          // The standby's observed end took the session's channel with it (`terminateWorkspace`
          // stops the socket host: the network channel stops serving the session and its
          // socket directory goes). Bound again before the cold executor exists, as at the
          // launch's start: unbound, its boot's `plan.get` was answered "this session is not
          // live on this Mend instance", a bare 409 sealantd reads as `wrong parent` (box
          // check of mend#1741, SLNT-1053: 5 of 5 cold launches refused).
          socketDir = yield* socketHost
            .start(sessionId, socketApiFor(sessionId))
            .pipe(withSealantRequestPriority("normal"));
          const fallbackKey = executorCreateKeyFor(
            sessionId,
            new Date(clock.currentTimeMillisUnsafe()),
          );
          // A cold launch of its own: its layout is decided for its own executor, as any cold
          // launch's is, never carried over from the standby's.
          launchLayout = yield* decideLayout(fallbackKey, null);
          launchClaim = yield* capture.chains
            .claim(session.worktreeId, sessionId, LAUNCH_CLAIM_TTL_SECONDS, fallbackKey)
            .pipe(
              Effect.mapError(
                () =>
                  new SessionBusyError({
                    reason: "worktree-leased",
                    message: "worktree leased · another executor claimed it first",
                  }),
              ),
              settleOnFailure,
            );
          executorStartedAt = new Date(clock.currentTimeMillisUnsafe());
          provisioned = yield* provisionCold(fallbackKey);
        } else {
          // Stopped while it was asked, and it answered after: nothing runs in it now, setup
          // included; the Stop's own drain ends it (SLNT-1053).
          if (stoppedDuringLaunch(sessionId)) return yield* launchCancelled();
          // Claimed: what a cold launch runs right after its create runs now, and not before
          // (e2e9 F-B: an exec on an unclaimed standby clears sealantd's unclaimed marker). A
          // replan onto a saved head runs no setup command (review 2026-09-28 (15) #1).
          // A shared standby's prepare checks the image when the decision asked, as a cold
          // shared launch's does, so launches served by standbys learn it too (review 2 of
          // mend#582, N7). A person standby's is a cold person launch's: it makes the launcher's
          // user, checks the restore gave the worktree to the group, and on a wrong prediction
          // falls back to shared with the launcher's logins in `/root` (docs/adr/0016).
          const dotfiles = standbyDotfiles === null ? null : yield* Fiber.join(standbyDotfiles);
          const prepared = yield* prepareExecutor({
            sessionId,
            purpose: session.purpose,
            workspace: provisioned.workspace,
            workspaceImage: provisioned.workspaceImage,
            captured: true,
            restoredFrom: replanned.restoredFrom,
            onFailure: (message, failure) =>
              settleSession(
                sessionId,
                "failed",
                launchEndWords(failure === undefined ? message : failure),
              ).pipe(
                Effect.ignore({
                  log: "Warn",
                  message: "session engine: settle session failed; skipped",
                }),
              ),
            abandon: abandonExecutor,
            ...(waking ? {} : { warmHarness: session.harness }),
            ...(launchLayout.layout === "person" ||
            (launchLayout.layout === "shared" && launchLayout.recorded)
              ? {
                  layout: {
                    launch: launchLayout,
                    launchId: standbyLaunch,
                    worktreeId: session.worktreeId,
                    fallback: {
                      // What the standby's create wrote, and asked for (`platformShape("shell")`).
                      credentials:
                        launchLayout.layout === "person"
                          ? standbyLogins.get(claimedEntry.id)
                          : undefined,
                      asked:
                        launchLayout.layout === "person" && standbyLogins.has(claimedEntry.id)
                          ? platformShape("shell").credentialAttempts[0]
                          : undefined,
                      harness: session.harness,
                      dotfiles: (dotfiles?.archives ?? []).map((archive) => ({
                        data: archive.data,
                        manager: archive.manager,
                        bootstrap: archive.bootstrap,
                      })),
                    },
                  },
                }
              : {}),
          });
          standbyLogins.delete(claimedEntry.id);
          setupSkippedFrom = prepared.setupSkippedFrom;
          if (dotfiles !== null) {
            claimedPerson = {
              executorLayout: prepared.layout,
              layoutFallback: prepared.fallback,
              opencodeRestored: prepared.opencode,
              personDotfiles: prepared.layout === "person" ? dotfiles.archives : [],
              dotfiles: {
                repository:
                  dotfiles.repository === null
                    ? null
                    : { url: dotfiles.repository.url, ref: dotfiles.repository.ref },
                snapshotSha: dotfiles.snapshotSha,
                notApplied: withDotfilesNotApplied(
                  dotfiles.notApplied,
                  { repository: dotfiles.repository, snapshotSha: dotfiles.snapshotSha },
                  prepared.dotfilesNotApplied,
                ),
              },
            };
          }
        }
      }
      // A claimed person standby's layout, as its prepare found it, and its owner's dotfiles,
      // resolved at claim; anything else as provisioned.
      const launched = claimedPerson === null ? provisioned : { ...provisioned, ...claimedPerson };
      const { workspace, workspaceImage, environmentManifest } = provisioned;
      holdUnrecorded(workspace);
      // A standby claimed outside capture mode is the session's from here on, as a cold create
      // is from its accepted create (`acceptExecutor`).
      if (capture !== null && !executorCreated) {
        yield* acceptExecutor(workspace, launchId ?? standbyLaunchIdOf(sessionId));
      }
      // Standby (ADR-0001): the workspace mounted the project's worktrees root; point its
      // working directory at THIS session's worktree before anything looks for the repo. The
      // daemon records the bind and the platform re-applies it on every relaunch. Capture
      // mode binds nothing: sealantd materialised the head capture, claimed the lease, and
      // the harness starts on the executor's own disk.
      if (capture === null) {
        yield* sealant.bindWorkspace(workspace.id, { subpath: session.worktree }).pipe(
          onFailureOrDefect((cause) =>
            settleSession(
              sessionId,
              "failed",
              `launch failed: could not bind the worktree — ${failureWords(cause)}`,
            ).pipe(
              Effect.ignore({
                log: "Warn",
                message: "session engine: settle session failed; skipped",
              }),
            ),
          ),
        );
        yield* bindLinkedProjects(workspace, project, ownerUserId);
      }
      yield* sessionLaunchRecords.setWorkspaceImage(sessionId, workspaceImage);
      // Stamped alongside the image: what this session ACTUALLY launched with — the repo
      // url+ref that was cloned and the exact snapshot sha the store packed (for a hot
      // workspace: whatever the prewarm actually applied).
      yield* sessionLaunchRecords.setDotfiles(sessionId, launched.dotfiles);
      yield* sessionLaunchRecords.setBoatKey(sessionId, provisioned.boatKey);
      // The owner's git author (docs/GIT-ACCESS.md, "Git author"), for a cold workspace and a
      // claimed standby alike: system config, written before the harness starts, so dotfiles
      // and repository config still decide over it.
      // In a person-layout executor no `git config --system user.*` is written: each person's
      // author went into their own `~/.config/git/config` when their user was made
      // (docs/adr/0016, decision 4), the launcher's at prepare.
      if (launched.executorLayout !== "person") {
        yield* applyGitAuthor(sessionId, workspace, ownerUserId);
      }
      // In a person-layout executor every delivery is the launcher's own, into their own home,
      // as them (docs/adr/0016, Delivery 15, `deliverToPerson`): nothing goes into `/root` or the
      // shared harness home, which nobody's process reads there.
      const personExecutor = launched.executorLayout === "person";
      // Mend's default shell profile, beside it and for the same launches: dotfiles were
      // applied at boot, so only a file they left absent is written.
      if (!personExecutor) {
        yield* applyDefaultShellProfile(sessionId, workspace, project, workspaceImage);
      }

      // A relaunch restores the ORIGINAL harness's saved state into the
      // fresh workspace before anything starts — for a same-harness launch
      // that also turns it into a NATIVE resume (load-bearing: a failure
      // settles the launch); for a cross-harness or shell launch it is
      // best-effort context riding beside the import. Automatic: state was
      // harvested at the previous settle, nothing was asked of the user.
      // The bash sentinel means "an interactive shell", not literally bash:
      // launch the image's login shell so the owner's dotfiles apply to the
      // shell they actually get.
      const interactiveShell = asksInteractiveShell(argv);
      let shapedArgv = interactiveShell ? interactiveShellArgv(workspaceImage) : argv;
      if (manifest !== null) {
        // A live harness home already carries the state this archive would restore — and
        // newer: the harness wrote it up to the moment the last workspace ended. Boot
        // symlinks it back into `$HOME`; untarring an older settle-time capture over it
        // would only roll files back. Restore from the archive only when no live state
        // exists (legacy sessions, a cleared home). Capture mode: the harness home is the
        // workspace class of the head capture, materialised by sealantd — nothing to restore.
        const liveState =
          capture !== null ||
          (yield* hasLiveHarnessState(
            harnessHomePathOf(project.storePath, session.id),
            manifest.harness,
          ));
        if (!liveState) {
          const tarName = `.mend-harness-state-${session.id.slice(0, 8)}.tgz`;
          const archivePath = path.join(stateDir, "harness-state.tar.gz");
          const stagedPath = path.join(worktree, tarName);
          const restore = Effect.tryPromise({
            try: () => fs.copyFile(archivePath, stagedPath),
            catch: (cause) =>
              new HarnessStateIOError({
                sessionId,
                operation: "stage-archive",
                path: archivePath,
                message: `Could not stage saved ${manifest.harness} state for session ${sessionId}.`,
                cause,
              }),
          }).pipe(
            Effect.andThen(
              sealant.exec(workspace.id, [
                "sh",
                "-c",
                `tar -xzf "/workspace/repo/${tarName}" -C "$HOME"; ` +
                  `code=$?; rm -f "/workspace/repo/${tarName}"; exit $code`,
              ]),
            ),
            Effect.flatMap((result) =>
              result.exitCode === 0
                ? Effect.void
                : Effect.fail(
                    new HarnessStateCommandError({
                      sessionId,
                      harness: manifest.harness,
                      operation: "restore-archive",
                      exitCode: result.exitCode,
                      stderr: result.stderr,
                      message: `Could not restore saved ${manifest.harness} state for session ${sessionId}.`,
                    }),
                  ),
            ),
            // Belt: never leave the staging tarball in the worktree.
            Effect.ensuring(
              Effect.promise(() => fs.rm(stagedPath, { force: true })).pipe(
                Effect.ignore({ log: "Warn", message: "session engine: rm failed; skipped" }),
              ),
            ),
          );
          if (manifest.harness === session.harness) {
            yield* restore.pipe(
              Effect.onError((cause) => settleFailedUnlessInterrupted(cause, "resume failed")),
            );
          } else {
            yield* restore.pipe(
              Effect.catch((error) =>
                Effect.logWarning("session engine: original-state restore failed").pipe(
                  Effect.annotateLogs({
                    sessionId,
                    harness: manifest.harness,
                    error: String(error),
                  }),
                ),
              ),
            );
          }
        }
        shapedArgv = savedConversationArgv(session.harness, manifest, protocolStart, shapedArgv);
      }

      if (nativeImport !== null && capture !== null) {
        // Staging rides the mounted worktree, which capture mode does not have. SEAM: a
        // converted session is delivered through the executor's own disk once the channel
        // grows a file-drop route; until then the target harness starts fresh.
        yield* Effect.logWarning(
          "session engine: capture mode · converted native session not placed (no mounted worktree)",
        ).pipe(Effect.annotateLogs({ sessionId }));
      } else if (nativeImport !== null) {
        // Cross-harness open: place the CONVERTED native session into the
        // fresh workspace's $HOME so the target harness resumes it as its
        // own — full history, its own session id, no distillation.
        yield* placeConvertedFiles(
          session,
          workspace,
          worktree,
          nativeImport.files,
          ".mend-native-import",
        ).pipe(Effect.onError((cause) => settleFailedUnlessInterrupted(cause, "resume failed")));
      }

      // The conversation lands EVERYWHERE: the workspace image carries every
      // supported harness, so harnesses not already covered — by the
      // original restore or the target import — get the saved conversation
      // converted into their own native format. A mend shell (or the agent
      // itself, switched mid-session) then opens it in place. Best-effort:
      // a missing transcript or failed conversion never fails a launch.
      if (manifest !== null && capture === null) {
        const covered = new Set<string>([manifest.harness]);
        if (nativeImport !== null) covered.add(session.harness);
        const uncovered = ["claude", "codex"].filter((h) => !covered.has(h));
        if (uncovered.length > 0) {
          const transcriptPath = path.join(stateDir, "transcript.native");
          const native = yield* Effect.tryPromise({
            try: () => fs.readFile(transcriptPath, "utf8"),
            catch: () => new Error("transcript unavailable"),
          }).pipe(Effect.orElseSucceed(() => ""));
          for (const other of uncovered) {
            if (native === "") break;
            const converted = convertNativeSession(manifest.harness, other, native, {
              cwd: "/workspace/repo",
              now: new Date(clock.currentTimeMillisUnsafe()).toISOString(),
            });
            if (converted === null) continue;
            yield* placeConvertedFiles(
              session,
              workspace,
              worktree,
              converted.files,
              `.mend-native-import-${other}`,
            ).pipe(
              Effect.catch((error) =>
                Effect.logWarning("session engine: sibling-harness import failed").pipe(
                  Effect.annotateLogs({ sessionId, harness: other, error: String(error) }),
                ),
              ),
            );
          }
        }
      }

      if (provisioned.referenceMounts.length > 0) {
        yield* sessionLaunchRecords.setReferenceMounts(sessionId, provisioned.referenceMounts);
      }
      if (provisioned.extraMounts.length > 0) {
        yield* sessionLaunchRecords.setExtraMounts(sessionId, provisioned.extraMounts);
      }
      // Make harness state durable from the first turn. Restore, connected-account injection and
      // native imports write into $HOME first; this step moves them into the durable root and
      // replaces each harness directory with a symlink before the process starts. Capture mode's
      // root is local to sealantd, so it does not need the co-located permission keeper.
      // The launcher's own deliveries in a person executor (docs/adr/0016, Delivery 15): made by
      // prepare, so this is their first process here.
      const personDelivered: PersonDelivered | null =
        personExecutor && launchLayout.layout === "person"
          ? yield* deliverToPerson({
              session,
              workspace,
              home: {
                identity: launchLayout.launcher,
                user: processUserOf(launchLayout.launcher),
                made: true,
              },
              agent: true,
              harness: interactiveShell ? "shell" : session.harness,
              dotfiles: {
                archives: launched.personDotfiles,
                record: launched.dotfiles,
              },
              resumeId:
                manifest !== null && manifest.harness === session.harness
                  ? manifest.providerSessionId
                  : protocolResumeId,
            }).pipe(timeLaunchStep(sessionId, "person-delivery"))
          : null;
      // A restored opencode database of anyone prepare made: scrubbed as them, off the launch
      // path (decision 8a); the launcher's own opencode was scrubbed before it starts above.
      if (personExecutor && launchLayout.layout === "person") {
        const scrubbedBeforeStart =
          session.harness === "opencode" && !interactiveShell
            ? launchLayout.launcher.accountId
            : null;
        for (const person of launched.opencodeRestored) {
          // The launcher's own opencode was scrubbed before it starts; it holds the database now.
          if (person.accountId === scrubbedBeforeStart) continue;
          yield* forkSealantBackground(
            personDeliveryLock(workspace.id, person.accountId).withPermit(
              scrubOpencodeAs(
                sessionId,
                workspace,
                {
                  person,
                  user: processUserOf(person),
                  sessionId,
                  places: personPlacesOf(HARNESS_HOME_MOUNT_PATH, person),
                },
                "prepare",
              ),
            ),
            scope,
          );
        }
      }
      // A secret file delivered at a path reserved since goes before its directory is captured,
      // or the launch stops here: relocating anyway could save it.
      if (!personExecutor) {
        yield* evictReservedSecretFiles(session, workspace).pipe(
          timeLaunchStep(sessionId, "reserved-secret-eviction"),
        );
      }
      // In a person executor nothing personal is relocated into `/root`'s place: each person's
      // home links its conversation state into their own saved directory, made at prepare.
      const relocation = relocateHarnessHome(session, workspace).pipe(
        timeLaunchStep(sessionId, "home-relocation"),
      );
      if (!personExecutor && capture === null) {
        // Keep the established co-located policy: report a failed mount relocation but let the
        // launch continue. Capture executors are disposable, so their failure is load-bearing.
        yield* relocation.pipe(
          Effect.catch((error) =>
            Effect.logWarning("session engine: harness-home relocation failed").pipe(
              Effect.annotateLogs({ sessionId, error: String(error) }),
            ),
          ),
        );
      } else if (!personExecutor) {
        yield* relocation;
        // Capture mode mounts nothing: the skills the co-located store writes beside the
        // mounted harness home go into this workspace's own, now that it is in place.
        yield* deliverSkillsToWorkspace(session, project, workspace).pipe(
          timeLaunchStep(sessionId, "skills"),
          Effect.catch((error) =>
            Effect.logWarning("session engine: skills were not delivered to the workspace").pipe(
              Effect.annotateLogs({ sessionId, message: error.message }),
            ),
          ),
        );
      }
      // Codex in a person's own home summarises only their own conversations: nothing of anyone
      // else's is in their saved directory, so nothing is withheld (docs/adr/0016, decision 9).
      let codexMemoryOn = true;
      if (!personExecutor) {
        yield* handOverAgentMemory(session, workspace).pipe(
          timeLaunchStep(sessionId, "memory-handover"),
        );
        yield* deliverAgentMemory(session, project, workspace).pipe(
          timeLaunchStep(sessionId, "memory-delivery"),
          Effect.catch((error) =>
            Effect.logWarning("session engine: agent memory was not delivered").pipe(
              Effect.annotateLogs({ sessionId, message: error.message }),
            ),
          ),
        );
        const carried = yield* carryCodexConversations(session, project, workspace).pipe(
          timeLaunchStep(sessionId, "codex-conversations"),
          warnUnlessInterrupted(
            "session engine: codex conversations were not carried",
            sessionId,
            [],
          ),
        );
        codexMemoryOn = yield* withholdCodexThreads(session, workspace, shapedArgv, carried).pipe(
          timeLaunchStep(sessionId, "codex-thread-isolation"),
        );
        // Every failure stops the launch, and the workspace is reaped in both modes: its id is
        // not on the row yet.
        yield* deliverPiProfile(
          session,
          project,
          workspace,
          ownerUserId === session.ownerUserId ? ownerUserId : null,
        ).pipe(timeLaunchStep(sessionId, "pi-profile"));
        // The owner's secret files (docs/adr/0010): into the executor's own home, which no
        // capture root covers, before the harness starts.
        yield* deliverSecretFiles(session, workspace).pipe(
          timeLaunchStep(sessionId, "secret-delivery"),
          Effect.catch((error) =>
            Effect.logWarning("session engine: secret files were not written").pipe(
              Effect.annotateLogs({ sessionId, message: error.message }),
              Effect.andThen(
                noteLaunchWords(
                  sessionId,
                  `${SECRET_FILES_SUMMARY_PREFIX} · not written · ${error.message}`,
                ),
              ),
            ),
          ),
        );
      }
      // Repositories added in an earlier launch (docs/adr/0011): their files came back with the
      // worktree, their links did not. A relink that cannot run costs the links, never the launch.
      const noRepositories: ReadonlyArray<SessionRepositoryRow> = [];
      const repositories = yield* relinkRepositories(session, workspace).pipe(
        timeLaunchStep(sessionId, "repository-links"),
        // Every cause but the launch's own interruption: a platform error, a store that did not
        // answer, a defect. None of them is the launch's to fail on.
        warnUnlessInterrupted(
          "session engine: repositories were not relinked",
          sessionId,
          noRepositories,
        ),
      );
      // Prepare resources before the note observes them, including tables first adopted on launch.
      const resourceEnv = yield* resourceEnvOf(session, workspace, ownerUserId, true).pipe(
        timeLaunchStep(sessionId, "resources"),
      );
      // Per-person harness homes (docs/adr/0016): in a person-layout executor the launcher's
      // processes run as their own user, made at prepare (so this adds no exec). Elsewhere
      // nothing changes: the agent and the install run as root.
      const executorLayout = launched.executorLayout;
      const layoutFallback: string | null = launched.layoutFallback;
      const startAs =
        executorLayout === "person"
          ? yield* layoutSteps.processAs({
              workspace,
              launchId,
              accountId: ownerUserId,
              sessionId,
              worktreeId: session.worktreeId,
              harness: interactiveShell ? "shell" : session.harness,
              live: peopleLiveIn(SealantWorkspaceId.make(workspace.id)),
              onSshReset: remoteSshResetLine(sessionId),
            })
          : null;

      // Capture mode: the dependency tree for THIS executor's platform, before the harness.
      // Said on the session line once the launch starts, like `setupSkippedFrom`.
      let dependencyInstallSkipped: string | null = null;
      if (capture !== null) {
        dependencyInstallSkipped = yield* installDependenciesIfNeeded(
          session,
          project,
          workspace,
          startAs?.user,
        ).pipe(
          timeLaunchStep(sessionId, "dependencies"),
          Effect.catch((error) =>
            Effect.logWarning("session engine: dependency install did not run").pipe(
              Effect.annotateLogs({ sessionId, error: String(error) }),
              Effect.as(null),
            ),
          ),
        );
      }

      const claudePin =
        protocolStart === null
          ? withClaudeSessionId(shapedArgv, crypto.randomUUID())
          : { argv: shapedArgv, providerSessionId: null };
      const memoryShapedArgv = withCodexLogin(
        yield* withClaudeSettings(
          session,
          codexMemoryOn ? claudePin.argv : withCodexMemoryOff(claudePin.argv, { join: false }),
          startAs === null ? null : ownerUserId,
          protocolStart === null,
          startAs?.logins.claude,
        ),
        startAs?.logins.codex,
      );
      // opencode's conversations as they stand before it starts: what it starts afterwards is its
      // own (`opencodeConversationOf`). Read now, before the harness can write a new one.
      const opencodeAtLaunch =
        session.harness === "opencode" && !interactiveShell && protocolStart === null
          ? yield* opencodeLaunchSnapshot(
              session,
              project.storePath,
              null,
              personExecutor && session.ownerUserId !== null
                ? personalPlaceOf(session.ownerUserId)
                : SHARED_PLACE,
            ).pipe(
              warnUnlessInterrupted(
                "session engine: opencode launch snapshot not read",
                sessionId,
                null,
              ),
            )
          : null;
      const personal =
        interactiveShell || plan.role !== "agent"
          ? { mcp: PersonalMcp.none("not an agent"), words: null }
          : yield* personalMcpFor({
              session,
              workspace,
              harness: session.harness,
              person: mcpPersonOf({
                runsAs: startAs === null ? null : ownerUserId,
                holder: ownerUserId,
                sessionOwner: session.ownerUserId,
                onceShared: !neverShared(session),
                terminal: protocolStart === null,
              }),
              as: startAs === null ? null : { accountId: ownerUserId, user: startAs.user },
            }).pipe(timeLaunchStep(sessionId, "mcp-servers"));
      const launchedArgv =
        protocolStart === null
          ? withHarnessBootstrap(session.harness, memoryShapedArgv, {
              captured: capture !== null,
              person: startAs !== null,
              mcp: personal.mcp,
            })
          : withHarnessSetup(session.harness, memoryShapedArgv, {
              captured: capture !== null,
              person: startAs !== null,
              mcp: personal.mcp,
            });
      // The launcher's agent starts after their `install.sh` ends, as it did when the script ran
      // at boot (docs/adr/0016, decision 11), bounded.
      const bootstrapWaited = yield* awaitBootstrap(
        personDelivered?.bootstrap ?? null,
        Effect.succeed(true),
      );
      // A once-shared conversation's agent starts in its conversation home, as its sender (the
      // owner, whose launch this is), in the neutral context (docs/adr/0016, decision 6).
      // A terminal agent of a once-shared session (a takeover) continues it there too, under
      // the same one-live-process take (review of mend#572, P2-3).
      const replacement = yield* history.nativeBinding?.(session.id) ?? Effect.succeed(null);
      const conversation =
        (startAs !== null || replacement !== null) && launchId !== null && !interactiveShell
          ? yield* conversationOf(session, launchId, protocolStart === null)
          : null;
      // Its files reach the home only after the hand-over below, so the hand-over starts fresh.
      const pendingImport =
        interactiveShell || plan.role !== "agent" ? null : yield* undeliveredImportOf(session);
      const inConversation =
        conversation === null || launchId === null
          ? null
          : yield* startInConversation({
              session,
              workspace,
              launchId,
              conversation,
              sender: ownerUserId,
              personEnv: startAs?.env ?? {},
              providerSessionId:
                pendingImport !== null
                  ? null
                  : (protocolResumeId ??
                    (manifest !== null && manifest.harness === session.harness
                      ? manifest.providerSessionId
                      : null)),
              model: protocolStart?.model ?? null,
              stop: null,
            });
      heldFence = inConversation?.fence ?? null;
      const homeArgv =
        conversation === null || inConversation === null
          ? launchedArgv
          : conversationArgv({
              harness: conversation.harness,
              argv:
                protocolStart === null
                  ? withPermissionDefaults(session.harness, claudePin.argv)
                  : shapedArgv,
              resumePath: inConversation.resumePath,
              terminal: protocolStart === null,
              login: inConversation.login,
              mcp: personal.mcp,
            });
      const nativeBootstrap = yield* prepareNativeFork(
        session,
        workspace,
        protocolStart !== null,
        conversation?.owner ?? null,
        inConversation?.resumePath ?? null,
      );
      const importedDelivery =
        nativeBootstrap === undefined && pendingImport !== null
          ? yield* prepareImportedConversation(
              session,
              workspace,
              protocolStart !== null,
              conversation?.owner ?? null,
            )
          : undefined;
      const startedArgv =
        nativeBootstrap === undefined ? homeArgv : nativeBootstrapArgv(homeArgv, nativeBootstrap);
      // After restore, deliveries and conversation-home selection, immediately before the agent.
      if (!interactiveShell)
        yield* appendWorkspaceNote(
          workspace,
          project,
          worktree,
          provisioned.referenceMounts,
          provisioned.extraMounts,
          repositories,
          session.worktreeId,
          startAs === null
            ? null
            : { sessionId, user: startAs.user, env: inConversation?.env ?? startAs.env },
          startAs !== null && imageHasScreen(workspaceImage),
          session.purpose,
        ).pipe(timeLaunchStep(sessionId, "workspace-note"));
      const records = launchRecords[plan.role];
      const processId = SessionProcessId.make(crypto.randomUUID());
      const onScreen = yield* displayOfLaunch(
        sessionId,
        SealantWorkspaceId.make(workspace.id),
        workspaceImage,
        startAs?.user ?? null,
      );
      const pty = yield* refuseIfStoppedDuringLaunch(sessionId).pipe(
        Effect.andThen(
          sealant.openSession(
            workspace.id,
            onScreen === null ? startedArgv : onScreenPath(startedArgv),
            launchOpenOptions({
              pipe: protocolStart !== null,
              person:
                startAs === null
                  ? null
                  : { user: startAs.user, env: inConversation?.env ?? startAs.env },
              resources: resourceEnv,
              env: {
                ...records.processEnv(processId),
                ...(startAs === null ? inConversation?.env : {}),
                ...(onScreen === null ? {} : screenEnvOf(onScreen.display, onScreen.user)),
              },
            }),
          ),
        ),
        // A failure here ends the executor as any before it (`holdUnrecorded`). Co-located: the
        // workspace's id is not on the row yet — reaped, or it burns until the platform TTL.
        // Capture mode: the row names it (`acceptExecutor`), and it drains before it goes. A stop
        // that came first leaves the same executor behind.
        timeLaunchStep(sessionId, "open-process"),
      );
      const sealantRunId = SealantRunId.make(pty.runId);
      const claudeSessionFlag = startedArgv.indexOf("--session-id");
      const protocolProviderSessionId =
        protocolStart !== null && session.harness === "claude" && claudeSessionFlag >= 0
          ? (startedArgv.at(claudeSessionFlag + 1) ?? null)
          : null;
      // The PTY just opened is this launch's until its process row names it. Any end before that
      // — a refusal, a write that died, a shutdown — closes it, and its executor goes after it as
      // after any failed launch (`holdUnrecorded`): nothing else would ever end either.
      const launchedProcess = yield* untilRecorded(
        () =>
          closeProcessPty(SealantWorkspaceId.make(workspace.id), pty.id).pipe(
            Effect.ignore({
              log: "Debug",
              message: "session engine: close process pty failed; skipped",
            }),
          ),
        (recorded) =>
          Effect.gen(function* () {
            if (records.recordsRun) {
              // Refused in words only over a run of the session still live, which the gates
              // above rule out.
              yield* createSessionRun({
                sessionId,
                harness: session.harness,
                sealantRunId,
                sealantWorkspaceId: SealantWorkspaceId.make(workspace.id),
                sealantSessionId: pty.id,
                ...environmentManifest,
              });
            }
            yield* sessionLaunchRecords.setSealantIds(
              sessionId,
              records.recordsRun ? sealantRunId : null,
              SealantWorkspaceId.make(workspace.id),
            );
            if (capture === null) {
              yield* sessionExecutors.recordAcceptedWorkspace(
                sessionId,
                SealantWorkspaceId.make(workspace.id),
                executorStartedAt,
                launchId ?? standbyLaunchIdOf(sessionId),
              );
              workspaceRecorded = true;
            } else yield* sessionLaunchRecords.setExecutorStartedAt(sessionId, executorStartedAt);
            yield* sessionLaunchRecords.setSealantSessionId(sessionId, pty.id);
            // The skeleton is consumed: the session row now owns the workspace,
            // worktree, and socket, and the pool entry has nothing left to say.
            if (adopted !== null) {
              yield* hotWorkspaces.remove(sessionId);
            }
            // The plural record: the agent is one process in this workspace, not
            // its owner. The singular pointer above is a compatibility mirror of
            // this row's PTY id while list readers migrate to `currentAgent`.
            return yield* recorded.record(
              processes
                .create(
                  records.process({
                    id: processId,
                    sessionId,
                    sealantWorkspaceId: SealantWorkspaceId.make(workspace.id),
                    sealantSessionId: pty.id,
                    sealantRunId,
                    launchCorrelationId: correlationId,
                    kind: protocolStart === null ? "agent-pty" : "agent-protocol",
                    harness: interactiveShell ? "shell" : session.harness,
                    providerSessionId: interactiveShell
                      ? null
                      : (nativeImport?.providerSessionId ??
                        (manifest !== null && manifest.harness === session.harness
                          ? manifest.providerSessionId
                          : (protocolProviderSessionId ?? protocolResumeId)) ??
                        claudePin.providerSessionId),
                    protocolOptions:
                      protocolStart === null
                        ? null
                        : {
                            model: protocolStart.model ?? null,
                            effort: protocolStart.effort ?? null,
                            permissionMode: protocolStart.permissionMode ?? "bypass",
                          },
                    label: session.harness,
                    argv: shapedArgv,
                    // The person a process runs as is recorded on it (docs/adr/0016, decision 1).
                    runsAs: inConversation?.runsAs ?? (startAs === null ? null : ownerUserId),
                  }),
                )
                .pipe(
                  // Recorded: the row names the executor and the process, and holds the take; the
                  // launch's exit handler has nothing of them left to end. Cleared as the write
                  // lands, so no interruption between the two runs it.
                  Effect.onExit((exit) =>
                    Effect.sync(() => {
                      if (Exit.isSuccess(exit)) unrecorded.cleanup = null;
                    }),
                  ),
                ),
            );
          }),
      );
      // The session runs this way from here on (SLNT-1235): its agent has started.
      const startedMode = launchModeOf(plan);
      if (startedMode !== null) yield* sessionLaunchRecords.setMode(sessionId, startedMode);
      if (inConversation !== null && inConversation.fence !== null) {
        // An agent its close did not end still runs: nothing settles while it does
        // (`endBrokenStart`), and its watcher settles the session when it ends.
        let stillRunning = false;
        yield* bindConversationProcess(launchedProcess, inConversation.fence).pipe(
          onFailureOrDefect((cause) =>
            endBrokenStart(
              launchedProcess,
              pty.id,
              // Refused: another start took this conversation. A bind that died is a failed
              // launch.
              Option.isSome(Cause.findErrorOption(cause))
                ? {
                    how: "stopped",
                    exitCode: null,
                    outcome: "stopped",
                    summary: "another start took this conversation",
                  }
                : {
                    how: "exited",
                    exitCode: null,
                    outcome: "failed",
                    summary: `launch failed: ${failureWords(cause)}`,
                  },
              () => Effect.void,
            ).pipe(
              Effect.tap((ended) =>
                Effect.sync(() => {
                  stillRunning = !ended;
                }),
              ),
              Effect.ignore({
                log: "Warn",
                message: "session engine: end broken start failed; skipped",
              }),
            ),
          ),
          Effect.tapCause((cause) =>
            stillRunning || Cause.hasInterruptsOnly(cause) || stoppedDuringLaunch(sessionId)
              ? Effect.void
              : settleSession(sessionId, "failed", launchEndWords(Cause.squash(cause))).pipe(
                  Effect.ignore({
                    log: "Warn",
                    message: "session engine: settle session failed; skipped",
                  }),
                ),
          ),
        );
      }
      if (opencodeAtLaunch !== null) {
        yield* writeOpencodeLaunchSnapshot(
          processStatePathOf(project.storePath, sessionId, launchedProcess.id),
          opencodeAtLaunch,
        ).pipe(
          Effect.catch((error) =>
            Effect.logWarning("session engine: opencode launch snapshot not kept").pipe(
              Effect.annotateLogs({ sessionId, error: String(error) }),
            ),
          ),
        );
      }
      if (protocolStart !== null) {
        yield* protocolHost
          .attach({
            process: launchedProcess,
            pipe: protocolPipeOf(sealant, launchedProcess.sealantWorkspaceId, pty.id),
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
                    conversations.cancelOpenForProcess(launchedProcess.id),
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
      if (setupSkippedFrom !== null) {
        yield* noteLaunchWords(sessionId, setupSkippedWords(setupSkippedFrom));
      }
      // Why this workspace takes one person, when it was not just the flag (docs/adr/0016). An
      // image still being checked says nothing: that is the start's own business.
      const layoutWords =
        layoutFallback ?? (launchLayout.layout === "shared" ? launchLayout.reason : null);
      if (layoutWords !== null && layoutWords !== UNKNOWN_IMAGE_REASON) {
        yield* noteLaunchWords(sessionId, layoutWords).pipe(
          Effect.ignore({
            log: "Warn",
            message: "session engine: note launch words failed; skipped",
          }),
        );
      }
      // Remote-SSH runs as root while the agent runs as the person: said, whatever the reason.
      if (executorLayout === "person" && launched.remoteSsh !== "owner") {
        yield* noteLaunchWords(sessionId, remoteSshRootWords(launched.remoteSsh)).pipe(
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
          yield* protocolHost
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

    const launch = (sessionId: SessionId, argv: ReadonlyArray<string>) =>
      launchInternal(sessionId, agentLaunch(argv));

    return FreshLaunches.of({ launchInternal, launchInternalBody, launch });
  });
  static readonly layerNoDeps: Layer.Layer<
    FreshLaunches,
    never,
    | RetainedLaunches
    | LaunchSupervision
    | LaunchHooksLink
    | ExecutorCreates
    | SealantClient
    | ResourceRuntime
    | WorkspaceCaller
    | CaptureDrainPolicy
    | WorkspaceHostUserNamespaces
    | ProtocolHost
    | HotWorkspacesRepo
    | SessionSocketHost
    | WorktreesRepo
    | RemovalFencesRepo
    | ImportedConversationsRepo
    | PersonLayoutPlatform
    | SessionPrincipals
    | SessionWords
    | WorkspaceLookups
    | ExecutorEndWrites
    | LaunchRegistry
    | CaptureLaunchSetup
    | SessionGates
    | WorktreeLeases
    | DrainRegistry
    | ExecutorLayouts
    | SessionRunWrites
    | CaptureHarvests
    | CapturedHomes
    | ExecutorWiring
    | PersonDeliveries
    | PersonHomeDeliveries
    | PersonDotfiles
    | DotfilesBootstraps
    | LinkedProjects
    | WorkspaceCreates
    | LaunchSteps
    | ExecutorPrep
    | WorkspaceFiles
    | SecretFilesDelivery
    | SkillsDelivery
    | AgentMemoryDelivery
    | ConversationCarries
    | SessionRepositoryLinks
    | ConversationStarts
    | NativeHistories
    | PersonalMcpDelivery
    | Standbys
    | ProcessExits
    | ProcessWatch
    | SessionReconciles
    | AgentEnds
    | SharedConversationsRepo
    | SessionHistoryRepo
    | SessionCaptureDrainsRepo
    | SessionExecutorsRepo
    | SessionLaunchRecordsRepo
    | SessionsRepo
    | ConversationDispatchRepo
    | ProjectsRepo
    | SessionProcessesRepo
  > = Layer.effect(this, this.make);
  static readonly layer: Layer.Layer<
    FreshLaunches,
    never,
    | SealantClient
    | ResourceRuntime
    | WorkspaceCaller
    | CaptureDrainPolicy
    | WorkspaceHostUserNamespaces
    | ProtocolHost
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
  > = memoizedLayer(() =>
    this.layerNoDeps.pipe(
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
