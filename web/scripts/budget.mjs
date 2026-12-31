#!/usr/bin/env node
// The first load's budget: the JavaScript a page fetches before it can draw, gzipped, at most
// BUDGET bytes (docs/blood-phase4.md, 4.2a). What loads with a tab later (the terminal, diffs, the
// highlighter) is not counted. Run after `pnpm build`: `node scripts/budget.mjs dist`.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { gzipSync } from "node:zlib";

export const BUDGET = 250 * 1024;

const dist = process.argv[2] ?? "dist";
const html = readFileSync(join(dist, "index.html"), "utf8");
const first = [...html.matchAll(/(?:src|href)="\/(assets\/[^"]+\.js)"/g)].map((m) => m[1]);
if (first.length === 0) {
  process.stderr.write("budget: index.html loads no script: was it built?\n");
  process.exit(1);
}
let total = 0;
for (const file of first) {
  const size = gzipSync(readFileSync(join(dist, file)), { level: 9 }).length;
  total += size;
  process.stdout.write(`budget: ${file} ${(size / 1024).toFixed(1)} KiB gzipped\n`);
}
const line = `budget: the first load is ${(total / 1024).toFixed(1)} KiB of JavaScript gzipped, of ${BUDGET / 1024} KiB`;
if (total > BUDGET) {
  process.stderr.write(`${line}: over. Load what a page needs only later with a lazy import, or take out what grew.\n`);
  process.exit(1);
}
process.stdout.write(`${line}\n`);
