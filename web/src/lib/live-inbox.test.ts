// @vitest-environment node
import { describe, expect, it } from "vitest";

import type { SessionSummary } from "#/api/generated.ts";

import { LiveInbox } from "./live-inbox.ts";

const summary = (id: string, title: string): SessionSummary =>
  ({
    id,
    project_id: "p",
    project_name: "checkout",
    title,
    owner_id: "ada",
    owner_name: "Ada",
    agent: "codex",
    state: "running",
    waiting_on: "",
    waiting_reason: "",
    active_at: "",
    created_at: "2027-01-02T10:00:00Z",
    last_outcome: "",
    added: 0,
    removed: 0,
    files: 0,
    landing: "",
    done_at: "",
    snoozed_until: "",
    save: "live",
  }) as SessionSummary;

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

const stream = (text: string) =>
  new Response(
    new ReadableStream({
      start(c) {
        c.enqueue(new TextEncoder().encode(text));
        c.close();
      },
    }),
    { status: 200, headers: { "Content-Type": "text/event-stream" } },
  );

/** A fake server: each request takes the next answer, and is written down. */
const serve = (answers: Array<() => Response>) => {
  const asked: Array<{ url: string; lastId: string | null }> = [];
  const fetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    asked.push({ url: String(input), lastId: headers.get("Last-Event-ID") });
    const next = answers.shift();
    if (next === undefined) return new Promise<Response>(() => {});
    return next();
  }) as typeof fetch;
  return { fetcher, asked };
};

const settle = async (inbox: LiveInbox, ok: () => boolean) => {
  for (let i = 0; i < 200 && !ok(); i += 1) await new Promise((r) => setTimeout(r, 5));
  expect(ok()).toBe(true);
  inbox.stop();
};

describe("the live session list", () => {
  it("reads the list, then applies the feed's frames by id, and skips a kind it doesn't know", async () => {
    const { fetcher } = serve([
      () => json(200, { sessions: [summary("a", "first"), summary("b", "second")], next: "", cursor: "c0" }),
      () => stream('id: c1\nevent: session.summary\ndata: ' + JSON.stringify(summary("a", "renamed")) + '\n\nid: c2\nevent: session.gone\ndata: {"id":"b"}\n\nid: c3\nevent: session.future\ndata: {}\n\n'),
    ]);
    const inbox = new LiveInbox(fetcher, async () => {});
    inbox.start();
    await settle(inbox, () => inbox.snapshot().newer);
    const s = inbox.snapshot();
    expect([...s.sessions.values()].map((x) => x.title)).toEqual(["renamed"]);
    expect(s.status).toBe("live");
  });

  it("a rename changes only the title of the row it holds now: a newer row that came while it was out keeps its state", async () => {
    const { fetcher } = serve([() => json(200, { sessions: [summary("a", "first")], next: "", cursor: "c0" })]);
    const inbox = new LiveInbox(fetcher, async () => {});
    inbox.start();
    await settle(inbox, () => inbox.snapshot().sessions.has("a"));
    const pressed = inbox.snapshot().sessions.get("a");
    expect(pressed?.state).toBe("running");
    // While the rename is out, the feed brings the turn's end.
    inbox.apply({ ...summary("a", "first"), state: "completed", last_outcome: "completed" });
    inbox.retitle("a", "Cart rounding");
    const now = inbox.snapshot().sessions.get("a");
    expect(now?.title).toBe("Cart rounding");
    expect(now?.state).toBe("completed");
    expect(now?.last_outcome).toBe("completed");
    // A row that is gone stays gone.
    inbox.retitle("gone", "anything");
    expect(inbox.snapshot().sessions.has("gone")).toBe(false);
  });

  it("reads the list again when the cursor is stale, and when the server ends the feed", async () => {
    const { fetcher, asked } = serve([
      () => json(200, { sessions: [], next: "", cursor: "c0" }),
      () => json(409, { error: "cursor_stale", message: "a restore came in between" }),
      () => json(200, { sessions: [summary("a", "after the restore")], next: "", cursor: "c9" }),
      () => stream("id: c10\nevent: session.summary\ndata: " + JSON.stringify(summary("b", "new")) + "\n\n"),
      () => {
        throw new TypeError("connection reset");
      },
    ]);
    const inbox = new LiveInbox(fetcher, async () => {});
    inbox.start();
    await settle(inbox, () => asked.length >= 5);
    // The feed after the restore ended: the list is read again (and that read, dropped, is tried again).
    expect(asked.slice(0, 5).map((a) => a.url.split("?")[0])).toEqual(["/summaries", "/summaries/feed", "/summaries", "/summaries/feed", "/summaries"]);
    expect(asked[1]?.url).toContain("cursor=c0");
    expect(asked[3]?.url).toContain("cursor=c9");
  });

  it("waits longer each time before reading the list again when the feed keeps closing at once, or is refused with 400", async () => {
    const list = () => json(200, { sessions: [], next: "", cursor: "c0" });
    const { fetcher, asked } = serve([list, () => stream(""), list, () => stream(""), list, () => json(400, { error: "invalid", message: "a cursor this server cannot read" }), list, () => stream("")]);
    const waits: number[] = [];
    const inbox = new LiveInbox(fetcher, async (ms) => void waits.push(ms), () => 0);
    inbox.start();
    await settle(inbox, () => asked.length >= 8);
    // A wait before each read after the first, growing: after a quick end, a quick end, a 400.
    expect(waits.length).toBeGreaterThanOrEqual(3);
    expect(waits[0]).toBeGreaterThanOrEqual(1000);
    expect(waits[1]).toBeGreaterThanOrEqual(2000);
    expect(waits[2]).toBeGreaterThanOrEqual(4000);
  });

  it("reads the list again at once after a stream that stayed open, and after a first 409", async () => {
    let t = 0;
    const list = () => json(200, { sessions: [], next: "", cursor: "c0" });
    const long = () => {
      t += 60_000;
      return stream("");
    };
    const { fetcher, asked } = serve([list, long, list, () => json(409, { error: "cursor_stale", message: "a restore came in between" }), list]);
    const waits: number[] = [];
    const inbox = new LiveInbox(fetcher, async (ms) => void waits.push(ms), () => t);
    inbox.start();
    await settle(inbox, () => asked.length >= 5);
    expect(waits).toEqual([]);
  });

  it("keeps saying the list can't be read, never Reconnecting, while a first read keeps failing", async () => {
    const refused = () => json(500, { error: "internal", message: "the server could not answer" });
    const { fetcher, asked } = serve([refused, refused, refused, refused, refused, refused]);
    const inbox = new LiveInbox(fetcher, () => new Promise((r) => setTimeout(r, 1_500)));
    inbox.start();
    // Past the four seconds after which a live list would say Reconnecting.
    for (let i = 0; i < 160 && asked.length < 5; i += 1) await new Promise((r) => setTimeout(r, 50));
    expect(inbox.snapshot().status).toBe("failed");
    inbox.stop();
  }, 15_000);

  it("follows on from the last frame's id after a drop, not from the start", async () => {
    const { fetcher, asked } = serve([
      () => json(200, { sessions: [], next: "", cursor: "c0" }),
      () => {
        // A stream that delivers one frame, then breaks.
        let pulls = 0;
        return new Response(
          new ReadableStream({
            pull(c) {
              pulls += 1;
              if (pulls === 1) c.enqueue(new TextEncoder().encode("id: c5\nevent: session.summary\ndata: " + JSON.stringify(summary("a", "x")) + "\n\n"));
              else c.error(new Error("reset"));
            },
          }),
          { status: 200 },
        );
      },
    ]);
    const inbox = new LiveInbox(fetcher, async () => {});
    inbox.start();
    await settle(inbox, () => asked.length >= 3);
    expect(asked[2]?.lastId).toBe("c5");
  });

  it("stops at a frame of a known kind it cannot read, without moving past it", async () => {
    const { fetcher, asked } = serve([
      () => json(200, { sessions: [summary("a", "kept")], next: "", cursor: "c0" }),
      () => stream('id: c1\nevent: session.summary\ndata: {"id":"a"}\n\n'),
    ]);
    const inbox = new LiveInbox(fetcher, async () => {});
    inbox.start();
    await settle(inbox, () => inbox.snapshot().status === "broken");
    expect(inbox.snapshot().words?.title).toBe("The session list stopped following the server.");
    expect([...inbox.snapshot().sessions.values()].map((x) => x.title)).toEqual(["kept"]);
    expect(asked).toHaveLength(2);
  });

  it("says when nobody is signed in any more", async () => {
    const { fetcher } = serve([() => json(401, { error: "unauthorized", message: "sign in" })]);
    const inbox = new LiveInbox(fetcher, async () => {});
    inbox.start();
    await settle(inbox, () => inbox.snapshot().status === "signed-out");
  });
});
