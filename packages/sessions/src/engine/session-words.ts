import type { OrganizationSettingsRepo, SessionNotFoundError } from "@mend/db";
import { SessionsRepo, SessionLifecycleRepo, SessionLaunchRecordsRepo } from "@mend/db";
import { SessionId, type SealantWorkspaceId, type SessionRuntime } from "@mend/domain";
import {
  withoutLaunchPhase,
  withoutAgentStarting,
  LAUNCH_BOOTING,
  LAUNCH_BOOTING_MICROVM,
  LAUNCH_FINISHING_IMAGE,
  LAUNCH_PREPARING,
  LAUNCH_PREPARING_DISK,
  type Session,
  type NewLaunchLogEntry,
  resourceStatusLine,
  LAUNCH_QUEUED,
  launchBuildingWords,
  launchLogBuildStep,
  launchLogCreating,
  launchLogOfPhase,
  launchLogStarted,
  launchPhaseOf,
  HOST_DOCKER_STOPPED,
  sessionRootOf,
} from "@mend/domain/workbench";
import type { NetworkConfig } from "@mend/network";
import { type WorkspaceRef, type SealantPlatformServices, SealantWorkspaces } from "@mend/sealant";
import type { DeploymentConfig } from "@mend/store";
import { type WorkspacePhase } from "@sealant/sdk";
import { Effect, Option, Duration, Cause, Clock, Context, Layer } from "effect";

import type { CaptureRuntime } from "../capture-runtime.ts";
import { CaptureDrainPolicy } from "../capture-runtime.ts";
import { REMOTE_SSH_RESET_PENDING_WORDS } from "../harness-layout-steps.ts";
import { ResourceRuntime } from "../resources/runtime.ts";
import { SessionPrincipals } from "./principals.ts";
import type { SessionScopeRegistry } from "./session-scope-registry.ts";

/** What a launch's runtime changes in its words: a `host-vm` launch boots a microVM. */
export type LaunchRuntime = SessionRuntime | null;

/** A launch phase as the session line says it, and the launch log entry it makes when it is new. */
export interface LaunchPhaseReading {
  readonly words: string;
  /** Null: the entry the words themselves make (`launchLogOfPhase`). */
  readonly entry: NewLaunchLogEntry | null;
}

/**
 * sealant's launch phase (sealant#342) as the session line says it, with what Mend infers from it
 * where sealant reports nothing of its own:
 * - the build at its last step and quiet for `lastStepQuiet` (`quietFor`), with no runtime yet: on
 *   `host-vm` sealant is turning the image into the microVM's disk inside the same build job
 *   (`preparing the microVM disk`); elsewhere the image is being finished;
 * - a runtime reported while the launch still builds or boots: the runtime has started and not
 *   answered yet (`booting the microVM` on `host-vm`).
 */
export const launchPhaseReading = (
  phase: WorkspacePhase,
  observed: {
    readonly runtime: LaunchRuntime;
    readonly runtimeReported: boolean;
    /** How long Mend has seen the build's progress unchanged. */
    readonly quietFor: Duration.Duration;
    readonly lastStepQuiet: Duration.Duration;
  },
): LaunchPhaseReading => {
  const onHostVm = observed.runtime === "host-vm";
  const booting = { words: onHostVm ? LAUNCH_BOOTING_MICROVM : LAUNCH_BOOTING, entry: null };
  if (phase.name === "queued") return { words: LAUNCH_QUEUED, entry: null };
  if (phase.name === "boot" || observed.runtimeReported) return booting;
  const imageBuild = phase.imageBuild ?? null;
  const step = imageBuild?.step;
  const steps = imageBuild?.steps;
  if (
    step !== undefined &&
    steps !== undefined &&
    step >= steps &&
    Duration.isGreaterThanOrEqualTo(observed.quietFor, observed.lastStepQuiet)
  ) {
    return { words: onHostVm ? LAUNCH_PREPARING_DISK : LAUNCH_FINISHING_IMAGE, entry: null };
  }
  return {
    words: launchBuildingWords(imageBuild),
    entry: step === undefined ? null : launchLogBuildStep({ ...imageBuild, step }),
  };
};

/** Every summary a launch that did not start leaves begins with this. */
const LAUNCH_SUMMARY_PREFIX = "launch ";

/**
 * Summaries about an earlier executor that a launch which starts clears (e2e8 (i): B, U, WU, G,
 * G34 read `running` beside them after a resume): what an earlier launch that never started left,
 * and Mend's verdict on how an earlier executor ended (`stopped outside Mend · saved at …`,
 * `saved at …`, `executor not answering · …`). `executor lost · …` stays: a replacement's first
 * register turns it into `picked up · executor replaced` (`observeReplacement`).
 */
/**
 * The custom image's setup commands were not run: the executor laid the worktree down from saved
 * capture `n`, which already holds what they produced (review 2026-09-28 (15) #1).
 */
export const SETUP_SKIPPED_PREFIX = "setup skipped";

/**
 * No dependency install ran: the head's manifest could not be read, so nothing says this
 * executor's platform lacks a restored tree (review 2026-09-28 (16) #1). A read that observed
 * nothing is not evidence that nothing was restored.
 */
export const DEPENDENCY_INSTALL_SKIPPED_PREFIX = "dependency install skipped";

/**
 * Said once, as the launch starts, when a secret file (docs/adr/0010) was not written: the path
 * and the reason the workspace gave, so a session that then lacks `~/.aws/credentials` says why.
 */
export const SECRET_FILES_SUMMARY_PREFIX = "secret files";

/**
 * A discard the owner asked that the save under way overtook: it finished, kept everything and
 * ended the workspace, so nothing was discarded (RC 0.36.0-next.768: the session read plain
 * `Stopped`, and nothing said what became of the discard).
 */
export const DISCARD_OVERTAKEN_SUMMARY =
  "the save finished before the discard, so nothing was discarded";

const STALE_ON_START_PREFIXES = [
  LAUNCH_SUMMARY_PREFIX,
  DISCARD_OVERTAKEN_SUMMARY,
  HOST_DOCKER_STOPPED,
  "stopped outside Mend",
  "saved at ",
  "executor not answering",
  SETUP_SKIPPED_PREFIX,
  DEPENDENCY_INSTALL_SKIPPED_PREFIX,
  SECRET_FILES_SUMMARY_PREFIX,
] as const;

/** What the service yields itself, its sibling services included. */
type SessionWordsRequirementsNoDeps =
  | SealantPlatformServices
  | SessionLaunchRecordsRepo
  | ResourceRuntime
  | CaptureDrainPolicy
  | SessionsRepo
  | SessionLifecycleRepo
  | SessionPrincipals;
/** The infrastructure the composition root provides. */
type SessionWordsRequirements =
  | SealantPlatformServices
  | SessionLaunchRecordsRepo
  | ResourceRuntime
  | CaptureDrainPolicy
  | SessionsRepo
  | SessionLifecycleRepo
  | SessionScopeRegistry
  | DeploymentConfig
  | OrganizationSettingsRepo
  | CaptureRuntime
  | NetworkConfig;
const build = Effect.gen(function* () {
  // Capture the layer's clock for synchronous protocol callbacks as well as engine effects.
  // Epoch milliseconds remain comparable with persisted records and platform timestamps.
  const clock = yield* Clock.Clock;

  const resourceRuntime = yield* ResourceRuntime;

  const drainPolicy = yield* CaptureDrainPolicy;

  const sessions = yield* SessionsRepo;
  const sessionLifecycle = yield* SessionLifecycleRepo;
  const launchLog = yield* SessionLaunchRecordsRepo;
  const sealantWorkspaces = yield* SealantWorkspaces;
  const { capture } = yield* SessionPrincipals;

  const ACTIVE_STATUSES = new Set(["starting", "running", "waiting", "idle"]);

  /**
   * Once a launch has started — in a fresh executor or in the retained one (review 2026-09-28
   * (12) #5) — clear what an earlier launch that never started left (`launch failed · …`,
   * `launch cancelled · …`, `launch interrupted · …`), and Mend's verdict on how an earlier
   * executor, or an earlier look at this one, ended (`stopped outside Mend · saved at …`,
   * `executor not answering · …`): they say nothing of this start, and a session read `running
   * · launch failed · the harness never started`, `running · stopped outside Mend · saved at …
   * · capture 13` after a resume (e2e8 F7, (i)), or `running · executor not answering · …`
   * after a resume into the retained workspace whose executor answered it. `executor lost · …`
   * stays (`STALE_ON_START_PREFIXES`).
   */
  const clearStaleStartSummary = Effect.fnUntraced(function* (sessionId: SessionId) {
    const reopened = yield* sessions.byId(sessionId);
    // What the launch said while it was under way (`sayLaunchPhase`) ends with it, and so do
    // the starting words of an agent that ended before it drew (`agentStartingWords`).
    const priorSummary = withoutLaunchPhase(withoutAgentStarting(reopened.summary));
    if (
      priorSummary !== null &&
      STALE_ON_START_PREFIXES.some((prefix) => priorSummary.startsWith(prefix))
    ) {
      yield* sessionLifecycle.setSummary(sessionId, null);
    } else if (priorSummary !== reopened.summary) {
      yield* sessionLifecycle.setSummary(sessionId, priorSummary);
    }
  });

  /** The agent drew, or ended: the session line stops saying it is starting. */
  const clearAgentStartingWords = Effect.fnUntraced(function* (sessionId: SessionId) {
    const current = yield* sessions.byId(sessionId);
    const next = withoutAgentStarting(current.summary);
    if (next !== current.summary) yield* sessionLifecycle.setSummary(sessionId, next);
  });

  /**
   * Where a launch stands, on the session line of a session that has not started yet: waiting
   * for the worktree's previous executor, building the workspace image, booting. Replaces what
   * the launch said last; whatever else the summary says stays in front of it. A session that
   * reads anything but `starting` (a resume of a settled one, a stop that landed meanwhile)
   * keeps its own words. New words go in the launch log too: `entry`, else the one the words make.
   */
  const sayLaunchPhase = Effect.fnUntraced(function* (
    sessionId: SessionId,
    words: string,
    entry: NewLaunchLogEntry | null = null,
  ) {
    const current = yield* sessions
      .byId(sessionId)
      .pipe(Effect.catchTag("SessionNotFoundError", () => Effect.succeed(null)));
    if (current === null || current.status !== "starting" || current.settledAt !== null) {
      return;
    }
    const before = withoutLaunchPhase(current.summary);
    const next = before === null ? words : `${before} · ${words}`;
    if (next === current.summary) return;
    yield* sessionLifecycle.setSummary(sessionId, next);
    if (launchPhaseOf(current.summary)?.words === words) return;
    const phase = launchPhaseOf(words);
    const logged = entry ?? (phase === null ? null : launchLogOfPhase(phase));
    if (logged !== null) yield* launchLog.appendLaunchLog(sessionId, logged);
  });

  /** A launch begins: the session's launch log starts over with it. */
  const beginLaunchLog = (sessionId: SessionId): Effect.Effect<void> =>
    launchLog.beginLaunchLog(sessionId, launchLogStarted());

  /** A step of the launch that is not a phase of the session line, while it still starts. */
  const noteLaunchLog = (sessionId: SessionId, entry: NewLaunchLogEntry): Effect.Effect<void> =>
    launchLog.appendLaunchLogWhileStarting(sessionId, entry);

  /**
   * While a cold create gets ready: `booting` at once, then sealant's own launch phase as
   * `launchPhaseReading` says it. On a platform that reports no phase, `preparing the workspace`
   * once there has been no executor for `imageBuildAfter` (sealant launches the runtime only
   * after it has built or found the image), and `booting` again once an executor exists.
   * Best-effort: a look that fails says nothing new, and the create never waits on it.
   */
  const watchLaunchPhase =
    (sessionId: SessionId, runtime: LaunchRuntime) =>
    (workspaceId: string): Effect.Effect<void> =>
      Effect.gen(function* () {
        const since = clock.currentTimeMillisUnsafe();
        yield* sayLaunchPhase(sessionId, LAUNCH_BOOTING, launchLogCreating());
        // The build's progress as Mend last saw it change, by Mend's own clock: sealant's
        // `progressAt` is another machine's.
        let progressKey: string | null = null;
        let progressSeenAt = since;
        while (true) {
          yield* Effect.sleep(drainPolicy.createPhaseInterval);
          // sealant's own launch phase (sealant#342): queued, building the image (step N/M), or
          // booting. One read; a platform that reports none answers null, and the executor
          // read below says what was observed instead.
          const progress = yield* sealantWorkspaces.launchProgress(workspaceId).pipe(Effect.option);
          if (Option.isNone(progress)) continue;
          const { phase, runtimeReported } = progress.value;
          const now = clock.currentTimeMillisUnsafe();
          if (phase !== null) {
            const imageBuild = phase.imageBuild;
            const key =
              imageBuild === undefined
                ? null
                : `${imageBuild.step ?? ""}/${imageBuild.steps ?? ""}@${imageBuild.progressAt}`;
            if (key !== progressKey) {
              progressKey = key;
              progressSeenAt = now;
            }
            const reading = launchPhaseReading(phase, {
              runtime,
              runtimeReported,
              quietFor: Duration.millis(now - progressSeenAt),
              lastStepQuiet: drainPolicy.lastStepQuietAfter,
            });
            yield* sayLaunchPhase(sessionId, reading.words, reading.entry);
            continue;
          }
          const building =
            !runtimeReported && now - since >= Duration.toMillis(drainPolicy.imageBuildAfter);
          yield* sayLaunchPhase(
            sessionId,
            building
              ? LAUNCH_PREPARING
              : runtime === "host-vm" && runtimeReported
                ? LAUNCH_BOOTING_MICROVM
                : LAUNCH_BOOTING,
          );
        }
      }).pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.interrupt
            : Effect.logWarning("session engine: launch phase watch ended").pipe(
                Effect.annotateLogs({ sessionId, cause: Cause.pretty(cause) }),
              ),
        ),
      );

  /**
   * Said once, as the launch starts: what this executor did not run before the harness — the
   * custom image's setup commands, because it laid the worktree down from a saved capture
   * (review 2026-09-28 (15) #1), or the dependency install, because the head's manifest was
   * unavailable ((16) #1). Beside what the summary already says (`executor lost · …` stays);
   * the next start clears it (`STALE_ON_START_PREFIXES`).
   */
  const noteLaunchWords = Effect.fnUntraced(function* (sessionId: SessionId, words: string) {
    const current = yield* sessions.byId(sessionId);
    yield* sessionLifecycle.setSummary(
      sessionId,
      current.summary === null ? words : `${current.summary} · ${words}`,
    );
  });

  /**
   * What every process in the session's worktree gets from its resources (ADR 0019, story
   * 2): the workspace is linked, what the worktree uses is started and its own databases
   * made, bounded, before the process opens. What the process starts without is logged, and
   * said on the session's line for an agent's launch (`say`).
   */
  const resourceEnvOf = Effect.fnUntraced(function* (
    session: Session,
    workspace: WorkspaceRef,
    launcher: string | null,
    say: boolean,
  ) {
    if (session.purpose === "setup") return {};
    const by = launcher ?? session.ownerUserId;
    if (by === null) return {};
    const prepared = yield* resourceRuntime.prepare({
      projectId: session.projectId,
      worktreeId: session.worktreeId,
      workspaceId: workspace.id,
      launcher: by,
    });
    // No line of a launch names a clock time, so no reader's zone is needed.
    const at = { now: new Date(clock.currentTimeMillisUnsafe()), timeZone: "UTC" };
    const lines = prepared.views.map((view) => resourceStatusLine(view, at));
    if (lines.length > 0) {
      yield* Effect.logInfo(`session engine: resources · ${lines.join(" · ")}`).pipe(
        Effect.annotateLogs({ sessionId: session.id, workspaceId: workspace.id }),
      );
      if (say)
        yield* noteLaunchWords(session.id, lines.join(" · ")).pipe(
          Effect.ignore({
            log: "Warn",
            message: "session engine: note launch words failed; skipped",
          }),
        );
    }
    return prepared.env;
  });

  /**
   * Remote-SSH is down while a fallback's SSH reset has not reached sealant: said on the session
   * line (kept there across retries) and taken off once it has (docs/adr/0016, decision 10).
   */
  const remoteSshResetLine =
    (sessionId: SessionId) =>
    (resolved: boolean): Effect.Effect<void> =>
      resolved
        ? dropLaunchWords(sessionId, REMOTE_SSH_RESET_PENDING_WORDS)
        : replaceLaunchWords(
            sessionId,
            REMOTE_SSH_RESET_PENDING_WORDS,
            REMOTE_SSH_RESET_PENDING_WORDS,
          ).pipe(
            Effect.ignore({
              log: "Warn",
              message: "session engine: replace launch words failed; skipped",
            }),
          );

  /** `words` taken off the session line, wherever they are in it; nothing when absent. */
  const dropLaunchWords = (sessionId: SessionId, words: string): Effect.Effect<void> =>
    Effect.gen(function* () {
      const summary = (yield* sessions.byId(sessionId)).summary;
      if (summary === null || !summary.includes(words)) return;
      const kept = summary
        .split(` · ${words}`)
        .join("")
        .split(`${words} · `)
        .join("")
        .split(words)
        .join("");
      yield* sessionLifecycle.setSummary(sessionId, kept.length === 0 ? null : kept);
    }).pipe(
      Effect.ignore({
        log: "Warn",
        message: "session engine: words were not removed from the session summary",
      }),
    );

  /** `from` on the session line becomes `to`; said at the end when `from` is gone. */
  const replaceLaunchWords = Effect.fnUntraced(function* (
    sessionId: SessionId,
    from: string,
    to: string,
  ) {
    const current = yield* sessions.byId(sessionId);
    const summary = current.summary;
    if (summary !== null && summary.includes(from)) {
      yield* sessionLifecycle.setSummary(sessionId, summary.replace(from, to));
      return;
    }
    yield* noteLaunchWords(sessionId, to);
  });

  /**
   * Whose login a workspace launched with (docs/adr/0013), decided from the workspace a
   * process runs in, never from how the launch reached it. Outside capture mode a session's
   * workspace is its own: its owner's. In capture mode the worktree's one executor is the
   * lease holder's, launched on its owner's login, whichever session's process runs in it: the
   * holder's, a join, or a later run of a joined session. Null when the lease names no
   * session, or one whose workspace is not this one: Mend cannot say whose login it holds.
   */
  const launchLoginOfWorkspace = Effect.fnUntraced(function* (
    session: Session,
    workspaceId: SealantWorkspaceId,
  ) {
    if (capture === null) return session.ownerUserId;
    const lease = yield* capture.chains.leaseOf(sessionRootOf(session));
    if (lease === null || lease.executorId === null || lease.executorId.startsWith("mend:")) {
      return null;
    }
    const holder = yield* sessions
      .byId(SessionId.make(lease.executorId))
      .pipe(Effect.catchTag("SessionNotFoundError", () => Effect.succeed(null)));
    return holder !== null && holder.sealantWorkspaceId === workspaceId ? holder.ownerUserId : null;
  });
  return {
    resourceEnvOf,
    sayLaunchPhase,
    beginLaunchLog,
    noteLaunchLog,
    clearAgentStartingWords,
    launchLoginOfWorkspace,
    remoteSshResetLine,
    noteLaunchWords,
    replaceLaunchWords,
    watchLaunchPhase,
    clearStaleStartSummary,
    ACTIVE_STATUSES,
  };
});

/** What SessionWords offers the rest of the engine. */
export interface SessionWordsShape {
  readonly resourceEnvOf: (
    session: Session,
    workspace: WorkspaceRef,
    launcher: string | null,
    say: boolean,
  ) => Effect.Effect<Readonly<Record<string, string>>>;
  readonly sayLaunchPhase: (
    sessionId: SessionId,
    words: string,
    entry?: NewLaunchLogEntry | null,
  ) => Effect.Effect<void>;
  /** A launch begins: its log starts over (`SessionLaunchRecordsRepo.beginLaunchLog`). */
  readonly beginLaunchLog: (sessionId: SessionId) => Effect.Effect<void>;
  /** A launch step that is not a phase of the session line, logged while the session starts. */
  readonly noteLaunchLog: (sessionId: SessionId, entry: NewLaunchLogEntry) => Effect.Effect<void>;
  readonly clearAgentStartingWords: (
    sessionId: SessionId,
  ) => Effect.Effect<void, SessionNotFoundError>;
  readonly launchLoginOfWorkspace: (
    session: Session,
    workspaceId: SealantWorkspaceId,
  ) => Effect.Effect<string | null>;
  readonly remoteSshResetLine: (sessionId: SessionId) => (resolved: boolean) => Effect.Effect<void>;
  readonly noteLaunchWords: (
    sessionId: SessionId,
    words: string,
  ) => Effect.Effect<void, SessionNotFoundError>;
  readonly replaceLaunchWords: (
    sessionId: SessionId,
    from: string,
    to: string,
  ) => Effect.Effect<void, SessionNotFoundError>;
  readonly watchLaunchPhase: (
    sessionId: SessionId,
    runtime: LaunchRuntime,
  ) => (workspaceId: string) => Effect.Effect<void>;
  readonly clearStaleStartSummary: (
    sessionId: SessionId,
  ) => Effect.Effect<void, SessionNotFoundError>;
  readonly ACTIVE_STATUSES: Set<string>;
}

/**
 * What a session's line says while it starts and runs: launch phases, start summaries, the words a
 * launch leaves.
 */
export class SessionWords extends Context.Service<SessionWords, SessionWordsShape>()(
  "@mend/sessions/engine/SessionWords",
) {
  static readonly make: Effect.Effect<SessionWordsShape, never, SessionWordsRequirementsNoDeps> =
    build;
  static readonly layerNoDeps: Layer.Layer<SessionWords, never, SessionWordsRequirementsNoDeps> =
    Layer.effect(this, this.make);
  static readonly layer: Layer.Layer<SessionWords, never, SessionWordsRequirements> =
    this.layerNoDeps.pipe(Layer.provide(SessionPrincipals.layer));
}
