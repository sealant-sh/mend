import {
  type SetupRunAgain,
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
  type AgentConversationRepo,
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
} from "@mend/db";
import { type SessionProcessId, type SessionId, type ServiceId } from "@mend/domain";
import {
  type Session,
  type Service,
  type ServiceRecipe,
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
import {
  Effect,
  Deferred,
  Exit,
  Result,
  Duration,
  Option,
  Clock,
  Context,
  Layer,
  Scope,
} from "effect";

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
import { type DependencyAddress, type PreviewUrls } from "../../service-launch.ts";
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

/** A recipe's plan run step by step: its setup, each Service and the dependencies it waits for or starts. */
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
  /** One dependency that is not running is left out; a lookup that fails refuses. */
  readonly attemptDependencyAddressesOf: (
    attemptId: SessionProcessId | null,
    sessionId: SessionId,
  ) => Effect.Effect<DependencyAddress[], ServiceStartError>;
}

/** A recipe's plan run step by step: its setup, each Service and the dependencies it waits for or starts. */
export class ServicePlanRuns extends Context.Service<ServicePlanRuns, ServicePlanRunsShape>()(
  "@mend/sessions/engine/service-starts/ServicePlanRuns",
) {
  static readonly make: Effect.Effect<
    ServicePlanRunsShape,
    never,
    | Scope.Scope
    | SealantClient
    | SessionsRepo
    | SessionProcessesRepo
    | ServicesRepo
    | ServiceForwardsRepo
    | ServiceLifecycles
    | ServiceRecipes
    | ServiceRecords
    | ServicePlanRegistry
    | ServiceAttempts
  > = Effect.gen(function* () {
    // Capture the layer's clock for synchronous protocol callbacks as well as engine effects.
    // Epoch milliseconds remain comparable with persisted records and platform timestamps.
    const clock = yield* Clock.Clock;
    const scope = yield* Effect.scope;
    const sealant = yield* SealantClient;
    const sessions = yield* SessionsRepo;
    const processes = yield* SessionProcessesRepo;
    const services = yield* ServicesRepo;
    const serviceForwards = yield* ServiceForwardsRepo;
    const { readServiceView, withServiceLifecycle } = yield* ServiceLifecycles;
    const { recipePlanFrom, recipePlanOf } = yield* ServiceRecipes;
    const {
      recordReadiness,
      liveServiceNamed,
      awaitAdoptedPort,
      recordObservation,
      attemptReadyOf,
      dependencyAddressesOf,
      beginAdoption,
    } = yield* ServiceRecords;
    const { dependencyLaunches, runPlanSetup, servicePlans } = yield* ServicePlanRegistry;
    const { awaitServicePort, runServiceStart } = yield* ServiceAttempts;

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
      if (service.transport === "udp" || (yield* processes.reached(attempt.id))) {
        return { _tag: "Ready" } as const;
      }
      const ptyId = attempt.sealantSessionId;
      if (ptyId === null)
        return { _tag: "NotReady", reason: "its process has not started" } as const;
      // The workspace and the PTY read first: one sealant no longer knows fails here.
      yield* sealant.workspaceStatus(attempt.sealantWorkspaceId);
      yield* sealant.sessionStatus(attempt.sealantWorkspaceId, ptyId);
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

    return ServicePlanRuns.of({ runServiceRecipe, beginRecipePlan, attemptDependencyAddressesOf });
  });
  static readonly layerNoDeps: Layer.Layer<
    ServicePlanRuns,
    never,
    | SealantClient
    | SessionsRepo
    | SessionProcessesRepo
    | ServicesRepo
    | ServiceForwardsRepo
    | ServiceLifecycles
    | ServiceRecipes
    | ServiceRecords
    | ServicePlanRegistry
    | ServiceAttempts
  > = Layer.effect(this, this.make);
  static readonly layer: Layer.Layer<
    ServicePlanRuns,
    never,
    | SealantClient
    | SessionsRepo
    | SessionProcessesRepo
    | ServicesRepo
    | ServiceForwardsRepo
    | ServiceHost
    | WorkspaceCaller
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
    | AgentConversationRepo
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
    | PreviewUrls
    | EventPublisher
    | ForwardAdapter
    | ProtocolHost
    | WorkspaceGitHooks
    | SessionSocketHost
  > = memoizedLayer(() =>
    this.layerNoDeps.pipe(
      Layer.provide(
        Layer.mergeAll(
          ServiceRecords.layer,
          ServiceLifecycles.layer,
          ServicePlanRegistry.layer,
          ServiceRecipes.layer,
          ServiceAttempts.layer,
        ),
      ),
    ),
  );
}
