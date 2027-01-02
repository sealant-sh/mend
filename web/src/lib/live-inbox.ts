import { conforms } from "#/api/conforms.ts";
import type { Failure } from "#/api/client.ts";
import { FEED, SCHEMAS, type SessionSummary, type SummaryList } from "#/api/generated.ts";

import { backoffMs, SseParser } from "./sse.ts";
import { failureWords, type Words } from "./words.ts";

/**
 * The session list of one tab, kept right as the server changes it (docs/blood-phase4.md, 4.2a):
 * the list read whole (`GET /summaries`), with the cursor taken before it was read, then followed
 * from that cursor (`GET /summaries/feed`). Each frame is the row as committed when the server read
 * it, and frames for a session never go back in time, so a frame replaces the row it names; a
 * `session.gone` takes it out (deleted, or no longer seen). The feed is read with `fetch`, so the
 * page sets `Last-Event-ID` itself and sees each answer's status:
 *
 * - a connection lost, or the server restarted: tried again from the last frame's id, after 1, 2,
 *   4, 8 and then 16 s; "Reconnecting" shows only after 4 s of it;
 * - `409 cursor_stale` (a restore came between), or a stream the server ended (access changed):
 *   the list is read again whole, and followed from its new cursor;
 * - `401`: nobody is signed in here any more, which the page says;
 * - a frame of a kind this version doesn't know: a newer server's, skipped;
 * - a frame of a known kind that doesn't read: following stops, saying which frame, and the list
 *   keeps what it had.
 */

export type InboxStatus = "loading" | "live" | "reconnecting" | "signed-out" | "failed" | "broken";

export interface InboxState {
  readonly status: InboxStatus;
  readonly sessions: ReadonlyMap<string, SessionSummary>;
  /** What failed, for `failed` and `broken`. */
  readonly words: Words | null;
  /** Whether a frame of a kind this version doesn't know arrived: the server is newer. */
  readonly newer: boolean;
}

/** The most sessions the list reads: pages of 500, ten at most. */
const PAGE = 500;
const PAGES = 10;
/** How long a reconnect goes on before the list says so. */
const QUIET_MS = 4_000;

/**
 * A stream that ends sooner than this after it opened churns: a server or a proxy that keeps
 * closing it would otherwise have every open tab read the whole list in a tight loop.
 */
const CHURN_MS = 10_000;

const resolve = (ref: string) => SCHEMAS[ref.replace("#/components/schemas/", "")];

const readSummary = (v: unknown): v is SessionSummary => {
  const schema = SCHEMAS["SessionSummary"];
  return schema !== undefined && conforms(v, schema, resolve) === null;
};

export class LiveInbox {
  private state: InboxState = { status: "loading", sessions: new Map(), words: null, newer: false };
  private readonly listeners = new Set<() => void>();
  private abort: AbortController | null = null;
  private lastId: string | null = null;
  private failures = 0;
  /** Streams in a row that ended soon after they opened, or were refused with 400: the list waits before it is read again. */
  private churn = 0;
  private stopped = false;
  private quietTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private readonly fetcher: typeof fetch = (...a) => fetch(...a),
    private readonly sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
    private readonly now: () => number = Date.now,
  ) {}

  subscribe = (l: () => void): (() => void) => {
    this.listeners.add(l);
    return () => this.listeners.delete(l);
  };

  snapshot = (): InboxState => this.state;

  private set(next: Partial<InboxState>) {
    this.state = { ...this.state, ...next };
    for (const l of this.listeners) l();
  }

  private upsert(s: SessionSummary) {
    const sessions = new Map(this.state.sessions);
    sessions.set(s.id, s);
    this.set({ sessions });
  }

  /** A row as an answer of the server's gave it (a mark): the feed's next frame settles it. */
  apply(s: SessionSummary) {
    this.upsert(s);
  }

  /**
   * A new name the server took for session `id`: only the title of the row the list holds now,
   * so a newer row the feed brought while the rename was out keeps all else it says. Nothing for a
   * row that is gone. The feed's next frame settles it.
   */
  retitle(id: string, title: string) {
    const now = this.state.sessions.get(id);
    if (now === undefined || now.title === title) return;
    this.upsert({ ...now, title });
  }

  start() {
    this.stopped = false;
    void this.run();
  }

  stop() {
    this.stopped = true;
    this.abort?.abort();
    if (this.quietTimer !== null) clearTimeout(this.quietTimer);
  }

  /** Reads the whole list, and the cursor to follow it from. */
  private async load(signal: AbortSignal): Promise<{ readonly cursor: string } | { readonly failure: Failure }> {
    const sessions = new Map<string, SessionSummary>();
    let cursor: string | null = null;
    let after = "";
    for (let page = 0; page < PAGES; page += 1) {
      let response: Response;
      try {
        response = await this.fetcher(`/summaries?limit=${PAGE}${after === "" ? "" : `&after=${encodeURIComponent(after)}`}`, { credentials: "same-origin", cache: "no-store", signal, headers: { Accept: "application/json" } });
      } catch {
        return { failure: { kind: "unreachable" } };
      }
      const body = (await response.json().catch(() => undefined)) as unknown;
      if (!response.ok) {
        const e = body as { error?: unknown; message?: unknown } | undefined;
        return { failure: { kind: "refused", status: response.status, code: typeof e?.error === "string" ? e.error : "", message: typeof e?.message === "string" ? e.message : "", retryAfter: null } };
      }
      const schema = SCHEMAS["SummaryList"];
      if (schema === undefined || conforms(body, schema, resolve) !== null) return { failure: { kind: "unreadable", status: response.status } };
      const list = body as SummaryList;
      // The first page's cursor was taken before any of the list was read: frames after it cover
      // whatever the later pages read newer.
      cursor ??= list.cursor;
      for (const s of list.sessions) sessions.set(s.id, s);
      if (list.next === "") break;
      after = list.next;
    }
    this.set({ sessions });
    return { cursor: cursor ?? "" };
  }

  private reconnecting() {
    if (this.quietTimer !== null || this.state.status === "reconnecting") return;
    this.quietTimer = setTimeout(() => {
      this.quietTimer = null;
      // Only a list that was live is reconnecting: a first read that keeps failing says so in its
      // own words, and those stay.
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

  private async run(): Promise<void> {
    let cursor: string | null = null;
    while (!this.stopped) {
      this.abort = new AbortController();
      const signal = this.abort.signal;
      if (cursor === null) {
        // A feed that keeps ending at once is read again only after a wait, longer each time.
        if (this.churn > 0) {
          await this.sleep(backoffMs(this.churn - 1));
          if (this.stopped) return;
        }
        const loaded = await this.load(signal);
        if (this.stopped) return;
        if ("failure" in loaded) {
          if (loaded.failure.kind === "refused" && loaded.failure.status === 401) return this.set({ status: "signed-out" });
          if (this.state.status === "loading" && this.failures >= 2) this.set({ status: "failed", words: failureWords(loaded.failure, "Reading your sessions") });
          this.failures += 1;
          this.reconnecting();
          await this.sleep(backoffMs(this.failures - 1));
          continue;
        }
        cursor = loaded.cursor;
        this.lastId = null;
        this.live();
      }
      const ended = await this.follow(cursor, signal);
      if (this.stopped) return;
      switch (ended) {
        case "stale":
          cursor = null;
          continue;
        case "signed-out":
          return this.set({ status: "signed-out" });
        case "broken":
          return;
        case "lost":
          this.failures += 1;
          this.reconnecting();
          await this.sleep(backoffMs(this.failures - 1));
          continue;
      }
    }
  }

  /** Follows the feed until it ends: how it ended. A stale end counts toward `churn` when it came soon. */
  private async follow(cursor: string, signal: AbortSignal): Promise<"stale" | "signed-out" | "broken" | "lost"> {
    const opened = this.now();
    const ended = await this.followOnce(cursor, signal);
    if (ended.how === "stale") this.churn = ended.soon ? this.churn + 1 : 0;
    else if (ended.how === "lost" && this.now() - opened >= CHURN_MS) this.churn = 0;
    return ended.how;
  }

  private async followOnce(cursor: string, signal: AbortSignal): Promise<{ readonly how: "stale" | "signed-out" | "broken" | "lost"; readonly soon: boolean }> {
    const opened = this.now();
    const how = await this.stream(cursor, signal);
    if (how === "refused-400") return { how: "stale", soon: true };
    // A first 409 is a restore that came between: read again at once. Another in a row churns.
    if (how === "refused-409") return { how: "stale", soon: this.churn > 0 };
    return { how, soon: this.now() - opened < CHURN_MS };
  }

  private async stream(cursor: string, signal: AbortSignal): Promise<"stale" | "signed-out" | "broken" | "lost" | "refused-400" | "refused-409"> {
    let response: Response;
    try {
      response = await this.fetcher(`/summaries/feed?cursor=${encodeURIComponent(cursor)}`, {
        credentials: "same-origin",
        cache: "no-store",
        signal,
        headers: { Accept: "text/event-stream", ...(this.lastId === null ? {} : { "Last-Event-ID": this.lastId }) },
      });
    } catch {
      return "lost";
    }
    if (response.status === 401) return "signed-out";
    if (response.status === 400) return "refused-400";
    if (response.status === 409) return "refused-409";
    if (!response.ok || response.body === null) return "lost";
    this.live();
    const parser = new SseParser();
    const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        for (const frame of parser.push(value)) {
          const kind = frame.event as keyof typeof FEED;
          if (!(kind in FEED)) {
            if (!this.state.newer) this.set({ newer: true });
            if (frame.id !== null) this.lastId = frame.id;
            continue;
          }
          let data: unknown;
          try {
            data = JSON.parse(frame.data);
          } catch {
            data = undefined;
          }
          if (kind === "session.summary") {
            if (!readSummary(data)) return this.broke(frame.event, frame.id);
            this.upsert(data);
          } else {
            const id = (data as { id?: unknown } | undefined)?.id;
            if (typeof id !== "string") return this.broke(frame.event, frame.id);
            const sessions = new Map(this.state.sessions);
            sessions.delete(id);
            this.set({ sessions });
          }
          // The cursor moves past a frame only once it is applied.
          if (frame.id !== null) this.lastId = frame.id;
        }
      }
    } catch {
      return "lost";
    }
    // The server ended the stream: what this person may list changed. Read it again.
    return "stale";
  }

  private broke(kind: string, id: string | null): "broken" {
    this.set({
      status: "broken",
      words: {
        title: "The session list stopped following the server.",
        detail: `Mend couldn't read a ${kind} change${id === null ? "" : ` (${id.slice(0, 12)})`}. The list shows what it had; sessions go on. Reload the page to read it again.`,
      },
    });
    return "broken";
  }
}
