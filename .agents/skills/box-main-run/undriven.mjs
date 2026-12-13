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
//
//   node .agents/skills/box-main-run/undriven.mjs --groupless
//
// Names every flow that no lane would run: in no "Run order" group (by its id, or by a `*` entry
// such as `adopt-project.*`) and with no `Not on the box:` line. helpers.test.mjs runs it on every
// PR, so a PR that adds a flow gives it a place in the same change. Four flows went a night with no
// lane before this check: `live-copy.changed-files` (7 Dec), `acp.embed-frame`, and on 13 Dec
// `handoff.t3-import` and `worktrees.refresh-handoffs` (SLNT-1718). Prints
// `groupless · <flow> · …` for each and exits 1, or `groupless · none` and exits 0.
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const [evidence, ...groups] = process.argv.slice(2);
const groupless = evidence === "--groupless" && groups.length === 0;
if (
  !groupless &&
  (evidence === undefined || groups.length === 0 || groups.some((group) => !/^\d+$/.test(group)))
) {
  process.stderr.write("usage: undriven.mjs <E> <group> [<group>…] | undriven.mjs --groupless\n");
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

// The flow ids and `*` entries a group's text names in backticks.
const namedIn = (text) => [
  ...new Set([...text.matchAll(/`([a-z0-9-]+\.[a-z0-9.*-]+)`/g)].map((match) => match[1])),
];

if (groupless) {
  const entries = [...byGroup.values()].flatMap(namedIn);
  const patterns = entries
    .filter((entry) => entry.includes("*"))
    .map((entry) => new RegExp(`^${entry.replaceAll(".", "\\.").replaceAll("*", "[a-z0-9.-]*")}$`));
  const named = new Set(entries);
  const homeless = [...sections.keys()].filter(
    (id) => !named.has(id) && !patterns.some((pattern) => pattern.test(id)) && !offBox(id),
  );
  for (const id of homeless) {
    process.stdout.write(
      `groupless · ${id} · no lane runs it: name it in a group of flows.md's "Run order" (and, for a new group, in SKILL.md's "Lanes" with the minutes it moves), or give it a "- **Not on the box:**" line saying why a check VM copy cannot run it\n`,
    );
  }
  process.stdout.write(`groupless · ${homeless.length === 0 ? "none" : homeless.length}\n`);
  process.exit(homeless.length === 0 ? 0 : 1);
}

let missing = 0;
let skipped = 0;
for (const group of groups) {
  const text = byGroup.get(group);
  if (text === undefined) {
    process.stderr.write(`undriven.mjs: flows.md's Run order has no group ${group}\n`);
    process.exit(2);
  }
  for (const id of namedIn(text)) {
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
