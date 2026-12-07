import { type ChildProcess, type ChildProcessByStdio, execFile, spawn } from "node:child_process";
import { finished, type Readable } from "node:stream";

import { redactRepositoryUrl, redactUrlCredentials } from "@mend/domain/workbench";
import { Context, Effect, Predicate, Result, Scheduler, Schema } from "effect";

import { callbackWithChildEnvironment, type ChildEnvironmentShape } from "./child-environment.ts";
import { type GitProgress, gitProgressReader, withoutGitProgress } from "./git-progress.ts";

/** A git invocation that exited nonzero (or could not run at all). */
export class GitError extends Schema.TaggedError<GitError>()("GitError", {
  args: Schema.Array(Schema.String),
  cwd: Schema.String,
  exitCode: Schema.NullOr(Schema.Int),
  stderr: Schema.String,
  /** The signal that ended git, when one did: the OOM killer's `SIGKILL`, a shutdown's `SIGTERM`. */
  signal: Schema.optionalKey(Schema.String),
  /**
   * Node's code when git's run failed outside git itself: `ERR_CHILD_PROCESS_STDIO_MAXBUFFER`
   * (git printed more than the buffer holds and was killed), `ENOENT`, `EAGAIN`, `EMFILE`…
   */
  code: Schema.optionalKey(Schema.String),
  /** The requested base, when this is the refusal of a base the store does not know after a fetch. */
  unknownBase: Schema.optionalKey(Schema.String),
}) {}

/**
 * A `GitError` with no credential in it: a remote URL in the args (a clone's source) or in git's
 * own words keeps its host and path and loses its userinfo. The error reaches logs and responses.
 */
const gitError = (fields: ConstructorParameters<typeof GitError>[0]): GitError =>
  new GitError({
    ...fields,
    args: fields.args.map(redactRepositoryUrl),
    stderr: redactUrlCredentials(fields.stderr),
  });

interface ExecFailure {
  readonly code?: number | string | null;
  readonly signal?: string | null;
  readonly message?: string;
}

/** What ended a git run besides its exit code: the signal, Node's own code. */
const endedBy = (failure: ExecFailure) => ({
  ...(typeof failure.signal === "string" ? { signal: failure.signal } : {}),
  ...(typeof failure.code === "string" ? { code: failure.code } : {}),
});

/**
 * Words in git's stderr that name the Mend host's resources — its disk, memory, descriptors,
 * permissions, a file it could not open — rather than anything a repository holds. They win over
 * `GIT_CONTENT_REJECTION`: `could not read …: Input/output error` is the disk.
 */
const HOST_RESOURCE =
  /no space left on device|disk quota exceeded|file too large|too many open files|cannot allocate memory|out of memory|resource temporarily unavailable|read-only file system|input\/output error|permission denied|unable to create temporary file|mmap failed|cannot open existing pack|unable to write|short write|interrupted system call|bus error/i;

/**
 * What `git index-pack --verify` says of a pack whose bytes it rejects, and `git rev-list
 * --objects --missing=error` of a closure missing an object (collected from git 2.52–2.55: a
 * flipped byte, a truncated pack, a bad trailer, junk after it, a wrong signature, an index of
 * another pack, an object a tip needs that no pack holds).
 */
const GIT_CONTENT_REJECTION =
  /pack has bad object|inflate returned|serious inflate inconsistency|pack is corrupted|pack has junk|pack signature mismatch|pack version \d+ unsupported|unresolved delta|early EOF|premature end of pack|file '[^']*' validation error|does not match index|non-monotonic index|index file .* is too small|bad index version|delta base offset|unknown object type|collision found|fsck error|missing (?:blob|tree|commit|tag) object|bad (?:blob |tree |commit |tag )?object|invalid (?:blob|tree|commit|tag) object|expected type|not all child objects/i;

/**
 * What `git rev-list --objects --missing=error` says of a closure missing a parent commit (git
 * 2.55: `error: Could not read <id>`, then `fatal: Failed to traverse parents of commit <id>`).
 * Content only on git's own `fatal` exit, 128 (review 2026-09-28 (14) #4): the same words with
 * another exit, or with a host word beside them, are not read as the content's.
 */
const GIT_MISSING_PARENT = /could not read [0-9a-f]{40,64}\b|failed to traverse parents/i;

/** An exit git chose itself: no signal ended it and Node's run did not fail around it. */
const gitChoseExit = (error: GitError): boolean =>
  error.exitCode !== null && error.signal === undefined && error.code === undefined;

/**
 * Whether a failed git run said something about the content it read — a pack's bytes, a
 * closure's objects — rather than that the Mend host could not finish it (review 2026-09-28 (13)
 * #1). Only an exit git chose, with words `GIT_CONTENT_REJECTION` knows (or, on exit 128, words
 * naming a missing parent: `GIT_MISSING_PARENT`) and none naming a host resource, is about
 * content. A signal (the OOM killer), Node's own failure (the output buffer, the spawn), a full
 * disk, a descriptor limit — or words not known here — say nothing about the content: a check
 * that ended so concluded nothing.
 */
export const gitRejectsContent = (error: GitError): boolean =>
  gitChoseExit(error) &&
  !HOST_RESOURCE.test(error.stderr) &&
  (GIT_CONTENT_REJECTION.test(error.stderr) ||
    (error.exitCode === 128 && GIT_MISSING_PARENT.test(error.stderr)));

/**
 * A failed git run neither list explains (review 2026-09-28 (14) #4): git chose its exit, and its
 * words name neither a host resource nor a content rejection known here. Not the content's on one
 * ask — but the same words from the same check, ask after ask, are git's answer about the content,
 * and the caller may bound how often it asks (`CaptureChannel`'s plan check).
 */
export const gitExitUnexplained = (error: GitError): boolean =>
  gitChoseExit(error) && !HOST_RESOURCE.test(error.stderr) && !gitRejectsContent(error);

/** The pinned identity every store git call starts from; `env` overrides it (a landing's owner). */
const gitProcessEnv = (
  base: ChildEnvironmentShape,
  env: Record<string, string> | undefined,
): NodeJS.ProcessEnv => ({
  ...base,
  GIT_AUTHOR_NAME: "mend",
  GIT_AUTHOR_EMAIL: "mend@localhost",
  GIT_COMMITTER_NAME: "mend",
  GIT_COMMITTER_EMAIL: "mend@localhost",
  ...env,
});

/**
 * Run git with args in cwd; resolve with trimmed stdout. Identity is pinned so
 * checkpoint commits never depend on the machine's git config. Deliberately
 * `node:child_process` — the store must not grow platform dependencies.
 * `okExitCodes` treats listed nonzero exits as success (`git diff --no-index`
 * exits 1 when the files differ — that IS the result, not a failure).
 */
export const git = (
  args: ReadonlyArray<string>,
  cwd: string,
  env?: Record<string, string>,
  okExitCodes?: ReadonlyArray<number>,
  /** Bytes written to git's stdin, then closed (`pack-objects` reads its object list there). */
  stdin?: string | Uint8Array,
): Effect.Effect<string, GitError> =>
  callbackWithChildEnvironment<string, GitError>((resume, environment) => {
    // Git may stop reading its stdin and exit (index-pack refusing a pack's header): the write
    // then fails with EPIPE. The run settles once both git and the write have ended, and git's
    // own exit decides; a write git left unread fails only a run git says succeeded.
    let exited: Result.Result<string, GitError> | undefined;
    let fed: NodeJS.ErrnoException | null | undefined = stdin === undefined ? null : undefined;
    const settle = () => {
      if (exited === undefined || fed === undefined) return;
      if (Result.isFailure(exited)) resume(Effect.fail(exited.failure));
      else if (fed !== null) resume(Effect.fail(stdinFailure(args, cwd, fed)));
      else resume(Effect.succeed(exited.success));
    };
    const child = execFile(
      "git",
      [...args],
      { cwd, maxBuffer: 64 * 1024 * 1024, env: gitProcessEnv(environment, env) },
      (error, stdout, stderr) => {
        exited = gitExit(args, cwd, okExitCodes, error, stdout, stderr);
        settle();
      },
    );
    if (stdin !== undefined && child.stdin !== null) {
      finished(child.stdin, (error) => {
        fed = error ?? null;
        settle();
      });
      child.stdin.end(stdin);
    }
    return Effect.sync(() => child.kill());
  });

/**
 * `git()` for a long transfer run with `--progress`: each progress line git prints goes to
 * `onProgress` as it arrives, and a failure's stderr keeps what git said besides counting.
 */
export const gitReportingProgress = (
  args: ReadonlyArray<string>,
  cwd: string,
  env: Record<string, string> | undefined,
  onProgress: (progress: GitProgress) => void,
): Effect.Effect<string, GitError> =>
  callbackWithChildEnvironment<string, GitError>((resume, environment) => {
    const read = gitProgressReader(onProgress);
    const child = execFile(
      "git",
      [...args],
      { cwd, maxBuffer: 64 * 1024 * 1024, env: gitProcessEnv(environment, env) },
      (error, stdout, stderr) => {
        const exited = gitExit(args, cwd, undefined, error, stdout, withoutGitProgress(stderr));
        resume(
          Result.isFailure(exited) ? Effect.fail(exited.failure) : Effect.succeed(exited.success),
        );
      },
    );
    child.stderr?.on("data", (chunk: unknown) => read(String(chunk)));
    return Effect.sync(() => child.kill());
  });

/** How a `git()` run ended, from `execFile`'s callback. */
const gitExit = (
  args: ReadonlyArray<string>,
  cwd: string,
  okExitCodes: ReadonlyArray<number> | undefined,
  error: Error | null,
  stdout: string,
  stderr: string,
): Result.Result<string, GitError> => {
  if (error === null) return Result.succeed(stdout.replace(/\n$/, ""));
  const failure = error as ExecFailure;
  const exitCode = typeof failure.code === "number" ? failure.code : null;
  if (exitCode !== null && okExitCodes !== undefined && okExitCodes.includes(exitCode)) {
    // The callback's stdout, not error.stdout — execFile only attaches
    // output to the error in its promisified form.
    return Result.succeed(stdout.replace(/\n$/, ""));
  }
  return Result.fail(
    gitError({
      args: [...args],
      cwd,
      exitCode,
      stderr: (stderr === "" ? (failure.message ?? "") : stderr).trim(),
      ...endedBy(failure),
    }),
  );
};

/** Git exited 0 but its stdin could not be written in full: Node's write failed, git did not. */
const stdinFailure = (
  args: ReadonlyArray<string>,
  cwd: string,
  error: NodeJS.ErrnoException,
): GitError =>
  gitError({
    args: [...args],
    cwd,
    exitCode: null,
    stderr: `git's stdin was not written in full: ${error.message}`,
    ...(typeof error.code === "string" ? { code: error.code } : {}),
  });

/**
 * The commit `ref` names, or null when git proves it names none: `rev-parse --verify --quiet`
 * exits 1 and prints nothing. Any other ending (Node's `EMFILE`, a corrupt object, a signal) is
 * that run's own error, never a missing ref.
 */
export const gitCommitOf = (ref: string, cwd: string): Effect.Effect<string | null, GitError> =>
  callbackWithChildEnvironment<string | null, GitError>((resume, environment) => {
    const args = ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`];
    const child = execFile(
      "git",
      args,
      { cwd, env: gitProcessEnv(environment, undefined) },
      (error, stdout, stderr) => {
        if (error === null) {
          resume(Effect.succeed(stdout.trim()));
          return;
        }
        const exitCode = typeof error.code === "number" ? error.code : null;
        const signal = typeof error.signal === "string" ? error.signal : null;
        if (exitCode === 1 && signal === null && stdout === "" && stderr === "") {
          resume(Effect.succeed(null));
          return;
        }
        resume(
          Effect.fail(
            gitError({
              args,
              cwd,
              exitCode,
              stderr: (stderr === "" ? error.message : stderr).trim(),
              ...(signal === null ? {} : { signal }),
              ...(typeof error.code === "string" ? { code: error.code } : {}),
            }),
          ),
        );
      },
    );
    return Effect.sync(() => child.kill());
  });

/**
 * Run git with args in cwd; resolve with stdout as bytes, untouched — for output that names paths
 * (`ls-tree -z`), which are bytes and need not be UTF-8, or carries file contents
 * (`cat-file --batch`). `stdin` is written to git, then closed, as `git()` does.
 */
export const gitBytes = (
  args: ReadonlyArray<string>,
  cwd: string,
  stdin?: string | Uint8Array,
): Effect.Effect<Buffer, GitError> =>
  callbackWithChildEnvironment<Buffer, GitError>((resume, environment) => {
    let exited: Result.Result<Buffer, GitError> | undefined;
    let fed: NodeJS.ErrnoException | null | undefined = stdin === undefined ? null : undefined;
    const settle = () => {
      if (exited === undefined || fed === undefined) return;
      if (Result.isFailure(exited)) resume(Effect.fail(exited.failure));
      else if (fed !== null) resume(Effect.fail(stdinFailure(args, cwd, fed)));
      else resume(Effect.succeed(exited.success));
    };
    const child = execFile(
      "git",
      [...args],
      {
        cwd,
        maxBuffer: 256 * 1024 * 1024,
        env: gitProcessEnv(environment, undefined),
        encoding: "buffer",
      },
      (error, stdout, stderr) => {
        exited =
          error === null
            ? Result.succeed(stdout)
            : Result.fail(
                gitError({
                  args: [...args],
                  cwd,
                  exitCode: typeof error.code === "number" ? error.code : null,
                  stderr: (stderr.length > 0 ? stderr.toString("utf8") : error.message).trim(),
                  ...endedBy(error),
                }),
              );
        settle();
      },
    );
    if (stdin !== undefined && child.stdin !== null) {
      finished(child.stdin, (error) => {
        fed = error ?? null;
        settle();
      });
      child.stdin.end(stdin);
    }
    return Effect.sync(() => child.kill());
  });

/**
 * Run git and keep at most `maxBytes` of its stdout, untouched: for reading the start of a blob
 * without holding a large one in memory. Git is stopped once enough was read.
 */
export const gitHead = (
  args: ReadonlyArray<string>,
  cwd: string,
  maxBytes: number,
): Effect.Effect<Buffer, GitError> =>
  callbackWithChildEnvironment<Buffer, GitError>((resume, environment) => {
    const child = spawn("git", [...args], { cwd, env: gitProcessEnv(environment, undefined) });
    const chunks: Array<Buffer> = [];
    const errors: Array<Buffer> = [];
    let kept = 0;
    let enough = false;
    child.stdout.on("data", (chunk: Buffer) => {
      if (enough) return;
      const room = maxBytes - kept;
      chunks.push(chunk.byteLength > room ? chunk.subarray(0, room) : chunk);
      kept += Math.min(room, chunk.byteLength);
      if (kept >= maxBytes) {
        enough = true;
        child.kill();
      }
    });
    child.stderr.on("data", (chunk: Buffer) => errors.push(chunk));
    child.on("error", (error) =>
      resume(
        Effect.fail(new GitError({ args: [...args], cwd, exitCode: null, stderr: error.message })),
      ),
    );
    child.on("close", (code) => {
      if (enough || code === 0) {
        resume(Effect.succeed(Buffer.concat(chunks)));
        return;
      }
      resume(
        Effect.fail(
          new GitError({
            args: [...args],
            cwd,
            exitCode: code,
            stderr: Buffer.concat(errors).toString("utf8").trim(),
          }),
        ),
      );
    });
    return Effect.sync(() => child.kill());
  });

/** What one git call printed and how it exited, whatever the exit code. */
export interface GitOutput {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

/**
 * Run git and keep both streams and the exit code, failing only when git could not run at all.
 * For the calls whose answer is on both streams even when git exits nonzero: `push --porcelain`
 * prints each ref's status on stdout and the remote's own words (`remote: …`) on stderr.
 */
export const gitOutput = (
  args: ReadonlyArray<string>,
  cwd: string,
  env?: Record<string, string>,
): Effect.Effect<GitOutput, GitError> =>
  callbackWithChildEnvironment<GitOutput, GitError>((resume, environment) => {
    const child = execFile(
      "git",
      [...args],
      { cwd, maxBuffer: 64 * 1024 * 1024, env: gitProcessEnv(environment, env) },
      (error, stdout, stderr) => {
        if (error === null) {
          resume(Effect.succeed({ exitCode: 0, stdout, stderr: redactUrlCredentials(stderr) }));
          return;
        }
        const failure = error as ExecFailure;
        if (typeof failure.code === "number") {
          resume(
            Effect.succeed({
              exitCode: failure.code,
              stdout,
              stderr: redactUrlCredentials(stderr),
            }),
          );
          return;
        }
        resume(
          Effect.fail(
            gitError({
              args: [...args],
              cwd,
              exitCode: null,
              stderr: (stderr === "" ? (failure.message ?? "") : stderr).trim(),
              ...endedBy(failure),
            }),
          ),
        );
      },
    );
    return Effect.sync(() => child.kill());
  });

/** How a git run that concluded nothing ended, in a few words: its signal, code, exit, last line. */
export const gitHostFaultWords = (error: GitError): string =>
  [
    error.signal === undefined ? null : `signal ${error.signal}`,
    error.code ?? null,
    error.exitCode === null ? null : `exit ${error.exitCode}`,
    error.stderr.split("\n").at(-1) ?? null,
  ]
    .filter((part) => part !== null && part !== "")
    .join(" · ");

/** How much of a quiet run's stderr is kept: its tail, where git's `fatal:` line is. */
const QUIET_STDERR_BYTES = 64 * 1024;

/**
 * Run git for its exit alone: stdout is discarded as git writes it, never buffered, so a walk
 * whose output has no bound (`rev-list --objects` over a repository of millions of objects prints
 * 41 bytes an object) cannot overrun a buffer and be killed for it (review 2026-09-28 (13) #1:
 * 1.7M objects print 70 MB, past `git`'s 64 MiB). Succeeds with the count of bytes git printed;
 * fails as `git` does, keeping the tail of stderr.
 */
/** What a capped git run printed: its stdout up to the cap, and whether the cap cut it. */
export interface CappedOutput {
  readonly stdout: string;
  readonly cut: boolean;
}

/** `CappedOutput` as git wrote it, for output that carries file names: bytes, not text. */
export interface CappedBytes {
  readonly stdout: Buffer;
  readonly cut: boolean;
}

/**
 * Stop a capped run: git and whatever it started (an external diff, a filter), as one process
 * group, so nothing of it outlives the answer. Git was started as the group's leader.
 */
const stopGroup = (child: ChildProcess) => {
  if (child.pid === undefined) return;
  try {
    process.kill(-child.pid, "SIGTERM");
  } catch {
    child.kill();
  }
};

/**
 * `gitCapped`, as bytes. Git runs as the leader of its own process group, which the cap, the
 * deadline and interruption stop whole: a child git started would otherwise keep the output
 * pipes open past the answer.
 */
export const gitCappedBytes = (
  args: ReadonlyArray<string>,
  cwd: string,
  maxBytes: number,
  deadlineMs?: number,
): Effect.Effect<CappedBytes, GitError> =>
  Effect.contextWith((context: Context.Context<never>) =>
    callbackWithChildEnvironment<CappedBytes, GitError>((resume, environment) => {
      const chunks: Array<Buffer> = [];
      let kept = 0;
      let cut = false;
      let stderr = Buffer.alloc(0);
      let settled = false;
      // Node throws for a refusal it meets at once (E2BIG, a command line past the host's limit)
      // and emits the rest (ENOENT) as an error: both answer as git failing to run.
      let child: ChildProcessByStdio<null, Readable, Readable>;
      try {
        child = spawn("git", [...args], {
          cwd,
          env: gitProcessEnv(environment, undefined),
          stdio: ["ignore", "pipe", "pipe"],
          detached: true,
        });
      } catch (error) {
        const code = Predicate.hasProperty(error, "code") ? error.code : undefined;
        resume(
          Effect.fail(
            new GitError({
              args: [...args],
              cwd,
              exitCode: null,
              stderr: error instanceof Error ? error.message : String(error),
              ...(typeof code === "string" ? { code } : {}),
            }),
          ),
        );
        return;
      }
      // Armed now, on this fiber's Clock, in a fiber that never yields before its sleep registers.
      // A forked deadline arms only once the scheduler starts it: git could finish past the bound
      // and answer whole.
      const disarm =
        deadlineMs === undefined
          ? undefined
          : Effect.runCallbackWith(Context.add(context, Scheduler.PreventSchedulerYield, true))(
              Effect.sleep(deadlineMs).pipe(
                Effect.andThen(
                  Effect.sync(() => {
                    cut = true;
                    stopGroup(child);
                  }),
                ),
              ),
            );
      const settle = (effect: Effect.Effect<CappedBytes, GitError>) => {
        if (settled) return;
        settled = true;
        disarm?.();
        resume(effect);
      };
      child.stdout.on("data", (chunk: Buffer) => {
        if (cut) return;
        const room = maxBytes - kept;
        if (chunk.length > room) {
          chunks.push(chunk.subarray(0, room));
          kept = maxBytes;
          cut = true;
          stopGroup(child);
          return;
        }
        chunks.push(chunk);
        kept += chunk.length;
      });
      child.stderr.on("data", (chunk: Buffer) => {
        const joined = Buffer.concat([stderr, chunk]);
        stderr = joined.subarray(Math.max(0, joined.length - QUIET_STDERR_BYTES));
      });
      child.on("error", (error: NodeJS.ErrnoException) =>
        settle(
          Effect.fail(
            new GitError({
              args: [...args],
              cwd,
              exitCode: null,
              stderr: error.message,
              ...(typeof error.code === "string" ? { code: error.code } : {}),
            }),
          ),
        ),
      );
      child.on("close", (exitCode, signal) => {
        const stdout = Buffer.concat(chunks);
        if (cut) {
          settle(Effect.succeed({ stdout, cut: true }));
          return;
        }
        if (exitCode === 0) {
          settle(Effect.succeed({ stdout, cut: false }));
          return;
        }
        settle(
          Effect.fail(
            new GitError({
              args: [...args],
              cwd,
              exitCode,
              stderr: stderr.toString("utf8").trim(),
              ...(signal === null ? {} : { signal }),
            }),
          ),
        );
      });
      return Effect.sync(() => {
        disarm?.();
        stopGroup(child);
      });
    }),
  );

/**
 * Run git and keep at most `maxBytes` of its stdout: past them, or past `deadlineMs` when given,
 * git is stopped and the output so far answers, marked `cut`. For output whose size the caller
 * cannot know beforehand (a diff, a search), so a large or slow one is a bounded answer rather
 * than Node's output-buffer failure or a request left running.
 */
export const gitCapped = (
  args: ReadonlyArray<string>,
  cwd: string,
  maxBytes: number,
  deadlineMs?: number,
): Effect.Effect<CappedOutput, GitError> =>
  gitCappedBytes(args, cwd, maxBytes, deadlineMs).pipe(
    Effect.map(({ stdout, cut }) => ({
      stdout: cut ? stdout.toString("utf8") : stdout.toString("utf8").replace(/\n$/, ""),
      cut,
    })),
  );

export const gitQuiet = (
  args: ReadonlyArray<string>,
  cwd: string,
): Effect.Effect<number, GitError> =>
  callbackWithChildEnvironment<number, GitError>((resume, environment) => {
    let printed = 0;
    let stderr = Buffer.alloc(0);
    let settled = false;
    const settle = (effect: Effect.Effect<number, GitError>) => {
      if (settled) return;
      settled = true;
      resume(effect);
    };
    const child = spawn("git", [...args], {
      cwd,
      env: gitProcessEnv(environment, undefined),
      stdio: ["ignore", "pipe", "pipe"],
    });
    child.stdout.on("data", (chunk: Buffer) => {
      printed += chunk.length;
    });
    child.stderr.on("data", (chunk: Buffer) => {
      const joined = Buffer.concat([stderr, chunk]);
      stderr = joined.subarray(Math.max(0, joined.length - QUIET_STDERR_BYTES));
    });
    child.on("error", (error: NodeJS.ErrnoException) =>
      settle(
        Effect.fail(
          gitError({
            args: [...args],
            cwd,
            exitCode: null,
            stderr: error.message,
            ...(typeof error.code === "string" ? { code: error.code } : {}),
          }),
        ),
      ),
    );
    child.on("close", (exitCode, signal) => {
      if (exitCode === 0) {
        settle(Effect.succeed(printed));
        return;
      }
      settle(
        Effect.fail(
          gitError({
            args: [...args],
            cwd,
            exitCode,
            stderr: stderr.toString("utf8").trim(),
            ...(signal === null ? {} : { signal }),
          }),
        ),
      );
    });
    return Effect.sync(() => child.kill());
  });
