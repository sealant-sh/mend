import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { describe, expect, it } from "@effect/vitest";
import { Effect, Exit, Layer } from "effect";

import { appendJournal, saveOriginal } from "../../src/mirror/store.ts";
import {
  crashingFileSystem,
  expectedTree,
  folderTree,
  keptFiles,
  makeCheckout,
  NodeFiles,
  type TestCheckout,
  writeEntry,
} from "./folder.ts";
import { harness, world } from "./harness.ts";
import { file, gitBlobId, layerMemory, link, MemoryMend, treeOf } from "./memory-source.ts";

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
      expect(fs.existsSync(path.join(h.checkout.top, "specs"))).toBe(false);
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
        const outcome = yield* h.pass({ folding: { case: true, unicode: false } });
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

const modeOf = (top: string, relative: string): number =>
  fs.statSync(path.join(top, relative)).mode & 0o777;

/** Runs `effect` with the process's umask set to `mask`, and puts the old one back after. */
const withUmask = <A, E, R>(mask: number, effect: Effect.Effect<A, E, R>) =>
  Effect.acquireUseRelease(
    Effect.sync(() => process.umask(mask)),
    () => effect,
    (previous) => Effect.sync(() => void process.umask(previous)),
  );

describe("permissions", () => {
  it.effect("a 0600 file stays 0600 across the session's edit and its restore", () =>
    Effect.gen(function* () {
      const mend = yield* MemoryMend;
      const h = yield* harness(START);
      fs.chmodSync(path.join(h.checkout.top, "README.md"), 0o600);
      yield* mend.capture(withStart({ "README.md": file("session edit\n") }));
      yield* h.pass();
      expect(folderTree(h.checkout.top)["README.md"]).toBe("session edit\n");
      expect(modeOf(h.checkout.top, "README.md")).toBe(0o600);

      yield* mend.capture(START);
      yield* h.pass();
      expect(folderTree(h.checkout.top)["README.md"]).toBe("hello\n");
      expect(modeOf(h.checkout.top, "README.md")).toBe(0o600);
    }).pipe(Effect.provide(world(START))),
  );

  it.effect("a new file takes the umask: 0600, or 0700 when executable, under umask 077", () =>
    withUmask(
      0o077,
      Effect.gen(function* () {
        const mend = yield* MemoryMend;
        const h = yield* harness(START);
        yield* mend.capture(
          withStart({ "new.txt": file("new\n"), "tool.sh": file("#!/bin/sh\n", true) }),
        );
        yield* h.pass();
        expect(modeOf(h.checkout.top, "new.txt")).toBe(0o600);
        expect(modeOf(h.checkout.top, "tool.sh")).toBe(0o700);
      }),
    ).pipe(Effect.provide(world(START))),
  );

  it.effect(
    "a person's chmod +x survives the session's content edit, with nothing kept or said",
    () =>
      Effect.gen(function* () {
        const mend = yield* MemoryMend;
        const h = yield* harness(START);
        yield* mend.capture(withStart({ "tool.sh": file("one\n") }));
        yield* h.pass();
        fs.chmodSync(path.join(h.checkout.top, "tool.sh"), 0o755);

        yield* mend.capture(withStart({ "tool.sh": file("two\n") }));
        const outcome = yield* h.pass();
        expect(folderTree(h.checkout.top)["tool.sh"]).toBe("x two\n");
        expect(keptFiles(h.checkout.gitDir)).toEqual({});
        expect(outcome.reports).toEqual([]);
      }).pipe(Effect.provide(world(START))),
  );

  it.effect("the session's own flip of the flag still wins over the folder's bit", () =>
    Effect.gen(function* () {
      const mend = yield* MemoryMend;
      const h = yield* harness(START);
      yield* mend.capture(withStart({ "tool.sh": file("one\n") }));
      yield* h.pass();
      yield* mend.capture(withStart({ "tool.sh": file("one\n", true) }));
      yield* h.pass();
      expect(folderTree(h.checkout.top)["tool.sh"]).toBe("x one\n");
    }).pipe(Effect.provide(world(START))),
  );
});

describe("what is the person's by another name", () => {
  const IGNORING = treeOf({ ...Object.fromEntries(START), ".gitignore": file("*.local\n") });

  it.effect("an ignored file the person has is never replaced; one they lack is written", () =>
    Effect.gen(function* () {
      const mend = yield* MemoryMend;
      const h = yield* harness(IGNORING);
      writeEntry(h.checkout.top, "settings.local", file("mine\n"));
      yield* mend.capture(
        treeOf({
          ...Object.fromEntries(IGNORING),
          "settings.local": file("the session's\n"),
          "other.local": file("new\n"),
        }),
      );
      const outcome = yield* h.pass();
      expect(folderTree(h.checkout.top)["settings.local"]).toBe("mine\n");
      expect(folderTree(h.checkout.top)["other.local"]).toBe("new\n");
      expect(keptFiles(h.checkout.gitDir)).toEqual({});
      expect(outcome.reports).toEqual([
        { _tag: "Skipped", path: "settings.local", reason: { _tag: "Ignored" } },
      ]);
    }).pipe(
      Effect.provide(
        world(treeOf({ ...Object.fromEntries(START), ".gitignore": file("*.local\n") })),
      ),
    ),
  );

  it.effect("on a file system that folds case, a name differing only by case is left alone", () =>
    Effect.gen(function* () {
      const mend = yield* MemoryMend;
      const h = yield* harness(START);
      yield* mend.capture(withStart({ "readme.md": file("the session's\n") }));
      const outcome = yield* h.pass({ folding: { case: true, unicode: false } });
      expect(folderTree(h.checkout.top)["README.md"]).toBe("hello\n");
      expect(folderTree(h.checkout.top)["readme.md"]).toBeUndefined();
      expect(outcome.reports).toEqual([
        { _tag: "Skipped", path: "readme.md", reason: { _tag: "Case", other: "README.md" } },
      ]);
    }).pipe(Effect.provide(world(START))),
  );

  it.effect("on a file system that folds Unicode forms, the other spelling is left alone", () =>
    Effect.gen(function* () {
      const mend = yield* MemoryMend;
      const h = yield* harness(START);
      const decomposed = "cafe\u0301.txt";
      const composed = "caf\u00e9.txt";
      writeEntry(h.checkout.top, decomposed, file("mine\n"));
      yield* mend.capture(withStart({ [composed]: file("the session's\n") }));
      const outcome = yield* h.pass({ folding: { case: false, unicode: true } });
      expect(folderTree(h.checkout.top)[decomposed]).toBe("mine\n");
      expect(folderTree(h.checkout.top)[composed]).toBeUndefined();
      expect(outcome.reports).toEqual([
        { _tag: "Skipped", path: composed, reason: { _tag: "Case", other: decomposed } },
      ]);
    }).pipe(Effect.provide(world(START))),
  );

  it.effect(
    "a link the person put where the copy wrote a file is kept, even with the same blob",
    () =>
      Effect.gen(function* () {
        const mend = yield* MemoryMend;
        const h = yield* harness(START);
        yield* mend.capture(withStart({ "a.txt": file("x") }));
        yield* h.pass();
        // A link whose target text is `x` has the blob id of a file holding `x`.
        fs.rmSync(path.join(h.checkout.top, "a.txt"));
        fs.symlinkSync("x", path.join(h.checkout.top, "a.txt"));

        yield* mend.capture(withStart({ "a.txt": file("y") }));
        const outcome = yield* h.pass({ stamp: "t1" });
        expect(folderTree(h.checkout.top)["a.txt"]).toBe("y");
        expect(keptFiles(h.checkout.gitDir)).toEqual({ "t1/a.txt": "-> x" });
        expect(outcome.reports.map((report) => report._tag)).toEqual(["Kept"]);
      }).pipe(Effect.provide(world(START))),
  );
});

/** Runs `effect` with a `git` first on PATH that fails `check-ignore` (exit 128), real otherwise. */
const withCheckIgnoreFailing = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.acquireUseRelease(
    Effect.sync(() => {
      const real = execFileSync("sh", ["-c", "command -v git"]).toString().trim();
      const bin = fs.mkdtempSync(path.join(os.tmpdir(), "mend-fake-git-"));
      fs.writeFileSync(
        path.join(bin, "git"),
        `#!/bin/sh\ncase "$*" in *check-ignore*) echo "fatal: a stand-in failure" >&2; exit 128;; esac\nexec ${real} "$@"\n`,
        { mode: 0o755 },
      );
      const previous = process.env["PATH"];
      process.env["PATH"] = `${bin}${path.delimiter}${previous ?? ""}`;
      return { bin, previous };
    }),
    () => effect,
    ({ bin, previous }) =>
      Effect.sync(() => {
        process.env["PATH"] = previous;
        fs.rmSync(bin, { recursive: true, force: true });
      }),
  );

describe("round two of the audit", () => {
  const LINKED = treeOf({ ...Object.fromEntries(START), lnk: link("README.md") });

  it.effect("a link the session turns into a folder does not hold up the other files", () =>
    Effect.gen(function* () {
      const mend = yield* MemoryMend;
      const h = yield* harness(LINKED);
      // A file of the person's that the session also adds: git still answers for the batch, so
      // it is kept aside and said, not left as unchecked.
      writeEntry(h.checkout.top, "mine.txt", file("mine\n"));
      const session = treeOf({
        ...Object.fromEntries(START),
        "README.md": file("session edit\n"),
        "lnk/inside.txt": file("inside\n"),
        "mine.txt": file("the session's\n"),
      });
      yield* mend.capture(session);
      const outcome = yield* h.pass({ stamp: "t1" });
      expect(folderTree(h.checkout.top)).toEqual(expectedTree(session));
      // The tracked link was the session's starting entry: removed, not kept, nothing said.
      expect(keptFiles(h.checkout.gitDir)).toEqual({ "t1/mine.txt": "mine\n" });
      expect(
        outcome.reports.map((report) => `${report._tag} ${"path" in report ? report.path : ""}`),
      ).toEqual(["Kept mine.txt"]);
    }).pipe(Effect.provide(world(LINKED))),
  );

  it.effect(
    "a write below a link of the person's is refused alone; the rest are still checked",
    () =>
      Effect.gen(function* () {
        const mend = yield* MemoryMend;
        const h = yield* harness(START);
        const outside = fs.mkdtempSync(path.join(os.tmpdir(), "mend-outside-"));
        fs.symlinkSync(outside, path.join(h.checkout.top, "ext"));
        writeEntry(h.checkout.top, "mine.txt", file("mine\n"));
        yield* mend.capture(
          withStart({ "ext/x.txt": file("x\n"), "mine.txt": file("the session's\n") }),
        );
        const outcome = yield* h.pass({ stamp: "t1" });
        expect(fs.readdirSync(outside)).toEqual([]);
        // git answered for the batch: mine.txt is the person's, kept and said, not unchecked.
        expect(keptFiles(h.checkout.gitDir)).toEqual({ "t1/mine.txt": "mine\n" });
        expect(outcome.reports).toEqual([
          {
            _tag: "Skipped",
            path: "ext/x.txt",
            reason: { _tag: "Parent", parent: "ext", is: "link" },
          },
          { _tag: "Kept", path: "mine.txt", keptAt: ".git/mend/kept/t1/mine.txt" },
        ]);
        fs.rmSync(outside, { recursive: true, force: true });
      }).pipe(Effect.provide(world(START))),
  );

  it.effect(
    "when git cannot check the ignore rules, the person's file stays and the rest go on",
    () =>
      withCheckIgnoreFailing(
        Effect.gen(function* () {
          const mend = yield* MemoryMend;
          const h = yield* harness(START);
          writeEntry(h.checkout.top, "notes.txt", file("mine\n"));
          yield* mend.capture(
            withStart({
              "README.md": file("session edit\n"),
              "notes.txt": file("the session's\n"),
              "new.txt": file("new\n"),
            }),
          );
          const outcome = yield* h.pass();
          const tree = folderTree(h.checkout.top);
          expect(tree["README.md"]).toBe("session edit\n");
          expect(tree["new.txt"]).toBe("new\n");
          expect(tree["notes.txt"]).toBe("mine\n");
          expect(outcome.reports).toEqual([
            { _tag: "Skipped", path: "notes.txt", reason: { _tag: "Unchecked" } },
          ]);
        }),
      ).pipe(Effect.provide(world(START))),
  );

  it.effect("on a folding file system, a parent folder spelt another way is left alone", () =>
    Effect.gen(function* () {
      const mend = yield* MemoryMend;
      const h = yield* harness(START);
      writeEntry(h.checkout.top, "Specs/guide.md", file("mine\n"));
      writeEntry(h.checkout.top, "cafe\u0301/a.txt", file("mine\n"));
      yield* mend.capture(
        withStart({
          "specs/config.json": file("{}\n"),
          "caf\u00e9/b.txt": file("the session's\n"),
        }),
      );
      const outcome = yield* h.pass({ folding: { case: true, unicode: true } });
      expect(fs.existsSync(path.join(h.checkout.top, "specs"))).toBe(false);
      expect(fs.existsSync(path.join(h.checkout.top, "caf\u00e9"))).toBe(false);
      expect(outcome.reports).toEqual([
        { _tag: "Skipped", path: "caf\u00e9/b.txt", reason: { _tag: "Case", other: "cafe\u0301" } },
        { _tag: "Skipped", path: "specs/config.json", reason: { _tag: "Case", other: "Specs" } },
      ]);
    }).pipe(Effect.provide(world(START))),
  );

  it.effect("a content edit keeps a 0744 file at exactly 0744", () =>
    Effect.gen(function* () {
      const mend = yield* MemoryMend;
      const h = yield* harness(START);
      yield* mend.capture(withStart({ "tool.sh": file("one\n") }));
      yield* h.pass();
      fs.chmodSync(path.join(h.checkout.top, "tool.sh"), 0o744);
      yield* mend.capture(withStart({ "tool.sh": file("two\n") }));
      yield* h.pass();
      expect(modeOf(h.checkout.top, "tool.sh")).toBe(0o744);
      expect(folderTree(h.checkout.top)["tool.sh"]).toBe("x two\n");
    }).pipe(Effect.provide(world(START))),
  );

  const WITH_X = treeOf({ ...Object.fromEntries(START), "a.txt": file("x") });

  it.effect(
    "a link the person put over a tracked file is kept, though its blob is the start's",
    () =>
      Effect.gen(function* () {
        const mend = yield* MemoryMend;
        const h = yield* harness(WITH_X);
        // The link's target text `x` has the blob of the tracked file's starting bytes.
        fs.rmSync(path.join(h.checkout.top, "a.txt"));
        fs.symlinkSync("x", path.join(h.checkout.top, "a.txt"));
        yield* mend.capture(treeOf({ ...Object.fromEntries(WITH_X), "a.txt": file("y") }));
        const outcome = yield* h.pass({ stamp: "t1" });
        expect(folderTree(h.checkout.top)["a.txt"]).toBe("y");
        expect(keptFiles(h.checkout.gitDir)).toEqual({ "t1/a.txt": "-> x" });
        expect(outcome.reports.map((report) => report._tag)).toEqual(["Kept"]);
      }).pipe(Effect.provide(world(WITH_X))),
  );
});

describe("after a crash in the first pass", () => {
  it.effect("an empty listing still puts back what the copy wrote, with no algorithm saved", () =>
    Effect.gen(function* () {
      const mend = yield* MemoryMend;
      const h = yield* harness(START);
      // The first pass wrote `new.txt` and died before mirror.json named an algorithm: an
      // original saying it did not exist, a journaled write, and the file.
      const absolute = path.join(h.checkout.top, "new.txt");
      yield* saveOriginal(h.dir, "new.txt", absolute, { _tag: "Absent" }, null);
      yield* appendJournal(h.dir, "new.txt", {
        _tag: "File",
        blob: gitBlobId(new TextEncoder().encode("hi\n")),
        executable: false,
      });
      fs.writeFileSync(absolute, "hi\n");

      // The session put everything back: the listing is empty.
      yield* mend.capture(START);
      const outcome = yield* h.pass();
      expect(fs.existsSync(absolute)).toBe(false);
      expect(outcome.incomplete).toBe(false);
      expect(keptFiles(h.checkout.gitDir)).toEqual({});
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
    // Git makes the starting checkout once; each attempt gets a copy of it.
    const start = yield* makeCheckout(START);
    // Each attempt has its own folder and its own Mend, so a few run at once. A budget past the
    // first one that finishes finishes too, and is checked the same way.
    const together = 4;
    for (let first = 0; first < 500; first += together) {
      const budgets = Array.from({ length: together }, (_, i) => first + i);
      const exits = yield* Effect.forEach(budgets, (budget) => attempt(budget, start), {
        concurrency: together,
      });
      const finished = exits.findIndex(Exit.isSuccess);
      if (finished !== -1) return first + finished;
    }
    return yield* Effect.die(new Error("a pass never finished"));
  }).pipe(Effect.scoped);

  const attempt = (budget: number, start: TestCheckout) =>
    Effect.gen(function* () {
      const mend = yield* MemoryMend;
      const h = yield* harness(START, { copyOf: start });
      writeEntry(h.checkout.top, "README.md", file("my local edit\n"));
      fs.chmodSync(path.join(h.checkout.top, "README.md"), 0o600);
      yield* mend.capture(session);
      const crashed = yield* h.pass().pipe(Effect.provide(crashingFileSystem(budget)), Effect.exit);
      // The copy starts again, on a file system that works, and runs its pass.
      yield* h.pass();
      expect(folderTree(h.checkout.top)).toEqual(expectedTree(session));
      // The path keeps its permissions, a crash between kept/ and the rename included.
      expect(modeOf(h.checkout.top, "README.md")).toBe(0o600);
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
