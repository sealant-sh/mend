import { describe, expect, it } from "vitest";

import { elapsedSince, launchLogRows } from "./launch-log.ts";

const at = (seconds: number) => new Date(Date.UTC(2026, 11, 25, 14, 0, 0) + seconds * 1000);

describe("the build and boot log's rows", () => {
  it("times each step from the launch's start, as a clock reads it", () => {
    expect(elapsedSince(at(0), at(4))).toBe("0:04");
    expect(elapsedSince(at(0), at(662))).toBe("11:02");
    expect(elapsedSince(at(0), at(3729))).toBe("1:02:09");
    // A clock that went back never reads as negative.
    expect(elapsedSince(at(10), at(0))).toBe("0:00");
  });

  it("keeps each step's words and machine text, and marks only a launch's failure", () => {
    const rows = launchLogRows([
      { seq: 1, at: at(0), kind: "started", words: "Launch started", detail: null },
      { seq: 2, at: at(6), kind: "build-step", words: "Step 1 of 24", detail: "FROM base" },
      {
        seq: 3,
        at: at(30),
        kind: "install-failed",
        words: "Dependency install exited with code 1",
        detail: null,
      },
      {
        seq: 4,
        at: at(31),
        kind: "failed",
        words: "Failed",
        detail: "launch failed: x\n#0 building with docker\n#1 load build definition",
      },
    ]);
    expect(rows.map((row) => [row.elapsed, row.words, row.detail, row.failed])).toEqual([
      ["0:00", "Launch started", null, false],
      ["0:06", "Step 1 of 24", "FROM base", false],
      ["0:30", "Dependency install exited with code 1", null, false],
      // A long reason shows its first line; the banner holds the rest.
      ["0:31", "Failed", "launch failed: x …", true],
    ]);
    expect(launchLogRows([])).toEqual([]);
  });
});
