import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { embedLink, runMend, sessionPage, WRONG_ORIGIN } from "../src/mend-cli.ts";
import { type FakeMend, fakeMend } from "./fake-mend.ts";

const ORIGIN = "http://127.0.0.1:38886";
const MEND = "https://mend.example";
let fake: FakeMend | null = null;

afterEach(() => {
  fake?.remove();
  fake = null;
});

const withFake = (answer: string) => {
  fake = fakeMend(answer);
  return runMend({ PATH: fake.path });
};

/** One row of `mend acp sessions --json`. */
const row = (fields: Record<string, unknown>) => ({
  localId: "mend-acp-1",
  sessionId: "s_1",
  worktreeId: null,
  server: MEND,
  cwd: "/w",
  threadId: "t",
  client: "bb",
  harness: "codex",
  createdAt: "2026-12-07T08:00:00Z",
  updatedAt: "2026-12-07T08:00:00Z",
  ...fields,
});

/** A fake whose `acp sessions` lists `rows` and whose `embed` answers with `embed`, a function body. */
const cli = (rows: ReadonlyArray<object>, embed: string) =>
  `if (args[0] === "acp") return { stdout: ${JSON.stringify(JSON.stringify({ sessions: rows }))} };
   ${embed}`;

/** What `mend embed --json` prints (SLNT-1596): the CLI's v1 envelope. */
const envelope = (code: number, body: Record<string, unknown>) =>
  `return { code: ${code}, stdout: ${JSON.stringify(JSON.stringify({ v: 1, ...body }))} };`;
const failed = (code: number, status: string, errorCode: string, message: string) =>
  envelope(code, { status, error: { code: errorCode, message, fix: "a fix" } });
const done = (url: string) => envelope(0, { status: "done", data: { url, expiresAt: "soon" } });

describe("embedLink", () => {
  it("passes the thread and frame origin as arguments, never through a shell", async () => {
    const mend = withFake(
      cli([row({ threadId: "thr_1; touch pwned $(id)" })], done(`${MEND}/embed/e1#mel_k`)),
    );
    const threadId = "thr_1; touch pwned $(id)";
    expect(await embedLink(mend, { threadId, frameOrigin: ORIGIN })).toEqual({
      _tag: "Link",
      url: `${MEND}/embed/e1#mel_k`,
      expiresAt: "soon",
    });
    expect(fake?.runs().at(-1)).toEqual([
      "embed",
      "--thread",
      threadId,
      "--client",
      "bb",
      "--frame-origin",
      ORIGIN,
      "--json",
    ]);
  });

  it("refuses a link to another https server than the one the CLI is signed in to", async () => {
    const mend = withFake(cli([row({})], done("https://attacker.example/embed/e1#mel_k")));
    const outcome = await embedLink(mend, { threadId: "t", frameOrigin: ORIGIN });
    expect(outcome).toEqual({ _tag: "Failed", message: WRONG_ORIGIN });
    expect(JSON.stringify(outcome)).not.toContain("attacker.example");
  });

  it.each([
    [
      "no-session: the thread has no session yet",
      envelope(4, {
        status: "not_ready",
        data: { thread: "t" },
        items: [],
        error: { code: "no-session", message: "No session yet", fix: "f" },
      }),
      { _tag: "NoSession" },
    ],
    ["signed-out", failed(1, "failed", "signed-out", "Not signed in"), { _tag: "SignedOut" }],
    [
      "refused, in Mend's words",
      failed(1, "failed", "refused", "You can't see this session."),
      { _tag: "Failed", message: "You can't see this session." },
    ],
    [
      "unreachable after a timeout, in Mend's words",
      failed(124, "timeout", "unreachable", "Mend did not answer in 30 s."),
      { _tag: "Failed", message: "Mend did not answer in 30 s." },
    ],
    [
      "usage: the plugin's own mistake",
      failed(2, "usage", "usage", "unknown flag --frame-origin"),
      {
        _tag: "Failed",
        message: "This plugin and the mend CLI disagree on mend embed; update both.",
      },
    ],
  ])("%s", async (_name, answer, expected) => {
    const mend = withFake(cli([row({})], answer));
    expect(await embedLink(mend, { threadId: "t", frameOrigin: ORIGIN })).toEqual(expected);
  });

  it("asks nothing of mend embed while the thread has no bb session", async () => {
    const mend = withFake(cli([row({ client: "paseo" })], done(`${MEND}/embed/e1#mel_k`)));
    expect(await embedLink(mend, { threadId: "t", frameOrigin: ORIGIN })).toEqual({
      _tag: "NoSession",
    });
    expect(fake?.runs().some((args) => args[0] === "embed")).toBe(false);
  });

  it("says mend is missing when the PATH has none", async () => {
    const empty = fs.mkdtempSync(path.join(os.tmpdir(), "bb-plugin-mend-empty-"));
    try {
      expect(
        await embedLink(runMend({ PATH: empty }), { threadId: "t", frameOrigin: ORIGIN }),
      ).toEqual({ _tag: "MendMissing" });
    } finally {
      fs.rmSync(empty, { recursive: true, force: true });
    }
  });

  it("ends mend at once when the tab stops waiting", async () => {
    const mend = withFake(
      cli(
        [row({})],
        `Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10000); return {};`,
      ),
    );
    const controller = new AbortController();
    const started = Date.now();
    const outcome = embedLink(mend, { threadId: "t", frameOrigin: ORIGIN }, controller.signal);
    setTimeout(() => controller.abort(), 300);
    expect((await outcome)._tag).toBe("Failed");
    expect(Date.now() - started).toBeLessThan(5_000);
  });
});

describe("what mend prints is never shown raw", () => {
  const MARKER = "https://mend.example/embed/leak#mel_SECRET";
  const noisy = (code: number) =>
    `return { code: ${code}, stdout: ${JSON.stringify(`${MARKER}\n`)}, stderr: ${JSON.stringify(`mend: ${MARKER}\n`)} };`;

  it.each([1, 2, 124])("from a mend embed that exits %i without an envelope", async (code) => {
    const mend = withFake(cli([row({})], noisy(code)));
    const outcome = await embedLink(mend, { threadId: "t", frameOrigin: ORIGIN });
    expect(outcome._tag).toBe("Failed");
    expect(JSON.stringify(outcome)).not.toContain("SECRET");
  });

  it("from a mend embed that exits 0 with no envelope", async () => {
    const mend = withFake(cli([row({})], noisy(0)));
    expect(
      JSON.stringify(await embedLink(mend, { threadId: "t", frameOrigin: ORIGIN })),
    ).not.toContain("SECRET");
  });

  it.each([0, 1])("from a mend acp sessions that exits %i with no list", async (code) => {
    const mend = withFake(noisy(code));
    const outcome = await sessionPage(mend, { threadId: "t" });
    expect(outcome._tag).toBe("Failed");
    expect(JSON.stringify(outcome)).not.toContain("SECRET");
  });
});

describe("sessionPage", () => {
  it("links the newest session bb started for this thread, on the CLI's server", async () => {
    const sessions = [
      row({ sessionId: "s_old", updatedAt: "2026-12-07T08:00:00Z" }),
      row({ sessionId: "s_new", updatedAt: "2026-12-07T09:00:00Z", server: `${MEND}/` }),
      row({ sessionId: null, updatedAt: "2026-12-07T10:00:00Z" }),
      row({ sessionId: "s_paseo", client: "paseo", updatedAt: "2026-12-07T11:00:00Z" }),
      row({ sessionId: "s_other", threadId: "thr_2", updatedAt: "2026-12-07T12:00:00Z" }),
    ];
    const mend = withFake(cli(sessions, "return {};"));
    expect(await sessionPage(mend, { threadId: "t" })).toEqual({
      _tag: "Session",
      sessionUrl: `${MEND}/sessions/s_new`,
      mendOrigin: MEND,
    });
    expect(fake?.runs()).toEqual([["acp", "sessions", "--thread", "t", "--json"]]);
  });

  it("has no session while the thread's only row has none yet", async () => {
    const mend = withFake(cli([row({ sessionId: null })], "return {};"));
    expect(await sessionPage(mend, { threadId: "t" })).toEqual({ _tag: "NoSession" });
  });

  it("refuses a server that is not http(s)", async () => {
    const mend = withFake(cli([row({ server: "javascript:alert(1)" })], "return {};"));
    expect((await sessionPage(mend, { threadId: "t" }))._tag).toBe("Failed");
  });
});
