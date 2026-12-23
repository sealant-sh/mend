import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { agentAuthGrant, agentAuthGrantUnattended } from "./agent-auth-grant.ts";
import { personalPiAuthPath, piCli } from "./pi-grant.ts";

const entry = (refresh: string) => ({
  type: "oauth",
  access: "eyJ.access.sig",
  refresh,
  expires: 1_900_000_000_000,
  accountId: "acct-1",
});

const made: Array<string> = [];
afterEach(() => {
  for (const dir of made.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

const tempDir = (prefix: string): string => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  made.push(dir);
  return dir;
};

/**
 * A stand-in `pi` that records the agent directory, arguments and whether a credential from the
 * shell reached it, then writes `content` as `$PI_CODING_AGENT_DIR/auth.json`, or exits 1.
 */
const fakePi = (content: string | null, script = "") => {
  const dir = tempDir("fake-pi-");
  const bin = path.join(dir, "pi");
  const record = (name: string) => path.join(dir, name);
  fs.writeFileSync(
    bin,
    `#!/bin/sh
printf '%s' "$PI_CODING_AGENT_DIR" > '${record("dir")}'
printf '%s' "$*" > '${record("args")}'
printf '%s' "\${OPENAI_API_KEY:-unset}" > '${record("key")}'
${script}
${content === null ? "exit 1" : `printf '%s' '${content}' > "$PI_CODING_AGENT_DIR/auth.json"`}
`,
    { mode: 0o755 },
  );
  const read = (name: string) => fs.readFileSync(record(name), "utf8");
  return {
    cli: piCli({ PATH: process.env["PATH"], MEND_PI_BIN: bin, OPENAI_API_KEY: "sk-shell" }),
    seen: { dir: () => read("dir"), args: () => read("args"), key: () => read("key") },
  };
};

describe("mend connect pi: pi's own ChatGPT login", () => {
  it("signs pi in against a throwaway agent directory under Mend's, returns its login and keeps no copy", async () => {
    const parent = tempDir("mend-home-");
    const login = JSON.stringify({ "openai-codex": entry("rt-mend") });
    const pi = fakePi(login);
    const result = await agentAuthGrant({
      cli: pi.cli,
      personalAuthJson: null,
      say: () => {},
      parent,
    });
    expect(result).toEqual({ kind: "grant", secret: login });
    expect(pi.seen.args()).toBe("auth login openai-codex --no-browser");
    expect(path.dirname(pi.seen.dir())).toBe(parent);
    // The shell's own API key never reaches the sign-in.
    expect(pi.seen.key()).toBe("unset");
    expect(fs.readdirSync(parent)).toEqual([]);
  });

  it("refuses the login this machine's pi already holds, and still deletes the directory", async () => {
    const parent = tempDir("mend-home-");
    const mine = JSON.stringify({
      "openai-codex": entry("rt-shared"),
      anthropic: { type: "api_key", key: "k" },
    });
    const pi = fakePi(JSON.stringify({ "openai-codex": entry("rt-shared") }));
    const result = await agentAuthGrant({
      cli: pi.cli,
      personalAuthJson: mine,
      say: () => {},
      parent,
    });
    expect(result).toEqual({ kind: "failed", reason: "same-as-mine" });
    expect(fs.readdirSync(parent)).toEqual([]);
  });

  it("refuses a sign-in that wrote no ChatGPT login, or did not finish", async () => {
    const parent = tempDir("mend-home-");
    // An API key saved under the ChatGPT entry's name has nothing to refresh.
    const key = fakePi(JSON.stringify({ "openai-codex": { type: "api_key", key: "sk-1" } }));
    expect(
      await agentAuthGrant({ cli: key.cli, personalAuthJson: null, say: () => {}, parent }),
    ).toEqual({ kind: "failed", reason: "no-login" });
    const failed = fakePi(null);
    expect(
      await agentAuthGrant({ cli: failed.cli, personalAuthJson: null, say: () => {}, parent }),
    ).toEqual({ kind: "failed", reason: "not-completed" });
    expect(fs.readdirSync(parent)).toEqual([]);
  });

  it("says pi is missing when it cannot be started", async () => {
    const parent = tempDir("mend-home-");
    const result = await agentAuthGrant({
      cli: piCli({ PATH: process.env["PATH"], MEND_PI_BIN: path.join(parent, "no-such-pi") }),
      personalAuthJson: null,
      say: () => {},
      parent,
    });
    expect(result).toEqual({ kind: "failed", reason: "not-started" });
  });

  it.runIf(process.platform === "linux")(
    "with no terminal, gives pi one, reports its output, and stops it at the deadline",
    async () => {
      const parent = tempDir("mend-home-");
      const login = JSON.stringify({ "openai-codex": entry("rt-mend") });
      // pi signs in only on a terminal, on stdin and stdout both.
      const pi = fakePi(
        login,
        `[ -t 0 ] && [ -t 1 ] || exit 3
printf '%s\\n' 'Open https://auth.openai.com/codex/device and enter code: ABCD-12345'`,
      );
      const seen: Array<string> = [];
      const granted = await agentAuthGrantUnattended({
        cli: pi.cli,
        personalAuthJson: null,
        parent,
        timeoutMs: 10_000,
        platform: process.platform,
        onProgress: (text) => seen.push(text),
      });
      expect(granted).toEqual({ kind: "grant", secret: login });
      expect(seen.join("")).toContain("enter code: ABCD-12345");
      const slow = fakePi(login, "sleep 30");
      expect(
        await agentAuthGrantUnattended({
          cli: slow.cli,
          personalAuthJson: null,
          parent,
          timeoutMs: 300,
          platform: process.platform,
          onProgress: () => {},
        }),
      ).toEqual({ kind: "failed", reason: "timeout" });
      expect(fs.readdirSync(parent)).toEqual([]);
    },
  );

  it("reads this machine's pi login from $PI_CODING_AGENT_DIR, or ~/.pi/agent", () => {
    expect(personalPiAuthPath({ PI_CODING_AGENT_DIR: "/tmp/agent" })).toBe("/tmp/agent/auth.json");
    expect(personalPiAuthPath({})).toBe(path.join(os.homedir(), ".pi", "agent", "auth.json"));
  });
});
