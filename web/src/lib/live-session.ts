import { conforms } from "#/api/conforms.ts";
import { EVENTS, type EventKind, SCHEMAS } from "#/api/generated.ts";

import { type Conversation, EMPTY, fold, type SessionEvent } from "./conversation.ts";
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
 * - an event of a known kind that doesn't read: following stops before its id, saying which.
 */

export type SessionStatus = "loading" | "live" | "reconnecting" | "gone" | "signed-out" | "broken";

export interface SessionState {
  readonly status: SessionStatus;
  readonly conversation: Conversation;
  readonly words: Words | null;
  readonly newer: boolean;
}

const QUIET_MS = 4_000;
const CHURN_MS = 10_000;

const resolve = (ref: string) => SCHEMAS[ref.replace("#/components/schemas/", "")];

/** The event a frame carries, if it reads: `null` for one that doesn't. */
const readEvent = (kind: EventKind, seq: number, text: string): SessionEvent | null => {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    return null;
  }
  const schema = SCHEMAS[EVENTS[kind]];
  if (schema === undefined || conforms(data, schema, resolve) !== null) return null;
  return { seq, kind, data } as SessionEvent;
};

export class LiveSession {
  private state: SessionState = { status: "loading", conversation: EMPTY, words: null, newer: false };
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

  private async run(generation: number): Promise<void> {
    const over = () => this.stopped || generation !== this.generation;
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
          this.set({ conversation: EMPTY });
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
