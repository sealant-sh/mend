import { execFileSync } from "node:child_process";
import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { BUILDS } from "./builds.ts";
import { STATES_DIR } from "./sheet.ts";

const web = fileURLToPath(new URL("..", import.meta.url));

/**
 * Two builds of the console, the same sources under two names, as a server upgraded under an open
 * page would serve them. `MEND_E2E_REUSE_BUILDS=1` keeps builds an earlier run made, and
 * `MEND_E2E_KEEP_STATES=1` the pictures it took.
 */
export default function globalSetup(): void {
  // Each run's pictures are its own, unless a run of a few states asks to keep the others'.
  if (process.env["MEND_E2E_KEEP_STATES"] !== "1") rmSync(STATES_DIR, { recursive: true, force: true });
  for (const [id, dir] of Object.entries(BUILDS)) {
    if (process.env["MEND_E2E_REUSE_BUILDS"] === "1" && existsSync(join(dir, "manifest.json"))) continue;
    rmSync(dir, { recursive: true, force: true });
    execFileSync("pnpm", ["exec", "vite", "build", "--outDir", dir, "--emptyOutDir", "--logLevel", "warn"], { cwd: web, stdio: "inherit", env: { ...process.env, MEND_BUILD_ID: id } });
    execFileSync("node", ["scripts/manifest.mjs", dir], { cwd: web, stdio: "inherit" });
  }
}
