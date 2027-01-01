/**
 * What the console and the terminal's frame say to each other (docs/blood-terminals.md, "The
 * console"). The frame is sandboxed with no origin of its own: it holds no socket, no ticket, no
 * cookie and no storage. It draws what the console gives it, and says what the person did in it.
 * Each side takes only these shapes, each bounded, and only from the other's own window.
 */

/** The most a frame message may carry of each kind. */
export const MAX_KEYS = 65_536;
export const MAX_OUTPUT = 1 << 20;
export const MAX_TITLE = 200;
export const MAX_URL = 2_048;
export const MAX_COPY = 1 << 20;

/** The terminal's colours, from the console's theme. */
export interface Colors {
  readonly background: string;
  readonly foreground: string;
  readonly cursor: string;
  readonly selection: string;
  /** The 16 ANSI colours, black to bright white, each readable on `background`. */
  readonly ansi: ReadonlyArray<string>;
}

/** From the console to the frame. */
export type ToFrame =
  /** Output to draw, of the console's `epoch`: its `drawn` says the same epoch back. */
  | { readonly t: "out"; readonly data: Uint8Array; readonly epoch: number }
  /** Start the screen afresh once what came before is drawn: output was cut or skipped, or a replay follows. */
  | { readonly t: "reset" }
  /** A phone's arrow key: the frame sends it as the program in the terminal asked (application cursor keys, or not). */
  | { readonly t: "key"; readonly name: Arrow }
  /** The terminal ended: keys go nowhere. */
  | { readonly t: "ended" }
  | { readonly t: "theme"; readonly colors: Colors; readonly fontSize: number }
  | { readonly t: "focus" };

/** The arrow keys, by name. */
export type Arrow = "up" | "down" | "left" | "right";
const ARROWS: ReadonlySet<string> = new Set(["up", "down", "left", "right"]);

/** An arrow key as a terminal sends it: `ESC O A` once a program turned on application cursor keys (less, htop, anything with ncurses), else `ESC [ A`. */
export const arrowKeys = (name: Arrow, application: boolean): string => `\u001b${application ? "O" : "["}${{ up: "A", down: "B", right: "C", left: "D" }[name]}`;

/**
 * Keys or a paste, in pieces of at most `MAX_KEYS`, never splitting a surrogate pair: a paste of
 * any length arrives whole, its bracketed paste's end too.
 */
export const pieces = (data: string, max: number = MAX_KEYS): string[] => {
  const out: string[] = [];
  for (let at = 0; at < data.length; ) {
    let end = Math.min(data.length, at + max);
    const last = data.charCodeAt(end - 1);
    if (end < data.length && end - at > 1 && last >= 0xd800 && last <= 0xdbff) end -= 1;
    out.push(data.slice(at, end));
    at = end;
  }
  return out;
};

/** From the frame to the console. */
export type FromFrame =
  | { readonly t: "ready"; readonly rows: number; readonly cols: number }
  /** The theme is on: the frame may be shown, with no white flash. */
  | { readonly t: "themed" }
  /** Keys or a paste; `typed` when a key, paste, input or composition event was under way as xterm gave it. */
  | { readonly t: "in"; readonly data: string; readonly typed: boolean }
  | { readonly t: "size"; readonly rows: number; readonly cols: number }
  | { readonly t: "title"; readonly text: string }
  | { readonly t: "link"; readonly url: string }
  /** The frame drew an `out` of `bytes`, of the epoch it came with. */
  | { readonly t: "drawn"; readonly bytes: number; readonly epoch: number }
  /** The frame copied the selection itself, on the person's key. */
  | { readonly t: "copied" }
  /** The frame couldn't copy: the console tries, with the selection. */
  | { readonly t: "copy"; readonly text: string }
  | { readonly t: "leave"; readonly back: boolean };

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null;
const count = (v: unknown, max: number): v is number => typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= max;
const text = (v: unknown, max: number): v is string => typeof v === "string" && v.length <= max;
const color = (v: unknown): v is string => typeof v === "string" && /^(#[0-9a-fA-F]{3,8}|rgba?\([0-9., %]+\)|oklch\([0-9a-z., %/]+\))$/.test(v);

/** A message from the frame, if it is one of the shapes, bounded; else null. */
export const readFromFrame = (v: unknown): FromFrame | null => {
  if (!isObject(v)) return null;
  switch (v["t"]) {
    case "ready":
    case "size":
      return count(v["rows"], 500) && count(v["cols"], 1_000) ? { t: v["t"], rows: v["rows"], cols: v["cols"] } : null;
    case "themed":
    case "copied":
      return { t: v["t"] };
    case "in":
      return text(v["data"], MAX_KEYS) && v["data"] !== "" ? { t: "in", data: v["data"], typed: v["typed"] === true } : null;
    case "title":
      return text(v["text"], MAX_TITLE) ? { t: "title", text: v["text"] } : null;
    case "link":
      return text(v["url"], MAX_URL) ? { t: "link", url: v["url"] } : null;
    case "drawn":
      return count(v["bytes"], MAX_OUTPUT) && count(v["epoch"], Number.MAX_SAFE_INTEGER) ? { t: "drawn", bytes: v["bytes"], epoch: v["epoch"] } : null;
    case "copy":
      return text(v["text"], MAX_COPY) ? { t: "copy", text: v["text"] } : null;
    case "leave":
      return typeof v["back"] === "boolean" ? { t: "leave", back: v["back"] } : null;
    default:
      return null;
  }
};

/** A message from the console, if it is one of the shapes, bounded; else null. */
export const readToFrame = (v: unknown): ToFrame | null => {
  if (!isObject(v)) return null;
  switch (v["t"]) {
    case "out":
      return v["data"] instanceof Uint8Array && v["data"].length <= MAX_OUTPUT && count(v["epoch"], Number.MAX_SAFE_INTEGER) ? { t: "out", data: v["data"], epoch: v["epoch"] } : null;
    case "key":
      return typeof v["name"] === "string" && ARROWS.has(v["name"]) ? { t: "key", name: v["name"] as Arrow } : null;
    case "reset":
    case "ended":
    case "focus":
      return { t: v["t"] };
    case "theme": {
      const c = v["colors"];
      const ansi = c === undefined || !isObject(c) ? undefined : c["ansi"];
      if (!isObject(c) || !color(c["background"]) || !color(c["foreground"]) || !color(c["cursor"]) || !color(c["selection"]) || !count(v["fontSize"], 40)) return null;
      if (!Array.isArray(ansi) || ansi.length !== 16 || !ansi.every(color)) return null;
      return { t: "theme", colors: { background: c["background"], foreground: c["foreground"], cursor: c["cursor"], selection: c["selection"], ansi: ansi as string[] }, fontSize: v["fontSize"] };
    }
    default:
      return null;
  }
};

/**
 * The answers xterm 6.0.0 gives on its own to questions in the output, each as one `onData`:
 * `src/common/InputHandler.ts` (device attributes, primary `ESC[?1;2c` and `ESC[?6c` at 1672–1674,
 * secondary `ESC[>…c` at 1711–1719; mode reports `ESC[?m;v$y` and `ESC[m;v$y` at 2264; status
 * `ESC[0n` at 2657; cursor place `ESC[r;cR` at 2663 and `ESC[?r;cR` at 2678; the window's size
 * `ESC[8;r;ct` at 2856; DECRQSS `ESC P…ESC \` at 3418) and `src/browser/CoreBrowserTerminal.ts`
 * (colours `ESC]n;rgb:…ESC \` at 217; the window in pixels `ESC[4;h;wt` and `ESC[6;h;wt` at 1310
 * and 1315). Focus in and out (`ESC[I`, `ESC[O`) are a person's, not answers.
 */
const ESC = "\u001b";
const BEL = "\u0007";
/** The CSI answers, after their ESC: printable to their end. */
const CSI_ANSWERS: ReadonlyArray<RegExp> = [/^\[\??\d+;\d+R$/, /^\[[?>][\d;]*c$/, /^\[\d*n$/, /^\[\??\d+;\d+\$y$/, /^\[\d+(;\d+)*t$/];

/** Whether `data`, as a whole, is shaped like an answer xterm gives to a question in the output. */
export const answerShaped = (data: string): boolean => {
  if (!data.startsWith(ESC)) return false;
  const rest = data.slice(1);
  if (CSI_ANSWERS.some((re) => re.test(rest))) return true;
  // A colour (OSC, `ESC ]`, to BEL or ST) or a status string (DCS, `ESC P`, to ST), with no other
  // ESC or BEL inside.
  const st = `${ESC}\\`;
  const body = rest.endsWith(st) ? rest.slice(1, -2) : rest.endsWith(BEL) ? rest.slice(1, -1) : null;
  if (body === null || body.includes(ESC) || body.includes(BEL)) return false;
  return rest.startsWith("]") || (rest.startsWith("P") && rest.endsWith(st));
};

/**
 * Whether what the frame says was typed is dropped while the terminal draws output again (a
 * replay): only what no person's key, paste, input or composition gave and is shaped like an
 * answer. Everything else is a person's and goes, in order; the tag decides only for a key that
 * looks like an answer (Shift+F3 is `ESC[1;2R`). A phone's keyboard and an input method give xterm
 * their text after the event, untagged, and are text.
 */
export const dropWhileQuiet = (data: string, typed: boolean): boolean => !typed && answerShaped(data);

/** Only an address a person may be sent to: http or https, as written. */
export const safeLink = (url: string): string | null => {
  try {
    const u = new URL(url);
    return u.protocol === "http:" || u.protocol === "https:" ? u.href : null;
  } catch {
    return null;
  }
};
