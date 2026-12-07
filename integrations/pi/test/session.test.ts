import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

import { Type } from "typebox";
import { Value } from "typebox/value";
import { afterEach, describe, expect, it } from "vitest";

import type { PermissionAnswer } from "../src/acp-client.ts";
import { MendSession, QUIT_GAP_MS, STOP_DEFER_MS, type Trouble } from "../src/session.ts";
import type { RemoteTurn } from "../src/turn.ts";

const FAKE = fileURLToPath(new URL("./fake-mend.mjs", import.meta.url));
const roots: Array<string> = [];
const sessions: Array<MendSession> = [];

afterEach(async () => {
  await Promise.all(sessions.splice(0).map((session) => session.shutdown()));
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** A line the fake logged as received: the client's request or notification. */
const Sent = Type.Object({
  method: Type.Optional(Type.String()),
  params: Type.Optional(Type.Unknown()),
});

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** A session on the fake `mend`, with its log and the ACP sessions it "remembers". */
const setup = (
  options: {
    readonly env?: NodeJS.ProcessEnv;
    readonly command?: string;
    readonly root?: string;
  } = {},
) => {
  const root = options.root ?? mkdtempSync(path.join(tmpdir(), "pi-mend-"));
  if (options.root === undefined) roots.push(root);
  const log = path.join(root, "fake.log");
  const attached: Array<string> = [];
  const open = (storedId: string | null, permission?: () => Promise<PermissionAnswer>) => {
    const session = new MendSession(
      {
        command: options.command ?? FAKE,
        args: ["acp", "--client", "pi", "--no-mirror"],
        cwd: root,
        env: {
          ...process.env,
          FAKE_MEND_LOG: log,
          FAKE_MEND_STATE: path.join(root, "state.json"),
          ...options.env,
        },
      },
      {
        permission: permission ?? (async () => ({ outcome: { outcome: "cancelled" } })),
        attached: (id) => attached.push(id),
        options: () => undefined,
        note: () => undefined,
      },
      storedId,
    );
    sessions.push(session);
    return session;
  };
  const sent = () =>
    readFileSync(log, "utf8")
      .split("\n")
      .filter((line) => line.startsWith("<< "))
      .map((line): unknown => JSON.parse(line.slice(3)))
      .map((message) => Value.Parse(Sent, message));
  return { root, open, sent, attached };
};

const choice = { model: "gpt-5.5", thoughtLevel: "high" } as const;

const turnOf = (result: RemoteTurn | Trouble): RemoteTurn => {
  if ("_tag" in result) throw new Error(`no turn: ${result._tag}`);
  return result;
};

describe("the Mend session a pi session drives", () => {
  it("sends only the person's words, with the options the turn runs with, and resumes the same session later", async () => {
    const { open, sent, attached } = setup();
    const first = open(null);
    const turn = turnOf(await first.prompt("change files", choice));
    await turn.ended;
    expect(turn.outcome).toEqual({ _tag: "Ended", stopReason: "end_turn" });
    const prompts = sent().filter((message) => message.method === "session/prompt");
    expect(prompts.map((message) => message.params)).toEqual([
      { sessionId: attached[0], prompt: [{ type: "text", text: "change files" }] },
    ]);
    expect(
      sent()
        .filter((message) => message.method === "session/set_config_option")
        .map((m) => m.params),
    ).toEqual([
      expect.objectContaining({ configId: "model", value: "gpt-5.5" }),
      expect.objectContaining({ configId: "thought_level", value: "high" }),
    ]);
    await first.shutdown();

    const again = open(attached[0] ?? null);
    const ready = await again.ready();
    expect(ready.ok).toBe(true);
    const methods = sent().map((message) => message.method);
    expect(methods.filter((method) => method === "session/resume")).toHaveLength(1);
    expect(methods.filter((method) => method === "session/new")).toHaveLength(1);
  });

  it("starts a new ACP session when the stored one never reached Mend", async () => {
    const { open, sent } = setup();
    const ready = await open("mend-acp-never-prompted").ready();
    expect(ready.ok).toBe(true);
    expect(sent().map((message) => message.method)).toEqual([
      "initialize",
      "session/resume",
      "session/new",
    ]);
  });

  it("stops the turn on Esc, and never when pi quits, whichever comes first", async () => {
    const cancels = async (order: "esc" | "quit-abort" | "shutdown-abort" | "esc-then-quit") => {
      const { open, sent } = setup();
      const session = open(null);
      const turn = turnOf(await session.prompt("slow tests", choice));
      await sleep(100);
      if (order === "esc") {
        session.stop();
        await turn.ended;
      } else if (order === "quit-abort") {
        // pi aborts the run, then shuts the session down a few milliseconds later.
        session.stop();
        await sleep(3);
        await session.shutdown();
      } else if (order === "shutdown-abort") {
        const closing = session.shutdown();
        session.stop();
        await closing;
      } else {
        session.stop();
        await sleep(QUIT_GAP_MS + 50);
        await session.shutdown();
      }
      await sleep(STOP_DEFER_MS + 50);
      return sent().filter((message) => message.method === "session/cancel").length;
    };
    expect(await cancels("esc")).toBe(1);
    expect(await cancels("quit-abort")).toBe(0);
    expect(await cancels("shutdown-abort")).toBe(0);
    expect(await cancels("esc-then-quit")).toBe(1);
  });

  it("answers an approval with the person's choice", async () => {
    const { open } = setup();
    const session = open(null, async () => ({
      outcome: { outcome: "selected", optionId: "allow_once" },
    }));
    const turn = turnOf(await session.prompt("approve cleanup", choice));
    await turn.ended;
    expect(turn.calls.get("cmd-1-ask")?.fields.status).toBe("completed");
  });

  it("says signed out, and mend missing, each in its own words", async () => {
    const signedOut = setup({ env: { FAKE_MEND_SIGNED_OUT: "1" } }).open(null);
    expect(await signedOut.prompt("hi", choice)).toEqual({ _tag: "SignedOut" });
    const missing = setup({ command: "/nonexistent/mend" }).open(null);
    expect(await missing.prompt("hi", choice)).toEqual({ _tag: "MendMissing" });
  });

  it("leaves no mend acp behind when pi closes the session", async () => {
    const { open, root } = setup();
    const session = open(null);
    expect((await session.ready()).ok).toBe(true);
    await session.shutdown();
    expect(readFileSync(path.join(root, "fake.log"), "utf8")).toContain("stdin closed");
  });
});
