import * as fs from "node:fs";
import * as path from "node:path";

import { describe, expect, it } from "@effect/vitest";
import { Effect, Exit, Layer } from "effect";

import {
  crashingFileSystem,
  expectedTree,
  folderTree,
  keptFiles,
  NodeFiles,
  writeEntry,
} from "./folder.ts";
import { harness, world } from "./harness.ts";
import { file, layerMemory, link, MemoryMend, treeOf } from "./memory-source.ts";

const START = treeOf({
  "README.md": file("hello\n"),
  "src/app.ts": file("export const app = 1;\n"),
  "bin/run": file("#!/bin/sh\necho run\n", true),
  "docs/guide.md": file("guide\n"),
});

const withStart = (tree: Record<string, ReturnType<typeof file>>) =>
  treeOf({ ...Object.fromEntries(START), ...tree });

/** The memory tree without some paths. */
const without = (tree: ReturnType<typeof treeOf>, ...paths: ReadonlyArray<string>) =>
  new Map([...tree].filter(([relative]) => !paths.includes(relative)));

const originalsOf = (gitDir: string): ReadonlyArray<string> =>
  fs.readdirSync(path.join(gitDir, "mend", "originals")).filter((name) => name.endsWith(".json"));

describe("a pass of the live copy", () => {
  it.effect("writes adds, edits, deletes, a mode flip and a link, and nothing else", () =>
    Effect.gen(function* () {
      const mend = yield* MemoryMend;
      const h = yield* harness(START);
      const session = treeOf({
        "README.md": file("hello, session\n"),
        "src/app.ts": file("export const app = 1;\n", true),
        "bin/run": file("#!/bin/sh\necho run\n"),
        "src/new/deep.ts": file("deep\n"),
        "LINK.md": link("README.md"),
      });
      yield* mend.capture(session);
      const outcome = yield* h.pass();

      expect(folderTree(h.checkout.top)).toEqual(expectedTree(session));
      expect(outcome.reports).toEqual([]);
      expect(outcome.incomplete).toBe(false);
      // docs/ went with its only file.
      expect(fs.existsSync(path.join(h.checkout.top, "docs"))).toBe(false);
      expect(keptFiles(h.checkout.gitDir)).toEqual({});
    }).pipe(Effect.provide(world(START))),
  );

  it.effect("turns a file into a folder and back", () =>
    Effect.gen(function* () {
      const mend = yield* MemoryMend;
      const h = yield* harness(START);
      const asFolder = treeOf({
        ...Object.fromEntries(without(START, "README.md")),
        "README.md/part.md": file("part\n"),
      });
      yield* mend.capture(asFolder);
      yield* h.pass();
      expect(folderTree(h.checkout.top)).toEqual(expectedTree(asFolder));

      yield* mend.capture(START);
      yield* h.pass();
      expect(folderTree(h.checkout.top)).toEqual(expectedTree(START));
      expect(originalsOf(h.checkout.gitDir)).toEqual([]);
    }).pipe(Effect.provide(world(START))),
  );

  it.effect("puts back what the session returned to how it started", () =>
    Effect.gen(function* () {
      const mend = yield* MemoryMend;
      const h = yield* harness(START);
      yield* mend.capture(
        withStart({ "README.md": file("changed\n"), "extra/added.txt": file("added\n") }),
      );
      yield* h.pass();
      expect(folderTree(h.checkout.top)["extra/added.txt"]).toBe("added\n");

      yield* mend.capture(START);
      const outcome = yield* h.pass();
      expect(folderTree(h.checkout.top)).toEqual(expectedTree(START));
      expect(fs.existsSync(path.join(h.checkout.top, "extra"))).toBe(false);
      expect(originalsOf(h.checkout.gitDir)).toEqual([]);
      expect(outcome.state.paths).toEqual({});
    }).pipe(Effect.provide(world(START))),
  );

  it.effect("keeps the person's edit aside before writing the session's version", () =>
    Effect.gen(function* () {
      const mend = yield* MemoryMend;
      const h = yield* harness(START);
      writeEntry(h.checkout.top, "README.md", file("my local edit\n"));
      yield* mend.capture(withStart({ "README.md": file("session edit\n") }));
      const outcome = yield* h.pass({ stamp: "t1" });

      expect(folderTree(h.checkout.top)["README.md"]).toBe("session edit\n");
      expect(keptFiles(h.checkout.gitDir)).toEqual({ "t1/README.md": "my local edit\n" });
      expect(outcome.reports).toEqual([
        { _tag: "Kept", path: "README.md", keptAt: ".git/mend/kept/t1/README.md" },
      ]);
    }).pipe(Effect.provide(world(START))),
  );

  it.effect("keeps the person's edit aside before the session's delete", () =>
    Effect.gen(function* () {
      const mend = yield* MemoryMend;
      const h = yield* harness(START);
      writeEntry(h.checkout.top, "docs/guide.md", file("my notes\n"));
      yield* mend.capture(without(START, "docs/guide.md"));
      const outcome = yield* h.pass({ stamp: "t1" });

      expect(fs.existsSync(path.join(h.checkout.top, "docs/guide.md"))).toBe(false);
      expect(keptFiles(h.checkout.gitDir)).toEqual({ "t1/docs/guide.md": "my notes\n" });
      expect(outcome.reports.map((report) => report._tag)).toEqual(["Kept"]);
    }).pipe(Effect.provide(world(START))),
  );

  it.effect("leaves an edit the person makes to a file the session does not change again", () =>
    Effect.gen(function* () {
      const mend = yield* MemoryMend;
      const h = yield* harness(START);
      yield* mend.capture(withStart({ "README.md": file("session edit\n") }));
      yield* h.pass();
      writeEntry(h.checkout.top, "README.md", file("my later edit\n"));
      yield* mend.capture(withStart({ "README.md": file("session edit\n"), "x.txt": file("x\n") }));
      yield* h.pass();
      expect(folderTree(h.checkout.top)["README.md"]).toBe("my later edit\n");
      expect(keptFiles(h.checkout.gitDir)).toEqual({});
    }).pipe(Effect.provide(world(START))),
  );

  describe("a file whose listed start is a filtered blob", () => {
    // The handoff's start tree holds blobs after git's clean filters; the captures hold the
    // bytes on disk. So a file nobody touched is listed `modified`, its `previousBlob` the
    // filtered one, while the folder already holds the listed `blob`.
    const cases = [
      {
        name: "an LFS pointer",
        start: file("version https://git-lfs.github.com/spec/v1\noid sha256:abc\nsize 12\n"),
        disk: file("PNG bytes...\n"),
      },
      {
        name: "line endings normalised to LF",
        start: file("one\ntwo\n"),
        disk: file("one\r\ntwo\r\n"),
      },
    ];
    for (const { name, start, disk } of cases) {
      it.effect(`${name}: writes nothing, keeps nothing, says nothing`, () =>
        Effect.gen(function* () {
          const mend = yield* MemoryMend;
          const h = yield* harness(withStart({ "asset.bin": disk }));
          const absolute = path.join(h.checkout.top, "asset.bin");
          const before = fs.statSync(absolute);
          yield* mend.capture(withStart({ "asset.bin": disk }));
          const outcome = yield* h.pass();

          const after = fs.statSync(absolute);
          expect(after.ino).toBe(before.ino);
          expect(after.mtimeMs).toBe(before.mtimeMs);
          expect(keptFiles(h.checkout.gitDir)).toEqual({});
          expect(originalsOf(h.checkout.gitDir)).toEqual([]);
          expect(outcome.reports).toEqual([]);
          expect(Object.keys(outcome.state.paths)).toEqual(["asset.bin"]);
        }).pipe(Effect.provide(world(withStart({ "asset.bin": start })))),
      );
    }

    it.effect("a real conflict beside it: the person's version is kept first", () =>
      Effect.gen(function* () {
        const mend = yield* MemoryMend;
        const h = yield* harness(withStart({ "asset.bin": file("on disk\r\n") }));
        writeEntry(h.checkout.top, "asset.bin", file("the person's edit\r\n"));
        yield* mend.capture(withStart({ "asset.bin": file("the session's edit\r\n") }));
        const outcome = yield* h.pass({ stamp: "t1" });
        expect(folderTree(h.checkout.top)["asset.bin"]).toBe("the session's edit\r\n");
        expect(keptFiles(h.checkout.gitDir)).toEqual({ "t1/asset.bin": "the person's edit\r\n" });
        expect(outcome.reports.map((report) => report._tag)).toEqual(["Kept"]);
      }).pipe(Effect.provide(world(withStart({ "asset.bin": file("on disk\n") })))),
    );
  });

  it.effect("writes nothing while the listing is truncated, and says so", () =>
    Effect.gen(function* () {
      const mend = yield* MemoryMend;
      const h = yield* harness(START);
      yield* mend.update((w) => ({ ...w, truncated: true }));
      yield* mend.capture(withStart({ "README.md": file("session\n") }));
      const outcome = yield* h.pass();
      expect(folderTree(h.checkout.top)).toEqual(expectedTree(START));
      expect(outcome.reports).toEqual([{ _tag: "Truncated" }]);
    }).pipe(Effect.provide(world(START))),
  );

  it.effect("refuses bytes whose blob id is not the listed one", () =>
    Effect.gen(function* () {
      const mend = yield* MemoryMend;
      const h = yield* harness(START);
      yield* mend.script("README.md", ["corrupt"]);
      yield* mend.capture(withStart({ "README.md": file("session\n") }));
      const outcome = yield* h.pass();
      expect(folderTree(h.checkout.top)["README.md"]).toBe("hello\n");
      expect(outcome.reports).toEqual([
        { _tag: "Skipped", path: "README.md", reason: { _tag: "Mismatch" } },
      ]);
      expect(fs.readdirSync(path.join(h.checkout.gitDir, "mend", "tmp"))).toEqual([]);
    }).pipe(Effect.provide(world(START))),
  );

  it.live("asks again while the server prepares the file", () =>
    Effect.gen(function* () {
      const mend = yield* MemoryMend;
      const h = yield* harness(START);
      yield* mend.script("README.md", ["preparing", "preparing"]);
      yield* mend.capture(withStart({ "README.md": file("session\n") }));
      const outcome = yield* h.pass();
      expect(folderTree(h.checkout.top)["README.md"]).toBe("session\n");
      expect(outcome.incomplete).toBe(false);
    }).pipe(Effect.provide(world(START))),
  );

  it.effect("skips a file over the limit and says so", () =>
    Effect.gen(function* () {
      const mend = yield* MemoryMend;
      const h = yield* harness(START);
      yield* mend.capture(withStart({ "big.bin": file("x".repeat(100)) }));
      const outcome = yield* h.pass({ fileBytes: 50 });
      expect(fs.existsSync(path.join(h.checkout.top, "big.bin"))).toBe(false);
      expect(outcome.reports).toEqual([
        { _tag: "Skipped", path: "big.bin", reason: { _tag: "TooLarge", bytes: 100, limit: 50 } },
      ]);
    }).pipe(Effect.provide(world(START))),
  );

  it.effect("never writes a path the handoff left behind, and says so once it changes", () =>
    Effect.gen(function* () {
      const mend = yield* MemoryMend;
      const h = yield* harness(START, { neverCopied: [".env"] });
      writeEntry(h.checkout.top, ".env", file("SECRET=mine\n"));
      yield* mend.capture(withStart({ ".env": file("SECRET=session\n") }));
      const outcome = yield* h.pass();
      expect(folderTree(h.checkout.top)[".env"]).toBe("SECRET=mine\n");
      expect(outcome.reports).toEqual([{ _tag: "LeftBehindChanged", path: ".env" }]);
    }).pipe(Effect.provide(world(START))),
  );

  it.effect("writes nothing through a parent that became a symbolic link", () =>
    Effect.gen(function* () {
      const mend = yield* MemoryMend;
      const h = yield* harness(START);
      yield* mend.capture(withStart({ "src/app.ts": file("one\n") }));
      yield* h.pass();

      // Between passes, src/ becomes a link to a folder outside the checkout.
      const outside = fs.mkdtempSync(path.join(path.dirname(h.checkout.top), "outside-"));
      fs.writeFileSync(path.join(outside, "app.ts"), "outside\n");
      fs.rmSync(path.join(h.checkout.top, "src"), { recursive: true });
      fs.symlinkSync(outside, path.join(h.checkout.top, "src"));

      yield* mend.capture(withStart({ "src/app.ts": file("two\n") }));
      const outcome = yield* h.pass();
      expect(fs.readFileSync(path.join(outside, "app.ts"), "utf8")).toBe("outside\n");
      expect(outcome.reports).toEqual([
        {
          _tag: "Skipped",
          path: "src/app.ts",
          reason: { _tag: "Parent", parent: "src", is: "link" },
        },
      ]);
      fs.rmSync(outside, { recursive: true, force: true });
    }).pipe(Effect.provide(world(START))),
  );

  it.effect(
    "on a folder that ignores case, skips the second of two names that differ by case",
    () =>
      Effect.gen(function* () {
        const mend = yield* MemoryMend;
        const h = yield* harness(START);
        yield* mend.capture(withStart({ "Notes.md": file("one\n"), "NOTES.md": file("two\n") }));
        const outcome = yield* h.pass({ ignoresCase: true });
        const tree = folderTree(h.checkout.top);
        expect(tree["NOTES.md"]).toBe("two\n");
        expect(tree["Notes.md"]).toBeUndefined();
        expect(outcome.reports).toEqual([
          { _tag: "Skipped", path: "Notes.md", reason: { _tag: "Case", other: "NOTES.md" } },
        ]);
      }).pipe(Effect.provide(world(START))),
  );

  it.effect("reports what the server lists as skipped, and refused paths", () =>
    Effect.gen(function* () {
      const mend = yield* MemoryMend;
      const h = yield* harness(START);
      yield* mend.update((w) => ({ ...w, skipped: [{ path: "vendor/lib", reason: "gitlink" }] }));
      yield* mend.capture(withStart({ ".GIT/config": file("x\n") }));
      const outcome = yield* h.pass();
      expect(fs.existsSync(path.join(h.checkout.top, ".GIT"))).toBe(false);
      expect(outcome.reports).toEqual([
        { _tag: "Skipped", path: "vendor/lib", reason: { _tag: "Server", reason: "gitlink" } },
        { _tag: "Skipped", path: ".GIT/config", reason: { _tag: "Path", refusal: "git" } },
      ]);
    }).pipe(Effect.provide(world(START))),
  );
});

describe("a crash between any two steps", () => {
  // The session edits one file the person also edited, deletes one, adds one in a new folder,
  // flips a mode and adds a link: every kind of step, with a local edit that must survive.
  const session = treeOf({
    "README.md": file("session edit\n"),
    "src/app.ts": file("export const app = 1;\n"),
    "bin/run": file("#!/bin/sh\necho run\n"),
    "new/dir/file.txt": file("new\n"),
    "LINK.md": link("README.md"),
  });

  /** How many file system changes an uninterrupted pass makes. */
  const changesOfOnePass = Effect.gen(function* () {
    for (let budget = 0; budget < 500; budget++) {
      const exit = yield* attempt(budget);
      if (Exit.isSuccess(exit)) return budget;
    }
    return yield* Effect.die(new Error("a pass never finished"));
  });

  const attempt = (budget: number) =>
    Effect.gen(function* () {
      const mend = yield* MemoryMend;
      const h = yield* harness(START);
      writeEntry(h.checkout.top, "README.md", file("my local edit\n"));
      yield* mend.capture(session);
      const crashed = yield* h.pass().pipe(Effect.provide(crashingFileSystem(budget)), Effect.exit);
      // The copy starts again, on a file system that works, and runs its pass.
      yield* h.pass();
      expect(folderTree(h.checkout.top)).toEqual(expectedTree(session));
      // The person's edit is somewhere: it was kept aside before the session's version landed.
      expect(Object.values(keptFiles(h.checkout.gitDir))).toContain("my local edit\n");
      // No temporary file at a real path.
      expect(
        Object.keys(folderTree(h.checkout.top)).filter((p) => p.includes(".mend-copy-")),
      ).toEqual([]);
      return crashed;
    }).pipe(
      Effect.scoped,
      Effect.provide(Layer.mergeAll(layerMemory({ start: START }), NodeFiles)),
    );

  it.effect("loses nothing and ends level, wherever the crash lands", () =>
    Effect.gen(function* () {
      const steps = yield* changesOfOnePass;
      // Enough steps that every kind of change was crossed.
      expect(steps).toBeGreaterThan(15);
    }),
  );
});
