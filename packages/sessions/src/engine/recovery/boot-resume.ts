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
  SessionProcessObservationsRepo,
  OrganizationMembersRepo,
  PreviewControlsRepo,
  LinuxIdentitiesRepo,
  SharedConversationsRepo,
  ExecutorRetirementsRepo,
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
  SessionsRepo,
  SessionExecutorsRepo,
  SessionListsRepo,
  SessionCaptureDrainsRepo,
  SessionProcessesRepo,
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
import { SessionId } from "@mend/domain";
import { isAgentProcessKind, sessionRootOf } from "@mend/domain/workbench";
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
import { catchUnlessInterrupted } from "@mend/telemetry";
import { Effect, Option, Cause, Schedule, Context, Layer, Scope } from "effect";

import type { AccessPolicyStore, AccessPolicies } from "../../access-policy.ts";
import type { CaptureRuntime } from "../../capture-runtime.ts";
import { CaptureDrainPolicy } from "../../capture-runtime.ts";
import type { DotfilesCloner } from "../../dotfiles.ts";
import { portTarget, ForwardAdapter } from "../../forward.ts";
import { HarnessLayoutConfig } from "../../harness-layout-steps.ts";
import type { WorkspaceHostUserNamespaces } from "../../host-user-namespaces.ts";
import { ProtocolHost } from "../../protocol-host.ts";
import type { ProtocolTurns } from "../../protocol-host/turns.ts";
import type { ResourceRuntime } from "../../resources/runtime.ts";
import type { ResourceStatusReads } from "../../resources/status-reads.ts";
import { validateServiceBindAddresses, ServiceHost } from "../../service-host.ts";
import type { PreviewUrls } from "../../service-launch.ts";
import { TCP_READY, checkReady } from "../../service-launch.ts";
import type { SessionRepository } from "../../session-repository.ts";
import { SessionSocketHost } from "../../session-socket.ts";
import type { WorkspaceCaller } from "../../workspace-caller.ts";
import type { WorkspaceGitHooks } from "../../workspace-git-hooks.ts";
import type { WorktreeReads } from "../../worktree-reads.ts";
import { workspaceIsLive } from "../capture.ts";
import { SessionGates } from "../capture/session-gates.ts";
import { ProcessWatch } from "../drains/process-watch.ts";
import { SessionReconciles } from "../drains/session-reconciles.ts";
import { ServiceLifecycles } from "../executors/service-lifecycles.ts";
import { ProcessOwnership } from "../launches/process-ownership.ts";
import { SocketApis } from "../launches/socket-api.ts";
import { LaunchSupervision } from "../launches/supervision.ts";
import { memoizedLayer } from "../memoized-layer.ts";
import { type ComputePlacement } from "../placement/index.ts";
import { SessionPrincipals } from "../principals.ts";
import { SessionProvisioning } from "../session-provisioning.ts";
import { SessionScopeRegistry } from "../session-scope-registry.ts";
import { failureWords, onFailureOrDefect } from "../unrecorded.ts";
import { refusalWordsIn } from "../workspace-services.ts";
import { ProcessExits } from "../workspace-services/process-exits.ts";
import { ServiceRecords } from "../workspace-services/service-records.ts";
import { BootRepairs } from "./boot-repairs.ts";

/** What BootResume offers the rest of the engine. */
export interface BootResumeShape {
  readonly bootSwept: Set<SessionId>;
  readonly recovering: Map<SessionId, number>;
  readonly resume: () => Effect.Effect<void>;
}

/**
 * Re-attach to sessions that were live when the last process died.
 */
export class BootResume extends Context.Service<BootResume, BootResumeShape>()(
  "@mend/sessions/engine/recovery/BootResume",
) {
  static readonly make: Effect.Effect<
    BootResumeShape,
    never,
    | SessionPrincipals
    | Scope.Scope
    | SealantPlatformServices
    | ServiceForwardsRepo
    | SessionGates
    | SessionRunsRepo
    | ProcessExits
    | ServiceRecords
    | ServicesRepo
    | ServiceHost
    | ScreensRepo
    | ForwardAdapter
    | ServiceLifecycles
    | ProcessWatch
    | SessionSocketHost
    | SessionReconciles
    | LaunchSupervision
    | ProcessOwnership
    | SocketApis
    | BootRepairs
    | SessionProvisioning
    | SessionCaptureDrainsRepo
    | SessionExecutorsRepo
    | SessionListsRepo
    | SessionsRepo
    | SessionProcessesRepo
  > = Effect.gen(function* () {
    const scope = yield* Effect.scope;
    const sealantWorkspaces = yield* SealantWorkspaces;
    const sessions = yield* SessionsRepo;
    const sessionExecutors = yield* SessionExecutorsRepo;
    const sessionLists = yield* SessionListsRepo;
    const sessionCaptureDrains = yield* SessionCaptureDrainsRepo;
    const sessionRuns = yield* SessionRunsRepo;
    const processes = yield* SessionProcessesRepo;
    const screens = yield* ScreensRepo;
    const services = yield* ServicesRepo;
    const serviceForwards = yield* ServiceForwardsRepo;
    const serviceHost = yield* ServiceHost;
    const forwardAdapter = yield* ForwardAdapter;
    const socketHost = yield* SessionSocketHost;
    const { capture, owned } = yield* SessionPrincipals;
    const { closeFailed, markProcessExited } = yield* ProcessExits;
    const { attemptReadyOf, recordReadiness, recordObservation } = yield* ServiceRecords;
    const { screenBesideAgent, forkSupervision } = yield* LaunchSupervision;
    const { ownedByService } = yield* ProcessOwnership;
    const { socketApiFor } = yield* SocketApis;
    const { reconcileStaleRuns } = yield* SessionProvisioning;
    const { launchGate } = yield* SessionGates;
    const { releaseDisplayIfEnded, settleSession, watchProcess } = yield* ProcessWatch;
    const { classifyUnclassifiedSessions, rehydrateProtocolProcess } = yield* BootRepairs;
    const { reconcileSession, stopWorkspaceIfUnleased, sweepWorkspace } = yield* SessionReconciles;
    const { withServiceLifecycle } = yield* ServiceLifecycles;

    // Boot runs with no request context, and the platform answers for nobody: every piece of
    // boot work that reaches it runs as its session's owner (`owned`), forked in the engine's
    // scope, and the engine stands as soon as the rows are reconciled. Nothing here waits on an
    // executor — a flush it owes, a pipe that is slow to answer, a drain — because the engine is
    // what the HTTP server, the capture channel every executor ships through and the health check
    // that restarts the process are all built on (2026-10-03: a session stopped and resumed
    // seconds before a deploy, its old executor mid-drain, held `resume` for up to the drain's
    // ten-minute stall window; the bundle restarted Mend at four minutes).
    /** Sessions whose settle tail the boot pass forked itself: not the leftover sweep's. */
    const bootSwept = new Set<SessionId>();

    /** Sessions a protocol recovery holds (the rehydrate, or the relaunch behind it), counted. */
    const recovering = new Map<SessionId, number>();

    const enterRecovery = (sessionId: SessionId) =>
      recovering.set(sessionId, (recovering.get(sessionId) ?? 0) + 1);

    const leaveRecovery = (sessionId: SessionId) => {
      const left = (recovering.get(sessionId) ?? 1) - 1;
      if (left <= 0) recovering.delete(sessionId);
      else recovering.set(sessionId, left);
    };

    const resume = Effect.fn("SessionEngine.resume")(function* () {
      // The session line persists a refused close. Restore the guard before watchers and
      // drain recovery start; their platform observations clear it through markProcessExited.
      const liveProcesses = yield* processes.listLive();
      for (const process of liveProcesses) {
        const session = yield* sessions
          .byId(process.sessionId)
          .pipe(Effect.catchTag("SessionNotFoundError", () => Effect.succeed(null)));
        const words = refusalWordsIn(session?.summary ?? null, process.id);
        if (words !== null) {
          closeFailed.set(process.id, words);
        }
      }
      // A run left open under a session that settled is settled with the session's words
      // before anything re-attaches to it: it is not live work, and the next resume of its
      // session would otherwise meet the one-active-run index.
      yield* reconcileStaleRuns();
      // A display still held by a session that ended goes back: one an earlier Mend never
      // released, or a release a restart cut short. Forked, each between its session's
      // launches: a screen still running closes first, and a resume sent meanwhile waits.
      // A live session's screen runs again, without its agent asking (D7): one still running is
      // signed for again by `Screens`, and one that is not is started here.
      for (const screen of yield* screens.listHeld()) {
        yield* forkSealantBackground(
          launchGate.runBetween(screen.sessionId)(releaseDisplayIfEnded(screen.sessionId)),
          scope,
        );
        if (screen.life._tag !== "Live") yield* screenBesideAgent(screen.sessionId);
      }
      const activeRuns = yield* sessionRuns.listActive();
      const reattached = new Set<string>();
      for (const sessionRun of activeRuns) {
        const session = yield* sessions
          .byId(sessionRun.sessionId)
          .pipe(Effect.catchTag("SessionNotFoundError", () => Effect.succeed(null)));
        if (session === null || session.settledAt !== null) continue;
        reattached.add(session.id);
        yield* forkSupervision(session.id, sessionRun.sealantRunId);
        yield* Effect.logInfo("session engine: re-attached").pipe(
          Effect.annotateLogs({
            sessionId: session.id,
            sealantRunId: sessionRun.sealantRunId,
            from: String(sessionRun.lastSeenSequence),
          }),
        );
      }

      // Processes that were live when the last process died: their PTYs
      // kept running (a detached client is not intent to stop), so watch
      // them again — the watcher itself records the end if the workspace is
      // gone. Protocol rows are watched once their pipe is rehydrated, at
      // the end of this pass.
      const sessionsWithLiveProcesses = new Set(
        liveProcesses.map((liveProcess) => liveProcess.sessionId),
      );

      // Sessions settled before transcripts were classified: read the store once, bounded, so
      // the dashboard can hide dead ends from before this column existed. Forked: it reads
      // harness state under the harvest permit a supervisor forked above may be holding.
      yield* forkSealantBackground(
        classifyUnclassifiedSessions.pipe(
          Effect.ignore({
            log: "Warn",
            message: "session engine: classify unclassified sessions failed; skipped",
          }),
        ),
        scope,
      );
      // A launch a restart cut short reads `starting` with nothing left to end it: taken here
      // too, before any launch of this engine runs (SLNT-1478). One whose executor create is still
      // unanswered is the capture reaper's to resolve (`resolveExecutorCreates`).
      const createsUnanswered = new Set(
        capture === null
          ? []
          : (yield* sessionExecutors.listExecutorCreates()).map((pending) => pending.sessionId),
      );
      const unsettled = yield* sessionLists.listUnsettled({ startingIncluded: true });
      for (const session of unsettled) {
        if (reattached.has(session.id)) continue;
        if (session.status === "starting" && createsUnanswered.has(session.id)) continue;
        // A stop still saving (or kept) is the capture reaper's: it takes the drain up again,
        // and settles the session once the workspace's termination is observed.
        if (session.status === "stopping" && !sessionsWithLiveProcesses.has(session.id)) {
          continue;
        }
        // Live rows own the verdict: the re-forked watchers end them and the fold follows.
        if (sessionsWithLiveProcesses.has(session.id)) {
          yield* reconcileSession(session.id, { sweep: false }).pipe(
            Effect.ignore({
              log: "Warn",
              message: "session engine: reconcile session failed; skipped",
            }),
          );
          continue;
        }
        // Every process ended but nobody folded (the fiber died mid-tail): fold now — the row
        // inline, its workspace forked. The fold is a few reads and a write; the tail the dead
        // fiber owed (`sweepWorkspace`: a flush, the late harvest, then the drain that asks the
        // executor for its final flush and waits for it, up to the stall window) runs as the
        // owner once the engine stands, and is this pass's alone (`bootSwept`): the leftover
        // sweep leaves it be. A row that never reached a process died before the harness
        // started.
        const hadAgent = (yield* processes.listForSession(session.id)).some((process) =>
          isAgentProcessKind(process.kind),
        );
        if (hadAgent) {
          yield* reconcileSession(session.id, { sweep: false }).pipe(
            Effect.ignore({
              log: "Warn",
              message: "session engine: reconcile session failed; skipped",
            }),
          );
          const folded = yield* sessions.byId(session.id).pipe(Effect.option);
          if (Option.isSome(folded) && folded.value.settledAt !== null) {
            bootSwept.add(session.id);
            const tail: Effect.Effect<void> =
              folded.value.sealantWorkspaceId === null
                ? // No workspace to drain: a removal asked before, or a lease that still names
                  // the row, as the sweep read them before.
                  stopWorkspaceIfUnleased(session.id).pipe(Effect.asVoid)
                : sweepWorkspace(session.id);
            yield* forkSealantBackground(
              tail.pipe(
                catchUnlessInterrupted((cause) =>
                  Effect.logWarning(
                    "session engine: the boot sweep of a folded session's workspace failed",
                  ).pipe(
                    Effect.annotateLogs({ sessionId: session.id, cause: Cause.pretty(cause) }),
                  ),
                ),
                asSealantUser(folded.value.ownerUserId),
              ),
              scope,
            );
          }
          continue;
        }
        yield* settleSession(session.id, "failed", "process restarted before the harness started");
      }

      const allServices = yield* services.listAll();
      // A crash after committing an attempt but before recording PTY acceptance leaves no
      // discoverable platform identity in the public SDK. Settle that row so it cannot hold the
      // one-live-attempt index forever; its command remains as honest retry context.
      for (const liveProcess of liveProcesses) {
        if (
          liveProcess.kind === "service" &&
          liveProcess.serviceId !== null &&
          liveProcess.sealantSessionId === null
        ) {
          yield* markProcessExited(liveProcess.id, "exited", null);
        }
      }
      const selectedForwardIds = new Set(
        allServices.flatMap((service) =>
          service.currentForwardId === null ? [] : [service.currentForwardId],
        ),
      );
      for (const forward of yield* serviceForwards.listOpen()) {
        if (!selectedForwardIds.has(forward.id)) {
          yield* serviceForwards.markClosed(forward.id);
        }
      }
      // Every session with a live workspace gets its socket re-bound: the
      // dir path is deterministic, so the running container's mount comes
      // back to life without touching it.
      const socketSessions = new Set<SessionId>([...reattached].map((id) => SessionId.make(id)));
      for (const liveProcess of liveProcesses) {
        socketSessions.add(liveProcess.sessionId);
      }
      for (const service of allServices) {
        if (service.currentForwardId !== null) socketSessions.add(service.sessionId);
      }
      for (const liveProcess of liveProcesses) {
        // Protocol rows are watched after their rehydrate, below: a watcher that read the pipe
        // the relaunch closes would end the row and cancel the turns the relaunch is moving.
        if (liveProcess.kind === "agent-protocol") continue;
        if (
          isAgentProcessKind(liveProcess.kind) ||
          liveProcess.kind === "shell" ||
          liveProcess.kind === "screen" ||
          (liveProcess.kind === "service" && liveProcess.serviceId !== null)
        ) {
          // As the owner: a watcher with no principal is refused its first lookup and retries
          // it forever, blind, and the process's end is never recorded.
          yield* forkSealantBackground(
            watchProcess(liveProcess).pipe(owned(liveProcess.sessionId)),
            scope,
          );
        }
      }

      // A host listener is process-local. Commit replacement intent and retire the stale
      // listener record before platform I/O, then retry transient workspace observation while
      // the Service honestly reads `binding`. The shared lifecycle permit prevents Stop or
      // Restart from interleaving with this transition. Forked: the observation retries for
      // seconds and the bind reaches into the workspace, and nothing below reads what it binds.
      for (const serviceStub of allServices) {
        const reconcileForward = withServiceLifecycle(
          Effect.gen(function* () {
            const service = yield* services.byId(serviceStub.id);
            if (service === null || service.currentForwardId === null) return;
            const previous = yield* serviceForwards.byId(service.currentForwardId);
            if (previous === null || (previous.state !== "binding" && previous.state !== "bound")) {
              return;
            }
            const forward = yield* serviceForwards.createAndSelect({
              serviceId: service.id,
              sealantWorkspaceId: previous.sealantWorkspaceId,
              preferredHostPort: previous.hostPort ?? previous.preferredHostPort,
              supersedesForwardId: previous.id,
            });
            yield* serviceForwards.markClosed(previous.id);

            const status = yield* sealantWorkspaces
              .workspaceStatus(previous.sealantWorkspaceId)
              .pipe(
                Effect.retry({
                  times: 4,
                  schedule: Schedule.exponential("500 millis"),
                }),
                onFailureOrDefect((cause) =>
                  serviceForwards
                    .markFailed(forward.id, failureWords(cause))
                    .pipe(
                      Effect.andThen(
                        services.compareAndSetCurrentForward(service.id, forward.id, null),
                      ),
                    ),
                ),
              );
            if (!workspaceIsLive(status)) {
              yield* serviceForwards.markFailed(forward.id, `workspace observed ${status}`);
              yield* services.compareAndSetCurrentForward(service.id, forward.id, null);
              if (service.currentAttemptId !== null) {
                yield* markProcessExited(service.currentAttemptId, "exited", null);
              }
              return;
            }
            const recorded = service.bindAddresses ?? previous.boundAddresses;
            const bindAddresses =
              recorded !== null && validateServiceBindAddresses(recorded).ok
                ? recorded
                : yield* serviceHost
                    .bindAddresses()
                    .pipe(
                      onFailureOrDefect((cause) =>
                        serviceForwards
                          .markFailed(forward.id, failureWords(cause))
                          .pipe(
                            Effect.andThen(
                              services.compareAndSetCurrentForward(service.id, forward.id, null),
                            ),
                          ),
                      ),
                    );
            const ownerSession = yield* sessions.byId(service.sessionId).pipe(Effect.option);
            const binding = yield* serviceHost
              .start({
                serviceId: service.id,
                forwardId: forward.id,
                workspaceId: previous.sealantWorkspaceId,
                workspacePort: service.workspacePort,
                protocol: service.transport,
                bindAddresses,
                ready:
                  service.transport === "tcp"
                    ? (yield* attemptReadyOf(service, service.currentAttemptId)).check
                    : TCP_READY,
                ownerUserId: Option.isSome(ownerSession) ? ownerSession.value.ownerUserId : null,
                ...(forward.preferredHostPort === null
                  ? {}
                  : { preferredHostPort: forward.preferredHostPort }),
              })
              .pipe(
                onFailureOrDefect((cause) =>
                  serviceForwards
                    .markFailed(forward.id, failureWords(cause))
                    .pipe(
                      Effect.andThen(
                        services.compareAndSetCurrentForward(service.id, forward.id, null),
                      ),
                    ),
                ),
              );
            yield* serviceForwards.markBound(forward.id, binding.hostPort, binding.boundAddresses);
            if (service.transport === "tcp") {
              const current =
                service.currentAttemptId === null
                  ? null
                  : yield* processes.byId(service.currentAttemptId);
              const live = current !== null && current.exitedAt === null ? current : null;
              const verdict = yield* checkReady(
                forwardAdapter,
                portTarget(previous.sealantWorkspaceId, service.workspacePort),
                (yield* attemptReadyOf(service, live?.id ?? null)).check,
              );
              yield* live !== null
                ? recordReadiness(service.id, live.id, forward.id, verdict)
                : recordObservation(service.id, forward.id, verdict);
            }
          }),
        ).pipe(
          // Boot runs with no request context; the platform calls inside (workspace status,
          // the probe) must act as the Service's session owner.
          ownedByService(serviceStub.id),
          Effect.catch((error) =>
            Effect.logWarning("session engine: Service forward reconcile failed").pipe(
              Effect.annotateLogs({ serviceId: serviceStub.id, error: String(error) }),
            ),
          ),
        );
        yield* forkSealantBackground(reconcileForward, scope);
      }
      // Capture mode: an executor Mend is still saving, or one still holding its worktree's
      // lease, calls in through its session's channel whatever the session's status — a
      // stopped session drains after it settled. Without it every upload, register and
      // heartbeat is refused after a restart, and the drain can only stall.
      if (capture !== null) {
        const holders = [
          ...(yield* sessionCaptureDrains.listCaptureDrains()),
          ...(yield* sessions.listRemovalRequested()),
          ...unsettled,
        ];
        for (const holder of holders) {
          if (holder.sealantWorkspaceId === null || socketSessions.has(holder.id)) continue;
          if (holder.captureDrain !== null) {
            socketSessions.add(holder.id);
            continue;
          }
          const lease = yield* capture.chains.leaseOf(sessionRootOf(holder));
          if (lease?.executorId === holder.id) socketSessions.add(holder.id);
        }
        // Every session a worktree lease still names, whatever the session reads: an owner
        // that stopped and settled while a joined session still works in its executor, or a
        // launch cut short around its create. The executor ships under that session's token
        // (upload, register, heartbeat); without its channel every call is refused and the
        // lease lapses under a live writer (review 2026-09-28 #16).
        for (const chain of yield* capture.chains.listChains()) {
          const lease = yield* capture.chains.leaseOf(chain.worktreeId);
          if (lease === null || lease.executorId === null) continue;
          if (lease.executorId.startsWith("mend:")) continue;
          const owner = SessionId.make(lease.executorId);
          if (socketSessions.has(owner)) continue;
          const row = yield* sessions
            .byId(owner)
            .pipe(Effect.catchTag("SessionNotFoundError", () => Effect.succeed(null)));
          if (row !== null) socketSessions.add(owner);
        }
      }
      // Expose in-workspace controls once the rows are reconciled; everything that reaches the
      // platform runs forked, after them.
      for (const socketSessionId of socketSessions) {
        yield* socketHost
          .start(socketSessionId, socketApiFor(socketSessionId))
          .pipe(Effect.ignore({ log: "Warn", message: "session engine: start failed; skipped" }));
      }
      // Restart policy v2: surviving protocol pipes are rehydrated in place — a Mend restart is
      // never, by itself, the end of a protocol session. Last, once the sockets are up (the
      // relaunch behind a failed rehydrate binds the session's socket itself, and two binds at
      // once leave one listener untracked), each forked and as its owner: the probe and the
      // rehydrate (or the relaunch), then the watch of the row, in that order in one fiber, so
      // no watcher reads the pipe the relaunch closes and cancels the turns it is moving. A row
      // the relaunch retired reads ended by then and is not watched. The session is nobody
      // else's to sweep meanwhile (`recovering`): the relaunch settles it for a moment before it
      // reopens it, and a sweep that read it then would reap its replacement.
      for (const protocolProcess of liveProcesses) {
        if (protocolProcess.kind !== "agent-protocol") continue;
        enterRecovery(protocolProcess.sessionId);
        yield* forkSealantBackground(
          rehydrateProtocolProcess(protocolProcess).pipe(
            catchUnlessInterrupted((cause) =>
              Effect.logError("session engine: protocol rehydrate failed").pipe(
                Effect.annotateLogs({
                  processId: protocolProcess.id,
                  cause: String(cause),
                }),
              ),
            ),
            Effect.ensuring(Effect.sync(() => leaveRecovery(protocolProcess.sessionId))),
            Effect.andThen(processes.byId(protocolProcess.id)),
            Effect.flatMap((row) =>
              row === null || row.exitedAt !== null ? Effect.void : watchProcess(row),
            ),
            owned(protocolProcess.sessionId),
          ),
          scope,
        );
      }
    });

    return BootResume.of({ bootSwept, recovering, resume });
  });
  static readonly layerNoDeps: Layer.Layer<
    BootResume,
    never,
    | SessionPrincipals
    | SealantPlatformServices
    | ServiceForwardsRepo
    | SessionGates
    | SessionRunsRepo
    | ProcessExits
    | ServiceRecords
    | ServicesRepo
    | ServiceHost
    | ScreensRepo
    | ForwardAdapter
    | ServiceLifecycles
    | ProcessWatch
    | SessionSocketHost
    | SessionReconciles
    | LaunchSupervision
    | ProcessOwnership
    | SocketApis
    | BootRepairs
    | SessionProvisioning
    | SessionCaptureDrainsRepo
    | SessionExecutorsRepo
    | SessionListsRepo
    | SessionsRepo
    | SessionProcessesRepo
  > = Layer.effect(this, this.make);
  static readonly layer: Layer.Layer<
    BootResume,
    never,
    | SessionControlEventsRepo
    | SessionScopeRegistry
    | DeploymentConfig
    | OrganizationSettingsRepo
    | CaptureRuntime
    | NetworkConfig
    | SealantPlatformServices
    | ServiceForwardsRepo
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
    | ResourceRuntime
    | CaptureDrainPolicy
    | SessionChannelTokensRepo
    | HotWorkspacesRepo
    | UserAgentLoginsRepo
    | SetupRunsRepo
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
    | ProtocolTurns
    | WorkspaceGitHooks
    | SessionSocketHost
    | WorkspaceHostUserNamespaces
    | AccessPolicies
    | SessionGitOpsRepo
    | OrganizationMembersRepo
    | OrganizationsRepo
    | PreviewControlsRepo
    | PreviewsRepo
    | HarnessLayoutsRepo
    | LinuxIdentitiesRepo
    | SharedConversationsRepo
    | ExecutorRetirementsRepo
    | AgentMemoryRepo
    | AgentMemoryHomesRepo
    | SessionHistoryRepo
    | SessionRollbacksRepo
    | CaptureRetentionRepo
    | SessionLifecycleRepo
    | SessionExecutorsRepo
    | SessionLaunchRecordsRepo
    | SessionListsRepo
    | SessionCaptureDrainsRepo
    | SessionCaptureObservationsRepo
    | SessionExecutorEvidenceRepo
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
          SessionPrincipals.layer,
          SessionGates.layer,
          ProcessExits.layer,
          ServiceRecords.layer,
          ServiceLifecycles.layer,
          ProcessWatch.layer,
          SessionReconciles.layer,
          LaunchSupervision.layer,
          ProcessOwnership.layer,
          SocketApis.layer,
          BootRepairs.layer,
          SessionProvisioning.layer,
        ),
      ),
    ),
  );
}
