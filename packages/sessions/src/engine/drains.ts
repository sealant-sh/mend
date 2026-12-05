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
  ProjectsRepo,
  WorktreeChangesRepo,
  RemovalFencesRepo,
  CheckpointsRepo,
  SessionHistoryRepo,
  OrganizationsRepo,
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
} from "@mend/db";
import {
  type SessionOutcome,
  type SessionNotFoundError,
  SessionRunsRepo,
  SessionsRepo,
  SessionProcessesRepo,
  ScreensRepo,
  ServiceForwardsRepo,
  SetupRunsRepo,
  SessionChannelTokensRepo,
  AgentConversationRepo,
  HarnessLayoutsRepo,
  type EventPublisher,
} from "@mend/db";
import { type SessionId, SealantWorkspaceId, type SessionProcessId } from "@mend/domain";
import { makeKeyedLocks } from "@mend/domain/keyed-locks";
import {
  type Session,
  type CaptureDrainReason,
  executorSavedWords,
  type CaptureReading,
  captureSaved,
  captureDrainStep,
  captureUnsavedWordsOf,
  type CaptureDrainStep,
  isLiveAgentProcess,
  holdsWorkspace,
  isWakeShell,
  AGENT_PROCESS_KINDS,
  foldSessionLiveness,
  isAgentProcessKind,
  type SessionProcess,
  type CheckpointTrigger,
  memoryLimitWords,
  captureHarvestReady,
} from "@mend/domain/workbench";
import type { NetworkConfig } from "@mend/network";
import type { PersonLayoutPlatform, WorkspaceRef } from "@mend/sealant";
import { SealantPlatformError, forkSealantBackground, SealantClient } from "@mend/sealant";
import type {
  DeploymentConfig,
  SourcePolicy,
  MendKeys,
  AgentBridge,
  DotfilesStore,
  SecretCipher,
} from "@mend/store";
import { inOwnTrace, traced, untraced } from "@mend/telemetry";
import {
  Effect,
  Exit,
  Deferred,
  Cause,
  Duration,
  Schedule,
  Clock,
  Context,
  Layer,
  Scope,
} from "effect";

import type { AccessPolicyStore } from "../access-policy.ts";
import type { CaptureRuntime } from "../capture-runtime.ts";
import { CaptureDrainPolicy } from "../capture-runtime.ts";
import type { DotfilesCloner } from "../dotfiles.ts";
import { type EndAuthority } from "../end-ownership.ts";
import type { ForwardAdapter } from "../forward.ts";
import type { HarnessLayoutConfig } from "../harness-layout-steps.ts";
import { processUserOf } from "../harness-layout.ts";
import { ProtocolHost } from "../protocol-host.ts";
import type { ResourceRuntime } from "../resources/runtime.ts";
import type { ResourceStatusReads } from "../resources/status-reads.ts";
import { type ScreenProcess, makeScreenProcess } from "../screen-process.ts";
import type { ServiceHost } from "../service-host.ts";
import type { PreviewUrls } from "../service-launch.ts";
import type { SessionRepository } from "../session-repository.ts";
import { SessionSocketHost } from "../session-socket.ts";
import type { WorkspaceCaller } from "../workspace-caller.ts";
import { WorkspaceGitHooks } from "../workspace-git-hooks.ts";
import type { WorktreeReads } from "../worktree-reads.ts";
import {
  type DrainWord,
  observedOf,
  CAPTURE_STATUS_TIMEOUT,
  CaptureEvidence,
  type DrainState,
  type DrainOutcome,
} from "./capture.ts";
import { ShellProcessNotFoundError, SessionNotLiveError } from "./errors.ts";
import { Executors } from "./executors.ts";
import { SessionPrincipals } from "./principals.ts";
import { WorkspaceProvisioning } from "./provisioning.ts";
import { WorkspaceRetiringError, LaunchRefusedError } from "./refusals.ts";
import type { SessionScopeRegistry } from "./session-scope-registry.ts";
import { SessionWords } from "./session-words.ts";
import { refusalWordsIn, WorkspaceServices } from "./workspace-services.ts";

interface AgentEnd {
  readonly how: "exited" | "stopped";
  readonly exitCode: number | null;
  readonly outcome: SessionOutcome;
  readonly summary: string | null;
}

export type EndRecording = "recorded" | "already-ended" | "held";

/**
 * "Could not reach the platform" is not "the run is over". Only a
 * control-plane answer that the run no longer exists settles a session from
 * the supervision path; everything else — a wrong SEALANT_BASE_URL, a control
 * plane mid-upgrade, a network blip — leaves the session alone and retries,
 * so a misconfigured or briefly-blind server can never destroy live work it
 * didn't start.
 */
export const runIsGone = (error: SealantPlatformError) =>
  error.status === 404 || error.status === 410;

/** What the reaper writes when a lease lapsed and the platform no longer answers. */
const EXECUTOR_LOST_SUMMARY = "executor lost · lease expired";

/** A launch whose executor was created but never reached its harness, with no words of its own. */
const LAUNCH_NEVER_RAN_SUMMARY = "launch failed · the harness never started";

/**
 * The same launch while its executor's end is not observed: the platform took the stop and still
 * reports the executor (review 2026-09-28 (19) #2). The session reads `stopping` with these words
 * and keeps its row and lease; the reaper settles it `LAUNCH_INTERRUPTED_SUMMARY` once the platform
 * reports the executor gone.
 */
export const LAUNCH_STOP_UNOBSERVED_SUMMARY =
  "launch interrupted · the create's answer was lost · stop requested · end not observed yet";

/**
 * How old a FINAL answer may be and still stand for a new one (`recentFinals`): an executor sent a
 * final flush admits nothing, so nothing on its disk moves in between.
 */
const FINAL_ANSWER_REUSE_MS = 5_000;

/** Whether a harvest put off until the drain may read the head; null asks a flush. */
const harvestReadyOf = (reading: DrainWord): boolean | null =>
  reading === "none"
    ? null
    : reading === "sealed" || (reading !== "refused" && captureHarvestReady(reading));

/**
 * How long a drain whose final flush answered complete waits for an answer asked before it to be
 * published (`awaitEvidenceSettled`): a status read's own bound, and a second more for its
 * publication. Past it the drain goes on as before, asking for another final flush.
 */
const EVIDENCE_SETTLE_WAIT = Duration.sum(CAPTURE_STATUS_TIMEOUT, Duration.seconds(1));

/**
 * What a launch that gave its claimed standby up says of it (SLNT-1053): its command never ran
 * there, and Mend could not confirm the standby took this session's worktree.
 */
export const CLAIMED_STANDBY_NEVER_RAN =
  "the claimed standby was not confirmed on this session's worktree · this session's command never ran in it";

/** What a launch that gave its claimed standby up said before SLNT-1053, and says now. */
const CLAIMED_STANDBY_WORDS = [
  "the claimed standby may hold work not yet saved",
  CLAIMED_STANDBY_NEVER_RAN,
] as const;

/** A session whose launch gave its claimed standby up, once that standby ended with nothing. */
const CLAIMED_STANDBY_ENDED =
  "launch failed: the claimed standby never took this session's worktree · this session's command never ran · the standby ended with nothing of the session on it · start the session again";

/**
 * How long a drain's span covers its passes (`runDrain`): a drain that saves is done well inside
 * it, and one that stalls (`DEFAULT_CAPTURE_DRAIN_STALL_SECONDS`) runs its later passes as traces
 * of their own, so no span stays open past about ten minutes (SLNT-1404).
 */
const DRAIN_SPAN_BUDGET_MS = 5 * 60_000;

export const SUPERVISE_RETRY = Schedule.exponential("1 second").pipe(
  Schedule.modifyDelay(({ duration }) =>
    Effect.succeed(Duration.min(duration, Duration.seconds(30))),
  ),
);

/** What the service yields itself, its sibling services included. */
type CaptureDrainsRequirementsNoDeps =
  | SealantClient
  | AgentConversationRepo
  | SessionChannelTokensRepo
  | CaptureDrainPolicy
  | ProtocolHost
  | SessionsRepo
  | WorkspaceGitHooks
  | SessionRunsRepo
  | SessionProcessesRepo
  | ScreensRepo
  | SetupRunsRepo
  | ServiceForwardsRepo
  | SessionSocketHost
  | HarnessLayoutsRepo
  | SessionPrincipals
  | SessionWords
  | CaptureEvidence
  | Executors
  | WorkspaceProvisioning
  | WorkspaceServices;
/** The infrastructure the composition root provides. */
type CaptureDrainsRequirements =
  | EventPublisher
  | SealantClient
  | AgentConversationRepo
  | SessionChannelTokensRepo
  | CaptureDrainPolicy
  | ProtocolHost
  | SessionsRepo
  | WorkspaceGitHooks
  | SessionRunsRepo
  | SessionProcessesRepo
  | ScreensRepo
  | SetupRunsRepo
  | ServiceForwardsRepo
  | SessionSocketHost
  | HarnessLayoutsRepo
  | SessionScopeRegistry
  | DeploymentConfig
  | OrganizationSettingsRepo
  | CaptureRuntime
  | NetworkConfig
  | ResourceRuntime
  | HotWorkspacesRepo
  | UserAgentLoginsRepo
  | AgentMemoryRepo
  | WorktreesRepo
  | SessionRepository
  | UserGitAuthorRepo
  | McpServersRepo
  | DopplerRepo
  | SessionPagesRepo
  | ServicesRepo
  | ServiceObservationsRepo
  | PreviewsRepo
  | ServiceHost
  | ProjectsRepo
  | WorktreeChangesRepo
  | WorktreeReads
  | RemovalFencesRepo
  | CheckpointsRepo
  | SessionHistoryRepo
  | OrganizationsRepo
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
  | SecretCipher
  | ProjectServiceRecipesRepo
  | WorkspaceCaller
  | PreviewUrls
  | ForwardAdapter;
const build = Effect.gen(function* () {
  // Capture the layer's clock for synchronous protocol callbacks as well as engine effects.
  // Epoch milliseconds remain comparable with persisted records and platform timestamps.
  const clock = yield* Clock.Clock;

  const scope = yield* Effect.scope;

  const sealant = yield* SealantClient;

  const conversations = yield* AgentConversationRepo;

  const channelTokens = yield* SessionChannelTokensRepo;

  const drainPolicy = yield* CaptureDrainPolicy;

  const protocolHost = yield* ProtocolHost;

  const sessions = yield* SessionsRepo;

  const gitHooks = yield* WorkspaceGitHooks;

  const sessionRuns = yield* SessionRunsRepo;

  const processes = yield* SessionProcessesRepo;

  const screens = yield* ScreensRepo;

  const setupRuns = yield* SetupRunsRepo;

  const serviceForwards = yield* ServiceForwardsRepo;

  const socketHost = yield* SessionSocketHost;

  // Per-person harness homes (docs/adr/0016), `MEND_HARNESS_LAYOUT=person` unless the operator
  // opts out: with `MEND_HARNESS_LAYOUT=shared` and no worktree recorded `person`, a launch
  // reads one row here and runs as before.
  const harnessLayouts = yield* HarnessLayoutsRepo;
  const { capture, owned } = yield* SessionPrincipals;
  const { clearAgentStartingWords } = yield* SessionWords;
  const {
    workspaceState,
    terminating,
    withEvidenceLock,
    stopOptionsFor,
    awaitTerminated,
    executorSealOf,
    revokeExecutorTokens,
    releaseLeaseOfWorkspace,
    standbyPlaceholderOf,
    workspaceInUse,
    readClaimedStandby,
    runDeferred,
    recordKept,
    removeIfRequested,
    discards,
    lookupWorkspace,
    deferredEvidence,
    lastReadings,
    endedOutsideMend,
    sayEndedOutsideMend,
    queueHeld,
    workspaceFinalFlushed,
    runDeferredDetached,
    recentFinals,
    nextAsk,
    observeCaptureFlush,
    awaitEvidenceSettled,
    lastReadingAsks,
    drainSaved,
    drains,
    queueClosed,
    noteKeptDrain,
    keptDrains,
    savedWhileDiscarding,
    launchUnresolved,
    workspaceHolds,
    endsAtFinal,
    deferToFinal,
    stoppedDuringLaunch,
    screenPasswords,
  } = yield* CaptureEvidence;
  const {
    executorEndOfSession,
    confirmedExecutorEnd,
    bindExecutorScope,
    unbindExecutorScope,
    restateSettled,
    endWaitingOfSettled,
    settleRunsOfSettled,
    betweenLaunches,
    closeWorkspaceServiceForwards,
    flushBeforeHarvest,
    harvestLatestIfMissing,
    endOwnership,
    launchNeverRan,
    settledOutcomeOf,
    memoryLimitHitOf,
    sayMemoryOnLastTurn,
    investigatingEnds,
    executorLostOnEnd,
    tryCheckpoint,
    refreshChangeHead,
    tryHarvest,
    endServiceAttempt,
    retirementRefusalFor,
    layoutSteps,
    conversationSteps,
  } = yield* Executors;
  const { workspaceForSupportingProcess, startAsPerson } = yield* WorkspaceProvisioning;
  const { closeFailed, markProcessExited, closeProcessPty, notStopped, stoppedAfterAll } =
    yield* WorkspaceServices;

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
    const lease = yield* capture.repo.leaseOf(session.worktreeId);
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
      Effect.ignore({ log: "Warn", message: "session engine: reconcile session failed; skipped" }),
    );
    return "picked-up" as const;
  });

  /**
   * The terminate half: stop the workspace, watch for the platform to report it gone, reap
   * what ran in it, and only then release the lease — an executor still running under a
   * released lease would be fenced out mid-ship (sealantd registrar: 409 → WrongParent). Only
   * the platform's `stopped` (from the stop itself, or a terminal status or a 404 after it) is
   * a termination; `draining`, `kept` and `requested` are watched like any other answer. If
   * the termination is not observed in time the lease is left to lapse on its own, once the
   * executor's heartbeats stop, and the caller keeps the session's identity. True once
   * observed.
   */
  const terminateWorkspace = Effect.fn("SessionEngine.terminateWorkspace")(function* (
    sessionId: SessionId,
    workspace: WorkspaceRef,
    options?: { readonly discardUnsaved: boolean },
  ) {
    const workspaceId = SealantWorkspaceId.make(workspace.id);
    // Decided and sent under the executor's permit (cross-repo decision 18): no answer of it
    // is recorded between reading the evidence and the attestation reaching the platform.
    // Marked for as long as the permit is held across the platform's answer: a checkpoint
    // asks nothing of an executor being stopped (`flushLeaseHolder`).
    const { sent, answer } = yield* Effect.acquireUseRelease(
      Effect.sync(() => terminating.set(workspaceId, (terminating.get(workspaceId) ?? 0) + 1)),
      () =>
        withEvidenceLock(
          workspaceId,
          Effect.gen(function* () {
            const decided = yield* stopOptionsFor(sessionId, workspace, options);
            return { sent: decided, answer: yield* sealant.stopWorkspace(workspace.id, decided) };
          }),
        ),
      () =>
        Effect.sync(() => {
          const left = (terminating.get(workspaceId) ?? 1) - 1;
          if (left > 0) terminating.set(workspaceId, left);
          else terminating.delete(workspaceId);
        }),
    );
    const stopState = answer.state;
    if (answer.completion !== null) {
      yield* Effect.logInfo(
        `session engine: capture mode · completion sent · ${answer.completion.outcome}`,
      ).pipe(
        Effect.annotateLogs({
          sessionId,
          workspaceId,
          detail: answer.completion.detail,
          completion: sent?.completion === undefined ? null : JSON.stringify(sent.completion),
        }),
      );
    }
    // sealant keeps the executor for recovery: its disk holds work sealant cannot confirm saved.
    // Nothing ended; the drain reads `not saved · executor kept for recovery`.
    if (answer.retained !== null) {
      // A recovery boot flushes over capture.sock and dials nothing else: its session.sock
      // goes, and any tunnel through it closes.
      yield* bindExecutorScope(workspace, "recover");
      yield* Effect.logWarning(
        "session engine: capture mode · the platform keeps the executor for recovery",
      ).pipe(
        Effect.annotateLogs({
          sessionId,
          workspaceId,
          reason: answer.retained.reason,
          recoverable: answer.retained.recoverable,
        }),
      );
      return { ended: false, retained: answer.retained, saved: null } as const;
    }
    // The seal sealant accepted for this very stop: the executor was saved, as sealed.
    const attested = sent?.completion;
    const saved =
      answer.completion?.outcome === "accepted" &&
      attested !== undefined &&
      attested.sealedAt !== undefined
        ? { at: new Date(attested.sealedAt), n: attested.captureN }
        : null;
    const confirmed = stopState === "stopped" || (yield* awaitTerminated(workspaceId));
    yield* reapWorkspaceProcesses(workspaceId);
    const session = yield* sessions.byId(sessionId);
    // Ended with nothing attested on the stop (a launch whose worker died before `ready`:
    // the stop found no seal, and the platform's recovery boot sealed while it ended the
    // executor): the executor's own seal, standing, is the same fact. Read while the lease
    // still names the executor, so a session reads `… · saved at … · capture n` instead of
    // its launch's words alone (e2e run 9, RD).
    const sealedMeanwhile =
      saved === null && confirmed && options?.discardUnsaved !== true
        ? yield* executorSealOf(session, workspaceId)
        : null;
    if (confirmed) {
      // Only an end the platform confirmed takes the executor's channel and its token: one
      // it has not observed end may still ship, or be booted again to (e2e run 5).
      yield* socketHost.stop(sessionId);
      yield* unbindExecutorScope(workspace);
      yield* revokeExecutorTokens(sessionId, workspaceId);
      yield* releaseLeaseOfWorkspace(session, workspaceId);
    } else {
      yield* Effect.logWarning(
        `session engine: workspace stop asked · ${stopState} · termination not observed yet · the lease lapses on its own`,
      ).pipe(Effect.annotateLogs({ sessionId, workspaceId, stopState }));
    }
    return {
      ended: confirmed,
      retained: null,
      saved:
        saved ??
        (sealedMeanwhile === null ? null : { at: sealedMeanwhile.sealedAt, n: sealedMeanwhile.n }),
    } as const;
  });

  /**
   * A `stopping` session whose drain has ended settles now (`SessionsRepo.settle`): its
   * workspace's termination was observed, or something reopened it (the fold reads `idle`).
   */
  const settleIfStopping = Effect.fnUntraced(function* (sessionId: SessionId) {
    const session = yield* sessions
      .byId(sessionId)
      .pipe(Effect.catchTag("SessionNotFoundError", () => Effect.succeed(null)));
    if (session === null || session.status !== "stopping" || session.captureDrain !== null) {
      return;
    }
    yield* reconcileSession(sessionId, { sweep: false }).pipe(
      Effect.catchTag("SessionNotFoundError", () => Effect.void),
    );
  });

  /**
   * The drain is over (saved and terminated, gone, in use, or discarded): settle what it held.
   * A discard stays on the session: `stopped · unsaved work discarded by … at …`.
   */
  const endDrain = Effect.fnUntraced(function* (
    sessionId: SessionId,
    discarded?: { readonly at: Date; readonly by: string },
  ) {
    yield* sessions.endCaptureDrain(sessionId, discarded);
    yield* settleIfStopping(sessionId);
  });

  /** The platform ended it already: nothing to save or stop; tidy up behind it. */
  const tidyAfterGone = Effect.fnUntraced(function* (
    sessionId: SessionId,
    workspaceId: SealantWorkspaceId,
  ) {
    yield* reapWorkspaceProcesses(workspaceId);
    yield* socketHost.stop(sessionId);
    yield* revokeExecutorTokens(sessionId, workspaceId);
    const session = yield* sessions.byId(sessionId);
    yield* releaseLeaseOfWorkspace(session, workspaceId);
    if (session.captureDrain !== null) yield* sessions.endCaptureDrain(sessionId);
    yield* settleIfStopping(sessionId);
  });

  /**
   * A drain's look at a claimed standby whose re-plan never took (SLNT-1053), before it asks
   * a final flush that cannot save: such a standby captures only under its placeholder, whose
   * every upload Mend's capture route refuses (`standbyApiFor`), and on the box its final
   * flush never answered and the drain kept it for good. It holds nothing of any session when
   * all of these hold, each read with the drain's intent already durable, so a join that looks
   * after it stays out (`leaseHolderWorkspace`) and one that looked before is seen here:
   * - the executor is a claimed standby (`standbyPlaceholderOf`);
   * - Mend never started a process in it, live or ended, and nothing holds it now
   *   (`workspaceInUse`): a launch starts nothing in a standby before its re-plan answers
   *   (e2e9 F-B), so only a join could have;
   * - its own status names its placeholder (`readClaimedStandby`): the re-plan never took.
   * Then it is discarded, as an unclaimed standby is, and the drain reads `terminated` once
   * the end is observed. Null: not such a standby, or one Mend could not read, and the drain
   * goes on as before.
   */
  const discardStandbyNeverClaimed = Effect.fnUntraced(function* (
    session: Session,
    workspace: WorkspaceRef,
    reason: CaptureDrainReason,
  ) {
    const workspaceId = SealantWorkspaceId.make(workspace.id);
    const placeholder = yield* standbyPlaceholderOf(session, workspaceId);
    if (placeholder === null) return null;
    if (yield* processes.existsForWorkspace(workspaceId)) return null;
    if ((yield* workspaceInUse(workspaceId)) > 0) return null;
    const identity = yield* readClaimedStandby(session, workspace, placeholder, null);
    if (identity !== "standby") return null;
    const annotations = { sessionId: session.id, workspaceId, reason };
    yield* Effect.logInfo(
      "session engine: capture drain · the claimed standby never took this session's worktree and nothing ran in it · discarding it",
    ).pipe(Effect.annotateLogs({ ...annotations, epoch: placeholder.epoch }));
    // What a Stop put off has no capture of this executor's to read: none was registered.
    yield* runDeferred(workspaceId, "refused", null, true);
    const terminated = yield* terminateWorkspace(session.id, workspace, {
      discardUnsaved: true,
    });
    if (!terminated.ended) {
      yield* recordKept(
        session.id,
        workspaceId,
        terminated.retained?.reason ??
          "the claimed standby's discard is asked · its end is not observed yet",
        terminated.retained !== null,
      );
      return "kept" as const;
    }
    yield* Effect.logInfo(
      "session engine: capture drain · the claimed standby ended · nothing of the session was on it",
    ).pipe(Effect.annotateLogs(annotations));
    yield* endDrain(session.id);
    // A launch that gave up on it before this rule settled with words of a standby that
    // may hold work: they now say what it was.
    const settled = yield* sessions
      .byId(session.id)
      .pipe(Effect.catchTag("SessionNotFoundError", () => Effect.succeed(null)));
    if (
      settled !== null &&
      settled.settledAt !== null &&
      settled.status === "failed" &&
      settled.summary !== null &&
      CLAIMED_STANDBY_WORDS.some((words) => settled.summary?.includes(words) === true)
    ) {
      yield* sessions.restate(session.id, "failed", CLAIMED_STANDBY_ENDED);
    }
    yield* removeIfRequested(session.id);
    return "terminated" as const;
  });

  /**
   * One pass of a drain: its outcome, or null while the executor is still flushing and the
   * drain asks again after `drainPolicy.pollInterval`.
   */
  const drainPass = Effect.fnUntraced(function* (
    session: Session,
    workspaceId: SealantWorkspaceId,
    reason: CaptureDrainReason,
    force: boolean,
    state: DrainState,
  ) {
    const sessionId = session.id;
    if (discards.has(workspaceId)) return "discarded" as const;
    const lookup = yield* lookupWorkspace(workspaceId);
    if (lookup.kind === "gone") {
      if (state.begun) {
        yield* Effect.logWarning(
          "session engine: capture drain · the workspace went while draining",
        ).pipe(
          Effect.annotateLogs({
            sessionId,
            workspaceId,
            reason,
            status: lookup.status,
            pending: state.previous?.pending ?? null,
          }),
        );
      }
      // Ended without Mend: how it ended, as observed (read while its lease still names
      // it), is what a settled session reads.
      const current = yield* sessions
        .byId(sessionId)
        .pipe(Effect.catchTag("SessionNotFoundError", () => Effect.succeed(null)));
      const end =
        current !== null && current.sealantWorkspaceId === workspaceId
          ? yield* executorEndOfSession(current, workspaceId)
          : null;
      // What the Stop put off runs before the lease goes with the tidy, on the drain's
      // last reading of the executor: a FINAL that registered the head before it went
      // leaves a readable head (`flushed`, the harvest reads it); none leaves an unflushed
      // checkpoint and no harvest (`refused`). There is no later round: every piece is
      // waited for.
      yield* runDeferred(
        workspaceId,
        deferredEvidence.get(workspaceId) ?? lastReadings.get(workspaceId) ?? "refused",
        null,
        true,
      );
      yield* tidyAfterGone(sessionId, workspaceId);
      if (end !== null && current !== null) {
        const confirmed = yield* confirmedExecutorEnd(current, end);
        yield* restateSettled(sessionId, {
          outcome: confirmed.outcome,
          words: confirmed.summary,
        });
        if (endedOutsideMend.delete(workspaceId) && confirmed.outcome === "stopped") {
          yield* sayEndedOutsideMend(sessionId, confirmed.summary);
        }
      }
      yield* removeIfRequested(sessionId);
      return "gone" as const;
    }
    if (!state.begun) {
      state.begun = true;
      // Durable first, then the in-use look: a join reads the intent and stays out
      // (`leaseHolderWorkspace`), and whatever started before it is seen here.
      yield* sessions.beginCaptureDrain(sessionId, reason, new Date(state.progressAtMs));
      // With the intent durable, a next round is owed: from here the drain holds what the
      // Stop put off (a round that saves runs it before the executor goes; a kept round
      // leaves it for the next), and nothing holds it without an intent to come back.
      queueHeld.add(workspaceId);
      // An executor already sent a final flush ended whatever ran in it and admits nothing
      // new: whatever reads live there is stale, and the drain goes on.
      const ending = yield* workspaceFinalFlushed(session.worktreeId, workspaceId);
      if (!force && !ending && lookup.kind === "found") {
        const inUse = yield* workspaceInUse(workspaceId);
        if (inUse > 0) {
          // Not flushed at all: what the Stop put off flushes for itself, as it did
          // (`none`), detached, and before the intent goes, so a request that gives up here
          // leaves nothing queued without a consumer (Astra reviews, 2026-10-03).
          yield* runDeferredDetached(workspaceId, "none");
          yield* endDrain(sessionId);
          yield* Effect.logInfo(
            "session engine: capture drain · the workspace is in use · nothing stopped",
          ).pipe(Effect.annotateLogs({ sessionId, workspaceId, leases: inUse }));
          return "in-use" as const;
        }
      }
    }
    // Ended on its runtime and kept by the platform (e2e run 5): no daemon answers a final
    // flush. sealant's own stop says what it is — ended, or retained for recovery — and only
    // an end it confirms releases the lease and the executor's token; kept, both stay for
    // the recovery boot, and the drain reads `not saved · executor kept for recovery`.
    if (lookup.kind === "kept") {
      // sealant's stop below may confirm an end and release the lease: what the Stop put off
      // runs first, on whatever the drain last read of the executor.
      if (
        !(yield* runDeferred(
          workspaceId,
          deferredEvidence.get(workspaceId) ?? lastReadings.get(workspaceId) ?? "refused",
          drainPolicy.deferredWorkLimit,
          true,
        ))
      ) {
        yield* recordKept(
          sessionId,
          workspaceId,
          "the stop's checkpoint or harvest has not finished",
          false,
        );
        return "kept" as const;
      }
      const terminated = yield* terminateWorkspace(sessionId, lookup.workspace);
      if (terminated.ended) {
        yield* endDrain(sessionId);
        // sealant ended it on the seal Mend attested and it accepted: saved (e2e run 6).
        if (terminated.saved !== null) {
          yield* restateSettled(sessionId, {
            outcome: "stopped",
            words: executorSavedWords(terminated.saved),
          });
          if (endedOutsideMend.delete(workspaceId)) {
            yield* sayEndedOutsideMend(
              sessionId,
              `stopped outside Mend · ${executorSavedWords(terminated.saved)}`,
            );
          }
        }
        yield* removeIfRequested(sessionId);
        return "gone" as const;
      }
      yield* recordKept(
        sessionId,
        workspaceId,
        terminated.retained?.reason ?? `the platform reports it ${lookup.status}`,
      );
      return "kept" as const;
    }
    // A runtime that is not ready yet (a launch still starting, or one whose worker died
    // after it started — sealant adopts it as retained once its launch lease lapses) has no
    // daemon to flush: kept for now, looked at again on the kept drain's backoff, never
    // asked every poll.
    if (capture !== null && lookup.kind === "found" && lookup.status !== "ready") {
      yield* recordKept(sessionId, workspaceId, `executor not ready · ${lookup.status}`, false);
      return "kept" as const;
    }
    // A claimed standby whose re-plan never took is discarded, never flushed: its final
    // flush cannot save (SLNT-1053). Looked at once per drain; the reaper taking a kept
    // drain up again looks again.
    if (capture !== null && lookup.kind === "found" && !state.standbyLooked) {
      state.standbyLooked = true;
      const discarded = yield* discardStandbyNeverClaimed(session, lookup.workspace, reason);
      if (discarded !== null) return discarded;
    }
    // Recorded before it is sent: from here on this executor is ending, whatever the
    // answer, and nothing is started in it again.
    if (lookup.kind === "found") yield* sessions.markFinalFlush(sessionId, workspaceId);
    // A FINAL answered a moment ago (the harvest right before this drain) stands for this
    // round's when it did not complete: one FINAL per kept round, not two. A completed one
    // is asked again — complete means current (cross-repo decision 7): the disk may have
    // changed since, and sealantd says so (`changed`) only when asked.
    const recent: { readonly reading: CaptureReading; readonly atMs: number } | undefined =
      state.previous === null ? recentFinals.get(workspaceId) : undefined;
    const reused: CaptureReading | null =
      recent !== undefined &&
      clock.currentTimeMillisUnsafe() - recent.atMs <= FINAL_ANSWER_REUSE_MS &&
      !captureSaved(recent.reading)
        ? recent.reading
        : null;
    if (reused !== null) recentFinals.delete(workspaceId);
    const askedAs = reused !== null ? 0 : nextAsk();
    const reading: CaptureReading | null =
      lookup.kind !== "found"
        ? null
        : reused !== null
          ? reused
          : yield* observeCaptureFlush(
              session,
              lookup.workspace,
              `drain · ${reason}`,
              drainPolicy.flushTimeout,
              "final",
            ).pipe(
              // The drain's own answer stands for nobody's later round: every kept round
              // asks (the harvest it once stood beside is put off until it, decision 50).
              Effect.tap(() => Effect.sync(() => recentFinals.delete(workspaceId))),
            );
    const nowMs = clock.currentTimeMillisUnsafe();
    const receivedAt = new Date(reused !== null && recent !== undefined ? recent.atMs : nowMs);
    // A completed answer is what the executor said; saved is the one decision a seal and an
    // end are read by (cross-repo decision 31, review 2026-09-28 (10) #7): the executor's
    // kept evidence, bound to this executor and its epoch, with every answer asked of it
    // published and a save made after every unsaved answer it keeps — a delayed complete
    // never reads saved over a failure the executor answered after it, or one nothing
    // orders against it. Read from the session as it is now, confirmed against the
    // evidence version it was read at.
    const readDirectEnd = Effect.gen(function* () {
      const current = yield* sessions
        .byId(sessionId)
        .pipe(Effect.catchTag("SessionNotFoundError", () => Effect.succeed(session)));
      return yield* confirmedExecutorEnd(
        current,
        yield* executorEndOfSession(current, workspaceId),
      );
    });
    let directEnd =
      reading !== null && captureSaved(reading) && lookup.kind === "found"
        ? yield* readDirectEnd
        : null;
    // An answer asked of this executor before the final flush, and not published yet, leaves
    // its end undecided (cross-repo decision 18): typically a status read a client's view
    // asked just before the Stop, which the executor answered while the final flush ran and
    // which arrives after it. Its answer is waited for and the end read again; asking for
    // another final flush instead cost a Stop on the box 5.1 s (2026-10-05).
    if (
      directEnd !== null &&
      directEnd.outcome !== "stopped" &&
      directEnd.evidence?.settled === false
    ) {
      yield* Effect.logInfo(
        "session engine: capture drain · the final flush answered complete · an answer asked before it is still on its way · waiting for it",
      ).pipe(Effect.annotateLogs({ sessionId, workspaceId, reason }));
      if (yield* awaitEvidenceSettled(workspaceId, EVIDENCE_SETTLE_WAIT)) {
        directEnd = yield* readDirectEnd;
      }
    }
    if (directEnd !== null && directEnd.outcome !== "stopped") {
      yield* Effect.logWarning(
        "session engine: capture drain · the final flush answered complete, but the executor's evidence does not read saved · not saved yet",
      ).pipe(
        Effect.annotateLogs({
          sessionId,
          workspaceId,
          reason,
          headN: reading?.headN ?? null,
          // The executor's end in its own words names how it ended; a Stop made in Mend
          // never reads `stopped outside Mend`.
          evidence: endedOutsideMend.has(workspaceId)
            ? directEnd.summary
            : directEnd.summary.replace(/^stopped outside Mend · /, ""),
        }),
      );
    }
    const answered = captureDrainStep({
      previous: state.previous,
      reading,
      progressAtMs: state.progressAtMs,
      nowMs,
      stallSeconds: drainPolicy.stallSeconds,
      evidenceSaved: directEnd !== null && directEnd.outcome === "stopped",
    });
    // The store's sealed record of this executor's completed final flush stands for an
    // answer that was lost on the way (a relay that closed, a timeout, an SDK that drops
    // the `complete` field): it is the same fact, made durable by the register. Never for
    // an answer received that says otherwise (cross-repo decision 10, review 2026-09-28 (4)
    // #1): an incomplete, changed, unreadable or pending answer is newer evidence than any
    // seal, and a lost answer and a received failure are different facts.
    const answerLost =
      reading === null || (reading.complete === null && captureUnsavedWordsOf(reading) === null);
    const sealed =
      answered.kind !== "saved" &&
      lookup.kind === "found" &&
      answerLost &&
      (yield* executorSealOf(session, workspaceId)) !== null;
    const step: CaptureDrainStep = sealed ? { kind: "saved" } : answered;
    // What saved it: the executor's own completed final flush, or the seal standing for a
    // lost answer.
    const savedBy =
      answered.kind === "saved"
        ? { at: new Date(nowMs), n: reading?.headN ?? null }
        : sealed
          ? yield* executorSealOf(session, workspaceId).pipe(
              Effect.map((seal) => (seal === null ? null : { at: seal.sealedAt, n: seal.n })),
            )
          : null;
    if (reading !== null) {
      state.previous = reading;
      lastReadings.set(workspaceId, reading);
      lastReadingAsks.set(workspaceId, { ask: askedAs, at: receivedAt });
      if (harvestReadyOf(reading) === true) deferredEvidence.set(workspaceId, reading);
    }
    if (step.kind === "saved" && lookup.kind === "found") {
      yield* Effect.logInfo("session engine: capture drain · saved · terminating").pipe(
        Effect.annotateLogs({ sessionId, workspaceId, reason }),
      );
      // What the end put off reads the final head now, before the executor goes and its
      // lease with it: a checkpoint and a harvest read the store, never the workspace, but
      // a successor launched after the release could register a newer head under them
      // (Astra review, 2026-10-03). Saved on the store's seal with no answer from the
      // executor: the head is sealed.
      const word: DrainWord = reading ?? "sealed";
      drainSaved.set(workspaceId, {
        word,
        captureN: reading?.headN ?? savedBy?.n ?? null,
        at: reading === null ? (savedBy?.at ?? receivedAt) : receivedAt,
      });
      if (harvestReadyOf(word) === true) deferredEvidence.set(workspaceId, word);
      if (!(yield* runDeferred(workspaceId, word, drainPolicy.deferredWorkLimit, true))) {
        // A piece ran past its limit (a writer lock held, a store not answering): it runs
        // on, the executor stays, saved, and the next round waits for it and runs what is
        // left after its FINAL (which snaps nothing). Nothing a Stop asked for is dropped,
        // and no lease goes under it.
        yield* recordKept(
          sessionId,
          workspaceId,
          "saved · the stop's checkpoint or harvest has not finished",
          false,
        );
        return "kept" as const;
      }
      const terminated = yield* terminateWorkspace(sessionId, lookup.workspace);
      if (terminated.retained !== null) {
        // Mend read it saved; the platform does not confirm it and keeps the executor for
        // recovery. That is its word to keep: the drain stays, kept, and asks again.
        yield* recordKept(sessionId, workspaceId, terminated.retained.reason);
        return "kept" as const;
      }
      const ended = terminated.ended;
      // Saved, but its end not observed: the session stays `stopping` and the row stays
      // until it is (the reaper looks again), so nothing the executor registers under goes
      // early and nothing reads settled while its container may still run.
      if (ended) {
        yield* endDrain(sessionId);
        if (savedBy !== null) {
          yield* restateSettled(sessionId, {
            outcome: "stopped",
            words: executorSavedWords(savedBy),
          });
          if (endedOutsideMend.delete(workspaceId)) {
            yield* sayEndedOutsideMend(
              sessionId,
              `stopped outside Mend · ${executorSavedWords(savedBy)}`,
            );
          }
        }
        yield* removeIfRequested(sessionId);
      } else {
        yield* sessions.endCaptureDrain(sessionId);
      }
      // Only an observed end is `terminated`; a stop the platform took and has not been seen
      // to finish is said as such (review 2026-09-28 (19) #2).
      return ended ? ("terminated" as const) : ("stop-requested" as const);
    }
    if (step.kind !== "saved" && step.progressAtMs !== state.progressAtMs) {
      state.progressAtMs = step.progressAtMs;
      yield* sessions.recordCaptureDrainProgress(sessionId, new Date(state.progressAtMs));
    }
    if (step.kind === "not-saved") {
      const first = yield* sessions.markCaptureNotSaved(sessionId, new Date(nowMs));
      if (first) {
        yield* Effect.logWarning("session engine: capture drain · not saved · workspace kept").pipe(
          Effect.annotateLogs({
            sessionId,
            workspaceId,
            reason,
            pending: state.previous?.pending ?? null,
            pendingBytes: state.previous?.pendingBytes ?? null,
            refused: state.previous?.refused ?? null,
            fenced: state.previous?.fenced ?? null,
            stallSeconds: drainPolicy.stallSeconds,
          }),
        );
      }
      return "kept" as const;
    }
    return null;
  });

  /**
   * Drain `workspaceId`'s executor, pass after pass, until it is saved and terminated, kept, or
   * gone. Its span (`mend.session.run_drain`) covers the passes of its first five minutes, the
   * whole drain of a session that saves; a drain that stalls runs its later passes as traces of
   * their own, linked to it, so no span waits out the stall (SLNT-1404).
   */
  const runDrain = Effect.fnUntraced(function* (
    sessionId: SessionId,
    workspaceId: SealantWorkspaceId,
    reason: CaptureDrainReason,
    force: boolean,
  ) {
    const attributes = { "mend.session_id": sessionId, "sealant.workspace_id": workspaceId };
    const span = yield* Effect.makeSpan("SessionEngine.runDrain", { attributes });
    const startedAtMs = clock.currentTimeMillisUnsafe();
    let spanOpen = true;
    const endSpan = (exit: Exit.Exit<unknown, unknown>) =>
      Effect.sync(() => {
        if (!spanOpen) return;
        spanOpen = false;
        span.end(clock.currentTimeNanosUnsafe(), exit);
      });
    return yield* Effect.gen(function* () {
      const session = yield* sessions.byId(sessionId).pipe(Effect.withParentSpan(span));
      const state: DrainState = {
        previous: null,
        progressAtMs: clock.currentTimeMillisUnsafe(),
        begun: false,
        standbyLooked: false,
      };
      while (true) {
        if (spanOpen && clock.currentTimeMillisUnsafe() - startedAtMs >= DRAIN_SPAN_BUDGET_MS) {
          span.attribute("mend.drain.continued_in_own_traces", true);
          yield* endSpan(Exit.void);
        }
        const outcome = yield* drainPass(session, workspaceId, reason, force, state).pipe(
          spanOpen
            ? Effect.withParentSpan(span)
            : inOwnTrace("mend.session.recheck_drain", { origin: span, attributes }),
        );
        if (outcome !== null) return outcome;
        yield* Effect.sleep(drainPolicy.pollInterval);
      }
    }).pipe(Effect.onExit((exit) => endSpan(exit)));
  });

  /**
   * Drain `workspaceId`'s executor, then terminate it — the only way Mend lets compute that
   * holds a session go (docs/adr/0002, "Stop drains, then terminates"). One drain per
   * workspace at a time; a second ask (a relaunch behind a stop) waits for the first and
   * reads its outcome. Never fails: an error keeps the workspace and the durable intent.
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
            Effect.catchCause((cause) =>
              // A shutdown is not an outcome: whoever waits on this drain (a relaunch) is
              // interrupted with it, and its durable intent stays for the next start.
              Cause.hasInterruptsOnly(cause)
                ? Effect.interrupt
                : Effect.logWarning("session engine: capture drain failed · workspace kept").pipe(
                    Effect.annotateLogs({
                      sessionId,
                      workspaceId,
                      reason,
                      cause: String(cause),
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

  const settleSession = Effect.fnUntraced(function* (
    sessionId: SessionId,
    outcome: SessionOutcome,
    summary: string | null,
  ) {
    yield* sessions.settle(sessionId, outcome, summary);
    yield* endWaitingOfSettled(sessionId, outcome);
    yield* settleRunsOfSettled(sessionId);
    yield* screenProcess.stop(sessionId, "session-stopped").pipe(owned(sessionId));
    yield* betweenLaunches(sessionId, releaseDisplayIfEnded(sessionId));
  });

  /**
   * A session that ended gives its display back (ADR 0020, "One display per session"): it
   * reads settled, and no agent of it still runs with the display in its env (one the fold
   * will reopen the session over). Only between the session's launches (review 2 of
   * mend#1209): a resume reserves the display and opens its process with it, so a release
   * decided before it and landing after would free a display the resumed session runs on.
   */
  const releaseDisplayIfEnded = Effect.fnUntraced(function* (sessionId: SessionId) {
    const screen = yield* screens.ofSession(sessionId);
    if (screen === null) return;
    const session = yield* sessions
      .byId(sessionId)
      .pipe(Effect.catchTag("SessionNotFoundError", () => Effect.succeed(null)));
    if (session !== null && session.settledAt === null) return;
    if ((yield* processes.listForSession(sessionId)).some(isLiveAgentProcess)) return;
    yield* screenProcess.release(sessionId, screen.id).pipe(owned(sessionId));
  });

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
        return yield* drainThenTerminate(sessionId, workspaceId, options?.reason ?? "stop", force);
      }
      const lookup = yield* lookupWorkspace(workspaceId);
      if (lookup.kind === "found") yield* sealant.stopWorkspace(lookup.workspace.id);
      else if (lookup.kind === "unknown") {
        // Not answered for: nothing is known to be gone, so nothing is tidied or removed.
        // Read first, as before: a stop is asked only of a workspace sealant answers for.
        yield* sealant
          .workspaceStatus(workspaceId)
          .pipe(Effect.andThen(sealant.stopWorkspace(workspaceId)));
      }
      // The container is gone; no row for it can still be live, and the
      // in-workspace socket has nobody left to serve.
      yield* reapWorkspaceProcesses(workspaceId);
      yield* socketHost.stop(sessionId);
      yield* channelTokens
        .revoke(sessionId)
        .pipe(Effect.ignore({ log: "Debug", message: "session engine: revoke failed; skipped" }));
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
        if (process.sessionId === sessionId && AGENT_PROCESS_KINDS.has(process.kind) && !refused) {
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
      if (session.settledAt !== null) yield* sessions.reopen(sessionId, "running");
      // From what this read, or from the `running` the reopen just wrote.
      if (session.status !== "waiting" || session.settledAt !== null)
        yield* sessions.setStatus(
          sessionId,
          "waiting",
          session.settledAt === null ? [session.status] : ["running"],
        );
      return liveness;
    }
    if (liveness === "running") {
      if (session.settledAt !== null) yield* sessions.reopen(sessionId, "running");
      else if (session.status !== "running")
        yield* sessions.setStatus(sessionId, "running", [session.status]);
      return liveness;
    }
    if (liveness === "idle") {
      if (session.settledAt !== null) yield* sessions.reopen(sessionId, "idle");
      else if (session.status !== "idle")
        yield* sessions.setStatus(sessionId, "idle", [session.status]);
      return liveness;
    }
    if (session.settledAt === null) {
      // A run supervised without a process row of its own (attachRun) is live work.
      const activeRun = yield* sessionRuns.activeForSession(sessionId);
      const orphanRunLive =
        activeRun !== null &&
        !rows.some((process) => process.sealantRunId === activeRun.sealantRunId);
      // A session that never reached a process is a launch in flight, not settled work; so is
      // a lost create's launch whose executor's end is not observed yet (the reaper settles
      // it once the executor is gone).
      const launchInFlight =
        (session.status === "starting" ||
          (session.status === "stopping" && session.summary === LAUNCH_STOP_UNOBSERVED_SUMMARY)) &&
        !rows.some((process) => isAgentProcessKind(process.kind));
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

  /**
   * Record an agent process's end: the row, its run, and the session fold — synchronously,
   * so a caller's next read sees the new status. The slow tail is `finishAgentProcess`.
   */
  const endAgentProcess = (
    agentProcess: SessionProcess,
    end: AgentEnd,
    authority: EndAuthority,
  ): Effect.Effect<EndRecording, SessionNotFoundError> =>
    Effect.suspend(() => {
      const record = recordAgentEnd(agentProcess, end).pipe(
        Effect.map((recorded): EndRecording => (recorded ? "recorded" : "already-ended")),
      );
      switch (endOwnership.grant(agentProcess.id, authority)) {
        case "granted":
          return record;
        case "refused":
          return Effect.succeed<EndRecording>("held");
        case "unowned":
          return authority.kind === "stop"
            ? endOwnership
                .observe(agentProcess.id, () => record)
                .pipe(
                  Effect.map(
                    (observed): EndRecording =>
                      observed.kind === "observed" ? observed.value : "held",
                  ),
                )
            : Effect.succeed<EndRecording>("held");
      }
    });

  const observeAgentEnd = <E, R>(
    agentProcess: SessionProcess,
    end: AgentEnd,
    after: (recording: EndRecording) => Effect.Effect<void, E, R>,
    {
      letGo = Effect.void,
      whenContinued = "wait",
    }: {
      readonly letGo?: Effect.Effect<void>;
      /** `skip`: an observation the next pass makes again (`observeExternalAgents`). */
      readonly whenContinued?: "wait" | "skip";
    } = {},
  ): Effect.Effect<EndRecording, E | SessionNotFoundError, R> =>
    Effect.gen(function* () {
      let waited = false;
      for (;;) {
        const observed = yield* endOwnership.observe(agentProcess.id, (holder) =>
          Effect.gen(function* () {
            if (waited && (yield* processes.byId(agentProcess.id))?.exitedAt !== null) {
              return "already-ended" satisfies EndRecording;
            }
            yield* letGo;
            const recording = yield* endAgentProcess(agentProcess, end, holder);
            yield* after(recording);
            return recording;
          }),
        );
        if (observed.kind === "observed") return observed.value;
        if (observed.by === "observer") {
          yield* letGo;
          return "held" satisfies EndRecording;
        }
        if (whenContinued === "skip") return "held" satisfies EndRecording;
        waited = true;
        yield* endOwnership.released(agentProcess.id);
      }
    });

  const finishIfRecorded =
    (agentProcess: SessionProcess, trigger: CheckpointTrigger | null, sweep = true) =>
    (recording: EndRecording) =>
      recording === "recorded" ? finishAgentProcess(agentProcess, trigger, sweep) : Effect.void;

  const recordAgentEnd = Effect.fn("SessionEngine.endAgentProcess")(function* (
    agentProcess: SessionProcess,
    reported: AgentEnd,
  ) {
    const current = yield* processes.byId(agentProcess.id);
    if (current === null || current.exitedAt !== null) return false;
    const sessionId = agentProcess.sessionId;
    // An agent that ended on its own may have been stopped by the kernel at its workspace's
    // memory limit (SLNT-1233): the session says so instead of an exit code, and a
    // conversation says it under the turn the agent was on.
    const memory =
      reported.how === "exited"
        ? yield* memoryLimitHitOf(
            agentProcess,
            reported.exitCode === null || reported.exitCode >= 128 ? "agent" : "process",
          )
        : null;
    const end: AgentEnd =
      memory === null
        ? reported
        : { ...reported, outcome: "failed", summary: memoryLimitWords(memory) };
    if (memory !== null && agentProcess.kind === "agent-protocol") {
      yield* sayMemoryOnLastTurn(agentProcess, memory);
    }
    // An agent that ended before it drew is not starting any more.
    if (current.firstOutputAt === null) {
      yield* clearAgentStartingWords(sessionId).pipe(
        Effect.ignore({
          log: "Debug",
          message: "session engine: clear agent starting words failed; skipped",
        }),
      );
    }
    // The harness is gone and its executor does not answer: the row says so at once, and a
    // session with nothing else live reads `stopping` while Mend finds out how the executor
    // ended — never `running`, or a finished turn's `idle`, for a harness that is not there.
    let exitedEarly = false;
    const harnessGone = Effect.gen(function* () {
      yield* markProcessExited(agentProcess.id, end.how, end.exitCode);
      exitedEarly = true;
      const session = yield* sessions.byId(sessionId);
      const rows = yield* processes.listForSession(sessionId);
      if (
        session.settledAt === null &&
        (session.status === "running" ||
          session.status === "waiting" ||
          session.status === "idle") &&
        foldSessionLiveness(rows) === "settled" &&
        !endOwnership.pinsLiveness(agentProcess.id)
      ) {
        yield* sessions.setStatus(sessionId, "stopping", [session.status]);
      }
    });
    // Capture mode: an agent that "exited" because its executor went away did not complete
    // anything — it lost whatever the executor had not shipped, unless the executor's own
    // final flush saved it. Say which. One that exited because Mend is ending its executor
    // was stopped.
    const verdict =
      end.how === "exited"
        ? yield* Effect.suspend(() => {
            investigatingEnds.add(sessionId);
            return executorLostOnEnd(agentProcess, harnessGone);
          }).pipe(Effect.ensuring(Effect.sync(() => investigatingEnds.delete(sessionId))))
        : null;
    // A saved end is confirmed against the evidence it was read from right before it is
    // committed (cross-repo decision 18).
    const lost =
      verdict?.kind === "ended"
        ? {
            ...verdict,
            ...(yield* confirmedExecutorEnd(yield* sessions.byId(sessionId), verdict)),
          }
        : null;
    const outcome: SessionOutcome =
      verdict === null
        ? end.outcome
        : verdict.kind === "ending"
          ? "stopped"
          : (lost?.outcome ?? verdict.outcome);
    const summary =
      verdict === null
        ? end.summary
        : verdict.kind === "ending"
          ? null
          : (lost?.summary ?? verdict.summary);
    if (!exitedEarly) yield* markProcessExited(agentProcess.id, end.how, end.exitCode);
    if (agentProcess.sealantRunId !== null) {
      yield* sessionRuns.settle(agentProcess.sealantRunId, outcome, summary);
    }
    yield* reconcileSession(agentProcess.sessionId, { sweep: false });
    if (lost !== null) {
      // The observed end is the session's: `stopped outside Mend · saved at …` when the
      // executor said its final flush completed, `failed · executor lost …` only when it went
      // without that word and without Mend ending it — the looks above yield to any drain.
      const settled = yield* sessions.byId(agentProcess.sessionId);
      if (settled.settledAt !== null && settled.status !== lost.outcome) {
        yield* sessions.setStatus(settled.id, lost.outcome, [settled.status]);
      }
      if (settled.settledAt !== null && settled.summary !== lost.summary) {
        yield* sessions.setSummary(settled.id, lost.summary);
      }
      yield* (
        lost.outcome === "failed"
          ? Effect.logWarning(`session engine: capture mode · ${lost.summary}`)
          : Effect.logInfo(`session engine: capture mode · ${lost.summary}`)
      ).pipe(
        Effect.annotateLogs({
          sessionId: agentProcess.sessionId,
          workspaceId: agentProcess.sealantWorkspaceId,
        }),
      );
    }
    return true;
  });

  /**
   * The tail of an agent process's end: flush and snapshot the worktree, harvest harness state
   * from that registered head while the workspace is still warm, then let the fold release the
   * workspace if nothing else holds it. `trigger` null skips the
   * snapshot (the caller took its own). `sweep` false keeps the workspace even when nothing
   * else leases it — the observed-agent path: quiet transcript writes are an inference, not
   * an exit, and reaping on them would kill an agent that is merely between turns.
   */
  const finishAgentProcess = (
    agentProcess: SessionProcess,
    trigger: CheckpointTrigger | null,
    sweep = true,
    /** A stop ends this agent and drains its workspace: nothing flushes before that final. */
    stopping = false,
  ) =>
    Effect.gen(function* () {
      const session = yield* sessions.byId(agentProcess.sessionId);
      const workspaceId = agentProcess.sealantWorkspaceId;
      const cursor = Effect.gen(function* () {
        const run =
          agentProcess.sealantRunId === null
            ? null
            : yield* sessionRuns.bySealantRunId(agentProcess.sealantRunId);
        return {
          sealantRunId: agentProcess.sealantRunId,
          sequence: run?.lastSeenSequence ?? 0n,
        };
      });
      // A stop, and nothing else holds the workspace: the sweep below drains it, and the
      // checkpoint and the harvest read that final flush's head instead of asking for flushes
      // of their own (decision 50). An agent that ended on its own keeps its own flushes: its
      // end is judged, and its executor looked at, before any drain.
      const atFinal =
        stopping &&
        sweep &&
        workspaceId !== null &&
        (yield* endsAtFinal(workspaceId)) &&
        deferToFinal(workspaceId, (reading) =>
          Effect.gen(function* () {
            if (trigger !== null) {
              yield* tryCheckpoint(session, trigger, yield* cursor, observedOf(reading));
              yield* refreshChangeHead(session).pipe(
                Effect.ignore({
                  log: "Warn",
                  message: "session engine: refresh change head failed; skipped",
                }),
              );
            }
            const captureReady =
              harvestReadyOf(reading) ??
              (yield* flushBeforeHarvest(session, workspaceId, "process-end harvest"));
            if (captureReady) yield* tryHarvest(agentProcess);
          }),
        );
      if (!atFinal) {
        if (trigger !== null) {
          // Capture checkpoints synchronously flush and register before deriving their
          // snapshot. Harvest must follow that barrier or it can read the previous chain
          // head forever.
          yield* tryCheckpoint(session, trigger, yield* cursor);
          yield* refreshChangeHead(session).pipe(
            Effect.ignore({
              log: "Warn",
              message: "session engine: refresh change head failed; skipped",
            }),
          );
        }
        const captureReady = yield* flushBeforeHarvest(session, workspaceId, "process-end harvest");
        if (captureReady) yield* tryHarvest(agentProcess);
      }
      // The workspace is still up: the last moment `gh` can run in it before the sweep below
      // may stop it (a pull request the agent opened itself is found here). Bounded, and
      // never in the way of the settle.
      yield* gitHooks
        .agentEnded({ sessionId: session.id, worktreeId: session.worktreeId })
        .pipe(
          Effect.timeout("20 seconds"),
          Effect.ignore({
            log: "Warn",
            message: "session engine: the landing worker's agent-end check failed",
          }),
        );
      yield* reconcileSession(agentProcess.sessionId, { sweep });
      if (workspaceId !== null && !queueHeld.has(workspaceId)) {
        yield* runDeferredDetached(workspaceId, "none");
      }
    }).pipe(Effect.catchTag("SessionNotFoundError", () => Effect.void));

  /**
   * Any process's observed end, by kind: an agent process settles its run and the session
   * fold; a shell or Service attempt releases its lease (and a Service closes its forward).
   * Exit code null = the platform reported none (0.13.1 drops it on a clean exit) — for an
   * agent that reads as `completed`, and an open-workbench shell's exit never judges the work.
   */
  const endProcess = (ended: SessionProcess, how: "exited" | "stopped", exitCode: number | null) =>
    isAgentProcessKind(ended.kind)
      ? observeAgentEnd(
          ended,
          {
            how,
            exitCode,
            outcome:
              ended.kind !== "agent-protocol" &&
              (ended.harness === "shell" || exitCode === null || exitCode === 0)
                ? "completed"
                : "failed",
            summary: exitCode === null ? null : `exited with code ${exitCode}`,
          },
          finishIfRecorded(ended, "turn-boundary"),
          {
            letGo:
              ended.kind === "agent-protocol"
                ? protocolHost
                    .detach(ended.id)
                    .pipe(Effect.andThen(conversations.cancelOpenForProcess(ended.id)))
                : ended.kind === "agent-pty"
                  ? conversations.settleTerminalTurns(ended.id)
                  : Effect.void,
          },
        ).pipe(
          Effect.asVoid,
          Effect.catchTag("SessionNotFoundError", () => Effect.void),
        )
      : ended.kind === "screen"
        ? markProcessExited(ended.id, how, exitCode).pipe(
            Effect.andThen(screenProcess.ended([ended], "process-exited")),
          )
        : endServiceAttempt(ended, how, exitCode).pipe(
            Effect.andThen(markProcessExited(ended.id, how, exitCode)),
            Effect.andThen(
              reconcileSession(ended.sessionId, { sweep: true }).pipe(
                Effect.catchTag("SessionNotFoundError", () => Effect.void),
              ),
            ),
          );

  /**
   * Every PTY-backed process has the same watcher, whatever its kind: poll the PTY until it
   * ends, record the observed exit, and let `endProcess` do what the kind requires — an
   * agent settles its run and the session fold, a shell or Service releases its lease. A
   * status error is blindness, not an exit — but a blind stretch checks the workspace
   * itself, because a reaped container will never answer for its PTYs again.
   */
  /**
   * Shells a person is closing (`stopShell`): killing what runs in one ends it with that command's
   * code, which the watcher may see before the close returns. Either way it was stopped, so it is
   * never listed as a shell that exited by itself (SLNT-1418).
   */
  const closingShells = new Set<SessionProcessId>();

  const endSeenProcess = (shellProcess: SessionProcess, exitCode: number | null) =>
    Effect.gen(function* () {
      yield* endOwnership.released(shellProcess.id);
      const current = yield* processes.byId(shellProcess.id);
      // Superseded (a restart repointed the row at a fresh PTY) or already ended: this
      // watcher's process is history, not news.
      if (
        current === null ||
        current.exitedAt !== null ||
        current.sealantSessionId !== shellProcess.sealantSessionId
      ) {
        return;
      }
      yield* endProcess(
        shellProcess,
        closingShells.has(shellProcess.id) ? "stopped" : "exited",
        exitCode,
      );
    });

  /**
   * Watch a process until it ends: a poll every two seconds for the process's whole life,
   * untraced (SLNT-1404). Its end, once seen, is a trace of its own, linked to the launch.
   */
  const watchProcess = (shellProcess: SessionProcess) => {
    const endSeen = (exitCode: number | null) =>
      endSeenProcess(shellProcess, exitCode).pipe(
        inOwnTrace("mend.session.record_process_end", {
          attributes: {
            "mend.session_id": shellProcess.sessionId,
            "mend.process_id": shellProcess.id,
          },
        }),
        traced,
      );
    return Effect.gen(function* () {
      // Rows without a PTY (adopted Services) have their own supervisor.
      const ptyId = shellProcess.sealantSessionId;
      if (ptyId === null) {
        return;
      }
      const workspaceId = shellProcess.sealantWorkspaceId;
      // The workspace and the PTY read once as the watcher starts: one sealant does not know
      // fails here, which the retry below hands over as its end. After that, a failed read is
      // blindness.
      yield* sealant.workspaceStatus(workspaceId);
      yield* sealant.sessionStatus(workspaceId, ptyId);
      let blindPolls = 0;
      for (;;) {
        yield* Effect.sleep("2 seconds");
        const status = yield* sealant
          .sessionStatus(workspaceId, ptyId)
          .pipe(Effect.catchTag("SealantPlatformError", () => Effect.succeed(null)));
        if (status === null) {
          blindPolls += 1;
          if (blindPolls % 30 === 0) {
            const workspaceStatus = yield* sealant
              .workspaceStatus(workspaceId)
              .pipe(Effect.catch(() => Effect.succeed(null)));
            if (
              workspaceStatus !== null &&
              workspaceStatus !== "queued" &&
              workspaceStatus !== "running" &&
              workspaceStatus !== "ready"
            ) {
              yield* endSeen(null);
              return;
            }
            yield* Effect.logWarning("session engine: process status unreachable").pipe(
              Effect.annotateLogs({
                processId: shellProcess.id,
                kind: shellProcess.kind,
                blindPolls,
              }),
            );
          }
          continue;
        }
        blindPolls = 0;
        if (status.status === "running" || status.status === "starting") continue;
        yield* endSeen(status.exitCode ?? null);
        return;
      }
    }).pipe(
      untraced,
      // A control-plane outage is blindness, not exit evidence. Retry until the platform
      // authoritatively says the workspace or PTY is gone.
      Effect.retry({
        while: (error) => error instanceof SealantPlatformError && !runIsGone(error),
        schedule: SUPERVISE_RETRY,
      }),
      Effect.catchTag("SealantPlatformError", (error) =>
        runIsGone(error)
          ? endSeen(null)
          : Effect.logWarning("session engine: process watcher stopped without exit evidence").pipe(
              Effect.annotateLogs({ processId: shellProcess.id, error: error.message }),
            ),
      ),
    );
  };

  /**
   * Ends an agent whose start broke after its process row was recorded (a refused bind, a protocol
   * host that did not come up): its PTY closed, then its end observed as `end`. A close the
   * platform would not make leaves the agent running, so its end is never recorded on the
   * strength of it: the session line says it could not be stopped (`notStopped`), as a Stop's
   * does, and a watcher records its end when it really comes. True when it ended here.
   */
  const endBrokenStart = <E, R>(
    agentProcess: SessionProcess,
    ptyId: string,
    end: AgentEnd,
    after: (recording: EndRecording) => Effect.Effect<void, E, R>,
    /** Runs once the close is observed, before the end is recorded. */
    closed: Effect.Effect<void> = Effect.void,
  ): Effect.Effect<boolean, E | SessionNotFoundError, R> =>
    Effect.gen(function* () {
      if (!(yield* closeProcessPty(agentProcess.sealantWorkspaceId, ptyId))) {
        yield* notStopped(agentProcess);
        yield* forkSealantBackground(watchProcess(agentProcess), scope);
        return false;
      }
      yield* closed;
      yield* observeAgentEnd(agentProcess, end, after);
      return true;
    });

  const stopShell = Effect.fn("SessionEngine.stopShell")(function* (processId: SessionProcessId) {
    const shell = yield* processes.byId(processId);
    if (shell === null || shell.kind !== "shell") {
      return yield* new ShellProcessNotFoundError({ processId });
    }
    if (shell.exitedAt !== null) return shell;
    if (shell.sealantSessionId === null) {
      return yield* new ShellProcessNotFoundError({ processId });
    }
    const ptyId = shell.sealantSessionId;
    // Until it is recorded stopped, an end the watcher sees is this close's doing.
    closingShells.add(processId);
    const closed = yield* Effect.gen(function* () {
      if (!(yield* closeProcessPty(shell.sealantWorkspaceId, ptyId))) return false;
      yield* markProcessExited(processId, "stopped", null);
      return true;
    }).pipe(Effect.ensuring(Effect.sync(() => closingShells.delete(processId))));
    if (!closed) {
      yield* notStopped(shell);
      return shell;
    }
    yield* reconcileSession(shell.sessionId, { sweep: true }).pipe(
      Effect.catchTag("SessionNotFoundError", () => Effect.void),
    );
    return (yield* processes.byId(processId)) ?? shell;
  });

  const screenProcess: ScreenProcess<
    SessionNotFoundError | SessionNotLiveError | SealantPlatformError | WorkspaceRetiringError
  > = makeScreenProcess({
    screens,
    processes,
    passwords: screenPasswords,
    locks: yield* makeKeyedLocks<SessionId>(),
    workspaceOf: (sessionId) =>
      Effect.gen(function* () {
        const session = yield* sessions.byId(sessionId);
        const workspace = yield* workspaceForSupportingProcess(session);
        const retired = yield* retirementRefusalFor(
          SealantWorkspaceId.make(workspace.id),
          session.ownerUserId,
        );
        if (retired !== null) {
          return yield* new WorkspaceRetiringError({ message: retired });
        }
        return { session, workspace };
      }),
    startAs: (session, workspace) =>
      startAsPerson(session, workspace, Effect.succeed(session.ownerUserId), "shell"),
    open: (workspace, argv, options) => sealant.openSession(workspace.id, argv, options),
    output: (workspaceId, sessionId) => sealant.sessionOutputStream(workspaceId, sessionId),
    exec: (row, argv) =>
      Effect.gen(function* () {
        const [person] =
          row.runsAs === null ? [] : yield* harnessLayouts.identitiesOf([row.runsAs]);
        if (person === undefined) {
          return yield* new LaunchRefusedError({
            reason: "no-one-to-run-as",
            message: "this process has no person to run as",
          });
        }
        const workspace = yield* sealant
          .workspaceStatus(row.sealantWorkspaceId)
          .pipe(Effect.as<WorkspaceRef>({ id: row.sealantWorkspaceId }));
        return yield* sealant.exec(workspace.id, argv, { user: processUserOf(person) });
      }),
    close: closeProcessPty,
    markExited: (row, how) => markProcessExited(row.id, how, null),
    notStopped,
    watch: (row) => Effect.asVoid(forkSealantBackground(watchProcess(row), scope)),
    fork: (effect) => Effect.asVoid(forkSealantBackground(effect, scope)),
  });

  /** A whole executor ended: clear refusals for the rows its bulk reap ends too. */
  const reapWorkspaceProcesses = Effect.fnUntraced(function* (workspaceId: SealantWorkspaceId) {
    // Its homes went with it: nothing of its people is kept (docs/adr/0016).
    layoutSteps.forgetExecutor(workspaceId);
    conversationSteps.forgetExecutor(workspaceId);
    const live = yield* processes.listLiveForWorkspace(workspaceId);
    yield* processes.reapLiveForWorkspace(workspaceId);
    yield* screenProcess.ended(live, "workspace-ended");
    if (closeFailed.size === 0 && !layoutSteps.personPossible()) return;
    // The executor ended: the conversations its processes held are free (decision 6).
    for (const process of live) {
      if (
        (process.kind === "agent-protocol" || process.kind === "agent-pty") &&
        process.runsAs !== null
      ) {
        yield* harnessLayouts.releaseConversation(process.sessionId, { processId: process.id });
      }
    }
    for (const process of live) yield* stoppedAfterAll(process);
  });
  return {
    reconcileSession,
    watchProcess,
    settleSession,
    stopWorkspaceIfUnleased,
    observeAgentEnd,
    endBrokenStart,
    finishIfRecorded,
    sweepWorkspace,
    screenProcess,
    stopWorkspaceQuietly,
    endAgentProcess,
    finishAgentProcess,
    confirmDeadExecutor,
    endDrain,
    stopShell,
    reapWorkspaceProcesses,
    terminateWorkspace,
    tidyAfterGone,
    drainThenTerminate,
    settleIfStopping,
    releaseDisplayIfEnded,
  };
});

/**
 * Draining an executor, then terminating it (ADR-0002), and the end of each agent process it ran:
 * one drain per workspace.
 */
export class CaptureDrains extends Context.Service<CaptureDrains, Effect.Success<typeof build>>()(
  "@mend/sessions/engine/CaptureDrains",
) {
  static readonly make: Effect.Effect<
    Effect.Success<typeof build>,
    never,
    CaptureDrainsRequirementsNoDeps | Scope.Scope
  > = build;
  static readonly layerNoDeps: Layer.Layer<CaptureDrains, never, CaptureDrainsRequirementsNoDeps> =
    Layer.effect(this, this.make);
  static readonly layer: Layer.Layer<CaptureDrains, never, CaptureDrainsRequirements> =
    this.layerNoDeps.pipe(
      Layer.provide(
        Layer.mergeAll(
          SessionPrincipals.layer,
          SessionWords.layer,
          CaptureEvidence.layer,
          Executors.layer,
          WorkspaceProvisioning.layer,
          WorkspaceServices.layer,
        ),
      ),
    );
}
