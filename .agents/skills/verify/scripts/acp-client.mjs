#!/usr/bin/env node
// A scripted ACP client: it starts `mend acp` the way bb, Paseo or Zed does and speaks JSON-RPC to
// it over stdin and stdout, through the whole of a thread's life, against a real Mend and a real
// agent. It writes every line each side sent to <out>/transcript.jsonl and what it saw, step by
// step, to <out>/observations.json, and exits 1 when a step did not see what it expects.
//
//   node acp-client.mjs --cwd <checkout> --out <dir> [--mend "mend"] [--with codex] [--project <p>]
//
// <checkout> is a git clone of a project adopted into Mend (its origin fetched). The command is
// `<mend> acp --with <harness> --client verify`; MEND_URL and MEND_TOKEN pass through as they are.
// `--project` passes on to `mend acp` when more than one adopted project has the checkout's origin.
// Steps: initialize, new, prompt (an edit and a command, each approved), cancel (a long command
// stopped mid-turn), exit (stdin closed), load (a new process replays the session), list.
import { spawn } from "node:child_process";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const argv = process.argv.slice(2);
const option = (name, fallback) => {
  const at = argv.indexOf(name);
  return at === -1 ? fallback : argv[at + 1];
};
const cwd = option("--cwd");
const out = option("--out");
const mend = option("--mend", "mend").split(" ");
const harness = option("--with", "codex");
const project = option("--project");
if (cwd === undefined || out === undefined) {
  process.stderr.write(
    "usage: acp-client.mjs --cwd <checkout> --out <dir> [--mend <cmd>] [--with <harness>]\n",
  );
  process.exit(2);
}
mkdirSync(out, { recursive: true });
const transcript = join(out, "transcript.jsonl");
writeFileSync(transcript, "");
const observations = [];
let failed = false;
const observe = (step, ok, seen) => {
  observations.push({ step, ok, ...seen });
  if (!ok) failed = true;
  process.stdout.write(`${ok ? "seen" : "NOT SEEN"} · ${step} · ${JSON.stringify(seen)}\n`);
};

/** One `mend acp` process and the JSON-RPC both ways. */
const start = (label) => {
  const args = [
    "acp",
    "--with",
    harness,
    "--client",
    "verify",
    ...(project === undefined ? [] : ["--project", project]),
  ];
  const child = spawn(mend[0], [...mend.slice(1), ...args], {
    cwd,
    stdio: ["pipe", "pipe", "pipe"],
  });
  const waiting = new Map();
  const listeners = new Set();
  let buffered = "";
  let nextId = 0;
  let stderr = "";
  const log = (from, message) =>
    appendFileSync(
      transcript,
      `${JSON.stringify({ at: Date.now(), process: label, from, message })}\n`,
    );
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
  });
  child.stdout.on("data", (chunk) => {
    buffered += chunk;
    const lines = buffered.split("\n");
    buffered = lines.pop() ?? "";
    for (const line of lines) {
      if (line.trim() === "") continue;
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        observe(`${label}: stdout carries only ACP`, false, { line: line.slice(0, 200) });
        continue;
      }
      log("agent", message);
      if ("id" in message && !("method" in message) && waiting.has(message.id)) {
        waiting.get(message.id)(message);
        waiting.delete(message.id);
      }
      for (const listener of listeners) listener(message);
    }
  });
  const exited = new Promise((resolve) =>
    child.on("exit", (code, signal) => resolve({ code, signal })),
  );
  const send = (message) => {
    const line = { jsonrpc: "2.0", ...message };
    log("client", line);
    child.stdin.write(`${JSON.stringify(line)}\n`);
  };
  const request = (method, params) =>
    new Promise((resolve) => {
      nextId += 1;
      const id = nextId;
      waiting.set(id, resolve);
      send({ id, method, params });
    });
  const listen = (listener) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  };
  return { child, send, request, listen, exited, stderr: () => stderr };
};

const updatesOf = (messages) =>
  messages
    .filter((message) => message.method === "session/update")
    .map((message) => message.params.update);

/** Collect what the agent sends until `answer` settles; approve every permission it asks for. */
const collect = async (agent, answer, approve) => {
  const seen = [];
  const stop = agent.listen((message) => {
    seen.push(message);
    if (message.method === "session/request_permission" && approve !== undefined) {
      const option = message.params.options.find((candidate) => candidate.kind === approve);
      agent.send({
        id: message.id,
        result: {
          outcome:
            option === undefined
              ? { outcome: "cancelled" }
              : { outcome: "selected", optionId: option.optionId },
        },
      });
    }
  });
  const result = await answer;
  stop();
  return { result, seen };
};

// ─── A thread's life ────────────────────────────────────────────────────────────

const first = start("first");
const initialized = await first.request("initialize", {
  protocolVersion: 1,
  clientCapabilities: {
    fs: { readTextFile: true, writeTextFile: true },
    terminal: false,
    auth: { terminal: true },
  },
  clientInfo: { name: "mend-verify-acp-client", version: "1" },
});
observe(
  "initialize",
  initialized.result?.protocolVersion === 1 &&
    initialized.result?.agentCapabilities?.loadSession === true,
  {
    agentInfo: initialized.result?.agentInfo,
    sessionCapabilities: initialized.result?.agentCapabilities?.sessionCapabilities,
    authMethods: initialized.result?.authMethods?.map((method) => method.id),
  },
);

const created = await first.request("session/new", { cwd, mcpServers: [] });
const sessionId = created.result?.sessionId;
observe(
  "session/new creates nothing on the server, returns a local id",
  typeof sessionId === "string",
  {
    sessionId,
    configOptions: created.result?.configOptions?.map(
      (entry) => `${entry.id}=${entry.currentValue}`,
    ),
  },
);

const asked = await first.request("session/set_config_option", {
  sessionId,
  configId: "approvals",
  value: "ask",
});
observe(
  "Ask before acting on",
  asked.result?.configOptions?.some(
    (entry) => entry.id === "approvals" && entry.currentValue === "ask",
  ) === true,
  {},
);

const promptStarted = Date.now();
const prompted = await collect(
  first,
  first.request("session/prompt", {
    sessionId,
    prompt: [
      {
        type: "text",
        text: "Use your apply_patch tool, not the shell, to create a file named acp-proof.txt whose only line is: hello from acp. Then run the shell command printf ok > approval-check.txt, then delete that file by running exactly rm -f approval-check.txt, and reply with the single word done.",
      },
    ],
  }),
  "allow_once",
);
const updates = updatesOf(prompted.seen);
const starting = updates.filter((update) => update.toolCallId === `mend-start:${sessionId}`);
const edits = updates.filter(
  (update) => update.sessionUpdate === "tool_call" && update.kind === "edit",
);
const commands = updates.filter(
  (update) => update.sessionUpdate === "tool_call" && update.kind === "execute",
);
const permissions = prompted.seen.filter(
  (message) => message.method === "session/request_permission",
);
const said = updates
  .filter((update) => update.sessionUpdate === "agent_message_chunk")
  .map((update) => update.content?.text ?? "")
  .join("");
observe(
  "first prompt: Starting the Mend session, then closed",
  starting[0]?.title === "Starting the Mend session" &&
    starting.some((update) => update.status === "completed"),
  {
    steps: starting
      .flatMap((update) => (update.content ?? []).map((block) => block.content?.text))
      .at(-1),
  },
);
observe(
  "first prompt: an edit with a diff under the folder",
  edits.some((edit) => (edit.locations ?? []).some((where) => where.path.startsWith(cwd))),
  {
    edits: edits.map((edit) => ({
      title: edit.title,
      locations: edit.locations,
      rawInput: edit.rawInput,
      content: edit.content?.map((block) => block.type),
    })),
  },
);
observe("first prompt: a command with its output", commands.length > 0, {
  commands: commands.map((command) => command.title),
});
observe("first prompt: approvals asked as the tool's prompts", permissions.length > 0, {
  asked: permissions.map((message) => ({
    toolCallId: message.params.toolCall.toolCallId,
    kind: message.params.toolCall.kind,
    options: message.params.options.map((option) => option.kind),
  })),
});
observe("first prompt ends end_turn", prompted.result.result?.stopReason === "end_turn", {
  answer: prompted.result.result ?? prompted.result.error,
  seconds: Math.round((Date.now() - promptStarted) / 1000),
  said: said.slice(0, 400),
});

// Stop mid-turn: the answer comes within 3 seconds of the cancel.
let cancelledAt = 0;
const cancelling = collect(
  first,
  first.request("session/prompt", {
    sessionId,
    prompt: [
      {
        type: "text",
        text: "Run the shell command `sleep 600` and wait for it to finish, then say done.",
      },
    ],
  }),
  "allow_once",
);
const stopListening = first.listen((message) => {
  const update = message.method === "session/update" ? message.params.update : undefined;
  if (cancelledAt === 0 && update?.sessionUpdate === "tool_call" && update.kind === "execute") {
    cancelledAt = Date.now();
    first.send({ method: "session/cancel", params: { sessionId } });
  }
});
const fallback = setTimeout(() => {
  if (cancelledAt === 0) {
    cancelledAt = Date.now();
    first.send({ method: "session/cancel", params: { sessionId } });
  }
}, 90_000);
const cancelled = await cancelling;
clearTimeout(fallback);
stopListening();
const stoppedIn = Date.now() - cancelledAt;
observe(
  "cancel resolves the prompt cancelled within 3 s",
  cancelled.result.result?.stopReason === "cancelled" && stoppedIn <= 3_000,
  {
    answer: cancelled.result.result ?? cancelled.result.error,
    millisecondsAfterCancel: stoppedIn,
  },
);

// The tool closes: stdin ends, the process exits 0, the session goes on.
first.child.stdin.end();
const firstExit = await first.exited;
observe("stdin closed: mend acp exits 0", firstExit.code === 0, {
  ...firstExit,
  stderr: first.stderr().slice(-400),
});

// A new process loads the session: the conversation replays before the answer.
const second = start("second");
await second.request("initialize", { protocolVersion: 1, clientCapabilities: {} });
const loaded = await collect(
  second,
  second.request("session/load", { sessionId, cwd, mcpServers: [] }),
);
const replay = updatesOf(loaded.seen);
const userWords = replay
  .filter((update) => update.sessionUpdate === "user_message_chunk")
  .map((update) => update.content.text);
observe(
  "session/load replays the conversation, in order, before its answer",
  loaded.result.result !== undefined &&
    userWords.length >= 2 &&
    userWords[0].startsWith("Use your apply_patch tool") &&
    userWords[1].startsWith("Run the shell command `sleep 600`"),
  {
    userMessages: userWords.map((words) => words.slice(0, 40)),
    updates: replay.length,
    kinds: [...new Set(replay.map((update) => update.sessionUpdate))],
  },
);

const listed = await second.request("session/list", {});
observe(
  "session/list without cwd lists this machine's sessions",
  (listed.result?.sessions ?? []).some((entry) => entry.sessionId === sessionId),
  {
    sessions: (listed.result?.sessions ?? []).length,
  },
);
const byFolder = await second.request("session/list", { cwd });
observe(
  "session/list with cwd lists the project's conversation sessions",
  (byFolder.result?.sessions ?? []).length > 0,
  {
    sessions: (byFolder.result?.sessions ?? []).map((entry) => ({
      sessionId: entry.sessionId,
      title: entry.title,
    })),
  },
);
const unknown = await second.request("session/fork", { sessionId });
observe("an unknown method answers -32601", unknown.error?.code === -32601, {
  error: unknown.error,
});

second.child.kill("SIGTERM");
const secondExit = await second.exited;
observe("SIGTERM: mend acp exits 0", secondExit.code === 0, secondExit);

writeFileSync(
  join(out, "observations.json"),
  `${JSON.stringify({ sessionId, cwd, harness, observations }, null, 2)}\n`,
);
process.exit(failed ? 1 : 0);
