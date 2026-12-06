import {
  SessionsRepo,
  SessionListsRepo,
  SessionProcessesRepo,
  ServicesRepo,
  PreviewsRepo,
  PreviewControlsRepo,
  ConversationTurnsRepo,
  type ProjectServiceRecipesRepo,
  type HarnessLayoutsRepo,
  type OrganizationSettingsRepo,
  type SessionChannelTokensRepo,
  type UserAgentLoginsRepo,
  type OrganizationsRepo,
  type SessionHistoryRepo,
  type UserGitAuthorRepo,
  type BoatKeysRepo,
  type UserDotfilesRepo,
  type SkillsRepo,
  type PiProfilesRepo,
  type AgentMemoryRepo,
  type SecretFilesRepo,
  type McpServersRepo,
  type DopplerRepo,
  type ScreensRepo,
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
  type HotWorkspacesRepo,
  type SetupRunsRepo,
  type ServiceForwardsRepo,
  type SessionRunsRepo,
  type SessionPagesRepo,
  type ServiceObservationsRepo,
  type WorktreeChangesRepo,
  type CheckpointsRepo,
  type EventPublisher,
  type SessionGitOpsRepo,
  type SessionProcessObservationsRepo,
  type OrganizationMembersRepo,
  type ExecutorRetirementsRepo,
  type SharedConversationsRepo,
  type LinuxIdentitiesRepo,
  type AgentMemoryHomesRepo,
  type CaptureRetentionRepo,
  type SessionCaptureDrainsRepo,
  type SessionExecutorsRepo,
  type SessionLifecycleRepo,
  type SessionLaunchRecordsRepo,
  type SessionExecutorEvidenceRepo,
  type SessionCaptureObservationsRepo,
  type ConversationAdmissionsRepo,
  type ConversationDispatchRepo,
  type ConversationItemsRepo,
  type ConversationProtocolStateRepo,
  type ConversationRequestsRepo,
  type ConversationSteersRepo,
  type ConversationTerminalTurnsRepo,
  type SessionRecoveryReadsRepo,
} from "@mend/db";
import { type SessionProcessId, type PreviewId } from "@mend/domain";
import { isWakeShell } from "@mend/domain/workbench";
import { type NetworkConfig } from "@mend/network";
import { type PersonLayoutPlatform, type SealantPlatformServices } from "@mend/sealant";
import {
  type DeploymentConfig,
  type DotfilesStore,
  type SourcePolicy,
  type SecretCipher,
  type MendKeys,
  type AgentBridge,
} from "@mend/store";
import { Effect, Cause, Clock, Context, Layer } from "effect";

import { type AccessPolicyStore, type AccessPolicies } from "../../access-policy.ts";
import { type CaptureRuntime, type CaptureDrainPolicy } from "../../capture-runtime.ts";
import { type DotfilesCloner } from "../../dotfiles.ts";
import { type ForwardAdapter } from "../../forward.ts";
import { type HarnessLayoutConfig } from "../../harness-layout-steps.ts";
import { type WorkspaceHostUserNamespaces } from "../../host-user-namespaces.ts";
import { ProtocolHost } from "../../protocol-host.ts";
import { type ResourceRuntime } from "../../resources/runtime.ts";
import { type ResourceStatusReads } from "../../resources/status-reads.ts";
import { type ServiceHost } from "../../service-host.ts";
import { type PreviewUrls } from "../../service-launch.ts";
import { type SessionRepository } from "../../session-repository.ts";
import { type SessionSocketHost } from "../../session-socket.ts";
import { type WorkspaceCaller } from "../../workspace-caller.ts";
import { type WorkspaceGitHooks } from "../../workspace-git-hooks.ts";
import { type WorktreeReads } from "../../worktree-reads.ts";
import { DrainRegistry } from "../capture/drain-registry.ts";
import { LaunchRegistry } from "../capture/launch-registry.ts";
import { SessionGates } from "../capture/session-gates.ts";
import { ExecutorLayouts } from "../executors/layouts.ts";
import { ServiceLifecycles } from "../executors/service-lifecycles.ts";
import { ProcessOwnership } from "../launches/process-ownership.ts";
import { memoizedLayer } from "../memoized-layer.ts";
import { ServiceStops } from "../service-starts/service-stops.ts";
import { type SessionScopeRegistry } from "../session-scope-registry.ts";
import { ServicePlanRegistry } from "../workspace-services/service-plan-registry.ts";

/** A preview nobody has opened for a while stopped, unless its session is busy. */
export interface IdlePreviewStopsShape {
  readonly stopIdlePreview: (
    previewId: PreviewId,
    attemptId: SessionProcessId,
    idleMs: number,
    beforeStop: Effect.Effect<void>,
  ) => Effect.Effect<boolean>;
}

/** A preview nobody has opened for a while stopped, unless its session is busy. */
export class IdlePreviewStops extends Context.Service<IdlePreviewStops, IdlePreviewStopsShape>()(
  "@mend/sessions/engine/services-and-previews/IdlePreviewStops",
) {
  static readonly make: Effect.Effect<
    IdlePreviewStopsShape,
    never,
    | ProtocolHost
    | ServicesRepo
    | SessionGates
    | LaunchRegistry
    | DrainRegistry
    | ExecutorLayouts
    | ServiceLifecycles
    | ServicePlanRegistry
    | ServiceStops
    | ProcessOwnership
    | PreviewControlsRepo
    | PreviewsRepo
    | SessionListsRepo
    | SessionsRepo
    | ConversationTurnsRepo
    | SessionProcessesRepo
  > = Effect.gen(function* () {
    // Capture the layer's clock for synchronous protocol callbacks as well as engine effects.
    // Epoch milliseconds remain comparable with persisted records and platform timestamps.
    const clock = yield* Clock.Clock;
    const conversations = yield* ConversationTurnsRepo;
    const protocolHost = yield* ProtocolHost;
    const sessions = yield* SessionsRepo;
    const sessionLists = yield* SessionListsRepo;
    const processes = yield* SessionProcessesRepo;
    const services = yield* ServicesRepo;
    const previews = yield* PreviewsRepo;
    const previewControls = yield* PreviewControlsRepo;
    const { launchGate } = yield* SessionGates;
    const { creatingExecutors } = yield* LaunchRegistry;
    const { drains } = yield* DrainRegistry;
    const { turnsBeingQueued } = yield* ExecutorLayouts;
    const { withServiceLifecycle, recordStop } = yield* ServiceLifecycles;
    const { servicePlans } = yield* ServicePlanRegistry;
    const { stopServiceUnlocked } = yield* ServiceStops;
    const { ownedByProcess } = yield* ProcessOwnership;

    const stopIdlePreview = (
      previewId: PreviewId,
      attemptId: SessionProcessId,
      idleMs: number,
      beforeStop: Effect.Effect<void>,
    ) =>
      ownedByProcess(attemptId)(
        withServiceLifecycle(
          Effect.gen(function* () {
            const read = yield* previews.gatewaySnapshot(previewId).pipe(Effect.orDie);
            if (
              read?.resolution._tag !== "Bound" ||
              read.resolution.attempt.attemptId !== attemptId
            )
              return false;
            if ((yield* previewControls.controlOf(previewId))._tag === "Stopped") return false;
            const attempt = yield* processes.byId(attemptId);
            if (attempt === null || attempt.exitedAt !== null) return false;
            const activity = yield* previewControls.activityOf(previewId);
            const now = clock.currentTimeMillisUnsafe();
            if (
              now -
                Math.max(attempt.createdAt.getTime(), activity?.lastAdmittedAt?.getTime() ?? 0) <
              idleMs
            )
              return false;
            const service = yield* services.byId(read.resolution.attempt.serviceId);
            if (service === null) return false;
            const session = yield* sessions
              .byId(service.sessionId)
              .pipe(Effect.catchTag("SessionNotFoundError", () => Effect.succeed(null)));
            if (session === null) return false;
            for (const member of yield* sessionLists.listForWorktree(session.worktreeId)) {
              if (member.captureDrain !== null) return false;
              if (
                launchGate.underWay(member.id) ||
                creatingExecutors.has(member.id) ||
                (turnsBeingQueued.get(member.id) ?? 0) > 0
              )
                return false;
              if ((yield* conversations.openTurns(member.id)).length > 0) return false;
            }
            for (const live of yield* processes.listLiveForWorkspace(attempt.sealantWorkspaceId)) {
              if (live.kind === "service" || isWakeShell(live)) continue;
              if (live.kind !== "agent-protocol") return false;
              if (!(yield* protocolHost.quiescence(live.id))?.quiescent) return false;
            }
            if (drains.has(attempt.sealantWorkspaceId)) return false;
            if (
              [...servicePlans.values()].some(
                (plan) => plan.sessionId === session.id && plan.progress.state === "running",
              )
            )
              return false;
            yield* beforeStop;
            yield* recordStop(service.id, { kind: "system", reason: "idle" });
            yield* stopServiceUnlocked(service.id);
            if ((yield* processes.byId(attemptId))?.exitedAt == null) return false;
            const aliases = yield* previews.previewsOfService(service.id);
            for (const id of new Set([previewId, ...aliases])) {
              yield* previewControls.recordIdleStop(
                id,
                attemptId,
                Math.ceil(idleMs / 60_000),
                new Date(now),
              );
            }
            return true;
          }),
        ),
      ).pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.interrupt
            : Effect.logWarning("preview: idle stop could not complete").pipe(
                Effect.annotateLogs({ previewId, cause: Cause.pretty(cause) }),
                Effect.as(false),
              ),
        ),
      );

    return IdlePreviewStops.of({ stopIdlePreview });
  });
  static readonly layerNoDeps: Layer.Layer<
    IdlePreviewStops,
    never,
    | ProtocolHost
    | ServicesRepo
    | SessionGates
    | LaunchRegistry
    | DrainRegistry
    | ExecutorLayouts
    | ServiceLifecycles
    | ServicePlanRegistry
    | ServiceStops
    | ProcessOwnership
    | PreviewControlsRepo
    | PreviewsRepo
    | SessionListsRepo
    | SessionsRepo
    | ConversationTurnsRepo
    | SessionProcessesRepo
  > = Layer.effect(this, this.make);
  static readonly layer: Layer.Layer<
    IdlePreviewStops,
    never,
    | SealantPlatformServices
    | WorkspaceCaller
    | ServicesRepo
    | ProjectServiceRecipesRepo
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
    | WorkspaceGitHooks
    | SessionSocketHost
    | WorkspaceHostUserNamespaces
    | AccessPolicies
    | SessionGitOpsRepo
    | OrganizationsRepo
    | OrganizationMembersRepo
    | PreviewsRepo
    | PreviewControlsRepo
    | HarnessLayoutsRepo
    | ExecutorRetirementsRepo
    | SharedConversationsRepo
    | LinuxIdentitiesRepo
    | AgentMemoryRepo
    | AgentMemoryHomesRepo
    | SessionHistoryRepo
    | CaptureRetentionRepo
    | SessionsRepo
    | SessionListsRepo
    | SessionCaptureDrainsRepo
    | SessionExecutorsRepo
    | SessionLifecycleRepo
    | SessionLaunchRecordsRepo
    | SessionExecutorEvidenceRepo
    | SessionCaptureObservationsRepo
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
  > = memoizedLayer(() =>
    this.layerNoDeps.pipe(
      Layer.provide(
        Layer.mergeAll(
          ProcessOwnership.layer,
          ServiceLifecycles.layer,
          SessionGates.layer,
          LaunchRegistry.layer,
          ExecutorLayouts.layer,
          DrainRegistry.layer,
          ServicePlanRegistry.layer,
          ServiceStops.layer,
        ),
      ),
    ),
  );
}
