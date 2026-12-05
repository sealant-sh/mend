import type {
  OrganizationSettingsRepo,
  SessionChannelTokensRepo,
  HotWorkspacesRepo,
  UserAgentLoginsRepo,
  AgentMemoryRepo,
  SetupRunsRepo,
  WorktreesRepo,
  UserGitAuthorRepo,
  McpServersRepo,
  SessionRunsRepo,
  SessionPagesRepo,
  WorktreeChangesRepo,
  RemovalFencesRepo,
  SessionHistoryRepo,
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
  NewSessionControlEvent,
  ProjectNotFoundError,
} from "@mend/db";
import {
  type SetupRunAgain,
  SessionControlEventsRepo,
  type SessionNotFoundError,
  CheckpointsRepo,
  ProjectServiceRecipesRepo,
  SessionsRepo,
  ServicesRepo,
  SessionProcessesRepo,
  ServiceForwardsRepo,
  ServiceObservationsRepo,
  HarnessLayoutsRepo,
  PreviewsRepo,
  AgentConversationRepo,
  ProjectsRepo,
  OrganizationsRepo,
  DopplerRepo,
  type EventPublisher,
} from "@mend/db";
import {
  type SessionId,
  type ServiceId,
  SealantWorkspaceId,
  type ServiceForwardId,
  type SessionProcessId,
  type ProjectId,
} from "@mend/domain";
import {
  type AgentTurn,
  type Session,
  type ServiceBrowserScheme,
  type ServiceDeclarationSource,
  type Service,
  DEFAULT_SERVICE_LAUNCH,
  type SessionProcess,
  AGENT_PROCESS_KINDS,
  type ServiceDependency,
  serviceDependenciesOf,
  type ServiceStopCause,
  previewControlDecider,
  type SetupDeclaration,
  serviceRunsAs,
  ServiceStartProgress,
  resourceTablesSection,
  recipeRefusalLine,
  isLiveProcess,
  terminalHoldOf,
  messageWithRestoreNotes,
  dopplerTokenIssue,
  dopplerSelectionIssue,
  canTypeInTerminal,
  type ServiceView,
  type SessionProcessKind,
  type ServiceDeclarations,
  type CheckpointRestore,
  type SessionControlEvent,
  type ServiceRecipe,
} from "@mend/domain/workbench";
import type { NetworkConfig, WindowLimiter } from "@mend/network";
import { makeWindowLimiter } from "@mend/network";
import type { PersonLayoutPlatform, WorkspaceRef } from "@mend/sealant";
import { SealantPlatformError, forkSealantBackground, SealantClient } from "@mend/sealant";
import type {
  DeploymentConfig,
  SourcePolicy,
  MendKeys,
  AgentBridge,
  DotfilesStore,
} from "@mend/store";
import { SecretCipher } from "@mend/store";
import {
  Effect,
  Option,
  Cause,
  Deferred,
  Exit,
  Schema,
  Redacted,
  Duration,
  Schedule,
  Clock,
  Context,
  Layer,
  Scope,
} from "effect";

import type { AccessPolicyStore } from "../access-policy.ts";
import type { CaptureRuntime, CaptureDrainPolicy } from "../capture-runtime.ts";
import { CHANNEL_OWNER_RUNS } from "../channel-identity.ts";
import type { DotfilesCloner } from "../dotfiles.ts";
import { portTarget, forwardStartupAction, ForwardAdapter } from "../forward.ts";
import type { HarnessLayoutConfig } from "../harness-layout-steps.ts";
import { processUserOf } from "../harness-layout.ts";
import { HARNESS_HOME_MOUNT_PATH } from "../harness-state.ts";
import { backfillFromNative } from "../native-backfill.ts";
import { personPlacesOf } from "../person-deliveries.ts";
import type { ProtocolHost } from "../protocol-host.ts";
import { planRecipeStart, type PlannedRecipe, type PlanSetup } from "../recipe-plan.ts";
import {
  readMendToml,
  EMPTY_MEND_TOML,
  resolveDeclarations,
  type MendTomlFile,
  mendTomlName,
  MEND_TOML,
  type RecipeFileError,
} from "../recipes.ts";
import type { ResourceRuntime } from "../resources/runtime.ts";
import type { ResourceStatusReads } from "../resources/status-reads.ts";
import { ServiceBindError, validateServiceBindAddresses, ServiceHost } from "../service-host.ts";
import {
  type LaunchSpec,
  TCP_READY,
  type ReadyVerdict,
  readyCheckOf,
  checkReady,
  type DependencyAddress,
  PreviewUrls,
  type ReadyCheck,
} from "../service-launch.ts";
import { SessionRepository } from "../session-repository.ts";
import { type AgentHookOutcome } from "../session-socket.ts";
import { SetupNotRun } from "../setup-run.ts";
import { WorkspaceCaller } from "../workspace-caller.ts";
import type { WorktreeReads } from "../worktree-reads.ts";
import { workspaceMissing } from "./capture.ts";
import { DrainRegistry } from "./capture/drain-registry.ts";
import { ExecutorIdentity } from "./capture/executor-identity.ts";
import { SessionGates } from "./capture/session-gates.ts";
import { ConversationState } from "./conversation-state.ts";
import { LegacyBenchReadOnlyError, ServiceStartError, SessionNotLiveError } from "./errors.ts";
import { type AcceptedStart } from "./executors.ts";
import { ExecutorLayouts } from "./executors/layouts.ts";
import { ServiceLifecycles } from "./executors/service-lifecycles.ts";
import { Transcripts } from "./executors/transcripts.ts";
import { ExecutorWiring } from "./executors/wiring.ts";
import { SessionPrincipals } from "./principals.ts";
import { WorkspaceProvisioning } from "./provisioning.ts";
import { type EngineRefusal } from "./refusals.ts";
import { SessionScopeRegistry } from "./session-scope-registry.ts";
import { SessionWords } from "./session-words.ts";
import { failureWords, onFailureOrDefect } from "./unrecorded.ts";

/**
 * Every report that changes nothing spends from this bound instead. It is read only once a report
 * is known to change nothing, so it can never refuse a change, and refusing a no-op loses nothing.
 */
const AGENT_HOOK_NO_OPS_PER_MINUTE = 600;

/**
 * Between the words pasted into a terminal and the Enter that sends them: a TUI reads an Enter that
 * comes right after text as more of the paste (Codex's TUI did, at 0.160), so it waits a moment.
 */
const TERMINAL_ENTER_AFTER = Duration.millis(500);

/**
 * The owner's words as a bracketed paste (SLNT-1235): one block the TUI takes as typed text, never
 * as keys. An escape inside could end the paste early, so none is kept.
 */
const terminalPaste = (words: string): string =>
  `\x1b[200~${words.replaceAll("\x1b", "")}\x1b[201~`;

export type StartOutcome =
  | { readonly _tag: "Ready" }
  /** Still running, and its `ready` rule never held within its timeout. */
  | { readonly _tag: "NotReady"; readonly reason: string }
  /** Stopped or replaced before it answered. */
  | { readonly _tag: "Ended" };

export type PlanFailure =
  | SessionNotFoundError
  | SessionNotLiveError
  | LegacyBenchReadOnlyError
  | SealantPlatformError
  | EngineRefusal
  | ServiceBindError
  | ServiceStartError;

export type PlanRefusal = "stopped" | "taken" | "claim-lost";

/**
 * Who follows an automatic start (a preview preparation): it hears each change of the plan's
 * progress and admits the Service's attempt, under the lifecycle permit, just before it begins.
 */
export interface PlanFollower {
  readonly progress: (progress: ServiceStartProgress) => Effect.Effect<void>;
  readonly admit: Effect.Effect<PlanRefusal | null>;
}

export interface PlanEnd {
  readonly view: ServiceView;
  readonly outcome: StartOutcome;
}

/** A recipe start's plan: it runs to its end or a Stop, whatever happens to its request. */
export interface ServicePlan {
  readonly sessionId: SessionId;
  readonly names: ReadonlySet<string>;
  progress: ServiceStartProgress;
  /** A Stop of one of its Services, or of all the session's: it starts nothing more. */
  stopped: boolean;
  readonly stopping: Deferred.Deferred<void>;
  target: ServiceId | null;
  readonly done: Deferred.Deferred<PlanEnd, PlanFailure>;
  /** Whether its Service would get a preview. */
  readonly previewable: boolean;
  /** The caller following it now; a caller that joins the plan by its start id takes over. */
  follower: PlanFollower | null;
  refused: PlanRefusal | null;
}

export const progressTo = (plan: ServicePlan, progress: ServiceStartProgress) =>
  Effect.suspend(() => {
    plan.progress = progress;
    return plan.follower === null ? Effect.void : plan.follower.progress(progress);
  });

/**
 * The mark that keys a refusal's words to one process, by id: a rename does not strand them, and
 * after a restart they mark exactly that process as refused, never a healthy sibling or a later
 * process that took its label (reviews 4 and 5 of mend#558).
 */
const refusalMark = (processId: string) => `(${processId.slice(0, 8)}) could not be stopped`;

const PROCESS_NOUNS: Readonly<Record<SessionProcessKind, string>> = {
  shell: "shell",
  "agent-pty": "agent",
  "agent-protocol": "agent",
  "agent-external": "agent",
  service: "Service",
  screen: "screen",
};

/** What the session line says for one process the platform would not close. */
const notStoppedWords = (process: Pick<SessionProcess, "id" | "kind" | "label">) => {
  const kind = PROCESS_NOUNS[process.kind];
  const named = process.label === null ? kind : `${kind} "${process.label}"`;
  return `the ${named} ${refusalMark(process.id)} · the platform did not close it · stop again`;
};

/** The words a refusal of `processId` left on `summary`, whatever the label was then; null if none. */
export const refusalWordsIn = (summary: string | null, processId: string): string | null => {
  if (summary === null) return null;
  const at = summary.indexOf(refusalMark(processId));
  if (at < 0) return null;
  const tail = " · stop again";
  const end = summary.indexOf(tail, at);
  if (end < 0) return null;
  const before = summary.lastIndexOf(" · the ", at);
  const start = before < 0 ? 0 : before + 3;
  return summary.slice(start, end + tail.length);
};

/** A PTY close that failed is tried again twice, a little later each time. */
const PTY_CLOSE_RETRY = Schedule.max([Schedule.exponential("250 millis"), Schedule.recurs(2)]);

/** Hidden shell sessions created by the retired desktop bench path. */
export const isLegacyBench = (session: Session): boolean =>
  session.harness === "shell" && session.label === "bench";

const setupErrorOf = (error: { readonly _tag: string; readonly message: string }) =>
  error instanceof ServiceStartError
    ? error
    : new ServiceStartError({
        message:
          error._tag === "SessionNotLiveError"
            ? "This session has no live workspace, so setup cannot run. Resume it, then run the recipe."
            : error instanceof SetupNotRun
              ? error.message
              : `setup did not run · ${error.message}`,
        ...(error instanceof SetupNotRun && error.failed !== undefined
          ? { setupFailed: error.failed }
          : {}),
      });

/** What the service yields itself, its sibling services included. */
type WorkspaceServicesRequirementsNoDeps =
  | SessionScopeRegistry
  | SealantClient
  | WorkspaceCaller
  | AgentConversationRepo
  | PreviewUrls
  | SessionsRepo
  | DopplerRepo
  | SessionProcessesRepo
  | ServicesRepo
  | ServiceForwardsRepo
  | ServiceObservationsRepo
  | PreviewsRepo
  | ServiceHost
  | ForwardAdapter
  | ProjectsRepo
  | CheckpointsRepo
  | OrganizationsRepo
  | SecretCipher
  | ProjectServiceRecipesRepo
  | SessionRepository
  | HarnessLayoutsRepo
  | SessionPrincipals
  | SessionWords
  | ExecutorIdentity
  | DrainRegistry
  | SessionGates
  | ExecutorWiring
  | ServiceLifecycles
  | ExecutorLayouts
  | Transcripts
  | WorkspaceProvisioning
  | ConversationState;
/** The infrastructure the composition root provides. */
type WorkspaceServicesRequirements =
  | EventPublisher
  | SessionScopeRegistry
  | SealantClient
  | WorkspaceCaller
  | AgentConversationRepo
  | PreviewUrls
  | SessionsRepo
  | DopplerRepo
  | SessionProcessesRepo
  | ServicesRepo
  | ServiceForwardsRepo
  | ServiceObservationsRepo
  | PreviewsRepo
  | ServiceHost
  | ForwardAdapter
  | ProjectsRepo
  | CheckpointsRepo
  | OrganizationsRepo
  | SecretCipher
  | ProjectServiceRecipesRepo
  | SessionRepository
  | HarnessLayoutsRepo
  | DeploymentConfig
  | OrganizationSettingsRepo
  | CaptureRuntime
  | NetworkConfig
  | ResourceRuntime
  | CaptureDrainPolicy
  | SessionChannelTokensRepo
  | HotWorkspacesRepo
  | UserAgentLoginsRepo
  | AgentMemoryRepo
  | SetupRunsRepo
  | WorktreesRepo
  | UserGitAuthorRepo
  | McpServersRepo
  | SessionRunsRepo
  | SessionPagesRepo
  | WorktreeChangesRepo
  | WorktreeReads
  | RemovalFencesRepo
  | SessionHistoryRepo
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
  | ProtocolHost;
const build = Effect.gen(function* () {
  // Capture the layer's clock for synchronous protocol callbacks as well as engine effects.
  // Epoch milliseconds remain comparable with persisted records and platform timestamps.
  const clock = yield* Clock.Clock;

  const scope = yield* Effect.scope;

  // Each session's live state, locks and background fibers in this process.
  const sessionScopes = yield* SessionScopeRegistry;

  const sealant = yield* SealantClient;

  // Whose platform identity a call about a workspace runs as (`workspace-caller.ts`): the
  // engine tells it when a creator is recorded, and asks it before restoring a process.
  const workspaceCaller = yield* WorkspaceCaller;

  const conversations = yield* AgentConversationRepo;

  const previewUrls = yield* PreviewUrls;

  const sessions = yield* SessionsRepo;

  const doppler = yield* DopplerRepo;

  const processes = yield* SessionProcessesRepo;

  const services = yield* ServicesRepo;

  const serviceForwards = yield* ServiceForwardsRepo;

  const serviceObservations = yield* ServiceObservationsRepo;

  const previews = yield* PreviewsRepo;

  const serviceHost = yield* ServiceHost;

  const forwardAdapter = yield* ForwardAdapter;

  const projects = yield* ProjectsRepo;

  const checkpoints = yield* CheckpointsRepo;

  const organizations = yield* OrganizationsRepo;

  const secretCipher = yield* SecretCipher;

  const projectRecipes = yield* ProjectServiceRecipesRepo;

  const sessionRepo = yield* SessionRepository;

  // Per-person harness homes (docs/adr/0016), `MEND_HARNESS_LAYOUT=person` unless the operator
  // opts out: with `MEND_HARNESS_LAYOUT=shared` and no worktree recorded `person`, a launch
  // reads one row here and runs as before.
  const harnessLayouts = yield* HarnessLayoutsRepo;
  const { capture, owned } = yield* SessionPrincipals;
  const { resourceEnvOf, launchLoginOfWorkspace } = yield* SessionWords;
  const { executorLaunchIdOf } = yield* ExecutorIdentity;
  const { enterJoin, leaveJoin } = yield* DrainRegistry;
  const { stopTailsSettled } = yield* SessionGates;
  const { renewWorkspaceLease, setupRunner } = yield* ExecutorWiring;
  const { withServiceLifecycle, readServiceView } = yield* ServiceLifecycles;
  const { layoutSteps, conversationSteps, retirementRefusalFor } = yield* ExecutorLayouts;
  const { liveTranscriptOf } = yield* Transcripts;
  const {
    workspaceForSupportingProcess,
    readWorkspaceMendToml,
    peopleLiveIn,
    scrubOpencodeAs,
    startAsPerson,
  } = yield* WorkspaceProvisioning;
  const { serviceIsLive } = yield* ConversationState;

  /** The restores whose note rides on this person's turn. */
  const restoreNotesOf = (turn: AgentTurn) =>
    turn.author === null || turn.origin !== "request"
      ? Effect.succeed([])
      : checkpoints.takeRestoreNotes(turn.sessionId, turn.id);

  /**
   * The copy of a session's worktree Mend reads: beside this process when the deployment
   * co-locates it, else the session's live workspace, the only copy capture mode has that
   * includes the agent's latest edit. No live workspace there is a `SessionNotLiveError`.
   */
  const worktreeCopyOf = Effect.fnUntraced(function* (session: Session) {
    const mount = yield* sessionRepo.worktreeMount(session.projectId, session.worktree);
    if (mount !== undefined) return { _tag: "Host", path: mount } as const;
    return {
      _tag: "Workspace",
      workspace: yield* workspaceForSupportingProcess(session),
    } as const;
  });

  const mendTomlOf = Effect.fnUntraced(function* (session: Session) {
    const copy = yield* worktreeCopyOf(session);
    return copy._tag === "Host"
      ? yield* readMendToml(copy.path)
      : yield* readWorkspaceMendToml(copy.workspace);
  });

  const declarationsOf = Effect.fnUntraced(function* (session: Session) {
    const file = yield* mendTomlOf(session).pipe(
      Effect.catchTag("SessionNotLiveError", () => Effect.succeed(EMPTY_MEND_TOML)),
    );
    return resolveDeclarations(file, yield* projectRecipes.listForProject(session.projectId));
  });

  const listServiceRecipes = (sessionId: SessionId) =>
    Effect.map(
      Effect.flatMap(sessions.byId(sessionId), declarationsOf),
      (declared) => declared.recipes,
    );

  const getOrCreateService = Effect.fnUntraced(function* (
    sessionId: SessionId,
    name: string,
    workspacePort: number,
    transport: "tcp" | "udp",
    browserScheme: ServiceBrowserScheme,
    declarationSource: ServiceDeclarationSource,
    placement: Pick<LaunchSpec, "host" | "address"> = { host: "rewrite", address: "loopback" },
  ) {
    if (transport === "udp" && browserScheme !== null) {
      return yield* new ServiceBindError({
        message: "UDP Services cannot declare an HTTP or HTTPS browser scheme.",
      });
    }
    const bindAddresses = yield* serviceHost.bindAddresses();
    const existing = yield* services.byName(sessionId, name);
    if (existing !== null) {
      const attempt =
        existing.currentAttemptId === null
          ? null
          : yield* processes.byId(existing.currentAttemptId);
      const forward =
        existing.currentForwardId === null
          ? null
          : yield* serviceForwards.byId(existing.currentForwardId);
      if (
        (attempt !== null && attempt.exitedAt === null) ||
        (forward !== null && (forward.state === "binding" || forward.state === "bound"))
      ) {
        return yield* new ServiceBindError({
          message: `A live Service named "${name}" already exists in this session — stop it or pick another name.`,
        });
      }
      if (
        existing.workspacePort === workspacePort &&
        existing.transport === transport &&
        existing.browserScheme === browserScheme &&
        existing.hostPolicy === placement.host &&
        existing.address === placement.address &&
        existing.bindAddresses !== null &&
        existing.bindAddresses.length === bindAddresses.length &&
        existing.bindAddresses.every((address, index) => address === bindAddresses[index])
      ) {
        return existing;
      }
    }
    return yield* services.create({
      sessionId,
      name,
      declarationSource,
      workspacePort,
      transport,
      browserScheme,
      bindAddresses,
      hostPolicy: placement.host,
      address: placement.address,
    });
  });

  const bindServiceForward = Effect.fnUntraced(function* (
    serviceId: ServiceId,
    workspaceId: SealantWorkspaceId,
    workspacePort: number,
    protocol: "tcp" | "udp",
  ) {
    const service = yield* services.byId(serviceId);
    if (service === null) return yield* Effect.die(new Error(`Service ${serviceId} disappeared`));
    const previous =
      service.currentForwardId === null
        ? null
        : yield* serviceForwards.byId(service.currentForwardId);
    // The row's snapshot keeps URLs stable, but operator policy can move under it — a
    // Pod gets a new IP on every replacement. A snapshot that no longer validates
    // re-resolves from the CURRENT policy instead of failing the restart.
    const recorded = service.bindAddresses ?? previous?.boundAddresses ?? null;
    const bindAddresses =
      recorded !== null && validateServiceBindAddresses(recorded).ok
        ? recorded
        : yield* serviceHost.bindAddresses();
    const forward = yield* serviceForwards.createAndSelect({
      serviceId,
      sealantWorkspaceId: workspaceId,
      preferredHostPort: previous?.hostPort ?? service.preferredHostPort,
      supersedesForwardId: previous?.id ?? null,
    });
    yield* renewWorkspaceLease(service.sessionId, workspaceId);
    // Captured for the host's detached work (probe timer, connection dials): those run
    // outside any request context and must still act as the session owner.
    const ownerSession = yield* sessions.byId(service.sessionId).pipe(Effect.option);
    const ready =
      protocol === "tcp"
        ? (yield* attemptReadyOf(service, service.currentAttemptId)).check
        : TCP_READY;
    const binding = yield* serviceHost
      .start({
        serviceId,
        forwardId: forward.id,
        workspaceId,
        workspacePort,
        protocol,
        bindAddresses,
        ready,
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
              Effect.andThen(services.compareAndSetCurrentForward(serviceId, forward.id, null)),
            ),
        ),
      );
    yield* serviceForwards.markBound(forward.id, binding.hostPort, binding.boundAddresses);
    return forward.id;
  });

  const recordObservation = Effect.fnUntraced(function* (
    serviceId: ServiceId,
    forwardId: ServiceForwardId,
    verdict: ReadyVerdict,
  ) {
    yield* serviceObservations.record({
      serviceId,
      forwardId,
      state: verdict._tag === "Ready" ? "reachable" : "unreachable",
      source: "probe",
      error: verdict._tag === "Ready" ? null : verdict.reason,
      httpStatus: verdict._tag === "Ready" ? verdict.httpStatus : null,
    });
  });

  /** An attempt's check, as written: `reachedAt` when it answered, and the forward's view. */
  const recordReadiness = Effect.fnUntraced(function* (
    serviceId: ServiceId,
    attemptId: SessionProcessId,
    forwardId: ServiceForwardId | null,
    verdict: ReadyVerdict,
  ) {
    if (verdict._tag === "Ready") yield* processes.markReached(attemptId);
    if (forwardId !== null) yield* recordObservation(serviceId, forwardId, verdict);
  });

  /**
   * How `attemptId` of `service` counts as up, from what its row recorded at launch: an
   * attempt from before 0143, or none, is a TCP accept within the default timeout.
   */
  const attemptReadyOf = Effect.fnUntraced(function* (
    service: Service,
    attemptId: SessionProcessId | null,
  ) {
    const ready =
      (attemptId === null ? null : yield* processes.launchOf(attemptId))?.ready ??
      DEFAULT_SERVICE_LAUNCH.ready;
    const previewUrl =
      ready._tag === "Http" && service.hostPolicy === "preserve"
        ? yield* sessions.byId(service.sessionId).pipe(
            Effect.flatMap((session) => previewUrls.of(session.worktreeId, service.name)),
            Effect.orElseSucceed(() => null),
          )
        : null;
    return { timeoutMs: ready.timeoutMs, check: readyCheckOf(ready, service, previewUrl) };
  });

  /** An adoption's first half, under the permit: the Service row and its forward. */
  const beginAdoption = Effect.fnUntraced(function* (
    sessionId: SessionId,
    workspacePort: number,
    name: string | null,
    protocol: "tcp" | "udp",
    browserScheme: ServiceBrowserScheme,
    declarationSource: ServiceDeclarationSource,
    placement: Pick<LaunchSpec, "host" | "address">,
  ) {
    const session = yield* sessions.byId(sessionId);
    if (isLegacyBench(session)) {
      return yield* new LegacyBenchReadOnlyError({ sessionId });
    }
    const workspace = yield* workspaceForSupportingProcess(session);
    const workspaceId = SealantWorkspaceId.make(workspace.id);
    const label = name ?? `port-${workspacePort}`;
    const service = yield* getOrCreateService(
      sessionId,
      label,
      workspacePort,
      protocol,
      browserScheme,
      declarationSource,
      placement,
    );
    const forwardId = yield* bindServiceForward(service.id, workspaceId, workspacePort, protocol);
    return { service, workspaceId, forwardId };
  });

  /** `mend service add`: adopt a port and look at it once. */
  const addService = (
    sessionId: SessionId,
    workspacePort: number,
    name: string | null,
    protocol: "tcp" | "udp" = "tcp",
    browserScheme: ServiceBrowserScheme = null,
    declarationSource: ServiceDeclarationSource = "explicit-adopt",
  ) =>
    withServiceLifecycle(
      Effect.gen(function* () {
        const { service, workspaceId, forwardId } = yield* beginAdoption(
          sessionId,
          workspacePort,
          name,
          protocol,
          browserScheme,
          declarationSource,
          { host: "rewrite", address: "loopback" },
        );
        if (protocol === "tcp") {
          yield* recordObservation(
            service.id,
            forwardId,
            yield* checkReady(forwardAdapter, portTarget(workspaceId, workspacePort), TCP_READY),
          );
        }
        return yield* readServiceView(service.id);
      }),
    );

  /**
   * An adopted port's wait, outside the permit: its TCP accept, looked for until `timeoutMs`
   * has passed or a refusal says waiting cannot help.
   */
  const awaitAdoptedPort = (
    workspaceId: SealantWorkspaceId,
    workspacePort: number,
    timeoutMs: number,
  ): Effect.Effect<ReadyVerdict> =>
    Effect.gen(function* () {
      const deadline = clock.currentTimeMillisUnsafe() + timeoutMs;
      for (;;) {
        const verdict = yield* checkReady(
          forwardAdapter,
          portTarget(workspaceId, workspacePort),
          TCP_READY,
          Math.max(1, deadline - clock.currentTimeMillisUnsafe()),
        );
        if (
          verdict._tag === "Ready" ||
          (verdict.issue !== null && forwardStartupAction(verdict.issue) === "stop") ||
          clock.currentTimeMillisUnsafe() >= deadline
        ) {
          return verdict;
        }
        yield* Effect.sleep("500 millis");
      }
    });

  /** Processes whose close the platform refused, still recorded live (`notStopped`). */
  const closeFailed = new Map<SessionProcessId, string>();

  /**
   * Close a process PTY; the daemon reaps its foreground process group. True once it is closed,
   * or the platform says it (or its workspace) is gone. The lookup and the close run as the
   * workspace's creator whoever asks (`WorkspaceCaller.observe`), so a person who lost access
   * still has their processes ended. A close that keeps failing is tried again, then answers
   * false and is logged: the caller never records such a process as stopped (mend#558 review,
   * P1-1), and the next stop tries again. Meanwhile the process holds the workspace (in use,
   * a capture hold, project removal waits), as a running one should. It cannot stick for
   * good: sealant settles a close on a stopped runtime, or of a session its daemon no longer has,
   * as done; only a runtime that is ready with a daemon it cannot reach keeps refusing.
   */
  const closeProcessPty = (
    workspaceId: SealantWorkspaceId,
    ptyId: string,
  ): Effect.Effect<boolean> =>
    Effect.gen(function* () {
      // A 404 says "gone" only when the call was made as someone who could see it: the
      // recorded creator, or anyone outside capture mode, where a session's workspace is its
      // own. With no creator recorded it says nothing (review 2 of mend#558, P3-4).
      const goneMeansClosed =
        capture === null || (yield* workspaceCaller.creatorOf(workspaceId)) !== null;
      return yield* closePty(workspaceId, ptyId, goneMeansClosed);
    });

  const closePty = (
    workspaceId: SealantWorkspaceId,
    ptyId: string,
    goneMeansClosed: boolean,
  ): Effect.Effect<boolean> =>
    sealant.closeSession(workspaceId, ptyId).pipe(
      Effect.as(true),
      Effect.catchIf(
        (error) => goneMeansClosed && workspaceMissing(error),
        () => Effect.succeed(true),
      ),
      Effect.retry(PTY_CLOSE_RETRY),
      Effect.catch((error) =>
        Effect.logWarning("session engine: a process could not be stopped").pipe(
          Effect.annotateLogs({ workspaceId, ptyId, code: error.code, message: error.message }),
          Effect.as(false),
        ),
      ),
    );

  /** A process a stop could not end stays live, and the session line says so. */
  /**
   * A process a stop could not end stays live, and the session line says so. While it is in
   * here, no settle-path cleanup records it ended either (`stopWorkspaceQuietly`).
   */
  const notStopped = Effect.fnUntraced(function* (process: SessionProcess) {
    const words = closeFailed.get(process.id) ?? notStoppedWords(process);
    closeFailed.set(process.id, words);
    const session = yield* sessions
      .byId(process.sessionId)
      .pipe(Effect.catchTag("SessionNotFoundError", () => Effect.succeed(null)));
    if (session === null) return;
    if ((session.summary ?? "").includes(words)) return;
    yield* sessions.setSummary(
      process.sessionId,
      session.summary === null ? words : `${session.summary} · ${words}`,
    );
  });

  /**
   * A process whose close failed earlier was closed after all: its words come off the line once
   * no other process of its kind in the session is still waiting (review 2 of mend#558, P3-1).
   */
  const stoppedAfterAll = Effect.fnUntraced(function* (process: SessionProcess) {
    // Nothing was refused (the set is restored from the session line at boot): no read at all
    // on an ordinary end (review 4 of mend#558, P3-2).
    if (!closeFailed.delete(process.id)) return;
    const session = yield* sessions
      .byId(process.sessionId)
      .pipe(Effect.catchTag("SessionNotFoundError", () => Effect.succeed(null)));
    const summary = session?.summary ?? null;
    // The words as the refusal wrote them, found by the process's id: a rename since changes
    // nothing.
    const words = refusalWordsIn(summary, process.id);
    if (summary === null || words === null) return;
    const rest =
      summary === words ? "" : summary.replace(` · ${words}`, "").replace(`${words} · `, "");
    yield* sessions.setSummary(process.sessionId, rest === "" ? null : rest);
  });

  /**
   * A process ended: a person who holds a home in its executor and has nothing live there any
   * more has their logins released (docs/adr/0016, decision 5). Off the caller's path, and
   * with the flag off and nothing recorded, not even a read.
   */
  const releaseLoginsAfterExit = (processId: SessionProcessId): Effect.Effect<void> =>
    layoutSteps.personPossible()
      ? Effect.gen(function* () {
          const process = yield* processes.byId(processId);
          if (process === null || !layoutSteps.holdsReleasable(process.sealantWorkspaceId)) {
            return;
          }
          yield* layoutSteps.releaseIdle({
            workspaceId: process.sealantWorkspaceId,
            workspace: owned(process.sessionId)(
              sealant
                .workspaceStatus(process.sealantWorkspaceId)
                .pipe(Effect.as<WorkspaceRef>({ id: process.sealantWorkspaceId })),
            ),
            live: peopleLiveIn(process.sealantWorkspaceId),
            launcher: sessions
              .executorSessionOf(process.sealantWorkspaceId)
              .pipe(Effect.map((creator) => creator?.ownerUserId ?? null)),
          });
        }).pipe(forkSealantBackground(scope), Effect.asVoid)
      : Effect.void;

  /**
   * An opencode agent ended in a person executor: the in-app logins its person made inside it
   * are deleted from their own database, as them (docs/adr/0016, decision 8a). Off the
   * caller's path, and with the flag off and nothing recorded, not even a read.
   */
  const scrubOpencodeAfterExit = (processId: SessionProcessId): Effect.Effect<void> =>
    layoutSteps.personPossible()
      ? Effect.gen(function* () {
          const process = yield* processes.byId(processId);
          if (
            process === null ||
            process.harness !== "opencode" ||
            !AGENT_PROCESS_KINDS.has(process.kind)
          ) {
            return;
          }
          const session = yield* sessions
            .byId(process.sessionId)
            .pipe(Effect.catchTag("SessionNotFoundError", () => Effect.succeed(null)));
          if (session === null || session.ownerUserId === null) return;
          const launchId = yield* executorLaunchIdOf(session, process.sealantWorkspaceId);
          if ((yield* layoutSteps.layoutOfLaunch(launchId)) !== "person") return;
          const [identity] = yield* harnessLayouts.identitiesOf([session.ownerUserId]);
          if (identity === undefined) return;
          const workspace = yield* owned(process.sessionId)(
            sealant
              .workspaceStatus(process.sealantWorkspaceId)
              .pipe(Effect.as<WorkspaceRef>({ id: process.sealantWorkspaceId })),
          );
          yield* scrubOpencodeAs(
            session.id,
            workspace,
            {
              person: identity,
              user: processUserOf(identity),
              sessionId: session.id,
              places: personPlacesOf(HARNESS_HOME_MOUNT_PATH, identity),
            },
            "after",
          );
        }).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("session engine: opencode in-app logins not removed").pipe(
              Effect.annotateLogs({ processId, cause: Cause.pretty(cause) }),
            ),
          ),
          forkSealantBackground(scope),
          Effect.asVoid,
        )
      : Effect.void;

  /**
   * A conversation's process ended (docs/adr/0016, decision 6): the conversation is free for
   * its next start, and its conversation home's login is released, off the caller's path,
   * unless a newer start owns the home. With the flag off and nothing recorded, not a read.
   */
  const releaseConversationAfterExit = (processId: SessionProcessId): Effect.Effect<void> =>
    Effect.gen(function* () {
      const process = yield* processes.byId(processId);
      if (
        process === null ||
        (process.kind !== "agent-protocol" && process.kind !== "agent-pty") ||
        process.runsAs === null
      ) {
        return;
      }
      yield* harnessLayouts.releaseConversation(process.sessionId, { processId });
      yield* conversationSteps
        .release({
          workspace: owned(process.sessionId)(
            sealant
              .workspaceStatus(process.sealantWorkspaceId)
              .pipe(Effect.as<WorkspaceRef>({ id: process.sealantWorkspaceId })),
          ),
          workspaceId: process.sealantWorkspaceId,
          sessionId: process.sessionId,
          processId,
        })
        .pipe(forkSealantBackground(scope), Effect.asVoid);
    });

  /** Record an observed end and clear any earlier refusal, including after a restart. */
  const markProcessExited = Effect.fnUntraced(function* (
    processId: SessionProcessId,
    how: "exited" | "stopped",
    exitCode: number | null,
  ) {
    yield* processes.markExited(processId, how, exitCode);
    terminalTypedAt.delete(processId);
    yield* releaseConversationAfterExit(processId);
    yield* scrubOpencodeAfterExit(processId);
    yield* releaseLoginsAfterExit(processId);
    if (!closeFailed.has(processId)) return;
    const process = yield* processes.byId(processId);
    if (process !== null) yield* stoppedAfterAll(process);
  });

  const previewUrlFor = Effect.fnUntraced(function* (
    session: Session,
    service: Service,
    filePreview: string | null,
  ) {
    const name = service.browserScheme === "http" ? service.name : filePreview;
    if (name === null) return null;
    return yield* previewUrls.of(session.worktreeId, name);
  });

  /** The file's `[preview]` Service, as checked against the recipes it may name. */
  const filePreviewOf = (session: Session) =>
    declarationsOf(session).pipe(
      Effect.map((declared) => declared.preview?.service ?? null),
      Effect.orElseSucceed(() => null),
    );

  /** The live Service `name` names in this session, with its live attempt when it runs one. */
  const liveServiceNamed = Effect.fnUntraced(function* (sessionId: SessionId, name: string) {
    const service = yield* services.byName(sessionId, name);
    if (service === null || !(yield* serviceIsLive(service))) return null;
    const attempt =
      service.currentAttemptId === null ? null : yield* processes.byId(service.currentAttemptId);
    return { service, attempt: attempt !== null && attempt.exitedAt === null ? attempt : null };
  });

  /**
   * Where each of `names` answers inside the session's workspace, as a dependent Service's
   * env gives it. A docker one is reached on loopback when Docker publishes there, else on the
   * sidecar; one not running, or not answering, is left out.
   */
  const dependencyAddressesOf = Effect.fnUntraced(function* (
    sessionId: SessionId,
    names: ReadonlyArray<ServiceDependency>,
  ) {
    const addresses: DependencyAddress[] = [];
    for (const name of serviceDependenciesOf(names)) {
      const live = yield* liveServiceNamed(sessionId, name);
      if (live === null) continue;
      const { service } = live;
      const port = service.workspacePort;
      if (service.address === "loopback") {
        addresses.push({ name, host: "127.0.0.1", port });
        continue;
      }
      const workspaceId = (yield* sessions.byId(sessionId)).sealantWorkspaceId;
      if (workspaceId === null) continue;
      const probed = yield* forwardAdapter.probe(portTarget(workspaceId, port), {
        purpose: "readiness",
      });
      if (probed.kind === "ready") {
        addresses.push({
          name,
          host: probed.arrival.route === "docker" ? "docker" : "127.0.0.1",
          port,
        });
      }
    }
    return addresses;
  });

  /**
   * The dependency launches plans are making, each from its first look until its process is
   * open or its port adopted: a plan needing the same Service joins it, never starting it twice.
   */
  const dependencyLaunches = new Map<string, Deferred.Deferred<ServiceId, PlanFailure>>();

  const servicePlans = new Map<string, ServicePlan>();

  /** A Stop reaching the plans its Services belong to (all the session's when `name` is null). */
  const stopPlans = (sessionId: SessionId, name: string | null, cause: ServiceStopCause) =>
    Effect.gen(function* () {
      const ended: Array<ServicePlan> = [];
      for (const plan of servicePlans.values()) {
        if (plan.sessionId !== sessionId || plan.progress.state !== "running") continue;
        if (name === null || plan.names.has(name)) {
          plan.stopped = true;
          Deferred.doneUnsafe(plan.stopping, Effect.void);
          ended.push(plan);
        }
      }
      const person = previewControlDecider(cause);
      const held = ended.filter(
        (plan) => plan.previewable && (name === null || plan.progress.service === name),
      );
      if (person !== null && held.length > 0) {
        const session = yield* sessions.byId(sessionId);
        for (const plan of held) {
          const previewId = yield* previews
            .ensureNamed(session.worktreeId, plan.progress.service)
            .pipe(Effect.catchTag("WorktreeNotFoundError", () => Effect.succeed(null)));
          if (previewId === null) continue;
          yield* previews.changeControl(previewId, {
            _tag: "Stop",
            by: person,
            at: new Date(clock.currentTimeMillisUnsafe()),
          });
        }
      }
      return ended.length;
    });

  /**
   * Runs outside the lifecycle permit, before anything else the plan starts (ADR 0017,
   * decision 4), as the person the plan's Service runs as. The workspace counts as in use for
   * the rest of the plan, so an idle stop waits for setup and then for the Service's attempt.
   */
  const runPlanSetup = Effect.fn("SessionEngine.runPlanSetup")(function* (
    plan: ServicePlan,
    setup: SetupDeclaration,
    cause: AcceptedStart,
    runAgain: SetupRunAgain,
  ) {
    const session = yield* sessions.byId(plan.sessionId);
    const copy = yield* worktreeCopyOf(session);
    const workspace =
      copy._tag === "Workspace" ? copy.workspace : yield* workspaceForSupportingProcess(session);
    const workspaceId = SealantWorkspaceId.make(workspace.id);
    const runsAs = serviceRunsAs(cause) ?? session.ownerUserId;
    const retired = yield* retirementRefusalFor(workspaceId, runsAs);
    if (retired !== null) return yield* new ServiceStartError({ message: retired });
    yield* Effect.acquireRelease(enterJoin(workspaceId), () => leaveJoin(workspaceId));
    const person = yield* startAsPerson(session, workspace, Effect.succeed(runsAs), "shell");
    const resourceEnv = yield* resourceEnvOf(session, workspace, runsAs, false);
    yield* setupRunner.run({
      plan: {
        stopped: () => plan.stopped,
        stopping: plan.stopping,
        report: (state) =>
          Effect.suspend(() =>
            progressTo(plan, new ServiceStartProgress({ ...plan.progress, setup: state })),
          ),
      },
      setup,
      worktreeId: session.worktreeId,
      copy,
      workspace,
      resourceEnv,
      person: person === null ? null : { user: person.user, env: person.env },
      runsAs,
      runAgain,
    });
  }, Effect.mapError(setupErrorOf));

  const recipePlanOf = Effect.fnUntraced(function* (session: Session, name: string) {
    const file = yield* mendTomlOf(session).pipe(
      Effect.catchTags({
        ProjectNotFoundError: () =>
          Effect.fail(new ServiceStartError({ message: "The recipe's project no longer exists." })),
        SessionNotLiveError: () =>
          Effect.fail(
            new ServiceStartError({
              message:
                "This session has no live workspace, so its .mend/mend.toml cannot be read. Resume it, then run the recipe.",
            }),
          ),
        RecipeFileError: (error) => Effect.fail(new ServiceStartError({ message: error.message })),
      }),
    );
    return yield* recipePlanFrom(session, file, name);
  });

  const recipePlanFrom = Effect.fnUntraced(function* (
    session: Session,
    file: MendTomlFile,
    name: string,
  ) {
    const declared = resolveDeclarations(
      file,
      yield* projectRecipes.listForProject(session.projectId),
    );
    const refusals = declared.refused.filter((refusal) => refusal.name === name);
    // The in-workspace helper prints this message as is, so it carries the file's notices.
    const fileName = mendTomlName(file.path ?? MEND_TOML);
    const notRun = (line: string) =>
      new ServiceStartError({
        message: [line, ...resourceTablesSection(declared, fileName)].join("\n"),
      });
    if (refusals.length > 0) {
      return yield* notRun(
        `${fileName} refuses ${name}: ${refusals.map(recipeRefusalLine).join("; ")}`,
      );
    }
    const recipePlan = planRecipeStart(declared, name, fileName);
    if (recipePlan._tag === "Refused") {
      return yield* notRun(recipePlan.message);
    }
    return { declared, recipePlan, fileName };
  });

  /**
   * A live terminal agent's finished turns, landed in the session's conversation (SLNT-1235):
   * read from its own transcript past the session's ingest cursor, through the same mapping a
   * mode switch backfills with, so the web shows a turn typed in the terminal once it ends.
   * Only the owner types in a terminal (docs/adr/0013), so the turns are theirs. One read at a
   * time per session; the turn ids make a repeat land nothing.
   */
  const ingestTerminalTurns = Effect.fnUntraced(function* (processId: SessionProcessId) {
    const agent = yield* processes.byId(processId);
    if (agent === null || agent.kind !== "agent-pty" || agent.providerSessionId === null) {
      return 0;
    }
    const harness = agent.harness;
    const providerSessionId = agent.providerSessionId;
    if (harness !== "claude" && harness !== "codex") return 0;
    return yield* sessionScopes.withPermit(
      agent.sessionId,
      "terminal-ingest",
    )(
      Effect.gen(function* () {
        const native = yield* liveTranscriptOf(agent);
        if (native === null) return 0;
        const cursor = yield* sessions.nativeIngestCursor(agent.sessionId);
        const parsed = backfillFromNative(harness, providerSessionId, native, cursor, {
          finishedOnly: true,
        });
        if (parsed === null) return 0;
        const session = yield* sessions.byId(agent.sessionId);
        const author = agent.runsAs ?? session.ownerUserId;
        const landed = yield* conversations.backfillConversation(
          agent.sessionId,
          agent.id,
          parsed.turns.map((turn) => ({ ...turn, author })),
        );
        yield* sessions.setNativeIngestCursor(agent.sessionId, parsed.cursor);
        if (landed > 0) {
          yield* Effect.logInfo("session engine: terminal turns landed").pipe(
            Effect.annotateLogs({ sessionId: agent.sessionId, processId, turns: landed }),
          );
        }
        return landed;
      }),
    );
  });

  // ── One session from its terminal and its conversation (SLNT-1235) ──────────────
  const controlEventsRepo = Option.getOrUndefined(
    yield* Effect.serviceOption(SessionControlEventsRepo),
  );

  /** The newest key typed into each terminal agent's terminal, as `personTyped` saw it. */
  const terminalTypedAt = new Map<string, Date>();

  /** How many of its owner's attachments each terminal agent's terminal has open now. */
  const terminalClients = new Map<string, number>();

  /** Terminal agents whose terminal closed, going back to a conversation once their turn ends. */
  const returnsPending = new Set<string>();

  /** When each terminal agent's last open terminal closed: the grace runs from there. */
  const terminalClosedAt = new Map<string, number>();

  /**
   * A message from the composer, typed into the terminal agent's TUI (SLNT-1235): the oldest
   * one waiting goes once the agent's turn has ended and nobody has typed there since
   * (`terminalHoldOf`); until then it waits as a queued turn, and the conversation says why.
   */
  const deliverTerminalTurns = Effect.fn("SessionEngine.deliverTerminalTurns")(function* (
    processId: SessionProcessId,
  ) {
    const agent = yield* processes.byId(processId);
    if (agent === null || agent.kind !== "agent-pty" || !isLiveProcess(agent)) return;
    if (agent.sealantSessionId === null) return;
    // Messages that waited for an earlier terminal agent of the session wait for this one.
    const waitingElsewhere = new Set(
      (yield* conversations.openTurns(agent.sessionId))
        .filter((turn) => turn.status === "queued" && turn.processId !== agent.id)
        .map((turn) => turn.processId),
    );
    for (const from of waitingElsewhere) yield* conversations.requeueQueuedTurns(from, agent.id);
    if (terminalHoldOf(agent.waiting, terminalTypedAt.get(agent.id) ?? null) !== null) return;
    const turn = yield* conversations.startTerminalTurn(agent.id);
    if (turn === null) return;
    const ptyId = agent.sealantSessionId;
    const restores = yield* restoreNotesOf(turn);
    const typed = yield* Effect.gen(function* () {
      const workspaceId = agent.sealantWorkspaceId;
      yield* sealant.writeSession(
        workspaceId,
        ptyId,
        terminalPaste(messageWithRestoreNotes(turn.input, restores)),
      );
      yield* Effect.sleep(TERMINAL_ENTER_AFTER);
      yield* sealant.writeSession(workspaceId, ptyId, "\r");
    }).pipe(Effect.exit);
    if (Exit.isFailure(typed)) {
      yield* conversations.requeueTerminalTurn(turn.id);
      yield* Effect.logWarning("session engine: a message was not typed into the terminal").pipe(
        Effect.annotateLogs({ processId, turnId: turn.id, cause: Cause.pretty(typed.cause) }),
      );
    }
  });

  const agentWaitChanges = makeWindowLimiter();

  const agentHookNoOps = makeWindowLimiter();

  const noOp = (
    sessionId: SessionId,
    outcome: "unchanged" | "ignored" | "no-live-agent" | "other-process" | "unidentified",
  ): AgentHookOutcome => {
    const retryAfterSeconds = agentHookNoOps.take(
      sessionId,
      AGENT_HOOK_NO_OPS_PER_MINUTE,
      clock.currentTimeMillisUnsafe(),
    );
    return retryAfterSeconds === null ? outcome : { _tag: "too-many", retryAfterSeconds };
  };

  /**
   * What a session's in-workspace socket serves — every closure scoped to
   * that one session; ownership guards make cross-session ids a 404-shaped
   * error rather than a capability.
   */
  /**
   * The closures, as `actor` asks (docs/adr/0016, decision 4): null is the workspace itself
   * (its socket, or its launch's own token in a shared executor), which acts as the session's
   * owner, as before. A person's token makes `actor` that person: git signs as them, a
   * command runs only if they may run one in the session and then runs as them, and `mend
   * land` lands only for the change's owner.
   */
  const dopplerRequest = Schema.Struct({
    action: Schema.Literals(["status", "connect", "disconnect", "use", "projects"]),
    token: Schema.optionalKey(Schema.RedactedFromValue(Schema.String)),
    project: Schema.optionalKey(Schema.String),
    dopplerProject: Schema.optionalKey(Schema.String),
    config: Schema.optionalKey(Schema.String),
  });

  const sessionDoppler = (sessionId: SessionId, actor: string | null, input: unknown) =>
    Effect.gen(function* () {
      const parsed = Schema.decodeUnknownExit(dopplerRequest)(input);
      if (parsed._tag === "Failure")
        return yield* Effect.fail(new Error("Invalid Doppler request"));
      const request = parsed.value;
      const session = yield* sessions.byId(sessionId).pipe(Effect.orDie);
      const person = actor ?? session.ownerUserId;
      if (person === null)
        return yield* Effect.fail(new Error("Doppler requires your own account"));
      const project = yield* projects.byId(session.projectId).pipe(Effect.orDie);
      const role = yield* organizations.roleOf(project.organizationId, person);
      if (role === null) return yield* Effect.fail(new Error("Project is not available"));
      const visible = (yield* projects.listForOrganization(project.organizationId)).filter(
        (row) => row.visibility === "shared" || row.createdByUserId === person,
      );
      if (request.action === "projects")
        return {
          projects: visible.map((row) => ({
            id: row.id,
            name: row.name,
            originUrl: row.originUrl,
          })),
        };
      if (request.action === "connect") {
        if (request.token === undefined)
          return yield* Effect.fail(new Error("A Doppler token is required"));
        const issue = dopplerTokenIssue(Redacted.value(request.token));
        if (issue !== null) return yield* Effect.fail(new Error(issue));
        const sealed = yield* secretCipher
          .encrypt(Redacted.value(request.token))
          .pipe(Effect.mapError(() => new Error("Doppler token could not be encrypted")));
        yield* doppler.save(person, sealed);
        return { connected: true };
      }
      if (request.action === "disconnect") return { removed: yield* doppler.disconnect(person) };
      const connection = yield* doppler.connection(person);
      if (request.action === "use") {
        if (connection === null) return yield* Effect.fail(new Error("Connect Doppler first."));
        const target =
          request.project === undefined
            ? project
            : visible.find((row) => row.id === request.project || row.name === request.project);
        if (target === undefined || !visible.some((row) => row.id === target.id))
          return yield* Effect.fail(new Error("Project is not available"));
        const selection = {
          dopplerProject: request.dopplerProject ?? "",
          config: request.config ?? "",
        };
        const issue = dopplerSelectionIssue(selection);
        if (issue !== null) return yield* Effect.fail(new Error(issue));
        yield* doppler.use(person, target.id, selection);
        return {
          ...selection,
          projectName: target.name,
          current: target.id === session.projectId,
        };
      }
      const mappings = (yield* doppler.mappings(person)).flatMap((mapping) => {
        const target = visible.find((row) => row.id === mapping.projectId);
        return target === undefined ? [] : [{ ...mapping, projectName: target.name }];
      });
      return {
        connected: connection !== null,
        name: null,
        updatedAt: connection?.updatedAt ?? null,
        mappings,
      };
    });

  /** Only the session's owner runs a command in its workspace (docs/adr/0013). */
  const mayRunCommand = (sessionId: SessionId, actor: string | null) =>
    actor === null
      ? Effect.void
      : sessions
          .byId(sessionId)
          .pipe(
            Effect.flatMap((session) =>
              canTypeInTerminal(session, actor)
                ? Effect.void
                : Effect.fail(new Error(CHANNEL_OWNER_RUNS)),
            ),
          );

  /** Whose login a surviving protocol process's workspace launched with (docs/adr/0013). */
  const launchLoginOfProcess = Effect.fnUntraced(function* (protocolProcess: SessionProcess) {
    const session = yield* sessions
      .byId(protocolProcess.sessionId)
      .pipe(Effect.catchTag("SessionNotFoundError", () => Effect.succeed(null)));
    if (session === null) return null;
    return yield* launchLoginOfWorkspace(session, protocolProcess.sealantWorkspaceId);
  });

  /**
   * One launch at a time (`launch-gate.ts`), and the second half of a stop during a launch: a
   * stop that came after the launch's last look found no agent to end, and the launch started
   * one anyway. Stopped again as the launch ends, it finds the agent's row and ends it, so the
   * session ends on the stop. A launch the gate refuses leaves the one under way its mark.
   *
   * Without capture, a launch starts once the session's Stops have run their tails: a tail still
   * harvesting when a resume stops the old workspace would then settle the session and sweep the
   * workspace the resume had just created (CI, 2026-10-10: two stops of it). A Stop arriving
   * during the wait finds the launch under way and stands it down, as it does later. Capture
   * mode does not wait: its relaunch is planned durably while the Stop's drain saves, and waits
   * on that drain itself (`launchInternal`).
   *
   * Defined ahead of the boot pass and the reaper: both start agents under the gate.
   */
  const holdingLaunch =
    (sessionId: SessionId) =>
    <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      capture === null ? Effect.andThen(stopTailsSettled(sessionId), effect) : effect;
  return {
    closeFailed,
    markProcessExited,
    closeProcessPty,
    notStopped,
    stoppedAfterAll,
    previewUrlFor,
    getOrCreateService,
    bindServiceForward,
    recordReadiness,
    liveServiceNamed,
    awaitAdoptedPort,
    recordObservation,
    attemptReadyOf,
    dependencyAddressesOf,
    beginAdoption,
    dependencyLaunches,
    runPlanSetup,
    recipePlanFrom,
    servicePlans,
    recipePlanOf,
    filePreviewOf,
    stopPlans,
    restoreNotesOf,
    terminalClients,
    returnsPending,
    terminalClosedAt,
    terminalTypedAt,
    ingestTerminalTurns,
    controlEventsRepo,
    deliverTerminalTurns,
    noOp,
    agentWaitChanges,
    sessionDoppler,
    listServiceRecipes,
    mayRunCommand,
    addService,
    launchLoginOfProcess,
    holdingLaunch,
    declarationsOf,
    mendTomlOf,
    worktreeCopyOf,
  };
});

/** What WorkspaceServices offers the rest of the engine. */
export interface WorkspaceServicesShape {
  readonly closeFailed: Map<SessionProcessId, string>;
  readonly markProcessExited: (
    processId: SessionProcessId,
    how: "exited" | "stopped",
    exitCode: number | null,
  ) => Effect.Effect<void, never, never>;
  readonly closeProcessPty: (
    workspaceId: SealantWorkspaceId,
    ptyId: string,
  ) => Effect.Effect<boolean>;
  readonly notStopped: (process: SessionProcess) => Effect.Effect<void, never, never>;
  readonly stoppedAfterAll: (process: SessionProcess) => Effect.Effect<void, never, never>;
  readonly previewUrlFor: (
    session: Session,
    service: Service,
    filePreview: string | null,
  ) => Effect.Effect<string | null, never, never>;
  readonly getOrCreateService: (
    sessionId: SessionId,
    name: string,
    workspacePort: number,
    transport: "tcp" | "udp",
    browserScheme: "http" | "https" | null,
    declarationSource:
      | "explicit-run"
      | "explicit-adopt"
      | "recipe-file"
      | "recipe-project"
      | "legacy-unknown",
    placement?: Pick<LaunchSpec, "address" | "host"> | undefined,
  ) => Effect.Effect<Service, ServiceBindError, never>;
  readonly bindServiceForward: (
    serviceId: ServiceId,
    workspaceId: SealantWorkspaceId,
    workspacePort: number,
    protocol: "tcp" | "udp",
  ) => Effect.Effect<ServiceForwardId, ServiceBindError, never>;
  readonly recordReadiness: (
    serviceId: ServiceId,
    attemptId: SessionProcessId,
    forwardId: ServiceForwardId | null,
    verdict: ReadyVerdict,
  ) => Effect.Effect<void, never, never>;
  readonly liveServiceNamed: (
    sessionId: SessionId,
    name: string,
  ) => Effect.Effect<{ service: Service; attempt: SessionProcess | null } | null, never, never>;
  readonly awaitAdoptedPort: (
    workspaceId: SealantWorkspaceId,
    workspacePort: number,
    timeoutMs: number,
  ) => Effect.Effect<ReadyVerdict>;
  readonly recordObservation: (
    serviceId: ServiceId,
    forwardId: ServiceForwardId,
    verdict: ReadyVerdict,
  ) => Effect.Effect<void, never, never>;
  readonly attemptReadyOf: (
    service: Service,
    attemptId: SessionProcessId | null,
  ) => Effect.Effect<{ timeoutMs: number; check: ReadyCheck }, never, never>;
  readonly dependencyAddressesOf: (
    sessionId: SessionId,
    names: readonly (
      | string
      | {
          readonly kind: "resource";
          readonly name: string;
          readonly env: { readonly [x: string]: string };
        }
    )[],
  ) => Effect.Effect<DependencyAddress[], SessionNotFoundError, never>;
  readonly beginAdoption: (
    sessionId: SessionId,
    workspacePort: number,
    name: string | null,
    protocol: "tcp" | "udp",
    browserScheme: "http" | "https" | null,
    declarationSource:
      | "explicit-run"
      | "explicit-adopt"
      | "recipe-file"
      | "recipe-project"
      | "legacy-unknown",
    placement: Pick<LaunchSpec, "address" | "host">,
  ) => Effect.Effect<
    { service: Service; workspaceId: SealantWorkspaceId; forwardId: ServiceForwardId },
    | SessionNotFoundError
    | ServiceBindError
    | SealantPlatformError
    | SessionNotLiveError
    | LegacyBenchReadOnlyError,
    never
  >;
  readonly dependencyLaunches: Map<string, Deferred.Deferred<ServiceId, PlanFailure>>;
  readonly runPlanSetup: (
    plan: ServicePlan,
    setup: SetupDeclaration,
    cause: AcceptedStart,
    runAgain: SetupRunAgain,
  ) => Effect.Effect<undefined, ServiceStartError, Scope.Scope>;
  readonly recipePlanFrom: (
    session: Session,
    file: MendTomlFile,
    name: string,
  ) => Effect.Effect<
    {
      declared: ServiceDeclarations;
      recipePlan: {
        readonly _tag: "Planned";
        readonly steps: ReadonlyArray<PlannedRecipe>;
        readonly setup: PlanSetup;
      };
      fileName: string;
    },
    ServiceStartError,
    never
  >;
  readonly servicePlans: Map<string, ServicePlan>;
  readonly recipePlanOf: (
    session: Session,
    name: string,
  ) => Effect.Effect<
    {
      declared: ServiceDeclarations;
      recipePlan: {
        readonly _tag: "Planned";
        readonly steps: ReadonlyArray<PlannedRecipe>;
        readonly setup: PlanSetup;
      };
      fileName: string;
    },
    SealantPlatformError | ServiceStartError,
    never
  >;
  readonly filePreviewOf: (session: Session) => Effect.Effect<string | null, never, never>;
  readonly stopPlans: (
    sessionId: SessionId,
    name: string | null,
    cause: ServiceStopCause,
  ) => Effect.Effect<number, SessionNotFoundError, never>;
  readonly restoreNotesOf: (
    turn: AgentTurn,
  ) => Effect.Effect<readonly CheckpointRestore[], never, never>;
  readonly terminalClients: Map<string, number>;
  readonly returnsPending: Set<string>;
  readonly terminalClosedAt: Map<string, number>;
  readonly terminalTypedAt: Map<string, Date>;
  readonly ingestTerminalTurns: (
    processId: SessionProcessId,
  ) => Effect.Effect<number, SessionNotFoundError | SealantPlatformError, never>;
  readonly controlEventsRepo:
    | {
        readonly record: (event: NewSessionControlEvent) => Effect.Effect<void>;
        readonly listForSession: (
          sessionId: SessionId,
        ) => Effect.Effect<ReadonlyArray<SessionControlEvent>>;
      }
    | undefined;
  readonly deliverTerminalTurns: (processId: SessionProcessId) => Effect.Effect<void, never, never>;
  readonly noOp: (
    sessionId: SessionId,
    outcome: "unchanged" | "ignored" | "no-live-agent" | "other-process" | "unidentified",
  ) => AgentHookOutcome;
  readonly agentWaitChanges: WindowLimiter;
  readonly sessionDoppler: (
    sessionId: SessionId,
    actor: string | null,
    input: unknown,
  ) => Effect.Effect<
    | {
        projects: { id: ProjectId; name: string; originUrl: string | null }[];
        connected?: never;
        removed?: never;
        name?: never;
        updatedAt?: never;
        mappings?: never;
      }
    | {
        connected: boolean;
        projects?: never;
        removed?: never;
        name?: never;
        updatedAt?: never;
        mappings?: never;
      }
    | {
        removed: boolean;
        projects?: never;
        connected?: never;
        name?: never;
        updatedAt?: never;
        mappings?: never;
      }
    | {
        projectName: string;
        current: boolean;
        dopplerProject: string;
        config: string;
        projects?: never;
        connected?: never;
        removed?: never;
        name?: never;
        updatedAt?: never;
        mappings?: never;
      }
    | {
        connected: boolean;
        name: null;
        updatedAt: Date | null;
        mappings: {
          projectName: string;
          dopplerProject: string;
          config: string;
          projectId: ProjectId;
        }[];
        projects?: never;
        removed?: never;
      },
    Error,
    never
  >;
  readonly listServiceRecipes: (
    sessionId: SessionId,
  ) => Effect.Effect<
    readonly ServiceRecipe[],
    SessionNotFoundError | ProjectNotFoundError | SealantPlatformError | RecipeFileError,
    never
  >;
  readonly mayRunCommand: (
    sessionId: SessionId,
    actor: string | null,
  ) => Effect.Effect<void, SessionNotFoundError | Error, never>;
  readonly addService: (
    sessionId: SessionId,
    workspacePort: number,
    name: string | null,
    protocol?: "tcp" | "udp",
    browserScheme?: ServiceBrowserScheme,
    declarationSource?: ServiceDeclarationSource,
  ) => Effect.Effect<
    ServiceView,
    | SessionNotFoundError
    | ServiceBindError
    | SealantPlatformError
    | SessionNotLiveError
    | LegacyBenchReadOnlyError,
    never
  >;
  readonly launchLoginOfProcess: (
    protocolProcess: SessionProcess,
  ) => Effect.Effect<string | null, never, never>;
  readonly holdingLaunch: (
    sessionId: SessionId,
  ) => <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
  readonly declarationsOf: (
    session: Session,
  ) => Effect.Effect<
    ServiceDeclarations,
    ProjectNotFoundError | SealantPlatformError | RecipeFileError,
    never
  >;
  readonly mendTomlOf: (
    session: Session,
  ) => Effect.Effect<
    MendTomlFile,
    ProjectNotFoundError | SealantPlatformError | SessionNotLiveError | RecipeFileError,
    never
  >;
  readonly worktreeCopyOf: (
    session: Session,
  ) => Effect.Effect<
    | { readonly _tag: "Host"; readonly path: string; readonly workspace?: never }
    | { readonly _tag: "Workspace"; readonly workspace: WorkspaceRef; readonly path?: never },
    ProjectNotFoundError | SealantPlatformError | SessionNotLiveError,
    never
  >;
}

/**
 * Services, ptys and the processes beside an agent: service rows, forwards, readiness, plans and
 * terminal turns.
 */
export class WorkspaceServices extends Context.Service<WorkspaceServices, WorkspaceServicesShape>()(
  "@mend/sessions/engine/WorkspaceServices",
) {
  static readonly make: Effect.Effect<
    WorkspaceServicesShape,
    never,
    WorkspaceServicesRequirementsNoDeps | Scope.Scope
  > = build;
  static readonly layerNoDeps: Layer.Layer<
    WorkspaceServices,
    never,
    WorkspaceServicesRequirementsNoDeps
  > = Layer.effect(this, this.make);
  static readonly layer: Layer.Layer<WorkspaceServices, never, WorkspaceServicesRequirements> =
    this.layerNoDeps.pipe(
      Layer.provide(
        Layer.mergeAll(
          SessionPrincipals.layer,
          SessionWords.layer,
          ExecutorIdentity.layer,
          DrainRegistry.layer,
          SessionGates.layer,
          ExecutorWiring.layer,
          ServiceLifecycles.layer,
          ExecutorLayouts.layer,
          Transcripts.layer,
          WorkspaceProvisioning.layer,
          ConversationState.layer,
        ),
      ),
    );
}
