import { describe, expect, it } from "@effect/vitest";

import { capItemText, ITEM_TEXT_GAP, ITEM_TEXT_HEAD, ITEM_TEXT_LIMIT } from "../src/index.ts";

/** Text whose every position says where it came from, so a lost or moved part shows. */
const numbered = (from: number, count: number) =>
  Array.from({ length: count }, (_, index) => `${String(from + index).padStart(9, "0")}\n`).join(
    "",
  );

describe("an item's text past its limit", () => {
  it("keeps text within the limit as it is", () => {
    const text = "x".repeat(ITEM_TEXT_LIMIT);
    expect(capItemText(text)).toBe(text);
    expect(capItemText(`${text}y`)).toContain(ITEM_TEXT_GAP);
  });

  it("keeps the start and the latest end of a stream appended delta by delta", () => {
    // About 8 MiB in 4 KiB deltas, as a long command's output reaches an adapter.
    const delta = 4096;
    let whole = "";
    let kept = "";
    for (let line = 0; whole.length < 8 * 1024 * 1024; line += delta / 10) {
      const next = numbered(line, delta / 10);
      whole += next;
      kept = capItemText(`${kept}${next}`);
      expect(kept.length).toBeLessThanOrEqual(ITEM_TEXT_LIMIT);
    }
    expect(kept.length).toBe(ITEM_TEXT_LIMIT);
    expect(kept.startsWith(whole.slice(0, ITEM_TEXT_HEAD))).toBe(true);
    expect(kept.indexOf(ITEM_TEXT_GAP)).toBe(ITEM_TEXT_HEAD);
    expect(kept.indexOf(ITEM_TEXT_GAP, ITEM_TEXT_HEAD + 1)).toBe(-1);
    const tail = kept.slice(ITEM_TEXT_HEAD + ITEM_TEXT_GAP.length);
    expect(whole.endsWith(tail)).toBe(true);
    // The same as capping the whole text at once.
    expect(capItemText(whole)).toBe(kept);
  });

  it("never splits a surrogate pair at either cut", () => {
    const emoji = "😀";
    const text = `${"a".repeat(ITEM_TEXT_HEAD - 1)}${emoji.repeat(ITEM_TEXT_LIMIT)}`;
    let kept = capItemText(text);
    kept = capItemText(`${kept}${emoji.repeat(10)}`);
    expect(kept.length).toBeLessThanOrEqual(ITEM_TEXT_LIMIT);
    expect(kept.indexOf(ITEM_TEXT_GAP, ITEM_TEXT_HEAD + 1)).toBe(-1);
    // A lone surrogate does not survive a round trip through UTF-8.
    expect(new TextDecoder().decode(new TextEncoder().encode(kept))).toBe(kept);
  });
});
