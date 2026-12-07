/**
 * The extension inside real pi (1.8.0, RPC mode) against the fake `mend`: what reaches Mend, what
 * runs on this machine, and what of pi's own session changes because the extension is installed.
 */
import { existsSync, readdirSync, readFileSync, rmSync } from "node:fs";
import * as path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  EXTENSION,
  notices,
  PROBE,
  type PiRecord,
  type Scratch,
  scratch,
  type StartedPi,
  startPi,
} from "./pi-rpc.ts";

const worlds: Array<Scratch> = [];
const pis: Array<StartedPi> = [];

afterEach(async () => {
  for (const pi of pis.splice(0)) {
    pi.child.stdin.end();
    await Promise.race([pi.exited, new Promise((resolve) => setTimeout(resolve, 5_000))]);
    pi.child.kill("SIGKILL");
  }
  for (const world of worlds.splice(0)) rmSync(world.root, { recursive: true, force: true });
});

const world = (settings: object = {}) => {
  const made = scratch(settings);
  worlds.push(made);
  return made;
};
const pi = (...args: Parameters<typeof startPi>) => {
  const started = startPi(...args);
  pis.push(started);
  return started;
};

const lines = (file: string): ReadonlyArray<string> =>
  existsSync(file)
    ? readFileSync(file, "utf8")
        .split("\n")
        .filter((line) => line !== "")
    : [];
const probeSaw = (made: Scratch): ReadonlyArray<Record<string, unknown>> =>
  lines(made.probeLog).map((line): Record<string, unknown> => JSON.parse(line));
/** What pi-mend sent `mend acp`, by method. */
const sentToMend = (
  made: Scratch,
): ReadonlyArray<{ readonly method?: string; readonly params?: unknown }> =>
  lines(made.log)
    .filter((line) => line.startsWith("<< "))
    .map((line): { method?: string; params?: unknown } => JSON.parse(line.slice(3)));
const promptsToMend = (made: Scratch): ReadonlyArray<string> =>
  sentToMend(made)
    .filter((message) => message.method === "session/prompt")
    .map((message) => JSON.stringify(message.params))
    .map((params) => {
      const parsed: unknown = JSON.parse(params);
      const prompt =
        typeof parsed === "object" && parsed !== null && "prompt" in parsed ? parsed.prompt : [];
      return Array.isArray(prompt) && typeof prompt[0]?.text === "string" ? prompt[0].text : "";
    });

const toolEnds = (records: ReadonlyArray<PiRecord>) =>
  records.filter((record) => record.type === "tool_execution_end").map((record) => record.toolName);
const toolStarted = (record: PiRecord) =>
  record.type === "tool_execution_start" && record.toolName === "mend_bash";

describe("a Mend call in pi", () => {
  it("never reaches another extension's tool: Mend draws only with its own tool names", async () => {
    const made = world();
    const running = pi(made, {
      extensions: [PROBE, EXTENSION],
      args: ["--model", "mend/default"],
      env: { PROBE_OWN: "bash" },
    });
    const records = await running.run("make the greeting friendlier");
    expect(toolEnds(records)).toEqual(["mend_bash", "mend_edit"]);
    expect(probeSaw(made).filter((entry) => "ran" in entry)).toEqual([]);
  });

  it("is never sent while another extension owns one of Mend's tool names", async () => {
    // pi refuses to load an extension whose tool name another one loaded already has; one that
    // takes the name later, from an extension loaded first, wins it at run time.
    const made = world();
    const running = pi(made, {
      extensions: [PROBE, EXTENSION],
      args: ["--model", "mend/default"],
      env: { PROBE_OWN_LATE: "mend_bash" },
    });
    const records = await running.run("make the greeting friendlier");
    const said = JSON.stringify(records.filter((record) => record.type === "message_end"));
    expect(said).toContain("belongs to another extension");
    expect(promptsToMend(made)).toEqual([]);
    expect(probeSaw(made).filter((entry) => "ran" in entry)).toEqual([]);
  });
});

describe("what pi keeps of a Mend turn", () => {
  it("never holds a URL's password or a Mend token, in a command, diff, link, word or error", async () => {
    const made = world();
    const sessions = path.join(made.root, "sessions");
    const running = pi(made, {
      extensions: [EXTENSION],
      args: ["--model", "mend/default"],
      sessionDir: sessions,
    });
    const records = await running.run("show the secrets turn");
    expect(toolEnds(records)).toEqual(["mend_bash", "mend_edit", "mend_tool"]);
    const refused = await running.run("refuse-secret now");
    expect(JSON.stringify(refused)).toContain("host.example/ refused: key mak_[redacted]");
    running.child.stdin.end();
    await running.exited;
    const kept = readdirSync(sessions)
      .map((file) => readFileSync(path.join(sessions, file), "utf8"))
      .join("\n");
    // The turn is there, with what it said; only the credentials are gone.
    expect(kept).toContain("git clone https://host.example/repo.git");
    expect(kept).toContain("mak_[redacted]");
    expect(kept).toContain("host.example/ refused: key mak_[redacted]");
    expect(kept).not.toContain("user:secret");
    expect(kept).not.toContain("fakesecret0123");
  });
});

describe("pi with the extension installed, on another model", () => {
  const activeTools = async (made: Scratch, extensions: ReadonlyArray<string>) => {
    // Another model selected: the probe's own, on this machine.
    const running = pi(made, {
      extensions,
      args: ["--model", "local/echo"],
      env: { PROBE_PROVIDER: "1" },
    });
    await running.run("/probe-tools");
    const seen = probeSaw(made).filter((entry) => entry.when === "command");
    expect(seen.at(-1)?.model).toBe("local/echo");
    running.child.stdin.end();
    await running.exited;
    rmSync(made.probeLog, { force: true });
    const last = seen.at(-1);
    return { active: last?.active, sources: last?.sources };
  };

  it("has exactly pi's own tools, a read-only set staying read-only", async () => {
    const readOnly = world({ defaultTools: ["read"] });
    const without = await activeTools(readOnly, [PROBE]);
    const withMend = await activeTools(readOnly, [PROBE, EXTENSION]);
    expect(without.active).toEqual(["read"]);
    expect(withMend).toEqual(without);

    const defaults = world();
    expect(await activeTools(defaults, [PROBE, EXTENSION])).toEqual(
      await activeTools(defaults, [PROBE]),
    );
  });
});

describe("Mend's tools after /tree", () => {
  const leaf = async (running: StartedPi, made: Scratch) => {
    await running.run("/probe-leaf");
    const id = probeSaw(made).findLast((entry) => "leaf" in entry)?.leaf;
    expect(typeof id).toBe("string");
    return String(id);
  };
  const activeAfterTree = async (running: StartedPi, made: Scratch, id: string) => {
    await running.run(`/probe-tree ${id}`);
    await running.run("/probe-tools");
    return probeSaw(made).findLast((entry) => entry.when === "command")?.active;
  };
  const MEND = ["mend_bash", "mend_edit", "mend_write", "mend_read", "mend_tool"];

  it("are on for a Mend model on a branch made on another model, and off the other way", async () => {
    const made = world();
    const running = pi(made, {
      extensions: [PROBE, EXTENSION],
      args: ["--model", "local/echo"],
      env: { PROBE_PROVIDER: "1" },
      sessionDir: path.join(made.root, "sessions"),
    });
    await running.run("hello on the local model");
    const localBranch = await leaf(running, made);
    running.send({ type: "set_model", provider: "mend", modelId: "default" });
    await running.next((record) => record.type === "response" && record.command === "set_model");
    await running.run("make the greeting friendlier");
    const mendBranch = await leaf(running, made);

    // Still on Mend, back to the branch made on the local model.
    expect(await activeAfterTree(running, made, localBranch)).toEqual(
      expect.arrayContaining(["read", "bash", "edit", "write", ...MEND]),
    );

    // On the local model, back to the branch made on Mend.
    running.send({ type: "set_model", provider: "local", modelId: "echo" });
    await running.next((record) => record.type === "response" && record.command === "set_model");
    const onLocal = await activeAfterTree(running, made, mendBranch);
    expect(onLocal).toEqual(expect.arrayContaining(["read", "bash", "edit", "write"]));
    for (const name of MEND) expect(onLocal).not.toContain(name);
  });
});

describe("a model switch during a Mend turn", () => {
  it("waits until the run settles: the turn's next part stays with Mend", async () => {
    const made = world();
    const running = pi(made, {
      extensions: [PROBE, EXTENSION],
      args: ["--model", "mend/default"],
      env: { PROBE_PROVIDER: "1" },
    });
    const settled = running.next((record) => record.type === "agent_settled", 60_000);
    running.send({ type: "prompt", message: "wait-a-while" });
    await running.next(toolStarted);
    running.send({ type: "set_model", provider: "local", modelId: "echo" });
    await settled;
    // The local model was never asked to carry on the Mend turn.
    expect(probeSaw(made).filter((entry) => "localModelAsked" in entry)).toEqual([]);
    expect(notices(running.records).join("\n")).toContain(
      "the model changes to Echo when this turn ends",
    );
    await running
      .next((record) => record.type === "extension_ui_request" || record.type === "response", 2_000)
      .catch(() => undefined);
    running.send({ type: "get_state" });
    const state = await running.next(
      (record) => record.type === "response" && record.command === "get_state",
    );
    expect(JSON.stringify(state.data)).toContain('"provider":"local"');
  });
});

describe("stopping a Mend turn from pi", () => {
  it("never happens when pi quits, even when another extension makes the quit slow", async () => {
    const made = world();
    const running = pi(made, {
      extensions: [PROBE, EXTENSION],
      args: ["--model", "mend/default"],
      env: { PROBE_SLOW_MS: "400" },
    });
    running.send({ type: "prompt", message: "wait-a-while" });
    await running.next(toolStarted);
    running.child.stdin.end();
    await running.exited;
    expect(sentToMend(made).filter((message) => message.method === "session/cancel")).toEqual([]);
  });

  it("happens on /mend stop, at once", async () => {
    const made = world();
    const running = pi(made, { extensions: [EXTENSION], args: ["--model", "mend/default"] });
    const settled = running.next((record) => record.type === "agent_settled", 60_000);
    running.send({ type: "prompt", message: "wait-a-while" });
    await running.next(toolStarted);
    running.send({ type: "prompt", message: "/mend stop" });
    await settled;
    expect(sentToMend(made).filter((message) => message.method === "session/cancel")).toHaveLength(
      1,
    );
  });
});

describe("/mend stop while the Mend session is still starting", () => {
  it("keeps the message from ever reaching Mend", async () => {
    const made = world();
    const running = pi(made, {
      extensions: [EXTENSION],
      args: ["--model", "mend/default"],
      env: { FAKE_MEND_SLOW_NEW_MS: "5000" },
    });
    const settled = running.next((record) => record.type === "agent_settled", 30_000);
    const started = running.next((record) => record.type === "agent_start");
    running.send({ type: "prompt", message: "make the greeting friendlier" });
    // As soon as pi's run has begun, wherever it is: before asking Mend, or waiting for it to start.
    await started;
    running.send({ type: "prompt", message: "/mend stop" });
    await settled;
    // Long enough for the start to finish and a prompt to go out, were one still waiting.
    await new Promise((resolve) => setTimeout(resolve, 6_000));
    expect(sentToMend(made).some((message) => message.method === "session/new")).toBe(true);
    expect(promptsToMend(made)).toEqual([]);
  });
});

describe("messages queued during a Mend turn", () => {
  it("each reach Mend exactly once, in order, when pi delivers them together", async () => {
    const made = world();
    const running = pi(made, { extensions: [EXTENSION], args: ["--model", "mend/default"] });
    running.send({ type: "set_follow_up_mode", mode: "all" });
    running.send({ type: "prompt", message: "wait-a-while" });
    await running.next(toolStarted);
    for (const message of ["first ready", "second ready", "third ready"])
      running.send({ type: "follow_up", message });
    await running.next(
      (record) =>
        record.type === "message_end" &&
        JSON.stringify(record.message).includes('"stopReason":"stop"') &&
        promptsToMend(made).length === 2,
      60_000,
    );
    expect(promptsToMend(made)).toEqual([
      "wait-a-while",
      "first ready\n\nsecond ready\n\nthird ready",
    ]);
  });
});

describe("the mend acp children of a pi session", () => {
  it("are all gone after pi quits, a child that died and its replacement included", async () => {
    const made = world();
    const running = pi(made, { extensions: [EXTENSION], args: ["--model", "mend/default"] });
    await running.run("make the greeting friendlier");
    for (const pid of readdirSync(made.alive)) process.kill(Number(pid), "SIGTERM");
    running.child.stdin.end();
    await running.exited;
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(readdirSync(made.alive)).toEqual([]);
  });
});
