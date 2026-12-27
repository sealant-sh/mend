import {
  type SessionNotFoundError,
  whileAdmitted,
  SessionProcessesRepo,
  SessionProcessObservationsRepo,
  ServicesRepo,
  SessionsRepo,
  ServiceForwardsRepo,
  RemovalFencesRepo,
  type HarnessLayoutsRepo,
  type OrganizationSettingsRepo,
  type SessionChannelTokensRepo,
  type UserAgentLoginsRepo,
  type OrganizationsRepo,
  type SessionHistoryRepo,
  type UserGitAuthorRepo,
  type ConversationAdmissionsRepo,
  type ConversationDispatchRepo,
  type ConversationSteersRepo,
  type ConversationTurnsRepo,
  type ConversationItemsRepo,
  type ConversationRequestsRepo,
  type ConversationTerminalTurnsRepo,
  type ConversationProtocolStateRepo,
  type BoatKeysRepo,
  type UserDotfilesRepo,
  type SkillsRepo,
  type PiProfilesRepo,
  type AgentMemoryRepo,
  type SecretFilesRepo,
  type McpServersRepo,
  type DopplerRepo,
  type ScreensRepo,
  ProjectRepositories,
  type ProjectsRepo,
  type WorktreesRepo,
  type ImportedConversationsRepo,
  type ReferencesRepo,
  type ProjectMountsRepo,
  type ProjectLinksRepo,
  type SessionRepositoriesRepo,
  type FoldersRepo,
  type InstanceRolesRepo,
  type ProjectEnvironmentRepo,
  type ProjectSecretsRepo,
  type ProjectClusterBindingsRepo,
  type ProjectServiceRecipesRepo,
  type HotWorkspacesRepo,
  type SetupRunsRepo,
  type SessionRunsRepo,
  type SessionPagesRepo,
  type ServiceObservationsRepo,
  type PreviewsRepo,
  type WorktreeChangesRepo,
  type CheckpointsRepo,
  type EventPublisher,
  type OrganizationMembersRepo,
  type PreviewControlsRepo,
  type ExecutorRetirementsRepo,
  type LinuxIdentitiesRepo,
  type SharedConversationsRepo,
  type AgentMemoryHomesRepo,
  type CaptureRetentionRepo,
  type SessionLifecycleRepo,
  type SessionExecutorsRepo,
  type SessionListsRepo,
  type SessionLaunchRecordsRepo,
  type SessionCaptureDrainsRepo,
  type SessionCaptureObservationsRepo,
  type SessionExecutorEvidenceRepo,
  type SessionRecoveryReadsRepo,
} from "@mend/db";
import {
  SealantWorkspaceId,
  type SessionProcessId,
  type SessionId,
  SealantRunId,
} from "@mend/domain";
import {
  type Session,
  type Service,
  type ServiceLaunch,
  serviceRunsAs,
  serviceStartCorrelation,
  type ServiceBrowserScheme,
  type ServiceDeclarationSource,
  ServiceView,
  type SessionProcess,
  type HistoryAdmissionRefusedError,
  serviceRepositoryOf,
} from "@mend/domain/workbench";
import { type NetworkConfig } from "@mend/network";
import {
  type WorkspaceRef,
  type SealantPlatformError,
  type OpenedSession,
  forkSealantBackground,
  type PersonLayoutPlatform,
  type SealantPlatformServices,
  SealantProcesses,
} from "@mend/sealant";
import {
  type DeploymentConfig,
  type DotfilesStore,
  type SourcePolicy,
  type SecretCipher,
  type MendKeys,
  type AgentBridge,
} from "@mend/store";
import { Effect, Exit, Clock, Context, Layer, Scope } from "effect";

import { type AccessPolicyStore } from "../../access-policy.ts";
import { type CaptureRuntime, type CaptureDrainPolicy } from "../../capture-runtime.ts";
import { type DotfilesCloner } from "../../dotfiles.ts";
import { portTarget, forwardStartupAction, ForwardAdapter } from "../../forward.ts";
import { type HarnessLayoutConfig } from "../../harness-layout-steps.ts";
import { type ProtocolHost } from "../../protocol-host.ts";
import { type Prepared, ResourceRuntime } from "../../resources/runtime.ts";
import { type ResourceStatusReads } from "../../resources/status-reads.ts";
import { ServiceBindError, type ServiceHost } from "../../service-host.ts";
import {
  type ReadyCheck,
  type ReadyVerdict,
  checkReady,
  type DependencyAddress,
  serviceCwdOf,
  serviceProcessEnv,
  readyCheckOf,
  explicitLaunch,
  type PreviewUrls,
} from "../../service-launch.ts";
import { type SessionRepository } from "../../session-repository.ts";
import { type SessionSocketHost } from "../../session-socket.ts";
import { type WorkspaceCaller } from "../../workspace-caller.ts";
import { type WorkspaceGitHooks } from "../../workspace-git-hooks.ts";
import { type WorktreeReads } from "../../worktree-reads.ts";
import { ProcessWatch } from "../drains/process-watch.ts";
import { SessionReconciles } from "../drains/session-reconciles.ts";
import {
  ServiceStartError,
  LegacyBenchReadOnlyError,
  type SessionNotLiveError,
} from "../errors.ts";
import { type AcceptedStart } from "../executors.ts";
import { ExecutorLayouts } from "../executors/layouts.ts";
import { ServiceLifecycles } from "../executors/service-lifecycles.ts";
import { ExecutorWiring } from "../executors/wiring.ts";
import { memoizedLayer } from "../memoized-layer.ts";
import { SessionPrincipals } from "../principals.ts";
import { PersonDeliveries } from "../provisioning/person-delivery.ts";
import { WorkspaceFiles } from "../provisioning/workspace-files.ts";
import { WorkspaceRetiringError, type EngineRefusal } from "../refusals.ts";
import { ptyOutputTail, type ServiceStart, outcomeOf } from "../service-starts.ts";
import { type SessionScopeRegistry } from "../session-scope-registry.ts";
import { SessionWords } from "../session-words.ts";
import { untilRecorded } from "../unrecorded.ts";
import { isLegacyBench } from "../workspace-services.ts";
import { ProcessExits } from "../workspace-services/process-exits.ts";
import { ServiceRecipes } from "../workspace-services/service-recipes.ts";
import { ServiceRecords } from "../workspace-services/service-records.ts";

/** One start of a session's Service: its process opened as the owner, its port awaited, and its row and forward recorded once it is ready. */
export interface ServiceAttemptsShape {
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
    | LegacyBenchReadOnlyError
    | SessionNotFoundError
    | ServiceStartError
    | SealantPlatformError
    | EngineRefusal
    | SessionNotLiveError
    | ServiceBindError
    | HistoryAdmissionRefusedError
  >;
  readonly openServiceAttemptAsOwner: (start: {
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
    ServiceStartError | SealantPlatformError | EngineRefusal
  >;
  readonly awaitServicePort: (
    ptyId: string,
    workspaceId: SealantWorkspaceId,
    workspacePort: number,
    processId: SessionProcessId,
    sessionId: SessionId,
    deadline: number,
    check: ReadyCheck,
  ) => Effect.Effect<ReadyVerdict, ServiceStartError>;
  readonly runServiceStart: (
    sessionId: SessionId,
    start: ServiceStart,
    cause: AcceptedStart,
    startId: string | null,
    onBegun?: (service: Service) => Effect.Effect<void>,
  ) => Effect.Effect<
    {
      view: ServiceView;
      outcome:
        | { readonly _tag: "NotReady"; readonly reason: string }
        | { readonly _tag: "Ended" }
        | { readonly _tag: "Ready" };
    },
    | LegacyBenchReadOnlyError
    | SessionNotFoundError
    | ServiceStartError
    | SealantPlatformError
    | EngineRefusal
    | HistoryAdmissionRefusedError
    | SessionNotLiveError
    | ServiceBindError
  >;
  readonly awaitAttemptReady: (started: {
    service: Service;
    attempt: SessionProcess;
    pty: OpenedSession;
    workspaceId: SealantWorkspaceId;
    ready: { timeoutMs: number; check: ReadyCheck };
  }) => Effect.Effect<ReadyVerdict | null, ServiceStartError>;
  /**
   * The second half, under the permit again. An attempt that ended, or was replaced, while it
   * waited is left as whatever ended it left it: nothing is bound for it. UDP, which has no
   * check, counts as up once its process outlived the first moments (`verdict` null).
   */
  readonly finishServiceStart: (
    started: {
      service: Service;
      attempt: SessionProcess;
      pty: OpenedSession;
      workspaceId: SealantWorkspaceId;
      ready: { timeoutMs: number; check: ReadyCheck };
    },
    verdict: ReadyVerdict | null,
    forward: "rebind" | "keep-bound",
  ) => Effect.Effect<
    {
      view: ServiceView;
      outcome:
        | { readonly _tag: "NotReady"; readonly reason: string }
        | { readonly _tag: "Ended" }
        | { readonly _tag: "Ready" };
    },
    ServiceBindError
  >;
}

/** One start of a session's Service: its process opened as the owner, its port awaited, and its row and forward recorded once it is ready. */
export class ServiceAttempts extends Context.Service<ServiceAttempts, ServiceAttemptsShape>()(
  "@mend/sessions/engine/service-starts/ServiceAttempts",
) {
  static readonly make: Effect.Effect<
    ServiceAttemptsShape,
    never,
    | Scope.Scope
    | SealantPlatformServices
    | ResourceRuntime
    | ServicesRepo
    | ServiceForwardsRepo
    | ForwardAdapter
    | RemovalFencesRepo
    | SessionPrincipals
    | SessionWords
    | ExecutorWiring
    | ExecutorLayouts
    | ServiceLifecycles
    | PersonDeliveries
    | WorkspaceFiles
    | ProcessExits
    | ServiceRecipes
    | ServiceRecords
    | SessionReconciles
    | ProcessWatch
    | SessionsRepo
    | SessionProcessObservationsRepo
    | SessionProcessesRepo
  > = Effect.gen(function* () {
    // Capture the layer's clock for synchronous protocol callbacks as well as engine effects.
    // Epoch milliseconds remain comparable with persisted records and platform timestamps.
    const clock = yield* Clock.Clock;
    const scope = yield* Effect.scope;
    const sealantProcesses = yield* SealantProcesses;
    const resourceRuntime = yield* ResourceRuntime;
    const sessions = yield* SessionsRepo;
    const processes = yield* SessionProcessesRepo;
    const sessionProcessObservations = yield* SessionProcessObservationsRepo;
    const services = yield* ServicesRepo;
    const serviceForwards = yield* ServiceForwardsRepo;
    const forwardAdapter = yield* ForwardAdapter;
    const removalFences = yield* RemovalFencesRepo;
    const { owned } = yield* SessionPrincipals;
    const { noteLaunchWords } = yield* SessionWords;
    const { renewWorkspaceLease } = yield* ExecutorWiring;
    const { retirementRefusalFor } = yield* ExecutorLayouts;
    const { clearStop, readServiceView, withServiceLifecycle } = yield* ServiceLifecycles;
    const { startAsPerson } = yield* PersonDeliveries;
    const { workspaceForSupportingProcess } = yield* WorkspaceFiles;
    const { markProcessExited, closeProcessPty } = yield* ProcessExits;
    const { previewUrlFor } = yield* ServiceRecipes;
    const { getOrCreateService, bindServiceForward, recordReadiness } = yield* ServiceRecords;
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
      sealantProcesses.sessionStatus(workspaceId, ptyId).pipe(Effect.orElseSucceed(() => null));

    /** What the session last printed (`ptyOutputTail`), read from its journal. */
    const ptyTailOf = (workspaceId: SealantWorkspaceId, ptyId: string) =>
      ptyOutputTail(sealantProcesses.sessionOutputStream(workspaceId, ptyId));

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
          return sealantProcesses.openSession(workspace.id, argv, {
            ...(cwd === undefined ? {} : { cwd }),
            env: serviceProcessEnv({
              resources,
              recipe: preparedResources.recipeEnv ?? launch.env,
              port: service.workspacePort,
              previewUrl,
              dependencies: start.dependencies,
              repository: serviceRepositoryOf(service.name),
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
            sessionProcessObservations.setSealantSessionId(
              attempt.id,
              pty.id,
              SealantRunId.make(pty.runId),
            ),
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

    const beginServiceStart = (...args: Parameters<typeof beginServiceStartBody>) =>
      whileAdmitted(removalFences, args[0], beginServiceStartBody(...args));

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

    return ServiceAttempts.of({
      runService,
      openServiceAttemptAsOwner,
      awaitServicePort,
      runServiceStart,
      awaitAttemptReady,
      finishServiceStart,
    });
  });
  static readonly layerNoDeps: Layer.Layer<
    ServiceAttempts,
    never,
    | SealantPlatformServices
    | ResourceRuntime
    | ServicesRepo
    | ServiceForwardsRepo
    | ForwardAdapter
    | RemovalFencesRepo
    | SessionPrincipals
    | SessionWords
    | ExecutorWiring
    | ExecutorLayouts
    | ServiceLifecycles
    | PersonDeliveries
    | WorkspaceFiles
    | ProcessExits
    | ServiceRecipes
    | ServiceRecords
    | SessionReconciles
    | ProcessWatch
    | SessionsRepo
    | SessionProcessObservationsRepo
    | SessionProcessesRepo
  > = Layer.effect(this, this.make);
  static readonly layer: Layer.Layer<
    ServiceAttempts,
    never,
    | SealantPlatformServices
    | ResourceRuntime
    | ServicesRepo
    | ServiceForwardsRepo
    | ForwardAdapter
    | RemovalFencesRepo
    | WorkspaceCaller
    | SessionScopeRegistry
    | DeploymentConfig
    | OrganizationSettingsRepo
    | CaptureRuntime
    | NetworkConfig
    | SessionChannelTokensRepo
    | UserAgentLoginsRepo
    | UserGitAuthorRepo
    | PersonLayoutPlatform
    | HarnessLayoutConfig
    | ResourceStatusReads
    | CaptureDrainPolicy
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
    | WorktreesRepo
    | ImportedConversationsRepo
    | ReferencesRepo
    | ProjectMountsRepo
    | ProjectLinksRepo
    | SessionRepositoriesRepo
    | FoldersRepo
    | SourcePolicy
    | InstanceRolesRepo
    | AccessPolicyStore
    | ProjectEnvironmentRepo
    | ProjectSecretsRepo
    | ProjectClusterBindingsRepo
    | SecretCipher
    | ProjectServiceRecipesRepo
    | HotWorkspacesRepo
    | SetupRunsRepo
    | SessionRepository
    | SessionRunsRepo
    | SessionPagesRepo
    | ServiceObservationsRepo
    | ServiceHost
    | WorktreeChangesRepo
    | WorktreeReads
    | CheckpointsRepo
    | MendKeys
    | AgentBridge
    | EventPublisher
    | PreviewUrls
    | ProtocolHost
    | WorkspaceGitHooks
    | SessionSocketHost
    | OrganizationsRepo
    | OrganizationMembersRepo
    | PreviewsRepo
    | PreviewControlsRepo
    | HarnessLayoutsRepo
    | ExecutorRetirementsRepo
    | LinuxIdentitiesRepo
    | SharedConversationsRepo
    | AgentMemoryRepo
    | AgentMemoryHomesRepo
    | SessionHistoryRepo
    | CaptureRetentionRepo
    | SessionLifecycleRepo
    | SessionsRepo
    | SessionExecutorsRepo
    | SessionListsRepo
    | SessionLaunchRecordsRepo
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
    | ProjectRepositories
  > = memoizedLayer(() =>
    this.layerNoDeps.pipe(
      Layer.provide(
        Layer.mergeAll(
          ProcessExits.layer,
          SessionReconciles.layer,
          SessionWords.layer,
          ServiceRecipes.layer,
          PersonDeliveries.layer,
          WorkspaceFiles.layer,
          ExecutorWiring.layer,
          ProcessWatch.layer,
          SessionPrincipals.layer,
          ExecutorLayouts.layer,
          ServiceRecords.layer,
          ServiceLifecycles.layer,
        ),
      ),
    ),
  );
}
