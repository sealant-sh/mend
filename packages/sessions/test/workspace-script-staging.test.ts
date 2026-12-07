import { execFileSync, spawn } from "node:child_process";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";

import { GIT_SSH_SHIM_SCRIPT } from "@mend/sessions";
import { afterEach, describe, expect, it } from "vitest";

import { GIT_CREDENTIAL_HELPER_SCRIPT } from "../src/git-credential.ts";
import { CHROMIUM_WRAPPER_SCRIPT } from "../src/screen/chromium.ts";
import { SESSION_HELPER_SCRIPT, workspaceScriptStaging } from "../src/session-socket.ts";

const roots: string[] = [];
const freshDirectory = (prefix: string) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  roots.push(root);
  return root;
};
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});
/** The staging command with its scripts' home in a directory of the test's own. */
const staging = (dir: string, options: { readonly gitCredentialHelper?: boolean } = {}) =>
  workspaceScriptStaging(dir, { ...options, home: path.join(path.dirname(dir), "lib", "bin") });

/**
 * A captured workspace mounts nothing, so the helper and the git shim are written from inside it.
 * The command is run for real under `sh`, as `sealant.exec` runs it in the workspace.
 */
describe("workspaceScriptStaging", () => {
  it("writes the helper, the shim and the browser wrapper, byte for byte and executable, into <dir>/bin", () => {
    // A quote and a space in the path: the directory is the one argument that is not base64.
    const dir = path.join(freshDirectory("mend-staging-"), "it's here");
    execFileSync("sh", ["-c", staging(dir)]);
    for (const [name, script] of [
      ["mend", SESSION_HELPER_SCRIPT],
      ["mend-git-ssh", GIT_SSH_SHIM_SCRIPT],
      ["chromium", CHROMIUM_WRAPPER_SCRIPT],
    ] as const) {
      const file = path.join(dir, "bin", name);
      expect(fs.readFileSync(file, "utf8")).toBe(script);
      expect(fs.statSync(file).mode & 0o111).toBe(0o111);
    }
  });

  it("stages a helper whose mend mcp answers the harness over stdio, here that no channel is reachable", () => {
    const dir = path.join(freshDirectory("mend-staging-"), "run");
    execFileSync("sh", ["-c", staging(dir)]);
    const stdout = execFileSync(path.join(dir, "bin", "mend"), ["mcp"], {
      env: { PATH: process.env["PATH"] ?? "" },
      input: `${JSON.stringify({ jsonrpc: "2.0", id: 7, method: "initialize", params: {} })}\n`,
      stdio: ["pipe", "pipe", "pipe"],
    }).toString("utf8");
    expect(JSON.parse(stdout)).toEqual({
      jsonrpc: "2.0",
      id: 7,
      error: { code: -32000, message: expect.stringContaining("no session channel") },
    });
  });

  it("restages over an older helper in place, whole and executable", () => {
    const dir = path.join(freshDirectory("mend-staging-"), "run");
    execFileSync("sh", ["-c", staging(dir, { gitCredentialHelper: true })]);
    fs.writeFileSync(path.join(dir, "bin", "mend"), "#!/usr/bin/env node\n// an older helper\n");
    execFileSync("sh", ["-c", staging(dir, { gitCredentialHelper: true })]);
    expect(fs.readFileSync(path.join(dir, "bin", "mend"), "utf8")).toBe(SESSION_HELPER_SCRIPT);
    expect(fs.readFileSync(path.join(dir, "bin", "mend-git-credential"), "utf8")).toBe(
      GIT_CREDENTIAL_HELPER_SCRIPT,
    );
    expect(fs.statSync(path.join(dir, "bin", "mend")).mode & 0o111).toBe(0o111);
    expect(fs.readdirSync(path.join(dir, "bin")).toSorted()).toEqual([
      "chromium",
      "mend",
      "mend-git-credential",
      "mend-git-ssh",
      "mend-pi-mcp.mjs",
    ]);
  });

  it("writes the scripts outside <dir>, which may be noexec, and links <dir>/bin to them", () => {
    const dir = path.join(freshDirectory("mend-staging-"), "run");
    const home = path.join(path.dirname(dir), "lib", "bin");
    execFileSync("sh", ["-c", staging(dir)]);
    expect(fs.readlinkSync(path.join(dir, "bin"))).toBe(home);
    expect(fs.readFileSync(path.join(home, "mend"), "utf8")).toBe(SESSION_HELPER_SCRIPT);
    // A second staging, as a relaunch in the same workspace runs it, keeps the link.
    execFileSync("sh", ["-c", staging(dir)]);
    expect(fs.readlinkSync(path.join(dir, "bin"))).toBe(home);
  });

  it("writes in place into a <dir>/bin directory an older Mend staged", () => {
    const dir = path.join(freshDirectory("mend-staging-"), "run");
    fs.mkdirSync(path.join(dir, "bin"), { recursive: true });
    execFileSync("sh", ["-c", staging(dir)]);
    expect(fs.lstatSync(path.join(dir, "bin")).isDirectory()).toBe(true);
    expect(fs.readFileSync(path.join(dir, "bin", "mend"), "utf8")).toBe(SESSION_HELPER_SCRIPT);
  });

  it("stages a shim that runs: with no socket and no endpoint it refuses, naming itself", () => {
    const dir = path.join(freshDirectory("mend-staging-"), "run");
    execFileSync("sh", ["-c", staging(dir)]);
    const run = () =>
      execFileSync(path.join(dir, "bin", "mend-git-ssh"), [], {
        env: { PATH: process.env["PATH"] ?? "" },
        stdio: "pipe",
      });
    expect(run).toThrowError(/mend-git-ssh is git's transport/);
  });

  it("preserves MEND_SESSION_ENDPOINT path prefixes for both mend mcp and mend-git-ssh", async () => {
    const dir = path.join(freshDirectory("mend-staging-"), "run");
    execFileSync("sh", ["-c", staging(dir)]);

    const seenHttpPaths: Array<string> = [];
    const seenUpgradePaths: Array<string> = [];
    const server = http.createServer((req, res) => {
      seenHttpPaths.push(req.url ?? "");
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          result: { protocolVersion: "2025-03-26", serverInfo: { name: "test", version: "1.0" } },
        }),
      );
    });
    server.on("upgrade", (req, socket) => {
      seenUpgradePaths.push(req.url ?? "");
      socket.write(
        "HTTP/1.1 403 Forbidden\r\ncontent-type: text/plain\r\nx-mend-refusal: test-stop\r\ncontent-length: 9\r\n\r\ntest-stop",
      );
      socket.end();
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    if (addr === null || typeof addr === "string") throw new Error("server failed to bind");
    const endpoint = `http://127.0.0.1:${addr.port}/api/nodes/channel/`;

    try {
      const mcpOut = await new Promise<string>((resolve, reject) => {
        const child = spawn(path.join(dir, "bin", "mend"), ["mcp"], {
          env: {
            PATH: process.env["PATH"] ?? "",
            MEND_SESSION_ENDPOINT: endpoint,
            MEND_SESSION_ID: "sess_1",
            MEND_SESSION_TOKEN: "tok_1",
          },
          stdio: ["pipe", "pipe", "pipe"],
        });
        let out = "";
        child.stdout.on("data", (d: Buffer) => {
          out += d.toString("utf8");
        });
        child.on("error", reject);
        child.on("close", () => resolve(out));
        child.stdin.end(
          `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} })}\n`,
        );
      });
      expect(seenHttpPaths[0]).toBe("/api/nodes/channel/session/mcp");
      expect(JSON.parse(mcpOut.trim())).toMatchObject({
        jsonrpc: "2.0",
        id: 1,
        result: { protocolVersion: "2025-03-26" },
      });

      const gitErr = await new Promise<string>((resolve, reject) => {
        const child = spawn(
          path.join(dir, "bin", "mend-git-ssh"),
          ["git@github.com", "git-upload-pack 'owner/repo.git'"],
          {
            env: {
              PATH: process.env["PATH"] ?? "",
              MEND_SESSION_ENDPOINT: endpoint,
              MEND_SESSION_ID: "sess_1",
              MEND_SESSION_TOKEN: "tok_1",
            },
            stdio: ["pipe", "pipe", "pipe"],
          },
        );
        let err = "";
        child.stderr.on("data", (d: Buffer) => {
          err += d.toString("utf8");
        });
        child.on("error", reject);
        child.on("close", () => resolve(err));
        child.stdin.end();
      });
      expect(seenUpgradePaths[0]).toMatch(/^\/api\/nodes\/channel\/git\//);
      expect(gitErr).toContain("test-stop");
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
