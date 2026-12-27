import { describe, expect, it } from "vitest";

import {
  codexSubAgentActivityOf,
  type CodexSubAgentActivityKind,
  codexSubAgentStatusAfter,
  type CodexSubAgentStatus,
  isCodexAgentWait,
} from "./codex-sub-agents.ts";

// The items a real Codex app-server sent for one spawn and wait, trimmed of nothing but the ids.
const started = {
  type: "subAgentActivity",
  id: "call_1",
  kind: "started",
  agentThreadId: "child-1",
  agentPath: "/root/say_hello",
};
const wait = {
  type: "collabAgentToolCall",
  id: "call_2",
  tool: "wait",
  status: "inProgress",
  senderThreadId: "root",
  receiverThreadIds: [],
  prompt: null,
  model: null,
  reasoningEffort: null,
  agentsStates: {},
};

const after = (...kinds: ReadonlyArray<CodexSubAgentActivityKind>) =>
  kinds.reduce<CodexSubAgentStatus>(codexSubAgentStatusAfter, "running");

describe("Codex's sub-agent activity", () => {
  it("reads an activity item, with the model when Codex names it", () => {
    expect(codexSubAgentActivityOf(started)).toEqual({
      kind: "started",
      agentThreadId: "child-1",
      agentPath: "/root/say_hello",
      model: null,
    });
    expect(codexSubAgentActivityOf({ ...started, model: "gpt-6.3-astra" })?.model).toBe(
      "gpt-6.3-astra",
    );
  });

  it("leaves an item it cannot tie to an agent, or whose kind it does not know, as it is", () => {
    expect(codexSubAgentActivityOf(wait)).toBeNull();
    expect(codexSubAgentActivityOf({ ...started, agentThreadId: "" })).toBeNull();
    expect(codexSubAgentActivityOf({ ...started, kind: "renamed" })).toBeNull();
    expect(codexSubAgentActivityOf(null)).toBeNull();
  });

  it("follows an agent through messages, interrupts and more work", () => {
    expect(after("interacted")).toBe("running");
    expect(after("interrupted")).toBe("interrupted");
    // A message to a finished agent may only be queued: nothing says it works again.
    expect(after("completed", "interacted")).toBe("completed");
    // Codex accepts an interrupt for an agent that has already finished.
    expect(after("completed", "interrupted")).toBe("completed");
    expect(after("interrupted", "interacted", "completed")).toBe("completed");
  });

  it("tells the wait that names no agent from the one that does", () => {
    expect(isCodexAgentWait(wait)).toBe(true);
    expect(isCodexAgentWait({ ...wait, receiverThreadIds: ["child-1"] })).toBe(false);
    expect(isCodexAgentWait({ ...wait, agentsStates: { "child-1": { status: "running" } } })).toBe(
      false,
    );
    expect(isCodexAgentWait({ ...wait, tool: "spawnAgent" })).toBe(false);
  });
});
