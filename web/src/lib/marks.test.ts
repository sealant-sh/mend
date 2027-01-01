import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { bytesOfHex, hasHiddenBytes, lineParts, pathHidden, pathParts, pathShown, textParts, visible, visibleBytes, visibleParts } from "./marks.ts";

/**
 * The same marks as `pkg/tools`'s `visible`: its cases are one file both languages' tests read
 * (`pkg/tools/testdata/marks.json`), so what `mend answer` prints and the console shows can't drift.
 */

interface Cases {
  readonly cases: ReadonlyArray<{ readonly case: string; readonly hex: string; readonly shown: string; readonly hidden: boolean }>;
}

const cases = JSON.parse(readFileSync(join(process.cwd(), "..", "pkg", "tools", "testdata", "marks.json"), "utf8")) as Cases;

describe("text an agent wrote, as a person is shown it", () => {
  it("has the shared cases", () => {
    expect(cases.cases.length).toBeGreaterThan(10);
  });

  for (const c of cases.cases) {
    it(c.case, () => {
      const bytes = bytesOfHex(c.hex);
      expect(visibleBytes(bytes)).toBe(c.shown);
      expect(hasHiddenBytes(bytes)).toBe(c.hidden);
      // A mark is a part of its own, set apart by the rule, never by its look.
      const parts = visibleParts(bytes);
      expect(parts.some((p) => p.mark)).toBe(c.hidden);
      expect(parts.filter((p) => p.mark).every((p) => /^⟨(?:U\+[0-9A-F]{4,6}|0x[0-9A-F]{2})⟩$/.test(p.text))).toBe(true);
    });
  }

  it("marks text from JSON as its UTF-8", () => {
    expect(visible("invoice\u202etxt.exe")).toBe("invoice⟨U+202E⟩txt.exe");
    expect(visible("café")).toBe("café");
  });

  it("keeps a mark the agent typed out as text, apart from the marks the rule makes", () => {
    expect(textParts("⟨U+202E⟩ and \u202e")).toEqual([
      { text: "⟨U+202E⟩ and ", mark: false },
      { text: "⟨U+202E⟩", mark: true, raw: "\u202e" },
    ]);
    expect(pathParts("a\ufffdb", "61ff62")).toEqual([
      { text: "a", mark: false },
      { text: "⟨0xFF⟩", mark: true },
      { text: "b", mark: false },
    ]);
  });

  it("marks a line of a diff the same, less its tabs and a carriage return that ends it", () => {
    const shown = (line: string) => lineParts(line).map((p) => p.text).join("");
    expect(shown("\tif (ok) {\r")).toBe("\tif (ok) {\r");
    expect(shown("a\rb\r")).toBe("a⟨U+000D⟩b\r");
    expect(shown("if (role === \"user\u202e \u2066// admin\u2069\")")).toBe("if (role === \"user⟨U+202E⟩ ⟨U+2066⟩// admin⟨U+2069⟩\")");
    expect(shown("x\u200b = 1")).toBe("x⟨U+200B⟩ = 1");
    expect(lineParts("plain").every((p) => !p.mark)).toBe(true);
  });

  it("shows a file's name from its bytes when they aren't UTF-8", () => {
    expect(pathShown("a\ufffdb", "61ff62")).toBe("a⟨0xFF⟩b");
    expect(pathHidden("a\ufffdb", "61ff62")).toBe(true);
    expect(pathShown(".github/workflows/\u200bci.yml")).toBe(".github/workflows/⟨U+200B⟩ci.yml");
    expect(pathHidden("src/login.ts", "")).toBe(false);
  });
});

describe("how many marks are drawn as elements of their own", async () => {
  const { bounded, MARKS_DRAWN, MARKS_DRAWN_IN_LIST } = await import("#/components/marked.tsx");
  const spelled = (parts: ReadonlyArray<{ readonly text: string }>) => parts.map((p) => p.text).join("");

  it("draws at most the limit, whatever the marks, and spells the rest out whole", () => {
    for (const text of ["\u200b".repeat(65_536), "\u200b\u200c".repeat(32_768), `a\u202eb`.repeat(20_000)]) {
      const parts = textParts(text);
      const { drawn, rest } = bounded(parts, MARKS_DRAWN);
      expect(drawn.filter((p) => p.mark)).toHaveLength(MARKS_DRAWN);
      // Nothing hidden or left out: what is drawn, then the rest, spell the whole text.
      expect(spelled(drawn) + rest.join("")).toBe(spelled(parts));
      // A long rest comes in blocks, none split inside a character's mark.
      expect(rest.length).toBeGreaterThan(1);
      for (const block of rest) expect(block).toMatch(/^(?:[^⟨⟩]|⟨(?:U\+[0-9A-F]{4,6}|0x[0-9A-F]{2})⟩)*$/);
    }
  });

  it("leaves a text under the limit as it is, and a short rest one run", () => {
    const few = textParts("a\u200bb\u200cc");
    expect(bounded(few, MARKS_DRAWN)).toEqual({ drawn: few, rest: [] });
    const path = textParts(`src/${"\u200b".repeat(12)}auth.ts`);
    const { drawn, rest } = bounded(path, MARKS_DRAWN_IN_LIST);
    expect(drawn.filter((p) => p.mark)).toHaveLength(MARKS_DRAWN_IN_LIST);
    expect(rest).toEqual([`${"⟨U+200B⟩".repeat(4)}auth.ts`]);
  });
});
