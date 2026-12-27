import {
  whileAdmitted,
  RemovalFencesRepo,
  SessionsRepo,
  type SessionNotFoundError,
  type ProjectNotFoundError,
  ProjectRepositories,
  type ProjectsRepo,
  type WorktreesRepo,
  type SessionRunsRepo,
  type SessionProcessesRepo,
  type PreviewsRepo,
  type HarnessLayoutsRepo,
  type ConversationAdmissionsRepo,
  type ConversationDispatchRepo,
  type ConversationSteersRepo,
  type ConversationTurnsRepo,
  type ConversationItemsRepo,
  type ConversationRequestsRepo,
  type ConversationTerminalTurnsRepo,
  type ConversationProtocolStateRepo,
  type HotWorkspacesRepo,
  type AgentMemoryRepo,
  type ServiceForwardsRepo,
  type SetupRunsRepo,
  type CheckpointsRepo,
  type WorktreeChangesRepo,
  type InstanceRolesRepo,
  type ServicesRepo,
  type OrganizationsRepo,
  type SessionChannelTokensRepo,
  type UserAgentLoginsRepo,
  type SessionHistoryRepo,
  type UserGitAuthorRepo,
  type BoatKeysRepo,
  type UserDotfilesRepo,
  type SkillsRepo,
  type PiProfilesRepo,
  type SecretFilesRepo,
  type McpServersRepo,
  type DopplerRepo,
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
  type ProjectServiceRecipesRepo,
  type SessionPagesRepo,
  type ServiceObservationsRepo,
  type EventPublisher,
  type SessionGitOpsRepo,
  type OrganizationSettingsRepo,
  type MessageSettingsRepo,
  type SessionProcessObservationsRepo,
  type OrganizationMembersRepo,
  type PreviewControlsRepo,
  type ExecutorRetirementsRepo,
  type LinuxIdentitiesRepo,
  type SharedConversationsRepo,
  type AgentMemoryHomesRepo,
  type SessionRollbacksRepo,
  type CaptureRetentionRepo,
  type SessionLifecycleRepo,
  type SessionListsRepo,
  type SessionExecutorsRepo,
  type SessionCaptureDrainsRepo,
  type SessionLaunchRecordsRepo,
  type SessionCaptureObservationsRepo,
  type SessionExecutorEvidenceRepo,
  type SessionRecoveryReadsRepo,
  type SessionControlEventsRepo,
} from "@mend/db";
import type { SessionId, ServiceId, SessionProcessId, AgentTurnId, PreviewId } from "@mend/domain";
import type {
  ServiceBrowserScheme,
  ServiceView,
  ServiceStartCause,
  ServiceRecipe,
  ServiceDeclarations,
  ServiceStartProgress,
  ServiceStopCause,
  PreviewStartRequest,
  PreviewPreparationHold,
  PreviewPrepared,
  HistoryAdmissionRefusedError,
} from "@mend/domain/workbench";
import type { NetworkConfig } from "@mend/network";
import {
  withInteractiveSealant,
  type SealantPlatformError,
  type PersonLayoutPlatform,
  type SealantPlatformServices,
} from "@mend/sealant";
import type {
  SourcePolicy,
  MendKeys,
  AgentBridge,
  DotfilesStore,
  SecretCipher,
  DeploymentConfig,
} from "@mend/store";
import { Effect, Fiber, Layer, Scope, Context } from "effect";

import type { AccessPolicyStore, AccessPolicies } from "../../access-policy.ts";
import type { CaptureDrainPolicy, CaptureRuntime } from "../../capture-runtime.ts";
import type { DotfilesCloner } from "../../dotfiles.ts";
import type { ForwardAdapter } from "../../forward.ts";
import type { HarnessLayoutConfig } from "../../harness-layout-steps.ts";
import type { WorkspaceHostUserNamespaces } from "../../host-user-namespaces.ts";
import type { ProtocolHost } from "../../protocol-host.ts";
import type { ProtocolTurns } from "../../protocol-host/turns.ts";
import type { RecipeFileError } from "../../recipes.ts";
import type { ResourceRuntime } from "../../resources/runtime.ts";
import type { ResourceStatusReads } from "../../resources/status-reads.ts";
import type { ServiceBindError, ServiceHost } from "../../service-host.ts";
import type { PreviewUrls } from "../../service-launch.ts";
import type { SessionRepository } from "../../session-repository.ts";
import type { SessionSocketHost } from "../../session-socket.ts";
import type { WorkspaceCaller } from "../../workspace-caller.ts";
import type { WorkspaceGitHooks } from "../../workspace-git-hooks.ts";
import type { WorktreeReads } from "../../worktree-reads.ts";
import { SYSTEM_START } from "../deliveries.ts";
import type {
  SessionNotLiveError,
  LegacyBenchReadOnlyError,
  ServiceStartError,
  ServiceStartUnderWayError,
  ServiceNotFoundError,
  PreviewStartDeclined,
  PreviewStartRefused,
} from "../errors.ts";
import { LaunchGating } from "../launches/gate.ts";
import { ProcessOwnership } from "../launches/process-ownership.ts";
import { memoizedLayer } from "../memoized-layer.ts";
import { type ComputePlacement } from "../placement/index.ts";
import { SessionPrincipals } from "../principals.ts";
import type { EngineRefusal } from "../refusals.ts";
import { planKey } from "../service-starts.ts";
import { ServiceAttempts } from "../service-starts/service-attempts.ts";
import { ServicePlanRuns } from "../service-starts/service-plan-runs.ts";
import { ServiceStops } from "../service-starts/service-stops.ts";
import { IdlePreviewStops } from "../services-and-previews/idle-preview-stops.ts";
import { PreviewPreparations } from "../services-and-previews/preview-preparations.ts";
import { PreviewStarts } from "../services-and-previews/preview-starts.ts";
import { SessionProvisioning } from "../session-provisioning.ts";
import type { SessionScopeRegistry } from "../session-scope-registry.ts";
import { ServicePlanRegistry } from "../workspace-services/service-plan-registry.ts";
import { ServiceRecipes } from "../workspace-services/service-recipes.ts";
import { ServiceRecords } from "../workspace-services/service-records.ts";
import { interactive } from "./owner-calls.ts";

/** A person's Services and previews in a session's workspace, each start detached from its caller and run as the session's owner. */
export interface ServiceActionsShape {
  /** Stop only the still-selected idle attempt, preserving person controls and active work. */
  readonly stopIdlePreview: (
    previewId: PreviewId,
    attemptId: SessionProcessId,
    idleMs: number,
    beforeStop: Effect.Effect<void>,
  ) => Effect.Effect<boolean>;
  /**
   * Adopt an already-listening workspace port as a Service
   * (docs/SESSION-SERVICES.md): bind a host listener on the private
   * interfaces and pump each accepted connection over a workspace forward.
   * No supervision, no logs — reachability is the whole observation.
   */
  readonly addService: (
    sessionId: SessionId,
    workspacePort: number,
    name: string | null,
    protocol?: "tcp" | "udp",
    browserScheme?: ServiceBrowserScheme,
  ) => Effect.Effect<
    ServiceView,
    | SessionNotFoundError
    | SessionNotLiveError
    | LegacyBenchReadOnlyError
    | SealantPlatformError
    | EngineRefusal
    | ServiceBindError
    | HistoryAdmissionRefusedError
  >;
  /**
   * Start and supervise a Service (docs/SESSION-SERVICES.md): a PTY-backed
   * command in the session's workspace with its own record (= its logs),
   * awaited until the declared port answers, then exposed like an adopted
   * Service. Never occupies an agent tool call.
   */
  readonly runService: (
    sessionId: SessionId,
    argv: ReadonlyArray<string>,
    workspacePort: number,
    name: string | null,
    protocol?: "tcp" | "udp",
    browserScheme?: ServiceBrowserScheme,
    /**
     * Who asked: a person runs it as them in a person-layout executor, restarts too (docs/adr/
     * 0016), and their Start lets requests start its preview again (ADR 0017). Mend's when absent.
     */
    cause?: ServiceStartCause,
    /** The client's id for this start; the attempt carries `serviceStartCorrelation(startId)`. */
    startId?: string,
  ) => Effect.Effect<
    ServiceView,
    | SessionNotFoundError
    | SessionNotLiveError
    | LegacyBenchReadOnlyError
    | SealantPlatformError
    | EngineRefusal
    | ServiceBindError
    | ServiceStartError
    | HistoryAdmissionRefusedError
  >;
  /**
   * The session's declared Services: its worktree's `mend.toml` plus the project's recipes.
   * The file is read beside the worktree when this deployment co-locates it, else from the
   * session's live workspace (capture mode); with no live workspace there the file is not
   * observable and only the project's recipes answer.
   */
  readonly listServiceRecipes: (
    sessionId: SessionId,
  ) => Effect.Effect<
    ReadonlyArray<ServiceRecipe>,
    | SessionNotFoundError
    | ProjectNotFoundError
    | RecipeFileError
    | SealantPlatformError
    | EngineRefusal
  >;
  /**
   * The same file read whole (ADR 0017, delivery 9): the recipes that list, each refused one
   * with the key it names, the keys this Mend ignores, and `[preview]`.
   */
  readonly serviceDeclarations: (
    sessionId: SessionId,
  ) => Effect.Effect<
    ServiceDeclarations,
    | SessionNotFoundError
    | ProjectNotFoundError
    | RecipeFileError
    | SealantPlatformError
    | EngineRefusal
  >;
  /**
   * Resolve and launch a declared recipe on the server so its provenance cannot be forged,
   * after the recipes it `depends` on; a dependency already live in this session is reused. A
   * dependency that fails or never answers stops the plan; the ones already started keep running.
   */
  readonly runServiceRecipe: (
    sessionId: SessionId,
    name: string,
    /**
     * Who asked: a person runs it as them in a person-layout executor, restarts too (docs/adr/
     * 0016), and their Start lets requests start its preview again (ADR 0017).
     */
    cause: ServiceStartCause,
    /** The client's id for this start; the attempt carries `serviceStartCorrelation(startId)`. */
    startId?: string,
    /** Run `[setup]` even where it already succeeded for its fingerprint. */
    options?: { readonly setupAgain?: boolean },
  ) => Effect.Effect<
    ServiceView,
    | SessionNotFoundError
    | SessionNotLiveError
    | LegacyBenchReadOnlyError
    | SealantPlatformError
    | EngineRefusal
    | ServiceBindError
    | ServiceStartError
    | ServiceStartUnderWayError
    | HistoryAdmissionRefusedError
  >;
  /**
   * Where a recipe start stands, by the start id its client sent: each recipe of its plan, and
   * how it ended. Null for an id this server has no start under (an older start, a restart).
   */
  readonly serviceStartProgress: (
    sessionId: SessionId,
    startId: string,
  ) => Effect.Effect<ServiceStartProgress | null, SessionNotFoundError>;
  /**
   * Append a process attempt while preserving the stable Service and forward. A person's restart
   * lets requests start its preview again.
   */
  readonly restartService: (
    serviceId: ServiceId,
    cause: ServiceStartCause,
  ) => Effect.Effect<
    ServiceView,
    | ServiceNotFoundError
    | SealantPlatformError
    | EngineRefusal
    | ServiceStartError
    | ServiceBindError
  >;
  /**
   * Stop a Service: end its current attempt, close its forward, release its lease. A Stop by a
   * person (`previewControlDecider`) records first that they stopped its preview, whatever the
   * close then observes.
   */
  readonly stopService: (
    serviceId: ServiceId,
    cause: ServiceStopCause,
  ) => Effect.Effect<ServiceView, ServiceNotFoundError>;
  /**
   * Stop every live Service of the session — the action beside a stopped agent whose Services
   * keep the workspace up (docs/SESSION-SERVICES.md). Each goes as `stopService` goes; once
   * nothing is live the workspace ends as after any last lease. Answers how many it stopped.
   */
  readonly stopServices: (
    sessionId: SessionId,
    cause: ServiceStopCause,
  ) => Effect.Effect<number, SessionNotFoundError>;
  /**
   * A Stop by name that finds no live Service: it ends each start under way in the session that
   * would start `name`, its setup or a dependency included, before that Service has a row. A
   * person's Stop holds on the preview of the Service a start would have started, as
   * `stopService` does. Answers how many it ended.
   */
  readonly stopServiceStarts: (
    sessionId: SessionId,
    name: string,
    cause: ServiceStopCause,
  ) => Effect.Effect<number, SessionNotFoundError>;
  /**
   * Start a stopped preview's Service for a request to it (ADR 0017): its source attempt's
   * command (or its current recipe through setup and dependencies), as its last starter.
   * Co-located workspaces can restart without an agent; capture-backed ones must already be live.
   * Starts once per (preview, revision, source). Answers its attempt once it answered or left
   * `starting`; a start that was accepted keeps going after the caller's deadline.
   */
  readonly ensurePreviewRunning: (
    request: PreviewStartRequest,
    /**
     * Runs only when this request is the one that claims a new launch, inside the permit and the
     * launch's scope: what it holds lasts the launch, and its failure starts nothing.
     */
    claim: Effect.Effect<void, PreviewStartDeclined, Scope.Scope>,
  ) => Effect.Effect<SessionProcessId, PreviewStartRefused | PreviewStartDeclined>;
  /**
   * After a turn that changed the worktree (ADR 0017, "After the agent is done"): start the
   * worktree's `[preview]` Service from the file if nothing runs it, as the turn's sender (else
   * whoever last started it). A preview already running is left alone unless its recipe's
   * launch changed, which starts it again from the file, as the same person. Under the
   * lifecycle permit, just before the Service's attempt begins, the start is admitted again:
   * `hold` still holds, no person's Stop, nothing else running the preview. Answers once the
   * start ended, however it ended; a call for a turn whose start is under way in this process
   * follows that start, by its start id, to the same end.
   */
  readonly preparePreview: (
    sessionId: SessionId,
    turnId: AgentTurnId,
    hold: PreviewPreparationHold,
  ) => Effect.Effect<
    PreviewPrepared,
    SessionNotFoundError | ProjectNotFoundError | SealantPlatformError | EngineRefusal
  >;
}

/** A person's Services and previews in a session's workspace, each start detached from its caller and run as the session's owner. */
export class ServiceActions extends Context.Service<ServiceActions, ServiceActionsShape>()(
  "@mend/sessions/engine/actions/ServiceActions",
) {
  static readonly make: Effect.Effect<
    ServiceActionsShape,
    never,
    | IdlePreviewStops
    | Scope.Scope
    | RemovalFencesRepo
    | SessionPrincipals
    | ServiceRecords
    | ServiceRecipes
    | ServicePlanRegistry
    | ServiceAttempts
    | ServicePlanRuns
    | ServiceStops
    | LaunchGating
    | ProcessOwnership
    | SessionProvisioning
    | PreviewPreparations
    | PreviewStarts
    | SessionsRepo
  > = Effect.gen(function* () {
    const { stopIdlePreview } = yield* IdlePreviewStops;
    const scope = yield* Effect.scope;
    const sessions = yield* SessionsRepo;
    const removalFences = yield* RemovalFencesRepo;
    const { owned } = yield* SessionPrincipals;
    const { addService } = yield* ServiceRecords;
    const { listServiceRecipes } = yield* ServiceRecipes;
    const { servicePlans, stopPlans } = yield* ServicePlanRegistry;
    const { runService } = yield* ServiceAttempts;
    const { runServiceRecipe } = yield* ServicePlanRuns;
    const { restartService, stopService, stopServices } = yield* ServiceStops;
    const { detached } = yield* LaunchGating;
    const { ownedByService } = yield* ProcessOwnership;
    const { acceptStart } = yield* SessionProvisioning;
    const { serviceDeclarations, preparePreview } = yield* PreviewPreparations;
    const { ensurePreviewRunning } = yield* PreviewStarts;

    return ServiceActions.of({
      stopIdlePreview,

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
    });
  });
  static readonly layerNoDeps: Layer.Layer<
    ServiceActions,
    never,
    | IdlePreviewStops
    | RemovalFencesRepo
    | SessionPrincipals
    | ServiceRecords
    | ServiceRecipes
    | ServicePlanRegistry
    | ServiceAttempts
    | ServicePlanRuns
    | ServiceStops
    | LaunchGating
    | ProcessOwnership
    | SessionProvisioning
    | PreviewPreparations
    | PreviewStarts
    | SessionsRepo
  > = Layer.effect(this, this.make);
  static readonly layer: Layer.Layer<
    ServiceActions,
    never,
    | SessionControlEventsRepo
    | SealantPlatformServices
    | ServicesRepo
    | ServiceForwardsRepo
    | ServiceHost
    | WorkspaceCaller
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
    | RemovalFencesRepo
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
    | ResourceRuntime
    | HotWorkspacesRepo
    | SetupRunsRepo
    | SessionRepository
    | SessionRunsRepo
    | SessionPagesRepo
    | ServiceObservationsRepo
    | WorktreeChangesRepo
    | WorktreeReads
    | CheckpointsRepo
    | MendKeys
    | AgentBridge
    | PreviewUrls
    | EventPublisher
    | ForwardAdapter
    | ProtocolHost
    | ProtocolTurns
    | WorkspaceGitHooks
    | SessionSocketHost
    | MessageSettingsRepo
    | WorkspaceHostUserNamespaces
    | AccessPolicies
    | SessionGitOpsRepo
    | (
        | SessionsRepo
        | SessionScopeRegistry
        | DeploymentConfig
        | OrganizationSettingsRepo
        | CaptureRuntime
        | NetworkConfig
      )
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
    | SessionRollbacksRepo
    | CaptureRetentionRepo
    | SessionLifecycleRepo
    | SessionListsRepo
    | SessionExecutorsRepo
    | SessionCaptureDrainsRepo
    | SessionLaunchRecordsRepo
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
      Layer.provide(
        Layer.mergeAll(
          IdlePreviewStops.layer,
          SessionPrincipals.layer,
          ServiceRecords.layer,
          LaunchGating.layer,
          SessionProvisioning.layer,
          ServiceAttempts.layer,
          ServiceRecipes.layer,
          PreviewPreparations.layer,
          ServicePlanRuns.layer,
          ServicePlanRegistry.layer,
          ProcessOwnership.layer,
          ServiceStops.layer,
          PreviewStarts.layer,
        ),
      ),
    ),
  );
}
