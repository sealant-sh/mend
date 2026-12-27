import type {
  OrganizationSettingsRepo,
  SessionChannelTokensRepo,
  HotWorkspacesRepo,
  UserAgentLoginsRepo,
  AgentMemoryRepo,
  SetupRunsRepo,
  UserGitAuthorRepo,
  McpServersRepo,
  DopplerRepo,
  SessionPagesRepo,
  ServiceObservationsRepo,
  PreviewsRepo,
  WorktreeChangesRepo,
  RemovalFencesRepo,
  CheckpointsRepo,
  SessionHistoryRepo,
  InstanceRolesRepo,
  BoatKeysRepo,
  UserDotfilesRepo,
  SkillsRepo,
  PiProfilesRepo,
  SecretFilesRepo,
  ImportedConversationsRepo,
  ReferencesRepo,
  ProjectMountsRepo,
  ProjectLinksRepo,
  SessionRepositoriesRepo,
  FoldersRepo,
  ProjectEnvironmentRepo,
  ProjectSecretsRepo,
  ProjectClusterBindingsRepo,
  ProjectServiceRecipesRepo,
  SessionGitOpsRepo,
  MessageSettingsRepo,
  SessionProcessObservationsRepo,
  OrganizationMembersRepo,
  PreviewControlsRepo,
  ExecutorRetirementsRepo,
  LinuxIdentitiesRepo,
  SharedConversationsRepo,
  AgentMemoryHomesRepo,
  SessionRollbacksRepo,
  CaptureRetentionRepo,
  SessionLifecycleRepo,
  SessionLaunchRecordsRepo,
  SessionCaptureObservationsRepo,
  SessionExecutorEvidenceRepo,
  SessionRecoveryReadsRepo,
  SessionControlEventsRepo,
  ProjectRepositories,
} from "@mend/db";
import {
  SessionExecutorsRepo,
  SessionCaptureDrainsRepo,
  SessionsRepo,
  SessionListsRepo,
  type SessionProcessesRepo,
  type ProjectsRepo,
  type OrganizationsRepo,
  type ConversationAdmissionsRepo,
  type ConversationDispatchRepo,
  type ConversationSteersRepo,
  type ConversationTurnsRepo,
  type ConversationItemsRepo,
  type ConversationRequestsRepo,
  type ConversationTerminalTurnsRepo,
  type ConversationProtocolStateRepo,
  type HarnessLayoutsRepo,
  SessionRunsRepo,
  ServicesRepo,
  ServiceForwardsRepo,
  WorktreesRepo,
  ScreensRepo,
  type EventPublisher,
} from "@mend/db";
import { SessionId, SealantWorkspaceId } from "@mend/domain";
import {
  type Session,
  planExecutorCap,
  executorCapDue,
  sessionRootOf,
} from "@mend/domain/workbench";
import type { NetworkConfig } from "@mend/network";
import { SealantWorkspaces } from "@mend/sealant";
import type { PersonLayoutPlatform, SealantPlatformServices } from "@mend/sealant";
import { asSealantUser, forkSealantBackground } from "@mend/sealant";
import type {
  DeploymentConfig,
  SourcePolicy,
  MendKeys,
  AgentBridge,
  DotfilesStore,
  SecretCipher,
} from "@mend/store";
import { catchUnlessInterrupted, inOwnTrace } from "@mend/telemetry";
import { Effect, Duration, Clock, Context, Layer, Scope } from "effect";

import type { AccessPolicyStore, AccessPolicies } from "../../access-policy.ts";
import type { CaptureRuntime } from "../../capture-runtime.ts";
import { REPLACEMENT_AGE_SECONDS, CaptureDrainPolicy } from "../../capture-runtime.ts";
import type { DotfilesCloner } from "../../dotfiles.ts";
import { ForwardAdapter } from "../../forward.ts";
import { HarnessLayoutConfig } from "../../harness-layout-steps.ts";
import type { WorkspaceHostUserNamespaces } from "../../host-user-namespaces.ts";
import { ProtocolHost } from "../../protocol-host.ts";
import type { ProtocolTurns } from "../../protocol-host/turns.ts";
import type { ResourceRuntime } from "../../resources/runtime.ts";
import type { ResourceStatusReads } from "../../resources/status-reads.ts";
import { ServiceHost } from "../../service-host.ts";
import type { PreviewUrls } from "../../service-launch.ts";
import type { SessionRepository } from "../../session-repository.ts";
import { SessionSocketHost } from "../../session-socket.ts";
import type { WorkspaceCaller } from "../../workspace-caller.ts";
import type { WorkspaceGitHooks } from "../../workspace-git-hooks.ts";
import type { WorktreeReads } from "../../worktree-reads.ts";
import { CAPTURE_STATUS_TIMEOUT } from "../capture.ts";
import { CaptureObservations } from "../capture/capture-observations.ts";
import { DeferredWork } from "../capture/deferred-work.ts";
import { DrainRegistry } from "../capture/drain-registry.ts";
import { LaunchRegistry } from "../capture/launch-registry.ts";
import { SessionGates } from "../capture/session-gates.ts";
import { WorkspaceLookups } from "../capture/workspace-lookups.ts";
import { WorktreeLeases } from "../capture/worktree-leases.ts";
import { LAUNCH_STOP_UNOBSERVED_SUMMARY } from "../drains.ts";
import { SessionReconciles } from "../drains/session-reconciles.ts";
import { WorkspaceTermination } from "../drains/workspace-termination.ts";
import { ExecutorEnds } from "../executors/executor-ends.ts";
import { ExecutorCreates } from "../launches/executor-create.ts";
import { memoizedLayer } from "../memoized-layer.ts";
import { type ComputePlacement } from "../placement/index.ts";
import { SessionPrincipals } from "../principals.ts";
import { SessionProvisioning } from "../session-provisioning.ts";
import { SessionScopeRegistry } from "../session-scope-registry.ts";
import { SessionWords } from "../session-words.ts";
import { CaptureStatusReads } from "./capture-status-reads.ts";
import { PlannedRelaunches } from "./planned-relaunches.ts";

/** What CaptureReaper offers the rest of the engine. */
export interface CaptureReaperShape {
  readonly captureReaper: () => Effect.Effect<void>;
}

/**
 * The lease reaper (every 10 s): drains taken up again, lapsed leases ended, kept drains looked at,
 * and executors replaced before their deadline.
 */
export class CaptureReaper extends Context.Service<CaptureReaper, CaptureReaperShape>()(
  "@mend/sessions/engine/recovery/CaptureReaper",
) {
  static readonly make: Effect.Effect<
    CaptureReaperShape,
    never,
    | SessionPrincipals
    | Scope.Scope
    | SessionScopeRegistry
    | SealantPlatformServices
    | CaptureDrainPolicy
    | CaptureObservations
    | DrainRegistry
    | DeferredWork
    | LaunchRegistry
    | SessionWords
    | WorktreeLeases
    | SessionGates
    | WorkspaceLookups
    | SessionRunsRepo
    | ExecutorEnds
    | WorkspaceTermination
    | SessionReconciles
    | ExecutorCreates
    | SessionProvisioning
    | PlannedRelaunches
    | CaptureStatusReads
    | SessionCaptureDrainsRepo
    | SessionExecutorsRepo
    | SessionListsRepo
    | SessionsRepo
  > = Effect.gen(function* () {
    // Capture the layer's clock for synchronous protocol callbacks as well as engine effects.
    // Epoch milliseconds remain comparable with persisted records and platform timestamps.
    const clock = yield* Clock.Clock;
    const scope = yield* Effect.scope;
    // Each session's live state, locks and background fibers in this process.
    const sessionScopes = yield* SessionScopeRegistry;
    const sealantWorkspaces = yield* SealantWorkspaces;
    const drainPolicy = yield* CaptureDrainPolicy;
    const sessionExecutors = yield* SessionExecutorsRepo;
    const sessionCaptureDrains = yield* SessionCaptureDrainsRepo;
    const sessions = yield* SessionsRepo;
    const sessionLists = yield* SessionListsRepo;
    const sessionRuns = yield* SessionRunsRepo;
    const { capture } = yield* SessionPrincipals;
    const { ACTIVE_STATUSES } = yield* SessionWords;
    const { resolveExecutorCreate, settleInterruptedLaunch } = yield* ExecutorCreates;
    const { reconcileStaleRuns } = yield* SessionProvisioning;
    const { keptDrains, keptDrainState, drains } = yield* DrainRegistry;
    const { lookupWorkspace } = yield* WorkspaceLookups;
    const { creatingExecutors, replacing, relaunching } = yield* LaunchRegistry;
    const { stopUnderWay, stopTailRunning } = yield* SessionGates;
    const { resumeDrain, replaceExecutor } = yield* PlannedRelaunches;
    const { stopWorkspaceIfUnleased, stopWorkspaceQuietly, reconcileSession, confirmDeadExecutor } =
      yield* SessionReconciles;
    const { investigatingEnds } = yield* ExecutorEnds;
    const { settleIfStopping } = yield* WorkspaceTermination;
    const { readCaptureStatusOf } = yield* CaptureStatusReads;
    const { throughputs } = yield* CaptureObservations;
    const { judgeLapsedLease } = yield* WorktreeLeases;
    const { owedBeforeRelease } = yield* DeferredWork;

    /**
     * Whether the reaper leaves a kept drain alone this tick: its wait has not run out and
     * nothing about it changed — the head, the reason, what is pending, the workspace still up.
     */
    const keptDrainWaits = Effect.fnUntraced(function* (session: Session) {
      const kept = keptDrains.get(session.id);
      if (kept === undefined || session.captureNotSavedAt === null) return false;
      if (session.sealantWorkspaceId === null || clock.currentTimeMillisUnsafe() >= kept.nextAtMs)
        return false;
      if ((yield* keptDrainState(session)) !== kept.state) return false;
      const lookup = yield* lookupWorkspace(session.sealantWorkspaceId).pipe(
        asSealantUser(session.ownerUserId),
      );
      return lookup.kind !== "gone";
    });

    /** Each executor's runtime deadline as last read (`runtimeDeadline`), and when. */
    const runtimeDeadlines = new Map<
      SealantWorkspaceId,
      { readonly at: Date | null; readonly readAtMs: number }
    >();

    /** Executors whose deadline is being read right now. */
    const deadlineReading = new Set<SealantWorkspaceId>();

    /**
     * Read when the platform itself ends this executor. A known deadline is kept (it does not
     * move); a null one is asked again on the status cadence (the runtime may not be launched
     * yet). A read that fails leaves what was known.
     */
    const readRuntimeDeadline = (session: Session, workspaceId: SealantWorkspaceId) =>
      Effect.gen(function* () {
        const at = yield* sealantWorkspaces.runtimeDeadline(workspaceId);
        const previous = runtimeDeadlines.get(workspaceId);
        runtimeDeadlines.set(workspaceId, { at, readAtMs: clock.currentTimeMillisUnsafe() });
        if (at !== null && previous?.at?.getTime() !== at.getTime()) {
          yield* Effect.logInfo(
            "session engine: capture mode · the platform's deadline · observed",
          ).pipe(
            Effect.annotateLogs({
              sessionId: session.id,
              workspaceId,
              deadline: at.toISOString(),
            }),
          );
        }
      }).pipe(
        Effect.timeout(CAPTURE_STATUS_TIMEOUT),
        catchUnlessInterrupted((cause) =>
          Effect.logDebug("session engine: runtime deadline · not read").pipe(
            Effect.annotateLogs({ sessionId: session.id, workspaceId, cause: String(cause) }),
          ),
        ),
        Effect.ensuring(Effect.sync(() => deadlineReading.delete(workspaceId))),
      );

    /** Every create whose answer is not on its row and that no launch here is asking. */
    const resolveExecutorCreates = Effect.fnUntraced(function* () {
      if (capture === null) return;
      for (const pending of yield* sessionExecutors.listExecutorCreates()) {
        if (creatingExecutors.has(pending.sessionId)) continue;
        yield* resolveExecutorCreate(pending.sessionId, pending.key);
      }
    });

    /** Sessions whose capture status a reaper tick is reading right now. */
    const statusReading = new Set<SessionId>();

    /**
     * The lease reaper (every 10 s):
     * - drains no fiber here is running are taken up again, and removals whose workspace has
     *   gone happen;
     * - a session that reads live whose lease expired is a dead or paused executor. A positively
     *   dead one (`workspaceState`) settles honestly — "executor lost · lease expired" — and the
     *   next resume is a pickup; an answering one paused itself on the lost heartbeat and resumes
     *   on its own once heartbeats land again, and one the platform did not answer for is looked
     *   at again next tick: nothing is killed either way;
     * - a live lease whose planned drain is due (`planExecutorCap`) is replaced.
     */
    const captureReaper = Effect.fn("SessionEngine.captureReaper")(function* () {
      if (capture === null) return;
      yield* reconcileStaleRuns();
      yield* resolveExecutorCreates();
      const unanswered = new Set(
        (yield* sessionExecutors.listExecutorCreates()).map((pending) => pending.sessionId),
      );
      for (const session of yield* sessionCaptureDrains.listCaptureDrains()) {
        const workspaceId = session.sealantWorkspaceId;
        // A Stop owns its drain from the moment it takes the intent, while it still closes the
        // agent. Taken up here then, the agent's row ends without the fold and the session
        // reads `running` for good (SLNT-111).
        if (stopUnderWay(session.id) || stopTailRunning(session.id)) continue;
        if (replacing.has(session.id) || relaunching.has(session.id)) continue;
        if (workspaceId !== null && drains.has(workspaceId)) continue;
        // Kept, and nothing changed since: wait (10 s doubling to 5 min) rather than flush again.
        if (yield* keptDrainWaits(session)) continue;
        yield* Effect.logInfo(
          "session engine: capture mode · a drain no fiber runs · taken up",
        ).pipe(Effect.annotateLogs({ sessionId: session.id, reason: session.captureDrain }));
        yield* forkSealantBackground(resumeDrain(session), scope);
      }
      for (const session of yield* sessions.listRemovalRequested()) {
        const workspaceId = session.sealantWorkspaceId;
        if (session.captureDrain !== null || stopTailRunning(session.id)) continue;
        if (workspaceId !== null && drains.has(workspaceId)) continue;
        yield* forkSealantBackground(
          stopWorkspaceIfUnleased(session.id).pipe(asSealantUser(session.ownerUserId)),
          scope,
        );
      }
      const unsettled = yield* sessionLists.listUnsettled();
      // Saved and asked to stop, its termination not observed then: `stopping` until the
      // platform reports the workspace gone, and settled then.
      for (const session of unsettled) {
        if (session.status !== "stopping" || session.captureDrain !== null) continue;
        if (stopTailRunning(session.id) || investigatingEnds.has(session.id)) continue;
        const workspaceId = session.sealantWorkspaceId;
        if (workspaceId !== null && drains.has(workspaceId)) continue;
        const gone =
          workspaceId === null ||
          (yield* lookupWorkspace(workspaceId).pipe(asSealantUser(session.ownerUserId))).kind ===
            "gone";
        if (!gone) continue;
        // A lost create's executor whose stop was taken and not seen to end: ended now.
        if (workspaceId !== null && session.summary === LAUNCH_STOP_UNOBSERVED_SUMMARY) {
          yield* settleInterruptedLaunch(session.id, workspaceId, "gone");
        } else {
          yield* settleIfStopping(session.id);
        }
      }
      const active = unsettled.filter((session) => ACTIVE_STATUSES.has(session.status));
      for (const session of active) {
        if (session.sealantWorkspaceId === null) continue;
        // Its row names a previous executor while a create's answer is not on it: the lease is
        // the unseen one's (`resolveExecutorCreate`).
        if (unanswered.has(session.id)) continue;
        const lease = yield* capture.chains.leaseOf(sessionRootOf(session));
        if (lease === null || lease.executorId !== session.id) continue;
        if (lease.live) {
          if (drains.has(session.sealantWorkspaceId) || session.captureDrain !== null) continue;
          // What the executor holds between flushes, and whether its snaps are failing: a
          // status read every `statusInterval` (nothing flushed, nothing snapped).
          const lastRead = sessionScopes.peek(session.id).statusReadAt;
          if (
            !statusReading.has(session.id) &&
            (lastRead === null ||
              clock.currentTimeMillisUnsafe() - lastRead >=
                Duration.toMillis(drainPolicy.statusInterval))
          ) {
            statusReading.add(session.id);
            yield* forkSealantBackground(
              readCaptureStatusOf(session.id, Duration.toMillis(drainPolicy.statusInterval)).pipe(
                inOwnTrace("mend.session.read_capture_status", {
                  attributes: { "mend.session_id": session.id },
                }),
                catchUnlessInterrupted((cause) =>
                  Effect.logWarning("session engine: capture status read failed").pipe(
                    Effect.annotateLogs({ sessionId: session.id, cause: String(cause) }),
                  ),
                ),
                Effect.ensuring(Effect.sync(() => statusReading.delete(session.id))),
              ),
              scope,
            );
          }
          // The platform's own deadline for this executor (`runtimeDeadline`), read in the
          // background and kept once known; null until then, or where the runtime has none.
          const deadline = runtimeDeadlines.get(session.sealantWorkspaceId);
          if (
            !deadlineReading.has(session.sealantWorkspaceId) &&
            (deadline === undefined ||
              (deadline.at === null &&
                clock.currentTimeMillisUnsafe() - deadline.readAtMs >=
                  Duration.toMillis(drainPolicy.statusInterval)))
          ) {
            deadlineReading.add(session.sealantWorkspaceId);
            yield* forkSealantBackground(
              readRuntimeDeadline(session, session.sealantWorkspaceId).pipe(
                inOwnTrace("mend.session.read_runtime_deadline", {
                  attributes: { "mend.session_id": session.id },
                }),
                asSealantUser(session.ownerUserId),
              ),
              scope,
            );
          }
          // Rows from before the executor's start was stamped count from their latest run.
          const executorStartedAt =
            session.executorStartedAt ??
            (yield* sessionRuns.latestForSession(session.id))?.startedAt ??
            null;
          // What this executor was observed to ship (`observeCaptureThroughput`), against what
          // it was last seen holding: the lead grows with what is pending at that rate.
          const throughput = throughputs.get(session.sealantWorkspaceId) ?? null;
          const plan = planExecutorCap({
            executorStartedAt,
            // `workspace.runtimeDeadline()` once the SDK reports it (sealant's next SDK); SDK
            // 0.37.2 answers null and the configuration or the fallback age plans the drain
            // (PLATFORM-FEEDBACK.md 2026-09-27, "The runtime deadline").
            platformDeadline: deadline?.at ?? null,
            maxSeconds: drainPolicy.executorMaxSeconds,
            drainEstimateSeconds: drainPolicy.drainEstimateSeconds,
            marginSeconds: drainPolicy.deadlineMarginSeconds,
            fallbackAgeSeconds: REPLACEMENT_AGE_SECONDS,
            pendingBytes: session.capturePendingBytes,
            bytesPerSecond: throughput?.bytesPerSecond ?? null,
            pendingObjects: session.capturePending,
            objectsPerSecond: throughput?.objectsPerSecond ?? null,
          });
          if (executorCapDue(plan, clock.currentTimeMillisUnsafe())) {
            yield* Effect.logInfo("session engine: capture mode · planned drain due").pipe(
              Effect.annotateLogs({
                sessionId: session.id,
                source: plan.kind === "planned" ? plan.source : null,
                deadline: plan.kind === "planned" ? (plan.deadline?.toISOString() ?? null) : null,
              }),
            );
            yield* forkSealantBackground(
              replaceExecutor(session).pipe(asSealantUser(session.ownerUserId)),
              scope,
            );
          }
          continue;
        }
        if (lease.expiresAt === null) continue;
        const judged = yield* judgeLapsedLease(session, lease, null);
        if (judged.workspaceId !== session.sealantWorkspaceId) {
          // The lease is an earlier launch's, not the row's executor's: nothing of the row's is
          // picked up over it. Released only once that launch's own executor is judged ended.
          if (judged.state === "dead") {
            // Work put off for that executor runs first, as at every other release.
            if (judged.workspaceId !== null) yield* owedBeforeRelease(judged.workspaceId);
            yield* capture.chains.release(sessionRootOf(session), lease.epoch);
            yield* Effect.logInfo(
              "session engine: capture mode · a lapsed lease of an earlier launch · its executor ended · released",
            ).pipe(Effect.annotateLogs({ sessionId: session.id, epoch: lease.epoch }));
          }
          continue;
        }
        const state = judged.state;
        if (state === "kept") {
          // Ended on its runtime, kept by the platform for recovery (e2e run 5): not dead, not
          // picked up. Its lease and its token stay; the stop drain asks sealant what it is and
          // reads `not saved · executor kept for recovery` until sealant confirms an end.
          yield* Effect.logWarning(
            "session engine: capture mode · lease expired · the platform keeps the executor · nothing released",
          ).pipe(Effect.annotateLogs({ sessionId: session.id, epoch: lease.epoch }));
          // Folded after, as the dead-lease pickup is (`confirmDeadExecutor`): the reap ends the
          // agent's row, and a drain the platform ends at once never writes `stopping`.
          yield* forkSealantBackground(
            stopWorkspaceQuietly(session.id, { force: true, reason: "stop" }).pipe(
              Effect.andThen(
                reconcileSession(session.id, { sweep: false }).pipe(
                  Effect.ignore({
                    log: "Warn",
                    message: "session engine: reconcile session failed; skipped",
                  }),
                ),
              ),
              asSealantUser(session.ownerUserId),
            ),
            scope,
          );
          continue;
        }
        if (state !== "dead") {
          yield* Effect.logInfo(
            state === "answering"
              ? "session engine: capture mode · lease expired but the executor answers · paused until its heartbeat lands"
              : "session engine: capture mode · lease expired · the platform did not answer · looking again next tick",
          ).pipe(Effect.annotateLogs({ sessionId: session.id, epoch: lease.epoch }));
          continue;
        }
        yield* confirmDeadExecutor(session).pipe(
          asSealantUser(session.ownerUserId),
          Effect.catch((error) =>
            Effect.logWarning(
              "session engine: capture reaper could not settle a lost executor",
            ).pipe(Effect.annotateLogs({ sessionId: session.id, error: String(error) })),
          ),
        );
      }
    });

    return CaptureReaper.of({ captureReaper });
  });
  static readonly layerNoDeps: Layer.Layer<
    CaptureReaper,
    never,
    | SessionPrincipals
    | SessionScopeRegistry
    | SealantPlatformServices
    | CaptureDrainPolicy
    | CaptureObservations
    | DrainRegistry
    | DeferredWork
    | LaunchRegistry
    | SessionWords
    | WorktreeLeases
    | SessionGates
    | WorkspaceLookups
    | SessionRunsRepo
    | ExecutorEnds
    | WorkspaceTermination
    | SessionReconciles
    | ExecutorCreates
    | SessionProvisioning
    | PlannedRelaunches
    | CaptureStatusReads
    | SessionCaptureDrainsRepo
    | SessionExecutorsRepo
    | SessionListsRepo
    | SessionsRepo
  > = Layer.effect(this, this.make);
  static readonly layer: Layer.Layer<
    CaptureReaper,
    never,
    | SessionControlEventsRepo
    | SessionScopeRegistry
    | DeploymentConfig
    | OrganizationSettingsRepo
    | CaptureRuntime
    | NetworkConfig
    | SealantPlatformServices
    | CaptureDrainPolicy
    | HotWorkspacesRepo
    | SessionRepository
    | ServiceForwardsRepo
    | SetupRunsRepo
    | ResourceRuntime
    | SessionRunsRepo
    | SessionChannelTokensRepo
    | McpServersRepo
    | DopplerRepo
    | EventPublisher
    | WorkspaceCaller
    | PreviewUrls
    | ServicesRepo
    | ServiceObservationsRepo
    | ServiceHost
    | ForwardAdapter
    | CheckpointsRepo
    | SecretCipher
    | ProjectServiceRecipesRepo
    | UserAgentLoginsRepo
    | WorktreesRepo
    | UserGitAuthorRepo
    | SessionPagesRepo
    | WorktreeChangesRepo
    | WorktreeReads
    | RemovalFencesRepo
    | SourcePolicy
    | InstanceRolesRepo
    | MendKeys
    | AgentBridge
    | HarnessLayoutConfig
    | PersonLayoutPlatform
    | ResourceStatusReads
    | BoatKeysRepo
    | UserDotfilesRepo
    | DotfilesStore
    | DotfilesCloner
    | SkillsRepo
    | PiProfilesRepo
    | SecretFilesRepo
    | ScreensRepo
    | ImportedConversationsRepo
    | ReferencesRepo
    | ProjectMountsRepo
    | ProjectLinksRepo
    | SessionRepositoriesRepo
    | FoldersRepo
    | AccessPolicyStore
    | ProjectEnvironmentRepo
    | ProjectSecretsRepo
    | ProjectClusterBindingsRepo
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
    | SessionExecutorsRepo
    | SessionLifecycleRepo
    | SessionsRepo
    | SessionLaunchRecordsRepo
    | SessionListsRepo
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
          SessionPrincipals.layer,
          CaptureObservations.layer,
          DrainRegistry.layer,
          DeferredWork.layer,
          LaunchRegistry.layer,
          SessionWords.layer,
          WorktreeLeases.layer,
          SessionGates.layer,
          WorkspaceLookups.layer,
          ExecutorEnds.layer,
          WorkspaceTermination.layer,
          SessionReconciles.layer,
          ExecutorCreates.layer,
          SessionProvisioning.layer,
          PlannedRelaunches.layer,
          CaptureStatusReads.layer,
        ),
      ),
    ),
  );
}
