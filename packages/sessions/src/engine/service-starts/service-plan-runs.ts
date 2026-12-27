import {
  type SetupRunAgain,
  SessionsRepo,
  type SessionProcessesRepo,
  type ServiceForwardsRepo,
  type ServicesRepo,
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
  type SessionProcessObservationsRepo,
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
import { type SessionId, type ServiceId } from "@mend/domain";
import {
  type Session,
  type Service,
  type ResourceDependencyStopped,
  type SetupStepFailure,
  ServiceStartProgress,
  ServiceStartStep,
  ServiceStartSetup,
  ServiceView,
  type ServiceDeclarations,
} from "@mend/domain/workbench";
import { type NetworkConfig } from "@mend/network";
import {
  forkSealantBackground,
  withSealantRequestPriority,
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
import { Effect, Deferred, Exit, Result, Duration, Option, Context, Layer, Scope } from "effect";

import { type AccessPolicyStore } from "../../access-policy.ts";
import { type CaptureRuntime, type CaptureDrainPolicy } from "../../capture-runtime.ts";
import { type DotfilesCloner } from "../../dotfiles.ts";
import { type ForwardAdapter } from "../../forward.ts";
import { type HarnessLayoutConfig } from "../../harness-layout-steps.ts";
import { type ProtocolHost } from "../../protocol-host.ts";
import { type PlannedRecipe, type PlanSetup } from "../../recipe-plan.ts";
import { type ResourceRuntime } from "../../resources/runtime.ts";
import { type ResourceStatusReads } from "../../resources/status-reads.ts";
import { ServiceBindError, type ServiceHost } from "../../service-host.ts";
import { type PreviewUrls } from "../../service-launch.ts";
import { type SessionRepository } from "../../session-repository.ts";
import { type SessionSocketHost } from "../../session-socket.ts";
import { type WorkspaceCaller } from "../../workspace-caller.ts";
import { type WorkspaceGitHooks } from "../../workspace-git-hooks.ts";
import { type WorktreeReads } from "../../worktree-reads.ts";
import { ServiceStartError, ServiceStartUnderWayError } from "../errors.ts";
import { type AcceptedStart } from "../executors.ts";
import { ServiceLifecycles } from "../executors/service-lifecycles.ts";
import { memoizedLayer } from "../memoized-layer.ts";
import {
  SERVICE_START_HOLD_MS,
  SERVICE_PLAN_KEPT_MS,
  outcomeOf,
  planKey,
  admissionOf,
  stepTo,
  setupTo,
} from "../service-starts.ts";
import { type SessionScopeRegistry } from "../session-scope-registry.ts";
import { failureWords, onFailureOrDefect } from "../unrecorded.ts";
import {
  type PlanFailure,
  type ServicePlan,
  progressTo,
  type PlanEnd,
  type PlanFollower,
} from "../workspace-services.ts";
import { ServicePlanRegistry } from "../workspace-services/service-plan-registry.ts";
import { ServiceRecipes } from "../workspace-services/service-recipes.ts";
import { ServiceRecords } from "../workspace-services/service-records.ts";
import { ServiceAttempts } from "./service-attempts.ts";
import { ServiceDependencies } from "./service-dependencies.ts";

/** A recipe's plan run step by step: its setup, then each Service, starting the dependencies it needs. */
export interface ServicePlanRunsShape {
  readonly runServiceRecipe: (
    sessionId: SessionId,
    name: string,
    cause: AcceptedStart,
    startId: string | null,
    setupAgain?: boolean,
  ) => Effect.Effect<ServiceView, PlanFailure | ServiceStartUnderWayError>;
  /**
   * The plan `startId` names in the session, begun now unless one under it is still kept: a
   * caller with the same start id follows that plan to its end. A plan whose follower lost its
   * claim never started its Service, and a new one takes its place.
   */
  readonly beginRecipePlan: (
    session: Session,
    name: string,
    cause: AcceptedStart,
    startId: string | null,
    planned: {
      declared: ServiceDeclarations;
      recipePlan: {
        readonly _tag: "Planned";
        readonly steps: ReadonlyArray<PlannedRecipe>;
        readonly setup: PlanSetup;
      };
      fileName: string;
    },
    setupAgain: boolean,
    follower: PlanFollower | null,
  ) => Effect.Effect<ServicePlan, ServiceStartError | ServiceBindError>;
}

/** A recipe's plan run step by step: its setup, then each Service, starting the dependencies it needs. */
export class ServicePlanRuns extends Context.Service<ServicePlanRuns, ServicePlanRunsShape>()(
  "@mend/sessions/engine/service-starts/ServicePlanRuns",
) {
  static readonly make: Effect.Effect<
    ServicePlanRunsShape,
    never,
    | Scope.Scope
    | ServiceLifecycles
    | ServiceRecipes
    | ServiceRecords
    | ServicePlanRegistry
    | ServiceAttempts
    | ServiceDependencies
    | SessionsRepo
  > = Effect.gen(function* () {
    const scope = yield* Effect.scope;
    const sessions = yield* SessionsRepo;
    const { readServiceView, withServiceLifecycle } = yield* ServiceLifecycles;
    const { recipePlanFrom, recipePlanOf } = yield* ServiceRecipes;
    const {
      liveServiceNamed,
      awaitAdoptedPort,
      recordObservation,
      dependencyAddressesOf,
      beginAdoption,
    } = yield* ServiceRecords;
    const { dependencyLaunches, runPlanSetup, servicePlans } = yield* ServicePlanRegistry;
    const { runServiceStart } = yield* ServiceAttempts;
    const { awaitLiveService, joinDependency } = yield* ServiceDependencies;

    /**
     * One recipe of a plan, started or met: a dependency already live is waited for (never
     * started again), an adopt-only recipe is adopted and its port waited for, and anything else
     * starts. The Service asked for is always started: one live by now is refused as a name
     * taken, as any start of it is.
     */
    const startPlanStep = Effect.fnUntraced(function* (
      sessionId: SessionId,
      step: PlannedRecipe,
      role: "dependency" | "target",
      filePreview: string | null,
      cause: AcceptedStart,
      startId: string | null,
      onBegun: (service: Service) => Effect.Effect<void>,
      beforeAttempt: Effect.Effect<void, ServiceStartError> = Effect.void,
    ) {
      const { recipe, launch } = step;
      const declarationSource =
        recipe.source === "file" ? ("recipe-file" as const) : ("recipe-project" as const);
      const live =
        role === "target"
          ? null
          : yield* withServiceLifecycle(liveServiceNamed(sessionId, recipe.name));
      if (live !== null) {
        yield* onBegun(live.service);
        return {
          view: yield* readServiceView(live.service.id),
          outcome: yield* awaitLiveService(live, recipe),
          reused: true,
        };
      }
      if (launch === null) {
        const adopted = yield* withServiceLifecycle(
          Effect.andThen(
            beforeAttempt,
            beginAdoption(
              sessionId,
              recipe.port,
              recipe.name,
              recipe.protocol,
              recipe.browserScheme,
              declarationSource,
              { host: recipe.host, address: recipe.address },
            ),
          ),
        );
        yield* onBegun(adopted.service);
        if (recipe.protocol === "udp") {
          return {
            view: yield* readServiceView(adopted.service.id),
            outcome: { _tag: "Ready" } as const,
            reused: false,
          };
        }
        const verdict = yield* awaitAdoptedPort(
          adopted.workspaceId,
          recipe.port,
          recipe.ready.timeoutMs,
        );
        yield* recordObservation(adopted.service.id, adopted.forwardId, verdict);
        return {
          view: yield* readServiceView(adopted.service.id),
          outcome: outcomeOf(verdict),
          reused: false,
        };
      }
      const started = yield* runServiceStart(
        sessionId,
        {
          name: recipe.name,
          port: recipe.port,
          protocol: recipe.protocol,
          browserScheme: recipe.browserScheme,
          declarationSource,
          launch,
          filePreview,
          dependencies: yield* dependencyAddressesOf(sessionId, launch.depends),
          beforeAttempt,
        },
        cause,
        startId,
        onBegun,
      );
      return { ...started, reused: false };
    });

    const dependencyStep = (
      sessionId: SessionId,
      step: PlannedRecipe,
      filePreview: string | null,
      cause: AcceptedStart,
    ) =>
      Effect.suspend(() => {
        const key = `${sessionId} ${step.recipe.name}`;
        const launching = dependencyLaunches.get(key);
        if (launching !== undefined) return joinDependency(sessionId, step, launching);
        const launch = Deferred.makeUnsafe<ServiceId, PlanFailure>();
        dependencyLaunches.set(key, launch);
        const settle = (exit: Exit.Exit<ServiceId, PlanFailure>) =>
          Effect.suspend(() => {
            if (dependencyLaunches.get(key) === launch) dependencyLaunches.delete(key);
            return Deferred.done(launch, exit);
          });
        return startPlanStep(sessionId, step, "dependency", filePreview, cause, null, (service) =>
          Effect.asVoid(settle(Exit.succeed(service.id))),
        ).pipe(
          Effect.onExit((exit) =>
            Exit.isFailure(exit) ? settle(Exit.failCause(exit.cause)) : Effect.void,
          ),
        );
      });

    const runPlan = Effect.fn("SessionEngine.runPlan")(function* (
      plan: ServicePlan,
      steps: ReadonlyArray<PlannedRecipe>,
      filePreview: string | null,
      cause: AcceptedStart,
      startId: string | null,
      setup: PlanSetup,
      runAgain: SetupRunAgain,
    ) {
      const targetStep = steps.at(-1);
      if (targetStep === undefined)
        return yield* Effect.die(new Error("a plan without its Service"));
      const target = targetStep.recipe;
      const end = (
        state: "failed" | "stopped",
        message: string,
        resourceStopped?: ResourceDependencyStopped,
        setupFailed?: SetupStepFailure,
      ) =>
        Effect.suspend(() =>
          progressTo(plan, new ServiceStartProgress({ ...plan.progress, state, message })),
        ).pipe(
          Effect.andThen(
            Effect.fail(
              new ServiceStartError({
                message,
                ...(resourceStopped === undefined ? {} : { resourceStopped }),
                ...(setupFailed === undefined ? {} : { setupFailed }),
              }),
            ),
          ),
        );
      const stoppedWords = `a Stop came before ${target.name} started`;
      // Its follower admits each command the plan would start, not only the Service's attempt: a
      // preparation that lost its claim starts no setup and no dependency either.
      const admitted = admissionOf(plan).pipe(
        Effect.catch((refusal) =>
          end(plan.refused === "stopped" ? "stopped" : "failed", refusal.message),
        ),
      );
      if (setup._tag === "Declared") {
        yield* admitted;
        const ran = yield* runPlanSetup(plan, setup.setup, cause, runAgain).pipe(Effect.result);
        if (Result.isFailure(ran)) {
          const left = plan.progress.setup;
          if (left !== null && (left.state === "waiting" || left.state === "running")) {
            yield* plan.stopped
              ? setupTo(plan, "stopped", left.step)
              : setupTo(plan, "failed", left.step, ran.failure.message);
          }
          return yield* plan.stopped
            ? end("stopped", stoppedWords)
            : end("failed", ran.failure.message, undefined, ran.failure.setupFailed);
        }
      }
      for (const planned of steps.slice(0, -1)) {
        const dependency = planned.recipe;
        if (plan.stopped) return yield* end("stopped", stoppedWords);
        yield* admitted;
        yield* stepTo(plan, dependency.name, "starting");
        const met = yield* dependencyStep(plan.sessionId, planned, filePreview, cause).pipe(
          Effect.result,
        );
        if (Result.isSuccess(met) && met.success.outcome._tag === "Ready") {
          yield* stepTo(plan, dependency.name, met.success.reused ? "reused" : "ready");
          continue;
        }
        if (plan.stopped) {
          yield* stepTo(plan, dependency.name, "stopped");
          return yield* end("stopped", stoppedWords);
        }
        const [state, why] = Result.isFailure(met)
          ? (["failed", met.failure.message] as const)
          : met.success.outcome._tag === "NotReady"
            ? (["not-ready", met.success.outcome.reason] as const)
            : (["stopped", "it was stopped before it answered"] as const);
        yield* stepTo(plan, dependency.name, state, why);
        return yield* end(
          "failed",
          `${dependency.name} did not start, so ${target.name} was not started · ${why}`,
          Result.isFailure(met) && met.failure instanceof ServiceStartError
            ? met.failure.resourceStopped
            : undefined,
        );
      }
      if (plan.stopped) return yield* end("stopped", stoppedWords);
      const started = yield* startPlanStep(
        plan.sessionId,
        targetStep,
        "target",
        filePreview,
        cause,
        startId,
        (service) =>
          Effect.sync(() => {
            plan.target = service.id;
          }).pipe(Effect.andThen(stepTo(plan, target.name, "starting"))),
        admissionOf(plan),
      ).pipe(
        // A start that died ends its plan's step as a failed one does, never left `starting`.
        onFailureOrDefect((failure) =>
          stepTo(
            plan,
            target.name,
            plan.stopped ? "stopped" : "failed",
            failureWords(failure),
          ).pipe(
            Effect.andThen(
              Effect.suspend(() =>
                progressTo(
                  plan,
                  new ServiceStartProgress({
                    ...plan.progress,
                    state: plan.stopped ? "stopped" : "failed",
                    message: failureWords(failure),
                  }),
                ),
              ),
            ),
          ),
        ),
      );
      const { outcome } = started;
      yield* outcome._tag === "Ready"
        ? stepTo(plan, target.name, "ready")
        : outcome._tag === "NotReady"
          ? stepTo(plan, target.name, "not-ready", outcome.reason)
          : stepTo(plan, target.name, "stopped");
      yield* progressTo(
        plan,
        new ServiceStartProgress({
          ...plan.progress,
          state: outcome._tag === "Ended" ? "stopped" : "started",
        }),
      );
      return { view: started.view, outcome } satisfies PlanEnd;
    });

    /**
     * The plan `startId` names in the session, begun now unless one under it is still kept: a
     * caller with the same start id follows that plan to its end. A plan whose follower lost its
     * claim never started its Service, and a new one takes its place.
     */
    const beginRecipePlan = Effect.fnUntraced(function* (
      session: Session,
      name: string,
      cause: AcceptedStart,
      startId: string | null,
      planned: Effect.Success<ReturnType<typeof recipePlanFrom>>,
      setupAgain: boolean,
      follower: PlanFollower | null,
    ) {
      const sessionId = session.id;
      const { declared, recipePlan } = planned;
      const { steps, setup } = recipePlan;
      if (setup._tag === "Refused" && cause.kind === "system") {
        return yield* new ServiceStartError({
          message: `${planned.fileName} refuses [setup], so ${name} is not started automatically: ${setup.line}`,
        });
      }
      const key = planKey(sessionId, startId ?? crypto.randomUUID());
      const kept = servicePlans.get(key);
      if (kept !== undefined && kept.refused !== "claim-lost") {
        if (follower !== null && kept.progress.state === "running") kept.follower = follower;
        return kept;
      }
      // Before any dependency starts: a refused start leaves nothing new running.
      if ((yield* liveServiceNamed(sessionId, name)) !== null) {
        return yield* new ServiceBindError({
          message: `A live Service named "${name}" already exists in this session — stop it or pick another name.`,
        });
      }
      const plan: ServicePlan = {
        sessionId,
        names: new Set(steps.map((step) => step.recipe.name)),
        progress: new ServiceStartProgress({
          service: name,
          state: "running",
          steps: steps.map(
            ({ recipe }) =>
              new ServiceStartStep({
                name: recipe.name,
                port: recipe.port,
                state: "waiting",
                reason: null,
              }),
          ),
          message: null,
          setup:
            setup._tag === "None"
              ? null
              : setup._tag === "Refused"
                ? new ServiceStartSetup({ state: "refused", step: null, reason: setup.line })
                : new ServiceStartSetup({ state: "waiting", step: null, reason: null }),
        }),
        stopped: false,
        stopping: Deferred.makeUnsafe<void>(),
        target: null,
        done: Deferred.makeUnsafe<PlanEnd, PlanFailure>(),
        previewable: steps.at(-1)?.recipe.browserScheme === "http",
        follower,
        refused: null,
      };
      servicePlans.set(key, plan);
      yield* runPlan(
        plan,
        steps,
        declared.preview?.service ?? null,
        cause,
        startId,
        setup,
        cause.kind === "system" ? "never" : setupAgain ? "always" : "after-failure",
      ).pipe(
        Effect.scoped,
        withSealantRequestPriority(cause.kind === "system" ? "normal" : "interactive"),
        Effect.onExit((exit) =>
          Deferred.done(plan.done, exit).pipe(
            Effect.andThen(Effect.sleep(Duration.millis(SERVICE_PLAN_KEPT_MS))),
            Effect.andThen(
              Effect.sync(() => {
                if (servicePlans.get(key) === plan) servicePlans.delete(key);
              }),
            ),
            forkSealantBackground(scope),
          ),
        ),
        forkSealantBackground(scope),
      );
      return plan;
    });

    const runServiceRecipe = Effect.fn("SessionEngine.runServiceRecipe")(function* (
      sessionId: SessionId,
      name: string,
      cause: AcceptedStart,
      startId: string | null,
      setupAgain = false,
    ) {
      const session = yield* sessions.byId(sessionId);
      const planned = yield* recipePlanOf(session, name);
      const plan = yield* beginRecipePlan(session, name, cause, startId, planned, setupAgain, null);
      const settled = yield* Deferred.await(plan.done).pipe(
        Effect.timeoutOption(Duration.millis(SERVICE_START_HOLD_MS)),
      );
      const withSetup = (view: ServiceView) =>
        new ServiceView({ ...view, setup: plan.progress.setup });
      if (Option.isSome(settled)) return withSetup(settled.value.view);
      // Held long enough: the start goes on without its request.
      if (plan.target !== null) return withSetup(yield* readServiceView(plan.target));
      const setupState = plan.progress.setup?.state;
      if (setupState === "waiting" || setupState === "running") {
        return yield* new ServiceStartUnderWayError({
          message: `${name} waits on setup, which has not finished yet · the start goes on · mend service list`,
        });
      }
      const waiting = plan.progress.steps.find((step) => step.state === "starting");
      return yield* new ServiceStartUnderWayError({
        message: `${name} waits on ${waiting?.name ?? "its dependencies"}, which has not answered yet · the start goes on · mend service list`,
      });
    });

    return ServicePlanRuns.of({ runServiceRecipe, beginRecipePlan });
  });
  static readonly layerNoDeps: Layer.Layer<
    ServicePlanRuns,
    never,
    | ServiceLifecycles
    | ServiceRecipes
    | ServiceRecords
    | ServicePlanRegistry
    | ServiceAttempts
    | ServiceDependencies
    | SessionsRepo
  > = Layer.effect(this, this.make);
  static readonly layer: Layer.Layer<
    ServicePlanRuns,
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
    | SessionsRepo
    | SessionLifecycleRepo
    | SessionListsRepo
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
        Layer.mergeAll(
          ServiceLifecycles.layer,
          ServiceRecords.layer,
          ServiceAttempts.layer,
          ServicePlanRegistry.layer,
          ServiceRecipes.layer,
          ServiceDependencies.layer,
        ),
      ),
    ),
  );
}
