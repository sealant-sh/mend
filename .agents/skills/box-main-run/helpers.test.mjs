// The run's own helpers against a scratch HOME: mend-guard.sh (the run's `mend`), cli-log.mjs (a
// flow's cli.log) and detach.sh (a long command that outlives its caller). No copy is reached: the
// CLI behind the guard is a stand-in that prints what it was given.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const skill = dirname(fileURLToPath(import.meta.url));
const COPY = "http://127.0.1.2:3105";

const scratch = () => {
  const home = mkdtempSync(join(tmpdir(), "box-main-run-helpers-"));
  const state = join(home, ".local/state/mend-main-run");
  mkdirSync(join(state, "lanes/b"), { recursive: true });
  writeFileSync(join(state, "lanes/b/web"), `${COPY}\n`);
  const bin = join(state, "cli/node_modules/.bin");
  const cli = join(state, "cli/node_modules/@sealant/mend/dist");
  mkdirSync(bin, { recursive: true });
  mkdirSync(cli, { recursive: true });
  copyFileSync(join(skill, "mend-guard.sh"), join(bin, "mend"));
  chmodSync(join(bin, "mend"), 0o755);
  writeFileSync(
    join(cli, "main.js"),
    "process.stdout.write(JSON.stringify({ args: process.argv.slice(2), url: process.env.MEND_URL ?? null }));\n",
  );
  const kit = join(home, ".local/share/mend-boat-check/cli");
  mkdirSync(kit, { recursive: true });
  return {
    home,
    state,
    mend: join(bin, "mend"),
    kit,
    done: () => rmSync(home, { recursive: true, force: true }),
  };
};

const guard = (box, args, env) =>
  spawnSync(box.mend, args, {
    encoding: "utf8",
    env: { PATH: process.env.PATH, HOME: box.home, ...env },
  });

test("the guard refuses tonight's bare call: no MEND_URL, the shell's own config", () => {
  const box = scratch();
  try {
    for (const env of [{}, { XDG_CONFIG_HOME: join(box.home, ".config") }]) {
      const run = guard(box, ["--version"], env);
      assert.equal(run.status, 3, run.stderr);
      assert.equal(run.stdout, "", "the CLI never started");
      assert.match(run.stderr, /refused/);
    }
    assert.match(readFileSync(join(box.state, "mend-refused.log"), "utf8"), /mend --version …/);
  } finally {
    box.done();
  }
});

test("the guard runs the CLI for a lane wrapper's call and refuses any other server", () => {
  const box = scratch();
  try {
    const ok = guard(box, ["projects"], {
      XDG_CONFIG_HOME: box.kit,
      MEND_URL: COPY,
    });
    assert.equal(ok.status, 0, ok.stderr);
    assert.deepEqual(JSON.parse(ok.stdout), { args: ["projects"], url: COPY });

    const owner = guard(box, ["projects"], {
      XDG_CONFIG_HOME: box.kit,
      MEND_URL: "https://mend.yiannisp.dev",
    });
    assert.equal(owner.status, 3);
    assert.equal(owner.stdout, "");

    const escape = guard(box, ["projects"], {
      XDG_CONFIG_HOME: join(box.state, "runs/../../../../.config"),
      MEND_URL: COPY,
    });
    assert.equal(escape.status, 3, "a path out of the run's state is not its config");

    const ownConfig = guard(box, ["projects"], {
      XDG_CONFIG_HOME: join(box.state, "runs/main-x/flow/no-login"),
      MEND_URL: COPY,
    });
    assert.equal(ownConfig.status, 0, "a flow's own config under runs/ is kept");
  } finally {
    box.done();
  }
});

test("the guard lets a login recipe sign a fresh config in at a copy, and nowhere else", () => {
  const box = scratch();
  try {
    const fresh = join(box.state, "private/setup-revisit-cli-x");
    const login = guard(box, ["login", "--url", COPY, "--no-open"], {
      XDG_CONFIG_HOME: fresh,
    });
    assert.equal(login.status, 0, login.stderr);
    for (const [args, env] of [
      [["login", "--url", "https://mend.yiannisp.dev", "--no-open"], { XDG_CONFIG_HOME: fresh }],
      [["login", `--url=${COPY}`], { XDG_CONFIG_HOME: box.kit }],
      [["projects"], { XDG_CONFIG_HOME: fresh }],
    ]) {
      assert.equal(guard(box, args, env).status, 3, args.join(" "));
    }
  } finally {
    box.done();
  }
});

// The three shapes the guard refused on 10 Dec (SLNT-1679), each under a HOME that is not the run's.
const scratchHome = (box) => {
  const home = join(box.state, "runs/main-x/flow/home");
  mkdirSync(home, { recursive: true });
  return home;
};

test("under a tool's scratch HOME (Paseo, bb) the checker's config runs, and refusals log to the run", () => {
  const box = scratch();
  try {
    const HOME = scratchHome(box);
    const acp = guard(box, ["acp"], { HOME, XDG_CONFIG_HOME: box.kit, MEND_URL: COPY });
    assert.equal(acp.status, 0, acp.stderr);
    assert.deepEqual(JSON.parse(acp.stdout), { args: ["acp"], url: COPY });

    const owner = guard(box, ["acp"], {
      HOME,
      XDG_CONFIG_HOME: box.kit,
      MEND_URL: "https://mend.yiannisp.dev",
    });
    assert.equal(owner.status, 3, "a foreign server is refused under any HOME");
    assert.match(readFileSync(join(box.state, "mend-refused.log"), "utf8"), /mend acp …/);
    assert.equal(
      existsSync(join(HOME, ".local/state")),
      false,
      "nothing is logged under the scratch HOME",
    );
  } finally {
    box.done();
  }
});

test("a disposable HOME with a copied login under the run's state reaches its copy (workspace-ssh)", () => {
  const box = scratch();
  try {
    const HOME = scratchHome(box);
    const config = join(box.state, "runs/main-x/workspace-ssh.status/config");
    mkdirSync(join(config, "mend"), { recursive: true });
    for (const args of [
      ["ssh", "status"],
      ["ssh", "keys"],
      ["ssh", "bogus"],
    ]) {
      const run = guard(box, args, { HOME, XDG_CONFIG_HOME: config, MEND_URL: COPY });
      assert.equal(run.status, 0, `${args.join(" ")}: ${run.stderr}`);
    }
    assert.equal(
      guard(box, ["ssh", "status"], { HOME, XDG_CONFIG_HOME: config }).status,
      3,
      "with no MEND_URL it would use whatever server the copied login names",
    );
  } finally {
    box.done();
  }
});

test("pair --url is the copy's to refuse; only a login's --url must be a copy", () => {
  const box = scratch();
  try {
    const env = { XDG_CONFIG_HOME: box.kit, MEND_URL: COPY };
    const pair = guard(box, ["pair", "--url", "http://not-configured.invalid"], env);
    assert.equal(pair.status, 0, pair.stderr);
    assert.deepEqual(JSON.parse(pair.stdout).args, [
      "pair",
      "--url",
      "http://not-configured.invalid",
    ]);
    assert.equal(guard(box, ["pair", "--url=http://not-configured.invalid"], env).status, 0);

    // A login's --url wins over MEND_URL, so a foreign one is still refused, in either order.
    for (const args of [
      ["login", "--url", "https://mend.yiannisp.dev"],
      ["--url", "https://mend.yiannisp.dev", "login"],
      ["--profile", "x", "login", "--url", "https://mend.yiannisp.dev"],
      ["login", "--url=https://mend.yiannisp.dev"],
    ]) {
      assert.equal(guard(box, args, env).status, 3, args.join(" "));
    }
    assert.equal(
      guard(box, ["pair", "--url", "http://not-configured.invalid"], { XDG_CONFIG_HOME: box.kit })
        .status,
      3,
      "with no MEND_URL a pair would go to the config's server",
    );
  } finally {
    box.done();
  }
});

test("the guard refuses everything before names.sh wrote a copy's address", () => {
  const box = scratch();
  try {
    rmSync(join(box.state, "lanes"), { recursive: true });
    assert.equal(guard(box, ["projects"], { XDG_CONFIG_HOME: box.kit, MEND_URL: COPY }).status, 3);
  } finally {
    box.done();
  }
});

const cliLog = (box, args, env = {}) =>
  spawnSync(process.execPath, [join(skill, "cli-log.mjs"), ...args], {
    encoding: "utf8",
    env: { PATH: process.env.PATH, HOME: box.home, ...env },
  });

test("cli-log.mjs keeps a command in the flow's cli.log, and refuses a dir outside runs/", () => {
  const box = scratch();
  try {
    const flow = join(box.state, "runs/main-x/organization.read-invite");
    const run = cliLog(box, [
      flow,
      "--",
      "sh",
      "-c",
      "echo http://c/join#s3cret; echo oops >&2; exit 4",
    ]);
    assert.equal(run.status, 4);
    const log = readFileSync(join(flow, "cli.log"), "utf8");
    assert.match(log, /join#\[redacted\]/);
    assert.doesNotMatch(log, /s3cret/);
    assert.match(log, /stderr:\noops/);
    assert.match(log, /exit 4/);

    for (const dir of ["organization.read-invite", join(box.state, "runs/../x"), "/tmp/x"]) {
      const refused = cliLog(box, [dir, "--", "true"]);
      assert.equal(refused.status, 2, dir);
    }
    assert.equal(
      existsSync("organization.read-invite"),
      false,
      "nothing lands in the caller's directory",
    );
  } finally {
    box.done();
  }
});

test("cli-log.mjs --step runs a batch step with the lane's mend, and refuses mend connect", () => {
  const box = scratch();
  try {
    const path = join(box.state, "lanes/b/path");
    mkdirSync(path, { recursive: true });
    writeFileSync(join(path, "mend"), '#!/usr/bin/env bash\necho "lane mend $*"\n');
    chmodSync(join(path, "mend"), 0o755);
    const batch = join(box.home, "batch.json");
    writeFileSync(
      batch,
      JSON.stringify([
        {
          name: "01-codex-login",
          run: ["sh", "-c", "printf x | mend connect codex --from-stdin"],
        },
        { name: "02-models", run: ["mend", "models", "--json"] },
        {
          name: "03-sh",
          run: ["sh", "-c", "mend run --project verify-fixture -- true"],
        },
      ]),
    );
    const flow = join(box.state, "runs/main-x/adopt-project.new-web-projects");
    const connect = cliLog(box, [flow, "--step", batch, "01-codex-login", "--lane", "b"]);
    assert.equal(connect.status, 3);
    assert.match(connect.stdout, /skipped 01-codex-login: it replaces the copy's agent login/);
    assert.equal(
      cliLog(box, [flow, "--step", batch, "01-codex-login", "--lane", "b", "--with-connect"])
        .status,
      0,
    );
    assert.match(
      cliLog(box, [flow, "--step", batch, "02-models", "--lane", "b"]).stdout,
      /lane mend models --json/,
    );
    assert.match(
      cliLog(box, [flow, "--step", batch, "03-sh", "--lane", "b"]).stdout,
      /lane mend run --project/,
    );
  } finally {
    box.done();
  }
});

const detach = (box, args) =>
  spawnSync("bash", [join(skill, "detach.sh"), ...args], {
    encoding: "utf8",
    env: { PATH: process.env.PATH, HOME: box.home },
  });

test("detach.sh: a command outlives a SIGTERM to its caller's process group (exit 143)", async () => {
  const box = scratch();
  try {
    const flow = join(box.state, "runs/main-x/adopt-project.new-web-projects");
    // The caller is a process group of its own, as a subagent's command session is; it starts the
    // command, then the whole group gets SIGTERM, as Codex sent on 9 Dec.
    const caller = spawn(
      "bash",
      [
        "-c",
        `bash ${join(skill, "detach.sh")} start ${flow} recipe -- sh -c 'sleep 2; echo done; exit 7'; sleep 30`,
      ],
      {
        detached: true,
        stdio: "ignore",
        env: { PATH: process.env.PATH, HOME: box.home },
      },
    );
    const closed = new Promise((resolve) => caller.on("close", (code, signal) => resolve(signal)));
    for (let i = 0; i < 50 && !existsSync(join(flow, "recipe.pid")); i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    process.kill(-caller.pid, "SIGTERM");
    assert.equal(await closed, "SIGTERM");
    const waited = detach(box, ["wait", flow, "recipe", "20"]);
    assert.equal(waited.status, 7, waited.stdout + waited.stderr);
    assert.match(waited.stdout, /done\nended recipe · exit 7/);
    assert.match(
      readFileSync(join(flow, "cli.log"), "utf8"),
      /detached as recipe[\s\S]*recipe \(pid \d+\) exit 7/,
    );
  } finally {
    box.done();
  }
});

test("detach.sh: wait says running and exits 75 before the end; stop ends the whole session", () => {
  const box = scratch();
  try {
    const flow = join(box.state, "runs/main-x/bb-plugin.real-bb");
    assert.equal(
      detach(box, ["start", flow, "bb", "--", "sh", "-c", "sleep 60 & sleep 60"]).status,
      0,
    );
    const running = detach(box, ["wait", flow, "bb", "1"]);
    assert.equal(running.status, 75);
    assert.match(running.stdout, /running bb · \d+ s so far/);
    assert.equal(
      detach(box, ["start", flow, "bb", "--", "true"]).status,
      2,
      "one command per name at a time",
    );
    assert.equal(detach(box, ["stop", flow, "bb"]).status, 0);
    const after = detach(box, ["wait", flow, "bb", "5"]);
    assert.notEqual(after.status, 75);
    assert.equal(detach(box, ["start", "relative/dir", "x", "--", "true"]).status, 2);
  } finally {
    box.done();
  }
});

// copies.sh against a stand-in `pnpm` that records each `vm up` and reports no copies running, a
// quiet machine's load, and a test clock: `date +%s` reads a file that only the stand-in `sleep`
// advances, so the script reads at the clock's start and its deadline is one second later, however
// long the shell takes to start (SLNT-1716).
const CLOCK_START = 1_800_000_000;
const copies = (uptimeSeconds) => {
  const box = scratch();
  const bin = join(box.home, "bin");
  mkdirSync(bin, { recursive: true });
  const calls = join(box.home, "pnpm-calls");
  writeFileSync(
    join(bin, "pnpm"),
    `#!/usr/bin/env bash\necho "$*" >>"${calls}"\ncase "$*" in *"vm list"*) echo '{"copies":[]}' ;; *"vm up"*) echo '{"status":"failed","steps":[{"id":"funnel","status":"failed","detail":"no public A record"}]}' ;; esac\n`,
  );
  chmodSync(join(bin, "pnpm"), 0o755);
  const clock = join(box.home, "clock");
  writeFileSync(clock, `${CLOCK_START}\n`);
  const realDate = spawnSync("bash", ["-c", "type -P date"], { encoding: "utf8" }).stdout.trim();
  assert.ok(realDate, "date is on PATH");
  writeFileSync(
    join(bin, "date"),
    `#!/usr/bin/env bash\nif [[ $# -eq 1 && $1 == +%s ]]; then cat "${clock}"; else exec "${realDate}" "$@"; fi\n`,
  );
  chmodSync(join(bin, "date"), 0o755);
  writeFileSync(
    join(bin, "sleep"),
    `#!/usr/bin/env bash\necho $(( $(cat "${clock}") + $1 )) >"${clock}"\n`,
  );
  chmodSync(join(bin, "sleep"), 0o755);
  const uptime = join(box.home, "uptime");
  writeFileSync(uptime, `${uptimeSeconds}.42 1234.00\n`);
  const loadavg = join(box.home, "loadavg");
  writeFileSync(loadavg, "0.50 0.40 0.30 1/100 1234\n");
  const run = spawnSync("bash", [join(skill, "copies.sh"), String(CLOCK_START + 1), "2"], {
    encoding: "utf8",
    env: {
      PATH: `${bin}:${process.env.PATH}`,
      HOME: box.home,
      MAIN_RUN_UPTIME_FILE: uptime,
      MAIN_RUN_LOADAVG_FILE: loadavg,
    },
    timeout: 20_000,
  });
  const upCalls = existsSync(calls)
    ? readFileSync(calls, "utf8")
        .split("\n")
        .filter((l) => l.includes("vm up"))
    : [];
  box.done();
  return { run, upCalls };
};

test("copies.sh boots nothing while the machine booted under 15 minutes ago (SLNT-1686)", () => {
  const { run, upCalls } = copies(130);
  assert.equal(upCalls.length, 0, "no vm up before the Funnel names can resolve");
  assert.match(run.stdout, /waiting · this machine booted 130 s ago/);
  assert.match(
    run.stdout,
    /^deadline this machine booted/m,
    "it ends at its deadline, still waiting",
  );
});

test("copies.sh boots once the machine has been up 15 minutes", () => {
  const { run, upCalls } = copies(901);
  assert.equal(upCalls.length, 1, run.stdout + run.stderr);
  assert.match(upCalls[0], /vm up --json --boat --will-save/);
});

test("undriven.mjs names each flow of the lane's groups with no result.txt, not off-box or * entries", () => {
  const dir = mkdtempSync(join(tmpdir(), "box-main-run-undriven-"));
  try {
    const flows = join(dir, "flows.md");
    writeFileSync(
      flows,
      [
        "# Flows",
        "## Run order",
        "1. `a.one`, then Opus's `a.two` (it restarts Mend)",
        "2. `b.one`, `b.away` and every `c.*` flow",
        "## The core loop",
        "### a.one",
        "- **Do:** x",
        "### a.two",
        "- **Do:** x",
        "### b.one",
        "- **Do:** x",
        "### b.away",
        "- **Not on the box:** a reason",
        "",
      ].join("\n"),
    );
    const evidence = join(dir, "E");
    mkdirSync(join(evidence, "a.one"), { recursive: true });
    writeFileSync(join(evidence, "a.one", "result.txt"), "seen\n");
    const run = (...groups) =>
      spawnSync(process.execPath, [join(skill, "undriven.mjs"), evidence, ...groups], {
        encoding: "utf8",
        env: { ...process.env, MAIN_RUN_FLOWS: flows },
      });
    const lane = run("1", "2");
    assert.equal(lane.status, 1);
    assert.equal(
      lane.stdout,
      "undriven · a.two · group 1\nundriven · b.one · group 2\nundriven · 2 (1 entries with a * not expanded)\n",
    );
    mkdirSync(join(evidence, "a.two"));
    writeFileSync(join(evidence, "a.two", "result.txt"), "not run · left out\n");
    const done = run("1");
    assert.equal(done.status, 0);
    assert.equal(done.stdout, "undriven · none\n");
    assert.equal(run("9").status, 2, "a group the Run order lacks is a usage error");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// Every flow in flows.md has a lane, or a line saying a check VM copy cannot run it. A PR that adds
// a flow and no place for it fails here, with what to add (SLNT-1718: four flows went a night with
// no lane, the last two on 13 Dec).
test("every flow in flows.md is in a Run order group or has a Not on the box line", () => {
  const run = spawnSync(process.execPath, [join(skill, "undriven.mjs"), "--groupless"], {
    encoding: "utf8",
  });
  assert.equal(run.status, 0, `\n${run.stdout}${run.stderr}`);
  assert.equal(run.stdout, "groupless · none\n");
});

test("undriven.mjs --groupless names a flow in no group, and passes * entries and off-box flows", () => {
  const dir = mkdtempSync(join(tmpdir(), "box-main-run-groupless-"));
  try {
    const flows = join(dir, "flows.md");
    writeFileSync(
      flows,
      [
        "# Flows",
        "## Run order",
        "1. `a.one`, and every `b.new-web-*` flow",
        "## The core loop",
        "### a.one",
        "- **Do:** x",
        "### b.new-web-page",
        "- **Do:** x",
        "### c.homeless",
        "- **Do:** x",
        "### d.away",
        "- **Not on the box:** a reason",
        "",
      ].join("\n"),
    );
    const run = spawnSync(process.execPath, [join(skill, "undriven.mjs"), "--groupless"], {
      encoding: "utf8",
      env: { ...process.env, MAIN_RUN_FLOWS: flows },
    });
    assert.equal(run.status, 1);
    assert.match(
      run.stdout,
      /^groupless · c\.homeless · no lane runs it: name it in a group of flows\.md's "Run order"/m,
    );
    assert.doesNotMatch(run.stdout, /a\.one|b\.new-web-page|d\.away/);
    assert.match(run.stdout, /^groupless · 1$/m);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("cli-reads.sh reads now-and-sessions.cli-lists as not run when a Boat flow it lists did not run", () => {
  const dir = mkdtempSync(join(tmpdir(), "box-main-run-cli-lists-"));
  try {
    const E = join(dir, "E");
    mkdirSync(join(E, "start-session.boat-turn"), { recursive: true });
    writeFileSync(join(E, "start-session.boat-turn", "result.txt"), "not run · no Boat copy\n");
    const run = spawnSync(
      "bash",
      [join(skill, "recipes/cli-reads.sh"), "now-and-sessions.cli-lists"],
      {
        encoding: "utf8",
        // No CLI behind it: a read would fail the test, so the not-run path must come first.
        env: {
          PATH: process.env.PATH,
          HOME: dir,
          E,
          SHA8: "abcdef12",
          WEB: "http://127.0.1.9:3105",
          MEND_CLI: "/nonexistent",
        },
      },
    );
    assert.equal(run.status, 3, run.stdout + run.stderr);
    const result = readFileSync(join(E, "now-and-sessions.cli-lists", "result.txt"), "utf8");
    assert.match(
      result,
      /^not run · start-session\.boat-turn did not run \(not run · no Boat copy\)/,
    );

    // boat-turn ran; boat-run has no result at all: still not run, naming boat-run.
    writeFileSync(join(E, "start-session.boat-turn", "result.txt"), "seen\n");
    const second = spawnSync(
      "bash",
      [join(skill, "recipes/cli-reads.sh"), "now-and-sessions.cli-lists"],
      {
        encoding: "utf8",
        env: {
          PATH: process.env.PATH,
          HOME: dir,
          E,
          SHA8: "abcdef12",
          WEB: "http://127.0.1.9:3105",
          MEND_CLI: "/nonexistent",
        },
      },
    );
    assert.equal(second.status, 3);
    assert.match(
      readFileSync(join(E, "now-and-sessions.cli-lists", "result.txt"), "utf8"),
      /^not run · start-session\.boat-run did not run \(no result\.txt\)/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
