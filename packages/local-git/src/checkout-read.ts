import { execFile } from "node:child_process";
import * as path from "node:path";

import { SAFE_CONFIG, scrubbed } from "./git.ts";

/**
 * Reads of a checkout that never block the event loop: each git runs as its own process and the
 * caller awaits it, so a process that also reads a protocol on stdin (`mend acp`) keeps reading
 * while git works. Read-only, as a handoff reads: no hooks, no fsmonitor, no filters and no
 * optional locks, so nothing in the checkout runs and its index is not even refreshed.
 */

/** Long enough for a status of a large, cold checkout; finite, so a hung git frees its caller. */
const READ_TIMEOUT_MS = 2 * 60 * 1000;

interface Ran {
  readonly status: number;
  readonly stdout: Buffer;
  readonly stderr: string;
}

/** The error writing to a child's stdin gives when the child closed it or exited. */
const stoppedReading = (error: NodeJS.ErrnoException): boolean =>
  error.code === "EPIPE" || error.code === "ERR_STREAM_DESTROYED";

const run = (
  cwd: string,
  config: ReadonlyArray<string>,
  args: ReadonlyArray<string>,
  signal: AbortSignal | undefined,
  input?: Buffer,
  env: NodeJS.ProcessEnv = scrubbed(process.env),
): Promise<Ran> =>
  new Promise((resolve, reject) => {
    // Set when writing the input failed for a reason other than git having stopped reading.
    let inputFailed: Error | undefined;
    const child = execFile(
      "git",
      [...config.flatMap((pair) => ["-c", pair]), ...args],
      {
        cwd,
        env,
        encoding: "buffer",
        maxBuffer: 1 << 30,
        timeout: READ_TIMEOUT_MS,
        killSignal: "SIGKILL",
        ...(signal === undefined ? {} : { signal }),
      },
      (error, stdout, stderr) => {
        const status = error === null ? 0 : typeof error.code === "number" ? error.code : null;
        if (status === null) reject(error ?? new Error(`git ${args[0] ?? ""} could not run`));
        else if (inputFailed !== undefined) reject(inputFailed);
        else resolve({ status, stdout, stderr: stderr.toString() });
      },
    );
    // A git that exits before reading all its input (a check-ignore that fails at once) breaks
    // the pipe: its exit status and stderr above are the answer. Unhandled, the stream's error
    // would end the whole process.
    child.stdin?.on("error", (error: NodeJS.ErrnoException) => {
      if (!stoppedReading(error)) inputFailed = error;
    });
    child.stdin?.end(input);
  });

const words = (ran: Ran): string =>
  ran.stderr
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "" && !line.startsWith("hint:"))
    .join(" · ") || `exit ${ran.status}`;

/** A checkout's top folder and git directory (a linked worktree's own, not `./.git`). */
export type CheckoutPlace =
  | { readonly _tag: "checkout"; readonly top: string; readonly gitDir: string }
  | { readonly _tag: "not-a-checkout"; readonly words: string };

/** Where the checkout that holds `cwd` is: `cwd` may be any folder inside it. */
export const checkoutPlaceOf = async (
  cwd: string,
  signal?: AbortSignal,
): Promise<CheckoutPlace> => {
  const ran = await run(
    cwd,
    SAFE_CONFIG,
    ["rev-parse", "--show-toplevel", "--absolute-git-dir"],
    signal,
  );
  if (ran.status !== 0) return { _tag: "not-a-checkout", words: words(ran) };
  const [top = "", gitDir = ""] = ran.stdout.toString().split("\n");
  if (top === "" || gitDir === "")
    return { _tag: "not-a-checkout", words: `${cwd} is not inside a work tree` };
  return { _tag: "checkout", top, gitDir: path.resolve(top, gitDir) };
};

/** Where a checkout stands: its HEAD commit, and whether `git status` shows nothing. */
export interface CheckoutStanding {
  readonly head: string | null;
  /** No staged, unstaged or untracked change; ignored files do not count. */
  readonly clean: boolean;
}

/** Every configured filter of the checkout, turned off for this read. */
const filtersOff = async (top: string, signal: AbortSignal | undefined): Promise<Array<string>> => {
  const ran = await run(
    top,
    SAFE_CONFIG,
    ["config", "--name-only", "--get-regexp", "^filter\\."],
    signal,
  );
  // 1: no filter is configured. Anything else is a config git cannot read: refuse rather than
  // read the checkout with filters that may still run.
  if (ran.status === 1) return [];
  if (ran.status !== 0) throw new Error(`git config could not be read · ${words(ran)}`);
  const names = new Set(
    ran.stdout
      .toString()
      .split("\n")
      .filter((key) => key.lastIndexOf(".") > "filter.".length)
      .map((key) => key.slice("filter.".length, key.lastIndexOf("."))),
  );
  return [...names].flatMap((name) => [
    `filter.${name}.clean=`,
    `filter.${name}.process=`,
    `filter.${name}.required=false`,
  ]);
};

/** HEAD and cleanliness of the checkout whose top is `top`; the failure in git's words. */
export const checkoutStandingOf = async (
  top: string,
  signal?: AbortSignal,
): Promise<CheckoutStanding | { readonly _tag: "refused"; readonly words: string }> => {
  const config = [...SAFE_CONFIG, ...(await filtersOff(top, signal))];
  const head = await run(top, config, ["rev-parse", "--verify", "-q", "HEAD^{commit}"], signal);
  const status = await run(
    top,
    config,
    ["status", "--porcelain=v2", "-z", "--untracked-files=normal", "--ignore-submodules=dirty"],
    signal,
  );
  if (status.status !== 0) return { _tag: "refused", words: words(status) };
  return {
    head: head.status === 0 ? head.stdout.toString().trim() : null,
    clean: status.stdout.length === 0,
  };
};

const withoutLiteralPathspecs = (env: Readonly<Record<string, string>>): NodeJS.ProcessEnv =>
  Object.fromEntries(Object.entries(env).filter(([key]) => key !== "GIT_LITERAL_PATHSPECS"));

/**
 * Which of `paths` (relative to the checkout's top) its ignore rules ignore: one
 * `git check-ignore --stdin -z` for all of them. A tracked file is never ignored. Paths the
 * copy is about to write are checked, so a file the person keeps under an ignored name (an
 * editor's settings, a local config) is never replaced by the session's.
 */
export const ignoredOf = async (
  top: string,
  paths: ReadonlyArray<string>,
  signal?: AbortSignal,
): Promise<ReadonlySet<string>> => {
  if (paths.length === 0) return new Set();
  const ran = await run(
    top,
    SAFE_CONFIG,
    ["check-ignore", "--stdin", "-z"],
    signal,
    Buffer.from(`${paths.join("\u0000")}\u0000`),
    // check-ignore takes path names, not pathspecs, and refuses the literal-pathspec switch.
    withoutLiteralPathspecs(scrubbed(process.env)),
  );
  // 1: none of them is ignored.
  if (ran.status === 1) return new Set();
  if (ran.status !== 0) throw new Error(`git check-ignore failed · ${words(ran)}`);
  return new Set(
    ran.stdout
      .toString()
      .split("\u0000")
      .filter((name) => name !== ""),
  );
};

/**
 * The mode `HEAD` holds at `file` (`100644`, `100755`, `120000`), or null when HEAD has none
 * there. The live copy asks it only to tell whether a local symbolic link is the session's
 * starting entry: the listing names a starting blob, not its kind.
 */
export const headModeOf = async (
  top: string,
  file: string,
  signal?: AbortSignal,
): Promise<string | null> => {
  const ran = await run(top, SAFE_CONFIG, ["ls-tree", "-z", "HEAD", "--", file], signal);
  if (ran.status !== 0) throw new Error(`git ls-tree failed · ${words(ran)}`);
  const entry = ran.stdout.toString().split("\u0000")[0] ?? "";
  const mode = entry.split(" ")[0] ?? "";
  return mode === "" ? null : mode;
};
