import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { parseCoverage, readCoverages, touches } from "../../scripts/formal-coverage.mjs";
import {
  checkerMissing,
  drift,
  fetchCommit,
  formalSteps,
  guard,
  runBudgeted,
  tlxPath,
} from "./formal.mjs";

// A repository with one model, `demo`, that covers src/covered.ts, synced at its first commit.
const repo = (t) => {
  const root = mkdtempSync(join(tmpdir(), "mend-verify-formal-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const env = {
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_"))),
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_AUTHOR_NAME: "f",
    GIT_AUTHOR_EMAIL: "f@example.invalid",
    GIT_COMMITTER_NAME: "f",
    GIT_COMMITTER_EMAIL: "f@example.invalid",
  };
  const git = (...args) => execFileSync("git", args, { cwd: root, env, encoding: "utf8" }).trim();
  const write = (path, text = "x\n") => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  };
  const commit = (message = "c") => {
    git("add", "-A");
    git("commit", "-qm", message);
    return git("rev-parse", "HEAD");
  };
  const coverage = (sync) =>
    write(
      "docs/formal/demo/COVERAGE",
      `sync ${sync}\nmodel Demo.tla\nmodel check.sh\npath src/covered.ts\n`,
    );
  git("init", "-qb", "main");
  write("src/covered.ts", "one\n");
  write("src/other.ts");
  write("docs/formal/demo/Demo.tla");
  write("docs/formal/demo/check.sh");
  write("docs/formal/demo/README.md");
  const first = commit("first");
  coverage(first);
  const base = commit("coverage");
  const demo = () => readCoverages(root)[0];
  return { root, git, write, commit, coverage, first, base, demo };
};

test("COVERAGE is read strictly: a sync commit, the model's files and the code it covers", () => {
  const area = parseCoverage(`# note\nsync ${"a".repeat(40)}\nmodel M.tla\npath p.ts\n`, "demo");
  assert.deepEqual(area.model, ["docs/formal/demo/M.tla"]);
  assert.deepEqual(area.paths, ["p.ts"]);
  assert.throws(
    () => parseCoverage("sync abc\nmodel M.tla\npath p.ts\n", "demo"),
    /full commit id/,
  );
  assert.throws(
    () => parseCoverage(`sync ${"a".repeat(40)}\npath p.ts\n`, "demo"),
    /needs a sync, a model and a path/,
  );
  const real = readCoverages(fileURLToPath(new URL("../../", import.meta.url)));
  assert.deepEqual(real.map((coverage) => coverage.area).toSorted(), [
    "server-setup",
    "standby-discard",
    "turn-dispatch",
  ]);
});

test("the guard fails covered code that moved neither the model nor the sync commit", (t) => {
  const r = repo(t);
  assert.equal(guard(r.root, r.demo(), { files: ["src/other.ts"], base: r.base }).status, "passed");
  const alone = guard(r.root, r.demo(), { files: ["src/covered.ts"], base: r.base });
  assert.equal(alone.status, "failed");
  assert.match(alone.detail, /\.agents\/skills\/demo step 1/);
  assert.equal(
    guard(r.root, r.demo(), {
      files: ["src/covered.ts", "docs/formal/demo/Demo.tla"],
      base: r.base,
    }).status,
    "passed",
  );
  assert.equal(
    guard(r.root, r.demo(), {
      files: ["src/covered.ts", "docs/formal/demo/README.md"],
      base: r.base,
    }).status,
    "failed",
    "the model's prose is not the model",
  );
  r.write("src/covered.ts", "two\n");
  const changed = r.commit("code");
  r.coverage(changed);
  r.commit("sync");
  const synced = guard(r.root, r.demo(), {
    files: ["src/covered.ts", "docs/formal/demo/COVERAGE"],
    base: r.base,
  });
  assert.equal(synced.status, "passed");
  assert.match(synced.detail, /sync commit moved/);
});

test("drift names the covered files changed since the sync commit, or says it cannot tell", (t) => {
  const r = repo(t);
  assert.deepEqual(drift(r.root, r.demo(), "HEAD").files, []);
  r.write("src/covered.ts", "two\n");
  r.write("src/other.ts", "two\n");
  r.commit("code");
  assert.deepEqual(drift(r.root, r.demo(), "HEAD"), { known: true, files: ["src/covered.ts"] });
  r.coverage("f".repeat(40));
  assert.equal(drift(r.root, r.demo(), "HEAD").known, false);
});

test("a moved sync commit must be one the branch reaches, or the squash merge loses it", (t) => {
  const r = repo(t);
  r.write("src/covered.ts", "two\n");
  const changed = r.commit("code");
  const files = ["src/covered.ts", "docs/formal/demo/COVERAGE"];
  r.coverage(changed);
  assert.equal(guard(r.root, r.demo(), { files, base: r.base }).status, "passed", "this branch");
  r.coverage(r.base);
  assert.equal(guard(r.root, r.demo(), { files, base: r.base }).status, "passed", "main");
  // A rebase replaces the commit the sync line named: nothing the merge leaves will hold it.
  r.git("commit", "-q", "--amend", "-m", "code, rebased");
  r.coverage(changed);
  const replaced = guard(r.root, r.demo(), { files, base: r.base });
  assert.equal(replaced.status, "failed");
  assert.match(replaced.detail, /does not reach/);
  assert.match(replaced.detail, /re-point it after every rebase/);
  assert.equal(
    guard(r.root, r.demo(), { files: [...files, "docs/formal/demo/Demo.tla"], base: r.base })
      .status,
    "failed",
    "even with the model changed",
  );
});

test("a sync commit no ref here holds is fetched from origin, and one origin lacks fails in words", async (t) => {
  const r = repo(t);
  // A merged pull request's head, its branch deleted: only refs/pull/1/head reaches it.
  r.git("checkout", "-qb", "feature");
  r.write("src/covered.ts", "two\n");
  const head = r.commit("feature");
  r.git("update-ref", "refs/pull/1/head", head);
  r.git("checkout", "-q", "main");
  r.git("branch", "-qD", "feature");
  const clone = mkdtempSync(join(tmpdir(), "mend-verify-formal-clone-"));
  t.after(() => rmSync(clone, { recursive: true, force: true }));
  execFileSync("git", ["clone", "-q", "--no-local", r.root, clone]);
  assert.equal(fetchCommit(clone, head), true);
  writeFileSync(
    join(clone, "docs/formal/demo/COVERAGE"),
    `sync ${head}\nmodel Demo.tla\nmodel check.sh\npath src/covered.ts\n`,
  );
  assert.deepEqual(drift(clone, readCoverages(clone)[0], "HEAD"), {
    known: true,
    files: ["src/covered.ts"],
  });

  const gone = "f".repeat(40);
  r.coverage(gone);
  const steps = await formalSteps(r.root, {
    files: [],
    base: null,
    head: "HEAD",
    all: true,
    env: { MEND_TLX: "/tlx" },
    run: async () => 0,
    logs: r.root,
  });
  const sync = steps.find((step) => step.id === "demo-sync");
  assert.equal(sync?.status, "failed");
  assert.match(sync.detail, new RegExp(`^demo's sync commit ${gone} is not in this clone`));
  assert.match(sync.detail, /squash merge/);
});

test("a touched model is checked at quick bounds, or full with --full; untouched ones are not run", async (t) => {
  const r = repo(t);
  const runs = [];
  const run = async (command, args) => {
    runs.push([command, ...args].join(" "));
    return 0;
  };
  const env = { MEND_TLX: "/tlx" };
  const none = await formalSteps(r.root, {
    files: ["src/other.ts"],
    base: r.base,
    head: "HEAD",
    env,
    run,
    logs: r.root,
  });
  assert.deepEqual(
    none.map((step) => step.detail),
    ["none"],
  );
  assert.equal(runs.length, 0);
  const quick = await formalSteps(r.root, {
    files: ["docs/formal/demo/Demo.tla"],
    base: r.base,
    head: "HEAD",
    env,
    run,
    logs: r.root,
  });
  assert.deepEqual(
    quick.map((step) => [step.id, step.status]),
    [
      ["demo-guard", "passed"],
      ["demo-check", "passed"],
    ],
  );
  await formalSteps(r.root, {
    files: [],
    base: null,
    head: "HEAD",
    all: true,
    full: true,
    env,
    run,
    logs: r.root,
  });
  assert.deepEqual(runs, [
    "bash docs/formal/demo/check.sh --quick",
    "bash docs/formal/demo/check.sh",
  ]);
  const failing = await formalSteps(r.root, {
    files: ["src/covered.ts"],
    base: r.base,
    head: "HEAD",
    env,
    run: async () => 1,
    logs: r.root,
  });
  assert.deepEqual(
    failing.map((step) => step.status),
    ["failed", "failed"],
  );
});

test("COVERAGE's budgets default, and an area may set its own in whole minutes", () => {
  const head = `sync ${"a".repeat(40)}\nmodel M.tla\npath p.ts\n`;
  assert.deepEqual(parseCoverage(head, "demo").budgets, { quick: 10, full: 40 });
  assert.deepEqual(parseCoverage(`${head}budget-full 25\nbudget-quick 3\n`, "demo").budgets, {
    quick: 3,
    full: 25,
  });
  assert.throws(() => parseCoverage(`${head}budget-full 1.5\n`, "demo"), /whole number/);
});

test("a check that runs past its budget is stopped and fails naming the model and the budget", async (t) => {
  const r = repo(t);
  r.write(
    "docs/formal/demo/COVERAGE",
    `${readFileSync(join(r.root, "docs/formal/demo/COVERAGE"), "utf8")}budget-full 7\n`,
  );
  const budgets = [];
  const steps = await formalSteps(r.root, {
    files: [],
    base: null,
    head: "HEAD",
    all: true,
    full: true,
    env: { MEND_TLX: "/tlx" },
    run: async (_command, _args, { budgetMs }) => {
      budgets.push(budgetMs);
      return "timeout";
    },
    logs: r.root,
  });
  assert.deepEqual(budgets, [7 * 60_000]);
  const check = steps.find((step) => step.id === "demo-check");
  assert.equal(check.status, "failed");
  assert.match(check.detail, /^demo ran past its 7-minute budget at full bounds and was stopped/);
  assert.match(check.detail, /Either its state space grew or the runner was slow/);
  assert.match(check.detail, /budget-full line in docs\/formal\/demo\/COVERAGE/);
});

test("--area keeps a run to one model, and names one that does not exist", async (t) => {
  const r = repo(t);
  r.write("docs/formal/other/COVERAGE", `sync ${r.first}\nmodel O.tla\npath src/other.ts\n`);
  const runs = [];
  const options = {
    files: [],
    base: null,
    head: "HEAD",
    all: true,
    full: true,
    env: { MEND_TLX: "/tlx" },
    run: async (_command, args) => {
      runs.push(args[0]);
      return 0;
    },
    logs: r.root,
  };
  await formalSteps(r.root, { ...options, area: "other" });
  assert.deepEqual(runs, ["docs/formal/other/check.sh"]);
  await assert.rejects(formalSteps(r.root, { ...options, area: "nope" }), /no model area nope/);
});

test("the budget stops the whole process group, not only the shell that started it", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "mend-verify-budget-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const pidFile = join(dir, "child.pid");
  const started = Date.now();
  // bash starts a long sleep as its child, the way check.sh starts java or tlx.
  const code = await runBudgeted("bash", ["-c", `sleep 30 & echo $! > ${pidFile}; wait`], {
    cwd: dir,
    env: process.env,
    stdio: "ignore",
    budgetMs: 300,
  });
  assert.equal(code, "timeout");
  assert.ok(Date.now() - started < 10_000, "stopped by the budget, not by the sleep ending");
  const child = Number(readFileSync(pidFile, "utf8"));
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.throws(() => process.kill(child, 0), /ESRCH/, "the checker under bash is gone too");
  assert.equal(
    await runBudgeted("bash", ["-c", "exit 3"], {
      cwd: dir,
      env: process.env,
      stdio: "ignore",
      budgetMs: 10_000,
    }),
    3,
  );
});

test("without a way to get its checker the check is blocked, not failed", () => {
  // tlx, the default: a build named by MEND_TLX, the pinned build, or cargo or Nix to make it.
  assert.match(
    checkerMissing({}, () => false),
    /needs tlx: cargo or Nix to build it/,
  );
  assert.equal(
    checkerMissing({}, (tool) => tool === "cargo"),
    null,
  );
  assert.equal(
    checkerMissing({}, (tool) => tool === "nix"),
    null,
  );
  assert.equal(
    checkerMissing({ MEND_TLX: "/tlx" }, () => false),
    null,
  );
  assert.equal(
    checkerMissing(
      {},
      () => false,
      () => true,
    ),
    null,
  );
  // TLC, by hand: Nix, or java and curl, or a jar.
  const tlc = { MEND_FORMAL_ENGINE: "tlc" };
  assert.match(
    checkerMissing(tlc, (tool) => tool === "cargo"),
    /needs Nix, or java and curl/,
  );
  assert.equal(
    checkerMissing(tlc, (tool) => tool !== "nix"),
    null,
  );
  assert.equal(
    checkerMissing({ ...tlc, TLA2TOOLS_JAR: "/jar" }, () => false),
    null,
  );
});

test("the pinned tlx is built into the cache by its commit, and a new pin checks every model", () => {
  const root = fileURLToPath(new URL("../../", import.meta.url));
  const commit = execFileSync("bash", [join(root, "docs/formal/tlx.sh"), "--commit"], {
    encoding: "utf8",
  }).trim();
  assert.match(commit, /^[0-9a-f]{40}$/);
  assert.equal(tlxPath(root, { XDG_CACHE_HOME: "/cache" }), `/cache/mend-formal/tlx-${commit}/tlx`);
  assert.equal(tlxPath(root, { HOME: "/home/a" }), `/home/a/.cache/mend-formal/tlx-${commit}/tlx`);
  assert.equal(
    execFileSync("bash", [join(root, "docs/formal/tlx.sh"), "--path"], {
      encoding: "utf8",
      env: { ...process.env, XDG_CACHE_HOME: "/cache" },
    }).trim(),
    tlxPath(root, { XDG_CACHE_HOME: "/cache" }),
  );
  const coverages = readCoverages(root);
  assert.ok(coverages.length > 0);
  for (const coverage of coverages)
    assert.ok(touches(coverage, "docs/formal/tlx.sh"), coverage.area);
});
