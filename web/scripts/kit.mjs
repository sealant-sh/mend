#!/usr/bin/env node
// The kit in `web/ui` is a copy of `packages/ui` from today's Mend (`main`), at the commit in
// `web/ui/UPSTREAM.json`. That file holds the SHA-256 of each copied file as it is at that commit,
// so a change made here shows, and every change must say why.
//
//   node scripts/kit.mjs check            lists what differs from the commit; fails on a change
//                                         with no reason, or a reason for a file that is the same
//   node scripts/kit.mjs copy PATH...     copies files of packages/ui at the commit (needs the
//                                         commit in this repository: git fetch origin main)
//
// PATH is relative to packages/ui, as `src/components/ui/button.tsx`.

import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const kit = join(here, "..", "ui");
const upstreamFile = join(kit, "UPSTREAM.json");

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

const readUpstream = () => JSON.parse(readFileSync(upstreamFile, "utf8"));

const writeUpstream = (u) => {
  const sorted = (o) => Object.fromEntries(Object.entries(o).sort(([a], [b]) => a.localeCompare(b)));
  writeFileSync(upstreamFile, `${JSON.stringify({ ...u, files: sorted(u.files), changed: sorted(u.changed) }, null, 2)}\n`);
};

/** What differs from the commit: each file's state, and the problems that fail the check. */
export const compare = (upstream, read) => {
  const differs = [];
  const problems = [];
  for (const [path, hash] of Object.entries(upstream.files)) {
    const bytes = read(path);
    if (bytes === null) {
      problems.push(`${path} is listed in UPSTREAM.json and missing: copy it again, or take it out of the list`);
      continue;
    }
    const same = sha256(bytes) === hash;
    const reason = upstream.changed[path];
    if (!same) differs.push(path);
    if (!same && (reason === undefined || reason.trim() === "")) {
      problems.push(`${path} differs from ${upstream.commit.slice(0, 12)} and says no reason: add one under "changed" in web/ui/UPSTREAM.json, or copy it again`);
    }
    if (same && reason !== undefined) {
      problems.push(`${path} is the same as at ${upstream.commit.slice(0, 12)}, but "changed" gives a reason: take the reason out`);
    }
  }
  for (const path of Object.keys(upstream.changed)) {
    if (!(path in upstream.files)) problems.push(`"changed" names ${path}, which is not a copied file`);
  }
  return { differs, problems };
};

const check = () => {
  const upstream = readUpstream();
  const { differs, problems } = compare(upstream, (path) => {
    const full = join(kit, path);
    return existsSync(full) ? readFileSync(full) : null;
  });
  const total = Object.keys(upstream.files).length;
  process.stdout.write(`kit: ${total} files copied from ${upstream.source} at ${upstream.commit.slice(0, 12)}; ${differs.length} changed here\n`);
  for (const path of differs) process.stdout.write(`  ${path}: ${upstream.changed[path] ?? "(no reason)"}\n`);
  for (const p of problems) process.stderr.write(`kit: ${p}\n`);
  return problems.length === 0 ? 0 : 1;
};

const copy = (paths) => {
  const upstream = readUpstream();
  for (const path of paths) {
    const bytes = execFileSync("git", ["show", `${upstream.commit}:packages/ui/${path}`], { maxBuffer: 1 << 26 });
    const full = join(kit, path);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, bytes);
    upstream.files[path] = sha256(bytes);
    delete upstream.changed[path];
    process.stdout.write(`copied ${path}\n`);
  }
  writeUpstream(upstream);
  return 0;
};

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [command, ...rest] = process.argv.slice(2);
  if (command === "check") process.exit(check());
  if (command === "copy" && rest.length > 0) process.exit(copy(rest));
  process.stderr.write("usage: node scripts/kit.mjs check | copy PATH...\n");
  process.exit(2);
}
