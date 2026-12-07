import { describe, expect, it } from "vitest";

import { harnessOptions, harnessToRun } from "../shared/settings";
import { createHarnessLister, FALLBACK_LIST } from "./harnesses";
import type { MendRun } from "./mend-cli";

const listed = (harnesses: string[]): MendRun => ({
  kind: "exited",
  code: 0,
  stdout: `${JSON.stringify({ v: 1, status: "done", data: { harnesses, default: "claude" } })}\n`,
});

describe("the agents a new session runs", () => {
  it("are the ones mend acp harnesses lists, and no others", async () => {
    const calls: string[][] = [];
    const lister = createHarnessLister(async (args) => {
      calls.push([...args]);
      return listed(["claude", "codex", "antigravity"]);
    });
    const list = await lister.list();
    expect(calls).toEqual([["acp", "harnesses", "--json"]]);
    expect(harnessOptions(list)).toEqual([
      { value: "claude", label: "Claude" },
      { value: "codex", label: "Codex" },
      { value: "antigravity", label: "Antigravity" },
    ]);
    // pi runs only in a terminal: Mend does not list it, so it is neither offered nor started.
    expect(harnessOptions(list).map((option) => option.value)).not.toContain("pi");
    expect(harnessToRun("pi", list)).toBe("claude");
    expect(harnessToRun("codex", list)).toBe("codex");
  });

  it("asks mend once in a while, not for every session", async () => {
    let calls = 0;
    let now = 0;
    const lister = createHarnessLister(
      async () => {
        calls += 1;
        return listed(["claude", "codex"]);
      },
      () => now,
    );
    await lister.list();
    await lister.list();
    now += 10 * 60_000;
    await lister.list();
    expect(calls).toBe(2);
  });

  it("starts only Mend's default when this mend cannot say, and tells the settings why", async () => {
    const lister = createHarnessLister(async () => ({ kind: "missing" }));
    expect(await lister.list()).toEqual(FALLBACK_LIST);
    expect(await lister.answer()).toMatchObject({ kind: "failed" });
    const old = createHarnessLister(async () => ({ kind: "exited", code: 2, stdout: "" }));
    expect(await old.answer()).toEqual({
      kind: "failed",
      message: "This mend cannot list its agents. Update mend.",
    });
  });
});
