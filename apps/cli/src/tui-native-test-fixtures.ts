/**
 * What the theme promises of a drawn TUI frame: every color in it is one the terminal resolves
 * from its own theme. opentui sends a default color as SGR 39/49, an ANSI slot as `38;5;n` /
 * `48;5;n`, and a transparent background as 49; only a color with `rgb` intent leaves as a fixed
 * `38;2;r;g;b` / `48;2;r;g;b` value, so that is what these helpers look for.
 */
import type { RGBA } from "@opentui/core";
import type { TestRendererSetup } from "@opentui/core/testing";

const native = (color: RGBA, background: boolean): boolean => {
  if (color.intent === "default") return true;
  if (color.intent === "indexed") return color.slot < 16;
  // A background nobody painted is see-through, and opentui sends it as the terminal's own (49).
  return background && color.a === 0;
};

/** The spans on screen drawn in a color the terminal's theme does not decide, described. */
export const fixedColorSpans = (setup: TestRendererSetup): ReadonlyArray<string> => {
  const found: Array<string> = [];
  setup.captureSpans().lines.forEach((line, row) => {
    for (const span of line.spans) {
      if (!native(span.fg, false)) {
        found.push(
          `row ${row} fg ${span.fg.intent} ${span.fg.toString()} ${JSON.stringify(span.text)}`,
        );
      }
      if (!native(span.bg, true)) {
        found.push(
          `row ${row} bg ${span.bg.intent} ${span.bg.toString()} ${JSON.stringify(span.text)}`,
        );
      }
    }
  });
  return found;
};
