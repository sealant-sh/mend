import {
  type SessionNotFoundError,
  type ProjectNotFoundError,
  SessionsRepo,
  SessionProcessesRepo,
  ServicesRepo,
  PreviewsRepo,
  PreviewControlsRepo,
  ProjectServiceRecipesRepo,
  ConversationTurnsRepo,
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
  type MessageSettingsRepo,
  type SessionProcessObservationsRepo,
  type OrganizationMembersRepo,
  type ExecutorRetirementsRepo,
  type SharedConversationsRepo,
  type LinuxIdentitiesRepo,
  type AgentMemoryHomesRepo,
  type SessionRollbacksRepo,
  type CaptureRetentionRepo,
  type SessionListsRepo,
  type SessionExecutorsRepo,
  type SessionLaunchRecordsRepo,
  type SessionLifecycleRepo,
  type SessionCaptureDrainsRepo,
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
import { type SessionId, type PreviewId, type AgentTurnId } from "@mend/domain";
import {
  ServiceDeclarations,
  RecipeDigestView,
  type Session,
  serviceStartCorrelation,
  type PreviewPreparationHold,
  type PreviewPrepared,
  type PreviewPreparationNote,
  previewTurnStartId,
  type PreviewPhase,
  previewPhaseOf,
  type SetupDeclaration,
} from "@mend/domain/workbench";
import { type NetworkConfig } from "@mend/network";
import {
  type WorkspaceRef,
  type SealantPlatformError,
  asSealantUser,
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
import { Effect, Exit, Cause, Option, Result, Deferred, Context, Layer } from "effect";

import { type AccessPolicyStore, type AccessPolicies } from "../../access-policy.ts";
import { type CaptureRuntime, type CaptureDrainPolicy } from "../../capture-runtime.ts";
import { type DotfilesCloner } from "../../dotfiles.ts";
import { type ForwardAdapter } from "../../forward.ts";
import { type HarnessLayoutConfig } from "../../harness-layout-steps.ts";
import { type WorkspaceHostUserNamespaces } from "../../host-user-namespaces.ts";
import { type ProtocolHost } from "../../protocol-host.ts";
import type { ProtocolTurns } from "../../protocol-host/turns.ts";
import { recipeDigestsOf } from "../../recipe-digest.ts";
import { sameLaunch, type RecipePlan } from "../../recipe-plan.ts";
import { resolveDeclarations, type RecipeFileError } from "../../recipes.ts";
import { type ResourceRuntime } from "../../resources/runtime.ts";
import { type ResourceStatusReads } from "../../resources/status-reads.ts";
import { type ServiceHost } from "../../service-host.ts";
import { type PreviewUrls } from "../../service-launch.ts";
import { type SessionRepository } from "../../session-repository.ts";
import { type SessionSocketHost } from "../../session-socket.ts";
import { WorkspaceCaller } from "../../workspace-caller.ts";
import { type WorkspaceGitHooks } from "../../workspace-git-hooks.ts";
import { type WorktreeReads } from "../../worktree-reads.ts";
import { workspaceMissing } from "../capture.ts";
import { WorkspaceWakes } from "../conversations/workspace-wakes.ts";
import { PreviewStartRefused, SessionNotLiveError } from "../errors.ts";
import { ExecutorLayouts } from "../executors/layouts.ts";
import { ServiceLifecycles } from "../executors/service-lifecycles.ts";
import { ExecutorWiring } from "../executors/wiring.ts";
import { LaunchGating } from "../launches/gate.ts";
import { memoizedLayer } from "../memoized-layer.ts";
import { type ComputePlacement } from "../placement/index.ts";
import { SessionPrincipals } from "../principals.ts";
import { WorkspaceFiles } from "../provisioning/workspace-files.ts";
import { PLAN_REFUSAL_WORDS, WORKSPACE_STOP } from "../service-starts.ts";
import { ServicePlanRuns } from "../service-starts/service-plan-runs.ts";
import { ServiceStops } from "../service-starts/service-stops.ts";
import { firstPhaseOf, abandonPlan, previewRefused } from "../services-and-previews.ts";
import { type SessionScopeRegistry } from "../session-scope-registry.ts";
import {
  type ServicePlan,
  type PlanEnd,
  type PlanFailure,
  type PlanFollower,
} from "../workspace-services.ts";
import { ServiceRecipes } from "../workspace-services/service-recipes.ts";
import { ServiceRecords } from "../workspace-services/service-records.ts";

/** A preview made ready before a person opens it, the declared Services it reads from, and the workspace a preview starts in. */
export interface PreviewPreparationsShape {
  readonly restartReplacedServices: (
    holder: Session,
    names: readonly string[],
  ) => Effect.Effect<void>;
  readonly serviceDeclarations: (
    sessionId: SessionId,
  ) => Effect.Effect<
    ServiceDeclarations,
    SessionNotFoundError | SealantPlatformError | ProjectNotFoundError | RecipeFileError
  >;
  readonly preparePreview: (
    sessionId: SessionId,
    turnId: AgentTurnId,
    hold: PreviewPreparationHold,
  ) => Effect.Effect<
    | { readonly _tag: "Stopped"; readonly service: string; readonly previewId: PreviewId | null }
    | {
        readonly _tag: "Started";
        readonly service: string;
        readonly previewId: PreviewId | null;
        readonly note: null;
        readonly why?: never;
        readonly reason?: never;
      }
    | {
        readonly _tag: "Skipped";
        readonly why: string;
        readonly service?: never;
        readonly previewId?: never;
        readonly note?: never;
        readonly reason?: never;
      }
    | {
        readonly _tag: "SessionEnded";
        readonly service?: never;
        readonly previewId?: never;
        readonly note?: never;
        readonly why?: never;
        readonly reason?: never;
      }
    | {
        readonly _tag: "Refused";
        readonly service: string;
        readonly previewId: PreviewId | null;
        readonly reason: string;
        readonly note?: never;
        readonly why?: never;
      }
    | { _tag: "Refused"; service: null; previewId: null; reason: string; readonly note?: never }
    | {
        _tag: "NoPreview";
        readonly service?: never;
        readonly previewId?: never;
        readonly reason?: never;
        readonly note?: never;
      }
    | {
        _tag: "Running";
        service: string;
        previewId: PreviewId | null;
        note: "setup-inputs-changed" | null;
        readonly reason?: never;
      },
    SessionNotFoundError | SealantPlatformError | ProjectNotFoundError
  >;
  readonly workspaceForPreview: (
    session: Session,
    starter: string | null,
  ) => Effect.Effect<WorkspaceRef, PreviewStartRefused>;
}

/** A preview made ready before a person opens it, the declared Services it reads from, and the workspace a preview starts in. */
export class PreviewPreparations extends Context.Service<
  PreviewPreparations,
  PreviewPreparationsShape
>()("@mend/sessions/engine/services-and-previews/PreviewPreparations") {
  static readonly make: Effect.Effect<
    PreviewPreparationsShape,
    never,
    | SealantPlatformServices
    | WorkspaceCaller
    | ServicesRepo
    | ProjectServiceRecipesRepo
    | SessionPrincipals
    | ExecutorLayouts
    | ExecutorWiring
    | ServiceLifecycles
    | WorkspaceFiles
    | ServiceRecipes
    | ServiceRecords
    | ServicePlanRuns
    | ServiceStops
    | LaunchGating
    | WorkspaceWakes
    | PreviewControlsRepo
    | PreviewsRepo
    | SessionsRepo
    | ConversationTurnsRepo
    | SessionProcessesRepo
  > = Effect.gen(function* () {
    const sealantWorkspaces = yield* SealantWorkspaces;

    // Whose platform identity a call about a workspace runs as (`workspace-caller.ts`): the
    // engine tells it when a creator is recorded, and asks it before restoring a process.
    const workspaceCaller = yield* WorkspaceCaller;
    const conversations = yield* ConversationTurnsRepo;
    const sessions = yield* SessionsRepo;
    const processes = yield* SessionProcessesRepo;
    const services = yield* ServicesRepo;
    const previews = yield* PreviewsRepo;
    const previewControls = yield* PreviewControlsRepo;
    const projectRecipes = yield* ProjectServiceRecipesRepo;
    const { capture } = yield* SessionPrincipals;
    const { retirementRefusalFor } = yield* ExecutorLayouts;
    const { setupRunner } = yield* ExecutorWiring;
    const { withServiceLifecycle } = yield* ServiceLifecycles;
    const { workspaceForSupportingProcess } = yield* WorkspaceFiles;
    const { declarationsOf, mendTomlOf, recipePlanFrom, worktreeCopyOf } = yield* ServiceRecipes;
    const { liveServiceNamed } = yield* ServiceRecords;
    const { runServiceRecipe, beginRecipePlan } = yield* ServicePlanRuns;
    const { stopService } = yield* ServiceStops;
    const { oneLaunch } = yield* LaunchGating;
    const { wakeWorkspace } = yield* WorkspaceWakes;

    const serviceDeclarations = Effect.fnUntraced(function* (sessionId: SessionId) {
      const session = yield* sessions.byId(sessionId);
      const declared = yield* declarationsOf(session);
      const digests = recipeDigestsOf(declared);
      return new ServiceDeclarations({
        ...declared,
        digests: declared.recipes.flatMap((recipe) => {
          const digest = digests.get(recipe.name);
          if (recipe.shadowedBy !== null || recipe.command === null || digest === undefined) {
            return [];
          }
          return [new RecipeDigestView({ name: recipe.name, digest })];
        }),
      });
    });

    const runsLaunch = Effect.fnUntraced(function* (
      live: NonNullable<Effect.Success<ReturnType<typeof liveServiceNamed>>>,
      launch: Parameters<typeof sameLaunch>[1],
    ) {
      if (live.attempt === null) return false;
      const recorded = yield* processes.launchOf(live.attempt.id);
      return recorded !== null && sameLaunch({ ...recorded, argv: live.attempt.argv }, launch);
    });

    const restartReplacedServices = Effect.fnUntraced(function* (
      holder: Session,
      names: ReadonlyArray<string>,
    ) {
      if (holder.purpose === "setup") return;
      for (const name of names) {
        const service = yield* services.byName(holder.id, name);
        const runsAs = service === null ? null : yield* services.startedByOf(service.id);
        yield* runServiceRecipe(holder.id, name, { kind: "system", runsAs }, null).pipe(
          Effect.catch((error) =>
            Effect.logInfo(
              "session engine: a .mend/mend.toml Service was not started again after the replacement",
            ).pipe(
              Effect.annotateLogs({ sessionId: holder.id, service: name, why: error.message }),
            ),
          ),
        );
      }
    });

    const previewNow = Effect.fnUntraced(function* (
      session: Session,
      name: string,
      previewId: PreviewId | null,
    ) {
      // Admission observes attempts, not the preparation's own gateway hold.
      const view = previewId === null ? null : yield* previews.resolveById(previewId);
      if (view?.binding._tag === "Bound") {
        return { _tag: "Running" } as const;
      }
      const control = previewId === null ? null : yield* previewControls.controlOf(previewId);
      if (control?._tag === "Stopped") return { _tag: "Stopped" } as const;
      const snapshot =
        previewId === null ? null : yield* previews.gatewaySnapshot(previewId).pipe(Effect.orDie);
      const sourceId =
        snapshot?.resolution._tag === "Dormant"
          ? snapshot.resolution.source.serviceId
          : ((yield* services.byName(session.id, name))?.id ?? null);
      return {
        _tag: "Free",
        startedBy: sourceId === null ? null : yield* services.startedByOf(sourceId),
      } as const;
    });

    const staleRecipeService = Effect.fnUntraced(function* (
      previewId: PreviewId | null,
      recipePlan: Extract<RecipePlan, { readonly _tag: "Planned" }>,
    ) {
      const launch = recipePlan.steps.at(-1)?.launch ?? null;
      if (launch === null) return null;
      const view = previewId === null ? null : yield* previews.resolveById(previewId);
      if (view?.binding._tag !== "Bound") return null;
      const service = yield* services.byId(view.binding.serviceId);
      if (service === null) return null;
      const live = { service, attempt: yield* processes.byId(view.binding.attemptId) };
      if (
        live.attempt === null ||
        (live.service.declarationSource !== "recipe-file" &&
          live.service.declarationSource !== "recipe-project")
      ) {
        return null;
      }
      return (yield* runsLaunch(live, launch)) ? null : live.service;
    });

    const workspaceLive = (session: Session) =>
      workspaceForSupportingProcess(session).pipe(
        Effect.as(true),
        Effect.catchTag("SessionNotLiveError", () => Effect.succeed(false)),
      );

    const startedUnder = Effect.fnUntraced(function* (
      session: Session,
      name: string,
      startId: string,
    ) {
      const service = yield* services.byName(session.id, name);
      if (service === null) return false;
      const earlier = yield* processes.byLaunchCorrelation(
        serviceStartCorrelation(service.id, startId),
      );
      return earlier !== null;
    });

    const previewStartOutcome = Effect.fnUntraced(function* (
      session: Session,
      name: string,
      previewId: PreviewId | null,
      plan: ServicePlan,
      ended: Exit.Exit<PlanEnd, PlanFailure>,
    ) {
      const stopped = { _tag: "Stopped", service: name, previewId } as const;
      if (Exit.isSuccess(ended)) {
        return ended.value.outcome._tag === "Ended"
          ? stopped
          : ({ _tag: "Started", service: name, previewId, note: null } as const);
      }
      switch (plan.refused) {
        case "stopped":
          return stopped;
        case "taken":
        case "claim-lost":
          return {
            _tag: "Skipped",
            why: PLAN_REFUSAL_WORDS[plan.refused],
          } as const;
        case null:
          break;
      }
      const failure = Cause.findErrorOption(ended.cause);
      if (Option.isSome(failure) && failure.value._tag === "SessionNotFoundError") {
        return yield* failure.value;
      }
      if (plan.stopped) return stopped;
      if (previewId !== null && (yield* previewControls.controlOf(previewId))._tag === "Stopped") {
        return stopped;
      }
      if (!(yield* workspaceLive(session))) return { _tag: "SessionEnded" } as const;
      return {
        _tag: "Refused",
        service: name,
        previewId,
        reason: Option.isSome(failure)
          ? failure.value.message
          : Cause.hasInterruptsOnly(ended.cause)
            ? "the start was interrupted before it ended"
            : "the start failed unexpectedly",
      } as const;
    });

    const preparePreview = Effect.fnUntraced(function* (
      sessionId: SessionId,
      turnId: AgentTurnId,
      hold: PreviewPreparationHold,
    ) {
      const session = yield* sessions.byId(sessionId);
      if (session.purpose === "setup") {
        return {
          _tag: "Skipped",
          why: "setup sessions write instructions; nothing starts",
        } satisfies PreviewPrepared;
      }
      if (!(yield* workspaceLive(session))) {
        return { _tag: "SessionEnded" } satisfies PreviewPrepared;
      }
      const read = yield* mendTomlOf(session).pipe(
        Effect.map((file) => ({ _tag: "Read", file }) as const),
        Effect.catchTags({
          SessionNotLiveError: () => Effect.succeed({ _tag: "NotLive" } as const),
          RecipeFileError: (error) =>
            Effect.succeed({ _tag: "Unreadable", reason: error.message } as const),
        }),
      );
      if (read._tag === "NotLive") return { _tag: "SessionEnded" } satisfies PreviewPrepared;
      if (read._tag === "Unreadable") {
        return {
          _tag: "Refused",
          service: null,
          previewId: null,
          reason: read.reason,
        } satisfies PreviewPrepared;
      }
      const name = read.file.preview;
      if (name === null) return { _tag: "NoPreview" } satisfies PreviewPrepared;
      const previewId = yield* previews
        .ensureNamed(session.worktreeId, name)
        .pipe(Effect.catchTag("WorktreeNotFoundError", () => Effect.succeed(null)));
      const seen = yield* withServiceLifecycle(previewNow(session, name, previewId));
      if (seen._tag === "Stopped") {
        return { _tag: "Stopped", service: name, previewId } satisfies PreviewPrepared;
      }
      const planned = yield* recipePlanFrom(session, read.file, name).pipe(Effect.result);
      const changedService =
        seen._tag === "Running" && Result.isSuccess(planned)
          ? yield* withServiceLifecycle(staleRecipeService(previewId, planned.success.recipePlan))
          : null;
      if (seen._tag === "Running" && changedService === null) {
        const declared = resolveDeclarations(
          read.file,
          yield* projectRecipes.listForProject(session.projectId),
        );
        const note: PreviewPreparationNote | null =
          declared.setup !== null && (yield* runningSetupInputsChanged(session, declared.setup))
            ? "setup-inputs-changed"
            : null;
        return { _tag: "Running", service: name, previewId, note } satisfies PreviewPrepared;
      }
      if (Result.isFailure(planned)) {
        return {
          _tag: "Refused",
          service: name,
          previewId,
          reason: planned.failure.message,
        } satisfies PreviewPrepared;
      }
      const startSession =
        changedService === null ? session : yield* sessions.byId(changedService.sessionId);
      const startId = previewTurnStartId(turnId);
      if (yield* startedUnder(startSession, name, startId)) {
        return {
          _tag: "Started",
          service: name,
          previewId,
          note: null,
        } satisfies PreviewPrepared;
      }
      const runsAs =
        (yield* conversations.byTurnId(turnId).pipe(Effect.orDie))?.author ??
        (changedService !== null
          ? yield* services.startedByOf(changedService.id)
          : seen._tag === "Free"
            ? seen.startedBy
            : null);
      let phase = firstPhaseOf(planned.success.recipePlan);
      const starting = (at: PreviewPhase) =>
        ({ _tag: "Starting", service: name, previewId, phase: at, note: null }) as const;
      if (!(yield* hold.report(starting(phase)))) {
        return {
          _tag: "Skipped",
          why: `another start of ${name} holds the preview`,
        } satisfies PreviewPrepared;
      }
      const follower: PlanFollower = {
        progress: (progress) =>
          Effect.suspend(() => {
            const next = previewPhaseOf(progress);
            if (next === null || next === phase) return Effect.void;
            phase = next;
            return Effect.asVoid(hold.report(starting(next)));
          }),
        admit: Effect.gen(function* () {
          if (!(yield* hold.holds)) return "claim-lost";
          const now = yield* previewNow(session, name, previewId);
          return now._tag === "Stopped" ? "stopped" : now._tag === "Running" ? "taken" : null;
        }),
      };
      if (changedService !== null) {
        yield* stopService(changedService.id, WORKSPACE_STOP).pipe(
          Effect.catchTag("ServiceNotFoundError", () => Effect.void),
        );
      }
      const begun = yield* beginRecipePlan(
        startSession,
        name,
        { kind: "system", runsAs },
        startId,
        planned.success,
        false,
        follower,
      ).pipe(Effect.result);
      if (Result.isFailure(begun)) {
        return {
          _tag: "Refused",
          service: name,
          previewId,
          reason: begun.failure.message,
        } satisfies PreviewPrepared;
      }
      const plan = begun.success;
      const ended = yield* Deferred.await(plan.done).pipe(
        Effect.onInterrupt(() => abandonPlan(plan, follower)),
        Effect.exit,
      );
      return yield* previewStartOutcome(session, name, previewId, plan, ended);
    });

    const runningSetupInputsChanged = Effect.fnUntraced(
      function* (session: Session, setup: SetupDeclaration) {
        const copy = yield* worktreeCopyOf(session);
        const workspace =
          copy._tag === "Workspace"
            ? copy.workspace
            : yield* workspaceForSupportingProcess(session);
        return yield* setupRunner.inputsChanged({
          setup,
          worktreeId: session.worktreeId,
          copy,
          workspace,
          person: null,
        });
      },
      Effect.catch(() => Effect.succeed(false)),
    );

    // Capture wakes share the screen's workspace resume. Live executors work
    // with a paused lease too; co-located worktrees keep their restart path.
    const workspaceForPreview = (session: Session, starter: string | null) =>
      workspaceForSupportingProcess(session).pipe(
        Effect.catchTag("SealantPlatformError", (error) =>
          Effect.fail(
            workspaceMissing(error) ? new SessionNotLiveError({ sessionId: session.id }) : error,
          ),
        ),
        Effect.catchTag("SessionNotLiveError", () =>
          Effect.gen(function* () {
            if (capture !== null) {
              if (starter === null) return yield* previewRefused("starter-no-standing");
              if (session.sealantWorkspaceId !== null) {
                yield* workspaceCaller.mayAct(session.sealantWorkspaceId).pipe(
                  asSealantUser(starter),
                  Effect.mapError(() => previewRefused("starter-no-standing")),
                );
                const retired = yield* retirementRefusalFor(session.sealantWorkspaceId, starter);
                if (retired !== null) return yield* previewRefused("workspace-retiring", retired);
              }
              return yield* oneLaunch(session.id)(
                wakeWorkspace(session.id, { reason: "preview", runsAs: starter }),
              ).pipe(Effect.flatMap(workspaceForSupportingProcess));
            }
            if (session.sealantWorkspaceId === null)
              return yield* previewRefused("workspace-not-live");
            const workspaceId = session.sealantWorkspaceId;
            const status = yield* sealantWorkspaces.workspaceStatus(workspaceId);
            yield* workspaceCaller.mayAct(workspaceId).pipe(
              asSealantUser(starter),
              Effect.mapError(() => previewRefused("starter-no-standing")),
            );
            const retired = yield* retirementRefusalFor(workspaceId, starter);
            if (retired !== null) return yield* previewRefused("workspace-retiring", retired);
            if (status !== "stopped") return yield* previewRefused("workspace-not-live");
            const workspace: WorkspaceRef = { id: workspaceId };
            return yield* sealantWorkspaces.restartWorkspace(workspaceId).pipe(
              Effect.as(workspace),
              Effect.mapError(() => previewRefused("workspace-not-live")),
            );
          }),
        ),
        Effect.mapError((error) =>
          error instanceof PreviewStartRefused
            ? error
            : previewRefused("workspace-not-live", error._tag),
        ),
      );

    return PreviewPreparations.of({
      restartReplacedServices,
      serviceDeclarations,
      preparePreview,
      workspaceForPreview,
    });
  });
  static readonly layerNoDeps: Layer.Layer<
    PreviewPreparations,
    never,
    | SealantPlatformServices
    | WorkspaceCaller
    | ServicesRepo
    | ProjectServiceRecipesRepo
    | SessionPrincipals
    | ExecutorLayouts
    | ExecutorWiring
    | ServiceLifecycles
    | WorkspaceFiles
    | ServiceRecipes
    | ServiceRecords
    | ServicePlanRuns
    | ServiceStops
    | LaunchGating
    | WorkspaceWakes
    | PreviewControlsRepo
    | PreviewsRepo
    | SessionsRepo
    | ConversationTurnsRepo
    | SessionProcessesRepo
  > = Layer.effect(this, this.make);
  static readonly layer: Layer.Layer<
    PreviewPreparations,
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
    | ProtocolTurns
    | WorkspaceGitHooks
    | SessionSocketHost
    | WorkspaceHostUserNamespaces
    | AccessPolicies
    | SessionGitOpsRepo
    | MessageSettingsRepo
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
    | SessionRollbacksRepo
    | CaptureRetentionRepo
    | SessionListsRepo
    | SessionExecutorsRepo
    | SessionLaunchRecordsRepo
    | SessionLifecycleRepo
    | SessionCaptureDrainsRepo
    | SessionExecutorEvidenceRepo
    | SessionCaptureObservationsRepo
    | SessionsRepo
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
          ServiceRecipes.layer,
          ServiceRecords.layer,
          ServicePlanRuns.layer,
          WorkspaceFiles.layer,
          ServiceLifecycles.layer,
          ServiceStops.layer,
          ExecutorWiring.layer,
          SessionPrincipals.layer,
          ExecutorLayouts.layer,
          LaunchGating.layer,
          WorkspaceWakes.layer,
        ),
      ),
    ),
  );
}
