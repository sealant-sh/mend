import * as os from "node:os";
import * as path from "node:path";

import type { AgentAuthCli } from "./agent-auth-grant.ts";
import { providerLaunchEnv } from "./login-dir.ts";

/**
 * pi's own ChatGPT login, for `mend connect pi` (agent-auth-grant.ts): `pi auth login
 * openai-codex --no-browser`, its device-code sign-in, run against a throwaway
 * `PI_CODING_AGENT_DIR`, so the `openai-codex` entry it writes there is Mend's alone.
 */
export const piCli = (
  environment: Readonly<Record<string, string | undefined>> = process.env,
): AgentAuthCli => ({
  provider: "pi",
  bin: environment["MEND_PI_BIN"] ?? "pi",
  args: ["auth", "login", "openai-codex", "--no-browser"],
  env: (dir) => ({ ...providerLaunchEnv(environment), PI_CODING_AGENT_DIR: dir }),
  authFile: (dir) => path.join(dir, "auth.json"),
});

/** pi's agent directory on this machine: `$PI_CODING_AGENT_DIR`, or `~/.pi/agent`. */
const personalPiAgentDir = (environment: Readonly<Record<string, string | undefined>>): string => {
  const configured = environment["PI_CODING_AGENT_DIR"];
  return configured === undefined || configured === ""
    ? path.join(os.homedir(), ".pi", "agent")
    : configured;
};

/** This machine's own pi `auth.json`, the one `--use-my-login` sends and a new login must differ from. */
export const personalPiAuthPath = (
  environment: Readonly<Record<string, string | undefined>> = process.env,
): string => path.join(personalPiAgentDir(environment), "auth.json");
