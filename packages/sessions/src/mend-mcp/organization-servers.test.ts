import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import type { OrganizationSentryForProject } from "@mend/db";
import { afterEach, describe, expect, it } from "vitest";

import { sentryMcpServer, sentryProjectsNote } from "./organization-servers.ts";
import { piMcpJsonWith, planPersonalMcp } from "./personal.ts";

const TOKEN = "sntryu_delivery_canary_0123456789";
const CONNECTION: OrganizationSentryForProject = {
  url: "https://sentry.acme.example",
  organizationSlug: "acme",
  sealedToken: "sealed",
  scopes: ["org:read", "project:read", "event:write"],
  allowAgentWrites: false,
  projectSlugs: ["checkout-api", "checkout-web"],
  environment: "production",
};
const PACKAGE = /^@sentry\/mcp-server@\d+\.\d+\.\d+$/;

const scratch: Array<string> = [];
afterEach(() => {
  for (const dir of scratch.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

/**
 * Start the server as a harness would, in a workspace with only `runtimes` on its PATH. `npx` and
 * `bun` say how they were called instead of fetching anything.
 */
const start = (
  runtimes: { readonly node?: string; readonly npx?: boolean; readonly bun?: boolean },
  connection: OrganizationSentryForProject = CONNECTION,
  mirror: {
    readonly url: string;
    readonly answers: boolean;
    readonly registry?: string;
  } | null = null,
) => {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), "sentry-mcp-bin-"));
  const worktree = fs.mkdtempSync(path.join(os.tmpdir(), "sentry-mcp-worktree-"));
  scratch.push(bin, worktree);
  const command = (name: string, script: string) =>
    fs.writeFileSync(path.join(bin, name), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
  const tell =
    `printf '%s\\n' "$(basename "$0")" "$@" "registry=$npm_config_registry" ` +
    `"token=$SENTRY_AUTH_TOKEN" "host=$SENTRY_HOST" "telemetry=$SENTRY_CLI_NO_TELEMETRY" "cwd=$PWD"`;
  for (const tool of ["mktemp", "basename", "printf"]) {
    const found = spawnSync("sh", ["-c", `command -v ${tool}`], { encoding: "utf8" }).stdout.trim();
    if (found.startsWith("/")) fs.symlinkSync(found, path.join(bin, tool));
  }
  if (runtimes.node !== undefined) {
    // The version check runs in the real Node, told it is another version; the mirror's ping
    // answers as the case says.
    command(
      "node",
      `case "$2" in *versions.node*) exec "${process.execPath}" -e "Object.defineProperty(process.versions,'node',{value:'${runtimes.node}'});$2" ;; ` +
        `*) exit ${mirror?.answers === true ? 0 : 1} ;; esac`,
    );
  }
  if (runtimes.npx === true) {
    command("npx", tell);
    command("npm", `echo ${mirror?.registry ?? "https://registry.npmjs.org/"}`);
  }
  if (runtimes.bun === true) command("bun", tell);
  const server = sentryMcpServer(connection, TOKEN, mirror?.url ?? null);
  if (server.transport._tag !== "stdio") throw new Error("not a stdio server");
  const result = spawnSync(server.transport.command, server.transport.args, {
    encoding: "utf8",
    cwd: worktree,
    env: { PATH: bin, ...server.secrets },
  });
  return { ...result, lines: result.stdout.trim().split("\n"), worktree };
};

describe("the sentry MCP server's start", () => {
  it("runs one exact version with npx on Node 22.15 or later, outside the worktree", () => {
    for (const node of ["22.15.0", "24.0.0"]) {
      const { status, lines, worktree } = start({ node, npx: true, bun: true });
      expect(status).toBe(0);
      expect(lines.slice(0, 2)).toEqual(["npx", "-y"]);
      expect(lines[2]).toMatch(PACKAGE);
      expect(lines.slice(3, 7)).toEqual(["mcp", "--skills", "inspect", "acme/"]);
      expect(lines).toContain(`token=${TOKEN}`);
      expect(lines).toContain("host=https://sentry.acme.example");
      expect(lines).toContain("telemetry=1");
      expect(lines).not.toContain(`cwd=${worktree}`);
    }
  });

  it("runs the same version with bun where Node is too old or npx is missing", () => {
    for (const runtimes of [
      { node: "18.19.1", npx: true, bun: true },
      { node: "22.14.0", npx: true, bun: true },
      { node: "24.0.0", bun: true },
      { bun: true },
    ]) {
      const { lines } = start(runtimes);
      expect(lines.slice(0, 3)).toEqual(["bun", "x", "--bun"]);
      expect(lines[3]).toMatch(PACKAGE);
      expect(lines.slice(4, 8)).toEqual(["mcp", "--skills", "inspect", "acme/"]);
    }
  });

  it("says what the image lacks when neither can run it", () => {
    const { status, stdout, stderr } = start({ node: "18.19.1", npx: true });
    expect(status).toBe(1);
    expect(stdout).toBe("");
    expect(stderr).toContain("needs Node.js 22.15 or later, or bun");
    expect(stderr).not.toContain(TOKEN);
  });

  it("takes Mend's npm mirror when it answers and no other registry is set", () => {
    const url = "http://npm-mirror:4873/";
    const runtimes = { node: "24.0.0", npx: true };
    const registry = (mirror: Parameters<typeof start>[2]) =>
      start(runtimes, CONNECTION, mirror).lines.find((line) => line.startsWith("registry="));
    expect(registry({ url, answers: true })).toBe(`registry=${url}`);
    expect(registry({ url, answers: false })).toBe("registry=");
    expect(registry({ url, answers: true, registry: "https://npm.acme.example/" })).toBe(
      "registry=",
    );
  });

  it("gets the tools that change issues only with the owner's yes and a token that can", () => {
    const skills = (change: Partial<OrganizationSentryForProject>) =>
      start({ node: "24.0.0", npx: true }, { ...CONNECTION, ...change }).lines[5];
    expect(skills({ allowAgentWrites: true })).toBe("inspect,triage");
    expect(skills({ allowAgentWrites: false })).toBe("inspect");
    expect(skills({ allowAgentWrites: true, scopes: ["org:read", "event:read"] })).toBe("inspect");
  });
});

describe("the sentry MCP server in each harness", () => {
  it("is in every harness's servers with the token in a file, never on a command line", () => {
    const server = sentryMcpServer(CONNECTION, TOKEN, null);
    for (const harness of ["claude", "codex", "antigravity"]) {
      const plan = planPersonalMcp({ harness, dir: "/run/mend/mcp", servers: [server] });
      expect(plan.skipped).toEqual([]);
      expect(plan.flags.join(" ")).not.toContain(TOKEN);
      expect(plan.files.map((file) => file.content).join("\n")).toContain(TOKEN);
    }
    expect(JSON.parse(piMcpJsonWith(null, [server]) ?? "{}")).toMatchObject({
      mcpServers: { sentry: { command: "/bin/sh", env: { SENTRY_AUTH_TOKEN: TOKEN } } },
    });
  });
});

describe("sentryProjectsNote", () => {
  it("names the project's own Sentry projects, and says nothing when it has none", () => {
    const note = sentryProjectsNote(CONNECTION);
    expect(note).toContain("`checkout-api`, `checkout-web`");
    expect(note).toContain("`production`");
    expect(sentryProjectsNote({ ...CONNECTION, environment: null })).not.toContain("environment");
    expect(sentryProjectsNote({ ...CONNECTION, projectSlugs: [] })).toBe("");
    expect(sentryProjectsNote(null)).toBe("");
  });
});
