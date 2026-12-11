import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";

const script = new URL("./ci-changesets.mjs", import.meta.url).pathname;
// The repository's own config, so these cases hold for the rules Version applies on main.
const config = readFileSync(new URL("../.changeset/config.json", import.meta.url), "utf8");

// A workspace shaped like Mend's: @sealant/mend is the one released package, @mend/api-server a
// private app. The checker runs the changesets CLI from this repository's install.
const fixture = (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "mend-ci-changesets-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const env = Object.fromEntries(
    Object.entries(process.env).filter(
      ([key]) => !key.startsWith("GIT_") && key !== "GITHUB_ACTIONS",
    ),
  );
  Object.assign(env, {
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_AUTHOR_NAME: "CI fixture",
    GIT_AUTHOR_EMAIL: "ci@example.invalid",
    GIT_COMMITTER_NAME: "CI fixture",
    GIT_COMMITTER_EMAIL: "ci@example.invalid",
  });
  const git = (...args) =>
    execFileSync("git", args, {
      cwd,
      env,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  const write = (path, value) => {
    mkdirSync(dirname(join(cwd, path)), { recursive: true });
    writeFileSync(join(cwd, path), value);
  };
  const json = (value) => `${JSON.stringify(value, null, 2)}\n`;
  const commit = () => {
    git("add", "-A");
    git("commit", "-m", "change");
    return git("rev-parse", "HEAD");
  };
  git("init", "-b", "main");
  git("config", "maintenance.auto", "false");
  write("package.json", json({ name: "mend", private: true }));
  write("pnpm-workspace.yaml", "packages:\n  - apps/*\n");
  write("apps/cli/package.json", json({ name: "@sealant/mend", version: "0.37.0" }));
  write(
    "apps/api/package.json",
    json({ name: "@mend/api-server", version: "0.0.0", private: true }),
  );
  write(".changeset/config.json", config);
  write(".changeset/README.md", "# Changesets\n");
  const base = commit();
  const changesetFile = (name, releases) =>
    write(
      `.changeset/${name}.md`,
      `---\n${Object.entries(releases)
        .map(([pkg, bump]) => `"${pkg}": ${bump}\n`)
        .join("")}---\n\nA change.\n`,
    );
  const check = (from = base, head = git("rev-parse", "HEAD"), extra = {}) =>
    spawnSync(process.execPath, [script, from, head], {
      cwd,
      env: { ...env, ...extra },
      encoding: "utf8",
    });
  return { cwd, git, write, commit, changesetFile, check, base };
};

test("a changeset naming the released package passes", (t) => {
  const f = fixture(t);
  f.changesetFile("good-change", { "@sealant/mend": "patch" });
  f.commit();
  const result = f.check();
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /consumed \.changeset\/good-change\.md/);
  assert.equal(
    f.git("status", "--porcelain"),
    "",
    "the checkout is untouched: the tool ran on a copy",
  );
});

test("a changeset mixing a private package with the released one fails with the tool's message", (t) => {
  const f = fixture(t);
  f.changesetFile("planned-session-moves", {
    "@sealant/mend": "minor",
    "@mend/api-server": "minor",
  });
  f.commit();
  // As on a GitHub runner, where the tool colours its output.
  const result = f.check(undefined, undefined, { GITHUB_ACTIONS: "true", FORCE_COLOR: "1" });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /^Found mixed changeset planned-session-moves$/m);
  assert.match(
    result.stderr,
    /Mixed changesets that contain both ignored and not ignored packages are not allowed/,
  );
  assert.match(result.stderr, /added or changed: \.changeset\/planned-session-moves\.md/);
  assert.doesNotMatch(result.stderr, /^\s+at /m, "the stack trace is noise");
  assert.doesNotMatch(result.stderr, /\u001b|🦋/u, "no colour codes or prefixes in the message");
  assert.match(
    result.stdout,
    /^::error title=Changeset::.*%0AFound mixed changeset planned-session-moves%0A/m,
  );
});

test("a changeset naming only private packages fails, naming the file and why", (t) => {
  const f = fixture(t);
  f.changesetFile("good-change", { "@sealant/mend": "patch" });
  f.changesetFile("paired-node-tunnel", { "@mend/api-server": "minor" });
  f.commit();
  const result = f.check();
  assert.equal(result.status, 1, "changeset version exits 0 for it, so the file is what fails");
  assert.match(result.stderr, /^\.changeset\/paired-node-tunnel\.md: .*left it in place/m);
  assert.doesNotMatch(result.stderr, /good-change/);
});

test("a changeset naming a package outside the workspace fails with the tool's message", (t) => {
  const f = fixture(t);
  f.changesetFile("typo", { "@sealant/mendd": "patch" });
  f.commit();
  const result = f.check();
  assert.equal(result.status, 1);
  assert.match(result.stderr, /for package @sealant\/mendd which is not in the workspace/);
});

test("GitHub Actions annotates the file it fails", (t) => {
  const f = fixture(t);
  f.changesetFile("paired-node-tunnel", { "@mend/api-server": "minor" });
  f.commit();
  const result = spawnSync(process.execPath, [script, f.base, f.git("rev-parse", "HEAD")], {
    cwd: f.cwd,
    env: { ...process.env, GITHUB_ACTIONS: "true" },
    encoding: "utf8",
  });
  assert.equal(result.status, 1);
  assert.match(
    result.stdout,
    /^::error file=\.changeset\/paired-node-tunnel\.md,title=Changeset::/m,
  );
});

test("a change outside .changeset/ runs nothing, and the base's leftovers are not this change's", (t) => {
  const f = fixture(t);
  f.changesetFile("old-private", { "@mend/api-server": "minor" });
  const leftover = f.commit();
  f.write("apps/cli/src/index.ts", "export {};\n");
  f.commit();
  const unrelated = f.check(leftover);
  assert.equal(unrelated.status, 0, unrelated.stderr);
  assert.match(unrelated.stdout, /No \.changeset\/ path changed/);
  f.changesetFile("good-change", { "@sealant/mend": "patch" });
  f.commit();
  const added = f.check(leftover);
  assert.equal(added.status, 0, added.stderr);
  assert.match(added.stdout, /consumed \.changeset\/good-change\.md/);
});

test("a config change alone still runs the tool over the changesets already pending", (t) => {
  const f = fixture(t);
  const versioned = config.replace(
    '"privatePackages": { "version": false',
    '"privatePackages": { "version": true',
  );
  assert.notEqual(versioned, config, "the fixture flips the config's privatePackages.version");
  // Valid while private packages are versioned; mixed once they are not.
  f.write(".changeset/config.json", versioned);
  f.changesetFile("both", { "@sealant/mend": "patch", "@mend/api-server": "minor" });
  const pending = f.commit();
  f.write(".changeset/config.json", config);
  f.commit();
  const result = f.check(pending);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Found mixed changeset both/);
  assert.match(result.stderr, /added or changed: none/);
});

test("refuses arguments that are not two commit ids", (t) => {
  const f = fixture(t);
  const result = spawnSync(process.execPath, [script, "main"], { cwd: f.cwd, encoding: "utf8" });
  assert.equal(result.status, 2);
  assert.match(result.stderr, /usage/);
});
