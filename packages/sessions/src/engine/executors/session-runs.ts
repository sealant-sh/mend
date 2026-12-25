import type { OrganizationSettingsRepo, SessionLaunchRecordsRepo } from "@mend/db";
import {
  type SessionOutcome,
  type NewSessionRun,
  SessionsRepo,
  SessionLifecycleRepo,
  SessionRunsRepo,
  SessionProcessesRepo,
  SessionRecoveryReadsRepo,
  type StorageUnavailable,
  SessionProcessObservationsRepo,
  ConversationAdmissionsRepo,
} from "@mend/db";
import { SessionId, type SealantRunId } from "@mend/domain";
import {
  restatedSummary,
  isLiveProcess,
  WAITING_TURN_NOT_STARTED,
  WAITING_TURN_STOPPED,
  currentAgentProcess,
  agentProcessOutcome,
  isAgentProcessKind,
  type SessionProcess,
  type SessionRun,
} from "@mend/domain/workbench";
import type { NetworkConfig } from "@mend/network";
import { forkSealantBackground, type SealantPlatformServices } from "@mend/sealant";
import type { DeploymentConfig } from "@mend/store";
import { catchUnlessInterrupted } from "@mend/telemetry";
import { Cause, Effect, Clock, Context, Layer, Scope } from "effect";

import type { CaptureRuntime } from "../../capture-runtime.ts";
import { CaptureDrainPolicy } from "../../capture-runtime.ts";
import type { ResourceRuntime } from "../../resources/runtime.ts";
import { SessionGates } from "../capture/session-gates.ts";
import { RUN_SUPERSEDED_SUMMARY, settledOutcomeOfStatus, runActiveRefusal } from "../executors.ts";
import { memoizedLayer } from "../memoized-layer.ts";
import { SessionBusyError } from "../refusals.ts";
import { SessionScopeRegistry } from "../session-scope-registry.ts";
import { SessionWords } from "../session-words.ts";

/** What SessionRunWrites offers the rest of the engine. */
export interface SessionRunWritesShape {
  readonly restateSettled: (
    sessionId: SessionId,
    latest: { readonly outcome: SessionOutcome; readonly words: string },
  ) => Effect.Effect<void>;
  readonly settleRunsOfSettled: (sessionId: SessionId) => Effect.Effect<SessionRun | null>;
  readonly endWaitingOfSettled: (
    sessionId: SessionId,
    outcome: SessionOutcome,
  ) => Effect.Effect<void>;
  readonly betweenLaunches: (
    sessionId: SessionId,
    effect: Effect.Effect<void>,
  ) => Effect.Effect<void>;
  readonly createSessionRun: (input: NewSessionRun) => Effect.Effect<SessionRun, SessionBusyError>;
  readonly noteFirstOutput: (
    sessionId: SessionId,
    sealantRunId: SealantRunId,
    occurredAt: string,
  ) => Effect.Effect<void>;
  /** The agent process recording the run; `StorageUnavailable` while storage is away. */
  readonly agentProcessForRun: (
    sessionId: SessionId,
    sealantRunId: SealantRunId,
  ) => Effect.Effect<SessionProcess | null, StorageUnavailable>;
}

/**
 * A session and its run never disagree: a run's creation, its settle with the session's, and the
 * first output of its agent.
 */
export class SessionRunWrites extends Context.Service<SessionRunWrites, SessionRunWritesShape>()(
  "@mend/sessions/engine/executors/SessionRunWrites",
) {
  static readonly make: Effect.Effect<
    SessionRunWritesShape,
    never,
    | Scope.Scope
    | SessionWords
    | SessionGates
    | SessionRunsRepo
    | SessionLifecycleRepo
    | SessionsRepo
    | ConversationAdmissionsRepo
    | SessionProcessObservationsRepo
    | SessionProcessesRepo
    | SessionRecoveryReadsRepo
  > = Effect.gen(function* () {
    // Capture the layer's clock for synchronous protocol callbacks as well as engine effects.
    // Epoch milliseconds remain comparable with persisted records and platform timestamps.
    const clock = yield* Clock.Clock;
    const scope = yield* Effect.scope;
    const conversations = yield* ConversationAdmissionsRepo;
    const sessions = yield* SessionsRepo;
    const sessionLifecycle = yield* SessionLifecycleRepo;
    const sessionRuns = yield* SessionRunsRepo;
    const processes = yield* SessionProcessesRepo;
    const recoveryReads = yield* SessionRecoveryReadsRepo;
    const sessionProcessObservations = yield* SessionProcessObservationsRepo;
    const { clearAgentStartingWords } = yield* SessionWords;
    const { launchGate } = yield* SessionGates;

    /**
     * A settled session reads the latest observation of its executor (e2e run 6): one that was
     * saved and ended after all, or ended later, replaces Mend's older word on it — `executor
     * not answering · … · completion unknown`, a failed launch's `retained` — and a failed
     * launch keeps its own words beside it (`restatedSummary`). A harness's own end stands, and
     * a session that is not settled is left to its fold.
     */
    const restateSettled = Effect.fnUntraced(function* (
      sessionId: SessionId,
      latest: { readonly outcome: SessionOutcome; readonly words: string },
    ) {
      const session = yield* sessions
        .byId(sessionId)
        .pipe(Effect.catchTag("SessionNotFoundError", () => Effect.succeed(null)));
      if (session === null || session.settledAt === null || session.status !== "failed") return;
      const summary = restatedSummary(session.summary, latest.words);
      if (summary === null || summary === session.summary) return;
      const launchFailed = session.summary?.startsWith("launch failed") === true;
      const outcome = launchFailed ? "failed" : latest.outcome;
      yield* sessionLifecycle.restate(sessionId, outcome, summary);
      // The run that settled with the session's earlier words (same outcome, same summary)
      // reads the restated ones with it; one with words of its own (its harness's end) keeps
      // them. A run of it still open reads the restated words too.
      const latestRun = yield* sessionRuns.latestForSession(sessionId);
      if (
        latestRun !== null &&
        latestRun.settledAt !== null &&
        latestRun.status === session.status &&
        latestRun.summary === session.summary
      ) {
        yield* sessionRuns.restate(latestRun.sealantRunId, outcome, summary);
      }
      yield* settleRunsOfSettled(sessionId);
      yield* Effect.logInfo("session engine: capture mode · settled session restated").pipe(
        Effect.annotateLogs({ sessionId, before: session.summary, after: summary }),
      );
    });

    // ── A session and its run never disagree ─────────────────────────────────
    // `session_runs` is Mend's index over the records a session ran as: one open run per
    // session (`session_runs_one_active_idx`). A session settled while its run stayed `running`
    // (2026-10-03: a replacement launch that never reached its control socket, settled by the
    // leftover sweep) met that index at every later resume, as an unhandled 500. So every
    // settle of a session goes through `settleSession`, which settles the run with it; what was
    // left inconsistent before is reconciled by `reconcileStaleRuns` at startup and on every
    // reaper tick; and a run insert the index refuses is answered in words (`createSessionRun`).

    /**
     * A settled session's open run, if any, settles with the session's own outcome and
     * summary. Only over a session that reads settled: one a stop drain holds reads `stopping`,
     * unsettled, and keeps its run until the drain ends and the session settles for real. Never
     * a run a live process row of the session still names: that is live work, and a session
     * settled over it is the fold's to reopen, not this path's to end. Never a run recorded
     * after the session settled: that is the next launch's, inserted before its process row
     * and its reopen are written (a protocol resume records the run first), and this look, a
     * reaper tick that read the session before the launch, has no say over it. Answers the run
     * it settled, or null.
     */
    const settleRunsOfSettled = Effect.fnUntraced(function* (sessionId: SessionId) {
      const session = yield* sessions
        .byId(sessionId)
        .pipe(Effect.catchTag("SessionNotFoundError", () => Effect.succeed(null)));
      if (session === null || session.settledAt === null) return null;
      const outcome = settledOutcomeOfStatus(session.status);
      if (outcome === null) return null;
      const activeRun = yield* sessionRuns.activeForSession(sessionId);
      if (activeRun === null) return null;
      if (activeRun.createdAt.getTime() > session.settledAt.getTime()) return null;
      const rows = yield* processes.listForSession(sessionId);
      if (
        rows.some(
          (process) => isLiveProcess(process) && process.sealantRunId === activeRun.sealantRunId,
        )
      ) {
        yield* Effect.logWarning(
          "session engine: a settled session's run is carried by a live process · left open",
        ).pipe(Effect.annotateLogs({ sessionId, sealantRunId: activeRun.sealantRunId }));
        return null;
      }
      yield* sessionRuns.settle(activeRun.sealantRunId, outcome, session.summary);
      return activeRun;
    });

    /**
     * The one place a session settles (`SessionLifecycleRepo.settle`, first settle wins): its open run
     * settles with it, with the words that stood. A path that settled the run first with words
     * of its own (a stop, a lost executor, a run's own end) finds no open run here and keeps
     * them.
     */
    /**
     * A session that settled ends what still waited for its agent (SLNT-1237): its start failed,
     * or it was stopped, before any process took it. One the settle left holding its workspace
     * (`stopping`) keeps them until that drain settles it.
     */
    const endWaitingOfSettled = (sessionId: SessionId, outcome: SessionOutcome) =>
      Effect.gen(function* () {
        const settled = yield* sessions
          .byId(sessionId)
          .pipe(Effect.catchTag("SessionNotFoundError", () => Effect.succeed(null)));
        if (settled === null || settled.settledAt === null) return;
        yield* conversations.endWaitingTurns(
          sessionId,
          outcome === "failed"
            ? { status: "failed", error: WAITING_TURN_NOT_STARTED }
            : { status: "cancelled", error: WAITING_TURN_STOPPED },
        );
      });

    /**
     * Runs `effect` between the session's launches (`launch-gate.ts`): now when nothing holds
     * the gate, or else forked to run once its holder is done. It never waits in place: the
     * caller may be the very launch that holds the gate (one that fails settles its session).
     */
    const betweenLaunches = (sessionId: SessionId, effect: Effect.Effect<void>) =>
      launchGate.runBetweenOr(
        sessionId,
        Effect.asVoid(forkSealantBackground(launchGate.runBetween(sessionId)(effect), scope)),
      )(effect);

    /**
     * Record a new run of a session (`SessionRunsRepo.create`). A run of the session still
     * open refuses the insert. One that is stale settles first and the insert is asked once
     * more: a run of a session that reads settled takes the session's words
     * (`settleRunsOfSettled`); one whose process rows all ended, under a session that did not
     * settle, takes its process's end (`exited with code 1`, else `end not recorded`). A run
     * that is live is refused in words, `run_active`, and nothing is settled: one a live process
     * row carries, and one no process row names at all under a session that is not settled (a
     * run attached from outside is supervised without a row, as `agentIsLive` and the fold
     * read it, and so is a run another launch recorded a moment ago).
     */
    const createSessionRun = Effect.fnUntraced(function* (input: NewSessionRun) {
      return yield* sessionRuns.create(input).pipe(
        Effect.catchTag("SessionRunActiveError", (error) =>
          Effect.gen(function* () {
            const stale = error.activeRun;
            const rows = yield* processes.listForSession(input.sessionId);
            const carriers = rows.filter((process) => process.sealantRunId === stale.sealantRunId);
            if (carriers.some(isLiveProcess)) return yield* runActiveRefusal(stale);
            const settledWithSession = yield* settleRunsOfSettled(input.sessionId);
            if (settledWithSession === null) {
              const carrier = currentAgentProcess(carriers);
              if (carrier === null) return yield* runActiveRefusal(stale);
              yield* sessionRuns.settle(
                stale.sealantRunId,
                agentProcessOutcome(carrier) ?? "failed",
                carrier.exitCode === null
                  ? RUN_SUPERSEDED_SUMMARY
                  : `exited with code ${carrier.exitCode}`,
              );
            }
            yield* Effect.logWarning(
              "session engine: a run left open settled before the next run of its session",
            ).pipe(
              Effect.annotateLogs({
                sessionId: input.sessionId,
                staleRunId: stale.sealantRunId,
                sealantRunId: input.sealantRunId,
              }),
            );
            return yield* sessionRuns
              .create(input)
              .pipe(
                Effect.catchTag("SessionRunActiveError", (again) =>
                  runActiveRefusal(again.activeRun),
                ),
              );
          }),
        ),
      );
    });

    /**
     * The agent process of this run drew its first output at `occurredAt`: stamp its row once,
     * and take the starting words off the session line (`agentStartingWords`). Best-effort: a
     * failed write leaves the words for the next start or the process's end to clear.
     */
    const noteFirstOutput = (
      sessionId: SessionId,
      sealantRunId: SealantRunId,
      occurredAt: string,
    ): Effect.Effect<void> =>
      Effect.gen(function* () {
        const agentProcess = yield* agentProcessForRun(sessionId, sealantRunId);
        if (agentProcess === null || agentProcess.firstOutputAt !== null) return;
        const observed = new Date(occurredAt);
        const at = Number.isNaN(observed.getTime())
          ? new Date(clock.currentTimeMillisUnsafe())
          : observed;
        const stamped = yield* sessionProcessObservations.markFirstOutput(agentProcess.id, at);
        if (stamped) yield* clearAgentStartingWords(sessionId);
      }).pipe(
        // The stamp is a nicety, so the record goes on without it, whatever kept it (storage
        // away, the session gone, a write that died with its connection); never past a stop.
        catchUnlessInterrupted((cause) =>
          Effect.logWarning("session engine: first output not recorded").pipe(
            Effect.annotateLogs({ sessionId, cause: Cause.pretty(cause) }),
          ),
        ),
      );

    /** The agent process whose record is this run, if the launch recorded one. */
    const agentProcessForRun = Effect.fnUntraced(function* (
      sessionId: SessionId,
      sealantRunId: SealantRunId,
    ) {
      const rows = yield* recoveryReads.processesOf(sessionId);
      return (
        rows.find(
          (process) => isAgentProcessKind(process.kind) && process.sealantRunId === sealantRunId,
        ) ?? null
      );
    });

    return SessionRunWrites.of({
      restateSettled,
      settleRunsOfSettled,
      endWaitingOfSettled,
      betweenLaunches,
      createSessionRun,
      noteFirstOutput,
      agentProcessForRun,
    });
  });
  static readonly layerNoDeps: Layer.Layer<
    SessionRunWrites,
    never,
    | SessionWords
    | SessionGates
    | SessionRunsRepo
    | SessionLifecycleRepo
    | SessionsRepo
    | ConversationAdmissionsRepo
    | SessionProcessObservationsRepo
    | SessionProcessesRepo
    | SessionRecoveryReadsRepo
  > = Layer.effect(this, this.make);
  static readonly layer: Layer.Layer<
    SessionRunWrites,
    never,
    | SessionLaunchRecordsRepo
    | SealantPlatformServices
    | ResourceRuntime
    | CaptureDrainPolicy
    | SessionScopeRegistry
    | DeploymentConfig
    | OrganizationSettingsRepo
    | CaptureRuntime
    | NetworkConfig
    | SessionRunsRepo
    | SessionsRepo
    | SessionLifecycleRepo
    | ConversationAdmissionsRepo
    | SessionProcessObservationsRepo
    | SessionProcessesRepo
    | SessionRecoveryReadsRepo
  > = memoizedLayer(() =>
    this.layerNoDeps.pipe(Layer.provide(Layer.mergeAll(SessionWords.layer, SessionGates.layer))),
  );
}
