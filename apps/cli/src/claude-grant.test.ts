import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { keychainService, readGrant } from "./claude-grant.ts";

const scratch: Array<string> = [];
const tempDir = (): string => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mend-grant-"));
  scratch.push(dir);
  return dir;
};

afterEach(() => {
  for (const dir of scratch.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("the grant an older Mend kept", () => {
  /**
   * Decompiled from Claude Code 2.1.275 and unverified on a Mac, so the shape is pinned here: the
   * item name must depend on the directory, or Mend would read the person's grant.
   */
  it("names a Keychain item per config directory", () => {
    const dir = "/home/x/.config/mend/claude-grant";
    const expected = createHash("sha256").update(dir).digest("hex").slice(0, 8);
    expect(keychainService(dir)).toBe(`Claude Code-credentials-${expected}`);
    expect(keychainService(dir)).not.toBe(keychainService("/home/x/.claude"));
  });
});

describe("reading the grant a login wrote", () => {
  it("prefers the file", () => {
    const dir = tempDir();
    fs.writeFileSync(path.join(dir, ".credentials.json"), '{"claudeAiOauth":{}}\n');
    const read = readGrant(dir, "linux");
    expect(read.kind).toBe("file");
    expect(read.kind === "file" ? read.secret : "").toBe('{"claudeAiOauth":{}}');
  });

  it("says where it looked when there is nothing to read", () => {
    const dir = tempDir();
    const onLinux = readGrant(dir, "linux");
    expect(onLinux).toEqual({
      kind: "missing",
      triedPath: path.join(dir, ".credentials.json"),
      triedService: null,
    });
    // On a Mac the Keychain is the second place, so a failure names the item too.
    const onMac = readGrant(dir, "darwin");
    expect(onMac.kind).toBe("missing");
    expect(onMac.kind === "missing" ? onMac.triedService : null).toBe(keychainService(dir));
  });

  it("treats an empty file as nothing, so a half-written login is not sent", () => {
    const dir = tempDir();
    fs.writeFileSync(path.join(dir, ".credentials.json"), "   \n");
    expect(readGrant(dir, "linux").kind).toBe("missing");
  });
});
