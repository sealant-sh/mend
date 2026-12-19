#!/usr/bin/env node
import { createHash, randomUUID } from "node:crypto";
// handoff.t3-import's fixture (flows.md): an isolated T3CODE_HOME with one Antigravity thread (a
// completed chat, its conversation database's WAL held open) and 25 Claude threads in one checkout,
// as the flow's Needs line asks: a repeated question and reply, then a second reply and a Bash
// result with a NUL in thread 1; about 40 MiB of turns in thread 2; one thread settled, one pinned,
// one snoozed and one active. Built on T3's own schema, read from apps/cli/src/test/t3-machine.ts.
//
//   node .agents/skills/box-main-run/recipes/t3-import-fixture.mjs <dir> <checkout> <tag>
//
// <dir> gets t3/ (point T3CODE_HOME at <dir>/t3), .claude/ and fixture-manifest.json; <checkout> is
// the flow's disposable clone of <p>; <tag> marks the thread titles (the commit's first 8
// characters). The process keeps both SQLite WALs open, as T3 Code does while it runs, until a file
// <dir>/release-wal appears: start it detached, and `touch <dir>/release-wal` after the imports.
//
// It is Opus's builder of 18 and 19 Dec, where the flow's CLI half was seen. Sol's hand-written
// fixture of 19 Dec gave the Antigravity messages the created_at values `a` and `u`, so the reply
// sorted before the question (SLNT-1735 round, SLNT-1732): here both carry one real time, in order.
import fs from "node:fs";
import path from "node:path";
import { dirname as dirOf } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
const [root, checkout, tag] = process.argv.slice(2);
if (!root || !checkout || !tag) {
  console.error("usage: t3-import-fixture.mjs <dir> <checkout> <tag>");
  process.exit(2);
}
const repo = path.resolve(dirOf(fileURLToPath(import.meta.url)), "../../../..");
const t3 = path.join(root, "t3");
const claude = path.join(root, ".claude");
const write = (p, t) => {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, t);
};
const schemaFile = fs.readFileSync(path.join(repo, "apps/cli/src/test/t3-machine.ts"), "utf8");
const mark = "export const SCHEMA = " + String.fromCharCode(96);
const schema = schemaFile.split(mark)[1].split(String.fromCharCode(96) + ";")[0];
fs.mkdirSync(path.join(t3, "userdata"), { recursive: true });
const db = new DatabaseSync(path.join(t3, "userdata", "statev2.sqlite"));
db.exec("PRAGMA journal_mode=WAL;" + schema);
db.prepare("INSERT INTO projection_projects VALUES (?,?,?,?,?,?,?)").run(
  "daily",
  "Daily import",
  checkout,
  "",
  "",
  null,
  null,
);

write(
  path.join(t3, "userdata", "settings.json"),
  JSON.stringify({
    providerInstances: {
      "claude-fixture": { driver: "claudeAgent", config: { homePath: claude } },
      "agy-fixture": { driver: "antigravity" },
    },
  }),
);
const now = new Date().toISOString();
const manifest = [];
function thread(index, driver, nativeId, instance) {
  const tid = "daily-" + index,
    pt = "provider-" + index,
    title =
      index === 0
        ? "Daily Antigravity " + tag
        : index === 1
          ? "Daily Claude sample " + tag
          : index === 2
            ? "Daily Claude long " + tag
            : "Daily Claude " + index + " " + tag;
  const payload = {
    id: tid,
    title,
    branch: "import-" + tag,
    worktreePath: checkout,
    modelSelection: {
      instanceId: instance,
      model: driver === "antigravity" ? "antigravity-default" : "claude-3-7-sonnet-20250219",
      options: [
        { id: "effort", value: "high" },
        { id: "reasoningEffort", value: "high" },
      ],
    },
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: tid },
    ...(index === 3 ? { settledOverride: "settled", settledAt: now } : {}),
    ...(index === 4 ? { pinnedAt: now } : {}),
    ...(index === 5 ? { snoozedUntil: "2027-01-01T00:00:00Z", snoozedAt: now } : {}),
    ...(index === 6 ? { settledOverride: "active", unsettledAt: now } : {}),
  };
  db.prepare(
    "INSERT INTO orchestration_v2_projection_threads (thread_id,project_id,title,default_provider,runtime_mode,interaction_mode,active_provider_thread_id,created_at,updated_at,payload_json) VALUES (?,?,?,?,?,?,?,?,?,?)",
  ).run(
    tid,
    "daily",
    title,
    driver,
    "full-access",
    "default",
    pt,
    now,
    now,
    JSON.stringify(payload),
  );
  db.prepare(
    "INSERT INTO orchestration_v2_projection_provider_threads (provider_thread_id,thread_id,provider,status,updated_at,payload_json) VALUES (?,?,?,?,?,?)",
  ).run(
    pt,
    tid,
    instance,
    "idle",
    now,
    JSON.stringify({
      id: pt,
      driver,
      providerInstanceId: instance,
      nativeThreadRef: { driver, nativeId, strength: "strong" },
    }),
  );
  manifest.push({ title, thread: tid, nativeId });
  return { tid, pt };
}
const agy = randomUUID();
const agyThread = thread(0, "antigravity", agy, "agy-fixture");
db.exec(
  "CREATE TABLE orchestration_v2_projection_runs (run_id TEXT,thread_id TEXT,provider_thread_id TEXT,ordinal INTEGER);CREATE TABLE orchestration_v2_projection_messages (message_id TEXT,thread_id TEXT,run_id TEXT,role TEXT,payload_json TEXT,streaming INTEGER,created_at TEXT);",
);
db.prepare("INSERT INTO orchestration_v2_projection_runs VALUES (?,?,?,?)").run(
  "completed-chat",
  agyThread.tid,
  agyThread.pt,
  1,
);
for (const [id, role, text] of [
  ["q", "user", "fix cart"],
  ["a", "assistant", "fixed"],
])
  db.prepare("INSERT INTO orchestration_v2_projection_messages VALUES (?,?,?,?,?,?,?)").run(
    id,
    agyThread.tid,
    "completed-chat",
    role,
    JSON.stringify({ text }),
    0,
    now,
  );
const agyHome = path.join(
  t3,
  "userdata",
  "providers",
  "antigravity",
  createHash("sha256").update("agy-fixture").digest("hex"),
  "antigravity-acp",
);
fs.mkdirSync(path.join(agyHome, "conversations"), { recursive: true });

const agyDb = new DatabaseSync(path.join(agyHome, "conversations", agy + ".db"));
agyDb.exec(
  "PRAGMA journal_mode=WAL;CREATE TABLE trajectory_meta (cascade_id TEXT);CREATE TABLE steps (step_payload BLOB);INSERT INTO steps VALUES (x'00FF80');",
);
agyDb.prepare("INSERT INTO trajectory_meta VALUES (?)").run(agy);
for (let index = 1; index <= 25; index++) {
  const nativeId = randomUUID();
  thread(index, "claudeAgent", nativeId, "claude-fixture");
  const entry = (type, message, uuid = randomUUID()) => ({
    type,
    sessionId: nativeId,
    cwd: checkout,
    uuid,
    timestamp: now,
    message,
  });
  const question = entry("user", { role: "user", content: "first repeated question" });
  const answer = entry("assistant", {
    id: randomUUID(),
    role: "assistant",
    content: [{ type: "text", text: "first reply" }],
    stop_reason: "end_turn",
  });
  const lines = [question, answer];
  if (index === 1) {
    lines.push(
      question,
      answer,
      entry("assistant", {
        id: randomUUID(),
        role: "assistant",
        content: [
          { type: "tool_use", id: "bash-sample", name: "Bash", input: { command: "printf a" } },
        ],
        stop_reason: "tool_use",
      }),
      entry("user", {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: "bash-sample", content: "left\u0000right" }],
      }),
      entry("assistant", {
        id: randomUUID(),
        role: "assistant",
        content: [{ type: "text", text: "second reply" }],
        stop_reason: "end_turn",
      }),
    );
  }
  if (index === 2) {
    const output = "command-output " + "x".repeat(7800);
    for (let turn = 0; turn < 5000; turn++) {
      lines.push(
        entry("user", { role: "user", content: "Continue step " + turn }),
        entry("assistant", {
          id: randomUUID(),
          role: "assistant",
          content: [
            {
              type: "tool_use",
              id: "todo-" + turn,
              name: "TodoWrite",
              input: {
                todos: [
                  { content: "Check step " + turn, status: "completed", activeForm: "Checking" },
                ],
              },
            },
            {
              type: "tool_use",
              id: "bash-" + turn,
              name: "Bash",
              input: { command: "echo step " + turn },
            },
          ],
          stop_reason: "tool_use",
        }),
        entry("user", {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: "bash-" + turn, content: output }],
        }),
        entry("assistant", {
          id: randomUUID(),
          role: "assistant",
          content: [{ type: "text", text: "Step " + turn + " completed." }],
          stop_reason: "end_turn",
        }),
      );
    }
    lines.push(
      entry("assistant", {
        id: randomUUID(),
        role: "assistant",
        content: [{ type: "text", text: "Long history final answer." }],
        stop_reason: "end_turn",
      }),
    );
  }
  write(
    path.join(claude, "projects", checkout.replace(/[^a-zA-Z0-9]/g, "-"), nativeId + ".jsonl"),
    lines.map((l) => JSON.stringify(l)).join("\n") + "\n",
  );
}
write(path.join(root, "fixture-manifest.json"), JSON.stringify(manifest, null, 2));
console.log("Prepared 26 threads; both SQLite WAL connections remain open.");
setInterval(() => {
  if (fs.existsSync(path.join(root, "release-wal"))) {
    agyDb.close();
    db.close();
    console.log("fixture WALs closed");
    process.exit(0);
  }
}, 1000);
