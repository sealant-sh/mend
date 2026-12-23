import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

/**
 * What is left of the Claude login Mend used to keep on this machine
 * (docs/adr/0005-claude-credentials-and-a-grant-of-mends-own.md). `mend connect claude` now makes a
 * setup token instead (claude-setup-token.ts), which never refreshes. An older CLI kept a grant of
 * its own under Mend's config directory: `mend doctor` still reads one, and `mend connect claude`
 * removes it, with the Keychain item a macOS login wrote for it.
 */

/**
 * Where Mend kept its own Claude login before ADR 0008. The server refreshes the login now, so a
 * kept copy soon holds a spent refresh token, and sending it again replaced a good login with a
 * dead one (alpha 2026-10-01). `mend connect claude` removes it; `mend doctor` still reads one
 * left from an older CLI.
 */
export const claudeGrantDir = (home: string): string => path.join(home, "claude-grant");

/**
 * Remove a login directory, and on macOS the Keychain item a login into it wrote
 * (`keychainService`). Nothing of the login stays on this machine.
 */
export const forgetGrant = (configDir: string, platform: string = process.platform): void => {
  fs.rmSync(configDir, { recursive: true, force: true });
  if (platform !== "darwin") return;
  spawnSync(
    "security",
    ["delete-generic-password", "-a", os.userInfo().username, "-s", keychainService(configDir)],
    { stdio: "ignore", timeout: 60_000 },
  );
};

/**
 * The Keychain item a login into `configDir` writes on macOS. Claude Code 2.1.275 builds the
 * service name as `Claude Code-credentials`, plus `-` and the first eight characters of
 * `sha256(configDir)` when `CLAUDE_CONFIG_DIR` is set — so Mend's own directory has its own item
 * and Mend never reads the person's. Decompiled from the shipped bundle and **unverified on a
 * Mac**: if a Mac writes the file instead, the file is found first and this is never used.
 */
export const keychainService = (configDir: string): string => {
  const suffix = createHash("sha256").update(configDir).digest("hex").slice(0, 8);
  return `Claude Code-credentials-${suffix}`;
};

export interface ClaudeCli {
  /** The binary to run; `MEND_CLAUDE_BIN` overrides it, which is also the test seam. */
  readonly bin: string;
  readonly env: Readonly<Record<string, string | undefined>>;
}

export const claudeCli = (
  environment: Readonly<Record<string, string | undefined>> = process.env,
): ClaudeCli => ({
  bin: environment["MEND_CLAUDE_BIN"] ?? "claude",
  env: environment,
});

/** Where a grant was found, so a failure can say where Mend looked. */
export type GrantRead =
  | { readonly kind: "file"; readonly secret: string; readonly path: string }
  | { readonly kind: "keychain"; readonly secret: string; readonly service: string }
  | { readonly kind: "missing"; readonly triedPath: string; readonly triedService: string | null };

/**
 * Read the grant a login wrote into `configDir`: the file first, then — on macOS only — the
 * Keychain item for that directory.
 */
export const readGrant = (configDir: string, platform: string = process.platform): GrantRead => {
  const file = path.join(configDir, ".credentials.json");
  if (fs.existsSync(file)) {
    const secret = fs.readFileSync(file, "utf8").trim();
    if (secret !== "") return { kind: "file", secret, path: file };
  }
  if (platform !== "darwin") return { kind: "missing", triedPath: file, triedService: null };
  const service = keychainService(configDir);
  const result = spawnSync(
    "security",
    ["find-generic-password", "-a", os.userInfo().username, "-w", "-s", service],
    { encoding: "utf8", timeout: 60_000 },
  );
  const secret = typeof result.stdout === "string" ? result.stdout.trim() : "";
  return result.status === 0 && secret !== ""
    ? { kind: "keychain", secret, service }
    : { kind: "missing", triedPath: file, triedService: service };
};
