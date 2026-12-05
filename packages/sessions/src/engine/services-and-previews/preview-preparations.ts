import {
  type SessionNotFoundError,
  type ProjectNotFoundError,
  SessionsRepo,
  SessionProcessesRepo,
  ServicesRepo,
  PreviewsRepo,
  ProjectServiceRecipesRepo,
  AgentConversationRepo,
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
  type MessageSettingsRepo,
} from "@mend/db";
import {
  type SessionId,
  type SessionProcessId,
  type PreviewId,
  type AgentTurnId,
} from "@mend/domain";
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
  isWakeShell,
} from "@mend/domain/workbench";
import { type NetworkConfig } from "@mend/network";
import {
  type WorkspaceRef,
  type SealantPlatformError,
  asSealantUser,
  SealantClient,
  type PersonLayoutPlatform,
} from "@mend/sealant";
import {
  type DeploymentConfig,
  type DotfilesStore,
  type SourcePolicy,
  type SecretCipher,
  type MendKeys,
  type AgentBridge,
} from "@mend/store";
import { Effect, Exit, Cause, Option, Result, Deferred, Clock, Context, Layer } from "effect";

import { type AccessPolicyStore, type AccessPolicies } from "../../access-policy.ts";
import { type CaptureRuntime, type CaptureDrainPolicy } from "../../capture-runtime.ts";
import { type DotfilesCloner } from "../../dotfiles.ts";
import { type ForwardAdapter } from "../../forward.ts";
import { type HarnessLayoutConfig } from "../../harness-layout-steps.ts";
import { type WorkspaceHostUserNamespaces } from "../../host-user-namespaces.ts";
import { ProtocolHost } from "../../protocol-host.ts";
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
import { DrainRegistry } from "../capture/drain-registry.ts";
import { LaunchRegistry } from "../capture/launch-registry.ts";
import { SessionGates } from "../capture/session-gates.ts";
import { Conversations } from "../conversations.ts";
import { PreviewStartRefused, SessionNotLiveError } from "../errors.ts";
import { ExecutorLayouts } from "../executors/layouts.ts";
import { ServiceLifecycles } from "../executors/service-lifecycles.ts";
import { ExecutorWiring } from "../executors/wiring.ts";
import { SessionLaunches } from "../launches.ts";
import { memoizedLayer } from "../memoized-layer.ts";
import { SessionPrincipals } from "../principals.ts";
import { WorkspaceProvisioning } from "../provisioning.ts";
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
import { ServicePlanRegistry } from "../workspace-services/service-plan-registry.ts";
import { ServiceRecipes } from "../workspace-services/service-recipes.ts";
import { ServiceRecords } from "../workspace-services/service-records.ts";

/** A preview made ready before a person opens it, the declared Services it reads from, and an idle preview stopped. */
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
  readonly stopIdlePreview: (
    previewId: PreviewId,
    attemptId: SessionProcessId,
    idleMs: number,
    beforeStop: Effect.Effect<void>,
  ) => Effect.Effect<boolean>;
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

/** A preview made ready before a person opens it, the declared Services it reads from, and an idle preview stopped. */
export class PreviewPreparations extends Context.Service<
  PreviewPreparations,
  PreviewPreparationsShape
>()("@mend/sessions/engine/services-and-previews/PreviewPreparations") {
  static readonly make: Effect.Effect<
    PreviewPreparationsShape,
    never,
    | SealantClient
    | WorkspaceCaller
    | AgentConversationRepo
    | ProtocolHost
    | SessionsRepo
    | SessionProcessesRepo
    | ServicesRepo
    | PreviewsRepo
    | ProjectServiceRecipesRepo
    | SessionPrincipals
    | SessionGates
    | LaunchRegistry
    | DrainRegistry
    | ExecutorLayouts
    | ExecutorWiring
    | ServiceLifecycles
    | WorkspaceProvisioning
    | ServiceRecipes
    | ServiceRecords
    | ServicePlanRegistry
    | ServicePlanRuns
    | ServiceStops
    | SessionLaunches
    | Conversations
  > = Effect.gen(function* () {
    // Capture the layer's clock for synchronous protocol callbacks as well as engine effects.
    // Epoch milliseconds remain comparable with persisted records and platform timestamps.
    const clock = yield* Clock.Clock;
    const sealant = yield* SealantClient;

    // Whose platform identity a call about a workspace runs as (`workspace-caller.ts`): the
    // engine tells it when a creator is recorded, and asks it before restoring a process.
    const workspaceCaller = yield* WorkspaceCaller;
    const conversations = yield* AgentConversationRepo;
    const protocolHost = yield* ProtocolHost;
    const sessions = yield* SessionsRepo;
    const processes = yield* SessionProcessesRepo;
    const services = yield* ServicesRepo;
    const previews = yield* PreviewsRepo;
    const projectRecipes = yield* ProjectServiceRecipesRepo;
    const { capture } = yield* SessionPrincipals;
    const { launchGate } = yield* SessionGates;
    const { creatingExecutors } = yield* LaunchRegistry;
    const { drains } = yield* DrainRegistry;
    const { retirementRefusalFor, turnsBeingQueued } = yield* ExecutorLayouts;
    const { setupRunner } = yield* ExecutorWiring;
    const { withServiceLifecycle, recordStop } = yield* ServiceLifecycles;
    const { workspaceForSupportingProcess } = yield* WorkspaceProvisioning;
    const { declarationsOf, mendTomlOf, recipePlanFrom, worktreeCopyOf } = yield* ServiceRecipes;
    const { liveServiceNamed } = yield* ServiceRecords;
    const { servicePlans } = yield* ServicePlanRegistry;
    const { runServiceRecipe, beginRecipePlan } = yield* ServicePlanRuns;
    const { stopService, stopServiceUnlocked } = yield* ServiceStops;
    const { ownedByProcess, oneLaunch } = yield* SessionLaunches;
    const { wakeWorkspace } = yield* Conversations;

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
      const control = previewId === null ? null : yield* previews.controlOf(previewId);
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
      if (previewId !== null && (yield* previews.controlOf(previewId))._tag === "Stopped") {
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
        (yield* conversations.byTurnId(turnId))?.author ??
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
            if ((yield* previews.controlOf(previewId))._tag === "Stopped") return false;
            const attempt = yield* processes.byId(attemptId);
            if (attempt === null || attempt.exitedAt !== null) return false;
            const activity = yield* previews.activityOf(previewId);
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
            for (const member of yield* sessions.listForWorktree(session.worktreeId)) {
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
              yield* previews.recordIdleStop(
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
            const status = yield* sealant.workspaceStatus(workspaceId);
            yield* workspaceCaller.mayAct(workspaceId).pipe(
              asSealantUser(starter),
              Effect.mapError(() => previewRefused("starter-no-standing")),
            );
            const retired = yield* retirementRefusalFor(workspaceId, starter);
            if (retired !== null) return yield* previewRefused("workspace-retiring", retired);
            if (status !== "stopped") return yield* previewRefused("workspace-not-live");
            const workspace: WorkspaceRef = { id: workspaceId };
            return yield* sealant.restartWorkspace(workspaceId).pipe(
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
      stopIdlePreview,
      preparePreview,
      workspaceForPreview,
    });
  });
  static readonly layerNoDeps: Layer.Layer<
    PreviewPreparations,
    never,
    | SealantClient
    | WorkspaceCaller
    | AgentConversationRepo
    | ProtocolHost
    | SessionsRepo
    | SessionProcessesRepo
    | ServicesRepo
    | PreviewsRepo
    | ProjectServiceRecipesRepo
    | SessionPrincipals
    | SessionGates
    | LaunchRegistry
    | DrainRegistry
    | ExecutorLayouts
    | ExecutorWiring
    | ServiceLifecycles
    | WorkspaceProvisioning
    | ServiceRecipes
    | ServiceRecords
    | ServicePlanRegistry
    | ServicePlanRuns
    | ServiceStops
    | SessionLaunches
    | Conversations
  > = Layer.effect(this, this.make);
  static readonly layer: Layer.Layer<
    PreviewPreparations,
    never,
    | SealantClient
    | WorkspaceCaller
    | AgentConversationRepo
    | ProtocolHost
    | SessionsRepo
    | SessionProcessesRepo
    | ServicesRepo
    | PreviewsRepo
    | ProjectServiceRecipesRepo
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
    | WorkspaceGitHooks
    | SessionSocketHost
    | WorkspaceHostUserNamespaces
    | AccessPolicies
    | SessionGitOpsRepo
    | MessageSettingsRepo
  > = memoizedLayer(() =>
    this.layerNoDeps.pipe(
      Layer.provide(
        Layer.mergeAll(
          ServiceRecipes.layer,
          ServiceRecords.layer,
          ServicePlanRuns.layer,
          WorkspaceProvisioning.layer,
          ServiceLifecycles.layer,
          ServiceStops.layer,
          ExecutorWiring.layer,
          SessionLaunches.layer,
          SessionGates.layer,
          LaunchRegistry.layer,
          ExecutorLayouts.layer,
          DrainRegistry.layer,
          ServicePlanRegistry.layer,
          SessionPrincipals.layer,
          Conversations.layer,
        ),
      ),
    ),
  );
}
