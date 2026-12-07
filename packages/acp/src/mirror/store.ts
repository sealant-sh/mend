import { hostname } from "node:os";

import {
  Effect,
  FileSystem,
  Option,
  Path,
  type PlatformError,
  Predicate,
  Schema,
  type Scope,
} from "effect";

import { pathKeyOf } from "./blob-id.ts";
import { copyExclusive, entryAt, renameOver, tempNameIn } from "./disk.ts";
import {
  JournalLineJson,
  type MirrorState,
  MirrorStateJson,
  type OriginalRecord,
  OriginalRecordJson,
  type PathEntry,
} from "./state.ts";

/**
 * `<git-dir>/mend/`, where the live copy keeps what it remembers. It is inside the checkout's git
 * directory, so none of it shows in a diff, and on the same file system as the checkout in the
 * usual layouts, so a finished temporary file renames over its target.
 */
export interface StateDir {
  readonly root: string;
  readonly mirrorJson: string;
  readonly journal: string;
  readonly lock: string;
  readonly tmp: string;
  readonly originals: string;
  readonly kept: string;
}

export const stateDirOf = (paths: Path.Path, gitDir: string): StateDir => {
  const root = paths.join(gitDir, "mend");
  return {
    root,
    mirrorJson: paths.join(root, "mirror.json"),
    journal: paths.join(root, "journal.jsonl"),
    lock: paths.join(root, "lock"),
    tmp: paths.join(root, "tmp"),
    originals: paths.join(root, "originals"),
    kept: paths.join(root, "kept"),
  };
};

/** Another `mend acp` copies into this folder. */
export class MirrorBusy extends Schema.TaggedError<MirrorBusy>()("MirrorBusy", {
  holder: Schema.String,
}) {}

const LockHolder = Schema.fromJsonString(Schema.Struct({ pid: Schema.Int, host: Schema.String }));

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: it runs, as someone else.
    return Predicate.hasProperty(error, "code") && error.code === "EPERM";
  }
};

/**
 * Holds `<git-dir>/mend/lock` for the scope, so one copy runs per folder. A lock left by a process
 * on this machine that is gone is taken over; one held by a live process, this one included,
 * refuses with `MirrorBusy`.
 */
export const holdLock = (
  dir: StateDir,
): Effect.Effect<void, MirrorBusy, FileSystem.FileSystem | Scope.Scope> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const mine = Schema.encodeSync(LockHolder)({ pid: process.pid, host: hostname() });
    const take = fs.writeFileString(dir.lock, mine, { flag: "wx", mode: 0o600 });
    const acquire = take.pipe(
      Effect.catchIf(
        (error) => error.reason._tag === "AlreadyExists",
        () =>
          Effect.gen(function* () {
            const held = yield* fs.readFileString(dir.lock).pipe(
              Effect.map(Schema.decodeUnknownOption(LockHolder)),
              Effect.orElseSucceed(() => Option.none()),
            );
            const stale =
              Option.isSome(held) && held.value.host === hostname() && !alive(held.value.pid);
            if (!stale)
              return yield* new MirrorBusy({
                holder: Option.isSome(held)
                  ? `process ${held.value.pid} on ${held.value.host}`
                  : "a process whose lock cannot be read",
              });
            yield* fs.remove(dir.lock, { force: true });
            return yield* take;
          }),
      ),
      Effect.catchTag("PlatformError", (error) =>
        Effect.fail(new MirrorBusy({ holder: `no lock could be taken: ${error.message}` })),
      ),
    );
    yield* fs
      .makeDirectory(dir.root, { recursive: true, mode: 0o700 })
      .pipe(
        Effect.catchTag("PlatformError", (error) =>
          Effect.fail(new MirrorBusy({ holder: `no lock could be taken: ${error.message}` })),
        ),
      );
    yield* Effect.acquireRelease(acquire, () =>
      fs.readFileString(dir.lock).pipe(
        Effect.flatMap((text) => (text === mine ? fs.remove(dir.lock) : Effect.void)),
        Effect.ignore,
      ),
    );
  });

/** Writes `text` to `target` through a temporary file in `tmp` and a rename. */
const writeAtomically = (
  dir: StateDir,
  target: string,
  text: string,
): Effect.Effect<void, PlatformError.PlatformError, FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const paths = yield* Path.Path;
    const temp = tempNameIn(paths, dir.tmp);
    yield* fs.writeFileString(temp, text, { flag: "wx", mode: 0o600 });
    yield* fs.rename(temp, target);
  });

/** Makes the folders the copy writes into, and clears temporary files a crash left. */
export const prepareStateDir = (
  dir: StateDir,
): Effect.Effect<void, PlatformError.PlatformError, FileSystem.FileSystem> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    yield* fs.remove(dir.tmp, { recursive: true, force: true });
    yield* fs.makeDirectory(dir.tmp, { recursive: true, mode: 0o700 });
    yield* fs.makeDirectory(dir.originals, { recursive: true, mode: 0o700 });
  });

/** What `mirror.json` held: a state, nothing, or something unreadable that was moved aside. */
export type LoadedState =
  | { readonly _tag: "Loaded"; readonly state: MirrorState }
  | { readonly _tag: "None" }
  | { readonly _tag: "Unreadable"; readonly movedTo: string };

/** Reads `mirror.json`. One that does not decode is moved aside and the copy starts over. */
export const loadState = (
  dir: StateDir,
  stamp: string,
): Effect.Effect<LoadedState, PlatformError.PlatformError, FileSystem.FileSystem> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const text = yield* fs.readFileString(dir.mirrorJson).pipe(
      Effect.catchIf(
        (error) => error.reason._tag === "NotFound",
        () => Effect.succeed(null),
      ),
    );
    if (text === null) return { _tag: "None" } satisfies LoadedState;
    const decoded = Schema.decodeUnknownOption(MirrorStateJson)(text);
    if (Option.isSome(decoded))
      return { _tag: "Loaded", state: decoded.value } satisfies LoadedState;
    const movedTo = `${dir.mirrorJson}.unreadable-${stamp}`;
    yield* fs.rename(dir.mirrorJson, movedTo);
    return { _tag: "Unreadable", movedTo } satisfies LoadedState;
  });

export const saveState = (
  dir: StateDir,
  state: MirrorState,
): Effect.Effect<void, PlatformError.PlatformError, FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function* () {
    yield* writeAtomically(dir, dir.mirrorJson, Schema.encodeSync(MirrorStateJson)(state));
  });

/**
 * Moves another session's state aside to `previous/<stamp>/`, keeping its originals, when this
 * folder starts copying a new session. `kept/` stays where it is.
 */
export const retireState = (
  dir: StateDir,
  stamp: string,
): Effect.Effect<void, PlatformError.PlatformError, FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const paths = yield* Path.Path;
    const aside = paths.join(dir.root, "previous", stamp);
    yield* fs.makeDirectory(aside, { recursive: true, mode: 0o700 });
    for (const name of ["mirror.json", "journal.jsonl", "originals"]) {
      const from = paths.join(dir.root, name);
      if (yield* fs.exists(from)) yield* fs.rename(from, paths.join(aside, name));
    }
    yield* fs.makeDirectory(dir.originals, { recursive: true, mode: 0o700 });
  });

/** The originals on disk, by path. */
export const readOriginals = (
  dir: StateDir,
): Effect.Effect<
  Map<string, OriginalRecord>,
  PlatformError.PlatformError,
  FileSystem.FileSystem | Path.Path
> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const paths = yield* Path.Path;
    const names = yield* fs.readDirectory(dir.originals);
    const originals = new Map<string, OriginalRecord>();
    for (const name of names) {
      if (!name.endsWith(".json")) continue;
      const text = yield* fs.readFileString(paths.join(dir.originals, name));
      const record = Schema.decodeUnknownOption(OriginalRecordJson)(text);
      // A record that does not decode is left where it is, for a person to look at.
      if (Option.isSome(record) && `${pathKeyOf(record.value.path)}.json` === name)
        originals.set(record.value.path, record.value);
    }
    return originals;
  });

const originalFiles = (paths: Path.Path, dir: StateDir, path: string) => {
  const key = pathKeyOf(path);
  return {
    record: paths.join(dir.originals, `${key}.json`),
    bytes: paths.join(dir.originals, `${key}.bytes`),
  };
};

/** Where an original file's bytes are. */
export const originalBytesOf = (paths: Path.Path, dir: StateDir, path: string): string =>
  originalFiles(paths, dir, path).bytes;

/**
 * Saves what stands at `path` before the copy first changes it: its bytes first, then the
 * record, so a record on disk always has its bytes. Called before any change to the path.
 */
export const saveOriginal = (
  dir: StateDir,
  path: string,
  absolute: string,
  entry: PathEntry,
): Effect.Effect<OriginalRecord, PlatformError.PlatformError, FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const paths = yield* Path.Path;
    const files = originalFiles(paths, dir, path);
    if (entry._tag === "File") {
      const temp = tempNameIn(paths, dir.tmp);
      yield* copyExclusive(absolute, temp);
      yield* fs.rename(temp, files.bytes);
    }
    const record: OriginalRecord = { path, entry };
    yield* writeAtomically(dir, files.record, Schema.encodeSync(OriginalRecordJson)(record));
    return record;
  });

/** Forgets an original once it is back in place: the record first, then its bytes. */
export const dropOriginal = (
  dir: StateDir,
  path: string,
): Effect.Effect<void, PlatformError.PlatformError, FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const paths = yield* Path.Path;
    const files = originalFiles(paths, dir, path);
    yield* fs.remove(files.record, { force: true });
    yield* fs.remove(files.bytes, { force: true });
  });

/** The journal's entries by path: what the copy was about to write since the last save. */
export const readJournal = (
  dir: StateDir,
): Effect.Effect<
  Map<string, Array<PathEntry>>,
  PlatformError.PlatformError,
  FileSystem.FileSystem
> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const text = yield* fs.readFileString(dir.journal).pipe(
      Effect.catchIf(
        (error) => error.reason._tag === "NotFound",
        () => Effect.succeed(""),
      ),
    );
    const journal = new Map<string, Array<PathEntry>>();
    for (const line of text.split("\n")) {
      if (line === "") continue;
      // A line a crash cut short decodes to nothing; its write never started.
      const decoded = Schema.decodeUnknownOption(JournalLineJson)(line);
      if (Option.isNone(decoded)) continue;
      const entries = journal.get(decoded.value.path) ?? [];
      entries.push(decoded.value.entry);
      journal.set(decoded.value.path, entries);
    }
    return journal;
  });

export const appendJournal = (
  dir: StateDir,
  path: string,
  entry: PathEntry,
): Effect.Effect<void, PlatformError.PlatformError, FileSystem.FileSystem> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    yield* fs.writeFileString(
      dir.journal,
      `${Schema.encodeSync(JournalLineJson)({ path, entry })}\n`,
      // Made 0600 the first time; appended to after.
      { flag: "a", mode: 0o600 },
    );
  });

export const clearJournal = (
  dir: StateDir,
): Effect.Effect<void, PlatformError.PlatformError, FileSystem.FileSystem> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    yield* fs.remove(dir.journal, { force: true });
  });

/**
 * Whether the folder's file system ignores case: a probe made under one spelling is found under
 * another. The probe lives in the state directory, never among the person's files.
 */
export const ignoresCase = (
  dir: StateDir,
): Effect.Effect<boolean, PlatformError.PlatformError, FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const paths = yield* Path.Path;
    const name = `case-probe-${process.pid}-Ab`;
    const probe = paths.join(dir.tmp, name);
    yield* fs.remove(probe, { force: true });
    yield* fs.writeFileString(probe, "", { flag: "wx", mode: 0o600 });
    const other = yield* entryAt(paths.join(dir.tmp, name.toLowerCase()));
    yield* fs.remove(probe, { force: true });
    return other._tag !== "Absent";
  });

/** Moves the person's version at `absolute` to `kept/<stamp>/<path>`; returns where it went. */
export const keepAside = (
  dir: StateDir,
  path: string,
  absolute: string,
  stamp: string,
): Effect.Effect<string, PlatformError.PlatformError, FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const paths = yield* Path.Path;
    const target = paths.join(dir.kept, stamp, path);
    yield* fs.makeDirectory(paths.dirname(target), { recursive: true, mode: 0o700 });
    yield* renameOver(absolute, target);
    return target;
  });
