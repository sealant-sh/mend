import { describe, expect, it } from "vitest";

import { nextExpiryRead } from "./executor-calls.tsx";

const NOW = Date.parse("2026-11-29T12:00:00Z");
const at = (secondsFromNow: number) => new Date(NOW + secondsFromNow * 1_000);

describe("when a session's Executor calls are read on their own", () => {
  it("just after the first waiting call's time runs out, which nothing announces", () => {
    expect(
      nextExpiryRead(
        [
          { outcome: "held", expiresAt: at(90) },
          { outcome: "answering", expiresAt: at(30) },
          // A completed or refused call no longer expires.
          { outcome: "completed", expiresAt: at(5) },
        ],
        NOW,
      ),
    ).toBe(31_000);
  });

  it("at once for a call already past its time, and never while none waits", () => {
    expect(nextExpiryRead([{ outcome: "held", expiresAt: at(-10) }], NOW)).toBe(1_000);
    expect(nextExpiryRead([{ outcome: "completed", expiresAt: at(30) }], NOW)).toBe(false);
    expect(nextExpiryRead([{ outcome: "held", expiresAt: null }], NOW)).toBe(false);
  });
});
