import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { describe, expect, it } from "@mend/test-ci/effect-vitest";
import { Effect, Result } from "effect";

import { listTreeChanges, parseRawDiffTree, type TreeChangesOptions } from "../src/tree-changes.ts";

const OPTIONS: TreeChangesOptions = {
  limit: 20_000,
  maxBytes: 8 * 1024 * 1024,
  deadlineMs: 20_000,
};
const A = "a".repeat(40);
const B = "b".repeat(40);
const ZERO = "0".repeat(40);

/** One raw record as git prints it: header, NUL, path, NUL. */
const record = (header: string, filePath: string | Buffer) =>
  Buffer.concat([Buffer.from(`${header}\0`, "latin1"), Buffer.from(filePath), Buffer.from([0])]);

describe("parseRawDiffTree", () => {
  it("reads each status's two sides and the path's bytes", () => {
    const output = Buffer.concat([
      record(`:000000 100644 ${ZERO} ${A} A`, "new.txt"),
      record(`:100644 000000 ${A} ${ZERO} D`, "gone.txt"),
      record(`:100644 100755 ${A} ${A} M`, "run.sh"),
      record(`:100644 120000 ${A} ${B} T`, "now-a-link"),
      record(`:000000 100644 ${ZERO} ${A} A`, Buffer.from([0x66, 0xff, 0x2e])),
    ]);
    const parsed = parseRawDiffTree(output);
    if (Result.isFailure(parsed)) return expect.unreachable(parsed.failure);
    expect(parsed.success.partialTail).toBe(false);
    expect(
      parsed.success.records.map(({ status, oldMode, newMode, oldBlob, newBlob }) => ({
        status,
        oldMode,
        newMode,
        oldBlob,
        newBlob,
      })),
    ).toEqual([
      { status: "A", oldMode: "000000", newMode: "100644", oldBlob: ZERO, newBlob: A },
      { status: "D", oldMode: "100644", newMode: "000000", oldBlob: A, newBlob: ZERO },
      { status: "M", oldMode: "100644", newMode: "100755", oldBlob: A, newBlob: A },
      { status: "T", oldMode: "100644", newMode: "120000", oldBlob: A, newBlob: B },
      { status: "A", oldMode: "000000", newMode: "100644", oldBlob: ZERO, newBlob: A },
    ]);
    expect([...(parsed.success.records[4]?.path ?? [])]).toEqual([0x66, 0xff, 0x2e]);
  });

  it("says a record cut short at the end is a partial tail, not a record", () => {
    const whole = record(`:000000 100644 ${ZERO} ${A} A`, "one.txt");
    for (const cut of [
      Buffer.concat([whole, Buffer.from(`:000000 100644 ${ZERO} ${A} A\0two`)]),
      Buffer.concat([whole, Buffer.from(`:000000 100644 ${ZERO}`)]),
    ]) {
      const parsed = parseRawDiffTree(cut);
      if (Result.isFailure(parsed)) return expect.unreachable(parsed.failure);
      expect(parsed.success.records).toHaveLength(1);
      expect(parsed.success.partialTail).toBe(true);
    }
  });

  it.each([
    ["a rename's status and score", `:100644 100644 ${A} ${A} R100`],
    ["a status --no-renames never prints", `:100644 100644 ${A} ${B} C`],
    ["a mode git never writes", `:100664 100644 ${A} ${B} M`],
    ["ids of two lengths", `:100644 100644 ${A} ${"b".repeat(64)} M`],
    ["an added file with an old side", `:100644 100644 ${A} ${B} A`],
    ["a deleted file with a new side", `:100644 100644 ${A} ${B} D`],
    ["a modified file missing a side", `:000000 100644 ${ZERO} ${B} M`],
    ["an abbreviated id", `:100644 100644 ${A.slice(0, 7)} ${B.slice(0, 7)} M`],
  ])("refuses %s", (_, header) => {
    expect(Result.isFailure(parseRawDiffTree(record(header, "file.txt")))).toBe(true);
  });

  it("refuses an empty path", () => {
    expect(Result.isFailure(parseRawDiffTree(record(`:000000 100644 ${ZERO} ${A} A`, "")))).toBe(
      true,
    );
  });
});

// ─── Against a real repository ──────────────────────────────────────────────

const git = (cwd: string, args: ReadonlyArray<string>, input?: string | Buffer, env = {}) =>
  execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: { ...process.env, ...env },
    ...(input === undefined ? {} : { input }),
  }).trim();

/** A bare repository with `before` and `after` written as trees, from mode, content and path. */
const repositoryWith = (
  before: ReadonlyArray<readonly [string, string | Buffer, string | Buffer]>,
  after: ReadonlyArray<readonly [string, string | Buffer, string | Buffer]>,
) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mend-tree-changes-"));
  git(root, ["init", "-q", "--bare"]);
  const treeOf = (entries: ReadonlyArray<readonly [string, string | Buffer, string | Buffer]>) => {
    const index = path.join(root, `index-${Math.random()}`);
    const lines = entries.map(([mode, content, file]) => {
      // A gitlink names a commit by id; everything else is a blob of its content.
      const id =
        mode === "160000" ? String(content) : git(root, ["hash-object", "-w", "--stdin"], content);
      return Buffer.concat([Buffer.from(`${mode} ${id}\t`), Buffer.from(file), Buffer.from("\n")]);
    });
    git(root, ["update-index", "--add", "--index-info"], Buffer.concat(lines), {
      GIT_INDEX_FILE: index,
    });
    const tree = git(root, ["write-tree"], undefined, { GIT_INDEX_FILE: index });
    fs.rmSync(index, { force: true });
    return tree;
  };
  return { root, from: treeOf(before), to: treeOf(after) };
};

const blobOf = (root: string, content: string) => git(root, ["hash-object", "--stdin"], content);

describe("listTreeChanges", () => {
  it.live(
    "lists adds, edits, deletes, an exec bit, a link, renames as two files, and skips a submodule",
    () =>
      Effect.gen(function* () {
        const commit = "c".repeat(40);
        const { root, from, to } = repositoryWith(
          [
            ["100644", "same\n", "keep.txt"],
            ["100644", "one\n", "edit.txt"],
            ["100644", "bye\n", "gone.txt"],
            ["100644", "#!/bin/sh\n", "run.sh"],
            ["100644", "moved\n", "old-name.txt"],
            ["120000", "keep.txt", "link"],
            ["100644", "file\n", "becomes-link"],
            ["160000", commit, "vendor/lib"],
          ],
          [
            ["100644", "same\n", "keep.txt"],
            ["100644", "two\n", "edit.txt"],
            ["100755", "#!/bin/sh\n", "run.sh"],
            ["100644", "moved\n", "new-name.txt"],
            ["120000", "edit.txt", "link"],
            ["120000", "keep.txt", "becomes-link"],
            ["160000", "d".repeat(40), "vendor/lib"],
            ["100644", "hello\n", "added.txt"],
          ],
        );
        const listed = yield* listTreeChanges(root, from, to, OPTIONS);
        const blob = (content: string) => blobOf(root, content);
        expect(listed.truncated).toBe(false);
        expect(listed.skipped).toEqual([{ path: "vendor/lib", reason: "gitlink" }]);
        expect(listed.files).toEqual([
          {
            path: "added.txt",
            status: "added",
            mode: "100644",
            size: 6,
            blob: blob("hello\n"),
            previousBlob: null,
            linkTarget: null,
          },
          {
            path: "becomes-link",
            status: "modified",
            mode: "120000",
            size: 8,
            blob: blob("keep.txt"),
            previousBlob: blob("file\n"),
            linkTarget: "keep.txt",
          },
          {
            path: "edit.txt",
            status: "modified",
            mode: "100644",
            size: 4,
            blob: blob("two\n"),
            previousBlob: blob("one\n"),
            linkTarget: null,
          },
          {
            path: "gone.txt",
            status: "deleted",
            mode: null,
            size: null,
            blob: null,
            previousBlob: blob("bye\n"),
            linkTarget: null,
          },
          {
            path: "link",
            status: "modified",
            mode: "120000",
            size: 8,
            blob: blob("edit.txt"),
            previousBlob: blob("keep.txt"),
            linkTarget: "edit.txt",
          },
          {
            path: "new-name.txt",
            status: "added",
            mode: "100644",
            size: 6,
            blob: blob("moved\n"),
            previousBlob: null,
            linkTarget: null,
          },
          {
            path: "old-name.txt",
            status: "deleted",
            mode: null,
            size: null,
            blob: null,
            previousBlob: blob("moved\n"),
            linkTarget: null,
          },
          {
            path: "run.sh",
            status: "modified",
            mode: "100755",
            size: 10,
            blob: blob("#!/bin/sh\n"),
            previousBlob: blob("#!/bin/sh\n"),
            linkTarget: null,
          },
        ]);
        fs.rmSync(root, { recursive: true, force: true });
      }),
  );

  it.live("a file that becomes a submodule is deleted, and the submodule skipped", () =>
    Effect.gen(function* () {
      const { root, from, to } = repositoryWith(
        [["100644", "file\n", "lib"]],
        [["160000", "e".repeat(40), "lib"]],
      );
      const listed = yield* listTreeChanges(root, from, to, OPTIONS);
      expect(listed.files.map(({ path: file, status }) => ({ file, status }))).toEqual([
        { file: "lib", status: "deleted" },
      ]);
      expect(listed.skipped).toEqual([{ path: "lib", reason: "gitlink" }]);
      fs.rmSync(root, { recursive: true, force: true });
    }),
  );

  it.live("skips a path a raw read refuses or that is not UTF-8, and a link that is not text", () =>
    Effect.gen(function* () {
      const { root, from, to } = repositoryWith(
        [],
        [
          ["100644", "x\n", "fine.txt"],
          ["100644", "x\n", "back\\slash.txt"],
          ["100644", "x\n", Buffer.from([0x62, 0xff, 0x2e, 0x74])],
          ["120000", Buffer.from([0xff, 0xfe]), "odd-link"],
        ],
      );
      const listed = yield* listTreeChanges(root, from, to, OPTIONS);
      expect(listed.files.map((file) => file.path)).toEqual(["fine.txt"]);
      expect(listed.skipped.map(({ reason }) => reason).toSorted()).toEqual([
        "link",
        "path",
        "path",
      ]);
      expect(listed.skipped).toContainEqual({ path: "back\\slash.txt", reason: "path" });
      expect(listed.skipped).toContainEqual({ path: "odd-link", reason: "link" });
      fs.rmSync(root, { recursive: true, force: true });
    }),
  );

  it.live("stops at the limit, in path order, and says it was truncated", () =>
    Effect.gen(function* () {
      const files = ["a", "b", "c", "d", "e"].map(
        (name) => ["100644", `${name}\n`, `${name}.txt`] as const,
      );
      const { root, from, to } = repositoryWith([], files);
      const cut = yield* listTreeChanges(root, from, to, { ...OPTIONS, limit: 3 });
      expect(cut.files.map((file) => file.path)).toEqual(["a.txt", "b.txt", "c.txt"]);
      expect(cut.truncated).toBe(true);
      const whole = yield* listTreeChanges(root, from, to, { ...OPTIONS, limit: 5 });
      expect(whole.files).toHaveLength(5);
      expect(whole.truncated).toBe(false);
      fs.rmSync(root, { recursive: true, force: true });
    }),
  );

  it.live(
    "fails, rather than claiming a short listing, when git's output passes the byte cap first",
    () =>
      Effect.gen(function* () {
        const { root, from, to } = repositoryWith(
          [],
          ["a", "b", "c"].map((name) => ["100644", `${name}\n`, `${name}.txt`] as const),
        );
        const error = yield* Effect.flip(
          listTreeChanges(root, from, to, { ...OPTIONS, maxBytes: 120 }),
        );
        expect(error).toMatchObject({ _tag: "TreeChangesError", reason: "too-large" });
        fs.rmSync(root, { recursive: true, force: true });
      }),
  );
});
