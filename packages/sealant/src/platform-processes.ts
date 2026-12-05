import { untraced } from "@mend/telemetry";
import type { WorkspaceForward } from "@sealant/sdk";
import { Sealant } from "@sealant/sdk";
import {
  ActingOwner,
  type AttachedSession,
  getRunScrollbackOp,
  getRunTimelineOp,
  getSessionOutputOp,
  type SessionAttachError,
  type SessionOutputChunk,
  Sessions,
  Workspaces,
} from "@sealant/sdk/effect";
import { Effect, Scope, Stream } from "effect";
import * as Context from "effect/Context";

import { SealantPlatformError } from "./errors.ts";
import { openWorkspaceForward } from "./forward.ts";
import {
  type PersonExecOptions,
  type PersonSessionOptions,
  personProcessRefusal,
  withProcessUser,
} from "./person-layout.ts";
import { facadeRequestPriority } from "./request-priority.ts";
import {
  type PlatformCall,
  platformFailure,
  toPlatformError,
  wrap,
  facadeFor,
} from "./platform-call.ts";
import { publicConfigOf } from "./platform-call.ts";
import {
  type SessionOutputPage,
  type PlatformSession,
  type WorkspaceExecSyncReading,
  type OpenedSession,
  type WorkspaceExecReading,
  type WorkspaceForwardTarget,
} from "./platform-readings.ts";
import type { SealantRunsShape } from "./platform-runs.ts";

/** Processes in a workspace: PTY and pipe sessions opened, attached, written to and closed, commands run, forwards dialled, and a git diff read there. */
export interface SealantProcessesShape {
  /** Open an interactive PTY or pipe session in a workspace — a durable platform resource. */
  readonly openSession: (
    workspaceId: string,
    argv: ReadonlyArray<string>,
    options?: PersonSessionOptions,
  ) => Effect.Effect<OpenedSession, SealantPlatformError>;
  /**
   * A UDP datagram pipe into the workspace, where one WS frame is exactly one datagram: one held
   * WebSocket per pipe. The target is loopback or `docker`, the workspace-scoped Docker sidecar
   * where inner compose publishes its ports. TCP goes through `openForward`.
   */
  readonly forwardUdp: (
    workspaceId: string,
    port: number,
    host: "127.0.0.1" | "docker",
  ) => Effect.Effect<WorkspaceForward, SealantPlatformError>;
  /**
   * The workspace a dial forwards into (`WorkspaceForwardTarget`), read once for the caller's
   * scope: its loopback attempt and a sidecar attempt after it open on the one read. Fails with
   * the platform's 404 for a workspace sealant does not know. UDP stays on `forwardUdp`.
   */
  readonly forwardTarget: (
    workspaceId: string,
  ) => Effect.Effect<WorkspaceForwardTarget, SealantPlatformError, Scope.Scope>;
  /** Sequence-addressed, read-only PTY output. Cursors remain decimal strings. */
  readonly sessionOutput: (
    sessionId: string,
    options: { readonly from: string; readonly limit: string },
  ) => Effect.Effect<SessionOutputPage, SealantPlatformError>;
  /**
   * The session as the control plane reports it now (`Sessions.get`): one read by id, with no
   * workspace read first.
   */
  readonly sessionStatus: (
    workspaceId: string,
    sessionId: string,
  ) => Effect.Effect<PlatformSession, SealantPlatformError>;
  /**
   * A `pty` or `pipe` session attached over one WebSocket for the scope's lifetime
   * (`Sessions.attach`): stdin, stdout, signals and the session's end on one held socket, reopened
   * from the next sequence after a cut so output arrives once, in order.
   */
  readonly attachSession: (
    workspaceId: string,
    sessionId: string,
    options?: { readonly fromSequence?: bigint },
  ) => Effect.Effect<AttachedSession, SessionAttachError | SealantPlatformError, Scope.Scope>;
  /**
   * A session's output as it is written (`Sessions.output`, sealant's journal-tailed SSE stream),
   * read only: from `fromSequence` (inclusive, journal numbering, as `attachSession` counts), then
   * live, ending at the session's end. A settled session's output is replayed from its record,
   * then ends. A cut is reopened from the next sequence; a refusal (its status kept) fails it.
   */
  readonly sessionOutputStream: (
    workspaceId: string,
    sessionId: string,
    options?: { readonly fromSequence?: bigint },
  ) => Stream.Stream<SessionOutputChunk, SealantPlatformError>;
  /** Sends input to a session in one request (`Sessions.write`): keystrokes, or stdin for a pipe. */
  readonly writeSession: (
    workspaceId: string,
    sessionId: string,
    data: Uint8Array | string,
  ) => Effect.Effect<void, SealantPlatformError>;
  /** Hangs the session up (`Sessions.close`): its process ends; its record stays. */
  readonly closeSession: (
    workspaceId: string,
    sessionId: string,
  ) => Effect.Effect<void, SealantPlatformError>;
  /**
   * One short command in one request (`Workspaces.execSync`): a probe, `git status`, a small read.
   * Its output stops at 64 KiB a stream (`truncated` says so); a command whose output a caller
   * needs whole runs through `exec`. A run that did not complete fails with `exec_failed`.
   */
  readonly execSync: (
    workspaceId: string,
    argv: readonly string[],
    options?: PersonExecOptions,
  ) => Effect.Effect<WorkspaceExecSyncReading, SealantPlatformError>;
  /**
   * A deterministic command run (`Workspaces.exec`), recorded into a run record like any process,
   * answered with its whole output once the run settled. The exit code is a check datum, not an
   * error — the effect fails only when execution machinery broke (`exec_failed`).
   */
  readonly exec: (
    workspaceId: string,
    argv: readonly string[],
    options?: PersonExecOptions,
  ) => Effect.Effect<WorkspaceExecReading, SealantPlatformError>;
  /**
   * The committed diff between two shas, read from git in the workspace — the source of truth for
   * what a change contains.
   */
  readonly diffCommits: (
    workspaceId: string,
    base: string,
    head: string,
  ) => Effect.Effect<
    {
      readonly diff: string;
      readonly files: ReadonlyArray<{
        readonly path: string;
        readonly additions: number;
        readonly deletions: number;
      }>;
    },
    SealantPlatformError
  >;
}

/**
 * Processes in a workspace: PTY and pipe sessions opened, attached, written to and closed, commands run, forwards dialled, and a git diff read there. Every call about a workspace is made as the person who created it, for whoever may work in
 * it (`SealantPlatformByWorkspaceCreator`, in `@mend/sessions`).
 */
export class SealantProcesses extends Context.Service<SealantProcesses, SealantProcessesShape>()(
  "@mend/sealant/SealantProcesses",
) {}

/**
 * `SealantProcesses` as the principal in context and nothing more (principal.ts). Only the rule's own
 * layer (`SealantPlatformByWorkspaceCreator`, in `@mend/sessions`) reads it.
 */
export class PrincipalSealantProcesses extends Context.Service<PrincipalSealantProcesses, SealantProcessesShape>()(
  "@mend/sealant/PrincipalSealantProcesses",
) {}

/** The `exec`'d command's process: of the processes its run started, the first that matches. */
const commandProcessIdOf = (
  entries: ReadonlyArray<{
    readonly processId?: string | undefined;
    readonly executionId?: string | undefined;
    readonly ref?: unknown;
  }>,
  runId: string,
  executable: string,
): string | undefined => {
  // A process stamped with another execution is never it (SLNT-956); untagged entries count only
  // when no entry carries this run's id.
  const own = entries.filter((entry) => entry.executionId === runId);
  const candidates =
    own.length > 0 ? own : entries.filter((entry) => entry.executionId === undefined);
  const match = candidates.find(
    (entry) =>
      typeof entry.ref === "object" &&
      entry.ref !== null &&
      Reflect.get(entry.ref, "executable") === executable,
  );
  return (match ?? candidates[0])?.processId;
};

/** `SealantProcesses` as the owner `call` acts for. Building one is a handful of closures. */
export const makeProcesses = (call: PlatformCall, runs: SealantRunsShape): SealantProcessesShape => {
  const { asOwner, details, onFacade, requireProcessUserRoutes, ownerOf, env, sdk, reading } = call;

  const waitRun = runs.waitRun;
  // A process asked for as a user starts as that user (sealant refuses where it cannot, before
  // anything starts), never as root in its place.
  const openSession = Effect.fn("SealantProcesses.openSession")(
    (workspaceId: string, argv: ReadonlyArray<string>, options?: PersonSessionOptions) =>
      withProcessUser(options, (sdkOptions) => {
        const request = {
          workspaceId,
          argv: [...argv],
          ...(sdkOptions?.cwd === undefined ? {} : { cwd: sdkOptions.cwd }),
          ...(sdkOptions?.env === undefined ? {} : { env: sdkOptions.env }),
          ...(sdkOptions?.cols === undefined ? {} : { cols: sdkOptions.cols }),
          ...(sdkOptions?.rows === undefined ? {} : { rows: sdkOptions.rows }),
          ...(sdkOptions?.term === undefined ? {} : { term: sdkOptions.term }),
          ...(sdkOptions?.mode === undefined ? {} : { mode: sdkOptions.mode }),
          ...(sdkOptions?.metadata === undefined ? {} : { metadata: { ...sdkOptions.metadata } }),
        };
        const user = sdkOptions?.user;
        const opened =
          user === undefined
            ? asOwner(() => Effect.flatMap(Sessions, (sessions) => sessions.open(request)))
            : requireProcessUserRoutes(user).pipe(
                Effect.andThen(
                  asOwner(() =>
                    Effect.flatMap(Sessions, (sessions) =>
                      sessions.openAsUser({ ...request, user }),
                    ),
                  ),
                ),
              );
        return opened.pipe(
          Effect.map(
            (wire): OpenedSession => ({
              id: wire.sessionId,
              workspaceId: wire.workspaceId,
              runId: wire.runId,
              mode: wire.mode ?? request.mode ?? "pty",
            }),
          ),
        );
      }).pipe(Effect.mapError(personProcessRefusal)),
  );
  // The forward's own socket outlives this call: its facade is closed once the forward ends.
  const forwardUdp = (workspaceId: string, port: number, host: "127.0.0.1" | "docker") =>
    Effect.gen(function* () {
      const ownerUserId = yield* ownerOf;
      const priority = yield* facadeRequestPriority;
      const sealant = new Sealant(publicConfigOf(env, ownerUserId, priority));
      const close = () => {
        sealant.close().catch(() => undefined);
      };
      return yield* wrap(async () => {
        const workspace = await sealant.workspaces.get(workspaceId);
        return workspace.forward(port, { host, protocol: "udp" });
      }).pipe(
        Effect.tap((forward) =>
          Effect.sync(() => {
            forward.closed.then(close, close);
          }),
        ),
        // Refused, died or abandoned by its caller: no forward holds the facade, so it closes.
        Effect.onError(() => Effect.sync(close)),
      );
    });
  // Forwards are composed on the facade alone: one facade and one read per dial, closed with the
  // caller's scope, after every forward opened on it.
  const forwardTarget = Effect.fn("SealantProcesses.forwardTarget")(function* (workspaceId: string) {
    const sealant = yield* facadeFor(env, yield* ownerOf);
    const workspace = yield* wrap(() => sealant.workspaces.get(workspaceId));
    return {
      workspaceId,
      open: (port, destination, options) =>
        openWorkspaceForward(workspace, port, destination, options, toPlatformError),
    } satisfies WorkspaceForwardTarget;
  });
  const sessionOutput = Effect.fn("SealantProcesses.sessionOutput")(
    (sessionId: string, options: { readonly from: string; readonly limit: string }) =>
      asOwner((ownerUserId) => getSessionOutputOp(sessionId, { ownerUserId, ...options })),
  );
  // The workspace places the session for the caller rule (`byWorkspaceCreator`); sealant needs
  // only the session's id.
  const sessionStatus = Effect.fn("SealantProcesses.sessionStatus")(
    (_workspaceId: string, sessionId: string) =>
      asOwner(() => Effect.flatMap(Sessions, (sessions) => sessions.get(sessionId))),
  );
  const attachSession = (
    _workspaceId: string,
    sessionId: string,
    options?: { readonly fromSequence?: bigint },
  ) =>
    Effect.flatMap(ownerOf, (ownerUserId) =>
      Effect.flatMap(Sessions, (sessions) =>
        sessions.attach(sessionId, {
          ownerUserId,
          ...(options?.fromSequence === undefined ? {} : { fromSequence: options.fromSequence }),
        }),
      ).pipe(Effect.provideContext(sdk)),
    ).pipe(Effect.withSpan("SealantProcesses.attachSession"));
  const sessionOutputStream = (
    _workspaceId: string,
    sessionId: string,
    options?: { readonly fromSequence?: bigint },
  ): Stream.Stream<SessionOutputChunk, SealantPlatformError> =>
    Stream.unwrap(
      Effect.map(ownerOf, (ownerUserId) =>
        Stream.unwrap(
          Effect.map(Sessions, (sessions) =>
            sessions.output(
              sessionId,
              options?.fromSequence === undefined ? {} : { fromSequence: options.fromSequence },
            ),
          ),
        ).pipe(
          Stream.mapError(
            (error) =>
              new SealantPlatformError({
                code: error._tag,
                status: error.status ?? null,
                message: error.message,
                cause: error,
              }),
          ),
          Stream.provideService(ActingOwner, ownerUserId),
          Stream.provideContext(sdk),
        ),
      ),
    );
  const writeSession = Effect.fn("SealantProcesses.writeSession")(
    (_workspaceId: string, sessionId: string, data: Uint8Array | string) =>
      asOwner(() => Effect.flatMap(Sessions, (sessions) => sessions.write(sessionId, data))),
  );
  const closeSession = Effect.fn("SealantProcesses.closeSession")(
    (_workspaceId: string, sessionId: string) =>
      asOwner(() => Effect.flatMap(Sessions, (sessions) => sessions.close(sessionId))).pipe(
        Effect.asVoid,
      ),
  );
  const execSync = Effect.fn("SealantProcesses.execSync")(function* (
    workspaceId: string,
    argv: readonly string[],
    options?: PersonExecOptions,
  ) {
    const [executable, ...args] = argv;
    if (executable === undefined || executable === "") {
      return yield* platformFailure("invalid_argv", "execSync needs at least the executable.");
    }
    const commands = [
      { executable, args, ...(options?.cwd === undefined ? {} : { cwd: options.cwd }) },
    ];
    const user = options?.user;
    const answered = yield* asOwner(() =>
      Effect.flatMap(Workspaces, (workspaces) =>
        user === undefined
          ? workspaces.execSync(workspaceId, { commands })
          : workspaces.execSyncAsUser(workspaceId, { commands, user: user.name }),
      ),
    ).pipe(Effect.mapError(personProcessRefusal));
    // As for `exec`: a run that did not complete means its exit code cannot be trusted.
    if (answered.run.status !== "completed") {
      return yield* platformFailure(
        "exec_failed",
        `Workspace exec run ${answered.run.runId} did not complete: ${answered.run.errorMessage ?? `it is ${answered.run.status}`}`,
      );
    }
    const [result] = answered.results;
    return {
      exitCode: result?.exitCode ?? null,
      stdout: result?.stdout ?? "",
      stderr: result?.stderr ?? "",
      truncated: result?.truncated ?? false,
      runId: answered.run.runId,
    } satisfies WorkspaceExecSyncReading;
  });
  /** One output stream of the exec'd process, whole, as text. */
  const scrollbackText = (runId: string, processId: string, stream: "stdout" | "stderr") =>
    asOwner((ownerUserId) => getRunScrollbackOp(runId, { ownerUserId, processId, stream })).pipe(
      Effect.map((response) => Buffer.from(response.contentBase64, "base64").toString("utf8")),
    );
  // One recorded run per command, settled by `Runs.wait` (woken by the run's events), then its
  // process's whole output read from the record. Untraced so setup commands never fill a launch
  // trace with their reads (SLNT-1438): every caller wraps its own work in a named Mend span.
  const exec = (workspaceId: string, argv: readonly string[], options?: PersonExecOptions) =>
    Effect.gen(function* () {
      const [executable, ...args] = argv;
      if (executable === undefined || executable === "") {
        return yield* platformFailure(
          "invalid_argv",
          "exec requires argv with at least the executable.",
        );
      }
      const commands = [
        { executable, args, ...(options?.cwd === undefined ? {} : { cwd: options.cwd }) },
      ];
      const user = options?.user;
      if (user !== undefined) yield* requireProcessUserRoutes(user.name);
      const registered = yield* asOwner(() =>
        Effect.flatMap(Workspaces, (workspaces) =>
          user === undefined
            ? workspaces.exec(workspaceId, { commands })
            : workspaces.execAsUser(workspaceId, { commands, user: user.name }),
        ),
      );
      const runId = registered.runId;
      const settled = yield* waitRun(runId);
      // "completed" means every command executed and was recorded — anything else means the
      // machinery broke and the exit code cannot be trusted, which IS the error case.
      if (settled.status !== "completed") {
        return yield* platformFailure(
          "exec_failed",
          `Workspace exec run ${runId} did not complete: ${settled.errorMessage ?? `it is ${settled.status}`}`,
        );
      }
      const started = yield* asOwner((ownerUserId) =>
        getRunTimelineOp(runId, { ownerUserId, kinds: "processStarted" }),
      );
      const processId = commandProcessIdOf(started, runId, executable);
      // The two reads are independent: one round trip of waiting, not two.
      const [stdout, stderr] = yield* Effect.all(
        processId === undefined
          ? [Effect.succeed(""), Effect.succeed("")]
          : [
              scrollbackText(runId, processId, "stdout"),
              scrollbackText(runId, processId, "stderr"),
            ],
        { concurrency: "unbounded" },
      );
      return {
        exitCode: settled.exitCode ?? -1,
        stdout,
        stderr,
        runId,
      } satisfies WorkspaceExecReading;
    }).pipe(untraced, Effect.mapError(personProcessRefusal));
  const diffCommits = Effect.fnUntraced(function* (
    workspaceId: string,
    base: string,
    head: string,
  ) {
    const range = `${base}..${head}`;
    const unified = yield* exec(workspaceId, ["git", "diff", range]);
    // `--numstat` gives exact per-file counts (tab-separated: adds, dels, path), in one request;
    // a change too wide for its bound is read whole through the run's record instead.
    const numstatArgv = ["git", "diff", "--numstat", range];
    const short = yield* execSync(workspaceId, numstatArgv);
    const numstat = short.truncated ? yield* exec(workspaceId, numstatArgv) : short;
    const files = numstat.stdout
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line !== "")
      .map((line) => {
        const [adds, dels, ...rest] = line.split("\t");
        return {
          path: rest.join("\t"),
          additions: Number(adds) || 0,
          deletions: Number(dels) || 0,
        };
      })
      .filter((file) => file.path !== "");
    return { diff: unified.stdout, files };
  });

  return {
    openSession,
    forwardUdp,
    forwardTarget,
    sessionOutput,
    sessionStatus,
    attachSession,
    sessionOutputStream,
    writeSession,
    closeSession,
    execSync,
    exec,
    diffCommits,
  };
};

/**
 * `SealantProcesses` through `current`, read at each call: for whichever principal is in context
 * (`SealantClients.forPrincipal`), failing with `NO_PRINCIPAL` before anything is sent.
 */
export const processesVia = (current: Effect.Effect<SealantProcessesShape, SealantPlatformError>): SealantProcessesShape => {
  const via = <A, E = SealantPlatformError, R = never>(
    call: (client: SealantProcessesShape) => Effect.Effect<A, E | SealantPlatformError, R>,
  ): Effect.Effect<A, E | SealantPlatformError, R> => Effect.flatMap(current, call);
  const viaStream = <A>(
    call: (client: SealantProcessesShape) => Stream.Stream<A, SealantPlatformError>,
  ): Stream.Stream<A, SealantPlatformError> => Stream.unwrap(Effect.map(current, call));
  return {
        openSession: (workspaceId, argv, options) =>
          via((c) => c.openSession(workspaceId, argv, options)),
        forwardUdp: (workspaceId, port, host) => via((c) => c.forwardUdp(workspaceId, port, host)),
        forwardTarget: (workspaceId) => via((c) => c.forwardTarget(workspaceId)),
        sessionOutput: (sessionId, options) => via((c) => c.sessionOutput(sessionId, options)),
        sessionStatus: (workspaceId, sessionId) =>
          via((c) => c.sessionStatus(workspaceId, sessionId)),
        attachSession: (workspaceId, sessionId, options) =>
          via((c) => c.attachSession(workspaceId, sessionId, options)),
        sessionOutputStream: (workspaceId, sessionId, options) =>
          viaStream((c) => c.sessionOutputStream(workspaceId, sessionId, options)),
        writeSession: (workspaceId, sessionId, data) =>
          via((c) => c.writeSession(workspaceId, sessionId, data)),
        closeSession: (workspaceId, sessionId) =>
          via((c) => c.closeSession(workspaceId, sessionId)),
        execSync: (workspaceId, argv, options) =>
          via((c) => c.execSync(workspaceId, argv, options)),
        exec: (workspaceId, argv, options) => via((c) => c.exec(workspaceId, argv, options)),
        diffCommits: (workspaceId, base, head) =>
          via((c) => c.diffCommits(workspaceId, base, head)),
  };
};
