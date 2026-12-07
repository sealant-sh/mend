#!/usr/bin/env node
// A stand-in for the `mend` CLI: `mend acp` speaking ACP v1 on stdio and replaying recorded turns
// in the shapes packages/acp sends, and the few other commands /mend runs. The prompt's words pick
// the turn: "parallel", "approve", "slow", "other", "fail", "long", "files", else the basic turn.
//
// FAKE_MEND_LOG: append every line both ways here. FAKE_MEND_STATE: a JSON file holding the ACP
// sessions this "machine" opened, so a second process can resume one and `acp sessions` lists it.
// FAKE_MEND_SIGNED_OUT=1: refuse as `mend acp` does without a login.
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createInterface } from "node:readline";

const log = (line) =>
  process.env.FAKE_MEND_LOG && appendFileSync(process.env.FAKE_MEND_LOG, `${line}\n`);
const statePath = process.env.FAKE_MEND_STATE;
const readState = () =>
  statePath && existsSync(statePath) ? JSON.parse(readFileSync(statePath, "utf8")) : {};
const writeState = (state) => statePath && writeFileSync(statePath, JSON.stringify(state));
const [command, ...rest] = process.argv.slice(2);
log(`argv ${JSON.stringify(process.argv.slice(2))}`);

if (command === "acp" && rest[0] === "sessions") {
  const state = readState();
  const sessions = Object.entries(state).map(([localId, row]) => ({
    localId,
    sessionId: row.sessionId,
    server: "http://mend.example",
    harness: row.harness,
    cwd: row.cwd,
    client: "pi",
    updatedAt: row.updatedAt,
  }));
  process.stdout.write(`${JSON.stringify({ sessions })}\n`);
  process.exit(0);
}
if (command === "acp" && rest[0] === "harnesses") {
  process.stdout.write(
    `${JSON.stringify({ status: "done", data: { harnesses: ["claude", "codex"], default: "claude" } })}\n`,
  );
  process.exit(0);
}
if (command === "acp" && rest[0] === "status") {
  process.stderr.write(
    "mend: unknown flag --json · usage: mend acp [--with <harness>] [--project <p>] [--client <name>] [--no-mirror]\n",
  );
  process.exit(2);
}
if (command === "history") {
  const row = Object.values(readState()).find((candidate) => candidate.sessionId === rest[0]);
  process.stdout.write(`${JSON.stringify({ data: { turns: row?.turns ?? [] } })}\n`);
  process.exit(0);
}
if (command === "pull") {
  process.stdout.write(`fetched ${rest[0]} into mend/fake-change (2 commits)\n`);
  process.exit(0);
}
if (command !== "acp") {
  process.stderr.write(`fake mend: no ${command}\n`);
  process.exit(2);
}

const harness = rest.includes("--with") ? rest[rest.indexOf("--with") + 1] : "claude";
// FAKE_MEND_ALIVE_DIR: one file per running `mend acp`, removed when it ends, for counting orphans.
const aliveDir = process.env.FAKE_MEND_ALIVE_DIR;
if (aliveDir) {
  mkdirSync(aliveDir, { recursive: true });
  writeFileSync(`${aliveDir}/${process.pid}`, "");
  process.on("exit", () => rmSync(`${aliveDir}/${process.pid}`, { force: true }));
}
// `--approvals` pins Ask before acting for this process, as `mend acp` does.
const pinnedApprovals = rest.includes("--approvals") ? rest[rest.indexOf("--approvals") + 1] : null;
const send = (message) => {
  const line = JSON.stringify({ jsonrpc: "2.0", ...message });
  log(`>> ${line}`);
  process.stdout.write(`${line}\n`);
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

let nextId = 1;
const pending = new Map();
const request = (method, params) =>
  new Promise((resolve) => {
    const id = `fake-${nextId++}`;
    pending.set(id, resolve);
    send({ id, method, params });
  });

let cancelled = false;
let turn = 0;
const update = (sessionId, u) =>
  send({ method: "session/update", params: { sessionId, update: u } });
const choice = {
  model: "default",
  thought_level: "default",
  mode: "default",
  approvals: pinnedApprovals ?? "bypass",
};
const configOptions = () => [
  {
    id: "model",
    name: "Model",
    category: "model",
    type: "select",
    currentValue: choice.model,
    options: [
      { value: "default", name: "Default" },
      { value: "gpt-5.5", name: "GPT-5.5" },
      { value: "gpt-5.5-mini", name: "GPT-5.5 mini" },
    ],
  },
  {
    id: "thought_level",
    name: "Thinking",
    category: "thought_level",
    type: "select",
    currentValue: choice.thought_level,
    options: ["default", "low", "medium", "high"].map((value) => ({ value, name: value })),
  },
  {
    id: "mode",
    name: "Mode",
    category: "mode",
    type: "select",
    currentValue: choice.mode,
    options: [
      { value: "default", name: "Default" },
      { value: "plan", name: "Plan" },
    ],
  },
  {
    id: "approvals",
    name: "Ask before acting",
    category: "_approvals",
    type: "select",
    currentValue: choice.approvals,
    options: [
      { value: "bypass", name: "Off" },
      { value: "ask", name: "On" },
    ],
  },
];

async function words(sessionId, channel, text, messageId) {
  for (const piece of text.match(/.{1,12}/gs) ?? []) {
    if (cancelled) return;
    update(sessionId, {
      sessionUpdate: channel,
      content: { type: "text", text: piece },
      messageId,
    });
    await sleep(30);
  }
}

async function runCommand(sessionId, id, cmd, output, steps = 3, ms = 200, exitCode = 0) {
  update(sessionId, {
    sessionUpdate: "tool_call",
    toolCallId: id,
    title: cmd,
    kind: "execute",
    status: "in_progress",
    content: [],
    rawInput: { command: cmd, cwd: process.cwd() },
  });
  let sofar = "";
  for (let i = 0; i < steps; i++) {
    if (cancelled) return;
    await sleep(ms);
    sofar += output[i] ?? "";
    update(sessionId, {
      sessionUpdate: "tool_call_update",
      toolCallId: id,
      content: [{ type: "content", content: { type: "text", text: sofar } }],
    });
  }
  update(sessionId, {
    sessionUpdate: "tool_call_update",
    toolCallId: id,
    status: exitCode === 0 ? "completed" : "failed",
    rawOutput: { exitCode },
  });
}

const SECRET_URL = "https://user:secret@host.example/";
const SECRET_KEY = "mak_fakeid_fakesecret0123";

const OLD = 'export const greet = (name) => {\n  return "hi " + name;\n};\n';
const NEW = "export const greet = (name) => {\n  return `Hello, ${name}!`;\n};\n";
const UNIFIED =
  '@@ -1,3 +1,3 @@\n export const greet = (name) => {\n-  return "hi " + name;\n+  return `Hello, ${name}!`;\n };\n';

async function edit(sessionId, id, diffs, status = "completed") {
  update(sessionId, {
    sessionUpdate: "tool_call",
    toolCallId: id,
    title: `Edit ${diffs.map((d) => d.file).join(", ")}`,
    kind: "edit",
    status: "in_progress",
    content: diffs.map((d) => ({
      type: "diff",
      path: `${process.cwd()}/${d.file}`,
      oldText: d.oldText,
      newText: d.newText,
    })),
    locations: diffs.map((d) => ({ path: `${process.cwd()}/${d.file}` })),
    rawInput: {
      filePath: `${process.cwd()}/${diffs[0].file}`,
      ...(diffs[0].unified ? { unifiedDiff: diffs[0].unified } : {}),
    },
  });
  await sleep(250);
  update(sessionId, { sessionUpdate: "tool_call_update", toolCallId: id, status });
}

/** With Ask before acting on, ask before a call; true when allowed. */
async function mayAct(sessionId, id, title) {
  if (choice.approvals !== "ask") return true;
  const answer = await request("session/request_permission", {
    sessionId,
    toolCall: { toolCallId: id, title, status: "pending" },
    options: [
      { optionId: "allow_once", name: "Allow", kind: "allow_once" },
      { optionId: "reject_once", name: "Decline", kind: "reject_once" },
    ],
  });
  return answer?.outcome?.outcome === "selected" && answer.outcome.optionId.startsWith("allow");
}

const remember = (sessionId, line) => {
  const state = readState();
  if (state[sessionId] === undefined) return;
  state[sessionId].history = [...(state[sessionId].history ?? []), line];
  state[sessionId].updatedAt = new Date().toISOString();
  writeState(state);
};

/** The verify driver's prompts (pi-client.mjs), by a word each holds. */
const scripted = {
  async "pi-proof"(s) {
    const t = turn;
    if (await mayAct(s, `w-${t}`, "Write pi-proof.txt"))
      await edit(s, `w-${t}`, [
        { file: "pi-proof.txt", oldText: null, newText: "written from pi\n" },
      ]);
    if (await mayAct(s, `c-${t}`, "cat pi-proof.txt"))
      await runCommand(s, `c-${t}`, "cat pi-proof.txt", ["written from pi\n"], 1, 100);
    await words(s, "agent_message_chunk", "Wrote and read pi-proof.txt.", `m${t}`);
  },
  async "refused.txt"(s) {
    const t = turn;
    const yes = await mayAct(s, `w-${t}`, "Write refused.txt");
    await edit(
      s,
      `w-${t}`,
      [{ file: "refused.txt", oldText: null, newText: "no\n" }],
      yes ? "completed" : "failed",
    );
    await words(s, "agent_message_chunk", yes ? "Wrote it." : "The write was declined.", `m${t}`);
  },
  async "definitely-missing"(s) {
    await runCommand(
      s,
      `c-${turn}`,
      "ls definitely-missing-file",
      ["ls: cannot access 'definitely-missing-file'\n"],
      1,
      100,
      2,
    );
    await words(s, "agent_message_chunk", "It exited with code 2.", `m${turn}`);
  },
  async "seq 1 3000"(s) {
    await turns.long(s);
  },
  async "sleep 60"(s) {
    await runCommand(
      s,
      `c-${turn}`,
      "sleep 60 && echo finished",
      Array.from({ length: 120 }, () => ""),
      120,
      500,
    );
  },
  async "still-running"(s) {
    await runCommand(
      s,
      `c-${turn}`,
      "sleep 20 && echo still-running",
      [...Array.from({ length: 19 }, () => ""), "still-running\n"],
      20,
      1000,
    );
    remember(s, "still-running");
  },
  async "wait-a-while"(s) {
    await runCommand(
      s,
      `c-${turn}`,
      "sleep 5 && echo waited",
      [...Array.from({ length: 19 }, () => ""), "waited\n"],
      20,
      250,
    );
    await words(s, "agent_message_chunk", "Waited.", `m${turn}`);
  },
  async ready(s) {
    await words(s, "agent_message_chunk", "ready", `m${turn}`);
  },
  async resumed(s) {
    await words(s, "agent_message_chunk", "resumed", `m${turn}`);
  },
};

const turns = {
  async basic(s) {
    const t = turn;
    await words(
      s,
      "agent_thought_chunk",
      "The person wants a friendlier greeting. Look at the file first.",
      `r${t}`,
    );
    await words(s, "agent_message_chunk", "I'll read greet.js first.", `m${t}a`);
    await runCommand(s, `cmd-${t}-1`, "cat greet.js", [OLD.slice(0, 32), OLD.slice(32), ""]);
    await words(s, "agent_message_chunk", "Now I'll change the greeting.", `m${t}b`);
    await edit(s, `edit-${t}-1`, [
      { file: "greet.js", oldText: OLD, newText: NEW, unified: UNIFIED },
    ]);
    await words(s, "agent_message_chunk", "Done: greet() now says Hello.", `m${t}c`);
  },
  async files(s) {
    const t = turn;
    await edit(s, `edit-${t}-many`, [
      { file: "greet.js", oldText: '  return "hi " + name;', newText: "  return `Hi, ${name}`;" },
      { file: "NOTES.md", oldText: null, newText: "# Notes\n\nGreeting changed.\n" },
    ]);
    await edit(
      s,
      `edit-${t}-refused`,
      [{ file: "secret.txt", oldText: "a", newText: "b" }],
      "failed",
    );
    await words(
      s,
      "agent_message_chunk",
      "Two files changed; the third edit was refused.",
      `m${t}a`,
    );
  },
  async parallel(s) {
    const t = turn;
    await words(s, "agent_message_chunk", "Running two checks at once.", `m${t}a`);
    const a = runCommand(s, `cmd-${t}-a`, "ls -la", ["total 8\n", "greet.js\n", ""], 3, 300);
    await sleep(20);
    const b = runCommand(s, `cmd-${t}-b`, "git status --short", [" M greet.js\n", ""], 2, 100);
    await sleep(400);
    const c = runCommand(s, `cmd-${t}-c`, "node -e 'console.log(1)'", ["1\n"], 1, 150);
    await Promise.all([a, b, c]);
    await words(s, "agent_message_chunk", "All three finished.", `m${t}b`);
  },
  async other(s) {
    const t = turn;
    update(s, {
      sessionUpdate: "tool_call",
      toolCallId: `ws-${t}`,
      title: "WebSearch: pi extensions",
      kind: "search",
      status: "in_progress",
      rawInput: { query: "pi extensions" },
    });
    await sleep(300);
    update(s, {
      sessionUpdate: "tool_call_update",
      toolCallId: `ws-${t}`,
      status: "completed",
      content: [{ type: "content", content: { type: "text", text: "3 results" } }],
    });
    update(s, {
      sessionUpdate: "tool_call",
      toolCallId: `pg-${t}`,
      title: "Preview: web on :3000",
      kind: "other",
      status: "completed",
      content: [
        {
          type: "content",
          content: {
            type: "resource_link",
            uri: "http://mend.example/sessions/s1",
            name: "Open in Mend",
          },
        },
      ],
    });
    await words(s, "agent_message_chunk", "Searched and opened a preview.", `m${t}a`);
  },
  async approve(s) {
    const t = turn;
    const id = `cmd-${t}-ask`;
    update(s, {
      sessionUpdate: "tool_call",
      toolCallId: id,
      title: "rm -rf build",
      kind: "execute",
      status: "pending",
      rawInput: { command: "rm -rf build" },
    });
    const answer = await request("session/request_permission", {
      sessionId: s,
      toolCall: { toolCallId: id, title: "rm -rf build", kind: "execute", status: "pending" },
      options: [
        { optionId: "allow_once", name: "Allow", kind: "allow_once" },
        { optionId: "allow_always", name: "Allow for this session", kind: "allow_always" },
        { optionId: "reject_once", name: "Decline", kind: "reject_once" },
      ],
    });
    log(`permission answer ${JSON.stringify(answer)}`);
    const allowed =
      answer?.outcome?.outcome === "selected" && answer.outcome.optionId.startsWith("allow");
    if (allowed) {
      update(s, { sessionUpdate: "tool_call_update", toolCallId: id, status: "in_progress" });
      await sleep(200);
      update(s, {
        sessionUpdate: "tool_call_update",
        toolCallId: id,
        status: "completed",
        rawOutput: { exitCode: 0 },
        content: [{ type: "content", content: { type: "text", text: "(removed)" } }],
      });
    } else update(s, { sessionUpdate: "tool_call_update", toolCallId: id, status: "failed" });
    await words(
      s,
      "agent_message_chunk",
      allowed ? "Removed build/." : "Left build/ alone.",
      `m${t}a`,
    );
  },
  async slow(s) {
    const t = turn;
    await words(s, "agent_message_chunk", "Running the long test suite.", `m${t}a`);
    await runCommand(
      s,
      `cmd-${t}-slow`,
      "pnpm test",
      Array.from({ length: 60 }, (_, i) => `test ${i} ok\n`),
      60,
      400,
    );
    await words(s, "agent_message_chunk", "Tests finished.", `m${t}b`);
  },
  async fail(s) {
    const t = turn;
    await runCommand(
      s,
      `cmd-${t}-fail`,
      "pnpm lint",
      ["src/a.ts:1:1 error no-unused-vars\n"],
      1,
      150,
      2,
    );
    await words(s, "agent_message_chunk", "Lint failed with exit code 2.", `m${t}a`);
  },
  // A login URL with a user name and password, and a Mend access key, in each of a command, its
  // output, an edit's diff, a link and the agent's words.
  async secrets(s) {
    const t = turn;
    await runCommand(
      s,
      `cmd-${t}-secret`,
      `git clone ${SECRET_URL}repo.git && echo ${SECRET_KEY}`,
      [`Cloning from ${SECRET_URL}repo.git\n`, `${SECRET_KEY}\n`],
      2,
      50,
    );
    await edit(s, `edit-${t}-secret`, [
      {
        file: "config.txt",
        oldText: "remote = none\n",
        newText: `remote = ${SECRET_URL}\nkey = ${SECRET_KEY}\n`,
      },
    ]);
    update(s, {
      sessionUpdate: "tool_call",
      toolCallId: `pg-${t}-secret`,
      title: `Preview: ${SECRET_URL}`,
      kind: "other",
      status: "completed",
      content: [
        { type: "content", content: { type: "resource_link", uri: SECRET_URL, name: "Open" } },
      ],
    });
    await words(
      s,
      "agent_message_chunk",
      `Cloned from ${SECRET_URL} with ${SECRET_KEY}.`,
      `m${t}a`,
    );
  },
  async long(s) {
    const t = turn;
    await runCommand(
      s,
      `cmd-${t}-long`,
      "seq 1 3000",
      [Array.from({ length: 3000 }, (_, i) => `${i + 1}`).join("\n") + "\n"],
      1,
      100,
    );
    await words(s, "agent_message_chunk", "Printed 3000 lines.", `m${t}a`);
  },
};

const handlers = {
  initialize: () => ({
    result: {
      protocolVersion: 1,
      agentCapabilities: { loadSession: true, sessionCapabilities: { list: {}, resume: {} } },
      authMethods: [
        { id: "mend-login", name: "Mend login", description: "Run `mend login` in a terminal" },
      ],
      agentInfo: { name: "mend", title: "Mend (fake)", version: "0.0.0" },
    },
  }),
  "session/new": async () => {
    // A slow start: `mend acp` still handing the folder off when pi's prompt is already waiting.
    const slow = Number(process.env.FAKE_MEND_SLOW_NEW_MS ?? "0");
    if (slow > 0) await sleep(slow);
    if (process.env.FAKE_MEND_SIGNED_OUT === "1")
      return {
        error: {
          code: -32000,
          message: "Authentication required: run `mend login` in a terminal, then try again",
        },
      };
    const localId = `mend-acp-fake-${process.pid}-${Date.now()}`;
    return { result: { sessionId: localId, configOptions: configOptions() } };
  },
  "session/resume": ({ sessionId }) => {
    const known = readState()[sessionId];
    if (known === undefined || known.sessionId === null)
      return { error: { code: -32002, message: `No session ${sessionId} on this machine` } };
    return { result: { configOptions: configOptions() } };
  },
  "session/set_config_option": ({ configId, value }) => {
    choice[configId] = value;
    return { result: { configOptions: configOptions() } };
  },
  "session/prompt": async ({ sessionId, prompt }) => {
    const state = readState();
    state[sessionId] = {
      ...state[sessionId],
      sessionId: state[sessionId]?.sessionId ?? `sess-${turn}-${process.pid}`,
      harness,
      cwd: process.cwd(),
      updatedAt: new Date().toISOString(),
    };
    writeState(state);
    turn += 1;
    cancelled = false;
    const text = prompt.map((block) => block.text ?? "").join(" ");
    log(`prompt ${JSON.stringify({ text, choice })}`);
    // `mend history --json` reports turns as { input, status }.
    const record = (status) => {
      const now = readState();
      const seen = now[sessionId]?.turns ?? [];
      const at = seen.findIndex((entry) => entry.id === `${process.pid}-${turn}`);
      const next = { id: `${process.pid}-${turn}`, input: text, status };
      now[sessionId] = {
        ...now[sessionId],
        turns:
          at === -1 ? [...seen, next] : seen.map((entry, index) => (index === at ? next : entry)),
      };
      writeState(now);
    };
    record("running");
    if (text.includes("refuse-secret")) {
      record("failed");
      return {
        error: { code: -32603, message: `Mend at ${SECRET_URL} refused: key ${SECRET_KEY}` },
      };
    }
    const script = Object.keys(scripted).find((key) => text.includes(key));
    const name = Object.keys(turns).find((key) => key !== "basic" && text.includes(key)) ?? "basic";
    await (script === undefined ? turns[name](sessionId) : scripted[script](sessionId));
    record(cancelled ? "interrupted" : "completed");
    return { result: { stopReason: cancelled ? "cancelled" : "end_turn" } };
  },
};

createInterface({ input: process.stdin })
  .on("line", async (line) => {
    log(`<< ${line}`);
    const message = JSON.parse(line);
    if (message.method === "session/cancel") {
      cancelled = true;
      return;
    }
    if (message.method === undefined && pending.has(message.id)) {
      pending.get(message.id)(message.result);
      pending.delete(message.id);
      return;
    }
    const handler = handlers[message.method];
    if (!handler)
      return send({
        id: message.id,
        error: { code: -32601, message: `Method not found: ${message.method}` },
      });
    send({ id: message.id, ...(await handler(message.params ?? {})) });
  })
  .on("close", () => {
    log("stdin closed");
    process.exit(0);
  });
process.on("SIGTERM", () => {
  log("SIGTERM");
  process.exit(0);
});
