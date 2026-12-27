import type {
  OrganizationSettingsRepo,
  CaptureRetentionRepo,
  SessionCaptureDrainsRepo,
  SessionExecutorsRepo,
  SessionLifecycleRepo,
  SessionListsRepo,
  ProjectRepositories,
  WorktreesRepo,
} from "@mend/db";
import {
  SessionsRepo,
  SessionExecutorEvidenceRepo,
  HotWorkspacesRepo,
  AgentMemoryHomesRepo,
} from "@mend/db";
import { SealantWorkspaceId } from "@mend/domain";
import {
  type Session,
  type CaptureThroughput,
  type CaptureReading,
  observeCaptureThroughput,
  captureBehindReason,
  captureSaved,
  captureSnapFailing,
  captureSnapDetailOf,
  captureIncompleteReasonOf,
  captureUnsavedWordsOf,
  sessionRootOf,
} from "@mend/domain/workbench";
import type { NetworkConfig } from "@mend/network";
import {
  type CaptureFlushKind,
  asSealantUser,
  type WorkspaceRef,
  SealantCaptures,
  type SealantPlatformServices,
} from "@mend/sealant";
import { DeploymentConfig } from "@mend/store";
import { Effect, Option, Result, Duration, Clock, Context, Layer } from "effect";

import type { CaptureRuntime } from "../../capture-runtime.ts";
import { readCaptureReport, CaptureDrainPolicy } from "../../capture-runtime.ts";
import {
  standbyWorktreeAlias,
  isStandbyPlaceholderAnswer,
  type StandbyPlaceholder,
} from "../../hot-pool.ts";
import { SessionRepository } from "../../session-repository.ts";
import {
  placesMemoryHome,
  standbyLaunchIdOf,
  CAPTURE_STATUS_TIMEOUT,
  STANDBY_IDENTITY_READS,
  markAnswered,
  evidenceLog,
  type EvidenceFence,
} from "../capture.ts";
import { memoizedLayer } from "../memoized-layer.ts";
import { SessionPrincipals } from "../principals.ts";
import { SessionScopeRegistry } from "../session-scope-registry.ts";
import { CaptureApis } from "./capture-apis.ts";
import { EvidenceFences } from "./evidence-fences.ts";
import { ExecutorIdentity } from "./executor-identity.ts";

/** What CaptureObservations offers the rest of the engine. */
export interface CaptureObservationsShape {
  readonly throughputs: Map<string, CaptureThroughput>;
  readonly recentFinals: Map<string, { readonly reading: CaptureReading; readonly atMs: number }>;
  readonly observeCaptureFlush: (
    session: Session,
    workspace: WorkspaceRef,
    why: string,
    timeout: Duration.Duration,
    kind: CaptureFlushKind,
  ) => Effect.Effect<CaptureReading | null>;
  readonly endedOutsideMend: Set<SealantWorkspaceId>;
  readonly observeCaptureStatus: (
    session: Session,
    workspace: WorkspaceRef,
  ) => Effect.Effect<CaptureReading | null>;
  readonly pauseBetweenStandbyAsks: Effect.Effect<void>;
  readonly readClaimedStandby: (
    session: Session,
    workspace: WorkspaceRef,
    placeholder: StandbyPlaceholder,
    claimEpoch: number | null,
  ) => Effect.Effect<"standby" | "session" | "unknown">;
}

/**
 * Asking an executor about its captures: final and suspend flushes, status reads and its identity,
 * each answer recorded on the session.
 */
export class CaptureObservations extends Context.Service<
  CaptureObservations,
  CaptureObservationsShape
>()("@mend/sessions/engine/capture/CaptureObservations") {
  static readonly make: Effect.Effect<
    CaptureObservationsShape,
    never,
    | SessionPrincipals
    | CaptureApis
    | SealantPlatformServices
    | CaptureDrainPolicy
    | EvidenceFences
    | ExecutorIdentity
    | AgentMemoryHomesRepo
    | SessionExecutorEvidenceRepo
    | SessionsRepo
  > = Effect.gen(function* () {
    // Capture the layer's clock for synchronous protocol callbacks as well as engine effects.
    // Epoch milliseconds remain comparable with persisted records and platform timestamps.
    const clock = yield* Clock.Clock;
    const sealantCaptures = yield* SealantCaptures;
    const drainPolicy = yield* CaptureDrainPolicy;
    const sessions = yield* SessionsRepo;
    const sessionExecutorEvidence = yield* SessionExecutorEvidenceRepo;
    const agentMemory = yield* AgentMemoryHomesRepo;
    const { capture } = yield* SessionPrincipals;
    const { fencedObservation, withEvidenceLock } = yield* EvidenceFences;
    const { sealRefusedOver, sealUnfinishedDetail } = yield* CaptureApis;
    const { executorLaunchIdOf, standbyPlaceholderOf } = yield* ExecutorIdentity;

    /** What each executor was observed to ship, per workspace (`observeCaptureThroughput`). */
    const throughputs = new Map<string, CaptureThroughput>();

    /**
     * The last FINAL flush answer per workspace, and when. An executor sent a final flush admits
     * nothing new, so an answer a moment old is as good as a new one: a drain that starts right
     * after a harvest's FINAL (a kept round: `settle harvest`, then `drain · stop`) reads it
     * instead of asking again (`FINAL_ANSWER_REUSE`).
     */
    const recentFinals = new Map<
      string,
      { readonly reading: CaptureReading; readonly atMs: number }
    >();

    const observeCaptureFlush = (
      session: Session,
      workspace: WorkspaceRef,
      why: string,
      timeout: Duration.Duration,
      kind: CaptureFlushKind,
    ) =>
      fencedObservation(workspace.id, (fence) =>
        observeCaptureFlushFenced(session, workspace, why, timeout, kind, fence),
      );

    const observeCaptureFlushFenced = Effect.fn("SessionEngine.observeCaptureFlush")(function* (
      session: Session,
      workspace: WorkspaceRef,
      why: string,
      timeout: Duration.Duration,
      kind: CaptureFlushKind,
      fence: EvidenceFence,
    ) {
      // A memory hand-over this executor recorded before this flush was asked, its position not
      // known yet: a caught-up answer under its epoch says where the moved home is saved.
      const pendingHome =
        capture === null
          ? null
          : ((yield* agentMemory.homeOf(session.worktreeId))?.pending ?? null);
      const unplacedHome =
        pendingHome !== null && pendingHome.n === null && pendingHome.workspaceId === workspace.id
          ? pendingHome
          : null;
      // Receipt is marked as the answer arrives (review 2026-09-28 (8) #4): from here its fence
      // clears only with its publication, whatever fails between.
      const outcome = yield* sealantCaptures.captureFlush(workspace.id, kind).pipe(
        Effect.tap(() => markAnswered(fence)),
        Effect.timeoutOption(timeout),
        Effect.result,
        asSealantUser(session.ownerUserId),
      );
      const annotations = {
        sessionId: session.id,
        worktreeId: session.worktreeId,
        workspaceId: workspace.id,
        why,
      };
      if (Result.isFailure(outcome)) {
        yield* Effect.logWarning("session engine: capture flush · refused").pipe(
          Effect.annotateLogs({ ...annotations, error: outcome.failure.message }),
        );
        return null;
      }
      if (Option.isNone(outcome.success)) {
        yield* Effect.logWarning("session engine: capture flush · timed out").pipe(
          Effect.annotateLogs({ ...annotations, timeoutMs: Duration.toMillis(timeout) }),
        );
        return null;
      }
      const report = outcome.success.value;
      const reading = sealRefusedOver(
        sessionRootOf(session),
        readCaptureReport(report),
        kind,
        report.roots,
      );
      // Published before anything else is done with it: a log is never what decides whether a
      // received answer becomes the executor's evidence.
      yield* recordReading(session, workspace.id, reading, kind, fence);
      if (
        unplacedHome !== null &&
        reading.headN !== null &&
        reading.epoch === unplacedHome.epoch &&
        placesMemoryHome(reading, kind)
      ) {
        yield* agentMemory.notePendingHomePosition(
          session.worktreeId,
          workspace.id,
          unplacedHome.epoch,
          reading.headN,
        );
      }
      if (kind === "final")
        recentFinals.set(workspace.id, { reading, atMs: clock.currentTimeMillisUnsafe() });
      throughputs.set(
        workspace.id,
        observeCaptureThroughput(throughputs.get(workspace.id) ?? null, {
          atMs: clock.currentTimeMillisUnsafe(),
          uploadedBytes: reading.uploadedBytes,
          registered: reading.registered,
        }),
      );
      // A suspend flush reads completed only when the head caught up with it — the same
      // predicate a landing takes (`captureCaughtUp`), never the queue alone.
      const behind = captureBehindReason(reading);
      const words =
        kind === "final"
          ? captureSaved(reading)
            ? "final · completed"
            : reading.complete === null
              ? "final · completion not reported"
              : "final · incomplete"
          : behind === null
            ? "completed"
            : `partial · ${behind}`;
      yield* evidenceLog(
        Effect.logInfo(`session engine: capture flush · ${words} · observed`).pipe(
          Effect.annotateLogs({
            ...annotations,
            kind,
            complete: reading.complete,
            incompleteReason: reading.incompleteReason,
            behind,
            epoch: report.epoch,
            headN: report.headN ?? null,
            pending: report.pending,
            pendingBytes: reading.pendingBytes,
            pendingBulk: reading.pendingBulk,
            refused: reading.refused,
            stagedBytes: report.stagedBytes,
            uploadedObjects: report.uploadedObjects,
            uploadedBytes: report.uploadedBytes,
            registered: report.registered,
            fenced: report.fenced,
            paused: report.paused,
          }),
        ),
      );
      return reading;
    });

    /**
     * Record one reading on the session (a flush's or a status read's): what is pending, and
     * whether a snap is failing (`capture failing since … · <error>`, logged once when it
     * starts). A final flush's answer also leaves why it did not complete, with what sealantd
     * named behind it.
     */
    const recordReading = Effect.fnUntraced(function* (
      session: Session,
      workspaceId: string,
      reading: CaptureReading,
      kind: CaptureFlushKind | "status",
      fence: EvidenceFence,
    ) {
      if (capture === null) return;
      // An answer arrived: from here its fence clears only with its publication (or with a
      // later answer's), never because the ask returned.
      fence.answered = true;
      yield* withEvidenceLock(
        workspaceId,
        persistReading(session, workspaceId, reading, kind, fence),
      );
    });

    const persistReading = Effect.fnUntraced(function* (
      session: Session,
      workspaceId: string,
      reading: CaptureReading,
      kind: CaptureFlushKind | "status",
      fence: EvidenceFence,
    ) {
      if (capture === null) return;
      const head = yield* capture.chains.headOf(sessionRootOf(session));
      const observedAt = new Date(clock.currentTimeMillisUnsafe());
      const failing = captureSnapFailing(reading)
        ? {
            since: reading.snapFailingSince ?? observedAt,
            error: reading.snapError ?? captureSnapDetailOf(reading),
          }
        : null;
      const incompleteReason = kind === "final" ? captureIncompleteReasonOf(reading) : undefined;
      const overdue = reading.overdue ?? null;
      const before = yield* sessions
        .byId(session.id)
        .pipe(Effect.catchTag("SessionNotFoundError", () => Effect.succeed(null)));
      // Where the executor made this answer (cross-repo decision 17): what orders it against
      // its other answers and its seal. `observedAt` is for display.
      const position = reading.position ?? null;
      // The executor's own word that its final flush completed: it stopped every writer,
      // snapshotted both classes and registered them, and admits nothing after that. How its
      // end reads from here on (`executorEndOf`), whatever registers on top of it.
      const saved = captureSaved(reading)
        ? {
            workspaceId,
            at: observedAt,
            n: reading.headN,
            epoch: reading.epoch ?? null,
            position,
          }
        : null;
      // The executor's own word that it holds work not saved (cross-repo decision 10): kept, so
      // an older save — a `complete: true` above, or the store's seal — reads revoked from here
      // on (`executorSealOf`, `executorEndOf`), whatever registers later without a new one.
      const unsavedWords = captureUnsavedWordsOf(reading);
      const unsaved =
        unsavedWords === null
          ? null
          : { workspaceId, at: observedAt, words: unsavedWords, position };
      // One transaction (review 2026-09-28 (7) #3): the session's reading and word, the answer
      // added to the executor's evidence — the executor's whoever asked (cross-repo decision
      // 14): a joined session's read describes the holder's disk too, and it outlives the
      // session that asked — and the fence cleared. Every answer moves the executor's evidence
      // version (cross-repo decision 18), whatever it said: a decision that read an older
      // version does not commit.
      yield* sessionExecutorEvidence.publishExecutorReading({
        sessionId: session.id,
        workspaceId,
        fence: { ticket: fence.ticket, holder: fence.holder },
        observation: {
          pending: reading.pending,
          pendingBytes: reading.pendingBytes,
          refused: reading.refused,
          registeredAt: head?.head?.createdAt ?? null,
          observedAt,
          failing,
          // A capture step past its bound (e2e8): recorded as observed, cleared once a reading
          // reports none — never idle, never saved while it lasts (`captureSaved`).
          overdue:
            overdue === null
              ? null
              : {
                  step: overdue.step,
                  since: overdue.startedAt,
                  runningMs: overdue.runningMs,
                  boundMs: overdue.boundMs,
                },
          ...(incompleteReason === undefined
            ? {}
            : {
                incompleteReason,
                incompleteDetail:
                  incompleteReason === null
                    ? null
                    : (captureSnapDetailOf(reading) ??
                      sealUnfinishedDetail(sessionRootOf(session), reading)),
              }),
        },
        position,
        saved,
        unsaved,
        answer: {
          worktreeId: session.worktreeId,
          launchId: yield* executorLaunchIdOf(session, SealantWorkspaceId.make(workspaceId)),
          ...(saved === null ? {} : { saved }),
          ...(unsaved === null ? {} : { unsaved }),
        },
      });
      // Published with its fence cleared in the same write: nothing after this reopens it.
      fence.published = true;
      if (unsaved !== null) {
        // Kept as received; every decision leaves it out (`executorAnswersOf`, SLNT-1044).
        const placeholder = yield* standbyPlaceholderOf(
          session,
          SealantWorkspaceId.make(workspaceId),
        );
        if (placeholder !== null && isStandbyPlaceholderAnswer(position, placeholder)) {
          yield* evidenceLog(
            Effect.logInfo(
              "session engine: capture evidence · the claimed standby answered under its placeholder, before its re-plan took · not this session's unsaved work",
            ).pipe(
              Effect.annotateLogs({
                sessionId: session.id,
                workspaceId,
                via: kind,
                epoch: placeholder.epoch,
                launchId: placeholder.launchId,
                words: unsaved.words,
              }),
            ),
          );
        }
      }
      if (overdue !== null && before !== null && before.captureOverdueStep !== overdue.step) {
        yield* evidenceLog(
          Effect.logWarning("session engine: capture step overdue · observed").pipe(
            Effect.annotateLogs({
              sessionId: session.id,
              worktreeId: session.worktreeId,
              workspaceId,
              step: overdue.step,
              startedAt: overdue.startedAt?.toISOString() ?? null,
              runningMs: overdue.runningMs,
              boundMs: overdue.boundMs,
              via: kind,
            }),
          ),
        );
      }
      if (failing !== null && before !== null && before.captureFailingSince === null) {
        yield* evidenceLog(
          Effect.logWarning("session engine: capture failing · observed").pipe(
            Effect.annotateLogs({
              sessionId: session.id,
              worktreeId: session.worktreeId,
              workspaceId,
              since: failing.since.toISOString(),
              error: failing.error,
              snapsFailed: reading.snapsFailed,
              unreadable: reading.unreadable,
              unreadablePaths: reading.unreadablePaths.slice(0, 5).join(" "),
              via: kind,
            }),
          ),
        );
      }
    });

    /** When each session's executor was last asked for its capture status (ms). */
    /**
     * Executors whose own final flush (a `docker stop`, the platform saving ahead of its cap) Mend
     * followed with a stop: their saved end reads `stopped outside Mend · saved at …`.
     */
    const endedOutsideMend = new Set<SealantWorkspaceId>();

    /**
     * `workspace.capture.status()` on the session's running executor: nothing flushed, nothing
     * snapped. Recorded like a flush answer. Null when the SDK cannot ask (SDK 0.37.2), the
     * daemon refused or did not answer in time.
     */
    const observeCaptureStatus = (session: Session, workspace: WorkspaceRef) =>
      fencedObservation(workspace.id, (fence) =>
        observeCaptureStatusFenced(session, workspace, fence),
      ).pipe(Effect.map((answer) => answer?.reading ?? null));

    /**
     * The same status read, with the worktree the executor answered about: its own word on which
     * identity it captures under (`readClaimedStandby`).
     */
    const observeCaptureIdentity = (session: Session, workspace: WorkspaceRef) =>
      fencedObservation(workspace.id, (fence) =>
        observeCaptureStatusFenced(session, workspace, fence),
      );

    const observeCaptureStatusFenced = Effect.fnUntraced(function* (
      session: Session,
      workspace: WorkspaceRef,
      fence: EvidenceFence,
    ) {
      const outcome = yield* sealantCaptures.captureStatus(workspace.id).pipe(
        // A status the SDK could not ask for (null) is no answer.
        Effect.tap((status) => (status === null ? Effect.void : markAnswered(fence))),
        Effect.timeoutOption(CAPTURE_STATUS_TIMEOUT),
        Effect.result,
        asSealantUser(session.ownerUserId),
      );
      if (Result.isFailure(outcome)) {
        yield* Effect.logDebug("session engine: capture status · refused").pipe(
          Effect.annotateLogs({
            sessionId: session.id,
            workspaceId: workspace.id,
            error: outcome.failure.message,
          }),
        );
        return null;
      }
      if (Option.isNone(outcome.success) || outcome.success.value === null) return null;
      const reading = readCaptureReport(outcome.success.value);
      yield* recordReading(session, workspace.id, reading, "status", fence);
      return { reading, worktreeId: outcome.success.value.worktreeId };
    });

    /** The pause between two asks of a claimed standby (`standbyRetryInterval`). */
    const pauseBetweenStandbyAsks = Effect.suspend(() =>
      Duration.isZero(drainPolicy.standbyRetryInterval)
        ? Effect.void
        : Effect.sleep(drainPolicy.standbyRetryInterval),
    );

    /**
     * Whether a claimed standby's re-plan took, in the executor's own words (SLNT-1053): its
     * status names the worktree and the epoch it captures under, never inferred from how a
     * re-plan failed. `standby`: still its `standby-<id>` placeholder under its synthetic epoch,
     * so the re-plan never took and nothing of a session was laid down by it. `session`: the
     * session's worktree under `claimEpoch`; sealantd sets that identity as the re-plan's last
     * step, after the head, sources and remotes are down, so the re-plan took and only its
     * answer was lost. `unknown`: no answer in `STANDBY_IDENTITY_READS` asks, or one that names
     * neither. Each answer is recorded as any status answer is.
     */
    const readClaimedStandby = Effect.fnUntraced(function* (
      session: Session,
      workspace: WorkspaceRef,
      placeholder: StandbyPlaceholder,
      claimEpoch: number | null,
    ) {
      const alias = standbyWorktreeAlias(placeholder.launchId.slice(standbyLaunchIdOf("").length));
      for (let ask = 1; ask <= STANDBY_IDENTITY_READS; ask++) {
        if (ask > 1) yield* pauseBetweenStandbyAsks;
        const answer = yield* observeCaptureIdentity(session, workspace);
        if (answer === null) continue;
        if (answer.worktreeId === alias && answer.reading.epoch === placeholder.epoch) {
          return "standby" as const;
        }
        if (
          claimEpoch !== null &&
          answer.worktreeId === sessionRootOf(session) &&
          answer.reading.epoch === claimEpoch
        ) {
          return "session" as const;
        }
        return "unknown" as const;
      }
      return "unknown" as const;
    });

    return CaptureObservations.of({
      throughputs,
      recentFinals,
      observeCaptureFlush,
      endedOutsideMend,
      observeCaptureStatus,
      pauseBetweenStandbyAsks,
      readClaimedStandby,
    });
  });
  static readonly layerNoDeps: Layer.Layer<
    CaptureObservations,
    never,
    | SessionPrincipals
    | CaptureApis
    | SealantPlatformServices
    | CaptureDrainPolicy
    | EvidenceFences
    | ExecutorIdentity
    | AgentMemoryHomesRepo
    | SessionExecutorEvidenceRepo
    | SessionsRepo
  > = Layer.effect(this, this.make);
  static readonly layer: Layer.Layer<
    CaptureObservations,
    never,
    | WorktreesRepo
    | ProjectRepositories
    | SessionScopeRegistry
    | DeploymentConfig
    | OrganizationSettingsRepo
    | CaptureRuntime
    | NetworkConfig
    | HotWorkspacesRepo
    | SessionRepository
    | SealantPlatformServices
    | CaptureDrainPolicy
    | AgentMemoryHomesRepo
    | CaptureRetentionRepo
    | SessionExecutorEvidenceRepo
    | SessionCaptureDrainsRepo
    | SessionExecutorsRepo
    | SessionLifecycleRepo
    | SessionListsRepo
    | SessionsRepo
  > = memoizedLayer(() =>
    this.layerNoDeps.pipe(
      Layer.provide(
        Layer.mergeAll(
          SessionPrincipals.layer,
          CaptureApis.layer,
          EvidenceFences.layer,
          ExecutorIdentity.layer,
        ),
      ),
    ),
  );
}
