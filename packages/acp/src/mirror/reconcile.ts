import type { WorktreeChangedFiles } from "@mend/api-contracts";
import { Effect, FileSystem, Path, type PlatformError, Schedule, Stream } from "effect";

import type { BlobAlgorithm } from "./blob-id.ts";
import {
  blobOfLocal,
  checkParents,
  copyExclusive,
  download,
  entryAt,
  type LocalEntry,
  makeParents,
  pruneEmptyParents,
  removeEmptyDirectory,
  renameOver,
  tempNameIn,
} from "./disk.ts";
import { type Plan, planPass, type Work } from "./plan.ts";
import type { MirrorReport } from "./report.ts";
import { MirrorSource, type SourceUnavailable } from "./source.ts";
import { type MirrorState, type OriginalRecord, type PathEntry, blobOfEntry } from "./state.ts";
import {
  appendJournal,
  clearJournal,
  dropOriginal,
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
  readonly ignoresCase: boolean;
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

/** Whether the local entry is the target already. */
const holds = (local: LocalEntry, localBlob: string | null, target: PathEntry): boolean => {
  switch (target._tag) {
    case "Absent":
      return local._tag === "Absent";
    case "File":
      return (
        local._tag === "File" && local.executable === target.executable && localBlob === target.blob
      );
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
      ignoresCase: context.ignoresCase,
    });
    if (plan._tag === "Truncated")
      return { state, reports: plan.reports, incomplete: false } satisfies PassOutcome;

    const algorithm: BlobAlgorithm | null = plan.algorithm;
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

    /** Blob ids the copy can get back, so a local entry holding one is not the person's. */
    const recoverable = (work: Work): ReadonlySet<string> => {
      const ids = new Set<string>();
      const add = (id: string | null | undefined) => {
        if (id !== null && id !== undefined) ids.add(id);
      };
      const last = written.get(work.path);
      if (last !== undefined) add(blobOfEntry(last));
      for (const entry of journal.get(work.path) ?? []) add(blobOfEntry(entry));
      add(work.listed?.previousBlob);
      add(blobOfEntry(work.target));
      // Deliberately not the saved original. Step 3 saves the original before step 5 keeps the
      // person's edit aside, so after a crash between the two the saved original *is* that edit.
      // Counting it as the copy's own would then overwrite the edit with only a hidden copy in
      // originals/; leaving it off sends it to kept/, where the person is told to look. (The
      // crash test, after every file system change of a pass, holds this.)
      return ids;
    };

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
        const localBlob = yield* blobOfLocal(absolute, local, algorithm);

        // 1. Already right.
        if (holds(local, localBlob, target)) return yield* finish;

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
          (localBlob === null || !recoverable(work).has(localBlob));

        // 3. The original, the first time the copy changes this path.
        const before = entryOfLocal(local, localBlob);
        if (!originals.has(path) && work.restore === null && before !== null) {
          const record: OriginalRecord = yield* saveOriginal(dir, path, absolute, before);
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
            if (temp === null) {
              // The bytes are in place; only the executable bit differs.
              yield* fs.chmod(absolute, target.executable ? 0o755 : 0o644);
            } else {
              yield* fs.chmod(temp, target.executable ? 0o755 : 0o644);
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
      for (const work of plan.removals) yield* apply(work, { _tag: "None" });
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
          Effect.catchCause((cause) =>
            Effect.logWarning(
              "mirror: the state could not be saved after a pass that stopped",
              cause,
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
