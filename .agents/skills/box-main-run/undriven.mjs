#!/usr/bin/env node
// Names every flow of a lane's groups that has no outcome yet: no `<E>/<flow>/result.txt`.
// SKILL.md, step 5, runs it right before each lane's copy goes, and the report's first lines name
// each flow it printed. On 11 Dec `start-session.restart-idle-conversation`, Opus's own flow on lane
// A, was in none of the lane's subagent runs and Opus never drove it; nothing noticed until the
// report's table was built, after the copy had gone.
//
//   node .agents/skills/box-main-run/undriven.mjs <E> <group> [<group>…]
//
// The groups are flows.md's "Run order" numbers (lane A: 1 2 3 4 6 7 8 13). A group's flows are
// the flow ids it names in backticks; an entry with a `*` (group 11's `adopt-project.*`) is not
// expanded, and the line says how many it skipped. A flow with a `Not on the box:` line needs no
// outcome. Prints `undriven · <flow> · group <n>` for each, then `undriven · none` or
// `undriven · <count>`; exits 0 when none, 1 otherwise, 2 on a usage error.
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const [evidence, ...groups] = process.argv.slice(2);
if (evidence === undefined || groups.length === 0 || groups.some((group) => !/^\d+$/.test(group))) {
  process.stderr.write("usage: undriven.mjs <E> <group> [<group>…]\n");
  process.exit(2);
}
const flows = readFileSync(
  process.env.MAIN_RUN_FLOWS ?? join(dirname(fileURLToPath(import.meta.url)), "flows.md"),
  "utf8",
);

// Each flow's section, and whether it is on the box.
const sections = new Map();
for (const part of flows.split(/^### /m).slice(1)) {
  const id = part.slice(0, part.indexOf("\n")).trim();
  sections.set(id, part);
}
const offBox = (id) => /^- \*\*Not on the box:\*\*/m.test(sections.get(id) ?? "");

// The Run order's numbered groups, each with the text up to the next number.
const order = flows.split(/^## Run order\s*$/m)[1]?.split(/^## /m)[0] ?? "";
const byGroup = new Map();
let current = null;
for (const line of order.split("\n")) {
  const start = /^(\d+)\. /.exec(line);
  if (start) current = start[1];
  if (current !== null) byGroup.set(current, `${byGroup.get(current) ?? ""}${line}\n`);
}

let missing = 0;
let skipped = 0;
for (const group of groups) {
  const text = byGroup.get(group);
  if (text === undefined) {
    process.stderr.write(`undriven.mjs: flows.md's Run order has no group ${group}\n`);
    process.exit(2);
  }
  const named = [
    ...new Set([...text.matchAll(/`([a-z0-9-]+\.[a-z0-9.*-]+)`/g)].map((match) => match[1])),
  ];
  for (const id of named) {
    if (id.includes("*")) {
      skipped += 1;
      continue;
    }
    if (!sections.has(id) || offBox(id)) continue;
    if (existsSync(join(evidence, id, "result.txt"))) continue;
    missing += 1;
    process.stdout.write(`undriven · ${id} · group ${group}\n`);
  }
}
const note = skipped > 0 ? ` (${skipped} entries with a * not expanded)` : "";
process.stdout.write(`undriven · ${missing === 0 ? "none" : missing}${note}\n`);
process.exit(missing === 0 ? 0 : 1);
