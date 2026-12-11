#!/usr/bin/env node
// A scripted pi: it runs pi in RPC mode with the pi-mend extension (integrations/pi) on a Mend
// model, against a real Mend and a real agent, the way a person drives it from pi's prompt. pi
// runs with HOME and its agent folder in <out>/pi-home, so nothing of anyone's own pi is read or
// changed. It writes every record pi sent to <out>/transcript.jsonl and what it saw, step by step,
// to <out>/observations.json, prints `seen · <step>` or `NOT SEEN · <step>`, and exits 1 when a
// step did not see what it expects.
//
//   node pi-client.mjs --cwd <checkout> --out <dir> [--mend "mend"] [--with codex] [--pi pi]
//                      [--extension <integrations/pi>]
//
// <checkout> is a git clone of a project adopted into Mend (its origin fetched). `--mend` is the
// CLI under test, signed in; the extension starts `<mend> acp --client pi --no-mirror` through a
// wrapper that gives it back the real HOME, so the CLI reads its own login. Steps: Ask before
// acting on and an approved edit and command; a refused command; a failed command and its exit code;
// a long output pi truncates; Esc mid-command and a prompt after it; pi quit mid-command, the turn
// finishing in Mend anyway, and the pi session resumed on the same Mend session; /mend status,
// open and pull; and a pi with no Mend login.
import { execFileSync, spawn } from "node:child_process";
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const argv = process.argv.slice(2);
const option = (name, fallback) => {
  const at = argv.indexOf(name);
  return at === -1 ? fallback : argv[at + 1];
};
const cwd = option("--cwd");
const out = option("--out");
const mend = option("--mend", "mend");
const harness = option("--with", "codex");
const piCommand = option("--pi", "pi");
const extension = resolve(
  option("--extension", fileURLToPath(new URL("../../../../integrations/pi", import.meta.url))),
);
if (cwd === undefined || out === undefined) {
  process.stderr.write(
    "usage: pi-client.mjs --cwd <checkout> --out <dir> [--mend <cmd>] [--with <harness>]\n",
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
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

// pi's own folders, the CLI wrapper, and a browser opener that only records what it was asked.
const home = join(out, "pi-home");
const bin = join(out, "bin");
mkdirSync(join(home, "agent"), { recursive: true });
mkdirSync(bin, { recursive: true });
const realHome = homedir();
const wrapper = join(bin, "mend-under-test");
writeFileSync(wrapper, `#!/bin/sh\nHOME='${realHome}' exec ${mend} "$@"\n`);
chmodSync(wrapper, 0o755);
const opened = join(out, "opened.txt");
writeFileSync(join(bin, "xdg-open"), `#!/bin/sh\necho "$*" >> '${opened}'\n`);
chmodSync(join(bin, "xdg-open"), 0o755);
mkdirSync(join(home, "agent", "mend"), { recursive: true });
writeFileSync(
  join(home, "agent", "mend", "settings.json"),
  `${JSON.stringify({ harness, copy: false, approvals: "bypass", catalogs: {} })}\n`,
);

/** pi's environment; a key set to null in `extra` is left out. */
const piEnv = (extra = {}) => {
  const env = {
    ...process.env,
    HOME: home,
    PI_CODING_AGENT_DIR: join(home, "agent"),
    PI_OFFLINE: "1",
    PI_SKIP_VERSION_CHECK: "1",
    PI_TELEMETRY: "0",
    PI_MEND_COMMAND: wrapper,
    PATH: `${bin}:${process.env.PATH}`,
    ...extra,
  };
  for (const [key, value] of Object.entries(env)) if (value === null) delete env[key];
  return env;
};

/** One pi process in RPC mode and its records. */
const startPi = (label, args, env = piEnv(), before = [], withMend = true) => {
  const child = spawn(
    piCommand,
    [
      "--mode",
      "rpc",
      ...before.flatMap((path) => ["-e", path]),
      ...(withMend ? ["-e", extension] : []),
      ...args,
    ],
    { cwd, env, stdio: ["pipe", "pipe", "pipe"] },
  );
  const records = [];
  const listeners = new Set();
  let buffered = "";
  let stderr = "";
  child.stderr.on("data", (chunk) => (stderr += chunk));
  child.stdout.on("data", (chunk) => {
    buffered += chunk;
    let at;
    while ((at = buffered.indexOf("\n")) >= 0) {
      const line = buffered.slice(0, at).replace(/\r$/u, "");
      buffered = buffered.slice(at + 1);
      if (line.trim() === "") continue;
      let record;
      try {
        record = JSON.parse(line);
      } catch {
        continue;
      }
      record.at = Date.now();
      appendFileSync(transcript, `${JSON.stringify({ process: label, record })}\n`);
      records.push(record);
      for (const listener of listeners) listener(record);
    }
  });
  const exited = new Promise((done) => child.on("exit", (code, signal) => done({ code, signal })));
  const send = (record) => child.stdin.write(`${JSON.stringify(record)}\n`);
  /** The first record from now on that `match` accepts, or null after `ms`. */
  const next = (match, ms) =>
    new Promise((done) => {
      const timer = setTimeout(() => {
        listeners.delete(listener);
        done(null);
      }, ms);
      const listener = (record) => {
        if (!match(record)) return;
        clearTimeout(timer);
        listeners.delete(listener);
        done(record);
      };
      listeners.add(listener);
    });
  /** Answers each approval with the first option whose name starts with `pick`. */
  let pick = "Allow";
  listeners.add((record) => {
    if (record.type !== "extension_ui_request" || record.method !== "select") return;
    const choice = record.options.find((name) => name.startsWith(pick));
    send({
      type: "extension_ui_response",
      id: record.id,
      ...(choice === undefined ? { cancelled: true } : { value: choice }),
    });
  });
  /** Send `message` and wait until pi settles; the records of that run. */
  const run = async (message, ms = 600_000) => {
    const from = records.length;
    const settled = next((record) => record.type === "agent_settled", ms);
    send({ type: "prompt", message });
    const response = await next(
      (record) => record.type === "response" && record.command === "prompt",
      30_000,
    );
    if (response?.data?.disposition !== "handled") await settled;
    return records.slice(from);
  };
  /** Run a /mend command; the extension's notifications it gave. */
  const command = async (line) => {
    const from = records.length;
    send({ type: "prompt", message: line });
    await next((record) => record.type === "response" && record.command === "prompt", 120_000);
    await sleep(500);
    return records
      .slice(from)
      .filter((record) => record.type === "extension_ui_request" && record.method === "notify")
      .map((record) => record.message);
  };
  return {
    child,
    records,
    next,
    send,
    run,
    command,
    exited,
    stderr: () => stderr,
    setPick: (value) => (pick = value),
  };
};

const ends = (records, name) =>
  records.filter(
    (record) =>
      record.type === "tool_execution_end" && (name === undefined || record.toolName === name),
  );
const textOf = (result) =>
  (result?.content ?? [])
    .filter((block) => block.type === "text")
    .map((block) => block.text)
    .join("\n");
const assistants = (records) =>
  records
    .filter((record) => record.type === "message_end" && record.message.role === "assistant")
    .map((r) => r.message);

/** The newest turn of a Mend session whose input holds `needle`: its status, as Mend records it. */
const turnOf = (session, needle) => {
  const answer = JSON.parse(
    execFileSync(wrapper, ["history", session, "--json"], { encoding: "utf8" }),
  );
  const turns = answer.data?.turns ?? answer.turns ?? [];
  const turn = turns.findLast((candidate) => String(candidate.input ?? "").includes(needle));
  return turn === undefined
    ? null
    : { status: turn.status, input: String(turn.input).slice(0, 80) };
};

/** The `mend acp` children started for `folder`, by the command line and folder of each. */
const childrenIn = (folder) =>
  readdirSync("/proc")
    .filter((entry) => /^\d+$/u.test(entry))
    .filter((pid) => {
      try {
        const line = readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0");
        return (
          line.includes("acp") &&
          line.includes("--client") &&
          line.includes("pi") &&
          realpathSync(`/proc/${pid}/cwd`) === realpathSync(folder)
        );
      } catch {
        return false;
      }
    });

const probe = resolve(extension, "test", "fixtures", "probe.ts");
const probeLog = join(out, "probe.log");
const probeSaw = () =>
  existsSync(probeLog)
    ? readFileSync(probeLog, "utf8")
        .split("\n")
        .filter((line) => line !== "")
        .map((line) => JSON.parse(line))
    : [];

const sessionDir = join(out, "pi-sessions");
const first = startPi("first", ["--session-dir", sessionDir, "--model", "mend/default"]);
await sleep(2000);

// 1. Ask before acting on; an edit and a command, each approved.
const askOn = await first.command("/mend approvals ask");
observe(
  "approvals-ask",
  askOn.some((text) => /asks before it acts/u.test(text)),
  { notified: askOn },
);
const proof = await first.run(
  // Codex writes through the shell unless asked for its patch tool, and asks before an `rm`.
  "Use your apply_patch tool, not the shell, to create pi-proof.txt holding the single line `written from pi`. Then run `cat pi-proof.txt`, then `rm -f approval-check.txt`. Do nothing else.",
);
const asked = proof.filter(
  (record) => record.type === "extension_ui_request" && record.method === "select",
);
const edits = ends(proof).filter(
  (record) => record.toolName === "mend_edit" || record.toolName === "mend_write",
);
const cats = ends(proof, "mend_bash").filter((record) =>
  /written from pi/u.test(textOf(record.result)),
);
observe("approved-turn", asked.length > 0 && edits.some((r) => !r.isError) && cats.length > 0, {
  approvals: asked.map((record) => record.title.split("\n")[0]),
  edits: edits.map((record) => ({ tool: record.toolName, error: record.isError })),
  commandOutput: cats.map((record) => textOf(record.result)),
  providers: [...new Set(assistants(proof).map((message) => message.provider))],
});
observe("folder-untouched", !existsSync(join(cwd, "pi-proof.txt")), {
  file: join(cwd, "pi-proof.txt"),
});

// 2. A refused step: the approval answered with Decline; the turn goes on.
first.setPick("Decline");
const refused = await first.run("Run `rm -f refused-check.txt` once. Do nothing else.");
first.setPick("Allow");
// Mend records a command Codex was refused as completed, with no output; what shows the decline
// is that it was asked, the turn went on, and the agent says the command did not run.
const declineAsked = refused.some(
  (record) => record.type === "extension_ui_request" && record.method === "select",
);
const refusedReply = assistants(refused)
  .filter((message) => message.stopReason === "stop")
  .map((message) => JSON.stringify(message.content))
  .join(" ");
observe(
  "declined-step",
  declineAsked &&
    !/stopped in Mend/u.test(refusedReply) &&
    /not run|declined|rejected|did not run/iu.test(refusedReply),
  {
    asked: declineAsked,
    reply: refusedReply.slice(0, 300),
    calls: ends(refused).map((record) => ({ tool: record.toolName, error: record.isError })),
  },
);
const askOff = await first.command("/mend approvals bypass");
observe(
  "approvals-bypass",
  askOff.some((text) => /without asking/u.test(text)),
  { notified: askOff },
);

// 3. A failed command and its exit code.
const failing = await first.run(
  "Run `ls definitely-missing-file` once and tell me its exit code. Do nothing else.",
);
const failedCommand = ends(failing, "mend_bash").find((record) => record.isError);
observe("failed-command", failedCommand !== undefined, {
  text: textOf(failedCommand?.result).slice(-200),
  exitCodeShown: /Command exited with code \d+/u.test(textOf(failedCommand?.result)),
});

// 4. A long output pi truncates.
const long = await first.run("Run `seq 1 3000` exactly once. Do nothing else.");
const longCommand = ends(long, "mend_bash").find((record) => /3000/u.test(textOf(record.result)));
observe("long-output", longCommand?.result?.details?.truncation?.truncated === true, {
  truncation: longCommand?.result?.details?.truncation ?? null,
});

// 5. Stop mid-command (/mend stop: Esc's way in RPC mode), then a prompt after it.
const sleeping = first.run("Run `sleep 60 && echo finished` once. Do nothing else.");
const started = await first.next(
  (record) => record.type === "tool_execution_start" && record.toolName === "mend_bash",
  300_000,
);
await sleep(3000);
const abortedAt = Date.now();
first.send({ type: "prompt", message: "/mend stop" });
const aborted = await first.next(
  (record) =>
    record.type === "message_end" &&
    record.message.role === "assistant" &&
    record.message.stopReason === "aborted",
  10_000,
);
await sleeping;
observe("stop", started !== null && aborted !== null && aborted.at - abortedAt <= 3000, {
  millisecondsToAborted: aborted === null ? null : aborted.at - abortedAt,
});
const after = await first.run("Reply with the word ready and nothing else.");
observe(
  "after-stop",
  assistants(after).some(
    (message) => message.stopReason === "stop" && /ready/iu.test(JSON.stringify(message.content)),
  ),
  {
    stops: assistants(after).map((message) => message.stopReason),
  },
);

// 6. pi quits mid-command; the turn finishes in Mend anyway.
first.send({
  type: "prompt",
  message: "Run `sleep 20 && echo still-running` once. Do nothing else.",
});
await first.next(
  (record) => record.type === "tool_execution_start" && record.toolName === "mend_bash",
  300_000,
);
await sleep(2000);
first.child.stdin.end();
const quit = await first.exited;
const rows = JSON.parse(
  execFileSync(wrapper, ["acp", "sessions", "--json"], { encoding: "utf8" }),
).sessions.filter((row) => row.client === "pi" && row.cwd === cwd && row.sessionId !== null);
const mendSession =
  rows.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0]?.sessionId ?? null;
await sleep(30_000);
const quitTurn = mendSession === null ? null : turnOf(mendSession, "still-running");
observe("quit-keeps-turn", quit.code === 0 && quitTurn?.status === "completed", {
  piExit: quit,
  session: mendSession,
  turnInMend: quitTurn,
});

// 7. The pi session resumed: same Mend session, its transcript, a new turn.
const second = startPi("resumed", [
  "--session-dir",
  sessionDir,
  "--continue",
  "--model",
  "mend/default",
]);
await sleep(2000);
const resumedTurn = await second.run("Reply with the word resumed and nothing else.");
const rowsAfter = JSON.parse(
  execFileSync(wrapper, ["acp", "sessions", "--json"], { encoding: "utf8" }),
).sessions.filter((row) => row.client === "pi" && row.cwd === cwd && row.sessionId !== null);
observe(
  "resume",
  assistants(resumedTurn).some((message) => /resumed/iu.test(JSON.stringify(message.content))) &&
    rowsAfter.length === rows.length,
  {
    piRowsBefore: rows.length,
    piRowsAfter: rowsAfter.length,
  },
);

// 8. /mend status, open and pull.
const status = await second.command("/mend status");
observe(
  "mend-status",
  status.some((text) => mendSession !== null && text.includes(mendSession.slice(0, 8))),
  { notified: status },
);
const open = await second.command("/mend open");
const openedUrl = existsSync(opened) ? readFileSync(opened, "utf8").trim() : "";
observe("mend-open", mendSession !== null && openedUrl.includes(mendSession), {
  notified: open,
  opened: openedUrl,
});
const pull = await second.command("/mend pull");
const branches = execFileSync("git", ["branch", "--list", "mend/*"], {
  cwd,
  encoding: "utf8",
}).trim();
observe("mend-pull", branches !== "", { notified: pull, branches });
second.child.stdin.end();
await second.exited;

// 10. Another extension owns pi's `bash`: a Mend command never reaches it.
{
  const owner = startPi(
    "other-bash",
    ["--session-dir", sessionDir, "--continue", "--model", "mend/default"],
    piEnv({ PROBE_LOG: probeLog, PROBE_OWN: "bash" }),
    [probe],
  );
  await sleep(2000);
  const ran = await owner.run("Run `echo probe-check` once. Do nothing else.");
  observe(
    "other-extension-bash",
    ends(ran, "mend_bash").length > 0 && !probeSaw().some((entry) => "ran" in entry),
    {
      tools: ends(ran).map((record) => record.toolName),
      probeRan: probeSaw().filter((entry) => "ran" in entry),
    },
  );
  owner.child.stdin.end();
  await owner.exited;
}

// 11. On another model, pi is as without the extension: the same active tools, from the same place.
{
  const toolsOf = async (label, withMend, extraEnv) => {
    rmSync(probeLog, { force: true });
    const run = startPi(
      label,
      ["--no-session", "--model", "local/echo"],
      piEnv({ PROBE_LOG: probeLog, PROBE_PROVIDER: "1", ...extraEnv }),
      [probe],
      withMend,
    );
    await sleep(2000);
    await run.command("/probe-tools");
    run.child.stdin.end();
    await run.exited;
    const last = probeSaw()
      .filter((entry) => entry.when === "command")
      .at(-1);
    return JSON.stringify({ active: last?.active, sources: last?.sources });
  };
  const without = await toolsOf("untouched-without", false, {});
  const withMend = await toolsOf("untouched-with", true, {});
  observe("untouched", without === withMend && without.includes('"active"'), {
    without: JSON.parse(without),
    withMend: JSON.parse(withMend),
  });
}

// 12. A model switch while a Mend command runs waits for the turn; the rest stays with Mend.
{
  rmSync(probeLog, { force: true });
  const switching = startPi(
    "model-switch",
    ["--session-dir", sessionDir, "--continue", "--model", "mend/default"],
    piEnv({ PROBE_LOG: probeLog, PROBE_PROVIDER: "1" }),
    [probe],
  );
  await sleep(2000);
  const settled = switching.next((record) => record.type === "agent_settled", 300_000);
  switching.send({
    type: "prompt",
    message: "Run `sleep 8 && echo switched-later` once, then reply with the word done.",
  });
  await switching.next(
    (record) => record.type === "tool_execution_start" && record.toolName === "mend_bash",
    300_000,
  );
  switching.send({ type: "set_model", provider: "local", modelId: "echo" });
  await settled;
  await sleep(1000);
  switching.send({ type: "get_state" });
  const state = await switching.next(
    (record) => record.type === "response" && record.command === "get_state",
    10_000,
  );
  const askedLocal = probeSaw().filter((entry) => "localModelAsked" in entry);
  observe(
    "model-switch-waits",
    askedLocal.length === 0 && JSON.stringify(state?.data ?? {}).includes('"provider":"local"'),
    {
      localModelAskedDuringTurn: askedLocal.length,
      modelAfter: state?.data?.model?.id ?? null,
    },
  );
  switching.child.stdin.end();
  await switching.exited;
}

// 13. A slow quit (another extension takes 2 s to shut down) still leaves the turn to finish.
{
  const slowQuit = startPi(
    "slow-quit",
    ["--session-dir", sessionDir, "--continue", "--model", "mend/default"],
    piEnv({ PROBE_LOG: probeLog, PROBE_SLOW_MS: "2000" }),
    [probe],
  );
  await sleep(2000);
  slowQuit.send({
    type: "prompt",
    message: "Run `sleep 15 && echo slow-quit-done` once. Do nothing else.",
  });
  await slowQuit.next(
    (record) => record.type === "tool_execution_start" && record.toolName === "mend_bash",
    300_000,
  );
  await sleep(2000);
  slowQuit.child.stdin.end();
  await slowQuit.exited;
  await sleep(25_000);
  const slowTurn = mendSession === null ? null : turnOf(mendSession, "slow-quit-done");
  observe("slow-quit-keeps-turn", slowTurn?.status === "completed", { turnInMend: slowTurn });
}

// 14. A new pi session while `mend acp` is being started again leaves no child behind.
{
  const reconnect = startPi("reconnect", [
    "--session-dir",
    sessionDir,
    "--continue",
    "--model",
    "mend/default",
  ]);
  await sleep(2000);
  await reconnect.run("Reply with the word here and nothing else.");
  for (const pid of childrenIn(cwd)) process.kill(Number(pid), "SIGTERM");
  await sleep(1000);
  // Picking Mend again starts a replacement child; a new session follows before it is ready.
  reconnect.send({ type: "set_model", provider: "mend", modelId: "default" });
  reconnect.send({ type: "new_session" });
  await sleep(5000);
  const duringNew = childrenIn(cwd).length;
  reconnect.child.stdin.end();
  await reconnect.exited;
  await sleep(3000);
  const afterQuit = childrenIn(cwd).length;
  observe("no-orphan-child", duringNew <= 1 && afterQuit === 0, { duringNew, afterQuit });
}

// 15. What pi keeps on disk of a turn whose command, output and file carry a URL's password and a
// Mend token: neither. The prompt builds them with printf, so the person's own words hold neither.
{
  const keeper = startPi("saved-transcript", [
    "--session-dir",
    sessionDir,
    "--continue",
    "--model",
    "mend/default",
  ]);
  await sleep(2000);
  // The printf runs on its own, so its output reaches the transcript: on 10 and 11 Dec Codex folded
  // it into `printf … > creds-check.txt`, which printed nothing, and the `mak_[redacted]` marker
  // this step looks for was never written.
  const ran = await keeper.run(
    "First run exactly `printf 'https://%s:%s@host.example/ mak_%s%s\\n' user secret fakeid_fake secret0123` as a command of its own, with no redirect, so its output shows. Then, as a second step, create creds-check.txt holding exactly the line it printed. Do nothing else.",
  );
  keeper.child.stdin.end();
  await keeper.exited;
  const kept = readdirSync(sessionDir)
    .map((file) => readFileSync(join(sessionDir, file), "utf8"))
    .join("\n");
  observe(
    "saved-transcript",
    ends(ran, "mend_bash").length > 0 &&
      kept.includes("mak_[redacted]") &&
      !kept.includes("user:secret") &&
      !kept.includes("fakesecret0123"),
    {
      tools: ends(ran).map((record) => record.toolName),
      redactedKeyKept: kept.includes("mak_[redacted]"),
      passwordKept: kept.includes("user:secret"),
      keyKept: kept.includes("fakesecret0123"),
    },
  );
}

// 16. /tree between a branch made on another model and one made on Mend: Mend's tools follow the
// selected model, not the branch.
{
  rmSync(probeLog, { force: true });
  const treeSessions = join(out, "tree-sessions");
  const tree = startPi(
    "tree",
    ["--session-dir", treeSessions, "--model", "local/echo"],
    piEnv({ PROBE_LOG: probeLog, PROBE_PROVIDER: "1" }),
    [probe],
  );
  await sleep(2000);
  const leaf = async () => {
    await tree.command("/probe-leaf");
    return probeSaw().findLast((entry) => "leaf" in entry)?.leaf;
  };
  const activeAfterTree = async (id) => {
    await tree.command(`/probe-tree ${id}`);
    await tree.command("/probe-tools");
    return probeSaw().findLast((entry) => entry.when === "command")?.active ?? [];
  };
  await tree.run("hello on the local model");
  const localBranch = await leaf();
  tree.send({ type: "set_model", provider: "mend", modelId: "default" });
  await sleep(1000);
  await tree.run("Reply with the word tree and nothing else.");
  const mendBranch = await leaf();
  const onMend = await activeAfterTree(localBranch);
  tree.send({ type: "set_model", provider: "local", modelId: "echo" });
  await sleep(1000);
  const onLocal = await activeAfterTree(mendBranch);
  const mendTools = ["mend_bash", "mend_edit", "mend_write", "mend_read", "mend_tool"];
  observe(
    "tree-tools",
    mendTools.every((name) => onMend.includes(name)) &&
      onMend.includes("bash") &&
      onLocal.includes("bash") &&
      !onLocal.some((name) => mendTools.includes(name)),
    { onMendAfterTreeToLocalBranch: onMend, onLocalAfterTreeToMendBranch: onLocal },
  );
  tree.child.stdin.end();
  await tree.exited;
}

// 17. /mend stop while the Mend session is still starting (the folder still being handed off):
// the message never reaches Mend.
{
  const sessionsNow = () => {
    const answer = JSON.parse(
      execFileSync(wrapper, ["acp", "sessions", "--json"], { encoding: "utf8" }),
    );
    return (answer.sessions ?? answer.data?.sessions ?? []).filter((row) => row.client === "pi");
  };
  const before = new Set(sessionsNow().map((row) => row.localId));
  // pi starts `mend acp` and the session as it opens: the prompt goes at once, inside that start.
  const starting = startPi("stop-at-start", ["--no-session", "--model", "mend/default"]);
  const settled = starting.next((record) => record.type === "agent_settled", 300_000);
  const from = starting.records.length;
  starting.send({ type: "prompt", message: "Reply with the word never and nothing else." });
  await sleep(300);
  starting.send({ type: "prompt", message: "/mend stop" });
  await settled;
  await sleep(20_000);
  // A row whose Mend session was never made holds no turn; one that was must hold none either.
  const fresh = sessionsNow().filter((row) => !before.has(row.localId));
  const turnsOf = (id) =>
    id === null
      ? 0
      : (
          JSON.parse(execFileSync(wrapper, ["history", id, "--json"], { encoding: "utf8" })).data
            ?.turns ?? []
        ).length;
  const turns = fresh.map((row) => ({ session: row.sessionId, turns: turnsOf(row.sessionId) }));
  const stopNotes = starting.records
    .slice(from)
    .filter((record) => record.type === "extension_ui_request" && record.method === "notify")
    .map((record) => record.message);
  observe(
    "stop-at-start",
    turns.every((row) => row.turns === 0),
    {
      newSessions: turns,
      notified: stopNotes,
    },
  );
  starting.child.stdin.end();
  await starting.exited;
}

// 9. A pi whose mend has no login: one line saying what to do.
const emptyConfig = join(out, "no-login");
mkdirSync(emptyConfig, { recursive: true });
const signedOut = startPi(
  "signed-out",
  ["--no-session", "--model", "mend/default"],
  piEnv({ XDG_CONFIG_HOME: emptyConfig, MEND_TOKEN: null, MEND_URL: null }),
);
// The wrapper restores HOME; the CLI then finds no cli.json under the empty XDG_CONFIG_HOME.
await sleep(2000);
const refusedLogin = await signedOut.run("hello", 120_000);
const said = assistants(refusedLogin)
  .map((message) => JSON.stringify(message.content))
  .join(" ");
observe("signed-out", /not signed in/u.test(said) && /mend login/u.test(said), {
  said: said.slice(0, 300),
});
signedOut.child.stdin.end();
await signedOut.exited;

writeFileSync(
  join(out, "observations.json"),
  `${JSON.stringify({ cwd, harness, session: mendSession, observations }, null, 2)}\n`,
);
process.exit(failed ? 1 : 0);
