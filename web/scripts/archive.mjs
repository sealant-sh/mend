#!/usr/bin/env node
// The mend-web archive: a build of the console (`pnpm build`'s dist) as `mend-web/`, which
// `mend server start` finds next to mend and gives the server. Run as
// `node scripts/archive.mjs dist OUT_DIR`; writes OUT_DIR/mend-web-<build>.tar.gz and prints its
// path. The same build makes the same archive, byte for byte: names sorted, times and owners
// fixed, gzip without a name or time.

import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const [dist = "dist", outDir = "."] = process.argv.slice(2);
const manifest = JSON.parse(readFileSync(join(dist, "manifest.json"), "utf8"));
if (typeof manifest.build !== "string" || !/^[A-Za-z0-9._-]+$/.test(manifest.build)) {
  process.stderr.write(`archive: ${dist}/manifest.json names no build: run pnpm build first\n`);
  process.exit(1);
}
const stage = mkdtempSync(join(tmpdir(), "mend-web-archive-"));
try {
  cpSync(dist, join(stage, "mend-web"), { recursive: true });
  mkdirSync(outDir, { recursive: true });
  const tarPath = resolve(outDir, `mend-web-${manifest.build}.tar`);
  execFileSync("tar", ["--sort=name", "--mtime=@0", "--owner=0", "--group=0", "--numeric-owner", "--mode=u+rw,go+r,go-w", "-cf", tarPath, "-C", stage, "mend-web"]);
  execFileSync("gzip", ["-n", "-9", "-f", tarPath]);
  process.stdout.write(`${tarPath}.gz\n`);
} finally {
  rmSync(stage, { recursive: true, force: true });
}
