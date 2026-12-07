import { describe, expect, it } from "@effect/vitest";

import { promptTextOf } from "../src/prompt-text.ts";

/** bb's own instructions, framed as its `buildPromptContentBlocks` frames them. */
const BB_INSTRUCTIONS =
  "<system_instructions>\nYou are working inside bb, an agentic IDE. Run `bb status`.\n\nbb skills live in ~/.bb/skills.\n</system_instructions>";

describe("promptTextOf", () => {
  it("leaves bb's own instructions out of the turn's input", () => {
    expect(
      promptTextOf(
        [
          { type: "text", text: BB_INSTRUCTIONS },
          { type: "text", text: "Fix the failing test" },
        ],
        "/home/a/app",
      ),
    ).toEqual({ text: "Fix the failing test" });
  });

  it("keeps text the person wrote, even when it mentions the tag", () => {
    const typed = "Why does bb send <system_instructions> blocks?";
    expect(promptTextOf([{ type: "text", text: typed }], "/home/a/app")).toEqual({ text: typed });
    expect(
      promptTextOf(
        [{ type: "text", text: `${BB_INSTRUCTIONS}\nand then my question` }],
        "/home/a/app",
      ),
    ).toEqual({ text: `${BB_INSTRUCTIONS}\nand then my question` });
  });

  it("refuses a prompt that is only a tool's instructions", () => {
    expect(promptTextOf([{ type: "text", text: BB_INSTRUCTIONS }], "/home/a/app")).toEqual({
      refused: "The prompt is empty",
    });
  });
});
