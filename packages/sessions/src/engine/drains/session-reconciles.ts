import type {
  OrganizationSettingsRepo,
  HotWorkspacesRepo,
  UserAgentLoginsRepo,
  AgentMemoryRepo,
  WorktreesRepo,
  UserGitAuthorRepo,
  McpServersRepo,
  DopplerRepo,
  SessionPagesRepo,
  ServicesRepo,
  ServiceObservationsRepo,
  PreviewsRepo,
  ProjectRepositories,
  ProjectsRepo,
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
  SessionProcessObservationsRepo,
  OrganizationMembersRepo,
  PreviewControlsRepo,
  LinuxIdentitiesRepo,
  SharedConversationsRepo,
  ExecutorRetirementsRepo,
  AgentMemoryHomesRepo,
  CaptureRetentionRepo,
  SessionExecutorsRepo,
  SessionLaunchRecordsRepo,
  SessionListsRepo,
  SessionCaptureDrainsRepo,
  SessionCaptureObservationsRepo,
  SessionExecutorEvidenceRepo,
  ConversationDispatchRepo,
  ConversationTerminalTurnsRepo,
  ConversationTurnsRepo,
  ConversationAdmissionsRepo,
  SessionRecoveryReadsRepo,
} from "@mend/db";
import {
  type SessionNotFoundError,
  SessionRunsRepo,
  SessionsRepo,
  SessionLifecycleRepo,
  SessionProcessesRepo,
  ScreensRepo,
  ServiceForwardsRepo,
  SetupRunsRepo,
  SessionChannelTokensRepo,
  ConversationRequestsRepo,
  type HarnessLayoutsRepo,
  type EventPublisher,
} from "@mend/db";
import { type SessionId, SealantWorkspaceId } from "@mend/domain";
import {
  type Session,
  type CaptureDrainReason,
  holdsWorkspace,
  isWakeShell,
  AGENT_PROCESS_KINDS,
  foldSessionLiveness,
  isAgentProcessKind,
  sessionRootOf,
} from "@mend/domain/workbench";
import type { NetworkConfig } from "@mend/network";
import { SealantWorkspaces } from "@mend/sealant";
import type { PersonLayoutPlatform, SealantPlatformServices } from "@mend/sealant";
import type {
  DeploymentConfig,
  SourcePolicy,
  MendKeys,
  AgentBridge,
  DotfilesStore,
  SecretCipher,
} from "@mend/store";
import { Effect, Exit, Deferred, Cause, Context, Layer } from "effect";

import type { AccessPolicyStore } from "../../access-policy.ts";
import type { CaptureRuntime } from "../../capture-runtime.ts";
import { CaptureDrainPolicy } from "../../capture-runtime.ts";
import type { DotfilesCloner } from "../../dotfiles.ts";
import type { ForwardAdapter } from "../../forward.ts";
import type { HarnessLayoutConfig } from "../../harness-layout-steps.ts";
import { ProtocolHost } from "../../protocol-host.ts";
import type { ResourceRuntime } from "../../resources/runtime.ts";
import type { ResourceStatusReads } from "../../resources/status-reads.ts";
import type { ServiceHost } from "../../service-host.ts";
import type { PreviewUrls } from "../../service-launch.ts";
import type { SessionRepository } from "../../session-repository.ts";
import { SessionSocketHost } from "../../session-socket.ts";
import type { WorkspaceCaller } from "../../workspace-caller.ts";
import { WorkspaceGitHooks } from "../../workspace-git-hooks.ts";
import type { WorktreeReads } from "../../worktree-reads.ts";
import { type DrainOutcome } from "../capture.ts";
import { DeferredWork } from "../capture/deferred-work.ts";
import { DrainRegistry } from "../capture/drain-registry.ts";
import { ExecutorEndWrites } from "../capture/executor-end-writes.ts";
import { SessionGates } from "../capture/session-gates.ts";
import { WorkspaceLookups } from "../capture/workspace-lookups.ts";
import { WorktreeLeases } from "../capture/worktree-leases.ts";
import {
  EXECUTOR_LOST_SUMMARY,
  LAUNCH_NEVER_RAN_SUMMARY,
  LAUNCH_STOP_UNOBSERVED_SUMMARY,
  harvestReadyOf,
} from "../drains.ts";
import { ExecutorEnds } from "../executors/executor-ends.ts";
import { Harvests } from "../executors/harvests.ts";
import { ServiceLifecycles } from "../executors/service-lifecycles.ts";
import { memoizedLayer } from "../memoized-layer.ts";
import { SessionPrincipals } from "../principals.ts";
import type { SessionScopeRegistry } from "../session-scope-registry.ts";
import { refusalWordsIn } from "../workspace-services.ts";
import { ProcessExits } from "../workspace-services/process-exits.ts";
import { DrainPasses } from "./drain-passes.ts";
import { ProcessWatch } from "./process-watch.ts";
import { SessionReconcileLink } from "./reconcile-link.ts";
import { WorkspaceTermination } from "./workspace-termination.ts";

/** What SessionReconciles offers the rest of the engine. */
export interface SessionReconcilesShape {
  readonly confirmDeadExecutor: (
    session: Session,
  ) => Effect.Effect<"unknown" | "kept" | "answering" | "live-lease" | "picked-up">;
  readonly drainThenTerminate: (
    sessionId: SessionId,
    workspaceId: SealantWorkspaceId,
    reason: CaptureDrainReason,
    force: boolean,
  ) => Effect.Effect<DrainOutcome>;
  readonly stopWorkspaceIfUnleased: (
    sessionId: SessionId,
    options?: { readonly force?: boolean; readonly reason?: CaptureDrainReason },
  ) => Effect.Effect<DrainOutcome | "none">;
  readonly stopWorkspaceQuietly: (
    sessionId: SessionId,
    options?: { readonly force?: boolean; readonly reason?: CaptureDrainReason },
  ) => Effect.Effect<"none" | DrainOutcome>;
  readonly sweepWorkspace: (
    sessionId: SessionId,
    atFinal?: boolean,
  ) => Effect.Effect<void | "running" | "waiting" | "idle" | "settled">;
  readonly reconcileSession: (
    sessionId: SessionId,
    options: { readonly sweep: boolean },
  ) => Effect.Effect<"running" | "waiting" | "idle" | "settled", SessionNotFoundError>;
}

/**
 * A session's reconciliation with what runs: its settle once nothing does, and its workspace
 * stopped, drained or swept when nothing holds it.
 */
export class SessionReconciles extends Context.Service<SessionReconciles, SessionReconcilesShape>()(
  "@mend/sessions/engine/drains/SessionReconciles",
) {
  static readonly make: Effect.Effect<
    SessionReconcilesShape,
    never,
    | SessionPrincipals
    | SealantPlatformServices
    | ServiceForwardsRepo
    | DrainRegistry
    | DeferredWork
    | SetupRunsRepo
    | SessionChannelTokensRepo
    | ExecutorEndWrites
    | WorktreeLeases
    | SessionGates
    | WorkspaceLookups
    | SessionRunsRepo
    | ProcessExits
    | ExecutorEnds
    | SessionReconcileLink
    | Harvests
    | ServiceLifecycles
    | WorkspaceTermination
    | DrainPasses
    | ProcessWatch
    | SessionSocketHost
    | SessionLifecycleRepo
    | SessionsRepo
    | ConversationRequestsRepo
    | SessionProcessesRepo
  > = Effect.gen(function* () {
    const sealantWorkspaces = yield* SealantWorkspaces;
    const conversations = yield* ConversationRequestsRepo;
    const channelTokens = yield* SessionChannelTokensRepo;
    const sessions = yield* SessionsRepo;
    const sessionLifecycle = yield* SessionLifecycleRepo;
    const sessionRuns = yield* SessionRunsRepo;
    const processes = yield* SessionProcessesRepo;
    const setupRuns = yield* SetupRunsRepo;
    const serviceForwards = yield* ServiceForwardsRepo;
    const socketHost = yield* SessionSocketHost;
    const { capture } = yield* SessionPrincipals;
    const { closeFailed, markProcessExited } = yield* ProcessExits;
    const { workspaceState, lookupWorkspace } = yield* WorkspaceLookups;
    const {
      executorEndOfSession,
      confirmedExecutorEnd,
      endOwnership,
      launchNeverRan,
      settledOutcomeOf,
    } = yield* ExecutorEnds;
    const {
      drains,
      noteKeptDrain,
      keptDrains,
      discards,
      savedWhileDiscarding,
      lastReadings,
      lastReadingAsks,
      drainSaved,
      workspaceHolds,
    } = yield* DrainRegistry;
    const { runDrain } = yield* DrainPasses;
    const { queueClosed, runDeferredDetached, endsAtFinal, deferToFinal, queueHeld } =
      yield* DeferredWork;
    const { launchUnresolved } = yield* WorktreeLeases;
    const { removeIfRequested } = yield* ExecutorEndWrites;
    const { closeWorkspaceServiceForwards } = yield* ServiceLifecycles;
    const { endDrain } = yield* WorkspaceTermination;
    const { reapWorkspaceProcesses, settleSession } = yield* ProcessWatch;
    const { flushBeforeHarvest, harvestLatestIfMissing } = yield* Harvests;
    const { stoppedDuringLaunch } = yield* SessionGates;
    const reconcileLink = yield* SessionReconcileLink;

    /**
     * Pickup, first half: the session reads live but its worktree lease is not. Only a
     * positively dead executor (`workspaceState`) is picked up: its rows are reaped, its token
     * revoked and the lease released; the caller then relaunches and the new executor's first
     * plan claims epoch + 1. An executor that still answers paused itself on the lost heartbeat
     * and holds whatever it has not shipped: nothing is stopped (`answering`). One the platform
     * did not answer for is left alone too (`unknown`). `live-lease`: attach instead.
     */
    const confirmDeadExecutor = Effect.fnUntraced(function* (session: Session) {
      if (capture === null) return "live-lease" as const;
      const lease = yield* capture.chains.leaseOf(sessionRootOf(session));
      if (lease !== null && lease.live) return "live-lease" as const;
      if (session.sealantWorkspaceId !== null) {
        const state = yield* workspaceState(session.sealantWorkspaceId);
        if (state !== "dead") {
          yield* Effect.logWarning(
            `session engine: capture mode · lease expired · the executor ${state === "answering" ? "answers" : "did not answer"} · nothing stopped`,
          ).pipe(
            Effect.annotateLogs({
              sessionId: session.id,
              worktreeId: session.worktreeId,
              epoch: lease?.epoch ?? null,
            }),
          );
          return state;
        }
      }
      yield* Effect.logWarning(
        "session engine: capture mode · lease expired · termination confirmed · pickup",
      ).pipe(
        Effect.annotateLogs({
          sessionId: session.id,
          worktreeId: session.worktreeId,
          epoch: lease?.epoch ?? null,
          expiresAt: lease?.expiresAt?.toISOString() ?? null,
        }),
      );
      const activeRun = yield* sessionRuns.activeForSession(session.id);
      // Its own final flush registered last (a `docker stop` while Mend was away): saved.
      const end = yield* executorEndOfSession(session, session.sealantWorkspaceId);
      yield* stopWorkspaceQuietly(session.id, { force: true, reason: "relaunch" });
      if (activeRun !== null) {
        const confirmed = yield* confirmedExecutorEnd(session, end);
        yield* sessionRuns.settle(
          activeRun.sealantRunId,
          confirmed.outcome,
          confirmed.outcome === "stopped"
            ? confirmed.summary
            : `${EXECUTOR_LOST_SUMMARY}${lease?.expiresAt === null || lease?.expiresAt === undefined ? "" : ` at ${lease.expiresAt.toISOString()}`}`,
        );
      }
      yield* reconcileSession(session.id, { sweep: false }).pipe(
        Effect.ignore({
          log: "Warn",
          message: "session engine: reconcile session failed; skipped",
        }),
      );
      return "picked-up" as const;
    });

    /**
     * Drain `workspaceId`'s executor, then terminate it — the only way Mend lets compute that
     * holds a session go (docs/adr/0002, "Stop drains, then terminates"). One drain per
     * workspace at a time; a second ask (a relaunch behind a stop) waits for the first and
     * reads its outcome. A failure keeps the workspace and the durable intent; a defect is a bug
     * and fails whoever waits on the drain.
     */
    const drainThenTerminate = (
      sessionId: SessionId,
      workspaceId: SealantWorkspaceId,
      reason: CaptureDrainReason,
      force: boolean,
    ): Effect.Effect<DrainOutcome> =>
      // The slot is taken and its release installed in one uninterruptible step (a request
      // that gives up between them would leave the slot taken forever); the drain itself runs
      // interruptible again.
      Effect.uninterruptibleMask((restore) =>
        Effect.suspend(() => {
          const running = drains.get(workspaceId);
          if (running !== undefined) return restore(Deferred.await(running));
          const done = Deferred.makeUnsafe<DrainOutcome>();
          drains.set(workspaceId, done);
          return restore(
            runDrain(sessionId, workspaceId, reason, force).pipe(
              // A shutdown is not an outcome: whoever waits on this drain (a relaunch) is
              // interrupted with it, and its durable intent stays for the next start.
              Effect.catch((error) =>
                Effect.logWarning("session engine: capture drain failed · workspace kept").pipe(
                  Effect.annotateLogs({
                    sessionId,
                    workspaceId,
                    reason,
                    cause: Cause.pretty(Cause.fail(error)),
                  }),
                  Effect.as("kept" as const),
                ),
              ),
              Effect.tap((outcome) =>
                outcome === "kept"
                  ? Effect.andThen(
                      Effect.sync(() => queueClosed.delete(workspaceId)),
                      noteKeptDrain(sessionId),
                    )
                  : Effect.sync(() => keptDrains.delete(sessionId)),
              ),
            ),
          ).pipe(
            Effect.onExit((exit) =>
              Effect.sync(() => {
                Deferred.doneUnsafe(done, exit);
                drains.delete(workspaceId);
                if (
                  Exit.isSuccess(exit) &&
                  (exit.value === "terminated" || exit.value === "stop-requested") &&
                  discards.has(workspaceId)
                ) {
                  savedWhileDiscarding.add(workspaceId);
                }
              }),
            ),
            Effect.ensuring(
              Effect.sync(() => {
                lastReadings.delete(workspaceId);
                lastReadingAsks.delete(workspaceId);
                drainSaved.delete(workspaceId);
              }),
            ),
          );
        }),
      );

    /**
     * Stop the workspace unless a live process still leases it
     * (docs/SESSION-SERVICES.md): the container survives the agent while a
     * shell or Service is live in it, and every path that ends a lease
     * comes back through here. `force` is for replacement: a relaunch is
     * about to overwrite the workspace pointer, so nothing in the old
     * container can be kept running.
     *
     * Capture mode: the executor holds whatever it has not shipped, so the stop is a drain
     * first (`drainThenTerminate`): the workspace goes only once nothing is pending, and a
     * drain that does not save keeps it. The lease is released only after the platform reports
     * the termination. A removal asked meanwhile happens once the workspace has gone.
     */
    const stopWorkspaceIfUnleased = (
      sessionId: SessionId,
      options?: { readonly force?: boolean; readonly reason?: CaptureDrainReason },
    ): Effect.Effect<DrainOutcome | "none"> =>
      Effect.gen(function* () {
        const session = yield* sessions.byId(sessionId);
        if (session.sealantWorkspaceId === null) {
          // Nothing to stop — unless the lease still names the session: then an executor may
          // exist that Mend cannot address, and the row that is its identity stays.
          if (yield* launchUnresolved(session)) {
            yield* Effect.logWarning(
              "session engine: capture mode · the lease names this session and no workspace is recorded · nothing removed",
            ).pipe(Effect.annotateLogs({ sessionId, worktreeId: session.worktreeId }));
            return "kept" as const;
          }
          yield* removeIfRequested(sessionId);
          return "none" as const;
        }
        const workspaceId = session.sealantWorkspaceId;
        const force = options?.force === true;
        if (force) {
          // A deliberate fresh resume replaces this workspace. Close the durable leases before
          // the pointer is overwritten so no Service remains advertised against a dead target.
          yield* closeWorkspaceServiceForwards(workspaceId);
        } else {
          const processLeases = (yield* processes.listLiveForWorkspace(workspaceId)).filter(
            (process) => holdsWorkspace(process.kind) && !isWakeShell(process),
          );
          const forwardLeases = (yield* serviceForwards.listOpen()).filter(
            (forward) => forward.sealantWorkspaceId === workspaceId,
          );
          const leaseCount =
            processLeases.length +
            forwardLeases.length +
            (yield* setupRuns.runningIn(workspaceId)) +
            (workspaceHolds.get(workspaceId) ?? 0);
          if (leaseCount > 0) {
            yield* Effect.logInfo("session engine: workspace stop deferred by live leases").pipe(
              Effect.annotateLogs({ sessionId, workspaceId, leases: leaseCount }),
            );
            // Whatever holds it is in use: no drain is under way, nothing reads `saving`.
            if (session.captureDrain !== null && !drains.has(workspaceId)) {
              // Not flushed at all: what the Stop put off flushes for itself (`none`), detached,
              // before the intent goes, as in `runDrain`, and not waited for here: this look owns no
              // drain slot, and holding it open would widen the window in which its `endDrain`
              // below clears a newer drain's intent (Astra review, 2026-10-03).
              yield* runDeferredDetached(workspaceId, "none", false);
              yield* endDrain(sessionId);
            }
            return "in-use" as const;
          }
        }
        if (capture !== null) {
          return yield* drainThenTerminate(
            sessionId,
            workspaceId,
            options?.reason ?? "stop",
            force,
          );
        }
        const lookup = yield* lookupWorkspace(workspaceId);
        if (lookup.kind === "found") yield* sealantWorkspaces.stopWorkspace(lookup.workspace.id);
        else if (lookup.kind === "unknown") {
          // Not answered for: nothing is known to be gone, so nothing is tidied or removed.
          // Read first, as before: a stop is asked only of a workspace sealant answers for.
          yield* sealantWorkspaces
            .workspaceStatus(workspaceId)
            .pipe(Effect.andThen(sealantWorkspaces.stopWorkspace(workspaceId)));
        }
        // The container is gone; no row for it can still be live, and the
        // in-workspace socket has nobody left to serve.
        yield* reapWorkspaceProcesses(workspaceId);
        yield* socketHost.stop(sessionId);
        yield* channelTokens
          .revoke(sessionId)
          .pipe(Effect.ignore({ log: "Warn", message: "session engine: revoke failed; skipped" }));
        yield* removeIfRequested(sessionId);
        return lookup.kind === "gone" ? ("gone" as const) : ("terminated" as const);
      }).pipe(
        Effect.catch((error) =>
          Effect.logWarning("session engine: workspace stop failed").pipe(
            Effect.annotateLogs({ sessionId, error: String(error) }),
            Effect.as("kept" as const),
          ),
        ),
      );

    /**
     * The settle-path variant: every caller is the tail of this session's settle, so no agent
     * row of THIS session can still be live — any straggler of its own is ended before the
     * lease check. Only its own: in capture mode other people's sessions run in the same
     * executor (a join), and their live agents are exactly what the lease check below must see,
     * so the workspace is saved and ended only once no other session has a live process there,
     * the same rule as the last session's Stop (review 2 of mend#558, P1). An agent whose close
     * the platform refused (`closeFailed`) is not a straggler: it still runs.
     */
    const stopWorkspaceQuietly = (
      sessionId: SessionId,
      options?: { readonly force?: boolean; readonly reason?: CaptureDrainReason },
    ) =>
      Effect.gen(function* () {
        const session = yield* sessions.byId(sessionId);
        if (session.sealantWorkspaceId === null) return;
        // Under the owner's stop drain the agent ends because they stopped it, whoever reaps it:
        // a Stop interrupted before its close still settles the session `stopped`.
        const how = session.captureDrain === "stop" ? "stopped" : "exited";
        for (const process of yield* processes.listLiveForWorkspace(session.sealantWorkspaceId)) {
          // Refused, as this process knows or as the session line still says after a restart.
          const refused =
            closeFailed.has(process.id) || refusalWordsIn(session.summary, process.id) !== null;
          if (
            process.sessionId === sessionId &&
            AGENT_PROCESS_KINDS.has(process.kind) &&
            !refused
          ) {
            yield* markProcessExited(process.id, how, null);
          }
        }
      }).pipe(
        Effect.catch((error) =>
          Effect.logWarning("session engine: agent process reap failed").pipe(
            Effect.annotateLogs({ sessionId, error: String(error) }),
          ),
        ),
        Effect.andThen(stopWorkspaceIfUnleased(sessionId, options)),
      );

    /** The tail of a settle without a process of its own: final flush, late harvest, then reap. */
    const sweepWorkspace = (sessionId: SessionId, atFinal = false) =>
      Effect.gen(function* () {
        const session = yield* sessions.byId(sessionId);
        const workspaceId = session.sealantWorkspaceId;
        if (
          atFinal &&
          workspaceId !== null &&
          (yield* endsAtFinal(workspaceId)) &&
          // A stop: the sweep below drains the workspace, and the harvest reads that final
          // flush's head (decision 50).
          deferToFinal(workspaceId, (reading) =>
            Effect.gen(function* () {
              const captureReady =
                harvestReadyOf(reading) ??
                (yield* flushBeforeHarvest(session, workspaceId, "settle harvest"));
              if (captureReady) yield* harvestLatestIfMissing(sessionId);
            }),
          )
        ) {
          yield* stopWorkspaceQuietly(sessionId);
          if (!queueHeld.has(workspaceId)) yield* runDeferredDetached(workspaceId, "none");
          return;
        }
        const captureReady = yield* flushBeforeHarvest(session, workspaceId, "settle harvest");
        if (captureReady) yield* harvestLatestIfMissing(sessionId);
        yield* stopWorkspaceQuietly(sessionId);
      }).pipe(
        // What the sweep reaped is folded into the session: a takeover of a Stop's drain that
        // ends the agent's row must not leave the session `running` (SLNT-111).
        Effect.andThen(reconcileSession(sessionId, { sweep: false })),
        Effect.catchTag("SessionNotFoundError", () => Effect.void),
      );

    /**
     * Session status is a FOLD over live processes (decided 2026-08-21), never a property of
     * one process: any agent live → `running`; no agent but shells or Services live → `idle`;
     * nothing live → settled from the last agent outcome. Idempotent — every path that ends
     * or starts a process comes through here. `sweep` additionally releases the workspace
     * once nothing is live (lease-checked: an open Service forward still retains it).
     */
    const reconcileSession = Effect.fn("SessionEngine.reconcileSession")(function* (
      sessionId: SessionId,
      options: { readonly sweep: boolean },
    ) {
      const session = yield* sessions.byId(sessionId);
      const rows = yield* processes.listForSession(sessionId);
      const hasPendingRequest = yield* conversations.hasPendingRequests(sessionId);
      const folded = foldSessionLiveness(rows, hasPendingRequest);
      // A conversation between its sender's stopped process and the next sender's is still
      // live work: no settle, so no review prep, no Slack summary and no push for it. The
      // hand-over reconciles once more when it ends, whichever way (review 0.36, S1).
      const liveness =
        (folded === "settled" || folded === "idle") &&
        rows.some((process) => endOwnership.pinsLiveness(process.id))
          ? "running"
          : folded;
      if (liveness === "waiting") {
        if (session.settledAt !== null) yield* sessionLifecycle.reopen(sessionId, "running");
        // From what this read, or from the `running` the reopen just wrote.
        if (session.status !== "waiting" || session.settledAt !== null)
          yield* sessionLifecycle.setStatus(
            sessionId,
            "waiting",
            session.settledAt === null ? [session.status] : ["running"],
          );
        return liveness;
      }
      if (liveness === "running") {
        if (session.settledAt !== null) yield* sessionLifecycle.reopen(sessionId, "running");
        else if (session.status !== "running")
          yield* sessionLifecycle.setStatus(sessionId, "running", [session.status]);
        return liveness;
      }
      if (liveness === "idle") {
        if (session.settledAt !== null) yield* sessionLifecycle.reopen(sessionId, "idle");
        else if (session.status !== "idle")
          yield* sessionLifecycle.setStatus(sessionId, "idle", [session.status]);
        return liveness;
      }
      if (session.settledAt === null) {
        // A run supervised without a process row of its own (attachRun) is live work.
        const activeRun = yield* sessionRuns.activeForSession(sessionId);
        const orphanRunLive =
          activeRun !== null &&
          !rows.some((process) => process.sealantRunId === activeRun.sealantRunId);
        // A session that never reached a process in its current workspace is a launch in flight,
        // not settled work (including a fresh resume or planned move whose previous workspace left
        // exited process rows behind); so is a lost create's launch whose executor's end is not
        // observed yet (the reaper settles it once the executor is gone).
        const launchInFlight =
          (session.status === "starting" ||
            (session.status === "stopping" &&
              session.summary === LAUNCH_STOP_UNOBSERVED_SUMMARY)) &&
          !rows.some(
            (process) =>
              isAgentProcessKind(process.kind) &&
              process.sealantWorkspaceId === session.sealantWorkspaceId,
          );
        if (orphanRunLive || launchInFlight) return liveness;
        const { outcome, summary } = (yield* launchNeverRan(session, rows))
          ? stoppedDuringLaunch(sessionId)
            ? { outcome: "stopped" as const, summary: null }
            : { outcome: "failed" as const, summary: session.summary ?? LAUNCH_NEVER_RAN_SUMMARY }
          : yield* settledOutcomeOf(sessionId, rows);
        yield* settleSession(sessionId, outcome, summary);
      }
      if (options.sweep) yield* stopWorkspaceIfUnleased(sessionId);
      return liveness;
    });

    yield* reconcileLink.bind(reconcileSession);
    return SessionReconciles.of({
      confirmDeadExecutor,
      drainThenTerminate,
      stopWorkspaceIfUnleased,
      stopWorkspaceQuietly,
      sweepWorkspace,
      reconcileSession,
    });
  });
  static readonly layerNoDeps: Layer.Layer<
    SessionReconciles,
    never,
    | SessionPrincipals
    | SealantPlatformServices
    | ServiceForwardsRepo
    | DrainRegistry
    | DeferredWork
    | SetupRunsRepo
    | SessionChannelTokensRepo
    | ExecutorEndWrites
    | WorktreeLeases
    | SessionGates
    | WorkspaceLookups
    | SessionRunsRepo
    | ProcessExits
    | ExecutorEnds
    | SessionReconcileLink
    | Harvests
    | ServiceLifecycles
    | WorkspaceTermination
    | DrainPasses
    | ProcessWatch
    | SessionSocketHost
    | SessionLifecycleRepo
    | SessionsRepo
    | ConversationRequestsRepo
    | SessionProcessesRepo
  > = Layer.effect(this, this.make);
  static readonly layer: Layer.Layer<
    SessionReconciles,
    never,
    | SessionScopeRegistry
    | DeploymentConfig
    | OrganizationSettingsRepo
    | CaptureRuntime
    | NetworkConfig
    | SealantPlatformServices
    | ServiceForwardsRepo
    | CaptureDrainPolicy
    | SetupRunsRepo
    | SessionChannelTokensRepo
    | ResourceRuntime
    | SessionRunsRepo
    | EventPublisher
    | WorkspaceCaller
    | PreviewUrls
    | DopplerRepo
    | ServicesRepo
    | ServiceObservationsRepo
    | ServiceHost
    | ForwardAdapter
    | CheckpointsRepo
    | SecretCipher
    | ProjectServiceRecipesRepo
    | SessionRepository
    | HotWorkspacesRepo
    | UserAgentLoginsRepo
    | WorktreesRepo
    | UserGitAuthorRepo
    | McpServersRepo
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
    | WorkspaceGitHooks
    | SessionSocketHost
    | OrganizationMembersRepo
    | PreviewControlsRepo
    | PreviewsRepo
    | LinuxIdentitiesRepo
    | SharedConversationsRepo
    | ExecutorRetirementsRepo
    | HarnessLayoutsRepo
    | AgentMemoryHomesRepo
    | AgentMemoryRepo
    | SessionHistoryRepo
    | CaptureRetentionRepo
    | SessionExecutorsRepo
    | SessionLifecycleRepo
    | SessionLaunchRecordsRepo
    | SessionListsRepo
    | SessionCaptureDrainsRepo
    | SessionCaptureObservationsRepo
    | SessionExecutorEvidenceRepo
    | SessionsRepo
    | ConversationRequestsRepo
    | ConversationDispatchRepo
    | ConversationTerminalTurnsRepo
    | ConversationTurnsRepo
    | ConversationAdmissionsRepo
    | SessionProcessesRepo
    | ProjectsRepo
    | SessionProcessObservationsRepo
    | SessionRecoveryReadsRepo
    | ProjectRepositories
  > = memoizedLayer(() =>
    this.layerNoDeps.pipe(
      Layer.provide(
        Layer.mergeAll(
          SessionPrincipals.layer,
          DrainRegistry.layer,
          DeferredWork.layer,
          ExecutorEndWrites.layer,
          WorktreeLeases.layer,
          SessionGates.layer,
          WorkspaceLookups.layer,
          ProcessExits.layer,
          ExecutorEnds.layer,
          SessionReconcileLink.layer,
          Harvests.layer,
          ServiceLifecycles.layer,
          WorkspaceTermination.layer,
          DrainPasses.layer,
          ProcessWatch.layer,
        ),
      ),
    ),
  );
}
