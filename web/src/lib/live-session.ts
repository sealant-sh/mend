import { conforms } from "#/api/conforms.ts";
import { EVENTS, type EventKind, SCHEMAS } from "#/api/generated.ts";

import { type Conversation, EMPTY, fold, prepend, type SessionEvent } from "./conversation.ts";
import { backoffMs, SseParser } from "./sse.ts";
import type { Words } from "./words.ts";

/**
 * One session's record, followed live (`GET /sessions/{id}/events`, docs/blood-api.md "Events"),
 * and folded into its conversation (conversation.ts). Read with `fetch`, so the page sets
 * `Last-Event-ID` itself and sees each answer's status:
 *
 * - a connection lost, or the server restarted: followed again from the last event's id, after 1,
 *   2, 4, 8 and then 16 s; "Reconnecting" shows only after 4 s of it, and never hides the page;
 * - a stream that keeps ending soon after it opened is followed again only after a wait that grows;
 * - `404`: the session is gone, or no longer the person's to see; `401`: nobody is signed in here;
 * - `400` (an id ahead of the record: another database): read again from the start;
 * - an event of a kind this version doesn't know: a newer server's, skipped, its id kept;
 * - an event of a known kind that doesn't read: following stops before its id, saying which; but
 *   a request whose ask to publish alone doesn't read is kept without the ask (`withoutPublish`).
 */

export type SessionStatus = "loading" | "live" | "reconnecting" | "gone" | "signed-out" | "broken";

export interface SessionState {
  readonly status: SessionStatus;
  readonly conversation: Conversation;
  readonly words: Words | null;
  readonly newer: boolean;
  /** Whether turns older than those shown are left to read ("Show earlier turns"). */
  readonly earlier: boolean;
  /** An earlier page being read, or what stopped it. */
  readonly reading: "idle" | "reading" | "failed";
}

/** How many turns a page opens with, and reads at a time going back: the newest first. */
export const WINDOW = 10;

const QUIET_MS = 4_000;
const CHURN_MS = 10_000;

const resolve = (ref: string) => SCHEMAS[ref.replace("#/components/schemas/", "")];

/** The event a frame carries, if it reads: `null` for one that doesn't. */
export const readEvent = (kind: EventKind, seq: number, text: string): SessionEvent | null => {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    return null;
  }
  const schema = SCHEMAS[EVENTS[kind]];
  if (schema === undefined) return null;
  if (conforms(data, schema, resolve) === null) return { seq, kind, data } as SessionEvent;
  return kind === "turn.request" ? withoutPublish(seq, data, schema) : null;
};

/**
 * A request whose ask to publish doesn't read (a newer shape, a server that failed to encode it):
 * the request itself, without the ask, so its card says it can't be shown or accepted here and
 * offers only no, rather than the stream stopping, or an ordinary approval's yes that pushes.
 */
const withoutPublish = (seq: number, data: unknown, schema: NonNullable<(typeof SCHEMAS)[string]>): SessionEvent | null => {
  if (data === null || typeof data !== "object" || !("request" in data)) return null;
  const request = (data as { request: unknown }).request;
  if (request === null || typeof request !== "object" || !("publish" in request)) return null;
  const { publish: _dropped, ...rest } = request as Record<string, unknown>;
  const stripped = { ...(data as Record<string, unknown>), request: rest };
  if (conforms(stripped, schema, resolve) !== null) return null;
  return { seq, kind: "turn.request", data: stripped } as SessionEvent;
};

export class LiveSession {
  private state: SessionState = { status: "loading", conversation: EMPTY, words: null, newer: false, earlier: false, reading: "idle" };
  /** Each turn's first event, oldest first, as the session's detail gave them when the page opened. */
  private firsts: number[] = [];
  /** The last event not yet read going back: everything up to it is older than what is shown. */
  private upto = 0;
  private opened = false;
  private readonly listeners = new Set<() => void>();
  private abort: AbortController | null = null;
  /** The last event's id the stream gave, folded or skipped: where it follows on from. */
  private lastId: string | null = null;
  private failures = 0;
  private churn = 0;
  private stopped = false;
  /** Each start's number: a loop of an earlier start, stopped and started again, ends. */
  private generation = 0;
  private quietTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private readonly id: string,
    private readonly fetcher: typeof fetch = (...a) => fetch(...a),
    private readonly sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
    private readonly now: () => number = Date.now,
  ) {}

  subscribe = (l: () => void): (() => void) => {
    this.listeners.add(l);
    return () => this.listeners.delete(l);
  };

  snapshot = (): SessionState => this.state;

  private set(next: Partial<SessionState>) {
    this.state = { ...this.state, ...next };
    for (const l of this.listeners) l();
  }

  start() {
    this.stopped = false;
    this.generation += 1;
    void this.run(this.generation);
  }

  stop() {
    this.stopped = true;
    this.abort?.abort();
    if (this.quietTimer !== null) clearTimeout(this.quietTimer);
  }

  private reconnecting() {
    if (this.quietTimer !== null) return;
    this.quietTimer = setTimeout(() => {
      this.quietTimer = null;
      if (!this.stopped && this.failures > 0 && this.state.status === "live") this.set({ status: "reconnecting" });
    }, QUIET_MS);
  }

  private live() {
    this.failures = 0;
    if (this.quietTimer !== null) {
      clearTimeout(this.quietTimer);
      this.quietTimer = null;
    }
    if (this.state.status !== "live") this.set({ status: "live", words: null });
  }

  /**
   * Where the page starts: the first event of the last `WINDOW` turns, by the session's detail
   * (`GET /sessions/{id}`), or of the oldest turn not settled, if that is earlier: a turn running,
   * and a request waiting in it, behind more than `WINDOW` queued prompts are on the page. Older
   * turns wait for "Show earlier turns". A detail that can't be read starts from the beginning,
   * which is slower but whole.
   */
  private async open(signal: AbortSignal) {
    if (this.opened) return;
    this.opened = true;
    // The first event of the oldest turn not settled; none is Infinity.
    let open = Number.POSITIVE_INFINITY;
    try {
      const r = await this.fetcher(`/sessions/${encodeURIComponent(this.id)}`, { credentials: "same-origin", cache: "no-store", signal, headers: { Accept: "application/json" } });
      if (!r.ok) return;
      const detail = (await r.json()) as { readonly turns?: ReadonlyArray<{ readonly first_seq?: number; readonly phase?: string }> };
      const turns = (detail.turns ?? []).flatMap((t) => (typeof t.first_seq === "number" && t.first_seq > 0 ? [{ first: t.first_seq, open: typeof t.phase === "string" && t.phase !== "settled" }] : []));
      this.firsts = turns.map((t) => t.first).sort((a, b) => a - b);
      open = Math.min(...turns.filter((t) => t.open).map((t) => t.first));
    } catch {
      return;
    }
    if (this.firsts.length <= WINDOW) return;
    const start = Math.min(this.firsts[this.firsts.length - WINDOW] ?? 1, open);
    if (start <= (this.firsts[0] ?? 1)) return;
    this.upto = start - 1;
    this.lastId = String(this.upto);
    this.set({ conversation: { ...EMPTY, lastSeq: this.upto }, earlier: true });
  }

  /** Reads the `WINDOW` turns before those shown, a page of the record at a time, and puts them in front. */
  async loadEarlier(): Promise<void> {
    if (!this.state.earlier || this.state.reading === "reading") return;
    const shownFrom = this.upto + 1;
    const before = this.firsts.filter((f) => f < shownFrom);
    const from = before.length > WINDOW ? (before[before.length - WINDOW] ?? 1) : 1;
    this.set({ reading: "reading" });
    let older: Conversation = { ...EMPTY, lastSeq: from - 1 };
    let after = from - 1;
    try {
      for (;;) {
        const r = await this.fetcher(`/sessions/${encodeURIComponent(this.id)}/record?after=${after}&upto=${this.upto}`, { credentials: "same-origin", cache: "no-store", headers: { Accept: "application/json" } });
        if (!r.ok) throw new Error(`status ${r.status}`);
        const page = (await r.json()) as { readonly events?: ReadonlyArray<{ readonly seq: number; readonly event: string; readonly data: unknown }>; readonly more?: boolean };
        for (const raw of page.events ?? []) {
          if (raw.event in EVENTS) {
            const e = readEvent(raw.event as EventKind, raw.seq, JSON.stringify(raw.data));
            if (e === null) throw new Error(`${raw.event} ${raw.seq}`);
            older = fold(older, e);
          }
          after = raw.seq;
        }
        if (page.more !== true || (page.events ?? []).length === 0) break;
      }
    } catch {
      this.set({ reading: "failed" });
      return;
    }
    this.upto = from - 1;
    this.set({ conversation: prepend(older, this.state.conversation), earlier: this.upto > 0, reading: "idle" });
  }

  private async run(generation: number): Promise<void> {
    const over = () => this.stopped || generation !== this.generation;
    if (!this.opened) {
      this.abort = new AbortController();
      await this.open(this.abort.signal);
      if (over()) return;
    }
    while (!over()) {
      if (this.churn > 0) {
        await this.sleep(backoffMs(this.churn - 1));
        if (over()) return;
      }
      this.abort = new AbortController();
      const opened = this.now();
      const ended = await this.follow(this.abort.signal);
      if (over()) return;
      switch (ended) {
        case "gone":
          return this.set({ status: "gone" });
        case "signed-out":
          return this.set({ status: "signed-out" });
        case "broken":
          return;
        case "ahead":
          // Another database's ids: the record is read again from its start.
          this.lastId = null;
          this.upto = 0;
          this.set({ conversation: EMPTY, earlier: false });
          this.churn += 1;
          continue;
        case "ended":
          this.churn = this.now() - opened < CHURN_MS ? this.churn + 1 : 0;
          continue;
        case "lost":
          if (this.now() - opened >= CHURN_MS) this.churn = 0;
          this.failures += 1;
          this.reconnecting();
          await this.sleep(backoffMs(this.failures - 1));
          continue;
      }
    }
  }

  private async follow(signal: AbortSignal): Promise<"ended" | "lost" | "gone" | "signed-out" | "broken" | "ahead"> {
    let response: Response;
    try {
      response = await this.fetcher(`/sessions/${encodeURIComponent(this.id)}/events`, {
        credentials: "same-origin",
        cache: "no-store",
        signal,
        headers: { Accept: "text/event-stream", ...(this.lastId === null ? {} : { "Last-Event-ID": this.lastId }) },
      });
    } catch {
      return "lost";
    }
    if (response.status === 401) return "signed-out";
    if (response.status === 404) return "gone";
    if (response.status === 400) return "ahead";
    if (!response.ok || response.body === null) return "lost";
    this.live();
    const parser = new SseParser();
    const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        let conversation = this.state.conversation;
        for (const frame of parser.push(value)) {
          const seq = frame.id === null ? Number.NaN : Number(frame.id);
          if (!(frame.event in EVENTS)) {
            if (!this.state.newer) this.set({ newer: true });
            if (frame.id !== null) this.lastId = frame.id;
            continue;
          }
          const e = Number.isInteger(seq) ? readEvent(frame.event as EventKind, seq, frame.data) : null;
          if (e === null) {
            if (conversation !== this.state.conversation) this.set({ conversation });
            return this.broke(frame.event, frame.id);
          }
          conversation = fold(conversation, e);
          // The cursor moves past an event only once it is folded.
          this.lastId = frame.id;
        }
        // One redraw for each chunk read, not each event: a long record replays in a few.
        if (conversation !== this.state.conversation) this.set({ conversation });
      }
    } catch {
      return "lost";
    }
    return "ended";
  }

  private broke(kind: string, id: string | null): "broken" {
    this.set({
      status: "broken",
      words: {
        title: "This page stopped following the session.",
        detail: `Mend couldn't read a ${kind} event${id === null ? "" : ` (number ${id})`}. The page shows what it had; the session goes on. Reload the page to read it again.`,
      },
    });
    return "broken";
  }
}
