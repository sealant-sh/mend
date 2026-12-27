import {
  SessionNotFoundError,
  SessionProcessesRepo,
  SessionsRepo,
  SessionLifecycleRepo,
  SessionCaptureDrainsRepo,
  SessionRunsRepo,
  ConversationAdmissionsRepo,
  ConversationDispatchRepo,
  ServiceForwardsRepo,
  type OrganizationSettingsRepo,
  type SetupRunsRepo,
  ProjectRepositories,
  type ProjectsRepo,
  type UserGitAuthorRepo,
  type AgentMemoryRepo,
  type ServicesRepo,
  type SessionHistoryRepo,
  type HarnessLayoutsRepo,
  type SessionChannelTokensRepo,
  type HotWorkspacesRepo,
  type UserAgentLoginsRepo,
  type BoatKeysRepo,
  type UserDotfilesRepo,
  type SkillsRepo,
  type PiProfilesRepo,
  type SecretFilesRepo,
  type McpServersRepo,
  type DopplerRepo,
  type ScreensRepo,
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
  type SessionPagesRepo,
  type ServiceObservationsRepo,
  type PreviewsRepo,
  type WorktreeChangesRepo,
  type CheckpointsRepo,
  type EventPublisher,
  type SessionProcessObservationsRepo,
  type OrganizationMembersRepo,
  type PreviewControlsRepo,
  type LinuxIdentitiesRepo,
  type SharedConversationsRepo,
  type ExecutorRetirementsRepo,
  type AgentMemoryHomesRepo,
  type CaptureRetentionRepo,
  type SessionExecutorsRepo,
  type SessionLaunchRecordsRepo,
  type SessionListsRepo,
  type SessionCaptureObservationsRepo,
  type SessionExecutorEvidenceRepo,
  type ConversationRequestsRepo,
  ConversationTerminalTurnsRepo,
  type ConversationTurnsRepo,
  type SessionRecoveryReadsRepo,
} from "@mend/db";
import { SessionId } from "@mend/domain";
import {
  isLiveProcess,
  type SessionProcess,
  isLiveAgentProcess,
  WAITING_TURN_STOPPED,
  holdsWorkspace,
  isWakeShell,
  foldSessionLiveness,
} from "@mend/domain/workbench";
import type { NetworkConfig } from "@mend/network";
import {
  forkSealantBackground,
  type PersonLayoutPlatform,
  type SealantPlatformServices,
} from "@mend/sealant";
import type {
  DeploymentConfig,
  DotfilesStore,
  SourcePolicy,
  SecretCipher,
  MendKeys,
  AgentBridge,
} from "@mend/store";
import { Effect, Option, Clock, Context, Layer, type Scope, Duration } from "effect";

import type { AccessPolicyStore } from "../../access-policy.ts";
import type { CaptureRuntime, CaptureDrainPolicy } from "../../capture-runtime.ts";
import type { DotfilesCloner } from "../../dotfiles.ts";
import type { ForwardAdapter } from "../../forward.ts";
import type { HarnessLayoutConfig } from "../../harness-layout-steps.ts";
import { ProtocolHost } from "../../protocol-host.ts";
import type { ResourceRuntime } from "../../resources/runtime.ts";
import type { ResourceStatusReads } from "../../resources/status-reads.ts";
import type { ServiceHost } from "../../service-host.ts";
import type { PreviewUrls } from "../../service-launch.ts";
import type { SessionRepository } from "../../session-repository.ts";
import type { SessionSocketHost } from "../../session-socket.ts";
import type { WorkspaceCaller } from "../../workspace-caller.ts";
import type { WorkspaceGitHooks } from "../../workspace-git-hooks.ts";
import type { WorktreeReads } from "../../worktree-reads.ts";
import { observedOf } from "../capture.ts";
import { DeferredWork } from "../capture/deferred-work.ts";
import { DrainRegistry } from "../capture/drain-registry.ts";
import { LaunchRegistry } from "../capture/launch-registry.ts";
import { WorkspaceLookups } from "../capture/workspace-lookups.ts";
import { AgentEnds } from "../drains/agent-ends.ts";
import { ProcessWatch } from "../drains/process-watch.ts";
import { SessionReconciles } from "../drains/session-reconciles.ts";
import { WorkspaceTermination } from "../drains/workspace-termination.ts";
import { Checkpoints } from "../executors/checkpoints.ts";
import { ExecutorEnds } from "../executors/executor-ends.ts";
import { memoizedLayer } from "../memoized-layer.ts";
import { SessionPrincipals } from "../principals.ts";
import {
  launchUnderWay as launchUnderWayIn,
  SessionScopeRegistry,
} from "../session-scope-registry.ts";
import { SessionWords } from "../session-words.ts";
import { ProcessExits } from "../workspace-services/process-exits.ts";
import { isEngineAgentProcess } from "./launch-plan.ts";

/**
 * How long a Stop waits for the platform to close its agent. Past it, a Stop whose drain ends the
 * whole executor leaves the agent to that drain's terminate; any other Stop reads it as refused.
 * Either way the Stop ends and releases its hold on the drain (SLNT-111).
 */
export const STOP_CLOSE_DEADLINE = Duration.seconds(30);

/** One stop of a session: its agent ended, its work saved and its processes closed, one stop at a time. */
export interface StopRunsShape {
  /**
   * A Stop is in flight from its entry to its tail's end (`stopTailsDone`), so a discard can
   * wait for every one of them; under a discard that has stopped the session itself
   * (`discardSealed`) a Stop is already answered and starts nothing that could read under the
   * lease the discard is about to release (Astra review, 2026-10-03). Entry and release are
   * one uninterruptible step; the Stop itself runs interruptible.
   */
  readonly stop: (
    sessionId: SessionId,
    summary?: string | null,
  ) => Effect.Effect<void, SessionNotFoundError>;
}

/** One stop of a session: its agent ended, its work saved and its processes closed, one stop at a time. */
export class StopRuns extends Context.Service<StopRuns, StopRunsShape>()(
  "@mend/sessions/engine/launches/StopRuns",
) {
  static readonly make: Effect.Effect<
    StopRunsShape,
    never,
    | Scope.Scope
    | SessionScopeRegistry
    | ProtocolHost
    | SessionRunsRepo
    | ServiceForwardsRepo
    | SessionPrincipals
    | SessionWords
    | DrainRegistry
    | WorkspaceLookups
    | LaunchRegistry
    | DeferredWork
    | Checkpoints
    | ExecutorEnds
    | ProcessExits
    | ProcessWatch
    | SessionReconciles
    | AgentEnds
    | WorkspaceTermination
    | SessionCaptureDrainsRepo
    | SessionLifecycleRepo
    | SessionsRepo
    | ConversationAdmissionsRepo
    | ConversationDispatchRepo
    | ConversationTerminalTurnsRepo
    | SessionProcessesRepo
  > = Effect.gen(function* () {
    // Capture the layer's clock for synchronous protocol callbacks as well as engine effects.
    // Epoch milliseconds remain comparable with persisted records and platform timestamps.
    const clock = yield* Clock.Clock;
    const scope = yield* Effect.scope;

    // Each session's live state, locks and background fibers in this process.
    const sessionScopes = yield* SessionScopeRegistry;
    const conversationAdmissions = yield* ConversationAdmissionsRepo;
    const conversationDispatch = yield* ConversationDispatchRepo;
    const conversationTerminalTurns = yield* ConversationTerminalTurnsRepo;
    const protocolHost = yield* ProtocolHost;
    const sessions = yield* SessionsRepo;
    const sessionLifecycle = yield* SessionLifecycleRepo;
    const sessionCaptureDrains = yield* SessionCaptureDrainsRepo;
    const sessionRuns = yield* SessionRunsRepo;
    const processes = yield* SessionProcessesRepo;
    const serviceForwards = yield* ServiceForwardsRepo;
    const { capture } = yield* SessionPrincipals;
    const { ACTIVE_STATUSES } = yield* SessionWords;
    const { discardSealed } = yield* DrainRegistry;
    const { workspaceState } = yield* WorkspaceLookups;
    const { replacing, stoppedDuringReplacement } = yield* LaunchRegistry;
    const { endsAtFinal, deferToFinal, queueHeld, runDeferredDetached } = yield* DeferredWork;
    const { tryCheckpoint, refreshChangeHead } = yield* Checkpoints;
    const { endOwnership } = yield* ExecutorEnds;
    const { closeProcessPty, notStopped, stoppedAfterAll, markProcessExited } = yield* ProcessExits;
    const { settleSession, screenProcess } = yield* ProcessWatch;
    const { sweepWorkspace } = yield* SessionReconciles;
    const { endAgentProcess, finishAgentProcess } = yield* AgentEnds;
    const { endDrain } = yield* WorkspaceTermination;

    /**
     * A Stop is in flight from its entry to its tail's end (`stopTailsDone`), so a discard can
     * wait for every one of them; under a discard that has stopped the session itself
     * (`discardSealed`) a Stop is already answered and starts nothing that could read under the
     * lease the discard is about to release (Astra review, 2026-10-03). Entry and release are
     * one uninterruptible step; the Stop itself runs interruptible.
     */
    const stop = (
      sessionId: SessionId,
      summary: string | null = null,
    ): Effect.Effect<void, SessionNotFoundError> =>
      sessionScopes.hold(sessionId)(
        Effect.uninterruptibleMask((restore) =>
          Effect.suspend(() => {
            if ((discardSealed.get(sessionId) ?? 0) > 0) return Effect.void;
            // Counted in the step that installs its release: a Stop interrupted before its
            // first read must not release another Stop's count (Astra review of mend#1099, B2).
            const inFlight = { tail: false };
            return sessionScopes
              .update(sessionId, (state) => ({
                ...state,
                stopsAsked: state.stopsAsked + 1,
                stopsInFlight: state.stopsInFlight + 1,
              }))
              .pipe(
                Effect.andThen(restore(stopUnguarded(sessionId, summary, inFlight))),
                Effect.ensuring(
                  // Once per Stop: another Stop of the session still under way keeps the guard.
                  // A Stop that forked its tail is in flight until that tail ends.
                  sessionScopes.update(sessionId, (state) => ({
                    ...state,
                    stopsAsked: Math.max(0, state.stopsAsked - 1),
                    stopsInFlight: inFlight.tail
                      ? state.stopsInFlight
                      : Math.max(0, state.stopsInFlight - 1),
                  })),
                ),
              );
          }),
        ),
      );

    const stopUnguarded = Effect.fn("SessionEngine.stop")(function* (
      sessionId: SessionId,
      summary: string | null,
      inFlight: { tail: boolean },
    ) {
      const session = yield* sessions.byId(sessionId);
      // What this stop asks the session to read (the idle stop's words) is recorded before
      // anything ends: a process exiting under the stop's drain, or the drain's end, settles the
      // session too, and each settle then writes these words in place of its own (box,
      // 0.37.0-next.1396.preview.195: a racing settle left an idle stop reading `stopped`).
      if (summary !== null) yield* sessionLifecycle.setStopSummary(sessionId, summary);
      // The owner's Stop beats a replacement or a planned relaunch from the moment it is asked,
      // not from when its closes return (review 4 of mend#558, P2): a replacement that saves
      // and ends meanwhile launches nothing. Withdrawn only if the close is refused below. The
      // durable conversion still follows the close, so a restart inside that window resumes
      // the replacement or relaunch it had (accepted: the refused case needs it kept).
      const guardedReplacement =
        replacing.has(sessionId) && !stoppedDuringReplacement.has(sessionId);
      if (guardedReplacement) stoppedDuringReplacement.add(sessionId);
      // A launch still waiting for the worktree's previous executor launches nothing now, and
      // one further along stands down before its agent starts, or is stopped again as it ends.
      yield* sessionScopes.update(sessionId, (state) => ({
        ...state,
        worktreeWait: state.worktreeWait === "waiting" ? "stopped" : state.worktreeWait,
        stoppedDuringLaunch: state.stoppedDuringLaunch || launchUnderWayIn(state),
      }));
      // What was sent while it started never goes now (SLNT-1237): no process may take it.
      yield* conversationAdmissions.endWaitingTurns(sessionId, {
        status: "cancelled",
        error: WAITING_TURN_STOPPED,
      });
      yield* screenProcess.stop(sessionId, "session-stopped");
      const rows = yield* processes.listForSession(sessionId);
      endOwnership.stopContinuations(rows.map((row) => row.id));
      const activeRun = yield* sessionRuns.activeForSession(sessionId);
      // Capture mode: when nothing but what this stop ends holds the workspace, the stop is a
      // drain, and the session reads `stopping · saving` from this answer on — recorded before
      // the agent ends, so the fold never settles a session whose container still runs. The
      // intent is durable: if this process dies before the tail below reaches it, the reaper
      // takes it up after the restart. The owner's stop wins over a relaunch or a replacement
      // still saving the old executor: the drain goes on, and nothing launches after it, here
      // or after a restart.
      // Whether this very stop began the drain intent (a refused close withdraws only its own).
      let beganDrain = false;
      // Whether the drain this stop is under ends the whole executor: nothing else holds it.
      let drainEndsExecutor = false;
      if (capture !== null && session.sealantWorkspaceId !== null) {
        const workspaceId = session.sealantWorkspaceId;
        const liveAgents = rows.filter(isLiveAgentProcess);
        // A stop that ends a live agent Mend started keeps the session's shells; one with none
        // to end closes them too (below).
        const ending = new Set(
          (liveAgents.some(isEngineAgentProcess)
            ? liveAgents
            : [...liveAgents, ...rows.filter((row) => row.kind === "shell" && isLiveProcess(row))]
          ).map((row) => row.id),
        );
        const held =
          (yield* processes.listLiveForWorkspace(workspaceId)).filter(
            (process) =>
              holdsWorkspace(process.kind) && !isWakeShell(process) && !ending.has(process.id),
          ).length +
          (yield* serviceForwards.listOpen()).filter(
            (forward) => forward.sealantWorkspaceId === workspaceId,
          ).length;
        if (held === 0) {
          drainEndsExecutor = true;
          beganDrain = session.captureDrain === null;
          yield* sessionCaptureDrains.beginCaptureDrain(
            sessionId,
            "stop",
            new Date(clock.currentTimeMillisUnsafe()),
          );
        }
      }
      // Stop = end the agent. Every live agent process closes (the daemon reaps its process
      // group) and is recorded as stopped; the fold then reads `idle` while shells or Services
      // hold the workspace, `stopping` while a drain saves it, or settles `stopped` at once.
      const ended: Array<SessionProcess> = [];
      // Agents this stop closed whose end someone else recorded first: the PTY watcher sees a
      // process end the moment the close kills it, and can record that before this stop does
      // (box, 2026-11-20, SLNT-1205). This stop still ended a live agent, so the shells stay.
      const closedHere: Array<SessionProcess> = [];
      // Agents the platform would not close: still live, so this stop ends nothing more.
      const notEnded: Array<SessionProcess> = [];
      for (const agent of rows.filter(isLiveAgentProcess)) {
        // Hold the process's end across its close and record: closing the PTY kills the process
        // with a signal before the close RPC answers, and without this hold the PTY watcher or
        // run supervisor records the exit first as `exited` / `failed` (SLNT-1610). If the close
        // is refused, releasing the hold lets the watcher record a real exit normally.
        yield* endOwnership.stopping(agent.id, (authority) =>
          Effect.gen(function* () {
            const ptyId = agent.sealantSessionId;
            const protocol = agent.kind === "agent-protocol";
            if (protocol && ptyId === null) {
              yield* protocolHost.detach(agent.id);
              yield* conversationDispatch.cancelOpenForProcess(agent.id).pipe(Effect.orDie);
            }
            if (ptyId !== null) {
              const close = closeProcessPty(agent.sealantWorkspaceId, ptyId).pipe(
                Effect.timeoutOption(STOP_CLOSE_DEADLINE),
              );
              // A protocol agent stays hosted until its close is observed, or until the drain that
              // ends its executor is what ends it (`detachAfter`): one the platform would not close
              // still runs, and the host still manages it.
              const closed = protocol
                ? yield* protocolHost.detachAfter(agent.id, close, (answer) =>
                    Option.isNone(answer) ? drainEndsExecutor : answer.value,
                  )
                : yield* close;
              if (protocol && (Option.isNone(closed) ? drainEndsExecutor : closed.value)) {
                yield* conversationDispatch.cancelOpenForProcess(agent.id).pipe(Effect.orDie);
              }
              if (
                agent.kind === "agent-pty" &&
                (Option.isNone(closed) ? drainEndsExecutor : closed.value)
              ) {
                yield* conversationTerminalTurns.settleTerminalTurns(agent.id);
              }
              if (Option.isNone(closed) && drainEndsExecutor) {
                // The tail's sweep reaps it and the drain's terminate ends it with its executor.
                yield* Effect.logWarning(
                  "session engine: a stop's close did not answer · the drain ends the executor",
                ).pipe(Effect.annotateLogs({ sessionId, processId: agent.id }));
                return;
              }
              if (Option.isNone(closed) || !closed.value) {
                yield* notStopped(agent);
                notEnded.push(agent);
                return;
              }
            }

            const recorded = yield* endAgentProcess(
              agent,
              { how: "stopped", exitCode: null, outcome: "stopped", summary },
              authority,
            );
            if (recorded === "recorded") ended.push(agent);
            else if (agent.sealantSessionId !== null) closedHere.push(agent);
          }),
        );
      }
      // A refused close whose process ended meanwhile anyway (a replacement's terminate reaped
      // it) is not a refusal: its words come off, and this stop goes on as one that ended it
      // (review 5 of mend#558, P3-1).
      const stillRefused: Array<SessionProcess> = [];
      for (const agent of notEnded) {
        const row = yield* processes.byId(agent.id);
        if (row === null || row.exitedAt !== null) yield* stoppedAfterAll(agent);
        else stillRefused.push(agent);
      }
      notEnded.splice(0, notEnded.length, ...stillRefused);
      if (notEnded.length > 0 && ended.length === 0) {
        // A close that failed is not "no agent to close" (review 2 of mend#558, P1): the agent
        // still runs, so its shells stay, its run stays open, nothing settles, and no tail runs
        // the settle-path cleanup over an executor that is still in use. The drain intent taken
        // above on the assumption that it would end is withdrawn. The next stop tries again.
        // Only an intent this stop began: a relaunch's or a replacement's drain stays theirs,
        // and so do their guards.
        if (beganDrain) yield* endDrain(sessionId);
        // Nothing stopped: the session does not read this stop's words.
        if (summary !== null) yield* sessionLifecycle.setStopSummary(sessionId, null);
        // Its guards go only if no other Stop of the session is still under way; the count
        // itself is released once, as this stop ends (`stop`).
        if (guardedReplacement && sessionScopes.peek(sessionId).stopsAsked <= 1) {
          stoppedDuringReplacement.delete(sessionId);
        }
        return;
      }
      // A successful Stop supersedes pending launches. A refused close leaves their durable
      // intent intact so a restart can still resume the replacement or relaunch.
      if (capture !== null) {
        // Marked before the clear: a replacement's pickup whose plan lands after it takes
        // that plan back off (`pickUpReplaced`).
        if (replacing.has(sessionId)) stoppedDuringReplacement.add(sessionId);
        yield* sessionCaptureDrains.clearRelaunch(sessionId);
        yield* sessionCaptureDrains.stopCaptureDrain(sessionId);
        // A replacement or relaunch this stop beat saved and ended its executor while the close
        // was under way: its drain is over and launches nothing, so no drain end settles the
        // session. This stop does, once nothing of it is live and the executor's end is
        // observed (review 5 of mend#558, P3-2). An end not observed yet is left to the
        // reaper's observed-end path, as before.
        if (
          session.captureDrain !== null &&
          session.captureDrain !== "stop" &&
          session.sealantWorkspaceId !== null
        ) {
          const now = yield* sessions.byId(sessionId);
          if (
            now.captureDrain === null &&
            foldSessionLiveness(yield* processes.listForSession(sessionId)) === "settled" &&
            (yield* workspaceState(session.sealantWorkspaceId)) === "dead"
          ) {
            yield* settleSession(sessionId, "stopped", summary);
          }
        }
      }
      if (!ended.some(isEngineAgentProcess)) {
        // No agent to close — a run attached without a process, a launch still in flight,
        // or agents that already exited. A stop aimed here means THE SESSION dies (amended
        // 2026-08-31): close the supporting shells too, or an orphan bash from a dropped
        // attach holds the workspace and the session reads idle forever — the
        // refuses-to-die failure mode. A stop that DID end a live agent keeps its shells:
        // you may be sitting in one watching the agent, and a second stop takes them too.
        // A shell session's own shell and an observed agent are no such agent: there is
        // nothing to watch, so a `mend shell` beside them closes with them (box, next.786,
        // 2026-10-11: it held the session `idle` after its Stop). Services stay either way —
        // declared infrastructure with its own verb.
        // A live agent this stop closed itself, whose end the watcher recorded first, is still
        // an agent this stop ended: the shells stay, and the fold below reads them.
        const liveShells = closedHere.some(isEngineAgentProcess)
          ? []
          : rows.filter((row) => row.kind === "shell" && isLiveProcess(row));
        for (const shell of liveShells) {
          if (
            shell.sealantSessionId !== null &&
            !(yield* closeProcessPty(shell.sealantWorkspaceId, shell.sealantSessionId))
          ) {
            yield* notStopped(shell);
            continue;
          }

          yield* markProcessExited(shell.id, "stopped", null);
        }
        if (activeRun !== null) {
          yield* sessionRuns.settle(activeRun.sealantRunId, "stopped", summary);
        }
        // Read again, not `rows`: what this Stop did not end itself may have ended during its
        // close (a reaper takeover, a replacement's terminate), and the fold reads what is.
        const after = yield* processes.listForSession(sessionId);
        if (foldSessionLiveness(after) === "settled") {
          yield* settleSession(sessionId, "stopped", summary);
        }
      }
      // A row that already carries settled_at but still reads active (rows
      // launched before reopen-on-launch) is a no-op for first-settle-wins;
      // a user stop must still land, so force the status.
      const afterSettle = yield* sessions.byId(sessionId);
      if (afterSettle.settledAt !== null && ACTIVE_STATUSES.has(afterSettle.status)) {
        yield* Effect.logWarning("session engine: stop healed an active-but-settled row").pipe(
          Effect.annotateLogs({ sessionId, settledAt: String(afterSettle.settledAt) }),
        );
        yield* sessionLifecycle.setStatus(sessionId, "stopped", [afterSettle.status]);
      }
      // The settle carries the summary through the agent's run; a stopped session whose run
      // said otherwise (or that had none) still reads the one asked for.
      if (summary !== null && afterSettle.status === "stopped" && afterSettle.summary !== summary) {
        yield* sessionLifecycle.setSummary(sessionId, summary);
      }
      const cursor = {
        sealantRunId: activeRun?.sealantRunId ?? null,
        sequence: activeRun?.lastSeenSequence ?? 0n,
      };
      const workspaceId = session.sealantWorkspaceId;
      // The tail below drains the workspace: the stop's checkpoint reads that final flush's
      // head, and this answer does not wait for a flush of its own (decision 50). Not so (the
      // workspace held by more than what ends): the mark is taken now, flush and all.
      const atFinal = workspaceId !== null && (yield* endsAtFinal(workspaceId));
      const markNow = Effect.gen(function* () {
        yield* tryCheckpoint(session, "user-mark", cursor);
        yield* refreshChangeHead(session).pipe(
          Effect.ignore({
            log: "Warn",
            message: "session engine: refresh change head failed; skipped",
          }),
        );
      });
      if (!atFinal) yield* markNow;
      // The workspace outlives the PTY just long enough to harvest, then
      // dies (unless a lease holds it; in capture mode once it has saved);
      // forked so a stop request answers immediately. If this process dies
      // first, the next boot's leftover sweep (and the capture reaper) finish
      // the job.
      // Marked and forked in one step: marked but never forked, the reaper would skip this
      // session for good (Astra review, 2026-10-03).
      yield* Effect.uninterruptible(
        Effect.suspend(() => {
          // The mark is put off, and the tail marked and forked, in this one step: put off
          // but never forked, nothing would run it. Admission refused (a drain closed the
          // queue meanwhile): the tail takes the mark itself first, flush and all.
          const deferred =
            atFinal &&
            workspaceId !== null &&
            deferToFinal(workspaceId, (reading) =>
              Effect.gen(function* () {
                yield* tryCheckpoint(session, "user-mark", cursor, observedOf(reading));
                yield* refreshChangeHead(session).pipe(
                  Effect.ignore({
                    log: "Warn",
                    message: "session engine: refresh change head failed; skipped",
                  }),
                );
              }),
            );
          inFlight.tail = true;
          const tail = (
            ended.length > 0
              ? Effect.forEach(ended, (agent) => finishAgentProcess(agent, null, true, true), {
                  discard: true,
                })
              : sweepWorkspace(sessionId, true)
          ).pipe(
            // No drain holds it (none ran, or one ran the queue already): what is still put off
            // runs now, as it would have before. A drain that kept the executor leaves it for the
            // round that saves.
            Effect.ensuring(
              Effect.suspend(() =>
                workspaceId === null || queueHeld.has(workspaceId)
                  ? Effect.void
                  : runDeferredDetached(workspaceId, "none").pipe(Effect.asVoid),
              ),
            ),
            Effect.ensuring(
              sessionScopes.update(sessionId, (state) => ({ ...state, stopTail: false })),
            ),
          );
          // The tail holds the session's scope until it ends: the counts it settles are there.
          return sessionScopes
            .update(sessionId, (state) => ({ ...state, stopTail: true }))
            .pipe(
              Effect.andThen(
                forkSealantBackground(
                  sessionScopes.hold(sessionId)(
                    (atFinal && !deferred ? Effect.andThen(markNow, tail) : tail).pipe(
                      // Around the whole of it, the inline mark included: a mark that dies must
                      // not leave the session marked as tailing for good (Astra review,
                      // 2026-10-03).
                      Effect.ensuring(
                        sessionScopes.update(sessionId, (state) => ({
                          ...state,
                          stopTail: false,
                          stopsInFlight: Math.max(0, state.stopsInFlight - 1),
                        })),
                      ),
                    ),
                  ),
                  scope,
                ),
              ),
            );
        }),
      );
    });

    return StopRuns.of({ stop });
  });
  static readonly layerNoDeps: Layer.Layer<
    StopRuns,
    never,
    | SessionScopeRegistry
    | ProtocolHost
    | SessionRunsRepo
    | ServiceForwardsRepo
    | SessionPrincipals
    | SessionWords
    | DrainRegistry
    | WorkspaceLookups
    | LaunchRegistry
    | DeferredWork
    | Checkpoints
    | ExecutorEnds
    | ProcessExits
    | ProcessWatch
    | SessionReconciles
    | AgentEnds
    | WorkspaceTermination
    | SessionCaptureDrainsRepo
    | SessionLifecycleRepo
    | SessionsRepo
    | ConversationAdmissionsRepo
    | ConversationDispatchRepo
    | ConversationTerminalTurnsRepo
    | SessionProcessesRepo
  > = Layer.effect(this, this.make);
  static readonly layer: Layer.Layer<
    StopRuns,
    never,
    | SessionScopeRegistry
    | ProtocolHost
    | SessionRunsRepo
    | ServiceForwardsRepo
    | DeploymentConfig
    | OrganizationSettingsRepo
    | CaptureRuntime
    | NetworkConfig
    | CaptureDrainPolicy
    | SetupRunsRepo
    | SealantPlatformServices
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
    | SessionChannelTokensRepo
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
    | SessionLifecycleRepo
    | SessionsRepo
    | SessionExecutorsRepo
    | SessionCaptureDrainsRepo
    | SessionLaunchRecordsRepo
    | SessionListsRepo
    | SessionCaptureObservationsRepo
    | SessionExecutorEvidenceRepo
    | ConversationAdmissionsRepo
    | ConversationDispatchRepo
    | ConversationRequestsRepo
    | ConversationTerminalTurnsRepo
    | ConversationTurnsRepo
    | SessionProcessesRepo
    | SessionProcessObservationsRepo
    | ProjectsRepo
    | SessionRecoveryReadsRepo
    | ProjectRepositories
  > = memoizedLayer(() =>
    this.layerNoDeps.pipe(
      Layer.provide(
        Layer.mergeAll(
          SessionScopeRegistry.layer,
          DrainRegistry.layer,
          LaunchRegistry.layer,
          ProcessWatch.layer,
          ExecutorEnds.layer,
          SessionPrincipals.layer,
          ProcessExits.layer,
          AgentEnds.layer,
          WorkspaceTermination.layer,
          WorkspaceLookups.layer,
          SessionWords.layer,
          DeferredWork.layer,
          Checkpoints.layer,
          SessionReconciles.layer,
        ),
      ),
    ),
  );
}
