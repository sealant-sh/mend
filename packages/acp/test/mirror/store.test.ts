import { execFileSync, spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { describe, expect, it } from "@effect/vitest";
import { Effect, Exit, Path, Scope } from "effect";

import { blobIdOf, linkBlobIdOf } from "../../src/mirror/blob-id.ts";
import { emptyState, type MirrorState } from "../../src/mirror/state.ts";
import {
  holdLock,
  loadState,
  prepareStateDir,
  saveState,
  stateDirOf,
} from "../../src/mirror/store.ts";
import { NodeFiles } from "./folder.ts";

const tempGitDir = Effect.acquireRelease(
  Effect.sync(() => fs.mkdtempSync(path.join(os.tmpdir(), "mend-acp-store-"))),
  (dir) => Effect.sync(() => fs.rmSync(dir, { recursive: true, force: true })),
);

const STATE: MirrorState = {
  ...emptyState({
    server: "http://mend.test",
    sessionId: "session-1",
    worktreeId: "wt-1",
    from: "start",
    neverCopied: [".env", "big.bin"],
  }),
  algorithm: "sha1",
  lastCapture: "a".repeat(64),
  paths: {
    "README.md": { _tag: "File", blob: "b".repeat(40), executable: false },
    "bin/run": { _tag: "File", blob: "c".repeat(40), executable: true },
    "LINK.md": { _tag: "Link", target: "README.md", blob: "d".repeat(40) },
    "gone.txt": { _tag: "Absent" },
  },
};

describe("mirror.json", () => {
  it.effect("reads back what was saved", () =>
    Effect.gen(function* () {
      const dir = stateDirOf(yield* Path.Path, yield* tempGitDir);
      yield* prepareStateDir(dir);
      yield* saveState(dir, STATE);
      expect(yield* loadState(dir, "t")).toEqual({ _tag: "Loaded", state: STATE });
    }).pipe(Effect.provide(NodeFiles)),
  );

  it.effect("moves an unreadable one aside, so the copy starts over from the listing", () =>
    Effect.gen(function* () {
      const dir = stateDirOf(yield* Path.Path, yield* tempGitDir);
      yield* prepareStateDir(dir);
      for (const text of ["{not json", JSON.stringify({ ...STATE, version: 2 })]) {
        fs.writeFileSync(dir.mirrorJson, text);
        const loaded = yield* loadState(dir, "t");
        expect(loaded).toEqual({ _tag: "Unreadable", movedTo: `${dir.mirrorJson}.unreadable-t` });
        expect(fs.readFileSync(`${dir.mirrorJson}.unreadable-t`, "utf8")).toBe(text);
        expect(yield* loadState(dir, "t")).toEqual({ _tag: "None" });
      }
    }).pipe(Effect.provide(NodeFiles)),
  );
});

const modeOf = (file: string) => fs.statSync(file).mode & 0o777;

describe("the state folder", () => {
  it.effect("is the person's alone: folders 0700, files 0600", () =>
    Effect.gen(function* () {
      const dir = stateDirOf(yield* Path.Path, yield* tempGitDir);
      yield* holdLock(dir);
      yield* prepareStateDir(dir);
      yield* saveState(dir, STATE);
      expect([dir.root, dir.tmp, dir.originals].map(modeOf)).toEqual([0o700, 0o700, 0o700]);
      expect([dir.lock, dir.mirrorJson].map(modeOf)).toEqual([0o600, 0o600]);
    }).pipe(Effect.provide(NodeFiles)),
  );
});

describe("the folder's lock", () => {
  it.effect("lets one copy hold it, refuses a second, and frees it when the first ends", () =>
    Effect.gen(function* () {
      const dir = stateDirOf(yield* Path.Path, yield* tempGitDir);
      const first = yield* Scope.make();
      yield* holdLock(dir).pipe(Scope.provide(first));

      const second = yield* holdLock(dir).pipe(Effect.scoped, Effect.flip);
      expect(second._tag).toBe("MirrorBusy");
      expect(second.holder).toContain(`process ${process.pid}`);

      yield* Scope.close(first, Exit.void);
      expect(fs.existsSync(dir.lock)).toBe(false);
      yield* holdLock(dir).pipe(Effect.scoped);
    }).pipe(Effect.provide(NodeFiles)),
  );

  it.effect("takes over a lock whose process on this machine is gone", () =>
    Effect.gen(function* () {
      const dir = stateDirOf(yield* Path.Path, yield* tempGitDir);
      // A process that has already exited leaves its pid behind.
      const child = spawn(process.execPath, ["-e", ""]);
      const pid = child.pid ?? 0;
      yield* Effect.promise(() => new Promise((resolve) => child.on("exit", resolve)));
      fs.mkdirSync(dir.root, { recursive: true });
      fs.writeFileSync(dir.lock, JSON.stringify({ pid, host: os.hostname() }));
      yield* holdLock(dir).pipe(Effect.scoped);
    }).pipe(Effect.provide(NodeFiles)),
  );
});

const gitHashObject = (format: "sha1" | "sha256", input: Uint8Array): string => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "mend-acp-blob-"));
  try {
    execFileSync("git", ["init", "-q", `--object-format=${format}`], { cwd: repo });
    return execFileSync("git", ["hash-object", "--stdin"], { cwd: repo, input }).toString().trim();
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
};

describe("blob ids", () => {
  it("are git's, for sha1 and sha256 repositories, files and links", () => {
    const inputs = [
      new Uint8Array(),
      new TextEncoder().encode("hello\r\n"),
      new Uint8Array([0, 255, 10]),
    ];
    for (const algorithm of ["sha1", "sha256"] as const)
      for (const input of inputs)
        expect(blobIdOf(algorithm, input)).toBe(gitHashObject(algorithm, input));
    expect(linkBlobIdOf("sha1", "README.md")).toBe(
      gitHashObject("sha1", new TextEncoder().encode("README.md")),
    );
  });
});
