import type { Failure } from "#/api/client.ts";
import type { TerminalTicket } from "#/api/generated.ts";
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

/** Why a terminal ended, as the server says it (`{"t":"ended","why":…}`, `api.Ended`). */
export type Why = "exit" | "idle" | "stopped" | "moved" | "access" | "replaced";

/** The close code each ending closes with, and those of the connection itself. */
const CLOSE: Readonly<Record<number, Why>> = { 4000: "exit", 4001: "idle", 4002: "stopped", 4003: "moved", 4004: "access", 4005: "replaced" };
/** The person closed the terminal: its shell ends (and a close by another window, or by the list, is said so). */
export const CLOSE_NORMAL = 1000;
/** The console left the terminal (the session or its page left): it detaches, its shell runs on. Any close but 1000 does. */
export const CLOSE_LEFT = 4100;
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

/** What a close that wasn't an ending the server said means, in words. */
export const closeWords = (code: number, reason: string): { readonly why: Why | null; readonly status: number | null; readonly words: Words } => {
  const why = CLOSE[code] ?? null;
  if (why !== null) {
    const status = why === "exit" && /^-?\d+$/.test(reason.trim()) ? Number(reason.trim()) : null;
    return { why, status, words: endedWords(why, status) };
  }
  // Ours is never read: a 1000 the server sends is another's close, from another window or the list.
  if (code === CLOSE_NORMAL) return { why: null, status: null, words: { title: "The terminal was closed.", detail: "It was closed from another window." } };
  if (code === CLOSE_FAILED) return { why: null, status: null, words: { title: "The terminal failed on the server.", detail: "Open a new one." } };
  return { why: null, status: null, words: { title: "The connection to the terminal dropped.", detail: "The shell may still be running on its machine." } };
};

/**
 * Whether a close is the line dropping, not an ending the server said: the connection lost (1006,
 * or none, 1005), the server going away (1001, a restart) or failing (1011, the machine's line
 * gone). The pane attaches again to the same terminal, as the command line's shell does; the
 * shell runs on.
 */
export const drops = (code: number): boolean => code === 1001 || code === 1005 || code === CLOSE_LOST || code === CLOSE_FAILED;

/** How long a line attached to again stays up before its drop counts as a new one (tried at once), not as one more failed try. */
export const STEADY_MS = 5_000;

/** How long a pane whose line dropped tries to attach again, and the waits between its tries. */
export const RECONNECT_MS = 60_000;
const WAITS: ReadonlyArray<number> = [1_000, 2_000, 4_000, 8_000, 15_000];
/** The wait before try `n` after the first (at once), growing to 15 s. */
export const reconnectWait = (n: number): number => WAITS[Math.min(n, WAITS.length - 1)] ?? 15_000;

/**
 * A title worth its tab's room: what a program sets (`vim`, `htop`, a dev server), never the
 * shell's own `user@host: directory`, which every prompt sets and the tab already says. "" for none.
 */
export const usefulTitle = (title: string): string => {
  const t = title.trim();
  return /^[^\s@]+@[^\s:]+:\s?\S*$/.test(t) ? "" : t;
};

/** What a pane whose line dropped says. */
export const LOST: Words = { title: "Connection lost. Reconnecting…", detail: "" };
export const GAVE_UP: Words = { title: "Couldn't reconnect. The shell keeps running for 10 minutes.", detail: "" };
export const ENDED_WHILE_LOST: Words = { title: "The shell ended while the connection was down.", detail: "" };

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

/**
 * Whether a refused attach, while a dropped line is attached to again, is one more try: no answer,
 * the workspace not running yet (a server started again hears its nodes' hellos first), the
 * server unable just now (503) or asking for fewer asks (429). Anything else it said (the terminal
 * gone, not the owner's, a stand-in) is an end.
 */
export const passes = (f: Failure): boolean => f.kind !== "refused" || f.code === "not_running" || f.status === 503 || f.status === 429;

/** A ticket, or what refused it, and whether that is worth another try while attaching again. */
export const askTicket = async (session: string, rows: number, cols: number, attach: string | null): Promise<{ readonly ok: true; readonly ticket: TerminalTicket } | { readonly ok: false; readonly words: Words; readonly code: string; readonly passes: boolean }> => {
  const r = await openTerminal(session, attach === null ? { rows, cols } : { rows, cols, attach });
  return r.ok ? { ok: true, ticket: r.data } : { ok: false, words: openRefusal(r.failure), code: r.failure.kind === "refused" ? r.failure.code : "", passes: passes(r.failure) };
};

/** The terminal's WebSocket address, from the page's own. */
export const socketUrl = (session: string, at: Location = window.location): string => `${at.protocol === "https:" ? "wss:" : "ws:"}//${at.host}/sessions/${encodeURIComponent(session)}/terminal`;

/** The most the frame is given and hasn't drawn yet; the rest the console holds. */
export const WINDOW = 1 << 20;
/** The most one piece given to the frame holds. */
export const PIECE = 64 * 1024;
/** Past this much held, the console does as the server does for a slow viewer: drops what it holds, and attaches again, for the screen as it is now. */
export const MAX_HELD = 8 * 1024 * 1024;

/** What goes to the frame: output of an epoch, or a screen started afresh. */
export type Give = { readonly t: "out"; readonly data: Uint8Array; readonly epoch: number } | { readonly t: "reset" };

/**
 * The output on its way to the frame (docs/blood-terminals.md, "The console"). A browser can't stop
 * reading a socket, so the console bounds it: the frame is given at most `WINDOW` it hasn't drawn,
 * whatever its epoch (each start afresh is a new one), and the console holds the rest. Past
 * `MAX_HELD` held, it drops what it holds and says so (`over`): the pane attaches again, and the
 * node replays the screen as it is, its modes in force with it (the alternate screen, a hidden
 * cursor, bracketed paste, application keys), which a tail kept here could not set again. From a
 * replay until the frame has drawn all of it, the terminal's answers to old questions in it
 * (`ESC[6n`, `ESC[c`) are not sent: `quiet`.
 */
export class Backlog {
  private epoch = 0;
  /** Given to the frame and not drawn, of every epoch. */
  private given = 0;
  private held: Uint8Array[] = [];
  private heldBytes = 0;
  /** Of this epoch: bytes taken, bytes drawn, and drawn up to where quiet ends. */
  private taken = 0;
  private drawnBytes = 0;
  private quietTo = 0;
  private replaying = false;

  /** Output came. `over` when it made too much held: what was held is dropped, and the pane attaches again. */
  take(bytes: Uint8Array): { readonly give: Give[]; readonly over: boolean } {
    this.hold(bytes);
    this.taken += bytes.length;
    if (this.heldBytes > MAX_HELD) {
      this.held = [];
      this.heldBytes = 0;
      return { give: [], over: true };
    }
    const give: Give[] = [];
    this.pump(give);
    return { give, over: false };
  }

  /** The frame drew `bytes` of `epoch`: more may go. */
  drawn(bytes: number, epoch: number): Give[] {
    this.given = Math.max(0, this.given - bytes);
    if (epoch === this.epoch) this.drawnBytes += bytes;
    const give: Give[] = [];
    this.pump(give);
    return give;
  }

  /** The server skipped output for this viewer: what is held goes, and the screen starts afresh. */
  skipped(): Give[] {
    const give: Give[] = [];
    this.afresh(give);
    return give;
  }

  /** The server replays the shell's recent output: afresh, and quiet until `live` and all of it drawn. */
  replay(): Give[] {
    const give = this.skipped();
    this.replaying = true;
    return give;
  }

  /** What follows is the shell's as it comes: quiet only until what came before is drawn. */
  live(): void {
    if (!this.replaying) return;
    this.replaying = false;
    this.quietTo = this.taken;
  }

  /** Whether what the frame says was typed is the terminal answering old output, and not sent. */
  get quiet(): boolean {
    return this.replaying || this.drawnBytes < this.quietTo;
  }

  /** Given to the frame and not drawn. */
  get waiting(): number {
    return this.given;
  }

  /** Held by the console, not yet given. */
  get holding(): number {
    return this.heldBytes;
  }

  private hold(bytes: Uint8Array): void {
    if (bytes.length <= PIECE) this.held.push(bytes);
    else for (let at = 0; at < bytes.length; at += PIECE) this.held.push(bytes.slice(at, at + PIECE));
    this.heldBytes += bytes.length;
  }

  private afresh(give: Give[]): void {
    this.epoch += 1;
    this.held = [];
    this.heldBytes = 0;
    this.taken = 0;
    this.drawnBytes = 0;
    this.quietTo = 0;
    give.push({ t: "reset" });
  }

  private pump(give: Give[]): void {
    while (this.held.length > 0 && this.given < WINDOW) {
      const data = this.held.shift();
      if (data === undefined) break;
      this.heldBytes -= data.length;
      this.given += data.length;
      give.push({ t: "out", data, epoch: this.epoch });
    }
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
