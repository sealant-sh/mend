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

const run = (
  cwd: string,
  config: ReadonlyArray<string>,
  args: ReadonlyArray<string>,
  signal: AbortSignal | undefined,
): Promise<Ran> =>
  new Promise((resolve, reject) => {
    execFile(
      "git",
      [...config.flatMap((pair) => ["-c", pair]), ...args],
      {
        cwd,
        env: scrubbed(process.env),
        encoding: "buffer",
        maxBuffer: 1 << 30,
        timeout: READ_TIMEOUT_MS,
        killSignal: "SIGKILL",
        ...(signal === undefined ? {} : { signal }),
      },
      (error, stdout, stderr) => {
        const status = error === null ? 0 : typeof error.code === "number" ? error.code : null;
        if (status === null) reject(error ?? new Error(`git ${args[0] ?? ""} could not run`));
        else resolve({ status, stdout, stderr: stderr.toString() });
      },
    );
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
  // 1: no filter is configured.
  if (ran.status !== 0) return [];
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
