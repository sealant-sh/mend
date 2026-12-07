import { describe, expect, it } from "@effect/vitest";

import { promptTextOf } from "../src/prompt-text.ts";

/** bb's own instructions, framed as its `buildPromptContentBlocks` frames them. */
const BB_INSTRUCTIONS =
  "<system_instructions>\nYou are working inside bb, an agentic IDE. Run `bb status`.\n\nbb skills live in ~/.bb/skills.\n</system_instructions>";

const FOLDER = "/home/a/app";
const typed = { type: "text" as const, text: "Fix the failing test" };
const framed = { type: "text" as const, text: BB_INSTRUCTIONS };

describe("promptTextOf", () => {
  it("leaves bb's own instructions out of the turn's input", () => {
    expect(promptTextOf([framed, typed], FOLDER, true)).toEqual({ text: "Fix the failing test" });
  });

  it("keeps a block framed that way when it is the prompt's only text", () => {
    expect(promptTextOf([framed], FOLDER, true)).toEqual({ text: BB_INSTRUCTIONS });
  });

  it("keeps the framing in a later block", () => {
    expect(promptTextOf([typed, framed], FOLDER, true)).toEqual({
      text: `Fix the failing test\n\n${BB_INSTRUCTIONS}`,
    });
  });

  it("keeps the framing inside a longer block", () => {
    const longer = { type: "text" as const, text: `${BB_INSTRUCTIONS}\nand then my question` };
    expect(promptTextOf([longer, typed], FOLDER, true)).toEqual({
      text: `${longer.text}\n\nFix the failing test`,
    });
    const mention = "Why does bb send <system_instructions> blocks?";
    expect(promptTextOf([{ type: "text", text: mention }], FOLDER, true)).toEqual({
      text: mention,
    });
  });

  it("keeps everything from a tool that is not bb", () => {
    expect(promptTextOf([framed, typed], FOLDER, false)).toEqual({
      text: `${BB_INSTRUCTIONS}\n\nFix the failing test`,
    });
  });
});
