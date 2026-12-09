#!/usr/bin/env node
// Run one command of a flow and keep it in the flow's cli.log: the command, its stdout, its stderr
// and its exit code, with an invitation link's secret part redacted. The run's helpers live here, in
// the skill, so nobody writes or copies one into the evidence directory (SKILL.md, step 5). Until 9
// Dec each night copied the last night's Python helpers into its own $E; their paths named the night
// before, a subagent rewrote one to fix that, and the new one wrote three cli.log files into the run's
// worktree when it was called the old way.
//
//   cli-log.mjs <flow dir> -- <command> [args…]
//   cli-log.mjs <flow dir> --step <batch.json> <step name> --lane <a|b|c> [--with-connect]
//
// <flow dir> is the flow's evidence directory, an absolute path under
// ~/.local/state/mend-main-run/runs/; anything else is refused, so a log never lands in the worktree.
// --step runs one step of a verify CLI batch (.agents/skills/verify/recipes/<name>.json) exactly as
// written, with the lane's `mend` first on its PATH (names.sh's lanes/<lane>/path/mend, which runs
// M). A step that runs `mend connect` is refused unless --with-connect is given: it would replace the
// copy's real agent login (SKILL.md, Lanes). Only settings.new-web-agent-logins passes it.
// Prints the command's own output and its exit, and exits with the command's code (2 on a usage
// error, 3 for a refused step).
import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, normalize } from "node:path";

const state = join(homedir(), ".local/state/mend-main-run");
const runs = `${join(state, "runs")}/`;
const usage = () => {
  process.stderr.write(
    "usage: cli-log.mjs <flow dir> -- <command> [args…]\n" +
      "       cli-log.mjs <flow dir> --step <batch.json> <step name> --lane <a|b|c> [--with-connect]\n",
  );
  process.exit(2);
};

const [dir, ...rest] = process.argv.slice(2);
if (dir === undefined || rest.length === 0) usage();
if (!isAbsolute(dir) || dir.split("/").includes("..") || !normalize(dir).startsWith(runs)) {
  process.stderr.write(
    `cli-log.mjs: the flow dir must be an absolute path under ${runs} (got '${dir}')\n`,
  );
  process.exit(2);
}

let argv;
let env = process.env;
if (rest[0] === "--") {
  argv = rest.slice(1);
} else if (rest[0] === "--step") {
  const [, batchPath, stepName, laneFlag, lane, ...flags] = rest;
  if (batchPath === undefined || stepName === undefined || laneFlag !== "--lane") usage();
  if (!/^[abc]$/.test(lane ?? "")) usage();
  const step = JSON.parse(readFileSync(batchPath, "utf8")).find((each) => each.name === stepName);
  if (step === undefined) {
    process.stderr.write(`cli-log.mjs: no step '${stepName}' in ${batchPath}\n`);
    process.exit(2);
  }
  if (/\bmend\s+connect\b/.test(step.run.join(" ")) && !flags.includes("--with-connect")) {
    const line = `differs · skipped ${stepName}: it replaces the copy's agent login\n`;
    mkdirSync(dir, { recursive: true });
    appendFileSync(join(dir, "cli.log"), `\n${new Date().toISOString()}\n${line}`);
    process.stdout.write(line);
    process.exit(3);
  }
  const lanePath = join(state, "lanes", lane, "path");
  if (!existsSync(join(lanePath, "mend"))) {
    process.stderr.write(
      `cli-log.mjs: no ${join(lanePath, "mend")}: run names.sh for lane ${lane}\n`,
    );
    process.exit(2);
  }
  argv = step.run;
  env = { ...process.env, PATH: `${lanePath}:${process.env.PATH ?? ""}` };
} else {
  usage();
}
if (argv.length === 0) usage();

// An invitation link carries its secret after `#`; the evidence keeps the link without it.
const redact = (text) => text.replace(/(https?:\/\/\S+\/join)#\S+/g, "$1#[redacted]");
const quote = (word) =>
  /^[\w@%+=:,./-]+$/.test(word) ? word : `'${word.replaceAll("'", `'\\''`)}'`;
const result = spawnSync(argv[0], argv.slice(1), {
  env,
  encoding: "utf8",
  maxBuffer: 256 * 1024 * 1024,
  stdio: ["ignore", "pipe", "pipe"],
});
const stdout = redact(result.stdout ?? "");
const stderr = redact(result.stderr ?? (result.error ? String(result.error) : ""));
const code = result.status ?? (result.signal ? 128 : 1);
mkdirSync(dir, { recursive: true });
appendFileSync(
  join(dir, "cli.log"),
  `\n${new Date().toISOString()}\n$ ${redact(argv.map(quote).join(" "))}\nstdout:\n${stdout}\nstderr:\n${stderr}\nexit ${code}${result.signal ? ` (${result.signal})` : ""}\n`,
);
process.stdout.write(stdout);
process.stderr.write(stderr);
process.stdout.write(`exit ${code}\n`);
process.exit(code);
