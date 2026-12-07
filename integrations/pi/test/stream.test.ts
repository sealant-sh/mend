import type { Api, AssistantMessage, Model } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";

import { streamPart } from "../src/stream.ts";
import { RemoteTurn } from "../src/turn.ts";

const model: Model<Api> = {
  id: "default",
  name: "Mend",
  api: "mend-acp",
  provider: "mend",
  baseUrl: "acp://mend",
  input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  reasoning: false,
  contextWindow: 100_000_000,
  maxTokens: 1_000_000,
};

const part = (turn: RemoteTurn, signal?: AbortSignal, onAbort = () => {}) =>
  streamPart({
    model,
    turn,
    folder: "/home/a/app",
    signal,
    onAbort,
    failureText: () => "Mend: mend acp stopped.",
    siblingWindowMs: 30,
  }).result();

const summary = (message: AssistantMessage) => ({
  stopReason: message.stopReason,
  content: message.content.map((block) =>
    block.type === "text"
      ? `text:${block.text}`
      : block.type === "thinking"
        ? `thinking:${block.thinking}`
        : `call:${block.name}:${block.id}`,
  ),
});

const words = (text: string, messageId = "m1") =>
  ({ sessionUpdate: "agent_message_chunk", content: { type: "text", text }, messageId }) as const;
const call = (toolCallId: string, status: "in_progress" | "completed" = "in_progress") =>
  ({
    sessionUpdate: "tool_call",
    toolCallId,
    kind: "execute",
    status,
    rawInput: { command: toolCallId },
  }) as const;

describe("one Mend turn across pi's model calls", () => {
  it("ends a part at the session's tool calls and carries on with the same turn in the next", async () => {
    const turn = new RemoteTurn();
    turn.push({
      sessionUpdate: "agent_thought_chunk",
      content: { type: "text", text: "look first" },
      messageId: "r",
    });
    turn.push(words("Reading it."));
    turn.push(call("a"));
    // Started with `a`: the same part. Words after a call wait for the next part.
    turn.push(call("b"));
    turn.push(words("Now the edit.", "m2"));

    expect(summary(await part(turn))).toEqual({
      stopReason: "toolUse",
      content: [
        "thinking:look first",
        "text:Reading it.",
        "call:mend_bash:mend-a",
        "call:mend_bash:mend-b",
      ],
    });
    turn.push({ sessionUpdate: "tool_call_update", toolCallId: "a", status: "completed" });
    const second = part(turn);
    turn.end({ _tag: "Ended", stopReason: "end_turn" });
    expect(summary(await second)).toEqual({ stopReason: "stop", content: ["text:Now the edit."] });
  });

  it("shows a call that starts while pi waits on another in the part after it", async () => {
    const turn = new RemoteTurn();
    turn.push(call("a"));
    const first = await part(turn);
    turn.push(call("late"));
    turn.end({ _tag: "Ended", stopReason: "end_turn" });
    expect(summary(first).content).toEqual(["call:mend_bash:mend-a"]);
    expect(summary(await part(turn))).toEqual({
      stopReason: "toolUse",
      content: ["call:mend_bash:mend-late"],
    });
    expect(summary(await part(turn))).toEqual({ stopReason: "stop", content: [] });
  });

  it("stops at Esc and tells the owner, who decides whether Mend hears of it", async () => {
    const turn = new RemoteTurn();
    turn.push(words("Running the tests"));
    const controller = new AbortController();
    let asked = 0;
    const running = part(turn, controller.signal, () => (asked += 1));
    controller.abort();
    expect((await running).stopReason).toBe("aborted");
    expect(asked).toBe(1);
  });

  it("says why when the turn failed, as text rather than a pi error", async () => {
    const turn = new RemoteTurn();
    turn.push(words("Starting"));
    turn.end({ _tag: "Failed", failure: { _tag: "Exited", detail: "" } });
    expect(summary(await part(turn))).toEqual({
      stopReason: "stop",
      content: ["text:Starting", "text:Mend: mend acp stopped."],
    });
  });

  it("reads a turn stopped in Mend by someone else as words, and one stopped from pi as aborted", async () => {
    const elsewhere = new RemoteTurn();
    elsewhere.end({ _tag: "Ended", stopReason: "cancelled" });
    expect(summary(await part(elsewhere)).content).toEqual(["text:The turn was stopped in Mend."]);
    const here = new RemoteTurn();
    here.stopped = true;
    here.end({ _tag: "Ended", stopReason: "cancelled" });
    expect((await part(here)).stopReason).toBe("aborted");
  });
});
