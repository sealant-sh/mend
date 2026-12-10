/**
 * The TUI draws in the person's own terminal theme. No color here is a fixed RGB value: grounds
 * and plain text are the terminal's default background and foreground (SGR 49 and 39), and every
 * hue is one of the terminal's sixteen ANSI palette slots, which opentui sends as `38;5;n` /
 * `48;5;n` and the terminal paints from its own palette. Quiet text is the default foreground
 * drawn dim (SGR 2), not a grey, so it reads on light, dark and transparent themes alike.
 *
 * Two kinds of export: colors (`RGBA`) for grounds, borders and widget props, and tones
 * (`Tone`: a color with its text attributes) spread onto `<text>` and `<span>`.
 */
import { type OptimizedBuffer, RGBA, TextAttributes } from "@opentui/core";

/** A text style: the color and the SGR attributes it is drawn with. Spread it onto a text node. */
export interface Tone {
  readonly fg: RGBA;
  readonly attributes: number;
}

/** The ANSI palette slots the TUI uses; the terminal's theme decides what each looks like. */
export const ANSI = {
  black: 0,
  red: 1,
  green: 2,
  yellow: 3,
  blue: 4,
  magenta: 5,
  cyan: 6,
  white: 7,
  brightBlack: 8,
} as const;

const slot = (index: number): RGBA => RGBA.fromIndex(index);
const tone = (fg: RGBA, attributes: number = TextAttributes.NONE): Tone => ({ fg, attributes });

/** The terminal's own foreground (SGR 39). */
export const FG = RGBA.defaultForeground();
/**
 * The terminal's own background (SGR 49). Unlike `"transparent"` it is opaque in opentui's
 * buffer, so a ground painted with it hides whatever was drawn under it (a dialog over a pane)
 * while still showing the terminal's background, transparency included.
 */
export const BG = RGBA.defaultBackground();

/** The screen, the panes and anything floating over them all stand on the terminal's ground. */
export const CANVAS = BG;
export const PANEL = BG;
export const SURFACE = BG;

/** Pane borders that do not have the keyboard: the terminal's own foreground. */
export const RULE = FG;
/** Placeholder text in inputs, which take a color and no attributes: the palette's grey. */
export const PLACEHOLDER = slot(ANSI.brightBlack);

/** Primary text. */
export const INK = tone(FG);
/** Secondary text, including the recorded conversation. The terminal has one foreground. */
export const INK_2 = INK;
/** Labels and session facts. */
export const MUTED = INK;
/** Quiet text: the foreground drawn dim, which every theme keeps readable. */
export const FAINT = tone(FG, TextAttributes.DIM);
/** The row a cursor is on: its name in bold beside the accent gutter. */
export const SELECTED = tone(FG, TextAttributes.BOLD);

/** Focus and selection: the keyboard's pane border, the cursor's gutter. */
export const ACCENT = tone(slot(ANSI.blue));
/** Diff additions and deletions. */
export const GREEN = tone(slot(ANSI.green));
export const RED = tone(slot(ANSI.red));
/** Errors: red, and bold, so a failure never reads as a routine deletion. */
export const ERROR = tone(slot(ANSI.red), TextAttributes.BOLD);

/**
 * Selected text: the palette's black on its white. Every theme keeps those two slots apart from
 * each other, where a hue behind the default foreground (blue, say) loses it on light themes.
 */
export const SELECTION = { fg: slot(ANSI.black), bg: slot(ANSI.white) } as const;

export const SYNTAX_KEYWORD = slot(ANSI.magenta);
export const SYNTAX_STRING = slot(ANSI.green);
export const SYNTAX_NUMBER = slot(ANSI.cyan);
export const SYNTAX_FUNCTION = slot(ANSI.blue);

/**
 * A scrollbox drawn on whatever is under it, its thumb in the palette's grey, as quiet as the
 * placeholder. opentui's own scrollbar defaults are two fixed greys, so every scrollbox takes this.
 */
export const SCROLL_STYLE = {
  rootOptions: { backgroundColor: "transparent", border: false },
  wrapperOptions: { backgroundColor: "transparent" },
  viewportOptions: { backgroundColor: "transparent" },
  contentOptions: { backgroundColor: "transparent" },
  scrollbarOptions: {
    trackOptions: { foregroundColor: PLACEHOLDER, backgroundColor: "transparent" },
  },
} as const;

const SPACE = 0x20;
const INTENT_RGB = 0;
const LINED = TextAttributes.UNDERLINE | TextAttributes.STRIKETHROUGH;
const FG_WORDS = FG.buffer;

/** opentui's text attribute bits; the bits above them name a cell's link. */
const BASE_ATTRIBUTES = 0xff;

/**
 * A renderer post-process that keeps what opentui sends to the terminal free of fixed colors and
 * of attributes that outlive their cells:
 *
 * - Every blank cell nothing drew a foreground for takes the terminal's own. opentui clears its
 *   frame with a fixed white foreground, which it would send as `38;2;255;255;255` before each
 *   run of spaces; a space shows no foreground, so the default (SGR 39) changes nothing on screen.
 *   A space underlined or struck through does show its foreground, so it keeps what it was given.
 * - The last column of every row carries no text attribute. opentui 0.5.3 starts each row's first
 *   run without a reset, so a dim or bold run that reached the end of the row above would stay on
 *   for it (dim pane borders under the dim top bar). A run that ends before the last column is
 *   reset by the cell after it. Every screen keeps a border or padding in that column, so it shows
 *   no attribute of its own.
 */
export const nativeFrame = (buffer: OptimizedBuffer): void => {
  const { char, fg, attributes } = buffer.buffers;
  for (let cell = 0; cell < char.length; cell += 1) {
    if (char[cell] !== SPACE || ((attributes[cell] ?? 0) & LINED) !== 0) continue;
    // Each color is four 16-bit words; the intent sits in the high byte of the second.
    const at = cell * 4;
    if ((fg[at + 1] ?? 0) >>> 8 !== INTENT_RGB) continue;
    fg.set(FG_WORDS, at);
  }
  for (let last = buffer.width - 1; last < attributes.length; last += buffer.width) {
    attributes[last] = (attributes[last] ?? 0) & ~BASE_ATTRIBUTES;
  }
};
