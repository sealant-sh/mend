// refresher.sh's `next` and `state` against a fake ssh: the copy's worker has been up as long as each
// case says, and sealant's database answers with a fixed row. No copy is reached, nothing is lifted.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const script = join(dirname(fileURLToPath(import.meta.url)), "refresher.sh");
const epoch = (utc) => Date.parse(utc) / 1000;

// A fake ssh: the worker's elapsed seconds for the ps command, a fixed row for psql, and every
// command it was asked to run kept in `calls`.
const run = ({ now, workerUp, args, ps = true }) => {
  const dir = mkdtempSync(join(tmpdir(), "refresher-test-"));
  try {
    const calls = join(dir, "calls");
    writeFileSync(
      join(dir, "ssh"),
      `#!/usr/bin/env bash
cmd=\${!#}
printf '%s\\n' "$cmd" >>"${calls}"
case $cmd in
  *pgrep*) ${ps ? `echo "  ${workerUp}"` : "exit 1"} ;;
  *psql*) cat >/dev/null; echo "login codex auth-json · active · synced 2026-11-30T03:05Z · claim free · refreshed" ;;
esac
`,
    );
    chmodSync(join(dir, "ssh"), 0o755);
    const result = spawnSync("bash", [script, ...args], {
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: `${dir}:${process.env.PATH}`,
        MEND_VERIFY_BOX_SSH: "root@copy -p 2201",
        REFRESHER_NOW: String(epoch(now)),
      },
    });
    return { ...result, calls: readFileSync(calls, "utf8") };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

// 30 Nov's lane A: the deploy restarted the worker at 02:05:54, so its checks fall at :05:54.
const deployed = "2026-12-09T02:05:54Z";
const up = (now) => epoch(now) - epoch(deployed);

test("next names the first check at or after the window's opening, and the sleep to 5 minutes past it", () => {
  // The window opens 03:05 on 9 Dec, about a minute before the first check: that check refreshes.
  const now = "2026-12-09T03:40:00Z";
  const late = run({
    now,
    workerUp: up(now),
    args: ["next", "2026-12-09T03:05Z"],
  });
  assert.equal(late.status, 0, late.stderr);
  // Now is past the first check, so the next one, an hour on, is the first that can still come.
  assert.equal(
    late.stdout.trim(),
    "next Codex check about 2026-12-09T04:05:54Z · at or after 2026-12-09T03:05:00Z · worker started 2026-12-09T02:05:54Z · wait 1854 s",
  );
  const early = run({
    now: "2026-12-09T02:30:00Z",
    workerUp: up("2026-12-09T02:30:00Z"),
    args: ["next", "2026-12-09T03:05Z"],
  });
  assert.match(early.stdout, /^next Codex check about 2026-12-09T03:05:54Z · .* · wait 2454 s$/m);
});

test("a window opening after the first check waits for the check after it", () => {
  // A worker restarted a minute later than the window's minute: 03:06:30 is the first check after 03:05:54.
  const now = "2026-12-09T02:10:00Z";
  const result = run({
    now,
    workerUp: epoch(now) - epoch("2026-12-09T02:06:30Z"),
    args: ["next", "2026-12-09T03:05:54Z"],
  });
  assert.match(result.stdout, /^next Codex check about 2026-12-09T03:06:30Z /);
  // One a minute earlier: its first check comes before the window, so the second is the one.
  const before = run({
    now,
    workerUp: epoch(now) - epoch("2026-12-09T02:04:30Z"),
    args: ["next", "2026-12-09T03:05:54Z"],
  });
  assert.match(before.stdout, /^next Codex check about 2026-12-09T04:04:30Z /);
});

test("a window already open names the first check from now, never one before the worker's first hour", () => {
  const now = "2026-12-10T02:20:00Z";
  const result = run({
    now,
    workerUp: epoch(now) - epoch("2026-12-10T02:15:00Z"),
    args: ["next", "2026-12-09T03:05Z"],
  });
  assert.match(
    result.stdout,
    /^next Codex check about 2026-12-10T03:15:00Z · at or after 2026-12-09T03:05:00Z /,
  );
});

test("state adds the sweeper's line after the logins, and reads no secret", () => {
  const now = "2026-12-09T02:30:00Z";
  const result = run({ now, workerUp: up(now), args: ["state"] });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.stdout.trim().split("\n"), [
    "login codex auth-json · active · synced 2026-11-30T03:05Z · claim free · refreshed",
    "sweeper · worker started 2026-12-09T02:05:54Z · next Codex check about 2026-12-09T03:05:54Z",
  ]);
  // Only the state query and the worker's elapsed time: nothing that lifts or holds a claim.
  assert.doesNotMatch(result.calls, /update /);
});

test("with no worker found, next fails and state says so", () => {
  const now = "2026-12-09T02:30:00Z";
  const next = run({
    now,
    workerUp: 0,
    ps: false,
    args: ["next", "2026-12-09T03:05Z"],
  });
  assert.equal(next.status, 1);
  assert.equal(next.stdout.trim(), "next · worker not found");
  const state = run({ now, workerUp: 0, ps: false, args: ["state"] });
  assert.equal(state.status, 0);
  assert.match(state.stdout, /^sweeper · worker not found$/m);
});
