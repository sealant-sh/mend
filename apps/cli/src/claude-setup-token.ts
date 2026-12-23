import { spawn } from "node:child_process";
import { stripVTControlCharacters } from "node:util";

/**
 * A Claude token of Mend's own, from `claude setup-token`: an OAuth token that lasts a year and
 * never refreshes, so nothing races on refresh and the person's own Claude login stays as it is.
 * Sessions get it as `CLAUDE_CODE_OAUTH_TOKEN`.
 *
 * Verified against Claude Code 2.1.347:
 * - It draws nothing unless its stdin is a terminal. Without one it still opens its sign-in
 *   listener and waits, silently.
 * - With its stdout a pipe it draws each frame whole, one after another, and wraps no line at any
 *   terminal width. So the token is one unbroken run on one line of the last frame.
 * - The sign-in URL it shows is `https://claude.ai/oauth/authorize?…`, inside an OSC 8 hyperlink.
 */

/** Every setup token starts with this. */
export const SETUP_TOKEN_PREFIX = "sk-ant-oat01-";

const SETUP_TOKEN = /sk-ant-oat01-[A-Za-z0-9_-]{20,}/g;

/**
 * The setup token in text Claude printed or a person pasted, or null. Escape codes and every other
 * line are dropped. The last token wins: the frame that shows it is the last one drawn.
 */
export const setupTokenIn = (text: string): string | null =>
  [...stripVTControlCharacters(text).matchAll(SETUP_TOKEN)].at(-1)?.[0] ?? null;

/**
 * A pasted Claude credential as Mend sends it: the setup token alone when the paste holds one (the
 * whole output of `claude setup-token`, say), and anything else unchanged.
 */
export const claudeSecretOf = (pasted: string): string => {
  const trimmed = pasted.trim();
  if (trimmed.startsWith("{")) return trimmed;
  return setupTokenIn(trimmed) ?? trimmed;
};

/**
 * Why there is no token: Claude could not be started, this system has no way to give it a
 * terminal, it exited without one, it finished without printing one, or it was stopped.
 */
export type SetupTokenFailure =
  | "not-started"
  | "needs-terminal"
  | "exited"
  | "no-token"
  | "timeout"
  | "interrupted";

export type SetupTokenOutcome =
  | { readonly kind: "token"; readonly token: string }
  | { readonly kind: "failed"; readonly reason: SetupTokenFailure };

export interface SetupTokenRun {
  readonly bin: string;
  /** The whole environment Claude runs with, its throwaway `CLAUDE_CONFIG_DIR` included. */
  readonly env: Readonly<Record<string, string>>;
  /**
   * Whether this process's stdin is a terminal. Claude then reads the person's keys from it, a
   * pasted code included. Otherwise it runs under `script`, which gives it a terminal of its own
   * that nobody types into, so only the browser's redirect can finish the sign-in.
   */
  readonly terminal: boolean;
  readonly platform: NodeJS.Platform;
  readonly timeoutMs: number | null;
  /** Called with every whole line Claude has printed so far, escape codes removed. */
  readonly onProgress: (text: string) => void;
}

/** Enough for every frame a sign-in draws, a typed code included; more is not Claude. */
const OUTPUT_LIMIT = 1024 * 1024;

const shellQuote = (value: string): string => `'${value.replaceAll("'", `'\\''`)}'`;

/** How Claude is started: straight on this terminal, or under `script` with its output on fd 3. */
const launchOf = (
  run: SetupTokenRun,
): { readonly command: string; readonly args: ReadonlyArray<string> } | null => {
  if (run.terminal) return { command: run.bin, args: ["setup-token"] };
  switch (run.platform) {
    case "linux":
      return {
        command: "script",
        args: ["-qfec", `exec ${shellQuote(run.bin)} setup-token >&3 2>&3`, "/dev/null"],
      };
    case "darwin":
      return {
        command: "script",
        args: ["-q", "/dev/null", "/bin/sh", "-c", 'exec "$0" setup-token >&3 2>&3', run.bin],
      };
    default:
      return null;
  }
};

/** Run `claude setup-token` and take the token it prints. Never prints it. */
export const runSetupToken = (run: SetupTokenRun): Promise<SetupTokenOutcome> => {
  const launch = launchOf(run);
  if (launch === null) return Promise.resolve({ kind: "failed", reason: "needs-terminal" });
  return new Promise((resolve) => {
    // On a terminal Claude stays in this process group, the one the terminal lets read it. Under
    // `script` it gets a group of its own, so a kill reaches `script` and Claude together. Its
    // stdin stays an open pipe: at end of input `script` would type ctrl+d into Claude.
    const child = run.terminal
      ? spawn(launch.command, launch.args, { env: run.env, stdio: ["inherit", "pipe", "pipe"] })
      : spawn(launch.command, launch.args, {
          env: run.env,
          detached: true,
          stdio: ["pipe", "ignore", "ignore", "pipe"],
        });
    let output = "";
    let stopped: "timeout" | "interrupted" | "no-token" | null = null;
    let started = true;
    const kill = () => {
      try {
        if (!run.terminal && child.pid !== undefined) process.kill(-child.pid, "SIGKILL");
        else child.kill("SIGKILL");
      } catch {
        /* Already gone. */
      }
    };
    const stop = (why: "timeout" | "interrupted" | "no-token") => {
      stopped ??= why;
      kill();
    };
    // A closed terminal (SIGHUP) stops the sign-in too, so the caller still tidies up after it.
    const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
    const interrupt = () => stop("interrupted");
    for (const signal of signals) process.once(signal, interrupt);
    const timer = run.timeoutMs === null ? null : setTimeout(() => stop("timeout"), run.timeoutMs);
    const progress = (chunk: Buffer) => {
      output += chunk.toString();
      if (output.length > OUTPUT_LIMIT) {
        stop("no-token");
        return;
      }
      // Whole lines only, so a URL split across two chunks is never read half-written.
      run.onProgress(stripVTControlCharacters(output.slice(0, output.lastIndexOf("\n") + 1)));
    };
    for (const stream of run.terminal ? [child.stdout, child.stderr] : [child.stdio[3]])
      stream?.on("data", progress);
    child.once("error", () => {
      started = false;
    });
    child.once("close", (code) => {
      if (timer !== null) clearTimeout(timer);
      for (const signal of signals) process.removeListener(signal, interrupt);
      if (!started) return resolve({ kind: "failed", reason: "not-started" });
      if (stopped !== null) return resolve({ kind: "failed", reason: stopped });
      const token = setupTokenIn(output);
      if (code !== 0 && token === null) return resolve({ kind: "failed", reason: "exited" });
      resolve(token === null ? { kind: "failed", reason: "no-token" } : { kind: "token", token });
    });
  });
};
