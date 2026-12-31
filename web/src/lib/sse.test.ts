import { describe, expect, it } from "vitest";

import { backoffMs, MAX_FRAME, SseParser } from "./sse.ts";

const STREAM = ': keep-alive\n\nid: c1\nevent: session.summary\ndata: {"id":"a","title":"é"}\n\nid: c2\nevent: session.gone\ndata: {"id":"b"}\r\n\r\n';

describe("an event stream", () => {
  it("reads frames, ids and kinds, and skips comments", () => {
    const p = new SseParser();
    expect(p.push(STREAM)).toEqual([
      { id: "c1", event: "session.summary", data: '{"id":"a","title":"é"}' },
      { id: "c2", event: "session.gone", data: '{"id":"b"}' },
    ]);
  });

  it("reads the same, fed one character at a time", () => {
    const p = new SseParser();
    const frames = [...STREAM].flatMap((c) => p.push(c));
    expect(frames.map((f) => f.id)).toEqual(["c1", "c2"]);
    expect(frames[0]?.data).toContain("é");
  });

  it("keeps a frame of several lines whole when a \\r\\n is split between pieces", () => {
    const p = new SseParser();
    const frames = [..."data: a\r\ndata: b\r\n\r\n"].flatMap((c) => p.push(c));
    expect(frames).toEqual([{ id: null, event: "message", data: "a\nb" }]);
  });

  it("joins data lines, and keeps the last id for a frame without one", () => {
    const p = new SseParser();
    expect(p.push("id: 7\ndata: a\ndata: b\n\ndata: c\n\n")).toEqual([
      { id: "7", event: "message", data: "a\nb" },
      { id: "7", event: "message", data: "c" },
    ]);
  });

  it("drops a frame larger than the bound, says so, and reads on", () => {
    const p = new SseParser();
    const big = "x".repeat(MAX_FRAME + 1);
    expect(p.push(`data: ${big}\n\nid: n\ndata: small\n\n`)).toEqual([{ id: "n", event: "message", data: "small" }]);
    expect(p.dropped).toBe(1);
  });

  it("waits longer after each failure, up to 16 s and a quarter", () => {
    expect([0, 1, 2, 3, 4, 9].map((n) => backoffMs(n, () => 0))).toEqual([1000, 2000, 4000, 8000, 16000, 16000]);
    expect(backoffMs(9, () => 1)).toBe(20000);
  });
});
