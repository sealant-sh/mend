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
      return { title: "The workspace stopped, so its terminals closed.", detail: "Files you changed in the repository were saved with the workspace." };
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
        return { title: "The workspace isn't running.", detail: "Send a message to start it, then open a terminal here." };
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
export const askTicket = async (session: string, rows: number, cols: number, attach: string | null): Promise<{ readonly ok: true; readonly ticket: TerminalTicket } | { readonly ok: false; readonly words: Words }> => {
  const r = await openTerminal(session, attach === null ? { rows, cols } : { rows, cols, attach });
  return r.ok ? { ok: true, ticket: r.data } : { ok: false, words: openRefusal(r.failure) };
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
    this.waiting = out.length;
    return out.length > KEEP_TAIL ? out.subarray(out.length - KEEP_TAIL) : out;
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
