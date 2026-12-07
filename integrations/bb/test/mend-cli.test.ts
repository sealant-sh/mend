import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { embedLink, runMend, sessionPage } from "../src/mend-cli.ts";
import { type FakeMend, fakeMend } from "./fake-mend.ts";

const ORIGIN = "http://127.0.0.1:38886";
let fake: FakeMend | null = null;

afterEach(() => {
  fake?.remove();
  fake = null;
});

const withFake = (answer: string) => {
  fake = fakeMend(answer);
  return runMend({ PATH: fake.path });
};

describe("embedLink", () => {
  it("passes the thread and frame origin as arguments, never through a shell", async () => {
    const mend = withFake(
      `return { stdout: JSON.stringify({ url: "http://mend.test/embed/x#secret", expiresAt: "2026-12-07T10:00:00Z" }) };`,
    );
    const threadId = "thr_1; touch pwned $(id)";
    const outcome = await embedLink(mend, { threadId, frameOrigin: ORIGIN });
    expect(outcome).toEqual({
      _tag: "Link",
      url: "http://mend.test/embed/x#secret",
      expiresAt: "2026-12-07T10:00:00Z",
    });
    expect(fake?.runs()).toEqual([
      ["embed", "--thread", threadId, "--client", "bb", "--frame-origin", ORIGIN, "--json"],
    ]);
  });

  it("reads the link inside the CLI's v1 envelope", async () => {
    const mend = withFake(
      `return { stdout: JSON.stringify({ v: 1, status: "done", data: { url: "https://mend.test/e/1", expiresAt: "soon" } }) };`,
    );
    expect(await embedLink(mend, { threadId: "t", frameOrigin: ORIGIN })).toMatchObject({
      _tag: "Link",
      url: "https://mend.test/e/1",
    });
  });

  it.each([
    ["exit 4: the thread has no session yet", `return { code: 4 };`, { _tag: "NoSession" }],
    [
      "the request layer's sign-in words",
      `return { code: 1, stderr: "mend: not signed in to http://mend.test — run: mend login\\n" };`,
      { _tag: "SignedOut" },
    ],
    [
      "an envelope that says signed out",
      `return { code: 1, stdout: JSON.stringify({ v: 1, status: "failed", error: { code: "signed_out", message: "x", fix: "y" } }) };`,
      { _tag: "SignedOut" },
    ],
    [
      "any other failure, in the CLI's words",
      `return { code: 1, stderr: "mend: cannot reach http://mend.test\\nmore\\n" };`,
      { _tag: "Failed", message: "cannot reach http://mend.test" },
    ],
    [
      "success that prints no link",
      `return { stdout: "not json" };`,
      { _tag: "Failed", message: "mend embed printed no link" },
    ],
  ])("%s", async (_name, answer, expected) => {
    expect(await embedLink(withFake(answer), { threadId: "t", frameOrigin: ORIGIN })).toEqual(
      expected,
    );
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
});

/** One row of `mend acp sessions --json`. */
const row = (fields: Record<string, unknown>) => ({
  localId: "mend-acp-1",
  sessionId: null,
  worktreeId: null,
  server: "http://mend.test",
  cwd: "/w",
  threadId: "thr_1",
  client: "bb",
  harness: "codex",
  createdAt: "2026-12-07T08:00:00Z",
  updatedAt: "2026-12-07T08:00:00Z",
  ...fields,
});

describe("sessionPage", () => {
  it("links the newest session this thread drives, on its server", async () => {
    const sessions = [
      row({ sessionId: "s_old", updatedAt: "2026-12-07T08:00:00Z" }),
      row({ sessionId: "s_new", updatedAt: "2026-12-07T09:00:00Z", server: "http://mend.test/" }),
      row({ sessionId: null, updatedAt: "2026-12-07T10:00:00Z" }),
      row({ sessionId: "s_other", threadId: "thr_2", updatedAt: "2026-12-07T11:00:00Z" }),
    ];
    const mend = withFake(`return { stdout: ${JSON.stringify(JSON.stringify({ sessions }))} };`);
    expect(await sessionPage(mend, { threadId: "thr_1" })).toEqual({
      _tag: "Session",
      sessionUrl: "http://mend.test/sessions/s_new",
    });
    expect(fake?.runs()).toEqual([["acp", "sessions", "--thread", "thr_1", "--json"]]);
  });

  it("has no session while the thread's only row has none yet", async () => {
    const sessions = [row({ sessionId: null })];
    const mend = withFake(`return { stdout: ${JSON.stringify(JSON.stringify({ sessions }))} };`);
    expect(await sessionPage(mend, { threadId: "thr_1" })).toEqual({ _tag: "NoSession" });
  });
});
