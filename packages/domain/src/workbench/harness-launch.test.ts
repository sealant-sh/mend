import { describe, expect, it } from "vitest";

import {
  CONVERSATION_HARNESSES,
  MODE_SWITCH_HARNESSES,
  TERMINAL_HOOK_HARNESSES,
  HARNESS_MODEL_SEED,
  isHarnessSetupMessage,
  OPENCODE_DEFAULT_MODEL,
  ProtocolHarnessUnsupportedError,
  composeLaunchArgv,
  composeProtocolArgv,
  permissionFlagsIn,
  terminalPermissionMode,
  resumesOwnHarness,
  takesReviewFollowUp,
  withPermissionDefaults,
} from "./harness-launch.ts";

describe("composeLaunchArgv", () => {
  it("composes the bare harness when every field is absent", () => {
    expect(composeLaunchArgv("claude", {})).toEqual(["claude"]);
    expect(composeLaunchArgv("codex", {})).toEqual(["codex"]);
    expect(composeLaunchArgv("opencode", {})).toEqual(["opencode"]);
    expect(composeLaunchArgv("antigravity", {})).toEqual(["agy"]);
    expect(composeLaunchArgv("shell", {})).toEqual(["bash"]);
  });

  it("puts the prompt last, after every flag", () => {
    expect(
      composeLaunchArgv("claude", {
        prompt: "fix the auth test",
        model: "sonnet",
        effort: "high",
        permissionMode: "ask",
      }),
    ).toEqual([
      "claude",
      "--model",
      "sonnet",
      "--effort",
      "high",
      "--permission-mode",
      "auto",
      "fix the auth test",
    ]);
  });

  it("maps codex effort through -c verbatim (xhigh included — codex accepts it)", () => {
    expect(composeLaunchArgv("codex", { effort: "xhigh", prompt: "p" })).toEqual([
      "codex",
      "-c",
      "model_reasoning_effort=xhigh",
      "p",
    ]);
    expect(composeLaunchArgv("codex", { effort: "low" })).toEqual([
      "codex",
      "-c",
      "model_reasoning_effort=low",
    ]);
  });

  it("emits no permission flag for bypass so the engine injects its default", () => {
    // withPermissionDefaults keys on --permission-mode / --sandbox.
    expect(composeLaunchArgv("claude", { permissionMode: "bypass" })).toEqual(["claude"]);
    expect(composeLaunchArgv("codex", { permissionMode: "bypass" })).toEqual(["codex"]);
  });

  it("names the permission flag for ask, suppressing the engine bypass injection", () => {
    expect(composeLaunchArgv("claude", { permissionMode: "ask" })).toContain("--permission-mode");
    expect(composeLaunchArgv("codex", { permissionMode: "ask" })).toEqual([
      "codex",
      "--sandbox",
      "danger-full-access",
      "--ask-for-approval",
      "on-request",
    ]);
  });

  it("opens opencode's TUI on the prompt (`run` is one-shot), with its model", () => {
    expect(
      composeLaunchArgv("opencode", { prompt: "add tests", model: "openai/gpt-6.1-sol" }),
    ).toEqual(["opencode", "--model", "openai/gpt-6.1-sol", "--prompt", "add tests"]);
    // `ask` names opencode's permission itself, which keeps the engine's `allow` default off.
    expect(composeLaunchArgv("opencode", { permissionMode: "ask" })).toEqual([
      "env",
      'OPENCODE_PERMISSION={"*":"ask"}',
      "opencode",
    ]);
  });

  it("composes pi with its model, its thinking level, and the prompt last", () => {
    expect(
      composeLaunchArgv("pi", {
        prompt: "fix the flaky test",
        model: "openai-codex/gpt-6.1-sol",
        effort: "high",
      }),
    ).toEqual([
      "pi",
      "--model",
      "openai-codex/gpt-6.1-sol",
      "--thinking",
      "high",
      "fix the flaky test",
    ]);
    // pi stops at `max`; it asks nothing per tool call, so `ask` changes nothing.
    expect(composeLaunchArgv("pi", { effort: "ultra", permissionMode: "ask" })).toEqual([
      "pi",
      "--thinking",
      "max",
    ]);
  });

  it("composes antigravity with agy, model, effort, ask mode, and --prompt-interactive", () => {
    expect(
      composeLaunchArgv("antigravity", {
        prompt: "fix the flaky test",
        model: "gemini-4-neon",
        effort: "high",
        permissionMode: "ask",
      }),
    ).toEqual([
      "agy",
      "--model",
      "gemini-4-neon",
      "--effort",
      "high",
      "--mode",
      "auto",
      "--prompt-interactive",
      "fix the flaky test",
    ]);
    // bypass emits no flag so withPermissionDefaults injects --dangerously-skip-permissions.
    expect(composeLaunchArgv("antigravity", { permissionMode: "bypass", effort: "ultra" })).toEqual(
      ["agy", "--effort", "xhigh"],
    );
    expect(withPermissionDefaults("antigravity", ["agy", "--model", "gemini-4-neon"])).toEqual([
      "agy",
      "--dangerously-skip-permissions",
      "--model",
      "gemini-4-neon",
    ]);
    expect(terminalPermissionMode("antigravity", ["agy", "--mode", "auto"])).toBe("ask");
    expect(terminalPermissionMode("antigravity", ["agy", "--dangerously-skip-permissions"])).toBe(
      "bypass",
    );
  });

  it("maps fast speed to codex's priority service tier and ignores it on claude", () => {
    expect(composeLaunchArgv("codex", { speed: "fast", prompt: "p" })).toEqual([
      "codex",
      "-c",
      "service_tier=priority",
      "p",
    ]);
    expect(composeLaunchArgv("codex", { speed: "standard" })).toEqual(["codex"]);
    // claude has no launch-time fast flag; the field is ignored, not an error.
    expect(composeLaunchArgv("claude", { speed: "fast" })).toEqual(["claude"]);
  });

  it("passes max effort through on both harnesses", () => {
    expect(composeLaunchArgv("claude", { effort: "max" })).toEqual(["claude", "--effort", "max"]);
    expect(composeLaunchArgv("codex", { effort: "max" })).toEqual([
      "codex",
      "-c",
      "model_reasoning_effort=max",
    ]);
  });

  it("ignores prompt and knobs for shell", () => {
    expect(composeLaunchArgv("shell", { prompt: "ignored", effort: "high" })).toEqual(["bash"]);
  });

  it("treats whitespace-only prompt and model as absent", () => {
    expect(composeLaunchArgv("claude", { prompt: "  ", model: " " })).toEqual(["claude"]);
  });
});

describe("composeProtocolArgv", () => {
  it("keeps Codex model and effort off the app-server process argv", () => {
    expect(
      composeProtocolArgv("codex", {
        mode: "protocol",
        model: "gpt-test",
        effort: "high",
        permissionMode: "ask",
      }),
    ).toEqual(["codex", "app-server"]);
  });

  it("composes Claude stream-json resume flags and ask permissions", () => {
    expect(
      composeProtocolArgv(
        "claude",
        { mode: "protocol", model: "sonnet", effort: "high", permissionMode: "ask" },
        "11111111-1111-4111-8111-111111111111",
      ),
    ).toEqual([
      "claude",
      "--print",
      "--verbose",
      "--input-format",
      "stream-json",
      "--output-format",
      "stream-json",
      "--include-partial-messages",
      "--permission-prompt-tool",
      "stdio",
      "--resume",
      "11111111-1111-4111-8111-111111111111",
      "--model",
      "sonnet",
      "--effort",
      "high",
    ]);
  });

  it("rejects harnesses without a protocol shape", () => {
    expect(composeProtocolArgv("opencode", {})).toBeInstanceOf(ProtocolHarnessUnsupportedError);
  });

  it("starts agy's ACP server, whose permission is per turn and never the bypass flag", () => {
    const argv = composeProtocolArgv(
      "antigravity",
      { model: "gemini-4-neon", effort: "high", permissionMode: "bypass" },
      "conversation-1",
    );
    expect(argv).toEqual(["agy", "acp", "--stdio"]);
    if (argv instanceof ProtocolHarnessUnsupportedError) throw argv;
    // A skip-permissions agy would never ask in a later ask turn.
    expect(withPermissionDefaults("antigravity", argv)).toEqual(argv);
  });
});

describe("the seed and the composer's own clamp", () => {
  it("seeds claude by family alias, so a new model needs no new list", () => {
    expect((HARNESS_MODEL_SEED.claude ?? []).map((model) => model.id)).toEqual([
      "fable",
      "opus",
      "sonnet",
      "haiku",
    ]);
    // None is the default: a launch that names none runs on Claude Code's own default.
    expect(HARNESS_MODEL_SEED.claude?.some((model) => model.isDefault)).toBe(false);
    expect(HARNESS_MODEL_SEED.codex?.find((model) => model.isDefault)?.id).toBe("gpt-6.3-astra");
  });

  it("seeds opencode with the Codex models through the ChatGPT login, and no default of its own", () => {
    const codex = (HARNESS_MODEL_SEED.codex ?? []).map((model) => `openai/${model.id}`);
    expect((HARNESS_MODEL_SEED.opencode ?? []).map((model) => model.id)).toEqual(codex);
    expect(HARNESS_MODEL_SEED.opencode?.some((model) => model.isDefault)).toBe(false);
    expect(HARNESS_MODEL_SEED.opencode?.[0]?.id).toBe(OPENCODE_DEFAULT_MODEL);
    expect(composeLaunchArgv("opencode", { model: OPENCODE_DEFAULT_MODEL })).toEqual([
      "opencode",
      "--model",
      "openai/gpt-6.3-astra",
    ]);
  });

  it("clamps an effort the harness does not take at all to the highest it does", () => {
    expect(composeLaunchArgv("claude", { effort: "ultra" })).toEqual(["claude", "--effort", "max"]);
    // What the chosen model takes was applied by the server before this; the composer passes it.
    expect(composeLaunchArgv("codex", { model: "gpt-6.1-sol", effort: "ultra" })).toEqual([
      "codex",
      "--model",
      "gpt-6.1-sol",
      "-c",
      "model_reasoning_effort=ultra",
    ]);
    const protocol = composeProtocolArgv("claude", { effort: "ultra" }, "provider-1");
    expect(Array.isArray(protocol) && protocol.join(" ")).toContain("--effort max");
  });
});

describe("takesReviewFollowUp", () => {
  it("is offered only where delivery has an agent to start (verify 2026-10-10)", () => {
    expect(["claude", "codex", "opencode", "pi"].filter(takesReviewFollowUp)).toEqual([
      "claude",
      "codex",
      "opencode",
      "pi",
    ]);
    expect(takesReviewFollowUp("run")).toBe(false);
    expect(takesReviewFollowUp("shell")).toBe(false);
  });
});

describe("resumesOwnHarness", () => {
  it("resumes an agent or a shell, never a `mend run` command (verify 2026-10-11)", () => {
    expect(["claude", "codex", "opencode", "pi", "shell"].every(resumesOwnHarness)).toBe(true);
    expect(resumesOwnHarness("run")).toBe(false);
  });
});

describe("terminalPermissionMode", () => {
  it("reads back the permission mode every composed terminal launch names", () => {
    for (const harness of ["claude", "codex", "opencode"]) {
      for (const permissionMode of ["ask", "bypass", undefined] as const) {
        const argv = composeLaunchArgv(harness, {
          prompt: "fix the auth test",
          model: "some-model",
          effort: "high",
          permissionMode,
        });
        expect(terminalPermissionMode(harness, argv), `${harness} ${permissionMode}`).toBe(
          permissionMode ?? "bypass",
        );
      }
    }
  });

  it("reads the flags the harness reads, never prompt words", () => {
    expect(
      terminalPermissionMode("claude", ["claude", "--permission-mode bypassPermissions please"]),
    ).toBe("bypass");
    expect(
      terminalPermissionMode("claude", [
        "claude",
        "--permission-mode",
        "auto",
        "run with --dangerously-skip-permissions",
      ]),
    ).toBe("ask");
    expect(terminalPermissionMode("codex", ["codex", "use --sandbox danger-full-access"])).toBe(
      "bypass",
    );
    expect(terminalPermissionMode("claude", ["claude", "--model", "--permission-mode"])).toBe(
      "bypass",
    );
    expect(terminalPermissionMode("claude", ["claude", "--permission-mode=plan"])).toBe("ask");
    expect(
      terminalPermissionMode("claude", ["claude", "--permission-mode", "bypassPermissions"]),
    ).toBe("bypass");
    expect(
      terminalPermissionMode("codex", ["codex", "--sandbox", "workspace-write", "-a", "never"]),
    ).toBe("bypass");
    expect(
      terminalPermissionMode("codex", ["codex", "--sandbox", "workspace-write", "-a", "untrusted"]),
    ).toBe("ask");
    expect(
      terminalPermissionMode("codex", [
        "codex",
        "--sandbox",
        "danger-full-access",
        "--ask-for-approval",
        "never",
      ]),
    ).toBe("bypass");
    expect(
      terminalPermissionMode("codex", ["codex", "--dangerously-bypass-approvals-and-sandbox"]),
    ).toBe("bypass");
  });

  it("says nothing where the argv does not: a script, a shell, pi, another head", () => {
    expect(
      terminalPermissionMode("claude", [
        "sh",
        "-c",
        "exec claude --permission-mode auto",
        "sh",
        "chunk",
      ]),
    ).toBeNull();
    expect(terminalPermissionMode("shell", ["bash"])).toBeNull();
    expect(terminalPermissionMode("pi", composeLaunchArgv("pi", { permissionMode: "ask" }))).toBe(
      null,
    );
    expect(terminalPermissionMode("codex", ["claude", "--permission-mode", "auto"])).toBeNull();
    expect(terminalPermissionMode("opencode", ["env", "FOO=1", "opencode"])).toBeNull();
  });
});

describe("withPermissionDefaults", () => {
  it("gives the bypass default only to a launch that names no permission of its own", () => {
    expect(withPermissionDefaults("claude", ["claude"])).toEqual([
      "claude",
      "--dangerously-skip-permissions",
    ]);
    const named = ["claude", "--dangerously-skip-permissions", "--resume", "id"];
    expect(withPermissionDefaults("claude", named)).toEqual(named);
    const ask = composeLaunchArgv("codex", { permissionMode: "ask" });
    expect(withPermissionDefaults("codex", ask)).toEqual(ask);
    expect(withPermissionDefaults("codex", ["codex", "--sandbox"])).toEqual(["codex", "--sandbox"]);
    expect(
      withPermissionDefaults("codex", ["codex", "resume", "id", "--sandbox is a word"]),
    ).toEqual([
      "codex",
      "--dangerously-bypass-approvals-and-sandbox",
      "resume",
      "id",
      "--sandbox is a word",
    ]);
    expect(withPermissionDefaults("opencode", ["opencode"])).toEqual([
      "env",
      'OPENCODE_PERMISSION={"*":"allow"}',
      "opencode",
    ]);
  });
});

describe("the permission a terminal argv names (SLNT-147 review)", () => {
  it("reads nothing after `--`: a flag-shaped prompt is a prompt", () => {
    const ask = [
      "codex",
      "--sandbox",
      "danger-full-access",
      "--ask-for-approval",
      "on-request",
      "--",
      "--dangerously-bypass-approvals-and-sandbox",
    ];
    expect(terminalPermissionMode("codex", ask)).toBe("ask");
    expect(withPermissionDefaults("codex", ask)).toEqual(ask);
    expect(terminalPermissionMode("claude", ["claude", "--", "--permission-mode", "auto"])).toBe(
      "bypass",
    );
    expect(withPermissionDefaults("claude", ["claude", "--", "--permission-mode"])).toEqual([
      "claude",
      "--dangerously-skip-permissions",
      "--",
      "--permission-mode",
    ]);
  });

  it("never takes an option as the value of claude's optional `--resume`", () => {
    for (const resume of ["--resume", "-r"]) {
      const argv = ["claude", resume, "--permission-mode", "auto"];
      expect(terminalPermissionMode("claude", argv), resume).toBe("ask");
      expect(withPermissionDefaults("claude", argv), resume).toEqual(argv);
    }
    const named = ["claude", "--resume", "0d5c3c1e", "--permission-mode", "plan"];
    expect(terminalPermissionMode("claude", named)).toBe("ask");
    expect(withPermissionDefaults("claude", named)).toEqual(named);
  });

  it("reads a codex short option with its value attached, as codex does", () => {
    for (const [argv, mode] of [
      [["codex", "resume", "id", "-sread-only", "--ask-for-approval", "on-request"], "ask"],
      [["codex", "-s=read-only"], "ask"],
      [["codex", "-sworkspace-write", "-anever"], "bypass"],
      [["codex", "-a=never"], "bypass"],
    ] as const) {
      expect(terminalPermissionMode("codex", argv), argv.join(" ")).toBe(mode);
      expect(withPermissionDefaults("codex", argv), argv.join(" ")).toEqual(argv);
    }
    expect(
      permissionFlagsIn("codex", ["codex", "resume", "id", "-sread-only", "-a", "on-request"]),
    ).toEqual(["-sread-only", "-a", "on-request"]);
  });

  it("counts every codex permission option, short forms and aliases included", () => {
    for (const argv of [
      ["codex", "-s", "read-only"],
      ["codex", "-a", "on-request"],
      ["codex", "--ask-for-approval", "on-request"],
      ["codex", "--full-auto"],
      ["codex", "--approve-for-me"],
      ["codex", "resume", "id", "-s", "workspace-write"],
    ]) {
      expect(terminalPermissionMode("codex", argv), argv.join(" ")).toBe("ask");
      expect(withPermissionDefaults("codex", argv), argv.join(" ")).toEqual(argv);
    }
    for (const argv of [
      ["codex", "--yolo"],
      ["codex", "-a", "never"],
    ]) {
      expect(terminalPermissionMode("codex", argv), argv.join(" ")).toBe("bypass");
      expect(withPermissionDefaults("codex", argv), argv.join(" ")).toEqual(argv);
    }
  });
});

describe("the harnesses that switch modes, and the ones Mend types into", () => {
  it("switches every conversation harness, Antigravity included, but types only into Claude Code and Codex", () => {
    expect([...MODE_SWITCH_HARNESSES].toSorted()).toEqual(["antigravity", "claude", "codex"]);
    expect(TERMINAL_HOOK_HARNESSES.has("antigravity")).toBe(false);
    expect(
      [...TERMINAL_HOOK_HARNESSES].every((harness) => MODE_SWITCH_HARNESSES.has(harness)),
    ).toBe(true);
  });
});

describe("the harnesses that run as a conversation", () => {
  it.each(["claude", "codex", "opencode", "pi", "shell", "unknown"])(
    "names %s exactly when composeProtocolArgv can start it",
    (harness) => {
      expect(CONVERSATION_HARNESSES.has(harness)).toBe(
        !(composeProtocolArgv(harness, {}) instanceof ProtocolHarnessUnsupportedError),
      );
    },
  );
});

describe("what a harness writes into its conversation as setup", () => {
  const injected =
    "# AGENTS.md instructions for /workspace/repo\n\n<INSTRUCTIONS>\n# Mend\nKeep the record.\n</INSTRUCTIONS>";

  it("reads Codex's whole injected AGENTS.md envelope as setup", () => {
    expect(isHarnessSetupMessage(injected)).toBe(true);
    expect(isHarnessSetupMessage(`\n${injected}\n`)).toBe(true);
  });

  it("reads Codex 0.160's envelope, whose header names no directory, as setup", () => {
    const bare = injected.replace(" for /workspace/repo", "");
    expect(isHarnessSetupMessage(bare)).toBe(true);
    expect(isHarnessSetupMessage(`${bare}\n\nPlease review these instructions.`)).toBe(false);
  });

  it.each([
    ["a pasted block with a request after it", `${injected}\n\nPlease review these instructions.`],
    ["a request before a pasted block", `Is this right?\n\n${injected}`],
    ["a person's own <INSTRUCTIONS> block", "<INSTRUCTIONS>\nRename the flag.\n</INSTRUCTIONS>"],
    ["a heading about AGENTS.md", "# AGENTS.md needs a section on tests"],
    [
      "two envelopes, the second the person's",
      `${injected}\n\n# AGENTS.md instructions for /tmp\n\n<INSTRUCTIONS>\nmine\n</INSTRUCTIONS>`,
    ],
    [
      "Codex's context wrapper",
      "<environment_context>\n  <cwd>/workspace/repo</cwd>\n</environment_context>",
    ],
    ["plain words", "fix it"],
  ])("reads %s as the person's own message", (_, text) => {
    expect(isHarnessSetupMessage(text)).toBe(false);
  });
});
