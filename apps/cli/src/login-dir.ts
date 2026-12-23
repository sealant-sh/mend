import * as fs from "node:fs";
import * as path from "node:path";

/**
 * A private directory for one provider login (docs/adr/0008-one-refresher-for-provider-logins.md):
 * the login is written here, sent to the server and the directory deleted. Under Mend's own config
 * directory rather than the system temp directory: Codex refuses to create its helper binaries
 * under a temp directory and warns on every login.
 */
export const throwawayLoginDir = (parent: string, prefix: string): string => {
  fs.mkdirSync(parent, { recursive: true, mode: 0o700 });
  const dir = fs.mkdtempSync(path.join(parent, prefix));
  fs.chmodSync(dir, 0o700);
  return dir;
};

/**
 * What a provider's login process inherits: enough to run and open a browser, and none of the
 * credentials in this shell (`ANTHROPIC_API_KEY`, `CLAUDE_CODE_OAUTH_TOKEN`, `OPENAI_API_KEY`).
 */
const LAUNCH_KEYS = [
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "TMPDIR",
  "TMP",
  "TEMP",
  "LANG",
  "LC_ALL",
  "TERM",
  "BROWSER",
  "DISPLAY",
  "WAYLAND_DISPLAY",
  "XDG_RUNTIME_DIR",
  "DBUS_SESSION_BUS_ADDRESS",
  "SystemRoot",
];

export const providerLaunchEnv = (
  environment: Readonly<Record<string, string | undefined>>,
): Record<string, string> => {
  const env: Record<string, string> = {};
  for (const key of LAUNCH_KEYS) {
    const value = environment[key];
    if (value !== undefined) env[key] = value;
  }
  return env;
};
