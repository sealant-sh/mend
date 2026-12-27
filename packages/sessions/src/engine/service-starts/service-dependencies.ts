import {
  SessionProcessObservationsRepo,
  SessionProcessesRepo,
  ServicesRepo,
  ServiceForwardsRepo,
  type SessionsRepo,
  type ServiceObservationsRepo,
  type PreviewsRepo,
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
  type SessionListsRepo,
  type SessionExecutorsRepo,
  type SessionLaunchRecordsRepo,
  type SessionCaptureDrainsRepo,
  type SessionCaptureObservationsRepo,
  type SessionExecutorEvidenceRepo,
  type SessionRecoveryReadsRepo,
} from "@mend/db";
import { type SessionProcessId, type SessionId, type ServiceId } from "@mend/domain";
import {
  type Service,
  type ServiceRecipe,
  ServiceView,
  type SessionProcess,
} from "@mend/domain/workbench";
import { type NetworkConfig } from "@mend/network";
import {
  type SealantPlatformError,
  type PersonLayoutPlatform,
  type SealantPlatformServices,
  SealantProcesses,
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
import { Effect, Deferred, Clock, Context, Layer } from "effect";

import { type AccessPolicyStore } from "../../access-policy.ts";
import { type CaptureRuntime, type CaptureDrainPolicy } from "../../capture-runtime.ts";
import { type DotfilesCloner } from "../../dotfiles.ts";
import { type ForwardAdapter } from "../../forward.ts";
import { type HarnessLayoutConfig } from "../../harness-layout-steps.ts";
import { type ProtocolHost } from "../../protocol-host.ts";
import { type PlannedRecipe } from "../../recipe-plan.ts";
import { type ResourceRuntime } from "../../resources/runtime.ts";
import { type ResourceStatusReads } from "../../resources/status-reads.ts";
import { type ServiceHost } from "../../service-host.ts";
import { type DependencyAddress, type PreviewUrls } from "../../service-launch.ts";
import { type SessionRepository } from "../../session-repository.ts";
import { type SessionSocketHost } from "../../session-socket.ts";
import { type WorkspaceCaller } from "../../workspace-caller.ts";
import { type WorkspaceGitHooks } from "../../workspace-git-hooks.ts";
import { type WorktreeReads } from "../../worktree-reads.ts";
import { ServiceStartError } from "../errors.ts";
import { ServiceLifecycles } from "../executors/service-lifecycles.ts";
import { memoizedLayer } from "../memoized-layer.ts";
import { outcomeOf } from "../service-starts.ts";
import { type SessionScopeRegistry } from "../session-scope-registry.ts";
import { type PlanFailure } from "../workspace-services.ts";
import { ServiceRecords } from "../workspace-services/service-records.ts";
import { ServiceAttempts } from "./service-attempts.ts";

/** The Services a start depends on: a live one joined and awaited, and the addresses each dependency answers on. */
export interface ServiceDependenciesShape {
  /** One dependency that is not running is left out; a lookup that fails refuses. */
  readonly attemptDependencyAddressesOf: (
    attemptId: SessionProcessId | null,
    sessionId: SessionId,
  ) => Effect.Effect<DependencyAddress[], ServiceStartError>;
  /**
   * A dependency already live, met where its own start would have left it: its attempt
   * answered its `ready` rule, or is checked against it now, within its own timeout and outside
   * the permit; an adopted one has its port looked at again. Nothing read back from an earlier
   * run's observation counts.
   */
  readonly awaitLiveService: (
    live: { service: Service; attempt: SessionProcess | null },
    recipe: ServiceRecipe,
  ) => Effect.Effect<
    | { readonly _tag: "NotReady"; readonly reason: string }
    | { readonly _tag: "Ended" }
    | { readonly _tag: "Ready" },
    ServiceStartError | SealantPlatformError
  >;
  /** A dependency another plan is launching: met once that launch is through, by its `ready`. */
  readonly joinDependency: (
    sessionId: SessionId,
    step: PlannedRecipe,
    launching: Deferred.Deferred<ServiceId, PlanFailure>,
  ) => Effect.Effect<
    {
      view: ServiceView;
      outcome:
        | { readonly _tag: "NotReady"; readonly reason: string }
        | { readonly _tag: "Ready" }
        | { readonly _tag: "Ended" };
      reused: boolean;
    },
    PlanFailure
  >;
}

/** The Services a start depends on: a live one joined and awaited, and the addresses each dependency answers on. */
export class ServiceDependencies extends Context.Service<
  ServiceDependencies,
  ServiceDependenciesShape
>()("@mend/sessions/engine/service-starts/ServiceDependencies") {
  static readonly make: Effect.Effect<
    ServiceDependenciesShape,
    never,
    | SealantPlatformServices
    | ServicesRepo
    | ServiceForwardsRepo
    | ServiceLifecycles
    | ServiceRecords
    | ServiceAttempts
    | SessionProcessObservationsRepo
    | SessionProcessesRepo
  > = Effect.gen(function* () {
    // Capture the layer's clock for synchronous protocol callbacks as well as engine effects.
    // Epoch milliseconds remain comparable with persisted records and platform timestamps.
    const clock = yield* Clock.Clock;
    const sealantWorkspaces = yield* SealantWorkspaces;
    const sealantProcesses = yield* SealantProcesses;
    const sessionProcessObservations = yield* SessionProcessObservationsRepo;
    const processes = yield* SessionProcessesRepo;
    const services = yield* ServicesRepo;
    const serviceForwards = yield* ServiceForwardsRepo;
    const { readServiceView, withServiceLifecycle } = yield* ServiceLifecycles;
    const {
      recordReadiness,
      liveServiceNamed,
      awaitAdoptedPort,
      recordObservation,
      attemptReadyOf,
      dependencyAddressesOf,
    } = yield* ServiceRecords;
    const { awaitServicePort } = yield* ServiceAttempts;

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
      if (service.transport === "udp" || (yield* sessionProcessObservations.reached(attempt.id))) {
        return { _tag: "Ready" } as const;
      }
      const ptyId = attempt.sealantSessionId;
      if (ptyId === null)
        return { _tag: "NotReady", reason: "its process has not started" } as const;
      // The workspace and the PTY read first: one sealant no longer knows fails here.
      yield* sealantWorkspaces.workspaceStatus(attempt.sealantWorkspaceId);
      yield* sealantProcesses.sessionStatus(attempt.sealantWorkspaceId, ptyId);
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
    const attemptDependencyAddressesOf = (
      attemptId: SessionProcessId | null,
      sessionId: SessionId,
    ) =>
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
        outcome:
          live === null ? ({ _tag: "Ended" } as const) : yield* awaitLiveService(live, recipe),
        reused: true,
      };
    });

    return ServiceDependencies.of({
      attemptDependencyAddressesOf,
      awaitLiveService,
      joinDependency,
    });
  });
  static readonly layerNoDeps: Layer.Layer<
    ServiceDependencies,
    never,
    | SealantPlatformServices
    | ServicesRepo
    | ServiceForwardsRepo
    | ServiceLifecycles
    | ServiceRecords
    | ServiceAttempts
    | SessionProcessObservationsRepo
    | SessionProcessesRepo
  > = Layer.effect(this, this.make);
  static readonly layer: Layer.Layer<
    ServiceDependencies,
    never,
    | ServiceForwardsRepo
    | ServicesRepo
    | ServiceHost
    | ServiceObservationsRepo
    | SealantPlatformServices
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
    | WorktreeChangesRepo
    | WorktreeReads
    | CheckpointsRepo
    | MendKeys
    | AgentBridge
    | PreviewUrls
    | ForwardAdapter
    | EventPublisher
    | ProtocolHost
    | WorkspaceCaller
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
    | SessionListsRepo
    | SessionsRepo
    | SessionExecutorsRepo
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
        Layer.mergeAll(ServiceRecords.layer, ServiceAttempts.layer, ServiceLifecycles.layer),
      ),
    ),
  );
}
