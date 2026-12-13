#!/usr/bin/env node
// A scripted ACP client: it starts `mend acp` the way bb, Paseo or Zed does and speaks JSON-RPC to
// it over stdin and stdout, through the whole of a thread's life, against a real Mend and a real
// agent. It writes every line each side sent to <out>/transcript.jsonl and what it saw, step by
// step, to <out>/observations.json, and exits 1 when a step did not see what it expects.
//
//   node acp-client.mjs --cwd <checkout> --out <dir> [--mend "mend"] [--with codex] [--project <p>]
//   node acp-client.mjs ... --stop-at <ms> [--change-folder]
//   node acp-client.mjs ... --stop-on-upload <the CLI's $XDG_STATE_HOME> [--change-folder]
//   node acp-client.mjs ... --stop-on-upload <the CLI's $XDG_STATE_HOME> --sigterm-on-upload
//
// <checkout> is a git clone of a project adopted into Mend (its origin fetched). The command is
// `<mend> acp --with <harness> --client verify`; MEND_URL and MEND_TOKEN pass through as they are.
// `--project` passes on to `mend acp` when more than one adopted project has the checkout's origin.
// Steps: initialize, new, prompt (an edit and a command, each approved), the live copy of the
// session's files (how long the edit takes to land in <checkout>; a local edit kept aside), cancel
// (a long command stopped mid-turn), exit (stdin closed), a process killed mid-turn whose write
// still lands once the session is loaded again, load (a new process replays the session), list.
//
// With `--stop-at <ms>` it runs bb's Stop of a thread's first prompt instead (SLNT-1609): the prompt,
// `session/cancel` <ms> after it, SIGTERM 4 s after the cancel and SIGKILL 1 s later, as bb 0.51
// does; with `--change-folder` a file is written in the checkout then; then a new process of the
// same thread (`BB_THREAD_ID`) in the same folder sends a prompt that must end `end_turn`. It
// counts the project's sessions before and after (`mend sessions --project <p> --all --json`):
// one more that is not settled, the one the prompt ran in, and with `--change-folder` one more
// besides, settled (the stopped prompt's, stopped).
import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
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
// `--stop-on-upload <state>`: the stop lands as the upload starts, when `mend acp` keeps the bundle
// of its unanswered handoff under <state>/mend/acp/sessions (a folder big enough to upload for
// longer than bb's 5 s makes bb's kill land mid-upload).
const stopOnUpload = option("--stop-on-upload");
// `--sigterm-on-upload` (with `--stop-on-upload`): SIGTERM as the upload starts, with no cancel
// first; mend acp must end on it while Mend has not answered.
const sigtermOnUpload = argv.includes("--sigterm-on-upload");
const stopAt = stopOnUpload === undefined ? option("--stop-at") : "upload";
const changeFolder = argv.includes("--change-folder");
// `--resume`: the next process resumes the stopped prompt's local session (`session/resume`), as
// bb does, and its prompt writes a file that the live copy must bring into the checkout.
const resume = argv.includes("--resume");
// `--refused-between "<cmd>"`: after the stop, a process of the same thread run with <cmd> (a
// `mend` Mend refuses, signed out) prompts first; its failure must leave the attempt for the next.
const refusedBetween = option("--refused-between")?.split(" ");
const thread = `verify-${randomUUID()}`;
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

/** When each message from the agent arrived, for latency. */
const arrivals = new WeakMap();

/** One `mend acp` process and the JSON-RPC both ways. */
const start = (label, command = mend) => {
  const args = [
    "acp",
    "--with",
    harness,
    "--client",
    "verify",
    ...(project === undefined ? [] : ["--project", project]),
  ];
  const child = spawn(command[0], [...command.slice(1), ...args], {
    cwd,
    stdio: ["pipe", "pipe", "pipe"],
    // One bb thread: a stopped first prompt's next process finds what the first left.
    env: stopAt === undefined ? process.env : { ...process.env, BB_THREAD_ID: thread },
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
      arrivals.set(message, Date.now());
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

// ─── The live copy: the checkout as the tool sees it ────────────────────────────

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const local = (path) => {
  try {
    return readFileSync(join(cwd, path), "utf8");
  } catch {
    return null;
  }
};
/**
 * A file's one line as Codex wrote it from a prompt that names it ("whose only line is: hello from
 * acp."): trimmed, with trailing `.` or `!` dropped. Codex keeps the prompt's full stop or not, by
 * night (SLNT-1690: `resumed.` on 11 Dec, `hello from acp.` and `changed by the session.` on 12 Dec).
 * A line the client writes itself, or an exact `printf`'s, is compared as it is.
 */
const promptLine = (path) =>
  local(path)
    ?.trim()
    .replace(/[.!]+$/, "");
/** Polls every 100 ms until `check` holds; the time it first held, or null after `ms`. */
const waitFor = async (check, ms) => {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (check()) return Date.now();
    await sleep(100);
  }
  return null;
};
/** When each tool call of a turn completed, as the stream said, in ms. */
const completions = (messages) =>
  updatesOf(messages)
    .filter((update) => update.status === "completed" && typeof update.toolCallId === "string")
    .map((update) => update.toolCallId);
const keptFiles = () => {
  const root = join(cwd, ".git", "mend", "kept");
  if (!existsSync(root)) return [];
  return readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name));
};
/** Every message the agent sent so far, from the transcript. */
const transcriptMessages = () =>
  readFileSync(transcript, "utf8")
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line))
    .filter((entry) => entry.from === "agent")
    .map((entry) => entry.message);
const copyReports = (messages) =>
  updatesOf(messages).filter((update) => String(update.toolCallId ?? "").startsWith("mend-copy:"));

// ─── bb's Stop of a first prompt (--stop-at) ─────────────────────────────────────

/** The project's sessions, settled ones included, by id. */
const sessionsNow = () => {
  const printed = execFileSync(
    mend[0],
    [
      ...mend.slice(1),
      "sessions",
      "--all",
      "--json",
      ...(project === undefined ? [] : ["--project", project]),
    ],
    { cwd, encoding: "utf8" },
  );
  const parsed = JSON.parse(printed);
  const sessions = parsed.data?.sessions ?? parsed.sessions ?? [];
  return new Map(sessions.map((session) => [session.id, session.status]));
};

const SETTLED = new Set(["completed", "stopped", "failed", "cancelled", "interrupted"]);

const stopEarly = async (afterMs) => {
  const before = sessionsNow();
  const first = start("stopped");
  await first.request("initialize", { protocolVersion: 1, clientCapabilities: {} });
  const opened = await first.request("session/new", { cwd, mcpServers: [] });
  const firstId = opened.result?.sessionId;
  const promptedAt = Date.now();
  const answer = first.request("session/prompt", {
    sessionId: firstId,
    prompt: [{ type: "text", text: "Reply with the single word stopped." }],
  });
  if (stopOnUpload === undefined) await new Promise((resolve) => setTimeout(resolve, afterMs));
  else {
    const sessions = join(stopOnUpload, "mend", "acp", "sessions");
    const uploading = () =>
      existsSync(sessions) && readdirSync(sessions).some((name) => name.endsWith(".bundle"));
    while (!uploading() && Date.now() - promptedAt < 120_000)
      await new Promise((resolve) => setTimeout(resolve, 20));
  }
  if (sigtermOnUpload) {
    // SIGTERM while Mend has not answered: mend acp must end on it, never needing SIGKILL.
    const termAt = Date.now();
    first.child.kill("SIGTERM");
    const ended = await Promise.race([
      first.exited,
      new Promise((resolve) => setTimeout(() => resolve(null), 3_000)),
    ]);
    if (ended === null) first.child.kill("SIGKILL");
    observe("SIGTERM during the upload: mend acp ends on it, no SIGKILL", ended?.code === 0, {
      exit: ended ?? (await first.exited),
      millisecondsAfterSigterm: Date.now() - termAt,
    });
  } else first.send({ method: "session/cancel", params: { sessionId: firstId } });
  const cancelledAt = Date.now();
  const answered = sigtermOnUpload
    ? null
    : await Promise.race([
        answer,
        new Promise((resolve) => setTimeout(() => resolve(null), 4_000)),
      ]);
  if (!sigtermOnUpload) {
    // bb ends the agent 4 s after the stop: SIGTERM, then SIGKILL 1 s later.
    await new Promise((resolve) =>
      setTimeout(resolve, Math.max(0, cancelledAt + 4_000 - Date.now())),
    );
    first.child.kill("SIGTERM");
    const killed = await Promise.race([
      first.exited,
      new Promise((resolve) => setTimeout(() => resolve(null), 1_000)),
    ]);
    if (killed === null) first.child.kill("SIGKILL");
  }
  const firstExit = await first.exited;
  observe(
    `stop at ${stopOnUpload === undefined ? `${afterMs} ms` : "the upload's start"}: cancel, SIGTERM 4 s later, SIGKILL 1 s after`,
    true,
    {
      cancelledAfterMs: cancelledAt - promptedAt,
      answer: answered?.result ?? answered?.error ?? "no answer before the kill",
      exit: firstExit,
    },
  );
  const changedTo = `changed after the stop ${Date.now()}\n`;
  if (changeFolder) {
    writeFileSync(join(cwd, "acp-stop-changed.txt"), changedTo);
    observe("the folder changed after the stop", true, { file: "acp-stop-changed.txt" });
  }

  if (refusedBetween !== undefined) {
    const refused = start("refused", refusedBetween);
    await refused.request("initialize", { protocolVersion: 1, clientCapabilities: {} });
    const made = await refused.request("session/new", { cwd, mcpServers: [] });
    const answer = made.error
      ? made
      : await refused.request("session/prompt", {
          sessionId: made.result?.sessionId,
          prompt: [{ type: "text", text: "Reply with the single word refused." }],
        });
    // The CLI's XDG_STATE_HOME, from `--stop-on-upload` or `--state`.
    const stateHome = stopOnUpload ?? option("--state");
    const kept =
      stateHome !== undefined &&
      readdirSync(join(stateHome, "mend", "acp", "sessions")).some((name) =>
        name.endsWith(".bundle"),
      );
    observe(
      "a refused prompt in between fails and keeps the stopped prompt's attempt",
      answer.error !== undefined && answer.result?.stopReason !== "end_turn" && kept,
      { answer: answer.error ?? answer.result, kept },
    );
    refused.child.stdin.end();
    await refused.exited;
  }
  const next = start("next");
  await next.request("initialize", { protocolVersion: 1, clientCapabilities: {} });
  const reopened = resume
    ? await next.request("session/resume", { sessionId: firstId, cwd, mcpServers: [] })
    : await next.request("session/new", { cwd, mcpServers: [] });
  const nextId = resume ? firstId : reopened.result?.sessionId;
  if (resume)
    observe("session/resume of the stopped prompt's local session", reopened.error === undefined, {
      answer: reopened.result ?? reopened.error,
    });
  const prompted = await collect(
    next,
    next.request("session/prompt", {
      sessionId: nextId,
      prompt: [
        {
          type: "text",
          text: resume
            ? "Use your apply_patch tool to create a file named acp-resumed.txt whose only line is: resumed. Then reply with the single word done."
            : "Reply with the single word done.",
        },
      ],
    }),
  );
  const updates = updatesOf(prompted.seen);
  const steps = updates
    .filter((update) => update.toolCallId === `mend-start:${nextId}`)
    .flatMap((update) => (update.content ?? []).map((block) => block.content?.text ?? ""))
    .join("\n");
  const ranIn = /\/sessions\/([0-9a-f-]{36})/.exec(steps)?.[1] ?? null;
  const reports = updates.filter(
    (update) =>
      update.sessionUpdate === "tool_call" &&
      update.title === "Started from your folder as it is now",
  );
  observe("the next prompt ends end_turn", prompted.result.result?.stopReason === "end_turn", {
    answer: prompted.result.result ?? prompted.result.error,
    ranIn,
    steps: steps.split("\n").slice(-3),
  });
  if (resume) {
    // The live copy follows the resumed session: the turn's file lands in the checkout.
    const endedAt = Date.now();
    const landed = await waitFor(() => promptLine("acp-resumed.txt") === "resumed", 15_000);
    observe("resume: the live copy brings the turn's file into the checkout", landed !== null, {
      millisecondsAfterTurnEnded: landed === null ? null : landed - endedAt,
      read: local("acp-resumed.txt"),
    });
  }
  next.child.stdin.end();
  await next.exited;
  if (changeFolder && ranIn !== null) {
    // The session the turn ran in holds the folder as it was when the prompt was sent.
    const branch = `acp-stop-${ranIn.slice(0, 8)}`;
    let held;
    try {
      execFileSync(mend[0], [...mend.slice(1), "pull", ranIn, "--branch", branch], {
        cwd,
        encoding: "utf8",
      });
      held = execFileSync("git", ["show", `${branch}:acp-stop-changed.txt`], {
        cwd,
        encoding: "utf8",
      });
    } catch (error) {
      held = `not read: ${error instanceof Error ? error.message.split("\n")[0] : String(error)}`;
    }
    observe("the session the turn ran in holds the edited file", held === changedTo, {
      branch,
      held,
      written: changedTo,
    });
  }

  const after = sessionsNow();
  const added = [...after].filter(([id]) => !before.has(id));
  const live = added.filter(([, status]) => !SETTLED.has(status));
  const settled = added.filter(([, status]) => SETTLED.has(status));
  observe(
    changeFolder
      ? "sessions: one more the prompt ran in, and the stopped prompt's, settled"
      : "sessions: exactly one more, the one the prompt ran in",
    live.length === 1 &&
      live[0][0] === ranIn &&
      settled.length === (changeFolder ? (reports.length === 1 ? 1 : 0) : 0) &&
      reports.length === (changeFolder ? settled.length : 0),
    {
      before: before.size,
      after: after.size,
      added: Object.fromEntries(added),
      reports: reports.map((report) => report.content?.[0]?.content?.text),
    },
  );
  writeFileSync(
    join(out, "observations.json"),
    `${JSON.stringify({ thread, cwd, harness, stopAt: afterMs, changeFolder, observations }, null, 2)}\n`,
  );
  process.exit(failed ? 1 : 0);
};

if (stopAt !== undefined) await stopEarly(stopOnUpload === undefined ? Number(stopAt) : 0);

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

// The copy: the edit lands in the checkout, a few seconds after the turn's last write settled.
const lastWrite = Math.max(
  ...prompted.seen
    .filter(
      (message) =>
        message.method === "session/update" &&
        message.params.update.status === "completed" &&
        message.params.update.sessionUpdate !== undefined,
    )
    .map((message) => arrivals.get(message) ?? 0),
  promptStarted,
);
const landed = await waitFor(() => promptLine("acp-proof.txt") === "hello from acp", 30_000);
const leftNothing = await waitFor(() => local("approval-check.txt") === null, 10_000);
observe(
  "copy: the session's new file lands in the checkout within 5 s of its writes settling",
  landed !== null && landed - lastWrite <= 5_000,
  {
    millisecondsAfterLastWrite: landed === null ? null : landed - lastWrite,
    millisecondsAfterPromptStart: landed === null ? null : landed - promptStarted,
    approvalCheckAbsent: leftNothing !== null,
    completedToolCalls: completions(prompted.seen).length,
  },
);

// The copy: a file the person edited is kept aside before the session's version lands.
writeFileSync(join(cwd, "acp-proof.txt"), "my local line\n");
const keptBefore = keptFiles().length;
const edited = await collect(
  first,
  first.request("session/prompt", {
    sessionId,
    prompt: [
      {
        type: "text",
        text: "Use your apply_patch tool, not the shell, to replace the only line of acp-proof.txt with: changed by the session. Reply with the single word done.",
      },
    ],
  }),
  "allow_once",
);
const replaced = await waitFor(
  () => promptLine("acp-proof.txt") === "changed by the session",
  30_000,
);
const kept = keptFiles().slice(keptBefore);
const keptReport = await waitFor(
  () =>
    copyReports(edited.seen).length > 0 ||
    copyReports(transcriptMessages()).some((update) =>
      String(update.title).includes("acp-proof.txt"),
    ),
  5_000,
);
observe(
  "copy: a local edit is kept aside, and the thread says so, before the session's version lands",
  replaced !== null &&
    kept.some((path) => readFileSync(path, "utf8") === "my local line\n") &&
    keptReport !== null,
  {
    kept: kept.map((path) => path.slice(cwd.length + 1)),
    reports: copyReports(transcriptMessages()).map((update) => update.title),
    answer: edited.result.result ?? edited.result.error,
  },
);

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

// Killed mid-turn: the session writes after the process is gone, and the folder catches up once the
// session is loaded again (the lock the dead process left is taken over).
const killed = start("killed");
await killed.request("initialize", { protocolVersion: 1, clientCapabilities: {} });
await collect(killed, killed.request("session/load", { sessionId, cwd, mcpServers: [] }));
const killing = collect(
  killed,
  killed.request("session/prompt", {
    sessionId,
    prompt: [
      {
        type: "text",
        text: "Run exactly this shell command and nothing else: sh -c 'sleep 20; printf late > late-proof.txt'. Then reply with the single word done.",
      },
    ],
  }),
  "allow_once",
);
await waitFor(() => false, 0);
const commandSeen = await new Promise((resolve) => {
  const stopKilling = killed.listen((message) => {
    const update = message.method === "session/update" ? message.params.update : undefined;
    if (update?.sessionUpdate === "tool_call" && update.kind === "execute") {
      stopKilling();
      resolve(true);
    }
  });
  setTimeout(() => resolve(false), 120_000);
});
killed.child.kill("SIGKILL");
await killed.exited;
void killing;
observe("killed: mend acp killed while the turn runs a command", commandSeen === true, {});

// A new process loads the session: the conversation replays before the answer.
const second = start("second");
await second.request("initialize", { protocolVersion: 1, clientCapabilities: {} });
const loadStarted = Date.now();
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
    // The first prompt first, the cancelled one after it (the copy's edit prompt sits between).
    userWords[0]?.startsWith("Use your apply_patch tool") === true &&
    userWords.findIndex((words) => words.startsWith("Run the shell command `sleep 600`")) > 0,
  {
    userMessages: userWords.map((words) => words.slice(0, 40)),
    updates: replay.length,
    kinds: [...new Set(replay.map((update) => update.sessionUpdate))],
  },
);

const lateLanded = await waitFor(() => local("late-proof.txt") === "late", 60_000);
observe(
  "copy: after the kill, the session's later write lands once the session is loaded again",
  lateLanded !== null,
  {
    millisecondsAfterLoadStarted: lateLanded === null ? null : lateLanded - loadStarted,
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
