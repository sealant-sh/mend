import { spawn } from "node:child_process";
import * as fs from "node:fs";
import { stripVTControlCharacters } from "node:util";

import {
  AGENT_AUTH_KEYS,
  type AgentAuthProvider,
  agentAuthRefreshToken,
  sameAgentLogin,
} from "@mend/domain/workbench";

import { throwawayLoginDir } from "./login-dir.ts";

/**
 * A ChatGPT login of Mend's own for pi or opencode (docs/adr/0008-one-refresher-for-provider-logins.md):
 * the tool's own sign-in, run against a throwaway directory, its `auth.json` sent to the server and
 * the directory deleted. The laptop keeps no copy, and the person's own pi or opencode login stays
 * as it is: from then on sealant is the only refresher of the one it holds (sealant#823).
 */

/** How one tool signs in: which binary, its arguments, and where it writes its `auth.json`. */
export interface AgentAuthCli {
  readonly provider: AgentAuthProvider;
  /** The binary to run; `MEND_PI_BIN` or `MEND_OPENCODE_BIN` overrides it, also the test seam. */
  readonly bin: string;
  readonly args: ReadonlyArray<string>;
  /** The environment the sign-in runs with, pointed at the throwaway directory `dir`. */
  readonly env: (dir: string) => Readonly<Record<string, string>>;
  /** Where the sign-in writes `auth.json` inside `dir`. */
  readonly authFile: (dir: string) => string;
}

export type AgentAuthGrantResult =
  | { readonly kind: "grant"; readonly secret: string }
  | { readonly kind: "failed"; readonly reason: AgentAuthFailure };

/**
 * Why there is no grant: the tool would not start or did not finish, it finished without writing a
 * ChatGPT login, the login is the one this machine already holds, or it ran out of time.
 */
export type AgentAuthFailure =
  | "not-started"
  | "not-completed"
  | "needs-terminal"
  | "no-login"
  | "same-as-mine"
  | "timeout"
  | "interrupted";

/** What a person reads for each failure, after the provider's name. */
export const agentAuthFailureWords = (provider: AgentAuthProvider, reason: AgentAuthFailure) => {
  const key = AGENT_AUTH_KEYS[provider];
  switch (reason) {
    case "not-started":
      return `${provider}: could not start ${provider} · is it installed?`;
    case "not-completed":
      return `${provider}: the login did not complete`;
    case "needs-terminal":
      return `${provider}: its sign-in needs a terminal on this system · run mend connect ${provider} in one`;
    case "no-login":
      return `${provider}: the login wrote no ChatGPT login (no ${key} entry with a refresh token in auth.json)`;
    case "same-as-mine":
      return (
        `${provider}: that is the same login this machine's ${provider} holds, so both sides would ` +
        "race on refresh · connect it deliberately with --use-my-login"
      );
    case "timeout":
      return `${provider}: the sign-in reached its deadline and was stopped`;
    case "interrupted":
      return `${provider}: the sign-in was stopped`;
  }
};

/** The login the sign-in wrote, checked: a ChatGPT login, and not the one this machine holds. */
const grantOf = (
  cli: AgentAuthCli,
  dir: string,
  personalAuthJson: string | null,
): AgentAuthGrantResult => {
  const file = cli.authFile(dir);
  const secret = fs.existsSync(file) ? fs.readFileSync(file, "utf8").trim() : "";
  if (agentAuthRefreshToken(cli.provider, secret) === null)
    return { kind: "failed", reason: "no-login" };
  if (personalAuthJson !== null && sameAgentLogin(cli.provider, secret, personalAuthJson))
    return { kind: "failed", reason: "same-as-mine" };
  return { kind: "grant", secret };
};

/** The signals that stop a sign-in; the child is killed and the throwaway directory still goes. */
const STOP_SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;

/**
 * Sign the tool in on this terminal, the person answering it directly, and return the new
 * `auth.json`. Ctrl+C stops the tool, not Mend, so the throwaway directory is always deleted.
 */
export const agentAuthGrant = async (input: {
  readonly cli: AgentAuthCli;
  readonly personalAuthJson: string | null;
  readonly say: (line: string) => void;
  /** Where the throwaway directory is made: Mend's own config directory. */
  readonly parent: string;
}): Promise<AgentAuthGrantResult> => {
  const { cli } = input;
  const dir = throwawayLoginDir(input.parent, `${cli.provider}-login-`);
  try {
    input.say(
      `  Mend needs its own ${cli.provider} ChatGPT login; it is sent to your server and not kept here`,
    );
    input.say(`  your own ${cli.provider} login stays as it is`);
    const ended = await new Promise<"done" | "failed" | "not-started" | "interrupted">(
      (resolve) => {
        let interrupted = false;
        // The terminal sends Ctrl+C to the whole group: the tool stops, and Mend tidies up.
        const interrupt = () => {
          interrupted = true;
        };
        for (const signal of STOP_SIGNALS) process.on(signal, interrupt);
        const child = spawn(cli.bin, cli.args, { stdio: "inherit", env: cli.env(dir) });
        let started = true;
        child.once("error", () => {
          started = false;
        });
        child.once("close", (code) => {
          for (const signal of STOP_SIGNALS) process.removeListener(signal, interrupt);
          resolve(
            !started ? "not-started" : interrupted ? "interrupted" : code === 0 ? "done" : "failed",
          );
        });
      },
    );
    if (ended === "not-started") return { kind: "failed", reason: "not-started" };
    if (ended === "interrupted") return { kind: "failed", reason: "interrupted" };
    if (ended === "failed") return { kind: "failed", reason: "not-completed" };
    return grantOf(cli, dir, input.personalAuthJson);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
};

/** Enough for every line a sign-in prints; more is not the tool. */
const OUTPUT_LIMIT = 256 * 1024;

const shellQuote = (value: string): string => `'${value.replaceAll("'", `'\\''`)}'`;

/**
 * pi refuses to sign in unless stdin and stdout are a terminal, so with none here the tool runs
 * under `script`, which gives it a terminal of its own that nobody types into. Its output comes
 * back on `script`'s stdout. Null where there is no `script` Mend knows how to drive.
 */
const underTerminal = (
  cli: AgentAuthCli,
  platform: NodeJS.Platform,
): { readonly command: string; readonly args: ReadonlyArray<string> } | null => {
  const line = [cli.bin, ...cli.args].map(shellQuote).join(" ");
  switch (platform) {
    case "linux":
      return { command: "script", args: ["-qfec", `exec ${line}`, "/dev/null"] };
    case "darwin":
      return { command: "script", args: ["-q", "/dev/null", "/bin/sh", "-c", `exec ${line}`] };
    default:
      return null;
  }
};

/**
 * Sign the tool in with no person at this terminal (`--json`): under a terminal of its own, its
 * output read for the sign-in URL and code (`onProgress`, whole lines only), stopped at
 * `timeoutMs`. The throwaway directory is deleted however it ends.
 */
export const agentAuthGrantUnattended = async (input: {
  readonly cli: AgentAuthCli;
  readonly personalAuthJson: string | null;
  readonly parent: string;
  readonly timeoutMs: number;
  readonly platform: NodeJS.Platform;
  readonly onProgress: (text: string) => void;
}): Promise<AgentAuthGrantResult> => {
  const { cli } = input;
  const launch = underTerminal(cli, input.platform);
  if (launch === null) return { kind: "failed", reason: "needs-terminal" };
  const dir = throwawayLoginDir(input.parent, `${cli.provider}-login-`);
  try {
    const ended = await new Promise<AgentAuthFailure | "done">((resolve) => {
      // A group of its own, so a kill reaches `script` and the tool together. Its stdin stays an
      // open pipe: at end of input `script` would type ctrl+d into the tool.
      const child = spawn(launch.command, launch.args, {
        env: cli.env(dir),
        detached: true,
        stdio: ["pipe", "pipe", "pipe"],
      });
      let output = "";
      let stopped: "timeout" | "interrupted" | "not-completed" | null = null;
      let started = true;
      const stop = (why: "timeout" | "interrupted" | "not-completed") => {
        stopped ??= why;
        try {
          if (child.pid !== undefined) process.kill(-child.pid, "SIGKILL");
        } catch {
          /* Already gone. */
        }
      };
      const interrupt = () => stop("interrupted");
      for (const signal of STOP_SIGNALS) process.once(signal, interrupt);
      const timer = setTimeout(() => stop("timeout"), input.timeoutMs);
      const progress = (chunk: Buffer) => {
        output += chunk.toString();
        if (output.length > OUTPUT_LIMIT) {
          stop("not-completed");
          return;
        }
        input.onProgress(stripVTControlCharacters(output.slice(0, output.lastIndexOf("\n") + 1)));
      };
      child.stdout.on("data", progress);
      child.stderr.on("data", progress);
      child.once("error", () => {
        started = false;
      });
      child.once("close", () => {
        clearTimeout(timer);
        for (const signal of STOP_SIGNALS) process.removeListener(signal, interrupt);
      });
      const outcomeOf = (code: number | null): AgentAuthFailure | "done" =>
        !started ? "not-started" : (stopped ?? (code === 0 ? "done" : "not-completed"));
      child.once("close", (code) => resolve(outcomeOf(code)));
    });
    if (ended !== "done") return { kind: "failed", reason: ended };
    return grantOf(cli, dir, input.personalAuthJson);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
};
