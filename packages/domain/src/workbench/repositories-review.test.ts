import { describe, expect, it } from "vitest";

import { checkpointAt } from "./checkpoint.ts";
import { followUpInstruction } from "./follow-up-instruction.ts";
import { diffTextAcross } from "./tour.ts";

/** A review across the repositories of a worktree (docs/adr/0032): the rules every client shares. */

describe("checkpointAt", () => {
  // Joined after the worktree's checkpoint 3, and skipped 5.
  const late = [
    { ordinal: 0 },
    { ordinal: 1, setOrdinal: 4 },
    { ordinal: 2, setOrdinal: 6 },
  ] as const;

  it("is the newest checkpoint taken by that moment", () => {
    expect([4, 5, 6, 9].map((at) => checkpointAt(late, at)?.ordinal)).toEqual([1, 1, 2, 2]);
  });

  it("is where the change starts for a moment before the repository joined", () => {
    expect([0, 3].map((at) => checkpointAt(late, at)?.ordinal)).toEqual([0, 0]);
  });
});

describe("followUpInstruction", () => {
  const point = { file: "src/x.ts", line: 4, endLine: 6, body: "Why?", suggestion: null };

  it("names a file as the agent finds it beside other repositories", () => {
    const text = followUpInstruction("mend/tax", [
      { ...point, repository: "api" },
      { ...point, repository: "web", file: null, line: null, endLine: null },
    ]);
    expect(text).toContain("1. /workspace/repo/api/src/x.ts:4-6 — Why?");
    expect(text).toContain("2. the change in /workspace/repo/web as a whole — Why?");
  });

  it("keeps the bare path when the worktree is one repository", () => {
    expect(followUpInstruction("mend/tax", [point])).toContain("1. src/x.ts:4-6 — Why?");
  });
});

describe("diffTextAcross", () => {
  it("is one repository's own diff, as tours were always stamped", () => {
    expect(diffTextAcross([{ name: null, diff: "diff a" }])).toBe("diff a");
  });

  it("moves when a diff moves between repositories, never for one that changed nothing", () => {
    const api = { name: "api", diff: "diff a" };
    const web = { name: "web", diff: "diff a" };
    expect(diffTextAcross([api, { name: "web", diff: "" }])).toBe(diffTextAcross([api]));
    expect(diffTextAcross([api])).not.toBe(diffTextAcross([web]));
  });
});
