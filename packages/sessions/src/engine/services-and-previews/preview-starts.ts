import {
  SessionsRepo,
  SessionProcessesRepo,
  SessionProcessObservationsRepo,
  ServicesRepo,
  PreviewsRepo,
  PreviewControlsRepo,
  ServiceForwardsRepo,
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
  type UserGitAuthorRepo,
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
  type SessionHistoryRepo,
  type ImportedConversationsRepo,
  type ReferencesRepo,
  type ProjectMountsRepo,
  type ProjectLinksRepo,
  type SessionRepositoriesRepo,
  type OrganizationsRepo,
  type FoldersRepo,
  type InstanceRolesRepo,
  type ProjectEnvironmentRepo,
  type ProjectSecretsRepo,
  type ProjectClusterBindingsRepo,
  type ProjectServiceRecipesRepo,
  type HarnessLayoutsRepo,
  type OrganizationSettingsRepo,
  type SessionChannelTokensRepo,
  type HotWorkspacesRepo,
  type UserAgentLoginsRepo,
  type SetupRunsRepo,
  type SessionRunsRepo,
  type SessionPagesRepo,
  type ServiceObservationsRepo,
  type WorktreeChangesRepo,
  type CheckpointsRepo,
  type EventPublisher,
  type SessionGitOpsRepo,
  type MessageSettingsRepo,
  type OrganizationMembersRepo,
  type ExecutorRetirementsRepo,
  type LinuxIdentitiesRepo,
  type SharedConversationsRepo,
  type AgentMemoryHomesRepo,
  type SessionRollbacksRepo,
  type CaptureRetentionRepo,
  type SessionExecutorsRepo,
  type SessionLifecycleRepo,
  type SessionListsRepo,
  type SessionLaunchRecordsRepo,
  type SessionCaptureDrainsRepo,
  type SessionCaptureObservationsRepo,
  type SessionExecutorEvidenceRepo,
  type SessionRecoveryReadsRepo,
} from "@mend/db";
import { SealantWorkspaceId, type SessionProcessId } from "@mend/domain";
import {
  serviceStartCorrelation,
  type PreviewStartRequest,
  previewStartId,
  DEFAULT_SERVICE_LAUNCH,
  type Service,
  type SessionProcess,
} from "@mend/domain/workbench";
import { type NetworkConfig } from "@mend/network";
import {
  asSealantUser,
  type PersonLayoutPlatform,
  type SealantPlatformServices,
} from "@mend/sealant";
import {
  type DotfilesStore,
  type SourcePolicy,
  type SecretCipher,
  type DeploymentConfig,
  type MendKeys,
  type AgentBridge,
} from "@mend/store";
import { logFailure } from "@mend/telemetry";
import { Effect, Option, Deferred, Duration, Scope, Clock, Context, Layer } from "effect";

import { type AccessPolicyStore, type AccessPolicies } from "../../access-policy.ts";
import { type CaptureDrainPolicy, type CaptureRuntime } from "../../capture-runtime.ts";
import { type DotfilesCloner } from "../../dotfiles.ts";
import { portTarget, forwardStartupAction, ForwardAdapter } from "../../forward.ts";
import { type HarnessLayoutConfig } from "../../harness-layout-steps.ts";
import { type WorkspaceHostUserNamespaces } from "../../host-user-namespaces.ts";
import { type ProtocolHost } from "../../protocol-host.ts";
import type { ProtocolTurns } from "../../protocol-host/turns.ts";
import { type ResourceRuntime } from "../../resources/runtime.ts";
import { type ResourceStatusReads } from "../../resources/status-reads.ts";
import { type ServiceHost } from "../../service-host.ts";
import { type PreviewUrls } from "../../service-launch.ts";
import { type SessionRepository } from "../../session-repository.ts";
import { type SessionSocketHost } from "../../session-socket.ts";
import { WorkspaceCaller } from "../../workspace-caller.ts";
import { type WorkspaceGitHooks } from "../../workspace-git-hooks.ts";
import { type WorktreeReads } from "../../worktree-reads.ts";
import { SessionReconciles } from "../drains/session-reconciles.ts";
import { PreviewStartRefused, PreviewStartDeclined } from "../errors.ts";
import { ExecutorLayouts } from "../executors/layouts.ts";
import { ServiceLifecycles } from "../executors/service-lifecycles.ts";
import { ProcessOwnership } from "../launches/process-ownership.ts";
import { memoizedLayer } from "../memoized-layer.ts";
import { type ComputePlacement } from "../placement/index.ts";
import { WorkspaceFiles } from "../provisioning/workspace-files.ts";
import { planKey } from "../service-starts.ts";
import { ServiceAttempts } from "../service-starts/service-attempts.ts";
import { ServiceDependencies } from "../service-starts/service-dependencies.ts";
import { ServicePlanRuns } from "../service-starts/service-plan-runs.ts";
import {
  type AttemptDependencies,
  previewRefused,
  PREVIEW_JOIN_POLL_MS,
  type PreviewStartStep,
  joinStep,
  awaitPreviewRecipe,
} from "../services-and-previews.ts";
import { type SessionScopeRegistry } from "../session-scope-registry.ts";
import { type PlanFollower } from "../workspace-services.ts";
import { ProcessExits } from "../workspace-services/process-exits.ts";
import { ServicePlanRegistry } from "../workspace-services/service-plan-registry.ts";
import { ServiceRecipes } from "../workspace-services/service-recipes.ts";
import { ServiceRecords } from "../workspace-services/service-records.ts";
import { PreviewPreparations } from "./preview-preparations.ts";

/** A preview's Service started when a person opens it, joined when another start or a preparation is under way. */
export interface PreviewStartsShape {
  readonly ensurePreviewRunning: (
    request: PreviewStartRequest,
    claim: Effect.Effect<void, PreviewStartDeclined, Scope.Scope>,
  ) => Effect.Effect<SessionProcessId, PreviewStartRefused | PreviewStartDeclined>;
}

/** A preview's Service started when a person opens it, joined when another start or a preparation is under way. */
export class PreviewStarts extends Context.Service<PreviewStarts, PreviewStartsShape>()(
  "@mend/sessions/engine/services-and-previews/PreviewStarts",
) {
  static readonly make: Effect.Effect<
    PreviewStartsShape,
    never,
    | Scope.Scope
    | WorkspaceCaller
    | ServicesRepo
    | ServiceForwardsRepo
    | ForwardAdapter
    | ExecutorLayouts
    | ServiceLifecycles
    | WorkspaceFiles
    | ServiceRecipes
    | ProcessExits
    | ServiceRecords
    | ServicePlanRegistry
    | SessionReconciles
    | ServicePlanRuns
    | ServiceDependencies
    | ServiceAttempts
    | ProcessOwnership
    | PreviewPreparations
    | PreviewControlsRepo
    | PreviewsRepo
    | SessionsRepo
    | SessionProcessObservationsRepo
    | SessionProcessesRepo
  > = Effect.gen(function* () {
    // Capture the layer's clock for synchronous protocol callbacks as well as engine effects.
    // Epoch milliseconds remain comparable with persisted records and platform timestamps.
    const clock = yield* Clock.Clock;
    const scope = yield* Effect.scope;

    // Whose platform identity a call about a workspace runs as (`workspace-caller.ts`): the
    // engine tells it when a creator is recorded, and asks it before restoring a process.
    const workspaceCaller = yield* WorkspaceCaller;
    const sessions = yield* SessionsRepo;
    const processes = yield* SessionProcessesRepo;
    const sessionProcessObservations = yield* SessionProcessObservationsRepo;
    const services = yield* ServicesRepo;
    const serviceForwards = yield* ServiceForwardsRepo;
    const previews = yield* PreviewsRepo;
    const previewControls = yield* PreviewControlsRepo;
    const forwardAdapter = yield* ForwardAdapter;
    const { retirementRefusalFor } = yield* ExecutorLayouts;
    const { withServiceLifecycle } = yield* ServiceLifecycles;
    const { workspaceForSupportingProcess } = yield* WorkspaceFiles;
    const { recipePlanOf } = yield* ServiceRecipes;
    const { closeProcessPty, notStopped, markProcessExited } = yield* ProcessExits;
    const { bindServiceForward, recordReadiness } = yield* ServiceRecords;
    const { servicePlans } = yield* ServicePlanRegistry;
    const { reconcileSession } = yield* SessionReconciles;
    const { beginRecipePlan } = yield* ServicePlanRuns;
    const { attemptDependencyAddressesOf } = yield* ServiceDependencies;
    const { openServiceAttemptAsOwner, awaitServicePort } = yield* ServiceAttempts;
    const { ownedByProcess } = yield* ProcessOwnership;
    const { workspaceForPreview } = yield* PreviewPreparations;

    const previewLaunches = new Map<
      string,
      Deferred.Deferred<SessionProcessId, PreviewStartRefused | PreviewStartDeclined>
    >();

    const previewRemainingMs = (deadline: number) =>
      Math.max(0, deadline - clock.currentTimeMillisUnsafe());

    const joinPreviewAttempt = Effect.fnUntraced(function* (
      attemptId: SessionProcessId,
      deadline: number,
    ) {
      for (;;) {
        const attempt = yield* processes.byId(attemptId);
        if (attempt === null || attempt.exitedAt !== null) {
          return yield* previewRefused("command-failed", "the attempt ended before it answered");
        }
        if (attempt.status !== "starting") return attempt.id;
        const left = previewRemainingMs(deadline);
        if (left === 0) return yield* previewRefused("start-expired");
        yield* Effect.sleep(Duration.millis(Math.min(PREVIEW_JOIN_POLL_MS, left)));
      }
    });

    const previewStartStep = Effect.fnUntraced(function* (request: PreviewStartRequest) {
      const snapshot = yield* previews.gatewaySnapshot(request.previewId).pipe(Effect.orDie);
      if (snapshot === null || snapshot.preview.state !== "kept") {
        return yield* previewRefused("preview-gone");
      }
      const resolution = snapshot.resolution;
      if (resolution._tag === "Stopped") return yield* previewRefused("stopped");
      if (resolution._tag !== "Refused" && resolution.revision !== request.revision) {
        return yield* previewRefused("control-changed");
      }
      if (resolution._tag === "Starting" && resolution.attemptId === null) {
        return { _tag: "Preparation" } satisfies PreviewStartStep;
      }
      const source = yield* processes.byId(request.sourceAttemptId);
      if (source === null || source.serviceId === null) {
        return yield* previewRefused("preview-gone", "the source attempt is not recorded");
      }
      const correlation = serviceStartCorrelation(source.serviceId, previewStartId(request));
      const earlier = yield* processes.byLaunchCorrelation(correlation);
      if (earlier !== null) {
        if (earlier.exitedAt === null) {
          // No recorded handle: a crash between its row and its handle, not known to run or not.
          return earlier.sealantSessionId === null
            ? yield* previewRefused("start-unconfirmed")
            : joinStep(earlier.id);
        }
        // One that answered and then ended is the newer source: this request's is stale.
        return yield* (yield* sessionProcessObservations.reached(earlier.id))
          ? previewRefused("control-changed")
          : previewRefused("command-failed", "an earlier start of this intent never answered");
      }
      switch (resolution._tag) {
        case "Bound":
          return joinStep(resolution.attempt.attemptId);
        case "Starting":
          return resolution.attemptId === null
            ? yield* previewRefused("start-expired")
            : joinStep(resolution.attemptId);
        case "Dormant":
          if (resolution.source.sourceAttemptId !== request.sourceAttemptId) {
            return yield* previewRefused("control-changed");
          }
          return {
            _tag: "Start",
            serviceId: source.serviceId,
            source,
            correlation,
          } satisfies PreviewStartStep;
        case "Refused":
          return yield* previewRefused("preview-gone", resolution.reason);
      }
    });

    const acceptPreviewStart = Effect.fnUntraced(function* (
      step: Extract<PreviewStartStep, { readonly _tag: "Start" }>,
      lookedUp: AttemptDependencies | null,
    ) {
      const service = yield* services.byId(step.serviceId);
      if (service === null) return yield* previewRefused("preview-gone");
      const session = yield* sessions
        .byId(service.sessionId)
        .pipe(Effect.mapError(() => previewRefused("preview-gone")));
      const starter = (yield* services.startedByOf(service.id)) ?? session.ownerUserId;
      const workspace = yield* workspaceForSupportingProcess(session).pipe(
        Effect.mapError(() => previewRefused("workspace-not-live")),
      );
      const workspaceId = SealantWorkspaceId.make(workspace.id);
      const retired = yield* retirementRefusalFor(workspaceId, starter);
      if (retired !== null) return yield* previewRefused("workspace-retiring", retired);
      yield* workspaceCaller.mayAct(workspaceId).pipe(
        asSealantUser(starter),
        Effect.mapError((error) => previewRefused("starter-no-standing", error.code)),
      );
      const occupied = yield* forwardAdapter.probe(portTarget(workspaceId, service.workspacePort), {
        purpose: "readiness",
      });
      if (occupied.kind === "ready") {
        return yield* previewRefused(
          "port-occupied",
          `:${service.workspacePort} answered before anything started`,
        );
      }
      const { attempt, pty, ready } = yield* openServiceAttemptAsOwner({
        session,
        workspace,
        service,
        argv: step.source.argv,
        launch: (yield* processes.launchOf(step.source.id)) ?? DEFAULT_SERVICE_LAUNCH,
        filePreview: null,
        dependencies:
          lookedUp?.attemptId === step.source.id
            ? lookedUp.addresses
            : yield* attemptDependencyAddressesOf(step.source.id, service.sessionId).pipe(
                Effect.mapError((error) => previewRefused("command-failed", error.message)),
              ),
        runsAs: starter,
        launchCorrelationId: step.correlation,
      }).pipe(Effect.mapError((error) => previewRefused("command-failed", error.message)));
      return { service, attempt, pty, workspaceId, ready };
    });

    const endPreviewAttempt = Effect.fnUntraced(function* (
      service: Service,
      attempt: SessionProcess,
    ) {
      if (
        attempt.sealantSessionId !== null &&
        !(yield* closeProcessPty(attempt.sealantWorkspaceId, attempt.sealantSessionId))
      ) {
        return yield* notStopped(attempt);
      }
      yield* markProcessExited(attempt.id, "stopped", null);
      yield* services.compareAndSetCurrentAttempt(service.id, attempt.id, null);
      yield* reconcileSession(service.sessionId, { sweep: true }).pipe(
        Effect.catchTag("SessionNotFoundError", () => Effect.void),
      );
    });

    const finishPreviewStart = Effect.fnUntraced(function* (
      request: PreviewStartRequest,
      accepted: Effect.Success<ReturnType<typeof acceptPreviewStart>>,
    ) {
      const { service, attempt, pty, workspaceId, ready } = accepted;
      // The attempt's own timeout, as any start of it waits: the browser's hold is the
      // gateway's (`ensurePreviewRunning`), and the start goes on past it.
      const readiness = yield* awaitServicePort(
        pty.id,
        workspaceId,
        service.workspacePort,
        attempt.id,
        service.sessionId,
        clock.currentTimeMillisUnsafe() + ready.timeoutMs,
        ready.check,
      ).pipe(
        Effect.map((verdict) => ({ exited: null, verdict })),
        Effect.catchTag("ServiceStartError", (error) =>
          Effect.succeed({ exited: error.message, verdict: null }),
        ),
      );
      return yield* withServiceLifecycle(
        Effect.gen(function* () {
          const control = yield* previewControls.controlOf(request.previewId);
          const current = yield* processes.byId(attempt.id);
          const live = current !== null && current.exitedAt === null;
          if (control._tag === "Stopped" || control.revision !== request.revision) {
            if (live) yield* endPreviewAttempt(service, current);
            return yield* previewRefused(
              control._tag === "Stopped" ? "stopped" : "control-changed",
            );
          }
          if (readiness.verdict === null || !live) {
            return yield* previewRefused(
              "command-failed",
              readiness.exited ?? "the attempt ended before it answered",
            );
          }
          yield* processes.setStatus(attempt.id, "running");
          const latest = (yield* services.byId(service.id)) ?? service;
          const currentForward =
            latest.currentForwardId === null
              ? null
              : yield* serviceForwards.byId(latest.currentForwardId);
          // The gateway dials through its own forward: a host port that cannot bind is the
          // Service view's problem, not this request's.
          const forwardId =
            currentForward !== null &&
            currentForward.state === "bound" &&
            currentForward.sealantWorkspaceId === workspaceId
              ? currentForward.id
              : yield* bindServiceForward(
                  service.id,
                  workspaceId,
                  service.workspacePort,
                  "tcp",
                ).pipe(
                  Effect.catchTag("ServiceBindError", (error) =>
                    Effect.logWarning("session engine: a preview start bound no host port").pipe(
                      Effect.annotateLogs({ serviceId: service.id, why: error.message }),
                      Effect.as(null),
                    ),
                  ),
                );
          const { verdict } = readiness;
          yield* recordReadiness(service.id, attempt.id, forwardId, verdict);
          if (verdict._tag === "Ready") return attempt.id;
          const { issue } = verdict;
          if (issue === null) return yield* previewRefused("start-expired", verdict.reason);
          return yield* previewRefused(
            forwardStartupAction(issue) === "retry"
              ? "start-expired"
              : issue.reason === "not-found"
                ? "workspace-not-live"
                : "command-failed",
            issue.message,
          );
        }),
      );
    });

    const joinPreviewPreparation = Effect.fnUntraced(function* (request: PreviewStartRequest) {
      for (;;) {
        const snapshot = yield* previews.gatewaySnapshot(request.previewId).pipe(Effect.orDie);
        if (snapshot === null) return yield* previewRefused("preview-gone");
        const resolution = snapshot.resolution;
        if (resolution._tag === "Stopped") return yield* previewRefused("stopped");
        if (resolution._tag === "Refused") return yield* previewRefused("command-failed");
        if (resolution.revision !== request.revision)
          return yield* previewRefused("control-changed");
        if (resolution._tag === "Bound") return resolution.attempt.attemptId;
        if (resolution._tag === "Dormant") return yield* previewRefused("command-failed");
        if (resolution.attemptId !== null)
          return yield* joinPreviewAttempt(resolution.attemptId, request.deadline);
        const left = previewRemainingMs(request.deadline);
        if (left === 0) return yield* previewRefused("start-expired");
        yield* Effect.sleep(Duration.millis(Math.min(PREVIEW_JOIN_POLL_MS, left)));
      }
    });

    const runPreviewStart = Effect.fn("SessionEngine.runPreviewStart")(function* (
      request: PreviewStartRequest,
      claim: Effect.Effect<void, PreviewStartDeclined, Scope.Scope>,
    ) {
      const step = yield* previewStartStep(request);
      if (step._tag === "Preparation") return yield* joinPreviewPreparation(request);
      if (step._tag === "Join") return yield* joinPreviewAttempt(step.attemptId, request.deadline);
      const service = yield* services.byId(step.serviceId);
      if (service === null) return yield* previewRefused("preview-gone");
      const session = yield* sessions
        .byId(service.sessionId)
        .pipe(Effect.mapError(() => previewRefused("preview-gone")));
      const runsAs = (yield* services.startedByOf(service.id)) ?? session.ownerUserId;
      const kept = servicePlans.get(planKey(service.sessionId, previewStartId(request)));
      if (kept !== undefined && kept.refused !== "claim-lost")
        return yield* awaitPreviewRecipe(kept);
      const admitted = yield* withServiceLifecycle(
        Effect.gen(function* () {
          const current = yield* previewStartStep(request);
          if (current._tag === "Start") yield* claim;
          return current;
        }),
      );
      if (admitted._tag === "Preparation") return yield* joinPreviewPreparation(request);
      if (admitted._tag === "Join")
        return yield* joinPreviewAttempt(admitted.attemptId, request.deadline);
      // Resume may drain old Services, so it cannot hold their lifecycle permit.
      yield* workspaceForPreview(session, runsAs);
      const resumed = yield* sessions
        .byId(service.sessionId)
        .pipe(Effect.mapError(() => previewRefused("preview-gone")));
      if (
        service.declarationSource === "recipe-file" ||
        service.declarationSource === "recipe-project"
      ) {
        const planned = yield* recipePlanOf(resumed, service.name).pipe(
          Effect.mapError((error) => previewRefused("command-failed", error.message)),
        );
        const follower: PlanFollower = {
          progress: () => Effect.void,
          admit: Effect.gen(function* () {
            if (previewRemainingMs(request.deadline) === 0) return "claim-lost";
            const control = yield* previewControls.controlOf(request.previewId);
            return control._tag === "Stopped" || control.revision !== request.revision
              ? "stopped"
              : null;
          }),
        };
        const plan = yield* withServiceLifecycle(
          Effect.gen(function* () {
            const again = yield* previewStartStep(request);
            if (again._tag !== "Start") return null;
            return yield* beginRecipePlan(
              resumed,
              service.name,
              { kind: "system", runsAs },
              previewStartId(request),
              planned,
              false,
              follower,
            ).pipe(Effect.mapError((error) => previewRefused("command-failed", error.message)));
          }),
        );
        if (plan === null) return yield* joinPreviewPreparation(request);
        return yield* awaitPreviewRecipe(plan);
      }
      // Outside the permit: a docker dependency's address is a probe of the workspace.
      const lookedUp: AttemptDependencies = {
        attemptId: step.source.id,
        addresses: yield* attemptDependencyAddressesOf(step.source.id, step.source.sessionId).pipe(
          Effect.mapError((error) => previewRefused("command-failed", error.message)),
        ),
      };
      const accepted = yield* withServiceLifecycle(
        Effect.gen(function* () {
          if (previewRemainingMs(request.deadline) === 0) {
            return yield* previewRefused("start-expired", "other Service work held the start");
          }
          const again = yield* previewStartStep(request);
          if (again._tag !== "Start") return again;
          return yield* acceptPreviewStart(again, lookedUp);
        }),
      );
      if ("_tag" in accepted) {
        if (accepted._tag === "Preparation") return yield* joinPreviewPreparation(request);
        return yield* joinPreviewAttempt(accepted.attemptId, request.deadline);
      }
      return yield* finishPreviewStart(request, accepted);
    });

    const ensurePreviewRunning = Effect.fnUntraced(function* (
      request: PreviewStartRequest,
      claim: Effect.Effect<void, PreviewStartDeclined, Scope.Scope>,
    ) {
      const key = previewStartId(request);
      let launch = previewLaunches.get(key);
      if (launch === undefined) {
        const started = Deferred.makeUnsafe<
          SessionProcessId,
          PreviewStartRefused | PreviewStartDeclined
        >();
        previewLaunches.set(key, started);
        launch = started;
        yield* ownedByProcess(request.sourceAttemptId)(
          Effect.scoped(runPreviewStart(request, claim)),
        ).pipe(
          Effect.onExit((exit) =>
            Effect.sync(() => previewLaunches.delete(key)).pipe(
              Effect.andThen(Deferred.done(started, exit)),
            ),
          ),
          // The caller may have stopped waiting; a late failure is still seen.
          logFailure("session engine: preview start failed", { key }),
          Effect.forkIn(scope),
        );
      }
      const settled = yield* Deferred.await(launch).pipe(
        Effect.timeoutOption(Duration.millis(previewRemainingMs(request.deadline))),
      );
      return Option.isSome(settled) ? settled.value : yield* previewRefused("start-expired");
    });

    return PreviewStarts.of({ ensurePreviewRunning });
  });
  static readonly layerNoDeps: Layer.Layer<
    PreviewStarts,
    never,
    | WorkspaceCaller
    | ServicesRepo
    | ServiceForwardsRepo
    | ForwardAdapter
    | ExecutorLayouts
    | ServiceLifecycles
    | WorkspaceFiles
    | ServiceRecipes
    | ProcessExits
    | ServiceRecords
    | ServicePlanRegistry
    | SessionReconciles
    | ServicePlanRuns
    | ServiceDependencies
    | ServiceAttempts
    | ProcessOwnership
    | PreviewPreparations
    | PreviewControlsRepo
    | PreviewsRepo
    | SessionsRepo
    | SessionProcessObservationsRepo
    | SessionProcessesRepo
  > = Layer.effect(this, this.make);
  static readonly layer: Layer.Layer<
    PreviewStarts,
    never,
    | WorkspaceCaller
    | ServicesRepo
    | ServiceForwardsRepo
    | ForwardAdapter
    | SealantPlatformServices
    | ResourceStatusReads
    | CaptureDrainPolicy
    | BoatKeysRepo
    | UserDotfilesRepo
    | UserGitAuthorRepo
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
    | HarnessLayoutConfig
    | PersonLayoutPlatform
    | SessionScopeRegistry
    | DeploymentConfig
    | OrganizationSettingsRepo
    | CaptureRuntime
    | NetworkConfig
    | ResourceRuntime
    | SessionChannelTokensRepo
    | HotWorkspacesRepo
    | UserAgentLoginsRepo
    | SetupRunsRepo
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
    | EventPublisher
    | PreviewUrls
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
    | LinuxIdentitiesRepo
    | SharedConversationsRepo
    | AgentMemoryRepo
    | AgentMemoryHomesRepo
    | SessionHistoryRepo
    | SessionRollbacksRepo
    | CaptureRetentionRepo
    | SessionsRepo
    | SessionExecutorsRepo
    | SessionLifecycleRepo
    | SessionListsRepo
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
    | ComputePlacement
    | ProjectRepositories
  > = memoizedLayer(() =>
    this.layerNoDeps.pipe(
      Layer.provide(
        Layer.mergeAll(
          WorkspaceFiles.layer,
          ExecutorLayouts.layer,
          ServiceAttempts.layer,
          ServiceDependencies.layer,
          ProcessExits.layer,
          SessionReconciles.layer,
          ServiceLifecycles.layer,
          ServiceRecords.layer,
          ServicePlanRegistry.layer,
          ServiceRecipes.layer,
          ServicePlanRuns.layer,
          ProcessOwnership.layer,
          PreviewPreparations.layer,
        ),
      ),
    ),
  );
}
