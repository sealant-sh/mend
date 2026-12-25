import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";

import {
  createLogCapture,
  createScrubber,
  idsOf,
  LineAssembler,
  levelOf,
  RollingLog,
  secretValuesOf,
} from "./bundle-log-capture.mjs";
import { ProcessSupervisor } from "./process-supervisor.mjs";

const scratch = () => mkdtemp(path.join(os.tmpdir(), "mend-log-capture-"));

const readRecords = async (file) =>
  (await readFile(file, "utf8"))
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line));

test("secret values come from secret-named variables and URL passwords, never paths", () => {
  const secrets = secretValuesOf({
    BETTER_AUTH_SECRET: "auth-secret-value-123",
    SEALANT_SERVICE_KEYS: "svc-key-abcdefgh",
    WORKSPACE_SSH_GATEWAY_TOKEN: "gw-token-12345678",
    DATABASE_URL: "postgres://mend:db%2Fpass@postgres:5432/mend",
    SSH_GATEWAY_HOST_KEY_PATH: "/var/lib/mend/ssh/ssh_gateway_host_key",
    SEALANT_MAC_VMD_TOKEN_FILE: "/run/secrets/token",
    APP_URL: "https://mend.example.com",
    SHORT_TOKEN: "abc",
    PATH: "/usr/bin",
  });
  assert.ok(secrets.includes("auth-secret-value-123"));
  assert.ok(secrets.includes("svc-key-abcdefgh"));
  assert.ok(secrets.includes("gw-token-12345678"));
  assert.ok(secrets.includes("db/pass"));
  assert.ok(secrets.includes("db%2Fpass"));
  assert.ok(!secrets.some((value) => value.startsWith("/")));
  assert.ok(!secrets.includes("https://mend.example.com"));
  assert.ok(!secrets.includes("abc"));
});

test("the scrubber removes known values and credential shapes, keeping what names them", () => {
  const scrub = createScrubber(["super-secret-value"]);
  const cases = [
    ["boot with super-secret-value set", "boot with [removed] set"],
    ["Authorization: Bearer abcdefghijklmnop", "Authorization: [removed]"],
    ["sent Bearer abcdefghijklmnop to sealant", "sent Bearer [removed] to sealant"],
    [
      "connect postgres://mend:hunter22@db:5432/mend",
      "connect postgres://mend:[removed]@db:5432/mend",
    ],
    ["token ghp_0123456789abcdefghijABCDEFGHIJ used", "token [removed] used"],
    ["key sk-ant-0123456789abcdefghij0123", "key [removed]"],
    ["slack xoxb-1234567890-abcdef", "slack [removed]"],
    ["aws AKIAABCDEFGHIJKLMNOP here", "aws [removed] here"],
    ["jwt eyJhbGciOiJIUzI1.eyJzdWIiOiIxMjM0.SflKxwRJSMeKKF2QT4", "jwt [removed]"],
    ['{"password":"letmein99","user":"a"}', '{"password":"[removed]","user":"a"}'],
    ["apiKey=abcd1234 next", "apiKey=[removed] next"],
    [
      "-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaA==\n-----END OPENSSH PRIVATE KEY-----",
      "[removed]",
    ],
  ];
  for (const [input, expected] of cases) assert.equal(scrub(input), expected, input);
  // Ordinary words survive.
  assert.equal(scrub("image build step 24/24 for ws_1234"), "image build step 24/24 for ws_1234");
  assert.equal(scrub("tokens: 12"), "tokens: 12");
});

test("levels come from JSON, logfmt, Effect's pretty logger, tags, and stderr words", () => {
  assert.equal(levelOf('{"level":50,"msg":"x"}', "stdout", { level: 50 }), "error");
  assert.equal(levelOf('{"level":"warn"}', "stdout", { level: "warn" }), "warn");
  assert.equal(levelOf("timestamp=x level=WARN fiber=#1 message=hi", "stdout"), "warn");
  assert.equal(levelOf("[14:02:11.204] ERROR (#12): failed", "stdout"), "error");
  assert.equal(levelOf("[14:02:11.204] INFO (#12): ok", "stderr"), "info");
  assert.equal(levelOf("WARN: low disk", "stdout"), "warn");
  assert.equal(levelOf("Error: connect ECONNREFUSED", "stderr"), "error");
  assert.equal(levelOf("Error: connect ECONNREFUSED", "stdout"), "error");
  assert.equal(levelOf("no error: all fine", "stdout"), "info");
  assert.equal(levelOf("[bundle] ready", "stdout"), "info");
});

test("workspace and session ids come from JSON, logfmt and annotation lines", () => {
  assert.deepEqual(idsOf('{"workspaceId":"ws_abc123","sessionId":"s-1234"}'), {
    workspaceId: "ws_abc123",
    sessionId: "s-1234",
  });
  assert.deepEqual(idsOf("launch done workspaceId=wk-9f8e sessionId=abcd-ef"), {
    workspaceId: "wk-9f8e",
    sessionId: "abcd-ef",
  });
  assert.deepEqual(idsOf("[1] INFO (#1): x\n  sealantWorkspaceId: 9d1e7a2b"), {
    workspaceId: "9d1e7a2b",
  });
  assert.deepEqual(idsOf("nothing here"), {});
});

test("an indented line joins the record before it; a partial line waits for its end", async () => {
  const records = [];
  const assembler = new LineAssembler((lines) => records.push(lines), { waitMs: 10 });
  assembler.push("[1] ERROR (#1): failed\n  sessionId: abc\n    at f (x.js:1)\n[2] INFO");
  assembler.push(" (#1): next\nplain");
  assert.deepEqual(records, [["[1] ERROR (#1): failed", "  sessionId: abc", "    at f (x.js:1)"]]);
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.deepEqual(records[1], ["[2] INFO (#1): next"]);
  assembler.end();
  assert.deepEqual(records[2], ["plain"]);
  assert.equal(records.length, 3);
});

test("a rolling log rotates once it is full and keeps one file before it", async () => {
  const dir = await scratch();
  try {
    const log = new RollingLog(dir, "sealant-worker", { maxBytes: 200 });
    for (let index = 0; index < 10; index += 1) log.append({ index, pad: "x".repeat(40) });
    log.close();
    const files = (await readdir(dir)).sort();
    assert.deepEqual(files, ["sealant-worker.1.jsonl", "sealant-worker.jsonl"]);
    const current = await readRecords(path.join(dir, "sealant-worker.jsonl"));
    const rotated = await readRecords(path.join(dir, "sealant-worker.1.jsonl"));
    assert.equal(current.at(-1).index, 9);
    assert.ok(rotated.length > 0 && rotated.at(-1).index === current[0].index - 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("the supervisor passes output through and keeps scrubbed records per process", async () => {
  const dir = await scratch();
  const capture = createLogCapture({
    dir: path.join(dir, "logs"),
    secrets: ["very-secret-token"],
    waitMs: 5,
    now: () => new Date("2026-12-25T12:00:00.000Z"),
  });
  const supervisor = new ProcessSupervisor({ capture });
  try {
    const script = [
      'console.log("hello workspaceId=ws_1234 very-secret-token");',
      'console.error("Error: boom");',
      'console.error("    at main (x.js:1)");',
    ].join("");
    // Its output also reaches this test's stdout and stderr, as it reaches the container's.
    const tracked = await supervisor.start({
      name: "sealant-worker",
      command: [process.execPath, "-e", script],
      env: process.env,
    });
    await tracked.exited;
    // The streams close after the exit; the records follow.
    await new Promise((resolve) => setTimeout(resolve, 100));
    capture.close();
    const records = await readRecords(path.join(dir, "logs", "sealant-worker.jsonl"));
    assert.deepEqual(records, [
      {
        time: "2026-12-25T12:00:00.000Z",
        service: "sealant-worker",
        stream: "stdout",
        level: "info",
        message: "hello workspaceId=ws_1234 [removed]",
        workspaceId: "ws_1234",
      },
      {
        time: "2026-12-25T12:00:00.000Z",
        service: "sealant-worker",
        stream: "stderr",
        level: "error",
        message: "Error: boom\n    at main (x.js:1)",
      },
    ]);
  } finally {
    await supervisor.shutdown("SIGKILL", 0);
    await rm(dir, { recursive: true, force: true });
  }
});

test("a supervisor note is kept as the supervisor's own line", async () => {
  const dir = await scratch();
  try {
    const capture = createLogCapture({ dir, now: () => new Date(0) });
    capture.note("supervisor", "error", "[bundle] the t3code gateway was not started");
    capture.close();
    assert.deepEqual(await readRecords(path.join(dir, "supervisor.jsonl")), [
      {
        time: "1970-01-01T00:00:00.000Z",
        service: "supervisor",
        stream: "stderr",
        level: "error",
        message: "[bundle] the t3code gateway was not started",
      },
    ]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("bundle-logs reads the tail of the named processes, then what each wrote since", async () => {
  const { readSince, readTail, formatRecord } = await import("./bundle-logs.mjs");
  const { appendFile, rename, writeFile } = await import("node:fs/promises");
  const dir = await scratch();
  const line = (time, service, message) =>
    `${JSON.stringify({ time, service, stream: "stdout", level: "info", message })}\n`;
  try {
    await writeFile(
      path.join(dir, "sealant-worker.1.jsonl"),
      line("2026-12-25T10:00:00Z", "sealant-worker", "old"),
    );
    await writeFile(
      path.join(dir, "sealant-worker.jsonl"),
      line("2026-12-25T10:00:02Z", "sealant-worker", "new"),
    );
    await writeFile(
      path.join(dir, "mend-api.jsonl"),
      line("2026-12-25T10:00:01Z", "mend-api", "api"),
    );
    const tail = await readTail(dir, ["sealant-worker", "mend-api", "mend-web"], 10);
    assert.deepEqual(tail.records.map(formatRecord), [
      "2026-12-25T10:00:00Z sealant-worker info old",
      "2026-12-25T10:00:01Z mend-api info api",
      "2026-12-25T10:00:02Z sealant-worker info new",
    ]);
    assert.equal(
      (await readTail(dir, ["sealant-worker", "mend-api"], 1)).records[0].message,
      "new",
    );

    // A half-written record waits; a rotation is read to its end; a later process is read whole.
    const worker = path.join(dir, "sealant-worker.jsonl");
    const next = line("2026-12-25T10:00:03Z", "sealant-worker", "next");
    await appendFile(worker, next.slice(0, 10));
    let since = await readSince(dir, ["sealant-worker", "mend-web"], tail.cursor);
    assert.deepEqual(since.records, []);
    await appendFile(worker, next.slice(10));
    await rename(worker, path.join(dir, "sealant-worker.1.jsonl"));
    await writeFile(worker, line("2026-12-25T10:00:04Z", "sealant-worker", "rotated"));
    await writeFile(
      path.join(dir, "mend-web.jsonl"),
      line("2026-12-25T10:00:05Z", "mend-web", "web"),
    );
    since = await readSince(dir, ["sealant-worker", "mend-web"], since.cursor);
    assert.deepEqual(
      since.records.map((record) => record.message),
      ["next", "rotated", "web"],
    );
    assert.deepEqual(
      (await readSince(dir, ["sealant-worker", "mend-web"], since.cursor)).records,
      [],
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
