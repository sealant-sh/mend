// logins.mjs against a dump and a credentials key the test makes: a sealed Codex login whose access
// token expires when each case says, never the run's own.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createCipheriv, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const script = join(dirname(fileURLToPath(import.meta.url)), "logins.mjs");
const key = randomBytes(32);

const seal = (value) => {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const body = Buffer.concat([cipher.update(JSON.stringify(value)), cipher.final()]);
  return ["v1", "aes", iv, cipher.getAuthTag(), body]
    .map((part) => (Buffer.isBuffer(part) ? part.toString("base64url") : part))
    .join(".");
};
const jwt = (claims) =>
  ["e30", Buffer.from(JSON.stringify(claims)).toString("base64url"), "c2ln"].join(".");

const codexRow = ({
  expires,
  refreshed = "2026-11-30T03:05:54Z",
  claim = "2999-01-01 00:00:00+00",
}) =>
  [
    "codex",
    "auth-json",
    "active",
    "\\N",
    seal({
      authJson: JSON.stringify({
        tokens: { access_token: jwt({ exp: Date.parse(expires) / 1000 }) },
        last_refresh: refreshed,
      }),
    }),
    claim,
    "2026-11-30 03:05:54+00",
  ].join("\t");

const HEADER =
  "COPY public.connected_accounts (provider, kind, status, archived_at, encrypted_payload, refresh_claimed_until, last_synced_at) FROM stdin;";
const table = (rows) => [HEADER, ...rows, "\\."];

// Runs the script on a dump of `lines` (by default, the table alone) and returns its exit and output.
const spawn = (lines) => {
  const dir = mkdtempSync(join(tmpdir(), "logins-test-"));
  try {
    const dump = join(dir, "world.sql");
    const identity = join(dir, "identity.env");
    if (lines !== null) writeFileSync(dump, [...lines, ""].join("\n"));
    writeFileSync(identity, `SEALANT_CREDENTIALS_KEY='${key.toString("base64")}'\n`);
    return spawnSync(process.execPath, [script, dump, identity], { encoding: "utf8" });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};
const run = (rows, lines = table(rows)) => {
  const result = spawn(lines);
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
};

test("the login refreshed on 30 Nov is refreshed on the run of 9 Dec, its window opening mid-run", () => {
  const line = run([codexRow({ expires: "2026-12-10T03:05:54Z" })]);
  assert.match(
    line,
    /^login codex auth-json · active · access expires 2026-12-10T03:05Z \(in -?[\d.]+ h\)/,
  );
  assert.match(line, / · refreshed 2026-11-30T03:05Z · /);
  assert.match(
    line,
    / · refresh on the run of 2026-12-09 \(sealant's window opens 2026-12-09T03:05Z\) · held$/,
  );
});

test("the refresh's run is the first to start less than 30 hours before expiry", () => {
  const cases = [
    // 20 Nov's login: the window opened at 18:04 the day before, after that day's run.
    ["2026-11-30T18:04:00Z", "2026-11-30"],
    // Exactly 30 hours after a run's start: that run is not within 30 hours, the next one is.
    ["2026-12-10T08:00:00Z", "2026-12-10"],
    ["2026-12-10T07:59:00Z", "2026-12-09"],
    // Expiring before 02:00: the window is open before the run of the day before starts.
    ["2026-12-10T01:30:00Z", "2026-12-09"],
    // Across a month's end.
    ["2027-01-01T06:00:00Z", "2026-12-31"],
  ];
  for (const [expires, night] of cases) {
    const line = run([codexRow({ expires })]);
    assert.match(line, new RegExp(` · refresh on the run of ${night} `), `${expires}: ${line}`);
  }
});

test("a login free of the claim reads free, and a Claude login names no refresh run", () => {
  const claude = [
    "claude",
    "credentials-json",
    "active",
    "\\N",
    seal({
      credentialsJson: JSON.stringify({
        claudeAiOauth: { expiresAt: Date.parse("2026-12-01T00:00:00Z") },
      }),
    }),
    "\\N",
    "2026-11-30 03:05:54+00",
  ].join("\t");
  const [first, second] = run([
    claude,
    codexRow({ expires: "2026-12-10T03:05:54Z", claim: "\\N" }),
  ]).split("\n");
  assert.match(
    first,
    /^login claude credentials-json · active · access expires 2026-12-01T00:00Z .* · free$/,
  );
  assert.doesNotMatch(first, /refresh on the run/);
  assert.match(second, / · refresh on the run of 2026-12-09 .* · free$/);
});

test("an archived login is left out", () => {
  const archived = codexRow({ expires: "2026-12-10T03:05:54Z" }).replace(
    "\t\\N\t",
    "\t2026-11-01 00:00:00+00\t",
  );
  assert.equal(run([archived]), "");
});

test("the table is found among a whole dump's others, and nothing after its end is read as a login", () => {
  const row = codexRow({ expires: "2026-12-10T03:05:54Z" });
  const lines = [
    "--",
    "-- PostgreSQL database cluster dump",
    "--",
    "COPY public.accounts (id, name) FROM stdin;",
    "1\tsomeone",
    "\\.",
    "",
    ...table([row]),
    "",
    // A second table of the same columns: a reader that ran past the first table's end would print
    // this login too.
    "COPY public.connected_accounts_archive (provider, kind, status, archived_at, encrypted_payload, refresh_claimed_until, last_synced_at) FROM stdin;",
    codexRow({ expires: "2027-01-01T06:00:00Z" }),
    "\\.",
    "-- PostgreSQL database cluster dump complete",
  ];
  const out = run([], lines).split("\n");
  assert.equal(out.length, 1, out.join("\n"));
  assert.match(out[0], / · access expires 2026-12-10T03:05Z .* · held$/);
});

test("a dump without the table, or no dump at all, exits 2", () => {
  const none = spawn(["COPY public.accounts (id, name) FROM stdin;", "1\tsomeone", "\\."]);
  assert.equal(none.status, 2);
  assert.match(none.stderr, /no connected_accounts in the dump/);
  const missing = spawn(null);
  assert.equal(missing.status, 2);
  assert.match(missing.stderr, /^logins\.mjs: ENOENT/);
  assert.equal(missing.stdout, "");
});
