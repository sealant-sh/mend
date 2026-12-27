import type {
  SessionControlEventsRepo,
  SessionRecoveryReadsRepo,
  ProjectRepositories,
} from "@mend/db";
import type { ProjectId, OrganizationId, SealantWorkspaceId } from "@mend/domain";
import { Context, Effect, Layer } from "effect";

import type { ProtocolTurns } from "../../protocol-host/turns.ts";
import { HotPoolReconciles } from "../hot-pool/hot-pool-reconciles.ts";
import { memoizedLayer } from "../memoized-layer.ts";
import { type ComputePlacement } from "../placement/index.ts";
import { AccessWindDown } from "../recovery/access-wind-down.ts";
import { CaptureReaper } from "../recovery/capture-reaper.ts";
import { ExternalAgentObserver } from "../recovery/external-agents.ts";
import type { BoatAccountStandbys } from "../service.ts";

/**
 * The engine's upkeep as the API and the jobs ask for it: the hot pool reconciled and a Boat key's
 * standbys drained, agents found running outside Mend, capture leases reaped, and a person's
 * access wound down.
 */
export interface MaintenanceActionsShape {
  /**
   * Schedule a hot-pool reconcile for the project (coalesced per project; returns
   * immediately). Call after any change to an input workspaces are created from — the
   * hot-sessions count itself, the image, dotfiles, skills, env, secrets, references, or mounts.
   */
  readonly reconcileHotSessions: (projectId: ProjectId) => Effect.Effect<void>;
  /**
   * Runs `use` as the organization's one Boat key change at a time (SLNT-803). While it runs,
   * an account `drain` named keeps no standby: none warms there and each reconcile drains the
   * ones there. When it ends, every project of the organization reconciles, so standbys warm
   * wherever its launches go then: back in the account if the key stayed, on the account its
   * sessions use now if it went.
   */
  readonly changingBoatKey: <A, E, R>(
    organizationId: OrganizationId,
    use: (standbys: BoatAccountStandbys) => Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, E, R>;
  /**
   * One observation pass for external agents: a coding agent the user runs by hand (mend
   * shell, SSH, editor terminal) writes into the harness home, and fresh transcript writes —
   * on disk, or in the worktree's head capture — become observed `agent-external` process
   * rows, ended again when the writes go quiet. Runs on its own heartbeat; exposed for
   * deterministic ticks.
   */
  readonly observeExternalAgents: () => Effect.Effect<void>;
  /**
   * Capture mode's lease reaper tick (ADR-0002 "Replacement and pickup"): an expired lease
   * whose executor the platform no longer answers for settles its session honestly; a live
   * lease past the replacement age is replaced. A no-op under the co-located store; runs on
   * its own 10 s heartbeat, exposed for deterministic ticks.
   */
  readonly reapCaptureLeases: () => Effect.Effect<void>;
  readonly windDownPerson: (
    userId: string,
    organizationId: OrganizationId,
  ) => Effect.Effect<{
    readonly stopped: number;
    readonly retired: ReadonlyArray<SealantWorkspaceId>;
    readonly remaining: number;
  }>;
  /**
   * Everything a person who lost access left running, ended (mend#558 review, P1-1 and P1-2):
   * their agents, shells and Services in every executor, joined ones included, and every
   * executor they created retired through the normal Stop and capture path, the sessions of
   * others working in it stopped first with words telling them to start their own. A process
   * the platform would not close stays recorded live and is tried again; `remaining` counts
   * what was still live after the last try.
   */
  /**
   * Every live session checked against `accessStopReason`: what a member's removal left running,
   * after a restart too, and a joiner who can no longer see the project, are stopped; a session
   * in its owner's own executor never stops for a visibility change. Runs at boot and once a
   * minute. `stopped` counts what ended; `refused`, what the platform would not close.
   */
  readonly reconcileAccess: () => Effect.Effect<{
    readonly stopped: number;
    readonly refused: number;
    readonly retired: ReadonlyArray<SealantWorkspaceId>;
  }>;
}

/**
 * The engine's upkeep as the API and the jobs ask for it: the hot pool reconciled and a Boat key's
 * standbys drained, agents found running outside Mend, capture leases reaped, and a person's
 * access wound down.
 */
export class MaintenanceActions extends Context.Service<
  MaintenanceActions,
  MaintenanceActionsShape
>()("@mend/sessions/engine/actions/MaintenanceActions") {
  static readonly make: Effect.Effect<
    MaintenanceActionsShape,
    never,
    HotPoolReconciles | ExternalAgentObserver | CaptureReaper | AccessWindDown
  > = Effect.gen(function* () {
    const { requestHotReconcile: reconcileHotSessions, changingBoatKey } = yield* HotPoolReconciles;
    const { observeExternalAgents } = yield* ExternalAgentObserver;
    const { captureReaper: reapCaptureLeases } = yield* CaptureReaper;
    const { windDownPerson, reconcileAccess } = yield* AccessWindDown;
    return MaintenanceActions.of({
      reconcileHotSessions,
      changingBoatKey,
      observeExternalAgents,
      reapCaptureLeases,
      windDownPerson,
      reconcileAccess,
    });
  });
  static readonly layerNoDeps: Layer.Layer<
    MaintenanceActions,
    never,
    HotPoolReconciles | ExternalAgentObserver | CaptureReaper | AccessWindDown
  > = Layer.effect(this, this.make);
  static readonly layer: Layer.Layer<
    MaintenanceActions,
    never,
    | SessionControlEventsRepo
    | import("@mend/sealant").SealantPlatformServices
    | import("@mend/store").DeploymentConfig
    | import("@mend/db").HotWorkspacesRepo
    | import("@mend/db").BoatKeysRepo
    | import("../../session-socket.ts").SessionSocketHost
    | import("@mend/db").ProjectClusterBindingsRepo
    | import("@mend/db").SessionChannelTokensRepo
    | import("@mend/db").WorktreesRepo
    | import("../../session-repository.ts").SessionRepository
    | import("../session-scope-registry.ts").SessionScopeRegistry
    | import("@mend/db").OrganizationSettingsRepo
    | import("../../capture-runtime.ts").CaptureRuntime
    | import("@mend/network").NetworkConfig
    | import("../../capture-runtime.ts").CaptureDrainPolicy
    | import("@mend/db").UserAgentLoginsRepo
    | import("@mend/db").SetupRunsRepo
    | import("@mend/db").ServiceForwardsRepo
    | import("../../resources/runtime.ts").ResourceRuntime
    | import("@mend/db").UserGitAuthorRepo
    | import("@mend/db").McpServersRepo
    | import("@mend/db").DopplerRepo
    | import("@mend/db").SessionRunsRepo
    | import("@mend/db").SessionPagesRepo
    | import("@mend/db").ServicesRepo
    | import("@mend/db").ServiceObservationsRepo
    | import("../../service-host.ts").ServiceHost
    | import("@mend/db").WorktreeChangesRepo
    | import("../../worktree-reads.ts").WorktreeReads
    | import("@mend/db").RemovalFencesRepo
    | import("@mend/db").CheckpointsRepo
    | import("@mend/store").SourcePolicy
    | import("@mend/db").InstanceRolesRepo
    | import("@mend/store").MendKeys
    | import("@mend/store").AgentBridge
    | import("../../harness-layout-steps.ts").HarnessLayoutConfig
    | import("@mend/sealant").PersonLayoutPlatform
    | import("@mend/db").EventPublisher
    | import("../../workspace-caller.ts").WorkspaceCaller
    | import("../../host-user-namespaces.ts").WorkspaceHostUserNamespaces
    | import("../../protocol-host.ts").ProtocolHost
    | import("@mend/db").UserDotfilesRepo
    | import("../../workspace-git-hooks.ts").WorkspaceGitHooks
    | import("@mend/db").SecretFilesRepo
    | import("@mend/db").ImportedConversationsRepo
    | import("@mend/db").SessionRepositoriesRepo
    | import("../../access-policy.ts").AccessPolicies
    | import("@mend/store").SecretCipher
    | import("@mend/db").SessionGitOpsRepo
    | import("../../resources/status-reads.ts").ResourceStatusReads
    | import("@mend/store").DotfilesStore
    | import("../../dotfiles.ts").DotfilesCloner
    | import("@mend/db").SkillsRepo
    | import("@mend/db").PiProfilesRepo
    | import("@mend/db").ScreensRepo
    | import("@mend/db").ReferencesRepo
    | import("@mend/db").ProjectMountsRepo
    | import("@mend/db").ProjectLinksRepo
    | import("@mend/db").FoldersRepo
    | import("../../access-policy.ts").AccessPolicyStore
    | import("@mend/db").ProjectEnvironmentRepo
    | import("@mend/db").ProjectSecretsRepo
    | import("@mend/db").ProjectServiceRecipesRepo
    | import("../../service-launch.ts").PreviewUrls
    | import("../../forward.ts").ForwardAdapter
    | import("@mend/db").MessageSettingsRepo
    | import("@mend/db").AuditEventsRepo
    | import("@mend/db").OrganizationsRepo
    | import("@mend/db").OrganizationMembersRepo
    | import("@mend/db").PreviewsRepo
    | import("@mend/db").PreviewControlsRepo
    | import("@mend/db").HarnessLayoutsRepo
    | import("@mend/db").ExecutorRetirementsRepo
    | import("@mend/db").LinuxIdentitiesRepo
    | import("@mend/db").SharedConversationsRepo
    | import("@mend/db").AgentMemoryRepo
    | import("@mend/db").AgentMemoryHomesRepo
    | import("@mend/db").SessionHistoryRepo
    | import("@mend/db").SessionRollbacksRepo
    | import("@mend/db").CaptureRetentionRepo
    | import("@mend/db").SessionExecutorsRepo
    | import("@mend/db").SessionLifecycleRepo
    | import("@mend/db").SessionsRepo
    | import("@mend/db").SessionLaunchRecordsRepo
    | import("@mend/db").SessionListsRepo
    | import("@mend/db").SessionCaptureDrainsRepo
    | import("@mend/db").SessionCaptureObservationsRepo
    | import("@mend/db").SessionExecutorEvidenceRepo
    | import("@mend/db").ConversationAdmissionsRepo
    | import("@mend/db").ConversationDispatchRepo
    | import("@mend/db").ConversationItemsRepo
    | import("@mend/db").ConversationProtocolStateRepo
    | import("@mend/db").ConversationRequestsRepo
    | import("@mend/db").ConversationSteersRepo
    | import("@mend/db").ConversationTerminalTurnsRepo
    | import("@mend/db").ConversationTurnsRepo
    | import("@mend/db").ProjectsRepo
    | import("@mend/db").SessionProcessesRepo
    | import("@mend/db").SessionProcessObservationsRepo
    | ProtocolTurns
    | SessionRecoveryReadsRepo
    | ComputePlacement
    | ProjectRepositories
  > = memoizedLayer(() =>
    this.layerNoDeps.pipe(
      Layer.provide(
        Layer.mergeAll(
          HotPoolReconciles.layer,
          ExternalAgentObserver.layer,
          CaptureReaper.layer,
          AccessWindDown.layer,
        ),
      ),
    ),
  );
}
