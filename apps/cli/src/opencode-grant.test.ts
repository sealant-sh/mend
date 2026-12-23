import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { agentAuthGrant } from "./agent-auth-grant.ts";
import { opencodeCli, personalOpencodeAuthPath } from "./opencode-grant.ts";

const made: Array<string> = [];
afterEach(() => {
  for (const dir of made.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

const tempDir = (prefix: string): string => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  made.push(dir);
  return dir;
};

describe("mend connect opencode: opencode's own ChatGPT login", () => {
  it("signs opencode in with a throwaway HOME and data directory, and keeps no copy", async () => {
    const parent = tempDir("mend-home-");
    const stub = tempDir("fake-opencode-");
    const bin = path.join(stub, "opencode");
    const login = JSON.stringify({
      openai: { type: "oauth", access: "a", refresh: "rt-mend", expires: 1, accountId: "x" },
    });
    fs.writeFileSync(
      bin,
      `#!/bin/sh
printf '%s\\n' "$HOME" "$XDG_DATA_HOME" > '${stub}/env'
for a in "$@"; do printf '%s\\n' "$a"; done > '${stub}/args'
mkdir -p "$XDG_DATA_HOME/opencode"
printf '%s' '${login}' > "$XDG_DATA_HOME/opencode/auth.json"
`,
      { mode: 0o755 },
    );
    const result = await agentAuthGrant({
      cli: opencodeCli({ PATH: process.env["PATH"], MEND_OPENCODE_BIN: bin, HOME: os.homedir() }),
      personalAuthJson: null,
      say: () => {},
      parent,
    });
    expect(result).toEqual({ kind: "grant", secret: login });
    const [home, data] = fs.readFileSync(path.join(stub, "env"), "utf8").trim().split("\n");
    // Nothing opencode writes reaches the person's own home.
    expect(path.dirname(home ?? "")).toBe(parent);
    expect(data).toBe(path.join(home ?? "", "data"));
    expect(fs.readFileSync(path.join(stub, "args"), "utf8").trim().split("\n")).toEqual([
      "auth",
      "login",
      "--provider",
      "openai",
      "--method",
      "ChatGPT Pro/Plus (headless)",
    ]);
    expect(fs.readdirSync(parent)).toEqual([]);
  });

  it("reads this machine's opencode login under $XDG_DATA_HOME, or ~/.local/share", () => {
    expect(personalOpencodeAuthPath({ XDG_DATA_HOME: "/tmp/data" })).toBe(
      "/tmp/data/opencode/auth.json",
    );
    expect(personalOpencodeAuthPath({})).toBe(
      path.join(os.homedir(), ".local", "share", "opencode", "auth.json"),
    );
  });
});
