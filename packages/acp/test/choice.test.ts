import { describe, expect, it } from "@effect/vitest";

import { choiceOfSession, DEFAULT_CHOICE } from "../src/choice.ts";

describe("choiceOfSession", () => {
  it("takes the newest turn's selection, its permission mode above all", () => {
    expect(
      choiceOfSession(
        [
          {
            ordinal: 1,
            selection: {
              harness: "codex",
              model: "gpt-6.1-sol",
              effort: "high",
              interactionMode: "plan",
              permissionMode: "ask",
            },
          },
          {
            ordinal: 0,
            selection: {
              harness: "codex",
              model: null,
              effort: null,
              interactionMode: "default",
              permissionMode: "bypass",
            },
          },
          { ordinal: 2, selection: null },
        ],
        "bypass",
      ),
    ).toEqual({ model: "gpt-6.1-sol", effort: "high", mode: "default", approvals: "ask" });
  });

  it("falls back to the agent's launch mode for a turn that predates per-turn permission", () => {
    expect(
      choiceOfSession(
        [
          {
            ordinal: 0,
            selection: { harness: "codex", model: null, effort: null, interactionMode: "default" },
          },
        ],
        "ask",
      ).approvals,
    ).toBe("ask");
    expect(choiceOfSession([], "ask")).toEqual({ ...DEFAULT_CHOICE, approvals: "ask" });
    expect(choiceOfSession([], null)).toEqual(DEFAULT_CHOICE);
  });
});
