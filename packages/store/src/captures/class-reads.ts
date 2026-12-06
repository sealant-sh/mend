import { Readable } from "node:stream";

import { capturedServices } from "@mend/domain/captured-services";
import { Effect } from "effect";

import type { BlobStore } from "../blob-store.ts";
import { makeDirReader, passChunkSource, passDirReader } from "./chunk-reads.ts";
import type { DirEntry, DirObject } from "./dir-objects.ts";
import {
  CaptureFormatError,
  type CaptureReadError,
  CaptureSectionPendingError,
  isCaptureObjectKey,
  packIdxKeyOf,
} from "./keys.ts";
import {
  type CaptureClass,
  type CaptureManifest,
  dirPacksOf,
  FORMAT_DIR_PACKS,
  sectionFormatOf,
} from "./manifest.ts";
import { isSafeName, mtimeNanos } from "./materialize.ts";
import type { DirReader } from "./read-pass.ts";

// ─── Reading a class without materializing it ───────────────────────────────

/**
 * Every object key a class's dir objects live in — what a plan must presign. Format 1: every
 * dir object's key, root first, found by walking the tree. Format 2: the section's dir packs,
 * with no walk (a digest is not a key; the packs are what the executor fetches).
 */
export const collectTreeKeys = (
  manifest: CaptureManifest,
  cls: CaptureClass,
  options?: { readonly limit?: number },
): Effect.Effect<ReadonlyArray<string>, CaptureReadError, BlobStore> =>
  Effect.gen(function* () {
    const section = manifest.sections[cls];
    if (section === "pending") return [];
    if (sectionFormatOf(section) === FORMAT_DIR_PACKS) return dirPacksOf(section);
    if (section.root === "") return [];
    const dirs = yield* makeDirReader(section);
    const limit = options?.limit ?? 50_000;
    const out: Array<string> = [];
    const queue = [section.root];
    while (queue.length > 0 && out.length < limit) {
      const key = queue.shift();
      if (key === undefined) break;
      out.push(key);
      const entries = yield* dirs.read(key);
      for (const entry of entries) {
        if (entry.kind === "dir" && entry.child !== undefined) queue.push(entry.child);
      }
    }
    return out;
  });

/**
 * Every blob key a manifest needs across its three sections: packs, indexes, dir objects (by
 * key in format 1, the dir packs holding them in format 2). Only
 * capture object keys (`isCaptureObjectKey`) are answered — a pending bulk section, an empty
 * root and a malformed entry contribute nothing, so nothing downstream presigns or HEADs a key
 * that names no object. `other_bulk` contributes nothing either: a plan presigns the one bulk
 * section it answers (`bulkSectionFor` puts it in `bulk` first).
 */
export const keysNeededBy = (
  manifest: CaptureManifest,
): Effect.Effect<ReadonlyArray<string>, CaptureReadError, BlobStore> =>
  Effect.gen(function* () {
    const keys = new Set<string>();
    for (const pack of manifest.sections.git.packs) {
      keys.add(pack);
      keys.add(packIdxKeyOf(pack));
    }
    for (const pack of manifest.sections.workspace.packs) keys.add(pack);
    const bulk = manifest.sections.bulk;
    if (bulk !== "pending") for (const pack of bulk.packs) keys.add(pack);
    for (const key of yield* collectTreeKeys(manifest, "workspace")) keys.add(key);
    for (const key of yield* collectTreeKeys(manifest, "bulk")) keys.add(key);
    return [...keys].filter(isCaptureObjectKey);
  });

/**
 * The dir object at `relPath` inside a class (`""` = the root), or null when the path names
 * nothing or a non-directory. Symlinks are never followed.
 */
export const listCaptureDir = (
  manifest: CaptureManifest,
  cls: CaptureClass,
  relPath: string,
): Effect.Effect<DirObject | null, CaptureReadError, BlobStore> =>
  Effect.gen(function* () {
    const section = manifest.sections[cls];
    if (section === "pending" || section.root === "") return null;
    const dirs = yield* makeDirReader(section);
    return yield* walkToDir(dirs, section.root, relPath);
  });

/**
 * The kernel refuses a path of this many bytes or more in one call (`PATH_MAX`). Git runs in the
 * worktree and passes each path whole, so it cannot reach a file whose worktree-relative path is
 * this long, nor anything under a directory one byte shorter (sealantd `GitRepo::beyond_reach`).
 */
export const GIT_PATH_MAX_BYTES = 4096;

/** Where the workspace class carries the worktree's files git does not: `tree/<path>`. */
const WORKSPACE_WORKTREE_DIR = "tree";

/** Paths beyond git's reach a capture carries: how many, and the first few (worktree-relative). */
export interface PathsBeyondGit {
  readonly count: number;
  readonly paths: ReadonlyArray<string>;
}

/**
 * A dir entry name's length on disk, in bytes. A byte that is not UTF-8 is carried as the
 * character `U+10FF00 + byte` (sealantd's name encoding, always `U+10FF80` and above): one byte.
 */
const nameBytes = (name: string): number => {
  let bytes = 0;
  for (const character of name) {
    const point = character.codePointAt(0) ?? 0;
    bytes += point >= 0x10ff80 && point <= 0x10ffff ? 1 : Buffer.byteLength(character, "utf8");
  }
  return bytes;
};

/**
 * The worktree paths a capture carries that git cannot reach (`GIT_PATH_MAX_BYTES` or longer):
 * sealantd keeps them out of the git class and carries them in the workspace class under
 * `tree/`, saved and restored — but no diff git computes lists them. Every non-directory entry
 * under `tree/` whose worktree-relative path is that long counts; `limit` bounds the paths named.
 */
export const pathsBeyondGit = (
  manifest: CaptureManifest,
  options?: { readonly limit?: number },
): Effect.Effect<PathsBeyondGit, CaptureReadError, BlobStore> =>
  Effect.gen(function* () {
    const limit = options?.limit ?? 5;
    const section = manifest.sections.workspace;
    if (section.root === "") return { count: 0, paths: [] };
    const dirs = yield* makeDirReader(section);
    const top = (yield* dirs.read(section.root)).find(
      (entry) => entry.name === WORKSPACE_WORKTREE_DIR && entry.kind === "dir",
    );
    if (top?.child === undefined) return { count: 0, paths: [] };
    let count = 0;
    const paths: Array<string> = [];
    const pending: Array<{ readonly ref: string; readonly path: string; readonly bytes: number }> =
      [{ ref: top.child, path: "", bytes: 0 }];
    for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
      for (const entry of yield* dirs.read(next.ref)) {
        const relPath = next.path === "" ? entry.name : `${next.path}/${entry.name}`;
        const bytes = next.bytes + (next.path === "" ? 0 : 1) + nameBytes(entry.name);
        if (entry.kind === "dir") {
          if (entry.child !== undefined) pending.push({ ref: entry.child, path: relPath, bytes });
          continue;
        }
        if (bytes < GIT_PATH_MAX_BYTES) continue;
        count += 1;
        if (paths.length < limit) paths.push(relPath);
      }
    }
    return { count, paths: paths.toSorted() };
  });

/**
 * What the change view says of them: `3 paths outside git (too long) · saved, not shown in the
 * diff`. Null when there are none.
 */
export const pathsBeyondGitWords = (found: PathsBeyondGit): string | null =>
  found.count === 0
    ? null
    : `${found.count} ${found.count === 1 ? "path" : "paths"} outside git (too long) · saved, not shown in the diff`;

/** Follow `relPath` from the dir object `root` names; null when it names no directory. */
const walkToDir = (
  dirs: DirReader,
  root: string,
  relPath: string,
): Effect.Effect<DirObject | null, CaptureReadError> =>
  Effect.gen(function* () {
    let ref = root;
    for (const segment of relPath.split("/").filter((part) => part !== "")) {
      const entries = yield* dirs.read(ref);
      const next = entries.find((entry) => entry.name === segment);
      if (next === undefined || next.kind !== "dir" || next.child === undefined) return null;
      ref = next.child;
    }
    return yield* dirs.read(ref);
  });

/** The entry at `relPath` inside a class, or null. */
export const statCaptureEntry = (
  manifest: CaptureManifest,
  cls: CaptureClass,
  relPath: string,
): Effect.Effect<DirEntry | null, CaptureReadError, BlobStore> =>
  Effect.gen(function* () {
    const parts = relPath.split("/").filter((part) => part !== "");
    const name = parts.pop();
    if (name === undefined) return null;
    const parent = yield* listCaptureDir(manifest, cls, parts.join("/"));
    return parent?.find((entry) => entry.name === name) ?? null;
  });

/**
 * A class-root-relative path as its segments, or null when it could leave the root or names
 * nothing: absolute, empty, or with an empty, `.` or `..` segment. A hardlink group's `target`
 * is such a path (the group's canonical member, sealantd `tree.rs`).
 */
export const captureSegments = (relPath: string): ReadonlyArray<string> | null => {
  if (relPath === "" || relPath.startsWith("/")) return null;
  const segments = relPath.split("/");
  return segments.every(isSafeName) ? segments : null;
};

/** The entry at `segments` below the dir object `root` names, or null. Symlinks are never followed. */
export const entryAt = (
  dirs: DirReader,
  root: string,
  segments: ReadonlyArray<string>,
): Effect.Effect<DirEntry | null, CaptureReadError> =>
  Effect.gen(function* () {
    const name = segments.at(-1);
    if (name === undefined) return null;
    const parent = yield* walkToDir(dirs, root, segments.slice(0, -1).join("/"));
    return parent?.find((entry) => entry.name === name) ?? null;
  });

/**
 * The entry holding a file's bytes. A plain file holds its own. A hardlink group's member other
 * than the canonical one holds none (sealantd writes its `target` and no `chunks`): its bytes are
 * the canonical member's, found by path from the class root — a target that leaves the root,
 * names no file, or loops back through the group is a malformed capture, never an empty file.
 */
export const resolveCaptureFileEntry = (
  dirs: DirReader,
  root: string,
  relPath: string,
  entry: DirEntry,
): Effect.Effect<DirEntry, CaptureReadError> =>
  Effect.gen(function* () {
    let at = captureSegments(relPath)?.join("/") ?? relPath;
    let current = entry;
    const seen = new Set<string>([at]);
    while (current.kind === "hardlink-group") {
      const target = current.target;
      if (target === undefined) {
        return yield* new CaptureFormatError({
          key: root,
          reason: `${at}: hardlink without target`,
        });
      }
      const segments = captureSegments(target);
      if (segments === null) {
        return yield* new CaptureFormatError({
          key: root,
          reason: `${at}: hardlink target escapes the class root: ${target}`,
        });
      }
      const canonical = segments.join("/");
      // The canonical member listed as part of its own group holds the bytes (`materialize`).
      if (canonical === at) return current;
      if (seen.has(canonical)) {
        return yield* new CaptureFormatError({
          key: root,
          reason: `${at}: hardlink targets loop through ${canonical}`,
        });
      }
      seen.add(canonical);
      const next = yield* entryAt(dirs, root, segments);
      if (next === null || (next.kind !== "file" && next.kind !== "hardlink-group")) {
        return yield* new CaptureFormatError({
          key: root,
          reason: `${at}: hardlink canonical member missing: ${canonical}`,
        });
      }
      at = canonical;
      current = next;
    }
    if (current.kind !== "file") {
      return yield* new CaptureFormatError({ key: root, reason: `${at}: not a file` });
    }
    return current;
  });

/**
 * Stream one file of a class chunk by chunk, each chunk sha256-verified as it is decoded — a
 * 76 MB transcript never sits in memory whole. Fails before the first read when the path names
 * nothing or a non-file; a hardlink member streams its canonical member's bytes. The stream
 * fails, rather than ending, when the bytes it read are not the size the entry advertises.
 */
export const readCaptureFile = (
  manifest: CaptureManifest,
  cls: CaptureClass,
  relPath: string,
): Effect.Effect<Readable, CaptureReadError | CaptureSectionPendingError, BlobStore> =>
  Effect.gen(function* () {
    const section = manifest.sections[cls];
    if (section === "pending") return yield* new CaptureSectionPendingError({ section: cls });
    const notAFile = new CaptureFormatError({
      key: section.root,
      reason: `${relPath}: not a file in the ${cls} class`,
    });
    const segments = relPath.split("/").filter((part) => part !== "");
    if (section.root === "" || segments.length === 0) return yield* notAFile;
    // Inside a read pass, the section's dir reader and chunk source are shared with every other
    // read of the pass: a file costs its own chunks, not the dir packs and indexes again.
    const dirs = yield* passDirReader(section);
    const entry = yield* entryAt(dirs, section.root, segments);
    if (entry === null || (entry.kind !== "file" && entry.kind !== "hardlink-group")) {
      return yield* notAFile;
    }
    const holder = yield* resolveCaptureFileEntry(dirs, section.root, segments.join("/"), entry);
    const expected = entry.size;
    if (holder.size !== expected) {
      return yield* new CaptureFormatError({
        key: section.root,
        reason: `${relPath}: ${expected} bytes advertised, its canonical member holds ${holder.size}`,
      });
    }
    const source = yield* passChunkSource(section);
    // The stream pulls each chunk with the reader's services: its logger, tracer and clock, never
    // its scope, which may close before the stream is read.
    const runPromise = Effect.runPromiseWith(yield* capturedServices<never>());
    const chunks = [...(holder.chunks ?? [])];
    let at = 0;
    let read = 0;
    return new Readable({
      read() {
        const hash = chunks[at];
        if (hash === undefined) {
          if (read !== expected) {
            this.destroy(
              new CaptureFormatError({
                key: section.root,
                reason: `${relPath}: read ${read} bytes, entry says ${expected}`,
              }),
            );
            return;
          }
          this.push(null);
          return;
        }
        at += 1;
        runPromise(source.chunk(hash)).then(
          (bytes) => {
            read += bytes.byteLength;
            return this.push(Buffer.from(bytes));
          },
          (error: unknown) =>
            this.destroy(error instanceof Error ? error : new Error(String(error))),
        );
      },
    });
  });

/** Read a whole capture file into memory — for small files only (manifests, summaries). */
export const readCaptureFileBytes = (
  manifest: CaptureManifest,
  cls: CaptureClass,
  relPath: string,
): Effect.Effect<Uint8Array, CaptureReadError | CaptureSectionPendingError, BlobStore> =>
  readCaptureFile(manifest, cls, relPath).pipe(
    Effect.flatMap((stream) =>
      Effect.tryPromise({
        try: () => collectStream(stream),
        catch: (cause) =>
          cause instanceof CaptureFormatError
            ? cause
            : new CaptureFormatError({
                key: relPath,
                reason:
                  cause instanceof Error && cause.message !== "" ? cause.message : String(cause),
              }),
      }),
    ),
  );

const collectStream = (stream: Readable): Promise<Uint8Array> =>
  new Promise((resolve, reject) => {
    const parts: Array<Buffer> = [];
    stream.on("data", (chunk: Buffer | string) =>
      parts.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk),
    );
    stream.on("error", reject);
    stream.on("end", () => resolve(new Uint8Array(Buffer.concat(parts))));
  });

/**
 * Walk a class and return every file path (class-root-relative) with its entry, newest mtime
 * first — how the harvest finds the newest transcript without a shell.
 */
export const listCaptureFiles = (
  manifest: CaptureManifest,
  cls: CaptureClass,
  under: string,
  options?: { readonly limit?: number },
): Effect.Effect<
  ReadonlyArray<{ readonly path: string; readonly entry: DirEntry }>,
  CaptureReadError,
  BlobStore
> =>
  Effect.gen(function* () {
    const limit = options?.limit ?? 20_000;
    const out: Array<{ readonly path: string; readonly entry: DirEntry }> = [];
    const section = manifest.sections[cls];
    if (section === "pending" || section.root === "") return [];
    // One reader for the whole walk: in format 2 its dir packs are opened once, and once for
    // the whole pass when the walk is inside one.
    const dirs = yield* passDirReader(section);
    const root = yield* walkToDir(dirs, section.root, under);
    if (root === null) return [];
    const prefix = under
      .split("/")
      .filter((part) => part !== "")
      .join("/");
    const queue: Array<{ readonly at: string; readonly entries: DirObject }> = [
      { at: prefix, entries: root },
    ];
    while (queue.length > 0 && out.length < limit) {
      const next = queue.shift();
      if (next === undefined) break;
      for (const entry of next.entries) {
        const at = next.at === "" ? entry.name : `${next.at}/${entry.name}`;
        if (entry.kind === "dir" && entry.child !== undefined) {
          queue.push({ at, entries: yield* dirs.read(entry.child) });
        } else if (entry.kind === "file" || entry.kind === "hardlink-group") {
          out.push({ path: at, entry });
        }
      }
    }
    return out.toSorted((a, b) => {
      const left = mtimeNanos(a.entry.mtime);
      const right = mtimeNanos(b.entry.mtime);
      return left === right ? 0 : right > left ? 1 : -1;
    });
  });
