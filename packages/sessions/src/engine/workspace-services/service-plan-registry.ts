import {
  type SetupRunAgain,
  type SessionNotFoundError,
  SessionsRepo,
  PreviewsRepo,
  PreviewControlsRepo,
  type SessionProcessesRepo,
  type ServicesRepo,
  type ServiceForwardsRepo,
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
  type WorktreeChangesRepo,
  type CheckpointsRepo,
  type SessionProcessObservationsRepo,
  type OrganizationMembersRepo,
  type ExecutorRetirementsRepo,
  type SharedConversationsRepo,
  type LinuxIdentitiesRepo,
  type AgentMemoryHomesRepo,
  type CaptureRetentionRepo,
  type SessionExecutorsRepo,
  type SessionLaunchRecordsRepo,
  type SessionListsRepo,
  type SessionCaptureDrainsRepo,
  type SessionExecutorEvidenceRepo,
  type SessionLifecycleRepo,
} from "@mend/db";
import { type SessionId, type ServiceId, SealantWorkspaceId } from "@mend/domain";
import {
  type ServiceStopCause,
  previewControlDecider,
  type SetupDeclaration,
  serviceRunsAs,
  ServiceStartProgress,
} from "@mend/domain/workbench";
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
import { Effect, Deferred, Clock, Context, Layer, Scope } from "effect";

import { type AccessPolicyStore } from "../../access-policy.ts";
import { type CaptureRuntime, type CaptureDrainPolicy } from "../../capture-runtime.ts";
import { type DotfilesCloner } from "../../dotfiles.ts";
import { type HarnessLayoutConfig } from "../../harness-layout-steps.ts";
import { type ResourceRuntime } from "../../resources/runtime.ts";
import { type ResourceStatusReads } from "../../resources/status-reads.ts";
import { type ServiceHost } from "../../service-host.ts";
import { type PreviewUrls } from "../../service-launch.ts";
import { type SessionRepository } from "../../session-repository.ts";
import { type WorktreeReads } from "../../worktree-reads.ts";
import { DrainRegistry } from "../capture/drain-registry.ts";
import { ServiceStartError } from "../errors.ts";
import { type AcceptedStart } from "../executors.ts";
import { ExecutorLayouts } from "../executors/layouts.ts";
import { ExecutorWiring } from "../executors/wiring.ts";
import { memoizedLayer } from "../memoized-layer.ts";
import { PersonDeliveries } from "../provisioning/person-delivery.ts";
import { WorkspaceFiles } from "../provisioning/workspace-files.ts";
import { type SessionScopeRegistry } from "../session-scope-registry.ts";
import { SessionWords } from "../session-words.ts";
import {
  type PlanFailure,
  type ServicePlan,
  progressTo,
  setupErrorOf,
} from "../workspace-services.ts";
import { ServiceRecipes } from "./service-recipes.ts";

/** The recipe plans running in this process, the dependencies each launches, and a plan's setup step. */
export interface ServicePlanRegistryShape {
  /**
   * The dependency launches plans are making, each from its first look until its process is
   * open or its port adopted: a plan needing the same Service joins it, never starting it twice.
   */
  readonly dependencyLaunches: Map<string, Deferred.Deferred<ServiceId, PlanFailure>>;
  /**
   * Runs outside the lifecycle permit, before anything else the plan starts (ADR 0017,
   * decision 4), as the person the plan's Service runs as. The workspace counts as in use for
   * the rest of the plan, so an idle stop waits for setup and then for the Service's attempt.
   */
  readonly runPlanSetup: (
    plan: ServicePlan,
    setup: SetupDeclaration,
    cause: AcceptedStart,
    runAgain: SetupRunAgain,
  ) => Effect.Effect<undefined, ServiceStartError, Scope.Scope>;
  readonly servicePlans: Map<string, ServicePlan>;
  /** A Stop reaching the plans its Services belong to (all the session's when `name` is null). */
  readonly stopPlans: (
    sessionId: SessionId,
    name: string | null,
    cause: ServiceStopCause,
  ) => Effect.Effect<number, SessionNotFoundError>;
}

/** The recipe plans running in this process, the dependencies each launches, and a plan's setup step. */
export class ServicePlanRegistry extends Context.Service<
  ServicePlanRegistry,
  ServicePlanRegistryShape
>()("@mend/sessions/engine/workspace-services/ServicePlanRegistry") {
  static readonly make: Effect.Effect<
    ServicePlanRegistryShape,
    never,
    | SessionWords
    | DrainRegistry
    | ExecutorWiring
    | ExecutorLayouts
    | WorkspaceFiles
    | PersonDeliveries
    | ServiceRecipes
    | Scope.Scope
    | PreviewControlsRepo
    | PreviewsRepo
    | SessionsRepo
  > = Effect.gen(function* () {
    // Capture the layer's clock for synchronous protocol callbacks as well as engine effects.
    // Epoch milliseconds remain comparable with persisted records and platform timestamps.
    const clock = yield* Clock.Clock;
    const sessions = yield* SessionsRepo;
    const previews = yield* PreviewsRepo;
    const previewControls = yield* PreviewControlsRepo;
    const { resourceEnvOf } = yield* SessionWords;
    const { enterJoin, leaveJoin } = yield* DrainRegistry;
    const { setupRunner } = yield* ExecutorWiring;
    const { retirementRefusalFor } = yield* ExecutorLayouts;
    const { workspaceForSupportingProcess } = yield* WorkspaceFiles;
    const { startAsPerson } = yield* PersonDeliveries;
    const { worktreeCopyOf } = yield* ServiceRecipes;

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
            yield* previewControls.changeControl(previewId, {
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

    return ServicePlanRegistry.of({ dependencyLaunches, runPlanSetup, servicePlans, stopPlans });
  });
  static readonly layerNoDeps: Layer.Layer<
    ServicePlanRegistry,
    never,
    | SessionWords
    | DrainRegistry
    | ExecutorWiring
    | ExecutorLayouts
    | WorkspaceFiles
    | PersonDeliveries
    | ServiceRecipes
    | PreviewControlsRepo
    | PreviewsRepo
    | SessionsRepo
  > = Layer.effect(this, this.make);
  static readonly layer: Layer.Layer<
    ServicePlanRegistry,
    never,
    | SealantPlatformServices
    | ServicesRepo
    | ServiceForwardsRepo
    | ServiceHost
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
    | ServiceObservationsRepo
    | WorktreeChangesRepo
    | WorktreeReads
    | CheckpointsRepo
    | MendKeys
    | AgentBridge
    | PreviewUrls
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
    | SessionExecutorsRepo
    | SessionLaunchRecordsRepo
    | SessionListsRepo
    | SessionCaptureDrainsRepo
    | SessionExecutorEvidenceRepo
    | SessionsRepo
    | SessionLifecycleRepo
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
    | ProjectRepositories
  > = memoizedLayer(() =>
    this.layerNoDeps.pipe(
      Layer.provide(
        Layer.mergeAll(
          WorkspaceFiles.layer,
          PersonDeliveries.layer,
          ExecutorLayouts.layer,
          DrainRegistry.layer,
          SessionWords.layer,
          ExecutorWiring.layer,
          ServiceRecipes.layer,
        ),
      ),
    ),
  );
}
