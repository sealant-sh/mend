import * as os from "node:os";
import * as path from "node:path";

import type { AgentAuthCli } from "./agent-auth-grant.ts";
import { providerLaunchEnv } from "./login-dir.ts";

/**
 * opencode's own ChatGPT login, for `mend connect opencode` (agent-auth-grant.ts): `opencode auth
 * login --provider openai --method "ChatGPT Pro/Plus (headless)"`, its device-code sign-in, run
 * with a throwaway `HOME` and XDG directories, so the `openai` entry it writes into
 * `$XDG_DATA_HOME/opencode/auth.json` is Mend's alone and nothing reaches the person's own.
 */
export const opencodeCli = (
  environment: Readonly<Record<string, string | undefined>> = process.env,
): AgentAuthCli => ({
  provider: "opencode",
  bin: environment["MEND_OPENCODE_BIN"] ?? "opencode",
  args: ["auth", "login", "--provider", "openai", "--method", "ChatGPT Pro/Plus (headless)"],
  env: (dir) => ({
    ...providerLaunchEnv(environment),
    HOME: dir,
    XDG_DATA_HOME: path.join(dir, "data"),
    XDG_CONFIG_HOME: path.join(dir, "config"),
    XDG_STATE_HOME: path.join(dir, "state"),
    XDG_CACHE_HOME: path.join(dir, "cache"),
  }),
  authFile: (dir) => path.join(dir, "data", "opencode", "auth.json"),
});

/** This machine's own opencode `auth.json`: under `$XDG_DATA_HOME`, or `~/.local/share`. */
export const personalOpencodeAuthPath = (
  environment: Readonly<Record<string, string | undefined>> = process.env,
): string => {
  const data = environment["XDG_DATA_HOME"];
  return path.join(
    data === undefined || data === "" ? path.join(os.homedir(), ".local", "share") : data,
    "opencode",
    "auth.json",
  );
};
