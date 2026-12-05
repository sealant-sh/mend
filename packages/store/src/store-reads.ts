import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { Clock, Effect, Fiber, Layer, type Scope } from "effect";
import * as Context from "effect/Context";

import { git, gitCapped, gitCappedBytes, GitError, gitHead } from "./git.ts";
import { RawReadError, type OpenRawFile } from "./raw-file.ts";
import { StoreConfig } from "./store.ts";
import {
  type CappedRun,
  type ChangedFile,
  type DiffFileFact,
  type DiffFileFactsListing,
  type DiffFileFactsOptions,
  type DiffRangeOptions,
  type FileListing,
  type FileRead,
  GREP_DEADLINE_MS,
  GREP_OUTPUT_BYTES,
  type GrepQuery,
  type GrepResult,
  SELECTION_BYTES,
  type SelectedPath,
  type SubtreeBlobEntry,
  binaryOf,
  capListing,
  descriptorInside,
  firstChangedPaths,
  isWorktreeRelativePath,
  nameStatusRecords,
  numstatRecords,
  openContained,
  openRawWorktreeFile,
  parseGrep,
  parseNameStatus,
  parseNumstat,
  parseSubtreeBlobListing,
  pathspecsOf,
  rawNameStatusPaths,
  selectedBy,
  untrackedIn,
} from "./store.ts";

/** What a worktree or a range of commits holds: diffs, changed files, file facts, trees, blobs and grep. */
export interface StoreReadsShape {
  /** Unified diff between two commits (a checkpoint slice: `refA..refB`). */
  readonly diffRange: (
    dir: string,
    a: string,
    b: string,
    options?: DiffRangeOptions,
  ) => Effect.Effect<string, GitError>;
  /** Unified diff of the live worktree against a base commit. */
  readonly diffWorktree: (worktreePath: string, base: string) => Effect.Effect<string, GitError>;
  /** Compare the full current worktree tree, including untracked files, to one commit tree. */
  readonly worktreeMatchesCommit: (
    worktreePath: string,
    commit: string,
  ) => Effect.Effect<boolean, GitError>;
  /** Per-file +/− counts for a range (`--numstat`); binary files count as 0/0. */
  readonly changedFiles: (
    dir: string,
    a: string,
    b: string | null,
  ) => Effect.Effect<ReadonlyArray<ChangedFile>, GitError>;
  /** Rename-aware file facts for an immutable commit range. */
  readonly diffFileFacts: (
    dir: string,
    a: string,
    b: string,
    options?: { readonly ignoreWhitespace?: boolean },
  ) => Effect.Effect<ReadonlyArray<DiffFileFact>, GitError>;
  /**
   * `diffFileFacts` within a budget: each of git's listings read up to `maxBytes` and
   * `deadlineMs`, a cut one answering its first whole records and `cut`, never a buffer failure.
   * `paths` lists only those files, without enumerating the range.
   */
  readonly diffFileFactsBounded: (
    dir: string,
    a: string,
    b: string,
    options: DiffFileFactsOptions,
  ) => Effect.Effect<DiffFileFactsListing, GitError>;
  /**
   * Every path a session worktree holds right now — tracked plus untracked,
   * ignore rules applied (so dependency stores never appear). Sorted, capped
   * at `limit`; `truncated` says the cap bit.
   */
  readonly listWorktreeFiles: (
    worktreePath: string,
    limit: number,
    after?: string,
  ) => Effect.Effect<FileListing, GitError>;
  /**
   * The start of one file of a commit's tree (`cat-file blob rev:path`), at most `maxBytes`;
   * null when the tree has no file there. Read-only.
   */
  readonly readBlob: (
    dir: string,
    rev: string,
    relative: string,
    maxBytes: number,
  ) => Effect.Effect<FileRead | null, GitError>;
  /** Current bytes from a contained regular file, without buffering the whole file. */
  readonly openRawWorktreeFile: (
    worktreePath: string,
    relative: string,
    within: string,
  ) => Effect.Effect<OpenRawFile, RawReadError, Scope.Scope>;
  /**
   * The start of one file of a worktree as it stands on disk, at most `maxBytes`; null when
   * nothing readable is there, or the path leaves the worktree (a symlink out of it, `.git`).
   */
  readonly readWorktreeFile: (
    worktreePath: string,
    relative: string,
    maxBytes: number,
  ) => Effect.Effect<FileRead | null, GitError>;
  /**
   * Lines matching `query` (`git grep`), in a commit's tree, or with `rev` null in a worktree
   * as it stands, untracked files included and ignored ones not; at most `limit`.
   */
  readonly grep: (
    dir: string,
    rev: string | null,
    query: GrepQuery,
    limit: number,
  ) => Effect.Effect<GrepResult, GitError>;
  /** Every path in one commit's tree (`ls-tree -r`), for the bare store when no worktree is in play. */
  readonly listTreeFiles: (
    dir: string,
    ref: string,
    limit: number,
    after?: string,
  ) => Effect.Effect<FileListing, GitError>;
  /**
   * Regular blob entries under `prefix` in one commit's tree (`ls-tree -r -l -z <rev> -- <prefix>`),
   * excluding symlinks and submodules, up to `limit`.
   */
  readonly listSubtreeBlobs: (
    dir: string,
    rev: string,
    prefix: string,
    limit: number,
  ) => Effect.Effect<ReadonlyArray<SubtreeBlobEntry>, GitError>;
  /**
   * The entries at the root of one commit's tree (`ls-tree`, not recursive), a directory with
   * a trailing `/`: what a project holds at a glance, without walking a large repository.
   */
  readonly listTopLevel: (
    dir: string,
    ref: string,
    limit: number,
  ) => Effect.Effect<FileListing, GitError>;
}

/** What a worktree or a range of commits holds: diffs, changed files, file facts, trees, blobs and grep. */
export class StoreReads extends Context.Service<StoreReads, StoreReadsShape>()("@mend/store/StoreReads") {
  static readonly make: Effect.Effect<StoreReadsShape, never, StoreConfig> = Effect.gen(function* () {
    const config = yield* StoreConfig;
    
    /**
     * Rendering an untracked file costs one `git diff --no-index` spawn, so
     * an unreviewable explosion (a dependency store dumped into the worktree
     * escaped every ignore rule once: 62k files, one spawn each — the review
     * page "hung") is capped hard. The excluded tail is a count the caller
     * can surface; it is never silently dropped git-side.
     */
    const UNTRACKED_RENDER_LIMIT = 200;

    const diffRange = Effect.fnUntraced(function* (
      dir: string,
      a: string,
      b: string,
      options?: DiffRangeOptions,
    ) {
      const args = options?.paths === undefined ? [] : ["--literal-pathspecs"];
      args.push("diff", "--find-renames");
      if (options?.ignoreWhitespace === true) args.push("--ignore-all-space");
      if (options?.contextLines !== undefined) args.push(`--unified=${options.contextLines}`);
      args.push(a, b);
      if (options?.paths !== undefined) args.push("--", ...options.paths);
      if (options?.maxBytes === undefined) return yield* git(args, dir);
      const out = yield* gitCapped(args, dir, options.maxBytes);
      if (!out.cut) return out.stdout;
      // Cut: only the files rendered whole stay; a half file is no patch.
      const last = out.stdout.lastIndexOf("\ndiff --git ");
      return last <= 0 ? "" : out.stdout.slice(0, last);
    });

    const diffWorktree = Effect.fn("Store.diffWorktree")(function* (
      worktreePath: string,
      base: string,
    ) {
      const tracked = yield* git(["diff", base], worktreePath);
      const untracked = yield* untrackedIn(worktreePath);
      const rendered = untracked.slice(0, UNTRACKED_RENDER_LIMIT);
      if (untracked.length > rendered.length) {
        yield* Effect.logWarning("store: untracked files over render limit").pipe(
          Effect.annotateLogs({ worktreePath, untracked: untracked.length }),
        );
      }
      const additions = yield* Effect.forEach(rendered, (file) =>
        // Exit 1 means "the files differ" — for /dev/null vs a new file, that IS the diff.
        git(["diff", "--no-index", "--", "/dev/null", file], worktreePath, undefined, [1]),
      );
      return [tracked, ...additions].filter((part) => part !== "").join("\n");
    });

    const worktreeMatchesCommit = Effect.fnUntraced(function* (
      worktreePath: string,
      commit: string,
    ) {
      const tmpIndex = path.join(
        os.tmpdir(),
        `mend-tree-compare-${process.pid}-${crypto.randomUUID()}`,
      );
      const currentTree = yield* Effect.gen(function* () {
        const env = { GIT_INDEX_FILE: tmpIndex };
        yield* git(["add", "-A"], worktreePath, env);
        return yield* git(["write-tree"], worktreePath, env);
      }).pipe(Effect.ensuring(Effect.sync(() => fs.rmSync(tmpIndex, { force: true }))));
      const expectedTree = yield* git(["rev-parse", `${commit}^{tree}`], worktreePath);
      return currentTree === expectedTree;
    });

    const changedFiles = Effect.fnUntraced(function* (dir: string, a: string, b: string | null) {
      const args =
        b === null ? ["diff", "--numstat", "-z", a] : ["diff", "--numstat", "-z", a, b];
      const out = yield* git(args, dir);
      const tracked = parseNumstat(out).map(({ path: file, additions, deletions }) => ({
        path: file,
        additions,
        deletions,
      }));
      // A live-worktree comparison (b = null) also owns its untracked files.
      if (b !== null) return tracked;
      const untracked = yield* untrackedIn(dir);
      const rendered = untracked.slice(0, UNTRACKED_RENDER_LIMIT);
      const elided = untracked.length - rendered.length;
      const additions = yield* Effect.forEach(rendered, (file) =>
        git(
          ["diff", "--no-index", "--numstat", "--", "/dev/null", file],
          dir,
          undefined,
          [1],
        ).pipe(
          Effect.map((line) => {
            const [added = "0"] = line.split("\t");
            return {
              path: file,
              additions: added === "-" ? 0 : Number(added),
              deletions: 0,
            };
          }),
        ),
      );
      // The elided tail still COUNTS — an honest row instead of silence.
      return elided > 0
        ? [
            ...tracked,
            ...additions,
            {
              path: `… ${elided} more untracked files (not rendered)`,
              additions: 0,
              deletions: 0,
            },
          ]
        : [...tracked, ...additions];
    });

    const diffFileFacts = Effect.fnUntraced(function* (
      dir: string,
      a: string,
      b: string,
      options?: { readonly ignoreWhitespace?: boolean },
    ) {
      const whitespace = options?.ignoreWhitespace === true ? ["--ignore-all-space"] : [];
      const [names, counts] = yield* Effect.all([
        git(["diff", "--name-status", "-z", "--find-renames", ...whitespace, a, b], dir),
        git(["diff", "--numstat", "-z", "--find-renames", ...whitespace, a, b], dir),
      ]);
      return parseNameStatus(names, parseNumstat(counts));
    });

    const diffFileFactsBounded = Effect.fnUntraced(function* (
      dir: string,
      a: string,
      b: string,
      options: DiffFileFactsOptions,
    ) {
      // One budget for the operation: every git run takes what is left of it.
      const started = yield* Clock.currentTimeMillis;
      const left = (until: number | undefined) =>
        until === undefined
          ? Effect.succeed(undefined)
          : Effect.map(Clock.currentTimeMillis, (now) => Math.max(0, until - (now - started)));
      const run =
        (until: number | undefined): CappedRun =>
        (args) =>
          Effect.flatMap(left(until), (budget) =>
            budget === 0
              ? Effect.succeed({ stdout: Buffer.alloc(0), cut: true })
              : gitCappedBytes(args, dir, options.maxBytes, budget),
          );
      const listing = (format: string, pathspecs: ReadonlyArray<string> | undefined) =>
        Effect.flatMap(left(options.deadlineMs), (budget) => {
          if (budget === 0) return Effect.succeed({ stdout: Buffer.alloc(0), cut: true });
          // The caller's paths are literal by flag; a floor's carry their own magic.
          const args =
            options.paths === undefined
              ? pathspecs === undefined
                ? []
                : ["--no-literal-pathspecs"]
              : ["--literal-pathspecs"];
          args.push("diff", format, "-z", "--find-renames");
          if (options.ignoreWhitespace === true) args.push("--ignore-all-space");
          args.push(a, b);
          if (options.paths !== undefined) args.push("--", ...options.paths);
          else if (pathspecs !== undefined) args.push("--", ...pathspecs);
          return gitCappedBytes(args, dir, options.maxBytes, budget);
        });
      const list = Effect.fn(function* (
        pathspecs: ReadonlyArray<string> | undefined,
        keep?: (listed: Buffer | null) => boolean,
      ) {
        const [names, counts] = yield* Effect.all(
          [listing("--name-status", pathspecs), listing("--numstat", pathspecs)],
          { concurrency: 2 },
        );
        // Both listings are git's, record for record: a record kept or dropped in one is in
        // the other, by its index, before either is read as text.
        const kept =
          keep === undefined
            ? undefined
            : rawNameStatusPaths(names.stdout).map(
                (record) => keep(record.newPath) || keep(record.oldPath),
              );
        const records = nameStatusRecords(names.stdout.toString("utf8")).filter(
          (_, index) => kept === undefined || kept[index] === true,
        );
        const numbers = numstatRecords(counts.stdout.toString("utf8")).filter(
          (_, index) => kept === undefined || kept[index] === true,
        );
        // Both listings are git's, in the same order: joined record by record while they agree.
        const facts: Array<DiffFileFact> = [];
        for (const [index, record] of records.entries()) {
          const count = numbers[index];
          if (count === undefined || count.path !== (record.newPath ?? record.oldPath)) break;
          facts.push({
            oldPath: record.oldPath,
            newPath: record.newPath,
            status: record.status,
            additions: count.additions,
            deletions: count.deletions,
            binary: count.binary,
          });
        }
        return {
          facts,
          cut: names.cut || counts.cut || facts.length < records.length,
        } satisfies DiffFileFactsListing;
      });
      const minFiles = options.minFiles;
      if (
        options.paths !== undefined ||
        minFiles === undefined ||
        options.deadlineMs === undefined
      ) {
        return yield* list(undefined);
      }
      // Git prints a range's files only after walking the whole range, so a deadline mid-walk
      // lists nothing. The first files are found directory by directory and listed by path,
      // beside the whole listing, from half the deadline on (the whole listing usually answers
      // first) until it ends: the walk until half of what is then left, the listing by path
      // until the deadline, so the files the walk found are listed within it.
      const deadlineMs = options.deadlineMs;
      const floor = Effect.gen(function* () {
        yield* Effect.sleep(deadlineMs / 2);
        const elapsed = (yield* Clock.currentTimeMillis) - started;
        const walkUntil = elapsed + (deadlineMs - elapsed) / 2;
        let found: DiffFileFactsListing = { facts: [], cut: true };
        for (let limit = minFiles; ; limit *= 2) {
          const selection = yield* firstChangedPaths(a, b, limit, run(walkUntil));
          // One command line for both listings, within every platform's limit: a selection
          // past it is shortened, never split, since each listing pairs renames on its own.
          const items: Array<SelectedPath> = [];
          const pathspecs: Array<string> = [];
          let bytes = 0;
          for (const item of selection.items) {
            const specs = pathspecsOf(item);
            bytes += specs.reduce((sum, spec) => sum + Buffer.byteLength(spec) + 1, 0);
            if (bytes > SELECTION_BYTES) break;
            items.push(item);
            pathspecs.push(...specs);
          }
          if (items.length === 0) return found;
          // A host whose argument limit is below the bound refuses the command line (E2BIG):
          // half the selection is listed instead, as many halvings as it takes, the same
          // selection for both listings. One pathspec refused answers nothing, cut.
          let listed: DiffFileFactsListing | undefined;
          while (listed === undefined) {
            const attempt = yield* list(pathspecs, selectedBy(items)).pipe(
              Effect.catchIf(
                (error) => error.code === "E2BIG",
                () => Effect.succeed(undefined),
              ),
            );
            if (attempt !== undefined) listed = attempt;
            else if (items.length <= 1) listed = { facts: [], cut: true };
            else {
              items.splice(Math.ceil(items.length / 2));
              pathspecs.splice(0, pathspecs.length, ...items.flatMap(pathspecsOf));
            }
          }
          const shortened = items.length < selection.items.length;
          const facts = listed.facts;
          const complete = selection.complete && !shortened && !listed.cut;
          if (facts.length >= found.facts.length) found = { facts, cut: !complete };
          // Renames pair two paths into one fact: more paths until the facts reach the floor.
          if (complete || shortened || facts.length >= minFiles || selection.cut) {
            return found;
          }
          if ((yield* left(deadlineMs)) === 0) return found;
        }
      }).pipe(Effect.forkChild);
      const floorFiber = yield* floor;
      const whole = yield* list(undefined);
      if (!whole.cut || whole.facts.length >= minFiles) {
        yield* Fiber.interrupt(floorFiber);
        return whole;
      }
      const found = yield* Fiber.join(floorFiber);
      return found.facts.length > whole.facts.length || !found.cut ? found : whole;
    });

    const listWorktreeFiles = Effect.fnUntraced(function* (
      worktreePath: string,
      limit: number,
      after?: string,
    ) {
      // --cached --others in one call: tracked and untracked, ignore rules
      // applied (the store-level excludes keep dependency stores out). -z so
      // unusual names survive; git prints paths relative to the cwd.
      const out = yield* git(
        ["ls-files", "--cached", "--others", "--exclude-standard", "-z"],
        worktreePath,
      );
      return capListing([...new Set(out.split("\0"))], limit, after);
    });

    const readBlob = Effect.fnUntraced(function* (
      dir: string,
      rev: string,
      relative: string,
      maxBytes: number,
    ) {
      if (!isWorktreeRelativePath(relative)) return null;
      const spec = `${rev}:${relative}`;
      // 128: git found nothing at that path.
      const type = yield* git(["cat-file", "-t", spec], dir, undefined, [128]);
      if (type !== "blob") return null;
      const size = Number.parseInt(yield* git(["cat-file", "-s", spec], dir), 10);
      const bytes = new Uint8Array(yield* gitHead(["cat-file", "blob", spec], dir, maxBytes));
      return {
        bytes,
        size,
        truncated: size > bytes.byteLength,
        binary: binaryOf(bytes),
      } satisfies FileRead;
    });

    const readWorktreeFile = Effect.fnUntraced(function* (
      worktreePath: string,
      relative: string,
      maxBytes: number,
    ) {
      if (!isWorktreeRelativePath(relative)) return null;
      return yield* Effect.try({
        try: (): FileRead | null => {
          const root = fs.realpathSync(worktreePath);
          const file = openContained(root, relative);
          if (file === null) return null;
          const handle = file.fd;
          try {
            // The descriptor, not the path: what was opened is what is checked and read.
            const stat = fs.fstatSync(handle);
            if (!stat.isFile() || !descriptorInside(file, root)) return null;
            const buffer = Buffer.alloc(Math.min(maxBytes, stat.size));
            const read = fs.readSync(handle, buffer, 0, buffer.byteLength, 0);
            const bytes = new Uint8Array(buffer.subarray(0, read));
            return {
              bytes,
              size: stat.size,
              truncated: stat.size > read,
              binary: binaryOf(bytes),
            };
          } finally {
            fs.closeSync(handle);
          }
        },
        catch: (error) =>
          new GitError({
            args: ["read-worktree-file", relative],
            cwd: worktreePath,
            exitCode: null,
            stderr: error instanceof Error ? error.message : String(error),
          }),
      });
    });

    const grep = Effect.fn("Store.grep")(function* (
      dir: string,
      rev: string | null,
      query: GrepQuery,
      limit: number,
    ) {
      const args = ["grep", "-n", "-z", "-I", "--no-color", `--max-count=${limit + 1}`];
      if (!query.caseSensitive) args.push("-i");
      if (query.wholeWord) args.push("-w");
      args.push(query.regex ? "-E" : "-F", "-e", query.pattern);
      args.push(...(rev === null ? ["--untracked"] : [rev]));
      // Bounded as a whole, not per file: git stops at the byte budget or the deadline, and what
      // it found by then answers, marked truncated. 1: nothing matched.
      const out = yield* gitCapped(args, dir, GREP_OUTPUT_BYTES, GREP_DEADLINE_MS).pipe(
        Effect.catchIf(
          (error) => error.exitCode === 1,
          () => Effect.succeed({ stdout: "", cut: false }),
        ),
      );
      return parseGrep(out.stdout, rev, limit, out.cut);
    });

    const listTreeFiles = Effect.fnUntraced(function* (
      dir: string,
      ref: string,
      limit: number,
      after?: string,
    ) {
      const out = yield* git(["ls-tree", "-r", "-z", "--name-only", ref], dir);
      return capListing(out.split("\0"), limit, after);
    });

    const listSubtreeBlobs = Effect.fnUntraced(function* (
      dir: string,
      rev: string,
      prefix: string,
      limit: number,
    ) {
      if (!isWorktreeRelativePath(prefix) || limit <= 0) return [];
      const out = yield* git(
        ["--literal-pathspecs", "ls-tree", "-r", "-l", "-z", rev, "--", prefix],
        dir,
      );
      return parseSubtreeBlobListing(out, limit);
    });

    const listTopLevel = Effect.fnUntraced(function* (dir: string, ref: string, limit: number) {
      // `<mode> <type> <sha>\t<name>`, NUL-separated so unusual names survive.
      const out = yield* git(["ls-tree", "-z", ref], dir);
      const entries = out.split("\0").flatMap((line) => {
        const tab = line.indexOf("\t");
        if (tab === -1) return [];
        const name = line.slice(tab + 1);
        return [line.split(" ")[1] === "tree" ? `${name}/` : name];
      });
      return capListing(entries, limit);
    });

    return StoreReads.of({
      diffRange,
      diffWorktree,
      worktreeMatchesCommit,
      changedFiles,
      diffFileFacts,
      diffFileFactsBounded,
      listWorktreeFiles,
      readBlob,
      openRawWorktreeFile,
      readWorktreeFile,
      grep,
      listTreeFiles,
      listSubtreeBlobs,
      listTopLevel,
    });
  });

  static readonly layer: Layer.Layer<StoreReads, never, StoreConfig> = Layer.effect(this, this.make);
}
