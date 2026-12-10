/**
 * What the theme promises of a drawn TUI frame: every color in it is one the terminal resolves
 * from its own theme. opentui sends a default color as SGR 39/49, an ANSI slot as `38;5;n` /
 * `48;5;n`, and a transparent background as 49; only a color with `rgb` intent leaves as a fixed
 * `38;2;r;g;b` / `48;2;r;g;b` value, so that is what these helpers look for.
 */
import { type RGBA, TextAttributes } from "@opentui/core";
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

/** SGR parameters that switch a text attribute on, as opentui's attribute bits. */
const SGR_ON: Readonly<Record<number, number>> = {
  1: TextAttributes.BOLD,
  2: TextAttributes.DIM,
  3: TextAttributes.ITALIC,
  4: TextAttributes.UNDERLINE,
  5: TextAttributes.BLINK,
  7: TextAttributes.INVERSE,
  8: TextAttributes.HIDDEN,
  9: TextAttributes.STRIKETHROUGH,
};
/** SGR parameters that switch attributes off. */
const SGR_OFF: Readonly<Record<number, number>> = {
  22: TextAttributes.BOLD | TextAttributes.DIM,
  23: TextAttributes.ITALIC,
  24: TextAttributes.UNDERLINE,
  25: TextAttributes.BLINK,
  27: TextAttributes.INVERSE,
  28: TextAttributes.HIDDEN,
  29: TextAttributes.STRIKETHROUGH,
};

/**
 * The text attributes a terminal holds for each cell after reading `stream`: a model of just
 * enough of one (cursor positioning and SGR) to see an attribute that carries on past where the
 * renderer meant it to stop. Keys are `row:column`, zero-based; a cell never written is absent.
 */
export const attributesOnScreen = (stream: string): ReadonlyMap<string, number> => {
  const screen = new Map<string, number>();
  let row = 0;
  let column = 0;
  let held = 0;
  // CSI with its parameters and final byte, OSC to BEL or ST, a two-byte escape, or one character.
  const tokens =
    // eslint-disable-next-line no-control-regex -- reading escape sequences is the point
    /\x1b\[([0-9;:?<=>]*)([@-~])|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[^[\]]|[\s\S]/gu;
  for (const [token, params, final] of stream.matchAll(tokens)) {
    if (final === "H" || final === "f") {
      const [r, c] = (params ?? "").split(";");
      row = Number(r || "1") - 1;
      column = Number(c || "1") - 1;
    } else if (final === "m") {
      const codes = (params ?? "").split(/[;:]/).map((code) => Number(code || "0"));
      for (let at = 0; at < codes.length; at += 1) {
        const code = codes[at] ?? 0;
        if (code === 38 || code === 48) {
          at += codes[at + 1] === 5 ? 2 : 4;
        } else if (code === 0) held = 0;
        else held = (held | (SGR_ON[code] ?? 0)) & ~(SGR_OFF[code] ?? 0);
      }
    } else if (final === undefined && !token.startsWith("\x1b") && token >= " ") {
      screen.set(`${row}:${column}`, held);
      column += 1;
    }
  }
  return screen;
};

/**
 * The spans on screen with a colour behind them, described. The theme paints no hue behind text:
 * a palette slot behind the terminal's own foreground (or a red or green sign) is readable on some
 * themes and not others, so every background is the terminal's own or see-through.
 */
export const colouredBackgrounds = (setup: TestRendererSetup): ReadonlyArray<string> => {
  const found: Array<string> = [];
  setup.captureSpans().lines.forEach((line, row) => {
    for (const span of line.spans) {
      if (span.bg.intent === "default" || span.bg.a === 0) continue;
      found.push(
        `row ${row} bg ${span.bg.intent} ${span.bg.toString()} ${JSON.stringify(span.text)}`,
      );
    }
  });
  return found;
};
