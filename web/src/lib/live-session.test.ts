import { describe, expect, it } from "vitest";

import { EMPTY, fold } from "./conversation.ts";
import { LiveSession, readEvent } from "./live-session.ts";

const frame = (id: number, kind: string, data: unknown) => `id: ${id}\nevent: ${kind}\ndata: ${JSON.stringify(data)}\n\n`;

const stream = (text: string, open = false) =>
  new Response(
    new ReadableStream({
      start(c) {
        c.enqueue(new TextEncoder().encode(text));
        if (!open) c.close();
      },
    }),
    { status: 200, headers: { "Content-Type": "text/event-stream" } },
  );

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

/** A fake server: the session's detail as `detail` says, and each stream request takes the next answer, written down. */
const serve = (answers: Array<() => Response>, detail: unknown = { turns: [] }, record: (url: string) => Response = () => json(404, { error: "not_found", message: "no" })) => {
  const asked: Array<{ url: string; lastId: string | null }> = [];
  const fetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (/^\/sessions\/[^/]+$/.test(url)) return json(200, detail);
    if (url.includes("/record?")) return record(url);
    asked.push({ url, lastId: new Headers(init?.headers).get("Last-Event-ID") });
    const next = answers.shift();
    if (next === undefined) return new Promise<Response>(() => {});
    return next();
  }) as typeof fetch;
  return { fetcher, asked };
};

const settle = async (s: LiveSession, ok: () => boolean) => {
  for (let i = 0; i < 200 && !ok(); i += 1) await new Promise((r) => setTimeout(r, 5));
  expect(ok()).toBe(true);
  s.stop();
};

describe("a session followed live", () => {
  it("folds the record as it comes, skips a kind it doesn't know, and follows on from the last id after a drop", async () => {
    const { fetcher, asked } = serve([
      () =>
        stream(
          frame(1, "turn.queued", { turn_id: "t1", ordinal: 1, prompt: "Fix the cart" }) +
            frame(2, "turn.text", { turn_id: "t1", text: "On it." }) +
            frame(3, "turn.future", { anything: true }),
        ),
      () => stream(frame(4, "turn.settled", { turn_id: "t1", outcome: "completed" }), true),
    ]);
    const s = new LiveSession("s1", fetcher, async () => {}, () => 0);
    s.start();
    await settle(s, () => s.snapshot().conversation.turns.get("t1")?.phase === "settled");
    expect(s.snapshot().newer).toBe(true);
    expect(s.snapshot().conversation.turns.get("t1")?.parts).toEqual([{ kind: "text", text: "On it." }]);
    // The stream that ended was followed again from the unknown event's id, not from the start.
    expect(asked.map((a) => a.lastId)).toEqual([null, "3"]);
  });

  it("stops before an event of a known kind that doesn't read, and says which", async () => {
    const { fetcher } = serve([() => stream(frame(1, "turn.queued", { turn_id: "t1", ordinal: 1, prompt: "p" }) + frame(2, "turn.text", { turn_id: 7 }))]);

    const s = new LiveSession("s1", fetcher, async () => {}, () => 0);
    s.start();
    await settle(s, () => s.snapshot().status === "broken");
    expect(s.snapshot().conversation.lastSeq).toBe(1);
    expect(s.snapshot().words?.detail).toContain("turn.text event (number 2)");
  });

  it("says a session is gone at 404, and nobody is signed in at 401", async () => {
    const gone = new LiveSession("s1", serve([() => json(404, { error: "not_found", message: "no such session" })]).fetcher, async () => {});
    gone.start();
    await settle(gone, () => gone.snapshot().status === "gone");
    const out = new LiveSession("s1", serve([() => json(401, { error: "unauthenticated", message: "sign in" })]).fetcher, async () => {});
    out.start();
    await settle(out, () => out.snapshot().status === "signed-out");
  });

  it("waits longer each time before following again a stream that keeps ending at once", async () => {
    const { fetcher, asked } = serve([() => stream(""), () => stream(""), () => stream(""), () => stream("")]);
    const waits: number[] = [];
    const s = new LiveSession("s1", fetcher, async (ms) => void waits.push(ms), () => 0);
    s.start();
    await settle(s, () => asked.length >= 4);
    expect(waits.slice(0, 3).map((w) => w >= 1000)).toEqual([true, true, true]);
    expect(waits[1] ?? 0).toBeGreaterThanOrEqual(2000);
  });

  it("opens at the oldest turn not settled when it is older than the last ten", async () => {
    // Turn 1 runs; turns 2 to 12 are queued behind it. Each turn is one event here.
    const all = Array.from({ length: 12 }, (_, i) => ({ seq: i + 1, event: "turn.queued", data: { turn_id: `t${i + 1}`, ordinal: i + 1, prompt: `prompt ${i + 1}` } }));
    const detail = { turns: all.map((e, i) => ({ first_seq: e.seq, phase: i === 0 ? "running" : "queued" })) };
    const { fetcher, asked } = serve([() => stream(all.map((e) => frame(e.seq, e.event, e.data)).join(""), true)], detail);
    const s = new LiveSession("s1", fetcher, async () => {}, () => 0);
    s.start();
    for (let i = 0; i < 200 && s.snapshot().conversation.turns.size < 12; i += 1) await new Promise((r) => setTimeout(r, 5));
    expect(asked[0]?.lastId).toBeNull();
    expect(s.snapshot().conversation.turns.size).toBe(12);
    expect(s.snapshot().earlier).toBe(false);
    s.stop();
  });

  it("opens at the oldest turn not settled, and leaves the settled ones before it for later", async () => {
    const all = Array.from({ length: 14 }, (_, i) => ({ seq: i + 1, event: "turn.queued", data: { turn_id: `t${i + 1}`, ordinal: i + 1, prompt: `prompt ${i + 1}` } }));
    // Turns 1 and 2 settled, 3 running, the rest queued: the page starts at turn 3, not turn 5.
    const detail = { turns: all.map((e, i) => ({ first_seq: e.seq, phase: i < 2 ? "settled" : i === 2 ? "running" : "queued" })) };
    const { fetcher, asked } = serve([() => stream(all.slice(2).map((e) => frame(e.seq, e.event, e.data)).join(""), true)], detail);
    const s = new LiveSession("s1", fetcher, async () => {}, () => 0);
    s.start();
    for (let i = 0; i < 200 && s.snapshot().conversation.turns.size < 12; i += 1) await new Promise((r) => setTimeout(r, 5));
    expect(asked[0]?.lastId).toBe("2");
    expect([...s.snapshot().conversation.turns.keys()][0]).toBe("t3");
    expect(s.snapshot().earlier).toBe(true);
    s.stop();
  });

  it("opens with the newest turns, and reads the earlier ones a page at a time when asked", async () => {
    // 12 turns, each three events: queued, text, settled; turn n's first event is 3n-2.
    const ev = (n: number) => [
      { seq: 3 * n - 2, event: "turn.queued", data: { turn_id: `t${n}`, ordinal: n, prompt: `prompt ${n}` } },
      { seq: 3 * n - 1, event: "turn.text", data: { turn_id: `t${n}`, text: `reply ${n}` } },
      { seq: 3 * n, event: "turn.settled", data: { turn_id: `t${n}`, outcome: "completed" } },
    ];
    const all = Array.from({ length: 12 }, (_, i) => ev(i + 1)).flat();
    const detail = { turns: Array.from({ length: 12 }, (_, i) => ({ first_seq: 3 * (i + 1) - 2 })) };
    const asks: string[] = [];
    const record = (url: string) => {
      asks.push(url.split("?")[1] ?? "");
      const q = new URLSearchParams(url.split("?")[1]);
      const after = Number(q.get("after"));
      const upto = Number(q.get("upto"));
      const span = all.filter((e) => e.seq > after && e.seq <= upto);
      // Pages of four, to read past `more`.
      return json(200, { events: span.slice(0, 4), more: span.length > 4, last_seq: 36 });
    };
    const live = all.filter((e) => e.seq >= 7).map((e) => frame(e.seq, e.event, e.data)).join("");
    const { fetcher, asked } = serve([() => stream(live, true)], detail, record);
    const s = new LiveSession("s1", fetcher, async () => {}, () => 0);
    s.start();
    for (let i = 0; i < 200 && s.snapshot().conversation.turns.size < 10; i += 1) await new Promise((r) => setTimeout(r, 5));
    // The stream starts at the first event of the last ten turns: turn 3's, 7.
    expect(asked[0]?.lastId).toBe("6");
    expect([...s.snapshot().conversation.turns.keys()]).toEqual(["t3", "t4", "t5", "t6", "t7", "t8", "t9", "t10", "t11", "t12"]);
    expect(s.snapshot().earlier).toBe(true);
    await s.loadEarlier();
    expect([...s.snapshot().conversation.turns.keys()].slice(0, 3)).toEqual(["t1", "t2", "t3"]);
    expect(s.snapshot().conversation.turns.get("t1")?.parts).toEqual([{ kind: "text", text: "reply 1" }]);
    expect(s.snapshot().earlier).toBe(false);
    expect(asks).toEqual(["after=0&upto=6", "after=4&upto=6"]);
    s.stop();
  });
});

describe("a request whose ask to publish doesn't read", () => {
  const request = (publish: unknown) => JSON.stringify({ turn_id: "t1", request: { id: "r1", ask: "approval", kind: "publish", title: "Push mend/x", reason: "", questions: [], deadline: "", publish } });

  it("is kept without the ask, so its card offers only no, and the stream goes on", () => {
    const e = readEvent("turn.request", 7, request({ tool: 5, branch: ["no"] }));
    expect(e).not.toBeNull();
    const c = [{ seq: 1, kind: "turn.queued", data: { turn_id: "t1", ordinal: 1, prompt: "p" } } as const, e!].reduce(fold, EMPTY);
    const r = c.turns.get("t1")?.requests.get("r1");
    expect(r?.kind).toBe("publish");
    expect(r?.publish).toBeNull();
  });

  it("is read whole when it reads, and a request that doesn't read apart from its ask still stops", () => {
    const whole = readEvent("turn.request", 7, request({ tool: "land", landing: "l", branch: "mend/x", repository: "r", login: "", checkpoint: 1, commit: "c", saved_at: "", files: [] }));
    expect(whole?.kind === "turn.request" && whole.data.request.publish?.branch).toBe("mend/x");
    expect(readEvent("turn.request", 7, JSON.stringify({ turn_id: "t1", request: { id: 5, publish: { tool: 5 } } }))).toBeNull();
  });
});
