import { describe, expect, it } from "vitest";

import { LiveSession } from "./live-session.ts";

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

/** A fake server: each request takes the next answer, and is written down. */
const serve = (answers: Array<() => Response>) => {
  const asked: Array<{ url: string; lastId: string | null }> = [];
  const fetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
    asked.push({ url: String(input), lastId: new Headers(init?.headers).get("Last-Event-ID") });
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
});
