import { afterEach, describe, expect, it, vi } from "vitest";

import { idleWords } from "./saves.ts";
import { day, since } from "./time.ts";

/**
 * The days and times pages say. The state pictures mask every day and clock time, since the
 * server stamps them with the day the test ran; where the words are the point, they are proved
 * here, on days the test fixes.
 */

afterEach(() => {
  vi.restoreAllMocks();
});

describe("a day, the same for everyone who reads it", () => {
  it("is said in UTC, with its year, on either side of a new year", () => {
    expect(day("2026-12-31T23:59:59Z")).toBe("31 Dec 2026");
    expect(day("2027-01-01T00:00:00Z")).toBe("1 Jan 2027");
    expect(day("2027-06-30T12:00:00Z")).toBe("30 Jun 2027");
  });

  it("is said as it came when it can't be read, never as today", () => {
    expect(day("not a time")).toBe("not a time");
    expect(since("not a time")).toBe("not a time");
  });

  it("is said as how long ago for a week, then as the day", () => {
    const now = new Date("2027-01-10T12:00:00Z");
    expect(since("2027-01-10T11:59:30Z", now)).toBe("just now");
    expect(since("2027-01-10T11:55:00Z", now)).toBe("5 minutes ago");
    expect(since("2027-01-09T12:00:00Z", now)).toBe("yesterday");
    expect(since("2027-01-02T12:00:00Z", now)).toBe("on 2 Jan 2027");
  });
});

describe("the idle stop", () => {
  it("says the day and time it stops, in the reader's own words for them", () => {
    // The reader's locale and zone, pinned: a reader in Britain on UTC.
    const Real = Intl.DateTimeFormat;
    vi.spyOn(Intl, "DateTimeFormat").mockImplementation(function pinned(_locales?: string | string[], options?: Intl.DateTimeFormatOptions) {
      return new Real("en-GB", { ...options, timeZone: "UTC" });
    } as unknown as typeof Intl.DateTimeFormat);
    expect(idleWords("2027-01-01T18:00:00Z")).toMatch(/^If nothing more is asked of it, it stops on its own at 1 Jan 2027, 18:00\. /);
  });
});
