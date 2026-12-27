import {
  type SessionNotFoundError,
  SessionProcessesRepo,
  ServicesRepo,
  SessionsRepo,
  ServiceForwardsRepo,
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
  type RemovalFencesRepo,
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
  type SessionProcessObservationsRepo,
  type OrganizationMembersRepo,
  type PreviewControlsRepo,
  type LinuxIdentitiesRepo,
  type SharedConversationsRepo,
  type ExecutorRetirementsRepo,
  type AgentMemoryHomesRepo,
  type CaptureRetentionRepo,
  type SessionListsRepo,
  type SessionExecutorsRepo,
  type SessionLifecycleRepo,
  type SessionLaunchRecordsRepo,
  type SessionCaptureDrainsRepo,
  type SessionCaptureObservationsRepo,
  type SessionExecutorEvidenceRepo,
  type SessionRecoveryReadsRepo,
} from "@mend/db";
import { type SessionId, type ServiceId } from "@mend/domain";
import {
  ServiceView,
  type SessionProcess,
  DEFAULT_SERVICE_LAUNCH,
  type ServiceStopCause,
} from "@mend/domain/workbench";
import { type NetworkConfig } from "@mend/network";
import {
  type WorkspaceRef,
  type SealantPlatformError,
  type PersonLayoutPlatform,
  type SealantPlatformServices,
  SealantWorkspaces,
} from "@mend/sealant";
import {
  type DeploymentConfig,
  type DotfilesStore,
  type SourcePolicy,
  type SecretCipher,
  type MendKeys,
  type AgentBridge,
} from "@mend/store";
import { Effect, Context, Layer } from "effect";

import { type AccessPolicyStore } from "../../access-policy.ts";
import { type CaptureRuntime, type CaptureDrainPolicy } from "../../capture-runtime.ts";
import { type DotfilesCloner } from "../../dotfiles.ts";
import { type ForwardAdapter } from "../../forward.ts";
import { type HarnessLayoutConfig } from "../../harness-layout-steps.ts";
import { type ProtocolHost } from "../../protocol-host.ts";
import { type ResourceRuntime } from "../../resources/runtime.ts";
import { type ResourceStatusReads } from "../../resources/status-reads.ts";
import { ServiceBindError, ServiceHost } from "../../service-host.ts";
import { type DependencyAddress, type PreviewUrls } from "../../service-launch.ts";
import { type SessionRepository } from "../../session-repository.ts";
import { type SessionSocketHost } from "../../session-socket.ts";
import { type WorkspaceCaller } from "../../workspace-caller.ts";
import { type WorkspaceGitHooks } from "../../workspace-git-hooks.ts";
import { type WorktreeReads } from "../../worktree-reads.ts";
import { SessionLiveness } from "../conversation-state/session-liveness.ts";
import { SessionReconciles } from "../drains/session-reconciles.ts";
import { ServiceStartError, ServiceNotFoundError } from "../errors.ts";
import { type AcceptedStart } from "../executors.ts";
import { ServiceLifecycles } from "../executors/service-lifecycles.ts";
import { memoizedLayer } from "../memoized-layer.ts";
import { StopNotObservedError, type EngineRefusal } from "../refusals.ts";
import { WORKSPACE_STOP } from "../service-starts.ts";
import { type SessionScopeRegistry } from "../session-scope-registry.ts";
import { ProcessExits } from "../workspace-services/process-exits.ts";
import { ServicePlanRegistry } from "../workspace-services/service-plan-registry.ts";
import { ServiceRecipes } from "../workspace-services/service-recipes.ts";
import { ServiceAttempts } from "./service-attempts.ts";
import { ServiceDependencies } from "./service-dependencies.ts";

/** A session's Services restarted and stopped, one or all of them. */
export interface ServiceStopsShape {
  readonly stopServices: (
    sessionId: SessionId,
    cause: ServiceStopCause,
  ) => Effect.Effect<number, SessionNotFoundError>;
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
    | ServiceStartError
    | SealantPlatformError
    | EngineRefusal
    | ServiceBindError
    | ServiceNotFoundError
  >;
  readonly stopServiceUnlocked: (
    serviceId: ServiceId,
  ) => Effect.Effect<ServiceView, ServiceNotFoundError>;
}

/** A session's Services restarted and stopped, one or all of them. */
export class ServiceStops extends Context.Service<ServiceStops, ServiceStopsShape>()(
  "@mend/sessions/engine/service-starts/ServiceStops",
) {
  static readonly make: Effect.Effect<
    ServiceStopsShape,
    never,
    | SealantPlatformServices
    | ServicesRepo
    | ServiceForwardsRepo
    | ServiceHost
    | ServiceLifecycles
    | SessionLiveness
    | ProcessExits
    | ServiceRecipes
    | ServicePlanRegistry
    | SessionReconciles
    | ServiceAttempts
    | ServiceDependencies
    | SessionsRepo
    | SessionProcessesRepo
  > = Effect.gen(function* () {
    const sealantWorkspaces = yield* SealantWorkspaces;
    const sessions = yield* SessionsRepo;
    const processes = yield* SessionProcessesRepo;
    const services = yield* ServicesRepo;
    const serviceForwards = yield* ServiceForwardsRepo;
    const serviceHost = yield* ServiceHost;
    const { clearStop, readServiceView, withServiceLifecycle, recordStop } =
      yield* ServiceLifecycles;
    const { serviceIsLive } = yield* SessionLiveness;
    const { markProcessExited, closeProcessPty, notStopped } = yield* ProcessExits;
    const { filePreviewOf } = yield* ServiceRecipes;
    const { stopPlans } = yield* ServicePlanRegistry;
    const { reconcileSession } = yield* SessionReconciles;
    const { openServiceAttemptAsOwner, awaitAttemptReady, finishServiceStart } =
      yield* ServiceAttempts;
    const { attemptDependencyAddressesOf } = yield* ServiceDependencies;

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
      const workspace = yield* sealantWorkspaces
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

    return ServiceStops.of({ stopServices, stopService, restartService, stopServiceUnlocked });
  });
  static readonly layerNoDeps: Layer.Layer<
    ServiceStops,
    never,
    | SealantPlatformServices
    | ServicesRepo
    | ServiceForwardsRepo
    | ServiceHost
    | ServiceLifecycles
    | SessionLiveness
    | ProcessExits
    | ServiceRecipes
    | ServicePlanRegistry
    | SessionReconciles
    | ServiceAttempts
    | ServiceDependencies
    | SessionsRepo
    | SessionProcessesRepo
  > = Layer.effect(this, this.make);
  static readonly layer: Layer.Layer<
    ServiceStops,
    never,
    | WorkspaceCaller
    | PreviewUrls
    | ForwardAdapter
    | WorkspaceGitHooks
    | SessionSocketHost
    | (
        | SealantPlatformServices
        | SessionsRepo
        | SessionProcessesRepo
        | ServicesRepo
        | ServiceForwardsRepo
        | ServiceHost
        | HarnessLayoutsRepo
        | SessionScopeRegistry
        | DeploymentConfig
        | OrganizationSettingsRepo
        | CaptureRuntime
        | NetworkConfig
        | SessionChannelTokensRepo
        | UserAgentLoginsRepo
        | OrganizationsRepo
        | SessionHistoryRepo
        | UserGitAuthorRepo
        | PersonLayoutPlatform
        | HarnessLayoutConfig
        | ResourceStatusReads
        | ConversationAdmissionsRepo
        | ConversationDispatchRepo
        | ConversationSteersRepo
        | ConversationTurnsRepo
        | ConversationItemsRepo
        | ConversationRequestsRepo
        | ConversationTerminalTurnsRepo
        | ConversationProtocolStateRepo
        | CaptureDrainPolicy
        | BoatKeysRepo
        | UserDotfilesRepo
        | DotfilesStore
        | DotfilesCloner
        | SkillsRepo
        | PiProfilesRepo
        | AgentMemoryRepo
        | SecretFilesRepo
        | McpServersRepo
        | DopplerRepo
        | ScreensRepo
        | ProjectsRepo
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
        | PreviewsRepo
        | WorktreeChangesRepo
        | WorktreeReads
        | CheckpointsRepo
        | MendKeys
        | AgentBridge
        | EventPublisher
        | ProtocolHost
      )
    | OrganizationMembersRepo
    | PreviewControlsRepo
    | LinuxIdentitiesRepo
    | SharedConversationsRepo
    | ExecutorRetirementsRepo
    | AgentMemoryHomesRepo
    | CaptureRetentionRepo
    | SessionListsRepo
    | SessionExecutorsRepo
    | SessionLifecycleRepo
    | SessionLaunchRecordsRepo
    | SessionCaptureDrainsRepo
    | SessionCaptureObservationsRepo
    | SessionExecutorEvidenceRepo
    | SessionProcessObservationsRepo
    | SessionRecoveryReadsRepo
    | ProjectRepositories
  > = memoizedLayer(() =>
    this.layerNoDeps.pipe(
      Layer.provide(
        Layer.mergeAll(
          ProcessExits.layer,
          ServiceLifecycles.layer,
          ServiceRecipes.layer,
          SessionReconciles.layer,
          ServicePlanRegistry.layer,
          SessionLiveness.layer,
          ServiceAttempts.layer,
          ServiceDependencies.layer,
        ),
      ),
    ),
  );
}
