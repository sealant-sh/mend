import { describe, expect, it } from "vitest";

import type { Result } from "#/api/client.ts";
import { changeWords } from "#/components/change-view.tsx";

import { besideMoreWords, besideSummary, columnsOf, groupChangeFiles, noStore, parseDiff, readDiff, ReadQueue, retryable, stripRepoPrefix } from "./change.ts";

describe("a file's diff, as lines", () => {
  it("numbers each side's lines from the hunk's header, and leaves the file's own header out", () => {
    const text = [
      "diff --git a/src/cart.ts b/src/cart.ts",
      "index 1111111..2222222 100644",
      "--- a/src/cart.ts",
      "+++ b/src/cart.ts",
      "@@ -10,3 +10,4 @@ export const total = (items) => {",
      " const sum = add(items);",
      "-return sum * tax - discount;",
      "+const net = sum - discount;",
      "+return net * tax;",
      " }",
      "\\ No newline at end of file",
    ].join("\n");
    expect(parseDiff(text)).toEqual([
      { kind: "hunk", text: "@@ -10,3 +10,4 @@ export const total = (items) => {", old: null, new: null },
      { kind: "context", text: "const sum = add(items);", old: 10, new: 10 },
      { kind: "removed", text: "return sum * tax - discount;", old: 11, new: null },
      { kind: "added", text: "const net = sum - discount;", old: null, new: 11 },
      { kind: "added", text: "return net * tax;", old: null, new: 12 },
      { kind: "context", text: "}", old: 12, new: 13 },
      { kind: "note", text: "No newline at end of file", old: null, new: null },
    ]);
  });

  it("keeps a binary file's words, and a rename's header stays out", () => {
    const text = ["diff --git a/logo.png b/assets/logo.png", "similarity index 100%", "rename from logo.png", "rename to assets/logo.png", "Binary files a/logo.png and b/assets/logo.png differ"].join("\n");
    expect(parseDiff(text)).toEqual([{ kind: "note", text: "Binary files a/logo.png and b/assets/logo.png differ", old: null, new: null }]);
  });
});

const busy = (after: number | null): Result<string> => ({ ok: false, failure: { kind: "refused", status: 503, code: "busy", message: "the server is busy", retryAfter: after } });
const ok = (v: string): Result<string> => ({ ok: true, status: 200, data: v, headers: new Headers() });

describe("the change's reads, queued", () => {
  it("runs two at a time, in the order asked", async () => {
    const q = new ReadQueue(2, async () => {});
    let running = 0;
    let most = 0;
    const read = (v: string) => async () => {
      running += 1;
      most = Math.max(most, running);
      await new Promise((r) => setTimeout(r, 10));
      running -= 1;
      return ok(v);
    };
    const results = await Promise.all(["a", "b", "c", "d", "e"].map((v) => q.run(read(v))));
    expect(most).toBe(2);
    expect(results.map((r) => (r.ok ? r.data : ""))).toEqual(["a", "b", "c", "d", "e"]);
  });

  it("hands a freed slot to the read that waits, so one asked for in between waits too", async () => {
    const q = new ReadQueue(2, async () => {});
    let running = 0;
    let most = 0;
    const held: Array<(r: Result<string>) => void> = [];
    // Each read runs until the test lets it end.
    const read = () => {
      running += 1;
      most = Math.max(most, running);
      return new Promise<Result<string>>((done) =>
        held.push((r) => {
          running -= 1;
          done(r);
        }),
      );
    };
    const all = [q.run(read), q.run(read), q.run(read)];
    await new Promise((r) => setTimeout(r, 0));
    expect(running).toBe(2);
    // The first ends; a read asked for in the moment after its slot is freed, before the waiting one starts.
    held[0]?.(ok("a"));
    queueMicrotask(() => void all.push(q.run(read)));
    await new Promise((r) => setTimeout(r, 0));
    expect(most).toBe(2);
    // Each end hands its slot on, until the last read has run.
    for (let ended = 1; ended < 4; ended += 1) {
      while (held.length <= ended) await new Promise((r) => setTimeout(r, 0));
      held[ended]?.(ok("next"));
    }
    await Promise.all(all);
    expect(most).toBe(2);
    expect(held).toHaveLength(4);
  });

  it("reads a busy one again after the wait the server asks for, and says it waits", async () => {
    const waits: number[] = [];
    const said: string[] = [];
    const q = new ReadQueue(2, async (ms) => void waits.push(ms));
    const answers = [busy(2), busy(null), ok("the diff")];
    const r = await q.run(async () => answers.shift() ?? ok("none"), (code) => said.push(code));
    expect(r.ok && r.data).toBe("the diff");
    expect(waits).toEqual([2000, 1000]);
    expect(said).toEqual(["busy", "busy"]);
  });

  it("gives back a refusal that isn't a wait as it is", async () => {
    const q = new ReadQueue(2, async () => {});
    const tooLarge: Result<string> = { ok: false, failure: { kind: "refused", status: 413, code: "too_large", message: "too large to show", retryAfter: null } };
    const r = await q.run(async () => tooLarge);
    expect(r).toBe(tooLarge);
  });
});

describe("a line's width in columns", () => {
  it("counts a tab to its next stop, a wide character as two, and a combining mark as none", () => {
    expect(columnsOf("return net;")).toBe(11);
    expect(columnsOf("\tx")).toBe(9);
    expect(columnsOf("ab\tc")).toBe(9);
    expect(columnsOf("12345678\tx")).toBe(17);
    expect(columnsOf("合計")).toBe(4);
    expect(columnsOf("e\u0301")).toBe(1);
    expect(columnsOf("😀!")).toBe(3);
    expect(columnsOf("")).toBe(0);
  });
});

describe("which failures the person may try again", () => {
  it("no answer and the server's own failures, never a server that keeps no saves", () => {
    expect(retryable({ kind: "unreachable" })).toBe(true);
    expect(retryable({ kind: "refused", status: 500, code: "internal", message: "", retryAfter: null })).toBe(true);
    const none = { kind: "refused", status: 503, code: "no_store", message: "this server keeps no saves", retryAfter: null } as const;
    expect(retryable(none)).toBe(false);
    expect(noStore(none)).toBe(true);
    expect(retryable({ kind: "refused", status: 413, code: "too_large", message: "", retryAfter: null })).toBe(false);
  });
});

describe("multi-repository changes", () => {
  it("groups files under their repositories in server order and returns null for single-repository sessions", () => {
    expect(groupChangeFiles({ checkpoint: 1, files: [{ path: "src/a.ts", status: "modified", added: 2, removed: 1, binary: false }] })).toBeNull();
    const groups = groupChangeFiles({
      checkpoint: 2,
      repositories: [
        { repository: "api", state: "made" },
        { repository: "web", state: "refused", why: "checkpoint failed" },
        { repository: "docs", state: "gone", why: "removed from workspace" },
      ],
      files: [
        { path: "api/src/a.ts", repository: "api", status: "modified", added: 4, removed: 1, binary: false },
        { path: "api/src/b.ts", repository: "api", status: "added", added: 10, removed: 0, binary: false },
      ],
    });
    expect(groups).toHaveLength(3);
    expect(groups?.[0]).toMatchObject({ repository: "api", state: "made", added: 14, removed: 1 });
    expect(groups?.[0]?.files).toHaveLength(2);
    expect(groups?.[1]).toMatchObject({ repository: "web", state: "refused", why: "checkpoint failed", files: [] });
    expect(groups?.[2]).toMatchObject({ repository: "docs", state: "gone", why: "removed from workspace", files: [] });
  });

  it("strips the leading repository prefix for display and formats files beside every repository", () => {
    expect(stripRepoPrefix("api/src/cart.ts", "api")).toBe("src/cart.ts");
    expect(stripRepoPrefix("src/cart.ts", "api")).toBe("src/cart.ts");
    expect(stripRepoPrefix("api/src/cart.ts", "")).toBe("api/src/cart.ts");
    expect(besideSummary([])).toBe("");
    expect(besideSummary(["scratch.txt", "notes.md"])).toBe("scratch.txt, notes.md");
    expect(besideSummary(["scratch.txt"], 3, false)).toBe("scratch.txt, and 3 more");
    expect(besideSummary(["scratch.txt"], 3, true)).toBe("scratch.txt, and at least 3 more");
    expect(besideMoreWords(0, true)).toBe(", and more");
  });

  it("passes ?repository= on single-file diffs when requested and explains 404 no_repository", async () => {
    const urls: string[] = [];
    const fake = (async (input: RequestInfo | URL) => {
      urls.push(String(input));
      return new Response("@@ -1 +1 @@\n-a\n+b\n", { status: 200 });
    }) as typeof fetch;
    await readDiff("s1", "api/src/a.ts", "", "", fake);
    await readDiff("s1", "src/a.ts", "t2", "api", fake);
    expect(urls).toEqual(["/sessions/s1/diff?path=api%2Fsrc%2Fa.ts", "/sessions/s1/diff?path=src%2Fa.ts&turn=2&repository=api"]);
    expect(changeWords({ kind: "refused", status: 404, code: "no_repository", message: "the session has no repository of that name", retryAfter: null })).toEqual({
      title: "That repository isn't in this session.",
      detail: "The session has no repository of that name.",
    });
  });
});
