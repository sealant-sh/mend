import type { Failure } from "#/api/client.ts";
import { OPERATIONS, type TerminalTicket } from "#/api/generated.ts";
import { openTerminal } from "#/api/routes.ts";

import { failureWords, type Words } from "./words.ts";

/**
 * A terminal in a session's workspace, in the console (docs/blood-terminals.md): asked for with a
 * `POST` whose refusals the console shows, then opened with a WebSocket whose refusal it can't read.
 * The console holds the socket and its ticket; what the shell prints goes to the terminal's frame,
 * which holds nothing of the person's (src/terminal/messages.ts).
 */

/** The protocol both sides speak, and the prefix that carries a ticket (pkg/api terminal.blood). */
export const PROTOCOL = "mend.terminal.v1";
export const TICKET_OFFER = "mend.ticket.";
/** The most the console sends in one frame. */
export const INPUT_MAX = 65_536;
/** A session's terminals open at once, the server's limit. */
export const PER_SESSION = 4;

/** Whether this server can close a terminal by its id (docs/blood-terminals.md, 3a). */
export const canClose = (): boolean => "CloseTerminal" in OPERATIONS;

/** Why a terminal ended, as the server says it (`{"t":"ended","why":…}`, `api.Ended`). */
export type Why = "exit" | "idle" | "stopped" | "moved" | "access" | "replaced";

/** The close code each ending closes with, and those of the connection itself. */
const CLOSE: Readonly<Record<number, Why>> = { 4000: "exit", 4001: "idle", 4002: "stopped", 4003: "moved", 4004: "access", 4005: "replaced" };
export const CLOSE_NORMAL = 1000;
export const CLOSE_GOING = 1001;
export const CLOSE_LOST = 1006;
export const CLOSE_FAILED = 1011;

/** How a terminal ended, in words. */
export const endedWords = (why: Why, status: number | null): Words => {
  switch (why) {
    case "exit":
      return { title: status === null || status === 0 ? "The shell exited." : `The shell exited with status ${status}.`, detail: "" };
    case "idle":
      return { title: "The terminal closed after 12 hours with no key typed.", detail: "" };
    case "stopped":
      return { title: "The workspace stopped, so its terminals closed.", detail: "Files you changed in the repository were saved with it. Sending a message starts it again." };
    case "moved":
      return { title: "The session moved to another machine, so its terminals closed.", detail: "" };
    case "access":
      return { title: "You can no longer open this session's terminals.", detail: "Your access changed, or you were signed out." };
    case "replaced":
      return { title: "This terminal opened in another tab or window.", detail: "One window shows a terminal at a time." };
  }
};

/** What a close that wasn't an ending the server said means, in words; null for one we asked for. */
export const closeWords = (code: number, reason: string): { readonly why: Why | null; readonly status: number | null; readonly words: Words | null } => {
  const why = CLOSE[code] ?? null;
  if (why !== null) {
    const status = why === "exit" && /^-?\d+$/.test(reason.trim()) ? Number(reason.trim()) : null;
    return { why, status, words: endedWords(why, status) };
  }
  if (code === CLOSE_NORMAL) return { why: null, status: null, words: null };
  if (code === CLOSE_FAILED) return { why: null, status: null, words: { title: "The terminal failed on the server.", detail: "Open a new one." } };
  return { why: null, status: null, words: { title: "The connection to the terminal dropped.", detail: "The shell may still be running on its machine." } };
};

/** A `POST /sessions/{id}/terminals` that wasn't answered with a ticket, in words. */
export const openRefusal = (f: Failure): Words => {
  if (f.kind === "refused") {
    switch (f.code) {
      case "not_running":
        return { title: "The workspace isn't running.", detail: "Sending a message starts it. A terminal can open once it runs." };
      case "too_many":
        return { title: `This session has ${PER_SESSION} terminals open, the most it can.`, detail: "Close one to open another." };
      case "not_owner":
        return { title: "Only the session's owner can open a terminal in its workspace.", detail: "" };
      case "no_terminal":
        return { title: "That terminal isn't running any more.", detail: "Open a new one." };
      case "not_built":
        return { title: "This server can't open terminals yet.", detail: "" };
    }
  }
  return failureWords(f, "Opening the terminal");
};

/** A ticket, or what refused it. */
export const askTicket = async (session: string, rows: number, cols: number, attach: string | null): Promise<{ readonly ok: true; readonly ticket: TerminalTicket } | { readonly ok: false; readonly words: Words; readonly code: string }> => {
  const r = await openTerminal(session, attach === null ? { rows, cols } : { rows, cols, attach });
  return r.ok ? { ok: true, ticket: r.data } : { ok: false, words: openRefusal(r.failure), code: r.failure.kind === "refused" ? r.failure.code : "" };
};

/** The terminal's WebSocket address, from the page's own. */
export const socketUrl = (session: string, at: Location = window.location): string => `${at.protocol === "https:" ? "wss:" : "ws:"}//${at.host}/sessions/${encodeURIComponent(session)}/terminal`;

/** What the console does with the output it hasn't drawn yet: it keeps this much of the latest, for a screen drawn afresh. */
export const KEEP_TAIL = 256 * 1024;
/** Past this much not yet drawn, the console does as the server does for a slow viewer: drops what waits, and draws the tail afresh. */
export const MAX_WAITING = 8 * 1024 * 1024;

/**
 * The output waiting for the frame to draw it, and the latest of it kept: a browser can't stop
 * reading a socket, so what the frame hasn't drawn is bounded here (docs/blood-terminals.md).
 */
export class Backlog {
  private waiting = 0;
  private tail: Uint8Array[] = [];
  private tailBytes = 0;

  /** Output came: `true` while it may go to the frame, `false` once too much waits (cut now). */
  take(bytes: Uint8Array): boolean {
    this.tail.push(bytes);
    this.tailBytes += bytes.length;
    while (this.tailBytes - (this.tail[0]?.length ?? 0) >= KEEP_TAIL && this.tail.length > 1) this.tailBytes -= this.tail.shift()?.length ?? 0;
    this.waiting += bytes.length;
    return this.waiting <= MAX_WAITING;
  }

  /** The frame drew `n` bytes. */
  drawn(n: number): void {
    this.waiting = Math.max(0, this.waiting - n);
  }

  /** The cut: what waits is dropped, and the latest kept goes to be drawn afresh. */
  cut(): Uint8Array {
    const out = new Uint8Array(this.tailBytes);
    let at = 0;
    for (const b of this.tail) {
      out.set(b, at);
      at += b.length;
    }
    const sent = out.length > KEEP_TAIL ? out.subarray(out.length - KEEP_TAIL) : out;
    // What waits now is what goes to the frame, no more.
    this.waiting = sent.length;
    return sent;
  }

  get pending(): number {
    return this.waiting;
  }
}

/** A server's control frame, as the console takes it. */
export type Control = { readonly t: "ended"; readonly why: Why; readonly status: number | null } | { readonly t: "skipped"; readonly bytes: number } | { readonly t: "replay"; readonly bytes: number } | { readonly t: "live" };

const WHYS: ReadonlySet<string> = new Set(["exit", "idle", "stopped", "moved", "access", "replaced"]);

/** A text frame from the server, if it is one the console knows; a newer one is left alone. */
export const readControl = (text: string): Control | null => {
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof v !== "object" || v === null) return null;
  const o = v as Record<string, unknown>;
  switch (o["t"]) {
    case "ended":
      return typeof o["why"] === "string" && WHYS.has(o["why"]) ? { t: "ended", why: o["why"] as Why, status: typeof o["status"] === "number" ? o["status"] : null } : null;
    case "skipped":
    case "replay":
      return typeof o["bytes"] === "number" ? { t: o["t"], bytes: o["bytes"] } : null;
    case "live":
      return { t: "live" };
    default:
      return null;
  }
};

/**
 * The 16 ANSI colours, black to bright white, for a light and for a dark terminal: each at least
 * 4.5:1 against its background, as text must be (WCAG 1.4.3), measured in terminal.test.ts.
 * Programs often print in yellow, white or a bright colour, which stock palettes leave unreadable
 * on white.
 */
export const ANSI_LIGHT: ReadonlyArray<string> = ["#1f2328", "#b42318", "#116329", "#7a5a00", "#0550ae", "#8250df", "#0b6275", "#57606a", "#5c646d", "#a40e26", "#1a6d31", "#633c01", "#0759c0", "#7a3fc2", "#166a70", "#424a53"];
export const ANSI_DARK: ReadonlyArray<string> = ["#8b949e", "#ff7b72", "#3fb950", "#d29922", "#58a6ff", "#bc8cff", "#39c5cf", "#b1bac4", "#9198a1", "#ffa198", "#56d364", "#e3b341", "#79c0ff", "#d2a8ff", "#56d4dd", "#f0f6fc"];

/** The relative luminance of an `rgb(r, g, b)` or `#rrggbb` colour (WCAG 2). */
export const luminance = (color: string): number => {
  const m = /^rgb\((\d+), (\d+), (\d+)\)$/.exec(color);
  const hex = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(color);
  const parts = m !== null ? [m[1], m[2], m[3]] : hex !== null ? [hex[1], hex[2], hex[3]].map((h) => String(Number.parseInt(h ?? "0", 16))) : ["0", "0", "0"];
  const [r, g, b] = parts.map((p) => {
    const c = Number(p) / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * (r ?? 0) + 0.7152 * (g ?? 0) + 0.0722 * (b ?? 0);
};

/** The contrast of two colours, 1 to 21. */
export const contrast = (a: string, b: string): number => {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return ((hi ?? 0) + 0.05) / ((lo ?? 0) + 0.05);
};

/** The palette for a background: the light one on a light background, the dark one on a dark. */
export const ansiFor = (background: string): ReadonlyArray<string> => (luminance(background) > 0.4 ? ANSI_LIGHT : ANSI_DARK);
