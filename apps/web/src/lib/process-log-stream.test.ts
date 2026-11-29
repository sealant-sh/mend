import { describe, expect, it } from "vitest";

import { EMPTY_LOG, LOG_CHUNKS_KEPT, withEvents } from "./process-log-stream.ts";

const output = (n: number) => ({ t: "output" as const, sequence: String(n), dataBase64: `c${n}` });

describe("a followed log", () => {
  it("appends what the process prints, in order, and keeps the end", () => {
    const first = withEvents(EMPTY_LOG, [output(0), output(1)]);
    const ended = withEvents(first, [output(2), { t: "end", status: "exited", exitCode: 0 }]);
    expect(ended).toEqual({
      opened: true,
      chunks: [{ dataBase64: "c0" }, { dataBase64: "c1" }, { dataBase64: "c2" }],
      ended: true,
      failure: null,
    });
  });

  it("drops the oldest chunks past what the page keeps", () => {
    const full = withEvents(
      EMPTY_LOG,
      Array.from({ length: LOG_CHUNKS_KEPT }, (_, n) => output(n)),
    );
    const next = withEvents(full, [output(LOG_CHUNKS_KEPT)]);
    expect(next.chunks).toHaveLength(LOG_CHUNKS_KEPT);
    expect(next.chunks[0]).toEqual({ dataBase64: "c1" });
    expect(next.chunks.at(-1)).toEqual({ dataBase64: `c${LOG_CHUNKS_KEPT}` });
  });

  it("says why when the platform would not read it, keeping what was read", () => {
    const read = withEvents(EMPTY_LOG, [output(0)]);
    const refused = withEvents(read, [{ t: "unavailable", message: "Session not found." }]);
    expect(refused.failure).toBe("Session not found.");
    expect(refused.chunks).toEqual([{ dataBase64: "c0" }]);
  });
});
