import { Duration, Effect, Result, Schema } from "effect";

import { type GitError, gitBytes, gitCappedBytes } from "./git.ts";
import { rawReadablePath } from "./raw-file.ts";

/**
 * Every file that differs between two trees, with what a client needs to fetch and check each
 * one: the listing behind `GET /worktrees/:id/changed-files` (ADR 0029, "The live copy"). Git
 * plumbing only, in a bare repository that holds both trees: `diff-tree -r -z --raw
 * --no-renames`, sizes from `cat-file --batch-check`, link targets from `cat-file --batch`.
 */

/** What happened to a file between the two trees. A rename is a delete and an add. */
export type TreeChangeStatus = "added" | "modified" | "deleted";

/** The modes a listed file can have: a regular file, an executable one, a symbolic link. */
export type TreeFileMode = "100644" | "100755" | "120000";

export interface TreeChange {
  readonly path: string;
  readonly status: TreeChangeStatus;
  /** The mode after; null when deleted. */
  readonly mode: TreeFileMode | null;
  /** The size after, in bytes; null when deleted. */
  readonly size: number | null;
  /** The git blob id after; null when deleted. */
  readonly blob: string | null;
  /** The git blob id before; null when added. */
  readonly previousBlob: string | null;
  /** A symbolic link's target, as its text; null for anything else. */
  readonly linkTarget: string | null;
}

/**
 * Why a differing path is not in `files`: a submodule (`gitlink`), a path a raw read would refuse
 * or that is not UTF-8 (`path`), a symbolic link whose target is not UTF-8 text of at most 4096
 * bytes (`link`).
 */
export type SkippedReason = "gitlink" | "path" | "link";

export interface SkippedTreeChange {
  readonly path: string;
  readonly reason: SkippedReason;
}

export interface TreeChanges {
  readonly files: ReadonlyArray<TreeChange>;
  readonly skipped: ReadonlyArray<SkippedTreeChange>;
  /** More differs than the listing holds: it stopped at `limit` entries in `files` or `skipped`. */
  readonly truncated: boolean;
}

export interface TreeChangesOptions {
  /** At most this many entries in `files`, and as many in `skipped`; past either, `truncated`. */
  readonly limit: number;
  /** At most this much of `diff-tree`'s output is read. */
  readonly maxBytes: number;
  /** The whole listing, every git run in it, within this. */
  readonly deadlineMs: number;
}

/**
 * The listing could not be made: past its deadline, `diff-tree`'s output past `maxBytes` before
 * `limit` records (`too-large`), output git does not print for a well-formed repository
 * (`malformed`), or an object a tree names that the repository does not hold (`missing-object`).
 */
export class TreeChangesError extends Schema.TaggedError<TreeChangesError>()("TreeChangesError", {
  reason: Schema.Literals(["deadline", "too-large", "malformed", "missing-object"]),
  message: Schema.String,
}) {}

/** The longest symbolic link target listed, in bytes (Linux's `PATH_MAX`). */
export const LINK_TARGET_MAX_BYTES = 4096;

const MODES = new Set(["000000", "100644", "100755", "120000", "160000"]);
const NO_MODE = "000000";
const GITLINK = "160000";
const OBJECT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const ZERO_ID = /^0+$/;

/** One record of `git diff-tree -r -z --raw --no-renames`, its path as git's bytes. */
export interface RawTreeRecord {
  readonly oldMode: string;
  readonly newMode: string;
  readonly oldBlob: string;
  readonly newBlob: string;
  readonly status: "A" | "D" | "M" | "T";
  readonly path: Buffer;
}

export interface ParsedRawDiffTree {
  readonly records: ReadonlyArray<RawTreeRecord>;
  /** The output ended inside a record: the bytes after the last whole one were not read. */
  readonly partialTail: boolean;
}

/**
 * Parse `diff-tree -r -z --raw --no-renames` output: `:<old mode> <new mode> <old id> <new id>
 * <status>\0<path>\0`, once per file. Strict: a record git would not print for these flags
 * (another status, a score, a mode outside git's five, ids of two lengths, an added file with an
 * old side) fails with what was wrong. A record cut short at the end is not an error here:
 * `partialTail` says so, and the caller decides.
 */
export const parseRawDiffTree = (output: Buffer): Result.Result<ParsedRawDiffTree, string> => {
  const records: Array<RawTreeRecord> = [];
  let at = 0;
  while (at < output.length) {
    const headerEnd = output.indexOf(0, at);
    if (headerEnd === -1) return Result.succeed({ records, partialTail: true });
    const pathEnd = output.indexOf(0, headerEnd + 1);
    if (pathEnd === -1) return Result.succeed({ records, partialTail: true });
    const header = output.toString("latin1", at, headerEnd);
    const match = /^:(\d{6}) (\d{6}) ([0-9a-f]+) ([0-9a-f]+) ([A-Z])$/.exec(header);
    if (match === null) return Result.fail(`record ${records.length + 1}: unreadable header`);
    const [, oldMode = "", newMode = "", oldBlob = "", newBlob = "", status = ""] = match;
    const where = `record ${records.length + 1}`;
    if (!MODES.has(oldMode) || !MODES.has(newMode))
      return Result.fail(`${where}: mode ${oldMode} → ${newMode} is not one git writes`);
    if (!OBJECT_ID.test(oldBlob) || oldBlob.length !== newBlob.length || !OBJECT_ID.test(newBlob))
      return Result.fail(`${where}: object ids of unequal or unknown length`);
    if (status !== "A" && status !== "D" && status !== "M" && status !== "T")
      return Result.fail(`${where}: status ${status} is not one diff-tree --no-renames prints`);
    const oldAbsent = oldMode === NO_MODE && ZERO_ID.test(oldBlob);
    const newAbsent = newMode === NO_MODE && ZERO_ID.test(newBlob);
    const consistent =
      status === "A"
        ? oldAbsent && !newAbsent
        : status === "D"
          ? newAbsent && !oldAbsent
          : !oldAbsent && !newAbsent;
    if (!consistent) return Result.fail(`${where}: status ${status} with sides ${header}`);
    if (pathEnd === headerEnd + 1) return Result.fail(`${where}: an empty path`);
    records.push({
      oldMode,
      newMode,
      oldBlob,
      newBlob,
      status,
      path: output.subarray(headerEnd + 1, pathEnd),
    });
    at = pathEnd + 1;
  }
  return Result.succeed({ records, partialTail: false });
};

const utf8 = new TextDecoder("utf-8", { fatal: true });

/** Git's bytes as text, or null when they are not UTF-8. */
const textOf = (bytes: Uint8Array): string | null => {
  try {
    return utf8.decode(bytes);
  } catch {
    return null;
  }
};

/** A file side: its mode as a listed mode, or null for none or a gitlink. */
const fileMode = (mode: string): TreeFileMode | null =>
  mode === "100644" || mode === "100755" || mode === "120000" ? mode : null;

/** What one record contributes: files listed, paths skipped. */
interface Entry {
  readonly file?: Omit<TreeChange, "size" | "linkTarget">;
  readonly skipped?: SkippedTreeChange;
}

/**
 * A record as listing entries. A gitlink side is never a file: a submodule added, changed or
 * removed is skipped; a file that became a submodule is that file deleted and the submodule
 * skipped; a submodule that became a file is that file added.
 */
const entriesOf = (record: RawTreeRecord): ReadonlyArray<Entry> => {
  const text = textOf(record.path);
  const path = text ?? record.path.toString("utf8");
  if (text === null || !rawReadablePath(text)) return [{ skipped: { path, reason: "path" } }];
  const before = record.status === "A" ? null : fileMode(record.oldMode);
  const after = record.status === "D" ? null : fileMode(record.newMode);
  const gitlinkAfter = record.newMode === GITLINK;
  const entries: Array<Entry> = [];
  if (after !== null) {
    entries.push({
      file: {
        path,
        status: before === null ? "added" : "modified",
        mode: after,
        blob: record.newBlob,
        previousBlob: before === null ? null : record.oldBlob,
      },
    });
  } else if (before !== null) {
    entries.push({
      file: {
        path,
        status: "deleted",
        mode: null,
        blob: null,
        previousBlob: record.oldBlob,
      },
    });
  }
  if (gitlinkAfter || (after === null && before === null)) {
    entries.push({ skipped: { path, reason: "gitlink" } });
  }
  return entries;
};

interface BlobFacts {
  readonly size: number;
  readonly content?: Buffer;
}

/**
 * Sizes (and, with `content`, the bytes) of `ids`, from one `cat-file --batch-check` or
 * `--batch`. Every id must come back as a blob, in order.
 */
const readBlobs = (
  repository: string,
  ids: ReadonlyArray<string>,
  content: boolean,
): Effect.Effect<ReadonlyMap<string, BlobFacts>, GitError | TreeChangesError> =>
  Effect.gen(function* () {
    const facts = new Map<string, BlobFacts>();
    if (ids.length === 0) return facts;
    const output = yield* gitBytes(
      ["cat-file", content ? "--batch" : "--batch-check"],
      repository,
      `${ids.join("\n")}\n`,
    );
    let at = 0;
    for (const id of ids) {
      const lineEnd = output.indexOf(0x0a, at);
      if (lineEnd === -1)
        return yield* new TreeChangesError({
          reason: "malformed",
          message: `cat-file answered ${facts.size} of ${ids.length} objects`,
        });
      const line = output.toString("latin1", at, lineEnd);
      if (line === `${id} missing`)
        return yield* new TreeChangesError({
          reason: "missing-object",
          message: `blob ${id} is not in the capture's objects`,
        });
      const match = /^([0-9a-f]+) blob (\d+)$/.exec(line);
      if (match === null || match[1] !== id)
        return yield* new TreeChangesError({
          reason: "malformed",
          message: `cat-file answered "${line}" for blob ${id}`,
        });
      const size = Number(match[2]);
      at = lineEnd + 1;
      if (!content) {
        facts.set(id, { size });
        continue;
      }
      // `<content>\n` follows the header.
      if (output.length < at + size + 1 || output[at + size] !== 0x0a)
        return yield* new TreeChangesError({
          reason: "malformed",
          message: `cat-file's content of blob ${id} is cut short`,
        });
      facts.set(id, { size, content: output.subarray(at, at + size) });
      at += size + 1;
    }
    if (at !== output.length)
      return yield* new TreeChangesError({
        reason: "malformed",
        message: "cat-file answered more than was asked",
      });
    return facts;
  });

/**
 * Every file that differs between `fromTree` and `toTree` in `repository` (both tree ids, or
 * anything `diff-tree` takes as a tree-ish), in git's path order, at most `limit` files and as
 * many skipped paths. Fails `TreeChangesError` past the deadline, on output git does not print,
 * or on an object the repository lacks.
 */
export const listTreeChanges = (
  repository: string,
  fromTree: string,
  toTree: string,
  options: TreeChangesOptions,
): Effect.Effect<TreeChanges, GitError | TreeChangesError> =>
  Effect.gen(function* () {
    const listed = yield* gitCappedBytes(
      [
        "diff-tree",
        "-r",
        "-z",
        "--raw",
        "--no-renames",
        "--no-abbrev",
        "--no-commit-id",
        "--no-ext-diff",
        "--no-textconv",
        fromTree,
        toTree,
      ],
      repository,
      options.maxBytes,
    );
    const parsed = parseRawDiffTree(listed.stdout);
    if (Result.isFailure(parsed))
      return yield* new TreeChangesError({
        reason: "malformed",
        message: `diff-tree: ${parsed.failure}`,
      });
    if (parsed.success.partialTail && !listed.cut)
      return yield* new TreeChangesError({
        reason: "malformed",
        message: "diff-tree's output ends inside a record",
      });
    const files: Array<Omit<TreeChange, "size" | "linkTarget">> = [];
    const skipped: Array<SkippedTreeChange> = [];
    let truncated = false;
    for (const record of parsed.success.records) {
      const entries = entriesOf(record);
      const filesAfter = files.length + entries.filter((entry) => entry.file !== undefined).length;
      const skippedAfter =
        skipped.length + entries.filter((entry) => entry.skipped !== undefined).length;
      if (filesAfter > options.limit || skippedAfter > options.limit) {
        truncated = true;
        break;
      }
      for (const entry of entries) {
        if (entry.file !== undefined) files.push(entry.file);
        if (entry.skipped !== undefined) skipped.push(entry.skipped);
      }
    }
    // Cut by the byte cap before the limit: what follows is unknown, so nothing is claimed.
    if (listed.cut && !truncated)
      return yield* new TreeChangesError({
        reason: "too-large",
        message: `diff-tree printed more than ${options.maxBytes} bytes before ${options.limit} files`,
      });
    const present = files.flatMap((file) =>
      file.blob === null ? [] : [{ blob: file.blob, link: file.mode === "120000" }],
    );
    const sizes = yield* readBlobs(
      repository,
      [...new Set(present.map(({ blob }) => blob))],
      false,
    );
    const links = [
      ...new Set(
        present
          .filter(({ blob, link }) => link && (sizes.get(blob)?.size ?? 0) <= LINK_TARGET_MAX_BYTES)
          .map(({ blob }) => blob),
      ),
    ];
    const targets = yield* readBlobs(repository, links, true);
    const answered: Array<TreeChange> = [];
    for (const file of files) {
      if (file.blob === null) {
        answered.push({ ...file, size: null, linkTarget: null });
        continue;
      }
      const size = sizes.get(file.blob)?.size;
      if (size === undefined)
        return yield* new TreeChangesError({
          reason: "malformed",
          message: `no size for blob ${file.blob}`,
        });
      if (file.mode !== "120000") {
        answered.push({ ...file, size, linkTarget: null });
        continue;
      }
      const content = targets.get(file.blob)?.content;
      const target = content === undefined ? null : textOf(content);
      if (target === null) {
        skipped.push({ path: file.path, reason: "link" });
        continue;
      }
      answered.push({ ...file, size, linkTarget: target });
    }
    // A link whose target is no text joins `skipped` here; the limit holds for it too.
    if (skipped.length > options.limit) {
      skipped.length = options.limit;
      truncated = true;
    }
    return { files: answered, skipped, truncated };
  }).pipe(
    Effect.timeoutOrElse({
      duration: Duration.millis(options.deadlineMs),
      orElse: () =>
        Effect.fail(
          new TreeChangesError({
            reason: "deadline",
            message: `the listing took longer than ${options.deadlineMs} ms`,
          }),
        ),
    }),
  );
