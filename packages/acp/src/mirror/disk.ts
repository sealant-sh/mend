import { randomUUID } from "node:crypto";
import { rmdir } from "node:fs/promises";

import { Effect, FileSystem, Path, PlatformError, Predicate, Stream } from "effect";

import { type BlobAlgorithm, blobHasher, linkBlobIdOf } from "./blob-id.ts";
import { segmentsOf } from "./paths.ts";

/**
 * The file operations of the live copy, over Effect's `FileSystem` and `Path`. Nothing here
 * follows a symbolic link it did not mean to: an entry is read with `readLink` first, and every
 * parent of a path is checked before anything is written under it.
 */

/** What stands at a path in the folder. */
export type LocalEntry =
  | { readonly _tag: "Absent" }
  | {
      readonly _tag: "File";
      readonly size: number;
      readonly executable: boolean;
      /** Its permission bits (`0o7777`), kept when the copy writes the path. */
      readonly mode: number;
    }
  | { readonly _tag: "Link"; readonly target: string }
  | { readonly _tag: "Directory" }
  | { readonly _tag: "Special" };

/** The errno behind a platform error (`EXDEV`, `EINVAL`), when Node gave one. */
export const errnoOf = (error: PlatformError.PlatformError): string | null => {
  const reason = error.reason;
  if (!Predicate.hasProperty(reason, "cause")) return null;
  const cause = reason.cause;
  return Predicate.hasProperty(cause, "code") && Predicate.isString(cause.code) ? cause.code : null;
};

const isNotFound = (error: PlatformError.PlatformError): boolean =>
  error.reason._tag === "NotFound" || errnoOf(error) === "ENOTDIR";

/** The entry at an absolute path, without following a link there. */
export const entryAt = (
  absolute: string,
): Effect.Effect<LocalEntry, PlatformError.PlatformError, FileSystem.FileSystem> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const link = yield* fs.readLink(absolute).pipe(
      Effect.map((target): LocalEntry | null => ({ _tag: "Link", target })),
      // EINVAL: it exists and is not a link.
      Effect.catchIf(
        (error) => errnoOf(error) === "EINVAL",
        () => Effect.succeed(null),
      ),
      Effect.catchIf(isNotFound, () => Effect.succeed<LocalEntry | null>({ _tag: "Absent" })),
    );
    if (link !== null) return link;
    const info = yield* fs
      .stat(absolute)
      .pipe(Effect.catchIf(isNotFound, () => Effect.succeed(null)));
    if (info === null) return { _tag: "Absent" } satisfies LocalEntry;
    switch (info.type) {
      case "File":
        return {
          _tag: "File",
          size: Number(info.size),
          executable: (info.mode & 0o111) !== 0,
          mode: info.mode & 0o7777,
        } satisfies LocalEntry;
      case "Directory":
        return { _tag: "Directory" } satisfies LocalEntry;
      default:
        return { _tag: "Special" } satisfies LocalEntry;
    }
  });

/** The git blob id of what a file or link holds; null for anything else. */
export const blobOfLocal = (
  absolute: string,
  entry: LocalEntry,
  algorithm: BlobAlgorithm,
): Effect.Effect<string | null, PlatformError.PlatformError, FileSystem.FileSystem> =>
  Effect.gen(function* () {
    if (entry._tag === "Link") return linkBlobIdOf(algorithm, entry.target);
    if (entry._tag !== "File") return null;
    const fs = yield* FileSystem.FileSystem;
    // Streamed a chunk at a time, so a large file never holds up the event loop. The header names
    // the size `stat` gave; a file that changes under the read hashes to something no listing
    // names, which counts as the person's and is kept.
    const hasher = blobHasher(algorithm, entry.size);
    yield* fs
      .stream(absolute)
      .pipe(Stream.runForEach((chunk) => Effect.sync(() => hasher.update(chunk))));
    return hasher.digest();
  });

/** How the parents of a path stand: all folders (some still to make), or one refused. */
export type ParentCheck =
  | { readonly _tag: "Ready"; readonly missingFrom: number | null }
  | { readonly _tag: "Refused"; readonly parent: string; readonly is: "link" | "file" };

/**
 * Walks the parents of `path` under `top`, top-down. A parent that is a symbolic link or not a
 * folder refuses the path; a missing one means every deeper one is missing too.
 */
export const checkParents = (
  top: string,
  path: string,
): Effect.Effect<ParentCheck, PlatformError.PlatformError, FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function* () {
    const paths = yield* Path.Path;
    const segments = segmentsOf(path);
    for (let depth = 1; depth < segments.length; depth++) {
      const parent = segments.slice(0, depth).join("/");
      const entry = yield* entryAt(paths.join(top, parent));
      switch (entry._tag) {
        case "Directory":
          continue;
        case "Absent":
          return { _tag: "Ready", missingFrom: depth } satisfies ParentCheck;
        case "Link":
          return { _tag: "Refused", parent, is: "link" } satisfies ParentCheck;
        default:
          return { _tag: "Refused", parent, is: "file" } satisfies ParentCheck;
      }
    }
    return { _tag: "Ready", missingFrom: null } satisfies ParentCheck;
  });

/** Makes the missing parents of `path`, one at a time, each checked to be a real folder. */
export const makeParents = (
  top: string,
  path: string,
  missingFrom: number,
): Effect.Effect<void, PlatformError.PlatformError, FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const paths = yield* Path.Path;
    const segments = segmentsOf(path);
    for (let depth = missingFrom; depth < segments.length; depth++) {
      const parent = paths.join(top, ...segments.slice(0, depth));
      yield* fs.makeDirectory(parent).pipe(
        Effect.catchIf(
          (error) => error.reason._tag === "AlreadyExists",
          () =>
            // Made meanwhile: only a real folder will do.
            entryAt(parent).pipe(
              Effect.flatMap((entry) =>
                entry._tag === "Directory"
                  ? Effect.void
                  : Effect.fail(
                      PlatformError.systemError({
                        _tag: "AlreadyExists",
                        module: "MirrorDisk",
                        method: "makeParents",
                        pathOrDescriptor: parent,
                        description: "a parent changed into something that is not a folder",
                      }),
                    ),
              ),
            ),
        ),
      );
    }
  });

/**
 * Removes a folder only if it is empty: true when it went, false when something is in it or it is
 * already gone. Any other failure (permissions, I/O) is a typed `PlatformError`.
 *
 * The one platform call outside Effect's `FileSystem`: its `remove` is `rm`, which refuses every
 * folder without `recursive` and with `recursive` deletes whatever is inside. Only `rmdir` refuses
 * a non-empty folder in one step, so a file the person adds between a check and the removal is
 * never deleted.
 */
export const removeEmptyDirectory = (
  absolute: string,
): Effect.Effect<boolean, PlatformError.PlatformError> =>
  Effect.tryPromise({
    try: () => rmdir(absolute),
    catch: (cause) =>
      PlatformError.systemError({
        _tag: "Unknown",
        module: "MirrorDisk",
        method: "removeEmptyDirectory",
        pathOrDescriptor: absolute,
        cause,
      }),
  }).pipe(
    Effect.as(true),
    Effect.catchIf(
      (error) => {
        const code = errnoOf(error);
        return code === "ENOTEMPTY" || code === "EEXIST" || code === "ENOENT";
      },
      () => Effect.succeed(false),
    ),
  );

/** Removes the folders above `path` that the removal left empty, up to `top` and never `top`. */
export const pruneEmptyParents = (
  top: string,
  path: string,
): Effect.Effect<void, PlatformError.PlatformError, Path.Path> =>
  Effect.gen(function* () {
    const paths = yield* Path.Path;
    const segments = segmentsOf(path);
    for (let depth = segments.length - 1; depth >= 1; depth--) {
      const removed = yield* removeEmptyDirectory(paths.join(top, ...segments.slice(0, depth)));
      if (!removed) return;
    }
  });

/** A temporary name in `directory`. */
export const tempNameIn = (paths: Path.Path, directory: string): string =>
  paths.join(directory, `.mend-copy-${randomUUID()}`);

/**
 * Renames `from` over `to`. When they are on different file systems (`EXDEV`), copies to a
 * temporary name beside `to` first, so `to` itself only ever changes by a rename.
 */
export const renameOver = (
  from: string,
  to: string,
): Effect.Effect<void, PlatformError.PlatformError, FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const paths = yield* Path.Path;
    const renamed = yield* fs.rename(from, to).pipe(
      Effect.as(true),
      Effect.catchIf(
        (error) => errnoOf(error) === "EXDEV",
        () => Effect.succeed(false),
      ),
    );
    if (renamed) return;
    const beside = tempNameIn(paths, paths.dirname(to));
    yield* Effect.acquireUseRelease(
      Effect.succeed(beside),
      (temp) =>
        Effect.gen(function* () {
          const entry = yield* entryAt(from);
          if (entry._tag === "Link") yield* fs.symlink(entry.target, temp);
          else {
            yield* copyExclusive(from, temp);
            // The same permissions as the file it stands for, whatever they are.
            if (entry._tag === "File") yield* fs.chmod(temp, entry.mode);
          }
          yield* fs.rename(temp, to);
        }),
      (temp) => fs.remove(temp, { force: true }).pipe(Effect.ignore),
    );
    yield* fs.remove(from, { force: true });
  });

/**
 * Copies a file to a new name that nothing else holds (`wx`, mode 0600), streamed. Effect's
 * `copyFile` would overwrite whatever was at `to`.
 */
export const copyExclusive = (
  from: string,
  to: string,
): Effect.Effect<void, PlatformError.PlatformError, FileSystem.FileSystem> =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const file = yield* fs.open(to, { flag: "wx", mode: 0o600 });
      yield* fs.stream(from).pipe(Stream.runForEach((chunk) => file.writeAll(chunk)));
    }),
  );

/**
 * `mode` with the execute bits set where it can be read (as git checks a file out), or cleared.
 * Every other bit is left as it was: the copy never widens or narrows who may read or write.
 */
export const withExecutable = (mode: number, executable: boolean): number =>
  executable ? mode | ((mode & 0o444) >> 2) : mode & ~0o111;

/** A file's permission bits (`0o7777`). */
export const permissionsOf = (
  absolute: string,
): Effect.Effect<number, PlatformError.PlatformError, FileSystem.FileSystem> =>
  Effect.flatMap(FileSystem.FileSystem, (fs) => fs.stat(absolute)).pipe(
    Effect.map((info) => info.mode & 0o7777),
  );

/** The outcome of writing downloaded bytes. */
export type Download = { readonly _tag: "Written" } | { readonly _tag: "Mismatch" };

/**
 * Streams `bytes` into a new file `temp`, hashing as it goes. More bytes than `size`, or a blob
 * id other than `blob`, is a mismatch: the temporary file is the caller's to remove.
 */
export const download = <E>(
  temp: string,
  bytes: Stream.Stream<Uint8Array, E>,
  algorithm: BlobAlgorithm,
  size: number,
  blob: string,
): Effect.Effect<Download, E | PlatformError.PlatformError, FileSystem.FileSystem> =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      // 0666 before the umask, as any new file: a path the copy creates gets the person's
      // usual permissions. The temporary name sits in a 0700 folder meanwhile.
      const file = yield* fs.open(temp, { flag: "wx", mode: 0o666 });
      const hasher = blobHasher(algorithm, size);
      let written = 0;
      let over = false;
      yield* bytes.pipe(
        Stream.takeWhile(() => !over),
        Stream.runForEach((chunk) => {
          written += chunk.byteLength;
          if (written > size) {
            over = true;
            return Effect.void;
          }
          hasher.update(chunk);
          return file.writeAll(chunk);
        }),
      );
      return !over && written === size && hasher.digest() === blob
        ? ({ _tag: "Written" } satisfies Download)
        : ({ _tag: "Mismatch" } satisfies Download);
    }),
  );
