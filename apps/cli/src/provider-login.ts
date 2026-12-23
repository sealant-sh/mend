import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { stripVTControlCharacters } from "node:util";

import { claudeCli } from "./claude-grant.ts";
import { runSetupToken } from "./claude-setup-token.ts";
import { codexCli, sameCodexLogin } from "./codex-grant.ts";
import { writeCommandEvent, type CommandResult } from "./command-result.ts";
import { providerLaunchEnv, throwawayLoginDir } from "./login-dir.ts";
import { isTerminal } from "./terminal.ts";

type ProviderGrant =
  | { readonly kind: "grant"; readonly secret: string }
  | { readonly kind: "result"; readonly result: CommandResult<never> };

export const providerAuthorizeUrl = (provider: "claude" | "codex", text: string): string | null => {
  for (const [candidate] of stripVTControlCharacters(text).matchAll(/https:\/\/[^\s<>"]+/g)) {
    try {
      const url = new URL(candidate);
      if (url.username !== "" || url.password !== "") continue;
      if (
        provider === "claude" &&
        ["claude.ai", "console.anthropic.com", "platform.claude.com"].includes(url.hostname) &&
        url.pathname === "/oauth/authorize"
      )
        return url.href;
      if (
        provider === "codex" &&
        url.hostname === "auth.openai.com" &&
        ["/codex/device", "/device"].includes(url.pathname)
      )
        return url.href;
    } catch {
      /* Provider progress is not a protocol. Only recognized authorization URLs leave it. */
    }
  }
  return null;
};

const refusal = (
  provider: "claude" | "codex",
  status: "timeout" | "failed",
  code: string,
  message: string,
): ProviderGrant => ({
  kind: "result",
  result: {
    status,
    error: {
      code,
      message,
      fix: `Run mend connect ${provider} --json again, or pipe a key with --api-key.`,
    },
  },
});

/** Say the sign-in URL once, as the one event a JSON caller may show the person. */
const authorizeEvents = (provider: "claude" | "codex") => {
  let last = "";
  return (text: string) => {
    const url = providerAuthorizeUrl(provider, text);
    const code =
      provider === "codex" ? /^\s*([A-Z0-9]{4}-[A-Z0-9]{4,5})\s*$/m.exec(text)?.[1] : undefined;
    const event = JSON.stringify({ url, code });
    if (url === null || event === last) return;
    last = event;
    writeCommandEvent(
      { event: "authorize", provider, url, ...(code === undefined ? {} : { code }) },
      (line) => {
        process.stdout.write(line);
      },
    );
  };
};

/**
 * A Claude token of Mend's own, from `claude setup-token` (claude-setup-token.ts). Claude runs
 * against a throwaway `CLAUDE_CONFIG_DIR`, so nothing it writes reaches the person's own.
 */
const claudeSetupTokenLogin = async (input: {
  readonly parent: string;
  readonly timeoutMs: number;
}): Promise<ProviderGrant> => {
  const cli = claudeCli();
  const home = throwawayLoginDir(input.parent, "claude-login-");
  try {
    const outcome = await runSetupToken({
      bin: cli.bin,
      env: { ...providerLaunchEnv(cli.env), CLAUDE_CONFIG_DIR: home },
      terminal: isTerminal(process.stdin),
      platform: process.platform,
      timeoutMs: input.timeoutMs,
      onProgress: authorizeEvents("claude"),
    });
    switch (outcome.kind) {
      case "token":
        return { kind: "grant", secret: outcome.token };
      case "failed":
        switch (outcome.reason) {
          case "timeout":
            return refusal(
              "claude",
              "timeout",
              "timeout",
              "Provider sign-in reached its deadline. The login process was stopped.",
            );
          case "needs-terminal":
            return refusal(
              "claude",
              "failed",
              "provider_login_needs_terminal",
              "Claude's sign-in needs a terminal on this system. Run mend connect claude in one.",
            );
          case "no-token":
            return refusal(
              "claude",
              "failed",
              "provider_login_missing",
              "Claude finished without printing a setup token.",
            );
          case "not-started":
          case "exited":
          case "interrupted":
            return refusal(
              "claude",
              "failed",
              "provider_login_failed",
              "Provider sign-in did not complete. Check that the provider CLI is installed.",
            );
        }
    }
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
};

export const providerLogin = async (input: {
  readonly provider: "claude" | "codex";
  readonly parent: string;
  readonly timeoutMs: number;
  /** This machine's own Codex login, so a sign-in that reused it is refused. */
  readonly personalSecret: string | null;
}): Promise<ProviderGrant> => {
  if (input.provider === "claude") return claudeSetupTokenLogin(input);
  const cli = codexCli();
  const home = throwawayLoginDir(input.parent, "codex-login-");
  const env = { ...providerLaunchEnv(cli.env), CODEX_HOME: home };
  let timedOut = false;
  let interrupted = false;
  try {
    const status = await new Promise<number | null>((resolve) => {
      const child = spawn(cli.bin, ["login", "--device-auth"], {
        env,
        detached: process.platform !== "win32",
        stdio: ["ignore", "pipe", "pipe"],
      });
      const kill = () => {
        try {
          if (process.platform === "win32" || child.pid === undefined) child.kill("SIGKILL");
          else process.kill(-child.pid, "SIGKILL");
        } catch {
          /* The process may have already closed. */
        }
      };
      const interrupt = () => {
        interrupted = true;
        kill();
      };
      process.once("SIGINT", interrupt);
      process.once("SIGTERM", interrupt);
      const timer = setTimeout(() => {
        timedOut = true;
        kill();
      }, input.timeoutMs);
      const authorize = authorizeEvents("codex");
      let output = "";
      const progress = (chunk: Buffer) => {
        output += chunk.toString();
        if (output.length > 64 * 1024) {
          kill();
          return;
        }
        authorize(stripVTControlCharacters(output.slice(0, output.lastIndexOf("\n") + 1)));
      };
      child.stdout.on("data", progress);
      child.stderr.on("data", progress);
      child.once("error", () => {
        /* Close still fires and owns cleanup. */
      });
      child.once("close", () => {
        clearTimeout(timer);
        process.removeListener("SIGINT", interrupt);
        process.removeListener("SIGTERM", interrupt);
      });
      child.once("close", resolve);
    });
    if (timedOut)
      return refusal(
        "codex",
        "timeout",
        "timeout",
        "Provider sign-in reached its deadline. The login process was stopped.",
      );
    if (interrupted || status !== 0)
      return refusal(
        "codex",
        "failed",
        "provider_login_failed",
        "Provider sign-in did not complete. Check that the provider CLI is installed.",
      );
    const file = path.join(home, "auth.json");
    const secret = fs.existsSync(file) ? fs.readFileSync(file, "utf8").trim() : null;
    if (secret === null || secret === "")
      return refusal(
        "codex",
        "failed",
        "provider_login_missing",
        "The provider did not save its new login.",
      );
    if (input.personalSecret !== null && sameCodexLogin(secret, input.personalSecret))
      return refusal(
        "codex",
        "failed",
        "provider_login_shared",
        "The provider reused this machine's login. Use --use-my-login only with the person's explicit permission.",
      );
    return { kind: "grant", secret };
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
};
