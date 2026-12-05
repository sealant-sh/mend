import { randomUUID } from "node:crypto";

import type {
  ScreenDisplaysFullError,
  ScreenLifeChange,
  ScreensRepo,
  SessionProcessesRepo,
  SessionProcessObservationsRepo,
} from "@mend/db";
import { type ScreenId, SealantRunId, SealantWorkspaceId, type SessionId } from "@mend/domain";
import type { KeyedLocks } from "@mend/domain/keyed-locks";
import {
  type DisplayNumber,
  SCREEN_LIMITS,
  type Screen,
  type ScreenEndReason,
  type Session,
  type SessionProcess,
} from "@mend/domain/workbench";
import type {
  OpenedSession,
  PersonSessionOptions,
  ProcessUser,
  SealantPlatformError,
  WorkspaceExecReading,
  WorkspaceRef,
} from "@mend/sealant";
import { untraced } from "@mend/telemetry";
import { Cause, Effect, Option, Schema, Stream } from "effect";

import { type EngineRefusal, type LaunchRefusedError } from "./engine/refusals.ts";
import { onFailureOrDefect } from "./engine/unrecorded.ts";
import type { ScreenPasswordsHeld } from "./screen/passwords.ts";
import {
  SCREEN_REKEYED,
  type ScreenReport,
  screenArgv,
  screenReapArgv,
  screenRekeyArgv,
  screenReportOf,
  screenStartOfArgv,
} from "./screen/script.ts";

/** What the screen process needs of the engine (ADR 0020): its process primitives, no more. */
export interface ScreenProcessDeps<E> {
  readonly screens: ScreensRepo["Service"];
  readonly processes: SessionProcessesRepo["Service"];
  readonly processObservations: SessionProcessObservationsRepo["Service"];
  readonly passwords: ScreenPasswordsHeld;
  /** One start or stop at a time per session. */
  readonly locks: KeyedLocks<SessionId>;
  /** The session and its live workspace, refused when nothing new may start there. */
  readonly workspaceOf: (
    sessionId: SessionId,
  ) => Effect.Effect<{ readonly session: Session; readonly workspace: WorkspaceRef }, E>;
  /** The session's person in a person-layout executor (ADR 0016); null where there is none. */
  readonly startAs: (
    session: Session,
    workspace: WorkspaceRef,
  ) => Effect.Effect<
    {
      readonly user: ProcessUser;
      readonly env: Readonly<Record<string, string>>;
    } | null,
    SealantPlatformError | EngineRefusal
  >;
  readonly open: (
    workspace: WorkspaceRef,
    argv: ReadonlyArray<string>,
    options?: PersonSessionOptions,
  ) => Effect.Effect<OpenedSession, SealantPlatformError>;
  /** What an opened session prints, from its first byte, until it ends. */
  readonly output: (
    workspaceId: string,
    sessionId: string,
  ) => Stream.Stream<{ readonly data: Uint8Array }, SealantPlatformError>;
  /** Runs `argv` in `process`'s workspace as the person it runs as. */
  readonly exec: (
    process: SessionProcess,
    argv: ReadonlyArray<string>,
  ) => Effect.Effect<WorkspaceExecReading, SealantPlatformError | LaunchRefusedError>;
  /** Closes a process's terminal; false when the platform would not. */
  readonly close: (workspaceId: SealantWorkspaceId, ptyId: string) => Effect.Effect<boolean>;
  readonly markExited: (process: SessionProcess, how: "exited" | "stopped") => Effect.Effect<void>;
  /** A close the platform refused: the row stays live and the session line says so. */
  readonly notStopped: (process: SessionProcess) => Effect.Effect<void>;
  /** Watches the process until it ends, outliving the caller. */
  readonly watch: (process: SessionProcess) => Effect.Effect<void>;
  readonly fork: (effect: Effect.Effect<void>) => Effect.Effect<void>;
}

/** A screen runs only as its session's person (ADR 0020), so nothing else holds its passwords. */
export class ScreenNeedsPersonError extends Schema.TaggedError<ScreenNeedsPersonError>()(
  "ScreenNeedsPersonError",
  { sessionId: Schema.String, message: Schema.String },
) {}

export interface ScreenProcess<E> {
  readonly start: (
    sessionId: SessionId,
  ) => Effect.Effect<
    Screen,
    E | SealantPlatformError | EngineRefusal | ScreenDisplaysFullError | ScreenNeedsPersonError
  >;
  /**
   * `start` for one Mend makes on its own: `wanted`, read under the session's lock before anything
   * is reserved, keeps it from landing after the session stopped. Null when it was not wanted.
   */
  readonly startWhile: (
    sessionId: SessionId,
    wanted: Effect.Effect<boolean>,
  ) => Effect.Effect<
    Screen | null,
    E | SealantPlatformError | EngineRefusal | ScreenDisplaysFullError | ScreenNeedsPersonError
  >;
  readonly stop: (sessionId: SessionId, reason: ScreenEndReason) => Effect.Effect<void>;
  /**
   * A running screen this process holds no passwords for, as after Mend restarted: its person
   * writes fresh ones over the old, so it keeps running. False when it could not be signed for
   * within `SCREEN_LIMITS.rekeyMs`; its terminal is then closed, and the script, fenced to the
   * start it was asked about, writes nothing for a later one.
   */
  readonly rekey: (sessionId: SessionId) => Effect.Effect<boolean>;
  /**
   * The session ended: its screen stops and the reservation `screenId` gives its display back. A
   * screen whose process would not end keeps it, so a later release (or the next boot) gives it
   * back. A reservation the session holds now that is not `screenId` is not the one that ended.
   */
  readonly release: (sessionId: SessionId, screenId: ScreenId) => Effect.Effect<void>;
  /** A screen row ended without a stop of ours: its process exited, or its workspace ended. */
  readonly ended: (
    rows: ReadonlyArray<SessionProcess>,
    reason: ScreenEndReason,
  ) => Effect.Effect<void>;
}

/** No answer, or the platform's own failure: Xvnc may have started anyway. */
const lostAnswer = (error: SealantPlatformError) => error.status === null || error.status >= 500;

const STARTED = new Set<Screen["life"]["_tag"]>(["Starting", "Live"]);

/** Whether the rekey's terminal says the script's last line before its output ends. */
const saidRekeyed = (output: Stream.Stream<{ readonly data: Uint8Array }, SealantPlatformError>) =>
  output.pipe(
    Stream.map((chunk) => chunk.data),
    Stream.decodeText,
    Stream.splitLines,
    Stream.filter((line) => line.trim() === SCREEN_REKEYED),
    Stream.runHead,
    Effect.map(Option.isSome),
  );

type Live = Extract<Screen["life"], { readonly _tag: "Live" }>;

const lifeAfter = (life: Screen["life"], report: ScreenReport): Live | null => {
  if (!STARTED.has(life._tag)) return null;
  const live: Live =
    life._tag === "Live" ? life : { _tag: "Live", degraded: null, browserSandboxOff: false };
  switch (report._tag) {
    case "Ready":
      return life._tag === "Starting" ? live : null;
    case "Degraded":
      return { ...live, degraded: report.reason };
    case "BrowserSandboxOff":
      return { ...live, browserSandboxOff: true };
  }
};

/**
 * A session's screen as one of its processes (ADR 0020): a PTY of kind `screen` on the session's
 * display, as its person, which holds neither the session nor its workspace. Start and stop are
 * idempotent and serialized per session.
 */
export const makeScreenProcess = <E>(deps: ScreenProcessDeps<E>): ScreenProcess<E> => {
  const { screens, processes, processObservations, passwords, locks } = deps;
  const locked = <A, X>(sessionId: SessionId, effect: Effect.Effect<A, X>) =>
    locks.withLock(sessionId)(effect);
  const live = (processId: Screen["processId"]) =>
    processId === null
      ? Effect.succeed(null)
      : Effect.map(processes.byId(processId), (row) => (row?.exitedAt === null ? row : null));
  const setLife = (screen: Screen, change: ScreenLifeChange) =>
    screens
      .setLife(screen.id, change)
      .pipe(Effect.catchTag("ScreenNotFoundError", () => Effect.void));

  /** Ends what a start with no answer left on `display`; false when the reap did not run. */
  const reaped = (row: SessionProcess, display: DisplayNumber) =>
    Effect.logWarning("screen: a start's answer was lost · reaping").pipe(
      Effect.annotateLogs({ sessionId: row.sessionId, display }),
      Effect.andThen(deps.exec(row, screenReapArgv(display))),
      Effect.map((result) => result.exitCode === 0),
      Effect.orElseSucceed(() => false),
    );

  /** A row without a terminal is a start that never answered: only its display reaches it. */
  const endedRow = (row: SessionProcess, display: DisplayNumber) =>
    Effect.gen(function* () {
      const ended =
        row.sealantSessionId === null
          ? yield* reaped(row, display)
          : yield* deps.close(row.sealantWorkspaceId, row.sealantSessionId);
      if (!ended) {
        yield* deps.notStopped(row);
        return false;
      }
      yield* deps.markExited(row, "stopped");
      return true;
    });

  const follow = (screen: Screen, row: SessionProcess, pty: OpenedSession) =>
    deps.output(pty.workspaceId, pty.id).pipe(
      Stream.map((chunk) => chunk.data),
      Stream.decodeText,
      Stream.splitLines,
      Stream.runForEach((line) => {
        const report = screenReportOf(line);
        if (report === null) return Effect.void;
        return locked(
          screen.sessionId,
          Effect.gen(function* () {
            const now = yield* screens.byId(screen.id);
            const life = now?.processId === row.id ? lifeAfter(now.life, report) : null;
            if (now !== null && life !== null) yield* setLife(now, { life, processId: row.id });
          }),
        );
      }),
      Effect.ignore({
        log: "Warn",
        message: "screen process: the screen's output was not read to its end",
      }),
    );

  const startInLock = (sessionId: SessionId) =>
    Effect.gen(function* () {
      const { session, workspace } = yield* deps.workspaceOf(sessionId);
      const screen = yield* screens.reserve({
        sessionId,
        workspaceId: SealantWorkspaceId.make(workspace.id),
      });
      const running = yield* live(screen.processId);
      const signableHere = passwords.of(sessionId) !== null;
      if (running !== null && STARTED.has(screen.life._tag) && signableHere) return screen;
      if (running !== null && !(yield* endedRow(running, screen.display))) return screen;
      const startAs = yield* deps.startAs(session, workspace);
      const runsAs = session.ownerUserId;
      if (startAs === null || runsAs === null) {
        return yield* new ScreenNeedsPersonError({
          sessionId,
          message: "this workspace cannot give a screen its own person · no screen was started",
        });
      }
      const argv = screenArgv(screen.display, startAs.user, randomUUID());
      const row = yield* processes.create({
        sessionId,
        sealantWorkspaceId: SealantWorkspaceId.make(workspace.id),
        sealantSessionId: null,
        kind: "screen",
        label: "screen",
        argv,
        status: "starting",
        runsAs,
      });
      const starting = yield* screens
        .setLife(screen.id, { life: { _tag: "Starting" }, processId: row.id })
        .pipe(Effect.orDie);
      const openWithFreshPasswords = Effect.suspend(() => {
        passwords.issue(sessionId, runsAs);
        return deps.open(workspace, argv, { user: startAs.user, env: startAs.env });
      });
      const pty = yield* openWithFreshPasswords.pipe(
        Effect.catchIf(lostAnswer, (lost) =>
          Effect.flatMap(reaped(row, screen.display), (reap) =>
            reap ? openWithFreshPasswords : Effect.fail(lost),
          ),
        ),
        // A start that died ends as a refused one does; an interruption (a shutdown) leaves the
        // screen for the next boot to start over.
        onFailureOrDefect((cause) =>
          Effect.gen(function* () {
            passwords.forget(sessionId);
            const error = Cause.findErrorOption(cause);
            if (
              Option.isSome(error) &&
              lostAnswer(error.value) &&
              !(yield* reaped(row, screen.display))
            ) {
              return yield* deps.notStopped(row);
            }
            yield* deps.markExited(row, "exited");
            yield* setLife(starting, { life: { _tag: "Ended", reason: "start-failed" } });
          }),
        ),
      );
      yield* processObservations.setSealantSessionId(row.id, pty.id, SealantRunId.make(pty.runId));
      yield* processes.setStatus(row.id, "running");
      yield* deps.watch({ ...row, sealantSessionId: pty.id, status: "running" });
      // The screen's output lives as long as the screen: built inside the fork and untraced, so
      // the SDK continues no span of the start's with it and the stream sends no trace header
      // (SLNT-1404). What it reports writes the screen's life; nothing here is a unit of work.
      yield* deps.fork(untraced(Effect.suspend(() => follow(starting, row, pty))));
      return starting;
    });

  const start = (sessionId: SessionId) => locked(sessionId, startInLock(sessionId));

  const startWhile = (sessionId: SessionId, wanted: Effect.Effect<boolean>) =>
    locked(
      sessionId,
      Effect.flatMap(wanted, (yes) => (yes ? startInLock(sessionId) : Effect.succeed(null))),
    );

  /** Ends the session's screen; false when its process would not end and still holds the display. */
  const stopped = (sessionId: SessionId, reason: ScreenEndReason) =>
    Effect.gen(function* () {
      const screen = yield* screens.ofSession(sessionId);
      if (screen === null || !STARTED.has(screen.life._tag)) return true;
      const running = yield* live(screen.processId);
      if (running !== null && !(yield* endedRow(running, screen.display))) return false;
      passwords.forget(sessionId);
      yield* setLife(screen, { life: { _tag: "Ended", reason } });
      return true;
    });

  const stop = (sessionId: SessionId, reason: ScreenEndReason) =>
    locked(sessionId, Effect.asVoid(stopped(sessionId, reason)));

  const rekey = (sessionId: SessionId) =>
    locked(
      sessionId,
      Effect.gen(function* () {
        if (passwords.of(sessionId) !== null) return true;
        const screen = yield* screens.ofSession(sessionId);
        const running = screen?.life._tag === "Live" ? yield* live(screen.processId) : null;
        const askedFor = running === null ? null : screenStartOfArgv(running.argv);
        // A start that names none cannot be fenced: it is not signed for.
        if (running === null || running.runsAs === null || askedFor === null) return false;
        const runsAs = running.runsAs;
        const opened: {
          pty: { readonly workspaceId: SealantWorkspaceId; readonly id: string } | null;
        } = { pty: null };
        const signed = yield* Effect.gen(function* () {
          const { session, workspace } = yield* deps.workspaceOf(sessionId);
          const startAs = yield* deps.startAs(session, workspace);
          if (startAs === null) return false;
          passwords.issue(sessionId, runsAs);
          const pty = yield* deps.open(workspace, screenRekeyArgv(askedFor), {
            user: startAs.user,
            env: startAs.env,
          });
          opened.pty = { workspaceId: SealantWorkspaceId.make(workspace.id), id: pty.id };
          return yield* saidRekeyed(deps.output(workspace.id, pty.id));
        }).pipe(
          // One deadline from preparing the terminal to the script's last line.
          Effect.timeoutOption(SCREEN_LIMITS.rekeyMs),
          Effect.map((said) => Option.getOrElse(said, () => false)),
          Effect.catch((error) =>
            Effect.as(
              Effect.logWarning("screen: not signed for again").pipe(
                Effect.annotateLogs({ sessionId, cause: String(error) }),
              ),
              false,
            ),
          ),
        );
        if (signed) return true;
        // What the script was handed is spent: a fetch it makes now is refused.
        passwords.forget(sessionId);
        const { pty } = opened;
        if (pty !== null) {
          const closed = yield* deps
            .close(pty.workspaceId, pty.id)
            .pipe(Effect.timeoutOption(SCREEN_LIMITS.rekeyMs));
          if (!Option.getOrElse(closed, () => false)) {
            yield* Effect.logWarning("screen: a rekey's terminal would not close").pipe(
              Effect.annotateLogs({ sessionId, pty: pty.id }),
            );
          }
        }
        return false;
      }),
    );

  const release = (sessionId: SessionId, screenId: ScreenId) =>
    locked(
      sessionId,
      Effect.gen(function* () {
        if ((yield* screens.ofSession(sessionId))?.id !== screenId) return;
        if (yield* stopped(sessionId, "session-stopped")) yield* screens.release(screenId);
      }),
    );

  const ended = (rows: ReadonlyArray<SessionProcess>, reason: ScreenEndReason) =>
    Effect.forEach(
      rows.filter((row) => row.kind === "screen"),
      (row) =>
        locked(
          row.sessionId,
          Effect.gen(function* () {
            const screen = yield* screens.ofSession(row.sessionId);
            if (screen?.processId !== row.id || !STARTED.has(screen.life._tag)) return;
            passwords.forget(row.sessionId);
            // A process that exits before its display is up is a start that failed.
            const why =
              reason === "process-exited" && screen.life._tag === "Starting"
                ? "start-failed"
                : reason;
            yield* setLife(screen, { life: { _tag: "Ended", reason: why } });
          }),
        ),
      { discard: true },
    );

  return { start, startWhile, stop, rekey, release, ended };
};
