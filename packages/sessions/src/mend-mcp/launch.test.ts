import { describe, expect, it } from "vitest";

import { conversationArgv } from "../conversation-home.ts";
import { MEND_HELPER_PATH, MEND_PI_MCP_EXTENSION_PATH } from "../session-socket.ts";
import { ANTIGRAVITY_MEND_DELIVERED_KEY, mendMcpFlags, withMendMcp } from "./launch.ts";

const NONE = PersonalMcp.none("no servers");

describe("withMendMcp", () => {
  it("gives Claude the helper as an inline stdio server, attached to its flag so the prompt stays the prompt", () => {
    const argv = withMendMcp(
      ["claude", "--model", "opus", "fix the build", "--settings", "{}"],
      NONE,
    );
    expect(argv).toEqual([
      "claude",
      ...mendMcpFlags("claude"),
      "--model",
      "opus",
      "fix the build",
      "--settings",
      "{}",
    ]);
    const [flag] = mendMcpFlags("claude");
    expect(flag?.startsWith("--mcp-config=")).toBe(true);
    expect(JSON.parse(flag?.slice("--mcp-config=".length) ?? "")).toEqual({
      mcpServers: { mend: { type: "stdio", command: MEND_HELPER_PATH, args: ["mcp"] } },
    });
    expect(argv.join(" ")).not.toContain("--strict-mcp-config");
  });

  it("gives Codex root overrides naming the helper and the channel's variables", () => {
    expect(withMendMcp(["codex", "app-server"], NONE)).toEqual([
      "codex",
      "-c",
      'mcp_servers.mend.command="/run/mend/bin/mend"',
      "-c",
      'mcp_servers.mend.args=["mcp"]',
      "-c",
      'mcp_servers.mend.env_vars=["MEND_SESSION_ENDPOINT","MEND_SESSION_SOCKET","MEND_SESSION_ID","MEND_SESSION_TOKEN","MEND_SESSION_TOKEN_FILE","MEND_AGENT_PROCESS_ID"]',
      "-c",
      "mcp_servers.mend.tool_timeout_sec=86400",
      "app-server",
    ]);
  });

  it("adds the server however a prompt or a partial override reads", () => {
    expect(withMendMcp(["claude", "mcp_servers.mend.command=foo"], NONE)).toEqual([
      "claude",
      ...mendMcpFlags("claude"),
      "mcp_servers.mend.command=foo",
    ]);
    const prompt = `use ${mendMcpFlags("claude")[0] ?? ""} for this`;
    expect(withMendMcp(["claude", prompt], NONE)).toEqual([
      "claude",
      ...mendMcpFlags("claude"),
      prompt,
    ]);
    const partial = ["codex", "-c", 'mcp_servers.mend.command="/run/mend/bin/mend"', "exec"];
    expect(withMendMcp(partial, NONE)).toEqual([
      "codex",
      ...mendMcpFlags("codex"),
      ...partial.slice(1),
    ]);
    expect(withMendMcp(["codex", mendMcpFlags("claude")[0] ?? ""], NONE)).toEqual([
      "codex",
      ...mendMcpFlags("codex"),
      mendMcpFlags("claude")[0],
    ]);
  });

  it("lets every Claude launch call the screen tools without asking, beside its own --settings", () => {
    const allowed =
      "--allowedTools=mcp__mend__screen_look,mcp__mend__screen_act,mcp__mend__proof_screenshot,mcp__mend__proof_video_start,mcp__mend__proof_video_stop,mcp__mend__proof_run_log,mcp__mend__proof_missing,mcp__mend__feature_map_save,mcp__mend__feature_map_set_architecture,mcp__mend__feature_map_finish,mcp__mend__feature_map_reading,mcp__mend__feature_map_ask,mcp__mend__feature_map_propose_outline,mcp__mend__feature_map_set_api,mcp__mend__feature_map_set_queries,mcp__mend__executor_skills,mcp__mend__executor_search,mcp__mend__executor_describe,mcp__mend__executor_call,mcp__mend__executor_execute,mcp__mend__executor_resume";
    const settings = JSON.stringify({ permissions: { allow: ["Bash(git status)"] } });
    expect(withMendMcp(["claude", "-p", "--settings", settings], NONE)).toEqual([
      "claude",
      ...mendMcpFlags("claude"),
      "-p",
      "--settings",
      settings,
    ]);
    expect(mendMcpFlags("claude")).toContain(allowed);
    for (const terminal of [false, true]) {
      const argv = conversationArgv({
        harness: "claude",
        argv: ["claude", "fix the build"],
        resumePath: null,
        terminal,
        login: undefined,
        mcp: NONE,
      });
      expect(argv.filter((arg) => arg === allowed)).toHaveLength(1);
      expect(argv).toContain("--settings");
    }
    const [config] = mendMcpFlags("claude");
    const before = ["claude", config ?? "", "-p"];
    expect(withMendMcp(before, NONE)).toEqual(["claude", allowed, config, "-p"]);
    expect(withMendMcp(["codex", "app-server"], NONE).join(" ")).not.toContain("allowedTools");
  });

  it("is idempotent, and leaves every other command as it is", () => {
    for (const argv of [
      ["claude", "-p"],
      ["codex", "resume", "abc"],
      ["opencode", "run", "fix it"],
      ["env", 'OPENCODE_PERMISSION={"*":"ask"}', "opencode", "--model", "mine/model"],
      ["pi", "--approve"],
      ["agy", "--model", "gemini-4-neon"],
    ]) {
      expect(withMendMcp(withMendMcp(argv, NONE), NONE)).toEqual(withMendMcp(argv, NONE));
    }
    for (const argv of [
      ["bash", "-l"],
      ["env", "NOTE=opencode", "node", "--version"],
      ["env", "NOTE=opencode"],
      [],
    ]) {
      expect(withMendMcp(argv, NONE)).toEqual(argv);
    }
  });

  it("gives pi a session-only extension beside the person's extensions", () => {
    expect(withMendMcp(["pi", "--extension", "mine.ts", "--approve"], NONE)).toEqual([
      "pi",
      "--extension",
      MEND_PI_MCP_EXTENSION_PATH,
      "--extension",
      "mine.ts",
      "--approve",
    ]);
  });

  it.each(["allow", "ask"])(
    "adds OpenCode's MCP overlay after its %s permission and inline environment assignments",
    (permission) => {
      const config = {
        model: "mine/model",
        mcp: { mine: { type: "remote", url: "https://example.test/mcp" } },
      };
      const prefix = [
        "env",
        `OPENCODE_PERMISSION=${JSON.stringify({ "*": permission })}`,
        `OPENCODE_CONFIG_CONTENT=${JSON.stringify(config)}`,
      ];
      const argv = withMendMcp([...prefix, "opencode", "--model", "mine/model"], NONE);
      expect(argv.slice(0, prefix.length)).toEqual(prefix);
      const [, , script] = argv.slice(prefix.length);
      if (script === undefined) throw new Error("missing OpenCode launch");
      const result = spawnSync(
        "env",
        [
          ...prefix.slice(1),
          "sh",
          "-c",
          script,
          "mend-opencode",
          process.execPath,
          "-e",
          "process.stdout.write(JSON.stringify({ config: JSON.parse(process.env.OPENCODE_CONFIG_CONTENT), permission: JSON.parse(process.env.OPENCODE_PERMISSION) }))",
        ],
        { encoding: "utf8", env: { PATH: process.env.PATH } },
      );
      expect(result.status, result.stderr).toBe(0);
      expect(JSON.parse(result.stdout)).toEqual({
        config: {
          ...config,
          mcp: {
            ...config.mcp,
            mend: {
              type: "local",
              command: [MEND_HELPER_PATH, "mcp"],
              enabled: true,
              timeout: 86_400_000,
            },
          },
        },
        permission: { "*": permission },
      });
    },
  );

  it("merges OpenCode's inline config while preserving the person's servers and settings", () => {
    const [, , script] = withMendMcp(["opencode"], NONE);
    if (script === undefined) throw new Error("missing OpenCode launch");
    const config = {
      model: "theirs/model",
      mcp: { theirs: { type: "remote", url: "https://example.test/mcp" } },
    };
    const result = spawnSync(
      "sh",
      [
        "-c",
        script,
        "mend-opencode",
        process.execPath,
        "-e",
        "process.stdout.write(process.env.OPENCODE_CONFIG_CONTENT)",
      ],
      {
        encoding: "utf8",
        env: { PATH: process.env.PATH, OPENCODE_CONFIG_CONTENT: JSON.stringify(config) },
      },
    );
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({
      ...config,
      mcp: {
        ...config.mcp,
        mend: {
          type: "local",
          command: [MEND_HELPER_PATH, "mcp"],
          enabled: true,
          timeout: 86_400_000,
        },
      },
    });
    const refused = spawnSync("sh", ["-c", script, "mend-opencode", "echo", "started"], {
      encoding: "utf8",
      env: { PATH: process.env.PATH, OPENCODE_CONFIG_CONTENT: "not-json" },
    });
    expect(refused.status).toBe(1);
    expect(refused.stdout).not.toContain("started");
    expect(refused.stderr).toContain("not starting OpenCode");
  });

  it("merges Mend's stdio server into Antigravity's ~/.gemini/config/mcp_config.json while preserving existing servers", () => {
    const [, , script] = withMendMcp(["agy", "--model", "gemini-4-neon"], NONE);
    if (script === undefined) throw new Error("missing Antigravity launch");
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "mend-agy-mcp-"));
    try {
      const cfgDir = path.join(home, ".gemini", "config");
      const cfgFile = path.join(cfgDir, "mcp_config.json");
      fs.mkdirSync(cfgDir, { recursive: true });
      fs.writeFileSync(
        cfgFile,
        JSON.stringify({ mcpServers: { theirs: { command: "npx", args: ["-y", "demo"] } } }),
      );
      const result = spawnSync("sh", ["-c", script, "mend-antigravity", "", "echo", "started"], {
        encoding: "utf8",
        env: { PATH: process.env.PATH, HOME: home },
      });
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout.trim()).toBe("started");
      expect(JSON.parse(fs.readFileSync(cfgFile, "utf8"))).toEqual({
        mcpServers: {
          theirs: { command: "npx", args: ["-y", "demo"] },
          mend: { command: MEND_HELPER_PATH, args: ["mcp"] },
        },
      });
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it("hands Antigravity the person's servers by their file, and takes back the ones gone since", () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "mend-agy-personal-"));
    try {
      const cfgFile = path.join(home, ".gemini", "config", "mcp_config.json");
      fs.mkdirSync(path.dirname(cfgFile), { recursive: true });
      const theirs = { command: "npx", args: ["-y", "demo"] };
      fs.writeFileSync(cfgFile, JSON.stringify({ mcpServers: { theirs }, other: 1 }));
      const own = path.join(home, ".mend", "mcp", "antigravity.json");
      fs.mkdirSync(path.dirname(own), { recursive: true });
      const linear = {
        serverUrl: "https://mcp.linear.app/mcp",
        headers: { Authorization: "Bearer lin" },
      };
      fs.writeFileSync(own, JSON.stringify({ mcpServers: { linear, mend: { command: "x" } } }));
      const delivered: PersonalMcp = {
        _tag: "Delivered",
        harness: "antigravity",
        flags: [own],
        signIns: null,
      };
      const run = (personal: PersonalMcp) => {
        const argv = withMendMcp(["agy", "acp", "--stdio"], personal);
        // No value rides argv: only the file's path.
        expect(argv.join(" ")).not.toContain("Bearer lin");
        const [command = "", ...args] = argv.map((arg) => (arg === "agy" ? "echo" : arg));
        const result = spawnSync(command, args, {
          encoding: "utf8",
          env: { PATH: process.env.PATH, HOME: home },
        });
        expect(result.status, result.stderr).toBe(0);
        expect(result.stdout.trim()).toBe("acp --stdio");
        return JSON.parse(fs.readFileSync(cfgFile, "utf8"));
      };
      const mend = { command: MEND_HELPER_PATH, args: ["mcp"] };
      expect(run(delivered)).toEqual({
        other: 1,
        mcpServers: { theirs, linear, mend },
        [ANTIGRAVITY_MEND_DELIVERED_KEY]: ["linear"],
      });
      expect(fs.statSync(cfgFile).mode & 0o777).toBe(0o600);
      // Delivered again, nothing doubles; a launch that carries none takes them back out.
      expect(run(delivered).mcpServers).toEqual({ theirs, linear, mend });
      expect(run(PersonalMcp.none("no servers"))).toEqual({
        other: 1,
        mcpServers: { theirs, mend },
      });
      // Another harness's delivery never reaches agy.
      expect(run({ ...delivered, harness: "claude" })).toEqual({
        other: 1,
        mcpServers: { theirs, mend },
      });
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { PersonalMcp } from "./personal.ts";
