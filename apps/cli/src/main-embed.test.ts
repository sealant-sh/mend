import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { mainTestFixtures } from "./main-test-fixtures.ts";

const { json, spawning, startCli, startFakeMend } = mainTestFixtures();

const SESSION = "11111111-1111-4111-8111-111111111111";
const ORIGIN = "http://127.0.0.1:38886";
// The secret rides the fragment: the envelope's redactor must leave the link whole.
const LINK = `http://mend.test/embed/22222222-2222-4222-8222-222222222222#mel_Zm9vYmFyYmF6cXV4cXV1eHF1dXhxdXV4cXV1eHF1dXg`;
const EXPIRES = "2026-12-07T12:01:00.000Z";

interface Sent {
  readonly method: string | undefined;
  readonly url: string | undefined;
  readonly body: unknown;
}

/** A Mend that answers every call with `status` and `body`, recording what it was sent. */
const fakeMend = async (status: number, body: unknown) => {
  const sent: Array<Sent> = [];
  const fake = await startFakeMend(async (req, res) => {
    let text = "";
    for await (const chunk of req) text += String(chunk);
    sent.push({ method: req.method, url: req.url, body: text === "" ? null : JSON.parse(text) });
    if (status === 200) return json(res, body);
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  });
  return { ...fake, sent };
};

const stateHomes: Array<string> = [];
afterEach(() => {
  for (const home of stateHomes.splice(0)) fs.rmSync(home, { recursive: true, force: true });
});

/** An `XDG_STATE_HOME` whose ACP registry holds `rows`, as `mend acp` writes them. */
const registryWith = (
  rows: ReadonlyArray<{
    readonly localId: string;
    readonly sessionId: string | null;
    readonly client: string | null;
    readonly updatedAt: string;
  }>,
): string => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "mend-embed-state-"));
  stateHomes.push(home);
  const directory = path.join(home, "mend", "acp", "sessions");
  fs.mkdirSync(directory, { recursive: true });
  for (const row of rows)
    fs.writeFileSync(
      path.join(directory, `${row.localId}.json`),
      `${JSON.stringify({
        ...row,
        worktreeId: null,
        server: "http://mend.test",
        cwd: "/home/me/app",
        threadId: "bb-thread-7",
        harness: "codex",
        createdAt: row.updatedAt,
      })}\n`,
    );
  return home;
};

const envelope = (stdout: string): unknown => JSON.parse(stdout);

describe("mend embed --json", spawning, () => {
  it("answers done with the link whole and its expiry, and sends an unknown --client as other", async () => {
    // Catches: the redactor eating the link's `mel_` fragment, a Date printed as anything but
    // ISO, and an unknown tool name reaching the server, which would refuse the body.
    const fake = await fakeMend(200, { url: LINK, expiresAt: EXPIRES });
    try {
      const cli = startCli(fake.url, [
        "embed",
        SESSION,
        "--frame-origin",
        ORIGIN,
        "--client",
        "vscode",
        "--json",
      ]);
      expect(await cli.exited, cli.stderr()).toEqual({ kind: "exit", code: 0 });
      expect(envelope(cli.stdout())).toEqual({
        v: 1,
        status: "done",
        data: { url: LINK, expiresAt: EXPIRES },
      });
      expect(fake.sent).toEqual([
        {
          method: "POST",
          url: `/api/sessions/${SESSION}/embed-links`,
          body: { frameOrigin: ORIGIN, client: "other" },
        },
      ]);
    } finally {
      await fake.close();
    }
  });

  it("without --json prints the link alone on one line", async () => {
    // Catches: chrome, a check mark or the expiry on stdout, which a plugin reading the link breaks on.
    const fake = await fakeMend(200, { url: LINK, expiresAt: EXPIRES });
    try {
      const cli = startCli(fake.url, ["embed", SESSION, "--frame-origin", ORIGIN]);
      expect(await cli.exited, cli.stderr()).toEqual({ kind: "exit", code: 0 });
      expect(cli.stdout()).toBe(`${LINK}\n`);
    } finally {
      await fake.close();
    }
  });

  it("answers signed-out when the server refuses the login", async () => {
    // Catches: a 401 reported as refused, so a plugin shows "no access" instead of asking to sign in.
    const fake = await fakeMend(401, { _tag: "Unauthorized" });
    try {
      const cli = startCli(fake.url, ["embed", SESSION, "--frame-origin", ORIGIN, "--json"]);
      expect(await cli.exited).toEqual({ kind: "exit", code: 1 });
      expect(envelope(cli.stdout())).toMatchObject({
        v: 1,
        status: "failed",
        error: { code: "signed-out" },
      });
    } finally {
      await fake.close();
    }
  });

  it.each([
    [404, { _tag: "NotFound" }, "That session does not exist or you cannot see it."],
    [
      400,
      {
        _tag: "EmbedFrameOriginRefused",
        message: "A frame origin is a scheme, a host and a port.",
      },
      "A frame origin is a scheme, a host and a port.",
    ],
    [
      429,
      { _tag: "BudgetExceeded", message: "Too many embed links this minute." },
      "Too many embed links this minute.",
    ],
  ])("answers refused for a %i, in Mend's words", async (status, body, message) => {
    // Catches: a refusal under the HTTP tag's code, which no plugin switches on, or the server's
    // words lost for a generic sentence.
    const fake = await fakeMend(status, body);
    try {
      const cli = startCli(fake.url, ["embed", SESSION, "--frame-origin", ORIGIN, "--json"]);
      expect(await cli.exited).toEqual({ kind: "exit", code: 1 });
      expect(envelope(cli.stdout())).toMatchObject({
        v: 1,
        status: "failed",
        error: { code: "refused", message },
      });
    } finally {
      await fake.close();
    }
  });

  it("answers unreachable when no server answers", async () => {
    // Catches: a connection that never opened reported as signed-out or refused.
    const cli = startCli("http://127.0.0.1:1", [
      "embed",
      SESSION,
      "--frame-origin",
      ORIGIN,
      "--json",
    ]);
    expect(await cli.exited).toEqual({ kind: "exit", code: 1 });
    expect(envelope(cli.stdout())).toMatchObject({
      v: 1,
      status: "failed",
      error: { code: "unreachable" },
    });
  });
});

describe("mend embed --thread", spawning, () => {
  it("mints for the thread's session from the ACP registry, skipping a newer row of another tool", async () => {
    // Catches: --thread minting for the wrong row, or ignoring --client when a thread id is
    // shared by two tools.
    const state = registryWith([
      { localId: "bb-1", sessionId: SESSION, client: "bb", updatedAt: "2026-12-07T10:00:00Z" },
      {
        localId: "paseo-1",
        sessionId: "33333333-3333-4333-8333-333333333333",
        client: "paseo",
        updatedAt: "2026-12-07T11:00:00Z",
      },
    ]);
    const fake = await fakeMend(200, { url: LINK, expiresAt: EXPIRES });
    try {
      const cli = startCli(
        fake.url,
        ["embed", "--thread", "bb-thread-7", "--client", "bb", "--frame-origin", ORIGIN, "--json"],
        { XDG_STATE_HOME: state },
      );
      expect(await cli.exited, cli.stderr()).toEqual({ kind: "exit", code: 0 });
      expect(fake.sent).toEqual([
        {
          method: "POST",
          url: `/api/sessions/${SESSION}/embed-links`,
          body: { frameOrigin: ORIGIN, client: "bb" },
        },
      ]);
    } finally {
      await fake.close();
    }
  });

  it("answers no-session, exit 4, when the thread's row has no Mend session yet", async () => {
    // Catches: a thread before its first prompt reported as a failure (exit 1) a plugin cannot
    // tell from a refusal, or a request sent for a null session.
    const state = registryWith([
      { localId: "bb-1", sessionId: null, client: "bb", updatedAt: "2026-12-07T10:00:00Z" },
    ]);
    const fake = await fakeMend(200, { url: LINK, expiresAt: EXPIRES });
    try {
      const cli = startCli(
        fake.url,
        ["embed", "--thread", "bb-thread-7", "--client", "bb", "--frame-origin", ORIGIN, "--json"],
        { XDG_STATE_HOME: state },
      );
      expect(await cli.exited).toEqual({ kind: "exit", code: 4 });
      expect(envelope(cli.stdout())).toMatchObject({
        v: 1,
        status: "not_ready",
        data: { thread: "bb-thread-7" },
        error: { code: "no-session" },
      });
      expect(fake.sent).toEqual([]);
    } finally {
      await fake.close();
    }
  });
});
