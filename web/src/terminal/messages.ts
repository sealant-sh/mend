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
  | { readonly t: "out"; readonly data: Uint8Array }
  /** Start the screen afresh: output was skipped, or what follows is a replay. */
  | { readonly t: "reset" }
  /** The terminal ended: keys go nowhere. */
  | { readonly t: "ended" }
  | { readonly t: "theme"; readonly colors: Colors; readonly fontSize: number }
  | { readonly t: "focus" };

/** From the frame to the console. */
export type FromFrame =
  | { readonly t: "ready"; readonly rows: number; readonly cols: number }
  /** The theme is on: the frame may be shown, with no white flash. */
  | { readonly t: "themed" }
  | { readonly t: "in"; readonly data: string }
  | { readonly t: "size"; readonly rows: number; readonly cols: number }
  | { readonly t: "title"; readonly text: string }
  | { readonly t: "link"; readonly url: string }
  | { readonly t: "drawn"; readonly bytes: number }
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
      return { t: "themed" };
    case "in":
      return text(v["data"], MAX_KEYS) && v["data"] !== "" ? { t: "in", data: v["data"] } : null;
    case "title":
      return text(v["text"], MAX_TITLE) ? { t: "title", text: v["text"] } : null;
    case "link":
      return text(v["url"], MAX_URL) ? { t: "link", url: v["url"] } : null;
    case "drawn":
      return count(v["bytes"], MAX_OUTPUT) ? { t: "drawn", bytes: v["bytes"] } : null;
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
      return v["data"] instanceof Uint8Array && v["data"].length <= MAX_OUTPUT ? { t: "out", data: v["data"] } : null;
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

/** Only an address a person may be sent to: http or https, as written. */
export const safeLink = (url: string): string | null => {
  try {
    const u = new URL(url);
    return u.protocol === "http:" || u.protocol === "https:" ? u.href : null;
  } catch {
    return null;
  }
};
