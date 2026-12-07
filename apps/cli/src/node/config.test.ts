import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { Effect, Redacted, Result } from "effect";
import { afterEach, describe, expect, it } from "vitest";

import { readNodeConfig, redactNodeSecret, removeNodeConfig, writeNodeConfig } from "./config.ts";

const tempDirs: Array<string> = [];

const makeTempDir = (): string => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mend-node-cfg-"));
  tempDirs.push(dir);
  return dir;
};

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("mend node credential config store", () => {
  it("writes mode 0600 inside a 0700 directory and keeps nodeToken Redacted in memory", async () => {
    const root = makeTempDir();
    const configDir = path.join(root, "private-mend");
    const filePath = path.join(configDir, "node.json");
    const secret = "node_tok_super_secret_0123456789";

    await Effect.runPromise(
      writeNodeConfig(filePath, {
        version: 1,
        serverUrl: "https://mend.example.com/",
        nodeId: "node_123",
        nodeName: "workstation",
        organizationId: "org_1",
        nodeToken: Redacted.make(secret),
      }),
    );

    const dirMode = fs.statSync(configDir).mode & 0o777;
    const fileMode = fs.statSync(filePath).mode & 0o777;
    expect(dirMode).toBe(0o700);
    expect(fileMode).toBe(0o600);

    const loaded = await Effect.runPromise(readNodeConfig(filePath));
    expect(loaded.serverUrl).toBe("https://mend.example.com");
    expect(loaded.nodeId).toBe("node_123");
    expect(loaded.nodeName).toBe("workstation");
    expect(JSON.stringify(loaded.nodeToken)).not.toContain(secret);
    expect(Redacted.value(loaded.nodeToken)).toBe(secret);

    const removed = await Effect.runPromise(removeNodeConfig(filePath));
    expect(removed).toBe(true);
    expect(fs.existsSync(filePath)).toBe(false);
  });

  it("refuses symlink targets fail-closed on read, write, and remove", async () => {
    const root = makeTempDir();
    const realFile = path.join(root, "real.json");
    fs.writeFileSync(realFile, "{}", "utf8");
    const symlinkPath = path.join(root, "node.json");
    fs.symlinkSync(realFile, symlinkPath);

    const writeRes = await Effect.runPromise(
      Effect.result(
        writeNodeConfig(symlinkPath, {
          version: 1,
          serverUrl: "https://mend.example.com",
          nodeId: "node_1",
          nodeName: "box",
          organizationId: null,
          nodeToken: Redacted.make("secret-token-value"),
        }),
      ),
    );
    expect(Result.isFailure(writeRes)).toBe(true);
    if (Result.isFailure(writeRes)) expect(writeRes.failure.reason).toBe("symlink");

    const readRes = await Effect.runPromise(Effect.result(readNodeConfig(symlinkPath)));
    expect(Result.isFailure(readRes)).toBe(true);
    if (Result.isFailure(readRes)) expect(readRes.failure.reason).toBe("symlink");

    const rmRes = await Effect.runPromise(Effect.result(removeNodeConfig(symlinkPath)));
    expect(Result.isFailure(rmRes)).toBe(true);
    if (Result.isFailure(rmRes)) expect(rmRes.failure.reason).toBe("symlink");
  });

  it("scrubs bearer headers and known secret strings", () => {
    const scrubbed = redactNodeSecret(
      "failed Authorization: Bearer tok_abc123 while using my_secret_code_99",
      "my_secret_code_99",
    );
    expect(scrubbed).not.toContain("tok_abc123");
    expect(scrubbed).not.toContain("my_secret_code_99");
  });
});
