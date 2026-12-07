import type { WorktreeChangedFiles } from "@mend/api-contracts";
import { headModeOf, ignoredOf } from "@mend/local-git/checkout-read";
import { Effect, FileSystem, Path, type PlatformError, Schedule, Stream } from "effect";

import { algorithmOf, type BlobAlgorithm } from "./blob-id.ts";
import {
  blobOfLocal,
  checkParents,
  copyExclusive,
  download,
  entryAt,
  type LocalEntry,
  makeParents,
  permissionsOf,
  pruneEmptyParents,
  removeEmptyDirectory,
  renameOver,
  tempNameIn,
  withExecutable,
} from "./disk.ts";
import { type Plan, planPass, type Work } from "./plan.ts";
import type { MirrorReport } from "./report.ts";
import { MirrorSource, type SourceUnavailable } from "./source.ts";
import { type MirrorState, type OriginalRecord, type PathEntry, blobOfEntry } from "./state.ts";
import {
  appendJournal,
  clearJournal,
  dropOriginal,
  type Folding,
  foldName,
  keepAside,
  originalBytesOf,
  readJournal,
  readOriginals,
  saveOriginal,
  saveState,
  type StateDir,
} from "./store.ts";

/**
 * One pass of the live copy (ADR 0029, "The laptop's side"): bring the folder level with one
 * listing. Every path goes through the same steps, in an order that a crash between any two of
 * them cannot lose a file:
 *
 * 1. If the path already holds what the listing names, record that and stop. Filtered files
 *    (LFS, CRLF) whose listing says `modified` stop here, and so does a rerun after a crash.
 * 2. Fetch the session's bytes into `tmp/` and check their blob id; nothing has changed yet.
 * 3. Save the path's original under `originals/` if the copy never changed it before.
 * 4. Journal the write, so after a crash the copy knows the result as its own.
 * 5. Move what is there to `kept/<time>/<path>` unless it is the copy's own or the session's
 *    (what it last wrote, a journaled write, the listing's `previousBlob`): the person's edit.
 *    A path the copy never wrote is not touched at all when it is the person's by another
 *    name: a file under the checkout's ignore rules, or a name the file system takes as the same
 *    one (case, Unicode form). Those are reported once and left.
 * 6. Rename the new file or link over the path, or remove it and prune empty folders.
 *
 * `mirror.json` is written when the pass ends, however it ends; the journal is cleared only after
 * a pass that finished.
 */

/** Downloads at once. The server unpacks at most 4 small files at once per API process
 * (`smallUnpacks`); more would only queue there, taking from the 32 preparations every client of
 * that server shares. */
export const DOWNLOADS = 4;

export interface PassContext {
  /** The checkout's top folder. */
  readonly top: string;
  readonly dir: StateDir;
  readonly worktreeId: string;
  /** The largest file the copy writes (`MEND_ACP_FILE_BYTES`). */
  readonly fileBytes: number;
  /** How the folder's file system compares names. */
  readonly folding: Folding;
  /** The folder under `kept/` for this pass. */
  readonly stamp: string;
}

export interface PassOutcome {
  readonly state: MirrorState;
  readonly reports: ReadonlyArray<MirrorReport>;
  /** Some paths could not be brought level for now (the server busy); the copy tries again. */
  readonly incomplete: boolean;
}

export type PassError = PlatformError.PlatformError | SourceUnavailable;

/** The bytes a write needs, fetched before anything at the path changes. */
type Prepared =
  | { readonly _tag: "Temp"; readonly temp: string }
  | { readonly _tag: "None" }
  | { readonly _tag: "Skip"; readonly report: MirrorReport | null; readonly incomplete: boolean };

const preparing = Schedule.spaced("500 millis");
// 1, 2, 4, 8 and 16 s: half a minute for the server's preparations to drain.
const busy = Schedule.exponential("1 second");

const entryOfLocal = (local: LocalEntry, blob: string | null): PathEntry | null => {
  switch (local._tag) {
    case "Absent":
      return { _tag: "Absent" };
    case "File":
      return blob === null ? null : { _tag: "File", blob, executable: local.executable };
    case "Link":
      return blob === null ? null : { _tag: "Link", target: local.target, blob };
    default:
      return null;
  }
};

/**
 * Whether the local entry is the target already. For a file, `executable` is the bit the path
 * should end with, which keeps the person's own when the session did not change its flag.
 */
const holds = (
  local: LocalEntry,
  localBlob: string | null,
  target: PathEntry,
  executable: boolean,
): boolean => {
  switch (target._tag) {
    case "Absent":
      return local._tag === "Absent";
    case "File":
      return local._tag === "File" && local.executable === executable && localBlob === target.blob;
    case "Link":
      return local._tag === "Link" && local.target === target.target;
  }
};

export const runPass = (
  context: PassContext,
  state: MirrorState,
  listing: WorktreeChangedFiles,
): Effect.Effect<PassOutcome, PassError, FileSystem.FileSystem | Path.Path | MirrorSource> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const paths = yield* Path.Path;
    const source = yield* MirrorSource;
    const { top, dir } = context;

    const captureId = listing.observation.captureId;
    // Every listing names its capture; one that does not cannot pin a read, so nothing is written.
    if (captureId === null) return { state, reports: [], incomplete: true } satisfies PassOutcome;

    const originals = new Map(yield* readOriginals(dir));
    const journal = yield* readJournal(dir);
    const plan: Plan = planPass({
      listing,
      state,
      originals,
      journaled: new Set(journal.keys()),
      fileBytes: context.fileBytes,
      folding: context.folding,
    });
    if (plan._tag === "Truncated")
      return { state, reports: plan.reports, incomplete: false } satisfies PassOutcome;

    // The listing's algorithm, or mirror.json's, or the one of any blob the copy recorded (a
    // crash in the first pass can leave records but no saved algorithm); with none of those
    // nothing local can match a record anyway, and git's default does.
    const recordedBlobs = [
      ...Object.values(state.paths),
      ...[...journal.values()].flat(),
      ...[...originals.values()].map((original) => original.entry),
    ].flatMap((entry) => {
      const blob = blobOfEntry(entry);
      return blob === null ? [] : [blob];
    });
    const hasWork = plan.removals.length + plan.writes.length > 0;
    const algorithm: BlobAlgorithm | null =
      plan.algorithm ??
      recordedBlobs.map(algorithmOf).find((found) => found !== null) ??
      (hasWork ? "sha1" : null);
    // Paths the copy has written, journaled or saved an original of: its own.
    const owned = new Set([...Object.keys(state.paths), ...journal.keys(), ...originals.keys()]);
    const written = new Map(Object.entries(state.paths));
    for (const path of plan.forget) written.delete(path);
    const reports: Array<MirrorReport> = [...plan.reports];
    let incomplete = false;

    const stateNow = (finished: boolean): MirrorState => ({
      ...state,
      algorithm,
      lastCapture: finished && !incomplete ? captureId : state.lastCapture,
      paths: Object.fromEntries(written),
    });

    /**
     * Which of `works`' paths the checkout ignores, among those the copy has never written: one
     * `git check-ignore` per batch, bounded by the listing's 20,000 files. A path below a local
     * symbolic link or file is left out (git refuses it, and `apply` refuses it anyway), so one
     * odd path cannot stall the rest. When git cannot answer at all, every path of the batch is
     * "unchecked": one the person has a file at is left and said, the rest go on.
     */
    let ignored: ReadonlySet<string> = new Set();
    let unchecked: ReadonlySet<string> = new Set();
    const checkIgnored = (works: ReadonlyArray<Work>) =>
      Effect.gen(function* () {
        const candidates: Array<string> = [];
        for (const work of works) {
          if (owned.has(work.path)) continue;
          const parents = yield* checkParents(top, work.path);
          if (parents._tag === "Ready") candidates.push(work.path);
        }
        const answer = yield* Effect.tryPromise((signal) =>
          ignoredOf(top, candidates, signal),
        ).pipe(
          Effect.map((found) => ({ ignored: found, unchecked: new Set<string>() })),
          Effect.catch((error) =>
            Effect.logWarning("mirror: git could not check the ignore rules", error).pipe(
              Effect.as({ ignored: new Set<string>(), unchecked: new Set(candidates) }),
            ),
          ),
        );
        ignored = answer.ignored;
        unchecked = answer.unchecked;
      });

    /**
     * Another name for `path` already in its folder, which this file system takes as the same
     * file (another case, another Unicode form): the person's, unless the copy wrote `path`.
     */
    const aliasOf = (path: string) =>
      Effect.gen(function* () {
        const folding = context.folding;
        if (!folding.case && !folding.unicode) return null;
        // Every segment, parents included: `docs/config.json` must not land in a local `Docs/`.
        const segments = path.split("/");
        for (let depth = 0; depth < segments.length; depth++) {
          const parent = segments.slice(0, depth);
          const segment = segments[depth] ?? "";
          const names = yield* fs
            .readDirectory(paths.join(top, ...parent))
            .pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));
          if (names.includes(segment)) continue;
          const key = foldName(folding, segment);
          const other = names.find((name) => foldName(folding, name) === key);
          // Not there under any spelling: nothing deeper is either.
          if (other === undefined) return null;
          return [...parent, other].join("/");
        }
        return null;
      });

    /**
     * Whether a local file or link is the copy's own or the session's, so replacing it loses
     * nothing: the same kind and blob as what the copy last wrote, a journaled write or the
     * target, or the listing's `previousBlob` (the listing names no kind for it).
     */
    const isRecoverable = (work: Work, kind: "File" | "Link", blob: string) =>
      Effect.gen(function* () {
        const same = (entry: PathEntry | undefined) =>
          entry !== undefined && entry._tag === kind && entry.blob === blob;
        if (same(written.get(work.path)) || same(work.target)) return true;
        if ((journal.get(work.path) ?? []).some(same)) return true;
        if (work.listed?.previousBlob === blob) {
          // The listing names the starting blob, not its kind. A file matches; a link matches
          // only when HEAD has a link there, so a link whose target text happens to equal a
          // file's starting bytes is the person's, and kept.
          if (kind === "File") return true;
          const mode = yield* Effect.tryPromise((signal) =>
            headModeOf(top, work.path, signal),
          ).pipe(Effect.orElseSucceed(() => null));
          if (mode === "120000") return true;
        }
        // Deliberately not the saved original. Step 3 saves the original before step 5 keeps the
        // person's edit aside, so after a crash between the two the saved original *is* that edit.
        // Counting it as the copy's own would then overwrite the edit with only a hidden copy in
        // originals/; leaving it off sends it to kept/, where the person is told to look. (The
        // crash test, after every file system change of a pass, holds this.)
        return false;
      });

    const fetchBytes = (
      work: Work,
      blob: string,
      size: number,
    ): Effect.Effect<Prepared, PassError, FileSystem.FileSystem> =>
      Effect.gen(function* () {
        const hashing = algorithm;
        if (hashing === null)
          return { _tag: "Skip", report: null, incomplete: true } satisfies Prepared;
        const temp = tempNameIn(paths, dir.tmp);
        const attempt = fs
          .remove(temp, { force: true })
          .pipe(
            Effect.andThen(
              download(
                temp,
                source.raw(context.worktreeId, work.path, captureId),
                hashing,
                size,
                blob,
              ),
            ),
          );
        const outcome = yield* attempt.pipe(
          // The server is preparing this very file: the same request again, for up to a minute.
          Effect.retry({
            while: (error) => error._tag === "RawPreparing",
            schedule: preparing,
            times: 120,
          }),
          Effect.retry({ while: (error) => error._tag === "RawBusy", schedule: busy, times: 5 }),
          Effect.map(
            (result): Prepared =>
              result._tag === "Written"
                ? { _tag: "Temp", temp }
                : {
                    _tag: "Skip",
                    report: { _tag: "Skipped", path: work.path, reason: { _tag: "Mismatch" } },
                    incomplete: false,
                  },
          ),
          Effect.catchTags({
            RawTooLarge: () =>
              Effect.succeed<Prepared>({
                _tag: "Skip",
                report: {
                  _tag: "Skipped",
                  path: work.path,
                  reason: { _tag: "Server", reason: "too-large" },
                },
                incomplete: false,
              }),
            RawMissing: () =>
              Effect.succeed<Prepared>({ _tag: "Skip", report: null, incomplete: true }),
            RawPreparing: () =>
              Effect.succeed<Prepared>({ _tag: "Skip", report: null, incomplete: true }),
            RawBusy: () =>
              Effect.succeed<Prepared>({ _tag: "Skip", report: null, incomplete: true }),
          }),
        );
        if (outcome._tag !== "Temp") yield* fs.remove(temp, { force: true });
        return outcome;
      });

    /** Fetches what a write needs, unless the path already holds it. Runs ahead of `apply`. */
    const prepare = (
      work: Work,
    ): Effect.Effect<Prepared, PassError, FileSystem.FileSystem | Path.Path> =>
      Effect.gen(function* () {
        const target = work.target;
        if (target._tag !== "File" || work.restore !== null || algorithm === null)
          return { _tag: "None" } satisfies Prepared;
        const absolute = paths.join(top, work.path);
        const parents = yield* checkParents(top, work.path);
        if (parents._tag === "Ready" && parents.missingFrom === null) {
          const local = yield* entryAt(absolute);
          if (local._tag === "File") {
            const blob = yield* blobOfLocal(absolute, local, algorithm);
            // The bytes are here already; at most the mode changes.
            if (blob === target.blob) return { _tag: "None" } satisfies Prepared;
          }
        }
        return yield* fetchBytes(work, target.blob, work.listed?.size ?? 0);
      });

    const skip = (report: MirrorReport | null) =>
      Effect.sync(() => {
        if (report !== null) reports.push(report);
      });

    /** Brings one path level, in the order the module comment gives. */
    const apply = (
      work: Work,
      prepared: Prepared,
    ): Effect.Effect<void, PassError, FileSystem.FileSystem | Path.Path> =>
      Effect.gen(function* () {
        const { path, target } = work;
        const absolute = paths.join(top, path);
        if (prepared._tag === "Skip") {
          if (prepared.incomplete) incomplete = true;
          return yield* skip(prepared.report);
        }
        if (algorithm === null) {
          incomplete = true;
          return;
        }
        const finish = Effect.gen(function* () {
          if (work.restore !== null) {
            yield* dropOriginal(dir, path);
            originals.delete(path);
            written.delete(path);
          } else written.set(path, target);
        });

        const parents = yield* checkParents(top, path);
        if (parents._tag === "Refused")
          return yield* skip({
            _tag: "Skipped",
            path,
            reason: { _tag: "Parent", parent: parents.parent, is: parents.is },
          });
        const local: LocalEntry =
          parents.missingFrom === null ? yield* entryAt(absolute) : { _tag: "Absent" };

        // A path the copy never wrote that is the person's by another name stays as it is.
        if (!owned.has(path)) {
          const alias = yield* aliasOf(path);
          if (alias !== null)
            return yield* skip({ _tag: "Skipped", path, reason: { _tag: "Case", other: alias } });
        }

        const localBlob = yield* blobOfLocal(absolute, local, algorithm);

        // Under a name the checkout ignores (or one git could not check), what the person has
        // there is left, unless it is the session's or the copy's own: a tracked file the
        // session changed is never ignored, so a failed check never holds those up.
        if (
          !owned.has(path) &&
          local._tag !== "Absent" &&
          (ignored.has(path) || unchecked.has(path))
        ) {
          const recoverable =
            (local._tag === "File" || local._tag === "Link") &&
            localBlob !== null &&
            (yield* isRecoverable(work, local._tag, localBlob));
          if (!recoverable)
            return yield* skip({
              _tag: "Skipped",
              path,
              reason: { _tag: ignored.has(path) ? "Ignored" : "Unchecked" },
            });
        }
        const localFile = local._tag === "File" ? local : null;

        // The execute bit the path ends with. The session's flag wins when it changed since the
        // copy last applied this path; otherwise the bit stays as it is here, so a person's own
        // `chmod +x` (or `-x`) is never undone by a content edit. A restore puts back the
        // original's own bit.
        // What the copy applied, from mirror.json: not the journal, which holds intents that a
        // crash may have stopped before they reached the disk.
        const recorded = written.get(path);
        const executable =
          target._tag === "File" &&
          work.restore === null &&
          localFile !== null &&
          recorded?._tag === "File" &&
          recorded.executable === target.executable
            ? localFile.executable
            : target._tag === "File" && target.executable;

        // 1. Already right.
        if (holds(local, localBlob, target, executable)) return yield* finish;

        if (local._tag === "Special")
          return yield* skip({ _tag: "Skipped", path, reason: { _tag: "Special" } });
        if (local._tag === "Directory" && target._tag === "Absent") {
          // The session removed a file where this folder has a folder: nothing of the session's
          // is here to remove.
          written.set(path, target);
          return;
        }

        // 2. The bytes, fetched before anything changes.
        let temp: string | null = prepared._tag === "Temp" ? prepared.temp : null;
        if (target._tag === "File" && temp === null) {
          if (work.restore !== null) {
            temp = tempNameIn(paths, dir.tmp);
            yield* copyExclusive(originalBytesOf(paths, dir, path), temp);
          } else if (!(local._tag === "File" && localBlob === target.blob)) {
            const fetched = yield* fetchBytes(work, target.blob, work.listed?.size ?? 0);
            if (fetched._tag === "Skip") {
              if (fetched.incomplete) incomplete = true;
              return yield* skip(fetched.report);
            }
            if (fetched._tag === "Temp") temp = fetched.temp;
          }
        }

        // Decided before the original is saved: a saved original of the person's edit would make
        // it look recoverable, and it still goes to kept/ where the person looks for it.
        const theirs =
          (local._tag === "File" || local._tag === "Link") &&
          (localBlob === null || !(yield* isRecoverable(work, local._tag, localBlob)));

        // 3. The original, the first time the copy changes this path.
        const before = entryOfLocal(local, localBlob);
        if (!originals.has(path) && work.restore === null && before !== null) {
          const record: OriginalRecord = yield* saveOriginal(
            dir,
            path,
            absolute,
            before,
            localFile === null ? null : localFile.mode,
          );
          originals.set(path, record);
        }

        // 4. The journal.
        yield* appendJournal(dir, path, target);

        // 5. The person's version, kept aside.
        if (theirs) {
          const keptAt = yield* keepAside(dir, path, absolute, context.stamp);
          reports.push({ _tag: "Kept", path, keptAt: paths.relative(top, keptAt) });
        } else if (local._tag === "Directory") {
          if (!(yield* removeEmptyDirectory(absolute))) {
            if (temp !== null) yield* fs.remove(temp, { force: true });
            return yield* skip({ _tag: "Skipped", path, reason: { _tag: "Directory" } });
          }
        }

        // 6. The change itself.
        switch (target._tag) {
          case "Absent": {
            if (!theirs && local._tag !== "Absent" && local._tag !== "Directory")
              yield* fs.remove(absolute, { force: true });
            yield* pruneEmptyParents(top, path);
            break;
          }
          case "File": {
            if (parents.missingFrom !== null) yield* makeParents(top, path, parents.missingFrom);
            // The path keeps its permissions; only the execute bit follows `executable`. A
            // restore puts back the original's own. A new file has what the umask gave it.
            // `withExecutable` runs only when the bit actually changes, so a mode like 0744
            // stays exactly as it is.
            const executableAs = (mode: number) =>
              ((mode & 0o111) !== 0) === executable ? mode : withExecutable(mode, executable);
            const restored = work.restore?.permissions;
            if (temp === null) {
              // The bytes are in place; only the executable bit differs.
              if (localFile !== null) {
                const mode = restored ?? executableAs(localFile.mode);
                if (mode !== localFile.mode) yield* fs.chmod(absolute, mode);
              }
            } else {
              // The path's own permissions: the local file's, or, when a crash left the path
              // empty after the person's version went to kept/, the original's saved ones.
              const base =
                localFile !== null
                  ? localFile.mode
                  : (originals.get(path)?.permissions ?? (yield* permissionsOf(temp)));
              yield* fs.chmod(temp, restored ?? executableAs(base));
              yield* renameOver(temp, absolute);
            }
            break;
          }
          case "Link": {
            if (parents.missingFrom !== null) yield* makeParents(top, path, parents.missingFrom);
            const linkTemp = tempNameIn(paths, dir.tmp);
            yield* fs.symlink(target.target, linkTemp);
            yield* renameOver(linkTemp, absolute);
            break;
          }
        }
        yield* finish;
      });

    const pass = Effect.gen(function* () {
      yield* checkIgnored(plan.removals);
      for (const work of plan.removals) yield* apply(work, { _tag: "None" });
      // Again for the writes, now that removals may have turned a link into room for a folder.
      yield* checkIgnored(plan.writes);
      yield* Stream.fromIterable(plan.writes).pipe(
        Stream.mapEffect(
          (work) => Effect.map(prepare(work), (prepared) => [work, prepared] as const),
          {
            concurrency: DOWNLOADS,
          },
        ),
        Stream.runForEach(([work, prepared]) => apply(work, prepared)),
      );
    });

    yield* pass.pipe(
      // However the pass ends early (a failure, a defect, interruption), what it did is saved.
      Effect.onError(() =>
        saveState(dir, stateNow(false)).pipe(
          // A typed failure to save is logged; a defect is not swallowed here.
          Effect.catch((error) =>
            Effect.logWarning(
              "mirror: the state could not be saved after a pass that stopped",
              error,
            ),
          ),
        ),
      ),
      Effect.ensuring(
        fs
          .remove(dir.tmp, { recursive: true, force: true })
          .pipe(
            Effect.andThen(fs.makeDirectory(dir.tmp, { recursive: true, mode: 0o700 })),
            Effect.ignore,
          ),
      ),
    );
    yield* saveState(dir, stateNow(true));
    yield* clearJournal(dir);
    return { state: stateNow(true), reports, incomplete } satisfies PassOutcome;
  });
