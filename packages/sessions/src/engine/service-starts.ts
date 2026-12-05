import type {
  OrganizationSettingsRepo,
  AgentConversationRepo,
  SessionChannelTokensRepo,
  UserGitAuthorRepo,
  UserAgentLoginsRepo,
  AgentMemoryRepo,
  McpServersRepo,
  DopplerRepo,
  SessionRunsRepo,
  SessionPagesRepo,
  ServiceObservationsRepo,
  PreviewsRepo,
  ProjectsRepo,
  WorktreeChangesRepo,
  WorktreesRepo,
  CheckpointsRepo,
  SessionHistoryRepo,
  OrganizationsRepo,
  InstanceRolesRepo,
  HarnessLayoutsRepo,
  HotWorkspacesRepo,
  SetupRunsRepo,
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
  ProjectServiceRecipesRepo,
  SessionNotFoundError,
} from "@mend/db";
import {
  whileAdmitted,
  type SetupRunAgain,
  SessionProcessesRepo,
  ServicesRepo,
  SessionsRepo,
  ServiceForwardsRepo,
  RemovalFencesRepo,
  type EventPublisher,
} from "@mend/db";
import {
  SealantWorkspaceId,
  type SessionProcessId,
  type SessionId,
  SealantRunId,
  type ServiceId,
} from "@mend/domain";
import {
  type Session,
  type Service,
  type ServiceLaunch,
  serviceRunsAs,
  serviceStartCorrelation,
  type ServiceBrowserScheme,
  type ServiceDeclarationSource,
  type ServiceRecipe,
  type ResourceDependencyStopped,
  type SetupStepFailure,
  ServiceStartProgress,
  ServiceStartStep,
  ServiceStartSetup,
  ServiceView,
  type SessionProcess,
  DEFAULT_SERVICE_LAUNCH,
  type ServiceStopCause,
  type ServiceDeclarations,
} from "@mend/domain/workbench";
import type { NetworkConfig } from "@mend/network";
import type {
  PersonLayoutPlatform,
  WorkspaceRef,
  SealantPlatformError,
  OpenedSession,
} from "@mend/sealant";
import { forkSealantBackground, withSealantRequestPriority, SealantClient } from "@mend/sealant";
import type {
  DeploymentConfig,
  SourcePolicy,
  MendKeys,
  AgentBridge,
  DotfilesStore,
  SecretCipher,
} from "@mend/store";
import {
  Effect,
  Deferred,
  Exit,
  Result,
  Duration,
  Option,
  Clock,
  Context,
  Layer,
  Scope,
  Stream,
} from "effect";

import type { AccessPolicyStore } from "../access-policy.ts";
import type { CaptureRuntime, CaptureDrainPolicy } from "../capture-runtime.ts";
import type { DotfilesCloner } from "../dotfiles.ts";
import { portTarget, forwardStartupAction, ForwardAdapter } from "../forward.ts";
import type { HarnessLayoutConfig } from "../harness-layout-steps.ts";
import type { ProtocolHost } from "../protocol-host.ts";
import { type PlannedRecipe, type PlanSetup } from "../recipe-plan.ts";
import { type Prepared, ResourceRuntime } from "../resources/runtime.ts";
import type { ResourceStatusReads } from "../resources/status-reads.ts";
import { ServiceBindError, ServiceHost } from "../service-host.ts";
import type { PreviewUrls } from "../service-launch.ts";
import {
  type ReadyCheck,
  type ReadyVerdict,
  checkReady,
  type DependencyAddress,
  serviceCwdOf,
  serviceProcessEnv,
  readyCheckOf,
  explicitLaunch,
  type LaunchSpec,
} from "../service-launch.ts";
import type { SessionRepository } from "../session-repository.ts";
import type { SessionSocketHost } from "../session-socket.ts";
import type { WorkspaceCaller } from "../workspace-caller.ts";
import type { WorkspaceGitHooks } from "../workspace-git-hooks.ts";
import type { WorktreeReads } from "../worktree-reads.ts";
import { ConversationState } from "./conversation-state.ts";
import { ProcessWatch } from "./drains/process-watch.ts";
import { SessionReconciles } from "./drains/session-reconciles.ts";
import {
  ServiceStartError,
  LegacyBenchReadOnlyError,
  ServiceStartUnderWayError,
  ServiceNotFoundError,
  type SessionNotLiveError,
} from "./errors.ts";
import { type AcceptedStart } from "./executors.ts";
import { ExecutorLayouts } from "./executors/layouts.ts";
import { ServiceLifecycles } from "./executors/service-lifecycles.ts";
import { ExecutorWiring } from "./executors/wiring.ts";
import { SessionPrincipals } from "./principals.ts";
import { WorkspaceProvisioning } from "./provisioning.ts";
import { WorkspaceRetiringError, StopNotObservedError, type EngineRefusal } from "./refusals.ts";
import type { SessionScopeRegistry } from "./session-scope-registry.ts";
import { SessionWords } from "./session-words.ts";
import { failureWords, onFailureOrDefect, untilRecorded } from "./unrecorded.ts";
import {
  isLegacyBench,
  type PlanFailure,
  type ServicePlan,
  progressTo,
  type PlanEnd,
  type PlanFollower,
  type StartOutcome,
  type PlanRefusal,
} from "./workspace-services.ts";
import { ProcessExits } from "./workspace-services/process-exits.ts";
import { ServicePlanRegistry } from "./workspace-services/service-plan-registry.ts";
import { ServiceRecipes } from "./workspace-services/service-recipes.ts";
import { ServiceRecords } from "./workspace-services/service-records.ts";

/**
 * A dead command's last words — the PTY record replays after settle. Bounded to three seconds
 * and the last 4000 characters, best-effort: what arrived by then is what it said.
 */
const ptyOutputTail = <E>(
  output: Stream.Stream<{ readonly data: Uint8Array }, E>,
): Effect.Effect<string> => {
  const decoder = new TextDecoder();
  return output.pipe(
    Stream.interruptWhen(Effect.sleep("3 seconds")),
    Stream.runFold(
      () => "",
      (text, chunk) => (text + decoder.decode(chunk.data, { stream: true })).slice(-4000),
    ),
    Effect.map((text) => text.slice(-1500).trim()),
    Effect.orElseSucceed(() => ""),
  );
};

/**
 * How long a recipe start's request waits on its plan (ADR 0017, delivery 9): inside an edge's cut
 * and the CLI's five-minute wait for an answer. The plan runs on after the answer.
 */
const SERVICE_START_HOLD_MS = 60_000;

const SERVICE_PLAN_KEPT_MS = 10 * 60_000;

interface ServiceStart {
  readonly name: string | null;
  readonly port: number;
  readonly protocol: "tcp" | "udp";
  readonly browserScheme: ServiceBrowserScheme;
  readonly declarationSource: ServiceDeclarationSource;
  readonly launch: LaunchSpec;
  /** The file's `[preview]` when it was read for this start, for `MEND_PREVIEW_URL`. */
  readonly filePreview: string | null;
  readonly dependencies: ReadonlyArray<DependencyAddress>;
  readonly beforeAttempt?: Effect.Effect<void, ServiceStartError>;
}

const outcomeOf = (verdict: ReadyVerdict): StartOutcome =>
  verdict._tag === "Ready" ? { _tag: "Ready" } : { _tag: "NotReady", reason: verdict.reason };

export const PLAN_REFUSAL_WORDS: Record<PlanRefusal, string> = {
  stopped: "a person stopped the preview, so it was not started",
  taken: "another start of the preview began first, so this one started nothing more",
  "claim-lost": "the preparation lost its claim, so this start started nothing more",
};

export const planKey = (sessionId: SessionId, startId: string) => `${sessionId} ${startId}`;

const admissionOf = (plan: ServicePlan): Effect.Effect<void, ServiceStartError> =>
  Effect.suspend(() =>
    plan.follower === null
      ? Effect.void
      : Effect.flatMap(plan.follower.admit, (refused) => {
          if (refused === null) return Effect.void;
          plan.refused = refused;
          return Effect.fail(new ServiceStartError({ message: PLAN_REFUSAL_WORDS[refused] }));
        }),
  );

const stepTo = (
  plan: ServicePlan,
  name: string,
  state: ServiceStartStep["state"],
  reason: string | null = null,
) =>
  Effect.suspend(() =>
    progressTo(
      plan,
      new ServiceStartProgress({
        ...plan.progress,
        steps: plan.progress.steps.map((step) =>
          step.name === name ? new ServiceStartStep({ ...step, state, reason }) : step,
        ),
      }),
    ),
  );

const setupTo = (
  plan: ServicePlan,
  state: ServiceStartSetup["state"],
  step: string | null = null,
  reason: string | null = null,
) =>
  Effect.suspend(() =>
    progressTo(
      plan,
      new ServiceStartProgress({
        ...plan.progress,
        setup: new ServiceStartSetup({ state, step, reason }),
      }),
    ),
  );

export const WORKSPACE_STOP: ServiceStopCause = { kind: "workspace" };

/** What the service yields itself, its sibling services included. */
type ServiceStartsRequirementsNoDeps =
  | SealantClient
  | ResourceRuntime
  | SessionsRepo
  | SessionProcessesRepo
  | ServicesRepo
  | ServiceForwardsRepo
  | ServiceHost
  | ForwardAdapter
  | RemovalFencesRepo
  | SessionPrincipals
  | SessionWords
  | ExecutorWiring
  | ExecutorLayouts
  | ServiceLifecycles
  | WorkspaceProvisioning
  | ConversationState
  | ProcessExits
  | ServiceRecipes
  | ServiceRecords
  | ServicePlanRegistry
  | SessionReconciles
  | ProcessWatch;
/** The infrastructure the composition root provides. */
type ServiceStartsRequirements =
  | EventPublisher
  | SealantClient
  | ResourceRuntime
  | SessionsRepo
  | SessionProcessesRepo
  | ServicesRepo
  | ServiceForwardsRepo
  | ServiceHost
  | ForwardAdapter
  | RemovalFencesRepo
  | SessionScopeRegistry
  | DeploymentConfig
  | OrganizationSettingsRepo
  | CaptureRuntime
  | NetworkConfig
  | CaptureDrainPolicy
  | AgentConversationRepo
  | SessionChannelTokensRepo
  | UserGitAuthorRepo
  | UserAgentLoginsRepo
  | AgentMemoryRepo
  | McpServersRepo
  | DopplerRepo
  | SessionRunsRepo
  | SessionPagesRepo
  | ServiceObservationsRepo
  | PreviewsRepo
  | ProjectsRepo
  | WorktreeChangesRepo
  | WorktreeReads
  | WorktreesRepo
  | CheckpointsRepo
  | SessionHistoryRepo
  | OrganizationsRepo
  | SourcePolicy
  | InstanceRolesRepo
  | SessionRepository
  | MendKeys
  | AgentBridge
  | HarnessLayoutsRepo
  | HarnessLayoutConfig
  | PersonLayoutPlatform
  | HotWorkspacesRepo
  | SetupRunsRepo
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
  | SecretCipher
  | ProjectServiceRecipesRepo
  | ProtocolHost
  | WorkspaceCaller
  | PreviewUrls
  | WorkspaceGitHooks
  | SessionSocketHost;
const build = Effect.gen(function* () {
  // Capture the layer's clock for synchronous protocol callbacks as well as engine effects.
  // Epoch milliseconds remain comparable with persisted records and platform timestamps.
  const clock = yield* Clock.Clock;

  const scope = yield* Effect.scope;

  const sealant = yield* SealantClient;

  const resourceRuntime = yield* ResourceRuntime;

  const sessions = yield* SessionsRepo;

  const processes = yield* SessionProcessesRepo;

  const services = yield* ServicesRepo;

  const serviceForwards = yield* ServiceForwardsRepo;

  const serviceHost = yield* ServiceHost;

  const forwardAdapter = yield* ForwardAdapter;

  const removalFences = yield* RemovalFencesRepo;
  const { owned } = yield* SessionPrincipals;
  const { noteLaunchWords } = yield* SessionWords;
  const { renewWorkspaceLease } = yield* ExecutorWiring;
  const { retirementRefusalFor } = yield* ExecutorLayouts;
  const { clearStop, readServiceView, withServiceLifecycle, recordStop } = yield* ServiceLifecycles;
  const { startAsPerson, workspaceForSupportingProcess } = yield* WorkspaceProvisioning;
  const { serviceIsLive } = yield* ConversationState;
  const { markProcessExited, closeProcessPty, notStopped } = yield* ProcessExits;
  const { previewUrlFor, recipePlanFrom, recipePlanOf, filePreviewOf } = yield* ServiceRecipes;
  const {
    getOrCreateService,
    bindServiceForward,
    recordReadiness,
    liveServiceNamed,
    awaitAdoptedPort,
    recordObservation,
    attemptReadyOf,
    dependencyAddressesOf,
    beginAdoption,
  } = yield* ServiceRecords;
  const { dependencyLaunches, runPlanSetup, servicePlans, stopPlans } = yield* ServicePlanRegistry;
  const { reconcileSession } = yield* SessionReconciles;
  const { watchProcess } = yield* ProcessWatch;

  /**
   * A supervised Service is ready when its port answers — poll the
   * forward until it does, and treat the command dying first as the
   * failure it is. A slow starter that outlives the wait is not an
   * error: it surfaces as `unreachable` until it listens. A refusal that
   * will not change (the workspace gone, no standing, the owner exited)
   * ends the wait at once, with its reason. Each probe gets only the time
   * left, so a hanging dial cannot stretch the wait.
   */
  /** The session's status now; null when it could not be read. */
  const ptyStatusOf = (workspaceId: SealantWorkspaceId, ptyId: string) =>
    sealant.sessionStatus(workspaceId, ptyId).pipe(Effect.orElseSucceed(() => null));

  /** What the session last printed (`ptyOutputTail`), read from its journal. */
  const ptyTailOf = (workspaceId: SealantWorkspaceId, ptyId: string) =>
    ptyOutputTail(sealant.sessionOutputStream(workspaceId, ptyId));

  const awaitServicePort = (
    ptyId: string,
    workspaceId: SealantWorkspaceId,
    workspacePort: number,
    processId: SessionProcessId,
    sessionId: SessionId,
    deadline: number,
    check: ReadyCheck,
  ): Effect.Effect<ReadyVerdict, ServiceStartError> =>
    Effect.gen(function* () {
      const target = portTarget(workspaceId, workspacePort);
      for (;;) {
        const verdict = yield* checkReady(
          forwardAdapter,
          target,
          check,
          Math.max(1, deadline - clock.currentTimeMillisUnsafe()),
        );
        if (
          verdict._tag === "Ready" ||
          (verdict.issue !== null && forwardStartupAction(verdict.issue) === "stop")
        ) {
          return verdict;
        }
        // A Stop or a restart ended the attempt: whatever finishes the start reads it ended.
        const row = yield* processes.byId(processId);
        if (row === null || row.exitedAt !== null) return verdict;
        const status = yield* ptyStatusOf(workspaceId, ptyId);
        if (status !== null && status.status !== "running" && status.status !== "starting") {
          yield* markProcessExited(processId, "exited", status.exitCode ?? null);
          yield* reconcileSession(sessionId, { sweep: false }).pipe(
            Effect.catchTag("SessionNotFoundError", () => Effect.void),
          );
          const tail = yield* ptyTailOf(workspaceId, ptyId);
          return yield* new ServiceStartError({
            message:
              `The command exited (code ${status.exitCode ?? "unknown"}) before :${workspacePort} answered.` +
              (tail === "" ? "" : `\n--- output ---\n${tail}`),
          });
        }
        if (clock.currentTimeMillisUnsafe() >= deadline) return verdict;
        yield* Effect.sleep("500 millis");
      }
    });

  const openAttemptOf = Effect.fn("SessionEngine.openServiceAttempt")(function* (start: {
    readonly session: Session;
    readonly workspace: WorkspaceRef;
    readonly service: Service;
    readonly argv: ReadonlyArray<string>;
    readonly launch: ServiceLaunch;
    readonly filePreview: string | null;
    readonly dependencies: ReadonlyArray<DependencyAddress>;
    readonly runsAs: string | null;
    readonly launchCorrelationId: string | null;
    readonly beforeOpen?: Effect.Effect<void, ServiceStartError>;
  }) {
    const { session, workspace, service, argv, launch, runsAs } = start;
    const resourceLauncher = runsAs ?? session.ownerUserId;
    const preparedResources: Prepared =
      resourceLauncher === null
        ? { env: {}, views: [] }
        : yield* resourceRuntime.prepare({
            projectId: session.projectId,
            worktreeId: session.worktreeId,
            workspaceId: workspace.id,
            launcher: resourceLauncher,
            service: service.name,
            dependencies: launch.depends,
            recipeEnv: launch.env,
          });
    if (preparedResources.refusal !== undefined) {
      return yield* new ServiceStartError({
        message: preparedResources.refusal,
        ...(preparedResources.resourceStopped !== undefined
          ? { resourceStopped: preparedResources.resourceStopped }
          : {}),
      });
    }
    if (preparedResources.notReady !== undefined && preparedResources.notReady.length > 0)
      yield* noteLaunchWords(
        session.id,
        `${service.name} · ${preparedResources.notReady.join(" · ")}`,
      ).pipe(
        Effect.ignore({
          log: "Warn",
          message: "session engine: note launch words failed; skipped",
        }),
      );
    if (start.beforeOpen !== undefined) yield* start.beforeOpen;
    const previewUrl = yield* previewUrlFor(session, service, start.filePreview);
    const workspaceId = SealantWorkspaceId.make(workspace.id);
    const attempts = yield* processes.listForService(service.id);
    const attempt = yield* processes.create({
      sessionId: service.sessionId,
      sealantWorkspaceId: workspaceId,
      sealantSessionId: null,
      sealantRunId: null,
      serviceId: service.id,
      attemptOrdinal:
        attempts.reduce((largest, prior) => Math.max(largest, prior.attemptOrdinal ?? 0), 0) + 1,
      kind: "service",
      label: service.name,
      argv,
      status: "starting",
      launchCorrelationId: start.launchCorrelationId,
      launch,
    });
    yield* services.setCurrentAttempt(service.id, attempt.id);
    const pty = yield* startAsPerson(session, workspace, Effect.succeed(runsAs), "shell").pipe(
      Effect.tap((startAs) =>
        startAs === null || runsAs === null
          ? Effect.void
          : services.setStartedBy(service.id, runsAs),
      ),
      Effect.flatMap((startAs) => Effect.succeed({ startAs, resources: preparedResources.env })),
      Effect.flatMap(({ startAs, resources }) => {
        const cwd = serviceCwdOf(launch.cwd);
        return sealant.openSession(workspace.id, argv, {
          ...(cwd === undefined ? {} : { cwd }),
          env: serviceProcessEnv({
            resources,
            recipe: preparedResources.recipeEnv ?? launch.env,
            port: service.workspacePort,
            previewUrl,
            dependencies: start.dependencies,
            person: startAs?.env ?? {},
          }),
          ...(startAs === null ? {} : { user: startAs.user }),
        });
      }),
      // However the open ended, an attempt with no PTY on its row is one nothing would end.
      Effect.onExit((exit) =>
        Exit.isSuccess(exit) ? Effect.void : markProcessExited(attempt.id, "exited", null),
      ),
    );
    // The PTY just opened is this attempt's until its row names it: any end before that closes
    // it and ends the attempt.
    yield* untilRecorded(
      () =>
        closeProcessPty(workspaceId, pty.id).pipe(
          Effect.andThen(markProcessExited(attempt.id, "exited", null)),
        ),
      (unrecorded) =>
        unrecorded.record(
          processes.setSealantSessionId(attempt.id, pty.id, SealantRunId.make(pty.runId)),
        ),
    );
    yield* renewWorkspaceLease(service.sessionId, workspaceId);
    yield* reconcileSession(service.sessionId, { sweep: false }).pipe(
      Effect.catchTag("SessionNotFoundError", () => Effect.void),
    );
    yield* forkSealantBackground(
      watchProcess((yield* processes.byId(attempt.id)) ?? attempt),
      scope,
    );
    return {
      attempt,
      pty,
      workspaceId,
      ready: {
        timeoutMs: launch.ready.timeoutMs,
        check: readyCheckOf(launch.ready, service, previewUrl),
      },
    };
  });

  const openServiceAttemptAsOwner = (start: Parameters<typeof openAttemptOf>[0]) =>
    owned(start.service.sessionId)(openAttemptOf(start));

  /**
   * The first half of a start, under the lifecycle permit: the Service row, its new attempt and
   * the process. The readiness wait runs outside the permit (`awaitAttemptReady`), so a slow
   * starter never holds up another Service's stop; the second half takes the permit again.
   */
  const beginServiceStartBody = Effect.fnUntraced(function* (
    sessionId: SessionId,
    start: ServiceStart,
    cause: AcceptedStart,
    startId: string | null,
  ) {
    const session = yield* sessions.byId(sessionId);
    if (isLegacyBench(session)) {
      return yield* new LegacyBenchReadOnlyError({ sessionId });
    }
    if (start.beforeAttempt !== undefined) yield* start.beforeAttempt;
    const workspace = yield* workspaceForSupportingProcess(session);
    const workspaceId = SealantWorkspaceId.make(workspace.id);
    // A Service runs as the person who started it, across restarts (docs/adr/0016).
    const runsAs = serviceRunsAs(cause) ?? session.ownerUserId;
    // Nothing new starts in an executor being replaced, and only its launcher's while it is
    // marked to retire (decision 14).
    const retired = yield* retirementRefusalFor(workspaceId, runsAs);
    if (retired !== null) {
      return yield* new WorkspaceRetiringError({ message: retired });
    }
    const { launch } = start;
    const label = start.name ?? launch.argv[0] ?? "service";
    const service = yield* getOrCreateService(
      sessionId,
      label,
      start.port,
      start.protocol,
      start.browserScheme,
      start.declarationSource,
      launch,
    );
    // A start id names one start of this Service: a second start under it would make "the
    // attempt this start began" two attempts. The key is the Service and the id, so another
    // Service's ids, or another person's, are neither seen nor refused here.
    const launchCorrelationId =
      startId === null ? null : serviceStartCorrelation(service.id, startId);
    if (
      launchCorrelationId !== null &&
      (yield* processes.listForService(service.id)).some(
        (earlier) => earlier.launchCorrelationId === launchCorrelationId,
      )
    ) {
      return yield* new ServiceStartError({
        message: "This start id was used by an earlier start of this Service; send a new one.",
      });
    }
    const opened = yield* openServiceAttemptAsOwner({
      session,
      workspace,
      service,
      argv: launch.argv,
      launch,
      filePreview: start.filePreview,
      dependencies: start.dependencies,
      runsAs,
      launchCorrelationId,
      ...(start.beforeAttempt === undefined ? {} : { beforeOpen: start.beforeAttempt }),
    });
    // Once its attempt is live: the preview's rule decides whether it selects this Service.
    yield* clearStop(service.id, cause);
    return { ...opened, service };
  });

  const awaitAttemptReady = (
    started: Effect.Success<ReturnType<typeof beginServiceStart>>,
  ): Effect.Effect<ReadyVerdict | null, ServiceStartError> =>
    Effect.gen(function* () {
      const { service, attempt, pty, workspaceId, ready } = started;
      if (service.transport === "tcp") {
        return yield* awaitServicePort(
          pty.id,
          workspaceId,
          service.workspacePort,
          attempt.id,
          service.sessionId,
          clock.currentTimeMillisUnsafe() + ready.timeoutMs,
          ready.check,
        );
      }
      yield* Effect.sleep("1500 millis");
      const early = yield* ptyStatusOf(workspaceId, pty.id);
      if (early !== null && early.status !== "running" && early.status !== "starting") {
        yield* markProcessExited(attempt.id, "exited", early.exitCode ?? null);
        const tail = yield* ptyTailOf(workspaceId, pty.id);
        return yield* new ServiceStartError({
          message:
            `The command exited (code ${early.exitCode ?? "unknown"}) immediately.` +
            (tail === "" ? "" : `\n--- output ---\n${tail}`),
        });
      }
      return null;
    });

  /**
   * The second half, under the permit again. An attempt that ended, or was replaced, while it
   * waited is left as whatever ended it left it: nothing is bound for it. UDP, which has no
   * check, counts as up once its process outlived the first moments (`verdict` null).
   */
  const finishServiceStart = Effect.fnUntraced(function* (
    started: Effect.Success<ReturnType<typeof beginServiceStart>>,
    verdict: ReadyVerdict | null,
    forward: "rebind" | "keep-bound",
  ) {
    const { service, attempt, workspaceId } = started;
    const current = yield* processes.byId(attempt.id);
    const latest = yield* services.byId(service.id);
    if (
      current === null ||
      current.exitedAt !== null ||
      latest === null ||
      latest.currentAttemptId !== attempt.id
    ) {
      return { view: yield* readServiceView(service.id), outcome: { _tag: "Ended" } as const };
    }
    yield* processes.setStatus(attempt.id, "running");
    const currentForward =
      forward === "rebind" || latest.currentForwardId === null
        ? null
        : yield* serviceForwards.byId(latest.currentForwardId);
    const forwardId =
      currentForward !== null && currentForward.state === "bound"
        ? currentForward.id
        : yield* bindServiceForward(
            service.id,
            workspaceId,
            service.workspacePort,
            service.transport,
          );
    if (verdict !== null) yield* recordReadiness(service.id, attempt.id, forwardId, verdict);
    return {
      view: yield* readServiceView(service.id),
      outcome: verdict === null ? ({ _tag: "Ready" } as const) : outcomeOf(verdict),
    };
  });

  const beginServiceStart: typeof beginServiceStartBody = (sessionId, ...rest) =>
    whileAdmitted(removalFences, sessionId, beginServiceStartBody(sessionId, ...rest));

  const runServiceStart = (
    sessionId: SessionId,
    start: ServiceStart,
    cause: AcceptedStart,
    startId: string | null,
    onBegun: (service: Service) => Effect.Effect<void> = () => Effect.void,
  ) =>
    Effect.gen(function* () {
      const started = yield* withServiceLifecycle(
        beginServiceStart(sessionId, start, cause, startId),
      );
      yield* onBegun(started.service);
      const verdict = yield* awaitAttemptReady(started);
      return yield* withServiceLifecycle(finishServiceStart(started, verdict, "rebind"));
    });

  const runService = (
    sessionId: SessionId,
    argv: ReadonlyArray<string>,
    workspacePort: number,
    name: string | null,
    protocol: "tcp" | "udp",
    browserScheme: ServiceBrowserScheme,
    declarationSource: ServiceDeclarationSource,
    cause: AcceptedStart,
    startId: string | null,
  ) =>
    runServiceStart(
      sessionId,
      {
        name,
        port: workspacePort,
        protocol,
        browserScheme,
        declarationSource,
        launch: explicitLaunch(argv),
        filePreview: null,
        dependencies: [],
      },
      cause,
      startId,
    ).pipe(Effect.map(({ view }) => view));

  /**
   * A dependency already live, met where its own start would have left it: its attempt
   * answered its `ready` rule, or is checked against it now, within its own timeout and outside
   * the permit; an adopted one has its port looked at again. Nothing read back from an earlier
   * run's observation counts.
   */
  const awaitLiveService = Effect.fnUntraced(function* (
    live: NonNullable<Effect.Success<ReturnType<typeof liveServiceNamed>>>,
    recipe: ServiceRecipe,
  ) {
    const { service, attempt } = live;
    if (attempt === null) {
      const forward =
        service.currentForwardId === null
          ? null
          : yield* serviceForwards.byId(service.currentForwardId);
      if (forward === null || service.transport === "udp") return { _tag: "Ready" } as const;
      // An adoption has no attempt to record its rule: the recipe's is the one it ran under.
      const verdict = yield* awaitAdoptedPort(
        forward.sealantWorkspaceId,
        service.workspacePort,
        recipe.ready.timeoutMs,
      );
      yield* recordObservation(service.id, forward.id, verdict);
      return outcomeOf(verdict);
    }
    if (service.transport === "udp" || (yield* processes.reached(attempt.id))) {
      return { _tag: "Ready" } as const;
    }
    const ptyId = attempt.sealantSessionId;
    if (ptyId === null) return { _tag: "NotReady", reason: "its process has not started" } as const;
    // The workspace and the PTY read first: one sealant no longer knows fails here.
    yield* sealant.workspaceStatus(attempt.sealantWorkspaceId);
    yield* sealant.sessionStatus(attempt.sealantWorkspaceId, ptyId);
    const ready = yield* attemptReadyOf(service, attempt.id);
    const verdict = yield* awaitServicePort(
      ptyId,
      attempt.sealantWorkspaceId,
      service.workspacePort,
      attempt.id,
      service.sessionId,
      clock.currentTimeMillisUnsafe() + ready.timeoutMs,
      ready.check,
    );
    return yield* withServiceLifecycle(
      Effect.gen(function* () {
        const latest = yield* services.byId(service.id);
        const current = yield* processes.byId(attempt.id);
        if (
          latest === null ||
          latest.currentAttemptId !== attempt.id ||
          current === null ||
          current.exitedAt !== null
        ) {
          return { _tag: "Ended" } as const;
        }
        const forward =
          latest.currentForwardId === null
            ? null
            : yield* serviceForwards.byId(latest.currentForwardId);
        yield* recordReadiness(
          service.id,
          attempt.id,
          forward !== null && forward.state === "bound" ? forward.id : null,
          verdict,
        );
        return outcomeOf(verdict);
      }),
    );
  });

  /** One dependency that is not running is left out; a lookup that fails refuses. */
  const attemptDependencyAddressesOf = (attemptId: SessionProcessId | null, sessionId: SessionId) =>
    (attemptId === null
      ? Effect.succeed([])
      : Effect.map(processes.launchOf(attemptId), (launch) => launch?.depends ?? [])
    ).pipe(
      Effect.flatMap((names) => dependencyAddressesOf(sessionId, names)),
      Effect.mapError(
        (error) =>
          new ServiceStartError({
            message: `the addresses of the Service's dependencies could not be read, so it was not started · ${error.message}`,
          }),
      ),
    );

  /**
   * One recipe of a plan, started or met: a dependency already live is waited for (never
   * started again), an adopt-only recipe is adopted and its port waited for, and anything else
   * starts. The Service asked for is always started: one live by now is refused as a name
   * taken, as any start of it is.
   */
  const startPlanStep = Effect.fnUntraced(function* (
    sessionId: SessionId,
    step: PlannedRecipe,
    role: "dependency" | "target",
    filePreview: string | null,
    cause: AcceptedStart,
    startId: string | null,
    onBegun: (service: Service) => Effect.Effect<void>,
    beforeAttempt: Effect.Effect<void, ServiceStartError> = Effect.void,
  ) {
    const { recipe, launch } = step;
    const declarationSource =
      recipe.source === "file" ? ("recipe-file" as const) : ("recipe-project" as const);
    const live =
      role === "target"
        ? null
        : yield* withServiceLifecycle(liveServiceNamed(sessionId, recipe.name));
    if (live !== null) {
      yield* onBegun(live.service);
      return {
        view: yield* readServiceView(live.service.id),
        outcome: yield* awaitLiveService(live, recipe),
        reused: true,
      };
    }
    if (launch === null) {
      const adopted = yield* withServiceLifecycle(
        Effect.andThen(
          beforeAttempt,
          beginAdoption(
            sessionId,
            recipe.port,
            recipe.name,
            recipe.protocol,
            recipe.browserScheme,
            declarationSource,
            { host: recipe.host, address: recipe.address },
          ),
        ),
      );
      yield* onBegun(adopted.service);
      if (recipe.protocol === "udp") {
        return {
          view: yield* readServiceView(adopted.service.id),
          outcome: { _tag: "Ready" } as const,
          reused: false,
        };
      }
      const verdict = yield* awaitAdoptedPort(
        adopted.workspaceId,
        recipe.port,
        recipe.ready.timeoutMs,
      );
      yield* recordObservation(adopted.service.id, adopted.forwardId, verdict);
      return {
        view: yield* readServiceView(adopted.service.id),
        outcome: outcomeOf(verdict),
        reused: false,
      };
    }
    const started = yield* runServiceStart(
      sessionId,
      {
        name: recipe.name,
        port: recipe.port,
        protocol: recipe.protocol,
        browserScheme: recipe.browserScheme,
        declarationSource,
        launch,
        filePreview,
        dependencies: yield* dependencyAddressesOf(sessionId, launch.depends),
        beforeAttempt,
      },
      cause,
      startId,
      onBegun,
    );
    return { ...started, reused: false };
  });

  /** A dependency another plan is launching: met once that launch is through, by its `ready`. */
  const joinDependency = Effect.fnUntraced(function* (
    sessionId: SessionId,
    step: PlannedRecipe,
    launching: Deferred.Deferred<ServiceId, PlanFailure>,
  ) {
    const { recipe } = step;
    const serviceId = yield* Deferred.await(launching);
    const live = yield* withServiceLifecycle(liveServiceNamed(sessionId, recipe.name));
    return {
      view: yield* readServiceView(serviceId),
      outcome: live === null ? ({ _tag: "Ended" } as const) : yield* awaitLiveService(live, recipe),
      reused: true,
    };
  });

  const dependencyStep = (
    sessionId: SessionId,
    step: PlannedRecipe,
    filePreview: string | null,
    cause: AcceptedStart,
  ) =>
    Effect.suspend(() => {
      const key = `${sessionId} ${step.recipe.name}`;
      const launching = dependencyLaunches.get(key);
      if (launching !== undefined) return joinDependency(sessionId, step, launching);
      const launch = Deferred.makeUnsafe<ServiceId, PlanFailure>();
      dependencyLaunches.set(key, launch);
      const settle = (exit: Exit.Exit<ServiceId, PlanFailure>) =>
        Effect.suspend(() => {
          if (dependencyLaunches.get(key) === launch) dependencyLaunches.delete(key);
          return Deferred.done(launch, exit);
        });
      return startPlanStep(sessionId, step, "dependency", filePreview, cause, null, (service) =>
        Effect.asVoid(settle(Exit.succeed(service.id))),
      ).pipe(
        Effect.onExit((exit) =>
          Exit.isFailure(exit) ? settle(Exit.failCause(exit.cause)) : Effect.void,
        ),
      );
    });

  const runPlan = Effect.fn("SessionEngine.runPlan")(function* (
    plan: ServicePlan,
    steps: ReadonlyArray<PlannedRecipe>,
    filePreview: string | null,
    cause: AcceptedStart,
    startId: string | null,
    setup: PlanSetup,
    runAgain: SetupRunAgain,
  ) {
    const targetStep = steps.at(-1);
    if (targetStep === undefined) return yield* Effect.die(new Error("a plan without its Service"));
    const target = targetStep.recipe;
    const end = (
      state: "failed" | "stopped",
      message: string,
      resourceStopped?: ResourceDependencyStopped,
      setupFailed?: SetupStepFailure,
    ) =>
      Effect.suspend(() =>
        progressTo(plan, new ServiceStartProgress({ ...plan.progress, state, message })),
      ).pipe(
        Effect.andThen(
          Effect.fail(
            new ServiceStartError({
              message,
              ...(resourceStopped === undefined ? {} : { resourceStopped }),
              ...(setupFailed === undefined ? {} : { setupFailed }),
            }),
          ),
        ),
      );
    const stoppedWords = `a Stop came before ${target.name} started`;
    // Its follower admits each command the plan would start, not only the Service's attempt: a
    // preparation that lost its claim starts no setup and no dependency either.
    const admitted = admissionOf(plan).pipe(
      Effect.catch((refusal) =>
        end(plan.refused === "stopped" ? "stopped" : "failed", refusal.message),
      ),
    );
    if (setup._tag === "Declared") {
      yield* admitted;
      const ran = yield* runPlanSetup(plan, setup.setup, cause, runAgain).pipe(Effect.result);
      if (Result.isFailure(ran)) {
        const left = plan.progress.setup;
        if (left !== null && (left.state === "waiting" || left.state === "running")) {
          yield* plan.stopped
            ? setupTo(plan, "stopped", left.step)
            : setupTo(plan, "failed", left.step, ran.failure.message);
        }
        return yield* plan.stopped
          ? end("stopped", stoppedWords)
          : end("failed", ran.failure.message, undefined, ran.failure.setupFailed);
      }
    }
    for (const planned of steps.slice(0, -1)) {
      const dependency = planned.recipe;
      if (plan.stopped) return yield* end("stopped", stoppedWords);
      yield* admitted;
      yield* stepTo(plan, dependency.name, "starting");
      const met = yield* dependencyStep(plan.sessionId, planned, filePreview, cause).pipe(
        Effect.result,
      );
      if (Result.isSuccess(met) && met.success.outcome._tag === "Ready") {
        yield* stepTo(plan, dependency.name, met.success.reused ? "reused" : "ready");
        continue;
      }
      if (plan.stopped) {
        yield* stepTo(plan, dependency.name, "stopped");
        return yield* end("stopped", stoppedWords);
      }
      const [state, why] = Result.isFailure(met)
        ? (["failed", met.failure.message] as const)
        : met.success.outcome._tag === "NotReady"
          ? (["not-ready", met.success.outcome.reason] as const)
          : (["stopped", "it was stopped before it answered"] as const);
      yield* stepTo(plan, dependency.name, state, why);
      return yield* end(
        "failed",
        `${dependency.name} did not start, so ${target.name} was not started · ${why}`,
        Result.isFailure(met) && met.failure instanceof ServiceStartError
          ? met.failure.resourceStopped
          : undefined,
      );
    }
    if (plan.stopped) return yield* end("stopped", stoppedWords);
    const started = yield* startPlanStep(
      plan.sessionId,
      targetStep,
      "target",
      filePreview,
      cause,
      startId,
      (service) =>
        Effect.sync(() => {
          plan.target = service.id;
        }).pipe(Effect.andThen(stepTo(plan, target.name, "starting"))),
      admissionOf(plan),
    ).pipe(
      // A start that died ends its plan's step as a failed one does, never left `starting`.
      onFailureOrDefect((failure) =>
        stepTo(plan, target.name, plan.stopped ? "stopped" : "failed", failureWords(failure)).pipe(
          Effect.andThen(
            Effect.suspend(() =>
              progressTo(
                plan,
                new ServiceStartProgress({
                  ...plan.progress,
                  state: plan.stopped ? "stopped" : "failed",
                  message: failureWords(failure),
                }),
              ),
            ),
          ),
        ),
      ),
    );
    const { outcome } = started;
    yield* outcome._tag === "Ready"
      ? stepTo(plan, target.name, "ready")
      : outcome._tag === "NotReady"
        ? stepTo(plan, target.name, "not-ready", outcome.reason)
        : stepTo(plan, target.name, "stopped");
    yield* progressTo(
      plan,
      new ServiceStartProgress({
        ...plan.progress,
        state: outcome._tag === "Ended" ? "stopped" : "started",
      }),
    );
    return { view: started.view, outcome } satisfies PlanEnd;
  });

  /**
   * The plan `startId` names in the session, begun now unless one under it is still kept: a
   * caller with the same start id follows that plan to its end. A plan whose follower lost its
   * claim never started its Service, and a new one takes its place.
   */
  const beginRecipePlan = Effect.fnUntraced(function* (
    session: Session,
    name: string,
    cause: AcceptedStart,
    startId: string | null,
    planned: Effect.Success<ReturnType<typeof recipePlanFrom>>,
    setupAgain: boolean,
    follower: PlanFollower | null,
  ) {
    const sessionId = session.id;
    const { declared, recipePlan } = planned;
    const { steps, setup } = recipePlan;
    if (setup._tag === "Refused" && cause.kind === "system") {
      return yield* new ServiceStartError({
        message: `${planned.fileName} refuses [setup], so ${name} is not started automatically: ${setup.line}`,
      });
    }
    const key = planKey(sessionId, startId ?? crypto.randomUUID());
    const kept = servicePlans.get(key);
    if (kept !== undefined && kept.refused !== "claim-lost") {
      if (follower !== null && kept.progress.state === "running") kept.follower = follower;
      return kept;
    }
    // Before any dependency starts: a refused start leaves nothing new running.
    if ((yield* liveServiceNamed(sessionId, name)) !== null) {
      return yield* new ServiceBindError({
        message: `A live Service named "${name}" already exists in this session — stop it or pick another name.`,
      });
    }
    const plan: ServicePlan = {
      sessionId,
      names: new Set(steps.map((step) => step.recipe.name)),
      progress: new ServiceStartProgress({
        service: name,
        state: "running",
        steps: steps.map(
          ({ recipe }) =>
            new ServiceStartStep({
              name: recipe.name,
              port: recipe.port,
              state: "waiting",
              reason: null,
            }),
        ),
        message: null,
        setup:
          setup._tag === "None"
            ? null
            : setup._tag === "Refused"
              ? new ServiceStartSetup({ state: "refused", step: null, reason: setup.line })
              : new ServiceStartSetup({ state: "waiting", step: null, reason: null }),
      }),
      stopped: false,
      stopping: Deferred.makeUnsafe<void>(),
      target: null,
      done: Deferred.makeUnsafe<PlanEnd, PlanFailure>(),
      previewable: steps.at(-1)?.recipe.browserScheme === "http",
      follower,
      refused: null,
    };
    servicePlans.set(key, plan);
    yield* runPlan(
      plan,
      steps,
      declared.preview?.service ?? null,
      cause,
      startId,
      setup,
      cause.kind === "system" ? "never" : setupAgain ? "always" : "after-failure",
    ).pipe(
      Effect.scoped,
      withSealantRequestPriority(cause.kind === "system" ? "normal" : "interactive"),
      Effect.onExit((exit) =>
        Deferred.done(plan.done, exit).pipe(
          Effect.andThen(Effect.sleep(Duration.millis(SERVICE_PLAN_KEPT_MS))),
          Effect.andThen(
            Effect.sync(() => {
              if (servicePlans.get(key) === plan) servicePlans.delete(key);
            }),
          ),
          forkSealantBackground(scope),
        ),
      ),
      forkSealantBackground(scope),
    );
    return plan;
  });

  const runServiceRecipe = Effect.fn("SessionEngine.runServiceRecipe")(function* (
    sessionId: SessionId,
    name: string,
    cause: AcceptedStart,
    startId: string | null,
    setupAgain = false,
  ) {
    const session = yield* sessions.byId(sessionId);
    const planned = yield* recipePlanOf(session, name);
    const plan = yield* beginRecipePlan(session, name, cause, startId, planned, setupAgain, null);
    const settled = yield* Deferred.await(plan.done).pipe(
      Effect.timeoutOption(Duration.millis(SERVICE_START_HOLD_MS)),
    );
    const withSetup = (view: ServiceView) =>
      new ServiceView({ ...view, setup: plan.progress.setup });
    if (Option.isSome(settled)) return withSetup(settled.value.view);
    // Held long enough: the start goes on without its request.
    if (plan.target !== null) return withSetup(yield* readServiceView(plan.target));
    const setupState = plan.progress.setup?.state;
    if (setupState === "waiting" || setupState === "running") {
      return yield* new ServiceStartUnderWayError({
        message: `${name} waits on setup, which has not finished yet · the start goes on · mend service list`,
      });
    }
    const waiting = plan.progress.steps.find((step) => step.state === "starting");
    return yield* new ServiceStartUnderWayError({
      message: `${name} waits on ${waiting?.name ?? "its dependencies"}, which has not answered yet · the start goes on · mend service list`,
    });
  });

  const restartServiceUnlocked = Effect.fnUntraced(function* (
    serviceId: ServiceId,
    cause: AcceptedStart,
    filePreview: string | null,
    dependencies: ReadonlyArray<DependencyAddress>,
    pausedAttempt?: SessionProcess,
  ) {
    const service = yield* services.byId(serviceId);
    if (service === null) return yield* new ServiceNotFoundError({ processId: serviceId });
    const previous =
      service.currentAttemptId === null
        ? (pausedAttempt ?? null)
        : yield* processes.byId(service.currentAttemptId);
    if (previous === null || previous.argv.length === 0) {
      return yield* new ServiceStartError({
        message: "An adopted Service has no recorded command to restart.",
      });
    }
    // Resolve the retained workspace before committing a new live-attempt row. A failed
    // lookup therefore leaves nothing for boot recovery or the one-live-attempt index.
    const workspace = yield* sealant
      .workspaceStatus(previous.sealantWorkspaceId)
      .pipe(Effect.as<WorkspaceRef>({ id: previous.sealantWorkspaceId }));
    const session = yield* sessions
      .byId(service.sessionId)
      .pipe(
        Effect.mapError(
          () => new ServiceStartError({ message: "The Service's session no longer exists." }),
        ),
      );
    yield* serviceHost.sever(service.id, "service-restarting");
    if (previous.exitedAt === null && previous.sealantSessionId !== null) {
      if (!(yield* closeProcessPty(previous.sealantWorkspaceId, previous.sealantSessionId))) {
        yield* notStopped(previous);
        return yield* new StopNotObservedError({
          reason: "service-attempt-running",
          message: "the Service's running attempt could not be stopped · nothing restarted",
        });
      }
      yield* markProcessExited(previous.id, "stopped", null);
    }
    const replayed = {
      ...((yield* processes.launchOf(previous.id)) ?? DEFAULT_SERVICE_LAUNCH),
      argv: previous.argv,
    };
    const opened = yield* openServiceAttemptAsOwner({
      session,
      workspace,
      service,
      argv: replayed.argv,
      launch: replayed,
      filePreview,
      dependencies,
      runsAs: yield* services.startedByOf(service.id),
      launchCorrelationId: null,
    });
    yield* clearStop(service.id, cause);
    return { ...opened, service };
  });

  const restartService = (
    serviceId: ServiceId,
    cause: AcceptedStart,
    pausedAttempt?: SessionProcess,
  ) =>
    Effect.gen(function* () {
      // The file is read before the permit: in capture mode that is an exec in the workspace.
      const service = yield* services.byId(serviceId);
      const filePreview =
        service === null || service.browserScheme === "http"
          ? null
          : yield* sessions.byId(service.sessionId).pipe(
              Effect.flatMap(filePreviewOf),
              Effect.orElseSucceed(() => null),
            );
      const dependencies =
        service === null
          ? []
          : yield* attemptDependencyAddressesOf(
              pausedAttempt?.id ?? service.currentAttemptId,
              service.sessionId,
            );
      const started = yield* withServiceLifecycle(
        Effect.gen(function* () {
          // A person may already have restarted it after publication released the fence.
          if (
            pausedAttempt !== undefined &&
            (yield* services.byId(serviceId))?.currentAttemptId !== null
          )
            return null;
          return yield* restartServiceUnlocked(
            serviceId,
            cause,
            filePreview,
            dependencies,
            pausedAttempt,
          );
        }),
      );
      if (started === null) return yield* readServiceView(serviceId);
      const verdict = yield* awaitAttemptReady(started);
      const { view } = yield* withServiceLifecycle(
        finishServiceStart(started, verdict, "keep-bound"),
      );
      return view;
    });

  const stopServiceUnlocked = Effect.fn("SessionEngine.stopService")(function* (
    serviceId: ServiceId,
  ) {
    const service = yield* services.byId(serviceId);
    if (service === null) return yield* new ServiceNotFoundError({ processId: serviceId });
    const attempt =
      service.currentAttemptId === null ? null : yield* processes.byId(service.currentAttemptId);
    yield* serviceHost.sever(service.id, "service-stopping");
    if (attempt !== null && attempt.exitedAt === null) {
      if (
        attempt.sealantSessionId !== null &&
        !(yield* closeProcessPty(attempt.sealantWorkspaceId, attempt.sealantSessionId))
      ) {
        // Still running: recorded live, its pointers kept, so a stop again reaches it.
        yield* notStopped(attempt);
        return yield* readServiceView(service.id);
      }
      yield* markProcessExited(attempt.id, "stopped", null);
    }
    yield* serviceHost.stop(service.id);
    if (service.currentForwardId !== null) {
      yield* serviceForwards.markClosed(service.currentForwardId);
      yield* services.compareAndSetCurrentForward(service.id, service.currentForwardId, null);
    }
    if (service.currentAttemptId !== null) {
      yield* services.compareAndSetCurrentAttempt(service.id, service.currentAttemptId, null);
    }
    yield* reconcileSession(service.sessionId, { sweep: true }).pipe(
      Effect.catchTag("SessionNotFoundError", () => Effect.void),
    );
    return yield* readServiceView(service.id);
  });

  const stopService = (serviceId: ServiceId, cause: ServiceStopCause) =>
    services.byId(serviceId).pipe(
      Effect.flatMap((service) =>
        service === null
          ? Effect.void
          : stopPlans(service.sessionId, service.name, WORKSPACE_STOP).pipe(
              Effect.catchTag("SessionNotFoundError", () => Effect.void),
            ),
      ),
      Effect.andThen(recordStop(serviceId, cause)),
      Effect.andThen(withServiceLifecycle(stopServiceUnlocked(serviceId))),
    );

  const stopServices = Effect.fn("SessionEngine.stopServices")(function* (
    sessionId: SessionId,
    cause: ServiceStopCause,
  ) {
    yield* sessions.byId(sessionId);
    yield* stopPlans(sessionId, null, cause);
    let stopped = 0;
    for (const service of yield* services.listForSession(sessionId)) {
      if (!(yield* serviceIsLive(service))) continue;
      yield* stopService(service.id, cause).pipe(
        Effect.catchTag("ServiceNotFoundError", () => Effect.void),
      );
      stopped += 1;
    }
    return stopped;
  });
  return {
    stopServices,
    runServiceRecipe,
    runService,
    stopService,
    restartService,
    beginRecipePlan,
    stopServiceUnlocked,
    openServiceAttemptAsOwner,
    attemptDependencyAddressesOf,
    awaitServicePort,
  };
});

/** What ServiceStarts offers the rest of the engine. */
export interface ServiceStartsShape {
  readonly stopServices: (
    sessionId: SessionId,
    cause: ServiceStopCause,
  ) => Effect.Effect<number, SessionNotFoundError>;
  readonly runServiceRecipe: (
    sessionId: SessionId,
    name: string,
    cause: AcceptedStart,
    startId: string | null,
    setupAgain?: boolean,
  ) => Effect.Effect<ServiceView, PlanFailure | ServiceStartUnderWayError>;
  readonly runService: (
    sessionId: SessionId,
    argv: ReadonlyArray<string>,
    workspacePort: number,
    name: string | null,
    protocol: "tcp" | "udp",
    browserScheme: ServiceBrowserScheme,
    declarationSource: ServiceDeclarationSource,
    cause: AcceptedStart,
    startId: string | null,
  ) => Effect.Effect<
    ServiceView,
    | SessionNotFoundError
    | ServiceBindError
    | SealantPlatformError
    | SessionNotLiveError
    | EngineRefusal
    | LegacyBenchReadOnlyError
    | ServiceStartError
  >;
  readonly stopService: (
    serviceId: ServiceId,
    cause: ServiceStopCause,
  ) => Effect.Effect<ServiceView, ServiceNotFoundError>;
  readonly restartService: (
    serviceId: ServiceId,
    cause: AcceptedStart,
    pausedAttempt?: SessionProcess,
  ) => Effect.Effect<
    ServiceView,
    | ServiceBindError
    | SealantPlatformError
    | EngineRefusal
    | ServiceStartError
    | ServiceNotFoundError
  >;
  readonly beginRecipePlan: (
    session: Session,
    name: string,
    cause: AcceptedStart,
    startId: string | null,
    planned: {
      declared: ServiceDeclarations;
      recipePlan: {
        readonly _tag: "Planned";
        readonly steps: ReadonlyArray<PlannedRecipe>;
        readonly setup: PlanSetup;
      };
      fileName: string;
    },
    setupAgain: boolean,
    follower: PlanFollower | null,
  ) => Effect.Effect<ServicePlan, ServiceBindError | ServiceStartError>;
  readonly stopServiceUnlocked: (
    serviceId: ServiceId,
  ) => Effect.Effect<ServiceView, ServiceNotFoundError>;
  readonly openServiceAttemptAsOwner: (
    start: Parameters<
      (start: {
        readonly session: Session;
        readonly workspace: WorkspaceRef;
        readonly service: Service;
        readonly argv: ReadonlyArray<string>;
        readonly launch: ServiceLaunch;
        readonly filePreview: string | null;
        readonly dependencies: ReadonlyArray<DependencyAddress>;
        readonly runsAs: string | null;
        readonly launchCorrelationId: string | null;
        readonly beforeOpen?: Effect.Effect<void, ServiceStartError>;
      }) => Effect.Effect<
        {
          attempt: SessionProcess;
          pty: OpenedSession;
          workspaceId: SealantWorkspaceId;
          ready: { timeoutMs: number; check: ReadyCheck };
        },
        SealantPlatformError | EngineRefusal | ServiceStartError
      >
    >[0],
  ) => Effect.Effect<
    {
      attempt: SessionProcess;
      pty: OpenedSession;
      workspaceId: SealantWorkspaceId;
      ready: { timeoutMs: number; check: ReadyCheck };
    },
    SealantPlatformError | EngineRefusal | ServiceStartError
  >;
  readonly attemptDependencyAddressesOf: (
    attemptId: SessionProcessId | null,
    sessionId: SessionId,
  ) => Effect.Effect<DependencyAddress[], ServiceStartError>;
  readonly awaitServicePort: (
    ptyId: string,
    workspaceId: SealantWorkspaceId,
    workspacePort: number,
    processId: SessionProcessId,
    sessionId: SessionId,
    deadline: number,
    check: ReadyCheck,
  ) => Effect.Effect<ReadyVerdict, ServiceStartError>;
}

/**
 * Starting a workspace's services and their recipes' plans, one attempt at a time, and stopping
 * them.
 */
export class ServiceStarts extends Context.Service<ServiceStarts, ServiceStartsShape>()(
  "@mend/sessions/engine/ServiceStarts",
) {
  static readonly make: Effect.Effect<
    ServiceStartsShape,
    never,
    ServiceStartsRequirementsNoDeps | Scope.Scope
  > = build;
  static readonly layerNoDeps: Layer.Layer<ServiceStarts, never, ServiceStartsRequirementsNoDeps> =
    Layer.effect(this, this.make);
  static readonly layer: Layer.Layer<ServiceStarts, never, ServiceStartsRequirements> =
    this.layerNoDeps.pipe(
      Layer.provide(
        Layer.mergeAll(
          SessionPrincipals.layer,
          SessionWords.layer,
          ExecutorWiring.layer,
          ExecutorLayouts.layer,
          ServiceLifecycles.layer,
          WorkspaceProvisioning.layer,
          ConversationState.layer,
          ProcessExits.layer,
          ServiceRecipes.layer,
          ServiceRecords.layer,
          ServicePlanRegistry.layer,
          SessionReconciles.layer,
          ProcessWatch.layer,
        ),
      ),
    );
}
