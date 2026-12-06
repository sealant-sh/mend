import * as fs from "node:fs";
import * as path from "node:path";

import { Effect } from "effect";

import type { BlobStore } from "../blob-store.ts";
import { openFd, writeAllFd, fchmodFd, closeFdQuietly, pathExists } from "../fs-async.ts";
import { makeChunkSource, makeDirReader, sectionHoldsEntry } from "./chunk-reads.ts";
import {
  type DirEntry,
  nameBytesOf,
  pathSegmentBytes,
  SLASH,
  symlinkTargetBytesOf,
} from "./dir-objects.ts";
import {
  CaptureFormatError,
  type CaptureReadError,
  CaptureSectionPendingError,
  MaterializeError,
} from "./keys.ts";
import type { CaptureClass, CaptureManifest, ChunkedSection } from "./manifest.ts";
import type { WorktreeMetaDocument } from "./worktree-meta.ts";

// ─── Times wider than a double ─────────────────────────────────────────────

/** The signed 64-bit range of nanoseconds since the epoch: 1677-09-21 to 2262-04-11. */
const I64_MIN = -(2n ** 63n);
const I64_MAX = 2n ** 63n - 1n;

/**
 * Whether an mtime lies outside signed 64-bit nanoseconds — a wide time (sealantd review 10,
 * manifest feature `wide_times`): a modification time before 1677 or after 2262, recorded
 * exactly as a JSON integer outside i64. Mend reads every integer mtime from its source text as a
 * `bigint`, whatever its size (`parseDirObjectJson`, `parseMetaDocumentJson`), so it holds one
 * exactly; an executor that does not say it reads them is not handed one.
 */
export const isWideTime = (mtime: bigint | number | string): boolean => {
  const ns = mtimeNanos(mtime);
  return ns < I64_MIN || ns > I64_MAX;
};

/**
 * Whether any dir entry of `section` has a wide time (`isWideTime`, manifest feature
 * `wide_times`), walked from its root; the worktree metadata document is `worktreeMetaHoldsWideTimes`.
 */
export const sectionHoldsWideTimes = (
  section: ChunkedSection,
): Effect.Effect<boolean, CaptureReadError, BlobStore> =>
  sectionHoldsEntry(section, (entry) => isWideTime(entry.mtime));

/** Whether any entry of a worktree metadata document has a wide time (`isWideTime`). */
export const worktreeMetaHoldsWideTimes = (document: WorktreeMetaDocument | null): boolean =>
  document !== null && document.entries.some((entry) => isWideTime(entry.mtime));

// ─── Materialize ────────────────────────────────────────────────────────────

/** A filesystem step of `materialize`, its failure named by the path it was at. */
const materializeIo = <A>(at: Buffer, run: () => Promise<A>) =>
  Effect.tryPromise({
    try: run,
    catch: (cause) => new MaterializeError({ at: at.toString("utf8"), cause }),
  });

export interface MaterializeStats {
  readonly dirs: number;
  readonly files: number;
  readonly symlinks: number;
  readonly hardlinks: number;
  readonly bytes: number;
}

const NS_PER_SECOND = 1_000_000_000n;

/** An entry's mtime in nanoseconds since the epoch, exact (`DirEntry.mtime`). */
export const mtimeNanos = (value: bigint | number | string): bigint => {
  if (typeof value === "bigint") return value;
  if (typeof value === "number") return Number.isFinite(value) ? BigInt(Math.trunc(value)) : 0n;
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? 0n : BigInt(ms) * 1_000_000n;
};

/**
 * Nanoseconds as the seconds `fs.utimesSync` takes. Node sets a time from a double of seconds,
 * which holds today's times to about a quarter of a microsecond: this reader lays a class down
 * for Mend to read, never to restore an executor's disk — sealantd's materializer is the restore
 * path, and it sets every nanosecond.
 */
const secondsOf = (ns: bigint): number =>
  Number(ns / NS_PER_SECOND) + Number(ns % NS_PER_SECOND) / 1e9;

export const isSafeName = (name: string) =>
  name !== "" && name !== "." && name !== ".." && !name.includes("/") && !name.includes("\0");

/** `dir` + `/` + `name`, as bytes: names that are not UTF-8 reach the filesystem unchanged. */
const joinBytes = (dir: Buffer, name: Uint8Array): Buffer =>
  Buffer.concat([dir, Buffer.from([SLASH]), name]);

/**
 * Write one class of a capture into `targetDir` (created; expected empty or absent): files
 * chunk by chunk with every chunk sha256-verified, symlinks by target (never followed),
 * hardlink groups as links to the canonical member, modes and mtimes as recorded. Directory
 * mtimes are applied last so the writes beneath do not disturb them. Every path is bytes: a name
 * or a symlink's text that is not UTF-8 is written as the bytes `raw_name` / `raw_target` carry,
 * never as its escaped key.
 *
 * Not a restore path: an mtime lands to within a microsecond of the recorded nanoseconds (what
 * Node's `utimes` can set, `secondsOf`), and no worktree metadata overlay or cross-class link is
 * applied. Restoring an executor's disk is sealantd's materializer.
 */
export const materialize = (
  manifest: CaptureManifest,
  cls: CaptureClass,
  targetDir: string,
): Effect.Effect<
  MaterializeStats,
  CaptureReadError | CaptureSectionPendingError | MaterializeError,
  BlobStore
> =>
  Effect.gen(function* () {
    const section = manifest.sections[cls];
    if (section === "pending") return yield* new CaptureSectionPendingError({ section: cls });
    const source = yield* makeChunkSource(section.packs);
    // Dir packs are fetched before anything is written, as the content packs are.
    const dirs = yield* makeDirReader(section);
    const root = Buffer.from(path.resolve(targetDir));
    yield* materializeIo(root, () => fs.promises.mkdir(root, { recursive: true }));

    const stats = { dirs: 0, files: 0, symlinks: 0, hardlinks: 0, bytes: 0 };
    const dirTimes: Array<{ readonly at: Buffer; readonly mtime: number }> = [];
    const deferredLinks: Array<{
      readonly at: Buffer;
      readonly target: string;
      readonly key: string;
    }> = [];

    const writeFile = (at: Buffer, entry: DirEntry, key: string) =>
      Effect.gen(function* () {
        let written = 0;
        yield* Effect.acquireUseRelease(
          materializeIo(at, () => openFd(at, "w")),
          (fd) =>
            Effect.gen(function* () {
              for (const hash of entry.chunks ?? []) {
                const chunk = yield* source.chunk(hash);
                yield* materializeIo(at, () => writeAllFd(fd, chunk));
                written += chunk.byteLength;
              }
              yield* materializeIo(at, () => fchmodFd(fd, entry.mode & 0o7777));
            }),
          (fd) => Effect.promise(() => closeFdQuietly(fd)),
        );
        if (written !== entry.size) {
          return yield* new CaptureFormatError({
            key,
            reason: `${entry.name}: wrote ${written} bytes, entry says ${entry.size}`,
          });
        }
        const mtime = secondsOf(mtimeNanos(entry.mtime));
        yield* materializeIo(at, () => fs.promises.utimes(at, mtime, mtime));
        stats.files += 1;
        stats.bytes += written;
      });

    /** A hardlink group's canonical member below the root, as bytes; null when it would escape. */
    const canonicalOf = (target: string): Buffer | null => {
      const segments = pathSegmentBytes(target);
      return segments === null ? null : segments.reduce(joinBytes, root);
    };

    const link = (at: Buffer, target: string, key: string) =>
      Effect.gen(function* () {
        const canonical = canonicalOf(target);
        if (canonical === null) {
          return yield* new CaptureFormatError({
            key,
            reason: `hardlink target escapes: ${target}`,
          });
        }
        if (!(yield* Effect.promise(() => pathExists(canonical)))) return false;
        yield* materializeIo(at, () => fs.promises.link(canonical, at));
        stats.hardlinks += 1;
        return true;
      });

    const walk = (
      key: string,
      dir: Buffer,
    ): Effect.Effect<void, CaptureReadError | MaterializeError> =>
      Effect.gen(function* () {
        const entries = yield* dirs.read(key);
        for (const entry of entries) {
          const name = nameBytesOf(entry);
          if (name === null) {
            return yield* new CaptureFormatError({
              key,
              reason: `unsafe or malformed name "${entry.name}"`,
            });
          }
          const at = joinBytes(dir, name);
          const mode = entry.mode & 0o7777;
          switch (entry.kind) {
            case "dir": {
              const child = entry.child;
              if (child === undefined) {
                return yield* new CaptureFormatError({
                  key,
                  reason: `${entry.name}: dir without child`,
                });
              }
              yield* materializeIo(at, () => fs.promises.mkdir(at, { mode }));
              stats.dirs += 1;
              yield* walk(child, at);
              yield* materializeIo(at, () => fs.promises.chmod(at, mode));
              dirTimes.push({ at, mtime: secondsOf(mtimeNanos(entry.mtime)) });
              break;
            }
            case "file": {
              yield* writeFile(at, entry, key);
              break;
            }
            case "symlink": {
              const target = symlinkTargetBytesOf(entry);
              if (target === null) {
                return yield* new CaptureFormatError({
                  key,
                  reason: `${entry.name}: symlink without a well-formed target`,
                });
              }
              const mtime = secondsOf(mtimeNanos(entry.mtime));
              yield* materializeIo(at, async () => {
                await fs.promises.symlink(target, at);
                await fs.promises.lutimes(at, mtime, mtime);
              });
              stats.symlinks += 1;
              break;
            }
            case "hardlink-group": {
              const target = entry.target;
              if (target === undefined) {
                return yield* new CaptureFormatError({
                  key,
                  reason: `${entry.name}: hardlink without target`,
                });
              }
              if (canonicalOf(target)?.equals(at) === true) {
                // A writer that lists the canonical member as part of the group too.
                yield* writeFile(at, entry, key);
                break;
              }
              const linked = yield* link(at, target, key);
              if (!linked) deferredLinks.push({ at, target, key });
              break;
            }
          }
        }
      });

    yield* walk(section.root, root);
    // A member listed before its canonical path (a writer not in path order) links now.
    for (const pending of deferredLinks) {
      const linked = yield* link(pending.at, pending.target, pending.key);
      if (!linked) {
        return yield* new CaptureFormatError({
          key: pending.key,
          reason: `hardlink canonical member missing: ${pending.target}`,
        });
      }
    }
    // Post-order: every directory after everything beneath it.
    for (const { at, mtime } of dirTimes) {
      yield* materializeIo(at, () => fs.promises.utimes(at, mtime, mtime));
    }
    return stats;
  });
