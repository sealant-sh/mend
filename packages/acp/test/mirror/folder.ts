import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodePath from "@effect/platform-node/NodePath";
import { Effect, FileSystem, Layer, Path, type Scope } from "effect";

import { type MemoryEntry, type Tree } from "./memory-source.ts";

/** A real temporary git checkout for the copy to write into, removed with the scope. */
export interface TestCheckout {
  readonly top: string;
  readonly gitDir: string;
  readonly head: string;
}

const git = (cwd: string, ...args: ReadonlyArray<string>): string =>
  execFileSync(
    "git",
    [
      "-c",
      "user.name=Mend Test",
      "-c",
      "user.email=test@mend.invalid",
      "-c",
      "commit.gpgsign=false",
      "-c",
      "maintenance.auto=false",
      "-c",
      "gc.auto=0",
      ...args,
    ],
    { cwd, env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1" }, stdio: ["ignore", "pipe", "pipe"] },
  ).toString();

export const writeEntry = (top: string, relative: string, entry: MemoryEntry): void => {
  const target = path.join(top, relative);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.rmSync(target, { force: true });
  if (entry.kind === "link") fs.symlinkSync(entry.target, target);
  else fs.writeFileSync(target, entry.bytes, { mode: entry.executable === true ? 0o755 : 0o644 });
};

/** A checkout whose one commit holds `tree`. */
export const makeCheckout = (tree: Tree): Effect.Effect<TestCheckout, never, Scope.Scope> =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const top = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "mend-acp-mirror-")));
      git(top, "init", "-q", "-b", "main");
      fs.appendFileSync(path.join(top, ".git", "config"), "[maintenance]\n\tauto = false\n");
      for (const [relative, entry] of tree) writeEntry(top, relative, entry);
      git(top, "add", "-A");
      git(top, "commit", "-q", "--allow-empty", "-m", "start");
      return {
        top,
        gitDir: path.join(top, ".git"),
        head: git(top, "rev-parse", "HEAD").trim(),
      };
    }),
    (checkout) => Effect.sync(() => fs.rmSync(checkout.top, { recursive: true, force: true })),
  );

/**
 * A copy of `from`, `.git` included, in a new temporary folder: the same checkout as
 * `makeCheckout` of the same tree, without running git again. For a test that needs one fresh
 * checkout per attempt.
 */
export const copyCheckout = (from: TestCheckout): Effect.Effect<TestCheckout, never, Scope.Scope> =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const top = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "mend-acp-mirror-")));
      fs.cpSync(from.top, top, { recursive: true, verbatimSymlinks: true });
      return { top, gitDir: path.join(top, ".git"), head: from.head };
    }),
    (checkout) => Effect.sync(() => fs.rmSync(checkout.top, { recursive: true, force: true })),
  );

/** What the folder holds, `.git` aside: each file's text and executable bit, each link's target. */
export const folderTree = (top: string): Record<string, string> => {
  const out: Record<string, string> = {};
  const walk = (dir: string) => {
    for (const name of fs.readdirSync(dir)) {
      if (dir === top && name === ".git") continue;
      const full = path.join(dir, name);
      const relative = path.relative(top, full).split(path.sep).join("/");
      const stat = fs.lstatSync(full);
      if (stat.isSymbolicLink()) out[relative] = `-> ${fs.readlinkSync(full)}`;
      else if (stat.isDirectory()) walk(full);
      else
        out[relative] = `${(stat.mode & 0o111) !== 0 ? "x " : ""}${fs.readFileSync(full, "utf8")}`;
    }
  };
  walk(top);
  return out;
};

/** The same picture of a memory tree. */
export const expectedTree = (tree: Tree): Record<string, string> =>
  Object.fromEntries(
    [...tree].map(([relative, entry]) => [
      relative,
      entry.kind === "link"
        ? `-> ${entry.target}`
        : `${entry.executable === true ? "x " : ""}${new TextDecoder().decode(entry.bytes)}`,
    ]),
  );

/** Every file under `kept/`, by its path below the pass's folder, with its text. */
export const keptFiles = (gitDir: string): Record<string, string> => {
  const root = path.join(gitDir, "mend", "kept");
  const out: Record<string, string> = {};
  if (!fs.existsSync(root)) return out;
  for (const stamp of fs.readdirSync(root)) {
    const walk = (dir: string) => {
      for (const name of fs.readdirSync(dir)) {
        const full = path.join(dir, name);
        const stat = fs.lstatSync(full);
        if (stat.isDirectory()) walk(full);
        else {
          const relative = path.relative(path.join(root, stamp), full).split(path.sep).join("/");
          out[`${stamp}/${relative}`] = stat.isSymbolicLink()
            ? `-> ${fs.readlinkSync(full)}`
            : fs.readFileSync(full, "utf8");
        }
      }
    };
    walk(path.join(root, stamp));
  }
  return out;
};

export const NodeFiles: Layer.Layer<FileSystem.FileSystem | Path.Path> = Layer.mergeAll(
  NodeFileSystem.layer,
  NodePath.layer,
);

/** Thrown into the copy where a crash stops it. */
export class Crash extends Error {
  constructor() {
    super("crash injected");
  }
}

/**
 * The real file system, except that after `budget` changes every further call dies, as if the
 * process had been killed there. Reads count too once the budget is spent: nothing runs after a
 * crash.
 */
export const crashingFileSystem = (budget: number): Layer.Layer<FileSystem.FileSystem> =>
  Layer.effect(
    FileSystem.FileSystem,
    Effect.gen(function* () {
      const real = yield* FileSystem.FileSystem;
      let left = budget;
      /** A change: it spends the budget, and dies once it is spent. */
      const change = <A, E, R>(run: () => Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
        Effect.suspend(() => {
          left -= 1;
          return left < 0 ? Effect.die(new Crash()) : run();
        });
      /** A read: free, but nothing runs after a crash. */
      const read = <A, E, R>(run: () => Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
        Effect.suspend(() => (left < 0 ? Effect.die(new Crash()) : run()));
      return FileSystem.FileSystem.of({
        ...real,
        writeFile: (...args) => change(() => real.writeFile(...args)),
        writeFileString: (...args) => change(() => real.writeFileString(...args)),
        rename: (...args) => change(() => real.rename(...args)),
        remove: (...args) => change(() => real.remove(...args)),
        copyFile: (...args) => change(() => real.copyFile(...args)),
        copy: (...args) => change(() => real.copy(...args)),
        chmod: (...args) => change(() => real.chmod(...args)),
        symlink: (...args) => change(() => real.symlink(...args)),
        makeDirectory: (...args) => change(() => real.makeDirectory(...args)),
        open: (...args) => change(() => real.open(...args)),
        readFile: (...args) => read(() => real.readFile(...args)),
        readFileString: (...args) => read(() => real.readFileString(...args)),
        readLink: (...args) => read(() => real.readLink(...args)),
        readDirectory: (...args) => read(() => real.readDirectory(...args)),
        stat: (...args) => read(() => real.stat(...args)),
        exists: (...args) => read(() => real.exists(...args)),
      });
    }),
  ).pipe(Layer.provide(NodeFileSystem.layer));
