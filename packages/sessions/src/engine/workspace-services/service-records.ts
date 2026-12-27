import {
  type SessionNotFoundError,
  SessionsRepo,
  ServicesRepo,
  SessionProcessesRepo,
  SessionProcessObservationsRepo,
  ServiceForwardsRepo,
  ServiceObservationsRepo,
  type HarnessLayoutsRepo,
  type OrganizationSettingsRepo,
  type SessionChannelTokensRepo,
  type UserAgentLoginsRepo,
  type SessionHistoryRepo,
  type UserGitAuthorRepo,
  type ConversationTurnsRepo,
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
  type PreviewsRepo,
  type WorktreeChangesRepo,
  type CheckpointsRepo,
  type EventPublisher,
  type OrganizationMembersRepo,
  type PreviewControlsRepo,
  type SharedConversationsRepo,
  type ExecutorRetirementsRepo,
  type LinuxIdentitiesRepo,
  type AgentMemoryHomesRepo,
  type CaptureRetentionRepo,
  type SessionListsRepo,
  type SessionLaunchRecordsRepo,
  type SessionCaptureDrainsRepo,
  type SessionLifecycleRepo,
  type SessionExecutorEvidenceRepo,
  type SessionExecutorsRepo,
} from "@mend/db";
import {
  type SessionId,
  type ServiceId,
  SealantWorkspaceId,
  type ServiceForwardId,
  type SessionProcessId,
} from "@mend/domain";
import {
  type ServiceBrowserScheme,
  type ServiceDeclarationSource,
  type Service,
  DEFAULT_SERVICE_LAUNCH,
  type SessionProcess,
  type ServiceDependency,
  serviceDependenciesOf,
  type ServiceView,
} from "@mend/domain/workbench";
import { type NetworkConfig } from "@mend/network";
import {
  SealantPlatformError,
  type PersonLayoutPlatform,
  type SealantPlatformServices,
} from "@mend/sealant";
import {
  type DeploymentConfig,
  type DotfilesStore,
  type SourcePolicy,
  type SecretCipher,
  type MendKeys,
  type AgentBridge,
} from "@mend/store";
import { Effect, Option, Clock, Context, Layer } from "effect";

import { type AccessPolicyStore } from "../../access-policy.ts";
import { type CaptureRuntime, type CaptureDrainPolicy } from "../../capture-runtime.ts";
import { type DotfilesCloner } from "../../dotfiles.ts";
import { portTarget, forwardStartupAction, ForwardAdapter } from "../../forward.ts";
import { type HarnessLayoutConfig } from "../../harness-layout-steps.ts";
import { type ProtocolHost } from "../../protocol-host.ts";
import { type ResourceRuntime } from "../../resources/runtime.ts";
import { type ResourceStatusReads } from "../../resources/status-reads.ts";
import { ServiceBindError, validateServiceBindAddresses, ServiceHost } from "../../service-host.ts";
import {
  type LaunchSpec,
  TCP_READY,
  type ReadyVerdict,
  readyCheckOf,
  checkReady,
  type DependencyAddress,
  PreviewUrls,
  type ReadyCheck,
} from "../../service-launch.ts";
import { type SessionRepository } from "../../session-repository.ts";
import { type WorktreeReads } from "../../worktree-reads.ts";
import { SessionLiveness } from "../conversation-state/session-liveness.ts";
import { LegacyBenchReadOnlyError, SessionNotLiveError } from "../errors.ts";
import { ServiceLifecycles } from "../executors/service-lifecycles.ts";
import { ExecutorWiring } from "../executors/wiring.ts";
import { memoizedLayer } from "../memoized-layer.ts";
import { WorkspaceFiles } from "../provisioning/workspace-files.ts";
import { type SessionScopeRegistry } from "../session-scope-registry.ts";
import { failureWords, onFailureOrDefect } from "../unrecorded.ts";
import { isLegacyBench } from "../workspace-services.ts";

/** A session's Service rows: created or adopted, their forwards bound, their readiness observed, and the live ones found by name. */
export interface ServiceRecordsShape {
  readonly getOrCreateService: (
    sessionId: SessionId,
    name: string,
    workspacePort: number,
    transport: "tcp" | "udp",
    browserScheme: ServiceBrowserScheme,
    declarationSource: ServiceDeclarationSource,
    placement?: Pick<LaunchSpec, "host" | "address">,
  ) => Effect.Effect<Service, ServiceBindError>;
  readonly bindServiceForward: (
    serviceId: ServiceId,
    workspaceId: SealantWorkspaceId,
    workspacePort: number,
    protocol: "tcp" | "udp",
  ) => Effect.Effect<ServiceForwardId, ServiceBindError>;
  /** An attempt's check, as written: `reachedAt` when it answered, and the forward's view. */
  readonly recordReadiness: (
    serviceId: ServiceId,
    attemptId: SessionProcessId,
    forwardId: ServiceForwardId | null,
    verdict: ReadyVerdict,
  ) => Effect.Effect<void>;
  /** The live Service `name` names in this session, with its live attempt when it runs one. */
  readonly liveServiceNamed: (
    sessionId: SessionId,
    name: string,
  ) => Effect.Effect<{ service: Service; attempt: SessionProcess | null } | null>;
  /**
   * An adopted port's wait, outside the permit: its TCP accept, looked for until `timeoutMs`
   * has passed or a refusal says waiting cannot help.
   */
  readonly awaitAdoptedPort: (
    workspaceId: SealantWorkspaceId,
    workspacePort: number,
    timeoutMs: number,
  ) => Effect.Effect<ReadyVerdict>;
  readonly recordObservation: (
    serviceId: ServiceId,
    forwardId: ServiceForwardId,
    verdict: ReadyVerdict,
  ) => Effect.Effect<void>;
  /**
   * How `attemptId` of `service` counts as up, from what its row recorded at launch: an
   * attempt from before 0143, or none, is a TCP accept within the default timeout.
   */
  readonly attemptReadyOf: (
    service: Service,
    attemptId: SessionProcessId | null,
  ) => Effect.Effect<{ timeoutMs: number; check: ReadyCheck }>;
  /**
   * Where each of `names` answers inside the session's workspace, as a dependent Service's
   * env gives it. A docker one is reached on loopback when Docker publishes there, else on the
   * sidecar; one not running, or not answering, is left out.
   */
  readonly dependencyAddressesOf: (
    sessionId: SessionId,
    names: ReadonlyArray<ServiceDependency>,
  ) => Effect.Effect<DependencyAddress[], SessionNotFoundError>;
  /** An adoption's first half, under the permit: the Service row and its forward. */
  readonly beginAdoption: (
    sessionId: SessionId,
    workspacePort: number,
    name: string | null,
    protocol: "tcp" | "udp",
    browserScheme: ServiceBrowserScheme,
    declarationSource: ServiceDeclarationSource,
    placement: Pick<LaunchSpec, "host" | "address">,
  ) => Effect.Effect<
    { service: Service; workspaceId: SealantWorkspaceId; forwardId: ServiceForwardId },
    | SealantPlatformError
    | SessionNotLiveError
    | SessionNotFoundError
    | ServiceBindError
    | LegacyBenchReadOnlyError
  >;
  /** `mend service add`: adopt a port and look at it once. */
  readonly addService: (
    sessionId: SessionId,
    workspacePort: number,
    name: string | null,
    protocol?: "tcp" | "udp",
    browserScheme?: ServiceBrowserScheme,
    declarationSource?: ServiceDeclarationSource,
  ) => Effect.Effect<
    ServiceView,
    | SealantPlatformError
    | SessionNotLiveError
    | SessionNotFoundError
    | ServiceBindError
    | LegacyBenchReadOnlyError
  >;
}

/** A session's Service rows: created or adopted, their forwards bound, their readiness observed, and the live ones found by name. */
export class ServiceRecords extends Context.Service<ServiceRecords, ServiceRecordsShape>()(
  "@mend/sessions/engine/workspace-services/ServiceRecords",
) {
  static readonly make: Effect.Effect<
    ServiceRecordsShape,
    never,
    | PreviewUrls
    | ServicesRepo
    | ServiceForwardsRepo
    | ServiceObservationsRepo
    | ServiceHost
    | ForwardAdapter
    | ExecutorWiring
    | ServiceLifecycles
    | WorkspaceFiles
    | SessionLiveness
    | SessionsRepo
    | SessionProcessObservationsRepo
    | SessionProcessesRepo
  > = Effect.gen(function* () {
    // Capture the layer's clock for synchronous protocol callbacks as well as engine effects.
    // Epoch milliseconds remain comparable with persisted records and platform timestamps.
    const clock = yield* Clock.Clock;
    const previewUrls = yield* PreviewUrls;
    const sessions = yield* SessionsRepo;
    const processes = yield* SessionProcessesRepo;
    const sessionProcessObservations = yield* SessionProcessObservationsRepo;
    const services = yield* ServicesRepo;
    const serviceForwards = yield* ServiceForwardsRepo;
    const serviceObservations = yield* ServiceObservationsRepo;
    const serviceHost = yield* ServiceHost;
    const forwardAdapter = yield* ForwardAdapter;
    const { renewWorkspaceLease } = yield* ExecutorWiring;
    const { withServiceLifecycle, readServiceView } = yield* ServiceLifecycles;
    const { workspaceForSupportingProcess } = yield* WorkspaceFiles;
    const { serviceIsLive } = yield* SessionLiveness;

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
      if (verdict._tag === "Ready") yield* sessionProcessObservations.markReached(attemptId);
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

    return ServiceRecords.of({
      getOrCreateService,
      bindServiceForward,
      recordReadiness,
      liveServiceNamed,
      awaitAdoptedPort,
      recordObservation,
      attemptReadyOf,
      dependencyAddressesOf,
      beginAdoption,
      addService,
    });
  });
  static readonly layerNoDeps: Layer.Layer<
    ServiceRecords,
    never,
    | PreviewUrls
    | ServicesRepo
    | ServiceForwardsRepo
    | ServiceObservationsRepo
    | ServiceHost
    | ForwardAdapter
    | ExecutorWiring
    | ServiceLifecycles
    | WorkspaceFiles
    | SessionLiveness
    | SessionsRepo
    | SessionProcessObservationsRepo
    | SessionProcessesRepo
  > = Layer.effect(this, this.make);
  static readonly layer: Layer.Layer<
    ServiceRecords,
    never,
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
    | ServicesRepo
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
    | ServiceForwardsRepo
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
    | PreviewUrls
    | ForwardAdapter
    | EventPublisher
    | ProtocolHost
    | OrganizationMembersRepo
    | PreviewControlsRepo
    | PreviewsRepo
    | SharedConversationsRepo
    | ExecutorRetirementsRepo
    | HarnessLayoutsRepo
    | LinuxIdentitiesRepo
    | AgentMemoryHomesRepo
    | AgentMemoryRepo
    | SessionHistoryRepo
    | CaptureRetentionRepo
    | SessionListsRepo
    | SessionsRepo
    | SessionLaunchRecordsRepo
    | SessionCaptureDrainsRepo
    | SessionLifecycleRepo
    | SessionExecutorEvidenceRepo
    | SessionExecutorsRepo
    | ConversationTurnsRepo
    | SessionProcessObservationsRepo
    | SessionProcessesRepo
    | ProjectsRepo
    | ProjectRepositories
  > = memoizedLayer(() =>
    this.layerNoDeps.pipe(
      Layer.provide(
        Layer.mergeAll(
          ExecutorWiring.layer,
          WorkspaceFiles.layer,
          ServiceLifecycles.layer,
          SessionLiveness.layer,
        ),
      ),
    ),
  );
}
