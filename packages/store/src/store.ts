import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";

import { Sha } from "@mend/domain";
import { RepositoryCloneUrl } from "@mend/domain/workbench";
import { type Config, Effect, Layer, Schema, type Scope } from "effect";
import * as Context from "effect/Context";

import {
  closeFd,
  closeFdQuietly,
  fstatFd,
  fstatFdBigint,
  lstatIfExists,
  openFd,
} from "./fs-async.ts";
import type { GitProgress } from "./git-progress.ts";
import { type CappedBytes, git, GitError } from "./git.ts";
import { type LandingCommitInput } from "./landing.ts";
import { storeRootConfig } from "./paths.ts";
import {
  RawReadError,
  type OpenRawFile,
  readRawDescriptor,
  revisionFingerprint,
} from "./raw-file.ts";

/** Where the store lives on disk. One root, one directory per project. */
export class StoreConfig extends Context.Service<
  StoreConfig,
  {
    readonly root: string;
  }
>()("@mend/store/StoreConfig") {
  /** `MEND_STORE_ROOT`, else `<mend home>/store`, read through the current `ConfigProvider`. */
  static readonly layer: Layer.Layer<StoreConfig, Config.ConfigError> = Layer.effect(
    StoreConfig,
    Effect.map(storeRootConfig, (root) => ({ root })),
  );
  static readonly layerFor = (root: string): Layer.Layer<StoreConfig> =>
    Layer.succeed(StoreConfig, { root });
}

/** Where an organization's reference clone lives, relative to the store root. */
export const referenceDirectory = (organizationId: string, referenceId: string): string =>
  path.join("_organizations", organizationId, "references", referenceId);

/** What Mend says of a shallow repository, at adoption and at a session's start. */
export const SHALLOW_REPOSITORY_REASON =
  "Mend doesn't support shallow repositories yet. Make the repository complete where it is hosted (`git fetch --unshallow`), then adopt it again.";

/** What Mend says of a repository with grafts, at adoption and at a session's start. */
export const GRAFTED_REPOSITORY_REASON =
  "Mend doesn't support repositories with grafts (`info/grafts`) yet. Remove the grafts, or convert them with `git replace --convert-graft-file`.";

/**
 * Whether the grafts file at `file` names any commit: a line that is neither blank nor `#`. One
 * that is absent or cannot be read names none here; git reading it fails on its own.
 */
const graftsNameCommits = (file: string): Promise<boolean> =>
  fs.promises.readFile(file, "utf8").then(
    (text) =>
      text.split("\n").some((line) => line.trim() !== "" && !line.trimStart().startsWith("#")),
    () => false,
  );

/**
 * Why Mend refuses the repository at `gitDir`, or null (owner, 2026-09-28; e2e8 (d)): SHA-256
 * objects, shallow history, or grafts. A SHA-256 session does not survive its capture and restore
 * end to end yet. A shallow one cannot be saved: the base pack Mend makes stops at the shallow
 * boundary, and the closure walk that verifies a capture (`CaptureGitVerifier`) reads the boundary
 * commits' parents, which nothing holds, so every save's git section fails and its final seal is
 * refused (verify proof run 9, 2026-10-10). The store is a full clone of its source, so a shallow
 * store means a shallow source: nothing fetched from it deepens the history. Grafts
 * (`info/grafts`, which a clone never copies, so only a store edited on the host has them) cut the
 * base pack the same way while git calls the repository complete (Astra review of mend#654).
 * Replace refs do not: `pack-objects` ignores them, and the pack holds the real closure. Such a
 * project is refused when it is adopted and when a session starts on it, rather than started and
 * left unable to save. Read through git itself (`rev-parse`, one run). The reason is the sentence
 * a person reads.
 */
export const unsupportedRepositoryReason = (
  gitDir: string,
): Effect.Effect<string | null, GitError> =>
  Effect.flatMap(
    git(
      ["rev-parse", "--show-object-format", "--is-shallow-repository", "--git-path", "info/grafts"],
      gitDir,
    ),
    (out) => {
      const [objectFormat = "", shallow = "", grafts = ""] = out.trim().split("\n");
      if (objectFormat !== "sha1") {
        return Effect.succeed(
          objectFormat === "sha256"
            ? "Mend doesn't support SHA-256 repositories yet."
            : `Mend doesn't support ${objectFormat} repositories yet.`,
        );
      }
      if (shallow.trim() === "true") return Effect.succeed(SHALLOW_REPOSITORY_REASON);
      if (grafts.trim() === "") return Effect.succeed(null);
      return Effect.promise(() =>
        graftsNameCommits(path.resolve(gitDir, grafts.trim())).then((named) =>
          named ? GRAFTED_REPOSITORY_REASON : null,
        ),
      );
    },
  );

/** `unsupportedRepositoryReason` as a refusal: a `GitError` whose `stderr` is the reason. */
export const refuseUnsupportedRepository = (gitDir: string): Effect.Effect<void, GitError> =>
  Effect.flatMap(unsupportedRepositoryReason(gitDir), (reason) =>
    reason === null
      ? Effect.void
      : Effect.fail(
          new GitError({
            args: ["mend", "repository-format"],
            cwd: gitDir,
            exitCode: null,
            stderr: reason,
          }),
        ),
  );

/** How far an adoption got: the clone, with git's own progress once it reports any, then checks. */
export type AdoptProgress =
  | { readonly _tag: "Cloning"; readonly git: GitProgress | null }
  | { readonly _tag: "Checking" };

export class AdoptError extends Schema.TaggedError<AdoptError>()("AdoptError", {
  directory: Schema.String,
  source: RepositoryCloneUrl,
  cause: GitError,
}) {}

/** Named to dodge the JS global `ReferenceError`; same shape as `AdoptError`. */
export class ReferenceCloneError extends Schema.TaggedError<ReferenceCloneError>()(
  "ReferenceCloneError",
  {
    name: Schema.String,
    source: Schema.String,
    cause: GitError,
  },
) {}

export interface ReferenceClone {
  /** Absolute path of the working clone: `<root>/_organizations/<org>/references/<id>`. */
  readonly path: string;
  readonly headSha: Sha;
}

export class CreateRepositoryError extends Schema.TaggedError<CreateRepositoryError>()(
  "CreateRepositoryError",
  {
    directory: Schema.String,
    message: Schema.String,
    cause: Schema.Defect(),
  },
) {}

/**
 * The file `createRepository` leaves in a project directory until `settleCreatedRepository`: a
 * repository still marked after a crash, or after a publication Mend could not confirm, is one no
 * project row may have claimed, and the API's startup sweep decides it.
 */
export const UNSETTLED_REPOSITORY_MARKER = ".mend-creating";

export interface UnsettledRepository {
  readonly storePath: string;
  /** When `createRepository` marked it, from the marker's mtime. */
  readonly markedAtMs: number;
}

export interface AdoptedRepo {
  /** Absolute path of the bare repo: `<root>/<name>/repo.git`. */
  readonly storePath: string;
  readonly defaultBranch: string;
  readonly headSha: Sha;
}

/** Landing's commit in the project store: no branch moves, the worktree does not either. */
export interface StoreLandingCommitInput extends LandingCommitInput {
  /**
   * The worktree whose `refs/mend/landed/<id>` keeps the landed head reachable for later
   * landings, probes and bundles. Null keeps nothing: a bundle's commit lives only in the bundle.
   */
  readonly keepFor: string | null;
}

/** A flat, sorted path list — the client nests it; `truncated` when the cap bit. */
export interface FileListing {
  readonly files: ReadonlyArray<string>;
  readonly truncated: boolean;
}

export interface SessionWorktree {
  /** Absolute path of the worktree directory. */
  readonly path: string;
  /** Directory name inside `<root>/<name>/worktrees/`. */
  readonly name: string;
  readonly branch: string;
  readonly baseSha: Sha;
  /** The base as resolved — the caller's ref, or the default branch when none was given. */
  readonly baseRef: string;
}

/** One branch the store can base a session on, as `listBranches` reports it. */
export interface StoreBranch {
  /** Short branch name (`main`, `yiannisp/refactor`). */
  readonly name: string;
  readonly sha: Sha;
  /** Committer date of the tip, ISO 8601. */
  readonly committedAt: string;
  readonly isDefault: boolean;
}

export interface BranchListingOptions {
  /** Include Mend's session branches when listing a workspace's local refs. */
  readonly includeSessionBranches?: boolean;
  /** Read local heads without origin's tracking refs overriding the workspace's commits. */
  readonly localOnly?: boolean;
}

export interface CheckpointSnapshot {
  readonly ref: string;
  readonly sha: Sha;
  /** Actual branch HEAD observed with this snapshot, separate from its hidden commit chain. */
  readonly gitHead?: Sha | undefined;
  /** Capture mode: the registered capture the snapshot came from (or was derived from). */
  readonly captureId?: string | undefined;
}

export interface ChangedFile {
  /** Actual filename, using the destination for a rename/copy and source for deletion. */
  readonly path: string;
  readonly additions: number;
  readonly deletions: number;
}

export type DiffFileStatus =
  | "added"
  | "modified"
  | "deleted"
  | "renamed"
  | "copied"
  | "type-changed"
  | "unmerged"
  | "unknown";

/** The start of one file's bytes: at most what was asked, and how large the file is. */
export interface FileRead {
  readonly bytes: Uint8Array;
  /** The whole file's size in bytes. */
  readonly size: number;
  /** Fewer bytes than the file holds were read. */
  readonly truncated: boolean;
  /** A NUL in the first 8000 bytes, as git decides it. */
  readonly binary: boolean;
}

/** What `grep` looks for: literal text unless `regex`, whole words when asked. */
export interface GrepQuery {
  readonly pattern: string;
  readonly caseSensitive: boolean;
  readonly wholeWord: boolean;
  readonly regex: boolean;
}

/** One line that matched. */
export interface GrepMatch {
  readonly path: string;
  /** From 1. */
  readonly line: number;
  readonly text: string;
}

export interface GrepResult {
  readonly matches: ReadonlyArray<GrepMatch>;
  /** More lines matched than were kept. */
  readonly truncated: boolean;
}

/**
 * A path inside a worktree as a client may name one: relative, without `..` or an empty segment,
 * and never into `.git`.
 */
export const isWorktreeRelativePath = (relative: string): boolean => {
  if (relative.length === 0 || relative.includes("\0") || path.isAbsolute(relative)) return false;
  const segments = relative.split("/");
  return segments.every(
    (segment) => segment.length > 0 && segment !== "." && segment !== ".." && segment !== ".git",
  );
};

export const binaryOf = (bytes: Uint8Array): boolean => bytes.subarray(0, 8000).includes(0);

/** How many links one read follows inside a worktree before it gives up. */
const CONTAINED_LINK_HOPS = 16;
const errorCode = (error: unknown): string | undefined =>
  error instanceof Error && "code" in error && typeof error.code === "string"
    ? error.code
    : undefined;
/** What a missing, swapped or refused entry answers: nothing to read, never an error. */
const GONE = new Set(["ENOENT", "ENOTDIR", "ELOOP", "EACCES", "EPERM", "ENXIO"]);

/**
 * The first of `/proc/self/fd/` and `/dev/fd/` through which `<base><fd>/.` is the directory `fd`
 * holds (same device and inode), so a path under it reaches that directory whatever its name is
 * now; null when neither does (no `/proc`; macOS's `/dev/fd` opens a descriptor, it does not walk
 * into one). The probe mend#615's contained writer uses.
 */
const descriptorDirectory = async (fd: number): Promise<string | null> => {
  const held = await fstatFd(fd);
  for (const base of ["/proc/self/fd/", "/dev/fd/"]) {
    try {
      const seen = await fs.promises.stat(`${base}${fd}/.`);
      if (seen.dev === held.dev && seen.ino === held.ino) return base;
    } catch {
      // Not here.
    }
  }
  return null;
};

/** Where no descriptor can be walked into, a read is refused rather than walked by its path. */
export const containmentUnavailable = (root: string): string =>
  `no /proc/self/fd or /dev/fd here to keep the read inside ${root}`;

/** A file opened inside a worktree, and the descriptor directory it was reached through. */
interface ContainedFile {
  readonly fd: number;
  readonly base: string;
}

/**
 * Opens `<root>/<relative>` for reading so that nothing outside `root` can be what is opened, even
 * while the worktree changes underneath (mend#602 review, 602-1 and 602-R2-1; the walk mend#615's
 * contained writer uses). Each directory is opened through no link (`O_NOFOLLOW`), the next one
 * through the last one's descriptor (`/proc/self/fd/<n>/…`, or `/dev/fd/<n>/…` where a probe shows
 * it walks), and the file through no link either. Never by its literal path: a directory renamed
 * and replaced by a link mid-walk is then not on the way. Where no descriptor directory walks, the
 * read is refused (an error), never walked by path. A link met on the way is read and the walk
 * starts again from `root` on its target, only while that target stays inside `root` and `.git` is
 * not on it. Null when there is nothing (left) to read there.
 */
export const openContained = async (
  root: string,
  relative: string,
): Promise<ContainedFile | null> => {
  const c = fs.constants;
  const enter = c.O_RDONLY | c.O_DIRECTORY | c.O_NOFOLLOW;
  let parts = relative.split("/");
  for (let hops = 0; hops <= CONTAINED_LINK_HOPS; hops++) {
    let dfd: number;
    try {
      dfd = await openFd(root, enter);
    } catch (error) {
      if (GONE.has(errorCode(error) ?? "")) return null;
      throw error;
    }
    const walked: Array<string> = [];
    let restart: Array<string> | null = null;
    try {
      const base = await descriptorDirectory(dfd);
      if (base === null) throw new Error(containmentUnavailable(root));
      for (const [index, part] of parts.entries()) {
        if (part === ".git") return null;
        const at = `${base}${dfd}/${part}`;
        const entry = await lstatIfExists(at);
        if (entry === undefined) return null;
        if (entry.isSymbolicLink()) {
          const target = await fs.promises.readlink(at);
          const joined = path.posix.isAbsolute(target)
            ? target.startsWith(`${root}/`)
              ? target.slice(root.length + 1)
              : null
            : path.posix.normalize(path.posix.join(...walked, target));
          if (joined === null || joined === ".." || joined.startsWith("../")) return null;
          restart = [...joined.split("/"), ...parts.slice(index + 1)].filter(
            (segment) => segment !== "" && segment !== ".",
          );
          break;
        }
        if (index === parts.length - 1) {
          // No link, and no waiting on a pipe: a file, or nothing.
          return { fd: await openFd(at, c.O_RDONLY | c.O_NOFOLLOW | c.O_NONBLOCK), base };
        }
        const next = await openFd(at, enter);
        await closeFd(dfd);
        dfd = next;
        walked.push(part);
      }
    } catch (error) {
      if (GONE.has(errorCode(error) ?? "")) return null;
      throw error;
    } finally {
      await closeFd(dfd);
    }
    if (restart === null || restart.length === 0) return null;
    parts = restart;
  }
  return null;
};

/**
 * Whether an opened file is inside `root` and outside `.git`, by where the descriptor itself is
 * (its link under the descriptor directory it was reached through), not by the path that named
 * it. A descriptor whose place cannot be read is not inside.
 */
export const descriptorInside = async (file: ContainedFile, root: string): Promise<boolean> => {
  let real: string;
  try {
    real = await fs.promises.readlink(`${file.base}${file.fd}`);
  } catch {
    return false;
  }
  return real.startsWith(`${root}${path.sep}`) && !real.split(path.sep).includes(".git");
};

const validRawPath = (value: string) =>
  isWorktreeRelativePath(value) && !value.includes("\\") && Buffer.byteLength(value) <= 4096;

export const openRawWorktreeFile = (
  worktreePath: string,
  relative: string,
  within: string,
): Effect.Effect<OpenRawFile, RawReadError, Scope.Scope> =>
  Effect.gen(function* () {
    const inside = (name: string) => within === "" || name.startsWith(`${within}/`);
    if (!validRawPath(relative) || (within !== "" && !validRawPath(within)) || !inside(relative)) {
      return yield* new RawReadError({ reason: "missing" });
    }
    const opened = yield* Effect.acquireRelease(
      Effect.tryPromise({
        try: async () => {
          const root = await fs.promises.realpath(worktreePath);
          return { root, file: await openContained(root, relative) };
        },
        catch: () => new RawReadError({ reason: "missing" }),
      }),
      ({ file }) => (file === null ? Effect.void : Effect.promise(() => closeFdQuietly(file.fd))),
    );
    const { file, root } = opened;
    if (file === null) return yield* new RawReadError({ reason: "missing" });
    const metadata = yield* Effect.tryPromise({
      try: async () => ({
        stat: await fstatFdBigint(file.fd),
        descriptorPath: await fs.promises.readlink(`${file.base}${file.fd}`),
      }),
      catch: () => new RawReadError({ reason: "missing" }),
    });
    const { stat, descriptorPath } = metadata;
    const canonicalPath = descriptorPath.slice(root.length + 1);
    if (
      !stat.isFile() ||
      !descriptorPath.startsWith(`${root}${path.sep}`) ||
      !validRawPath(canonicalPath) ||
      !inside(canonicalPath)
    ) {
      return yield* new RawReadError({ reason: "missing" });
    }
    if (stat.size > BigInt(Number.MAX_SAFE_INTEGER))
      return yield* new RawReadError({ reason: "too-large" });
    const size = Number(stat.size);
    const revision = revisionFingerprint({
      kind: "disk",
      fingerprint: `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`,
    });
    return {
      canonicalPath,
      size,
      revision,
      identity: createHash("sha256").update(`${stat.dev}:${stat.ino}`).digest("hex"),
      read: readRawDescriptor(file.fd, size),
    };
  });

/** How much of one matching line a search answers: enough to show it, never a whole blob. */
export const GREP_LINE_LIMIT = 2_000;
/** How much of git's output one search reads before it stops git. */
export const GREP_OUTPUT_BYTES = 4 * 1024 * 1024;
/** How long one search may run before git is stopped and what it found answers. */
export const GREP_DEADLINE_MS = 10_000;

/**
 * `git grep -n -z` output (`path\0line\0text`, paths prefixed by `rev:` for a tree) as matches, at
 * most `limit`, each line's text cut at `GREP_LINE_LIMIT`. Output git was stopped in (`cut`) ends
 * in a part record: kept when its path and line came through, its text cut; else dropped. Stopped
 * output, or more matches than `limit`, says `truncated`; a line cut to its limit does not.
 */
export const parseGrep = (
  out: string,
  rev: string | null,
  limit: number,
  cut = false,
): GrepResult => {
  const matches: Array<GrepMatch> = [];
  let truncated = cut;
  const records = out.split("\n");
  for (const [index, record] of records.entries()) {
    if (record.length === 0) continue;
    const fields = record.split("\0");
    if (cut && index === records.length - 1 && fields.length < 3) break;
    const [rawPath = "", line = "", ...rest] = fields;
    if (matches.length >= limit) {
      truncated = true;
      break;
    }
    const prefix = rev === null ? "" : `${rev}:`;
    const text = rest.join("\0");
    matches.push({
      path: rawPath.startsWith(prefix) ? rawPath.slice(prefix.length) : rawPath,
      line: Number.parseInt(line, 10),
      text: text.length > GREP_LINE_LIMIT ? text.slice(0, GREP_LINE_LIMIT) : text,
    });
  }
  return { matches, truncated };
};

/** Git facts for one file in an immutable commit range. */
/**
 * How a range is rendered (`Store.diffRange`). `paths` keeps only those files (literal paths; a
 * rename's both sides); `maxBytes` stops at that many bytes and keeps only the files rendered whole,
 * so a caller compares the files it got with those it asked for.
 */
export interface DiffRangeOptions {
  readonly ignoreWhitespace?: boolean;
  readonly contextLines?: number;
  readonly paths?: ReadonlyArray<string>;
  readonly maxBytes?: number;
}

/** A bounded listing of a range's files: what git listed within the budget. */
export interface DiffFileFactsOptions {
  readonly ignoreWhitespace?: boolean;
  /** Only these paths, taken literally: git lists nothing else. */
  readonly paths?: ReadonlyArray<string>;
  /** How much of each of git's two listings is read; past it the listing is cut. */
  readonly maxBytes: number;
  /** Past this, git is stopped and what it listed answers, cut. */
  readonly deadlineMs?: number;
  /**
   * With `deadlineMs`: a listing the deadline cuts answers at least this many of the range's
   * first files, as many as it has within the deadline. Git prints a range's files only once it
   * has walked the whole range, so a deadline that stops it mid-walk leaves nothing listed: the
   * first files are found beside it, one directory at a time, and listed by path within the same
   * deadline. A rename whose other side lies past those files is the addition or deletion it is
   * in tree order: pairing it takes the walk the deadline cut.
   */
  readonly minFiles?: number;
}

export interface DiffFileFactsListing {
  /** The range's first files, in git's order: all of them unless `cut`. */
  readonly facts: ReadonlyArray<DiffFileFact>;
  /** Git listed more than the budget or the deadline let through. */
  readonly cut: boolean;
}

export interface DiffFileFact {
  readonly oldPath: string | null;
  readonly newPath: string | null;
  readonly status: DiffFileStatus;
  readonly additions: number;
  readonly deletions: number;
  readonly binary: boolean;
}

interface NumstatEntry {
  /** Actual destination name from -z, or the source name for a deletion. */
  readonly path: string;
  readonly additions: number;
  readonly deletions: number;
  readonly binary: boolean;
}

const statusOf = (token: string): DiffFileStatus => {
  switch (token[0]) {
    case "A":
      return "added";
    case "M":
      return "modified";
    case "D":
      return "deleted";
    case "R":
      return "renamed";
    case "C":
      return "copied";
    case "T":
      return "type-changed";
    case "U":
      return "unmerged";
    default:
      return "unknown";
  }
};

export const parseNumstat = (raw: string): ReadonlyArray<NumstatEntry> => {
  const entries: Array<NumstatEntry> = [];
  let cursor = 0;
  while (cursor < raw.length) {
    const firstTab = raw.indexOf("\t", cursor);
    const secondTab = raw.indexOf("\t", firstTab + 1);
    if (firstTab < 0 || secondTab < 0) break;
    const added = raw.slice(cursor, firstTab);
    const deleted = raw.slice(firstTab + 1, secondTab);
    cursor = secondTab + 1;
    let file: string;
    if (raw[cursor] === "\0") {
      // Renames/copies use an empty path field, then old\0new\0, never display braces.
      const oldEnd = raw.indexOf("\0", cursor + 1);
      const newEnd = oldEnd < 0 ? -1 : raw.indexOf("\0", oldEnd + 1);
      if (newEnd < 0) break;
      file = raw.slice(oldEnd + 1, newEnd);
      cursor = newEnd + 1;
    } else {
      const terminator = raw.indexOf("\0", cursor);
      if (terminator < 0) break;
      file = raw.slice(cursor, terminator);
      cursor = terminator + 1;
    }
    entries.push({
      path: file,
      additions: added === "-" ? 0 : Number(added),
      deletions: deleted === "-" ? 0 : Number(deleted),
      binary: added === "-" || deleted === "-",
    });
  }
  return entries;
};

export const parseNameStatus = (
  raw: string,
  numstat: ReadonlyArray<NumstatEntry>,
): ReadonlyArray<DiffFileFact> => {
  const tokens = raw.split("\0");
  const files: Array<DiffFileFact> = [];
  let cursor = 0;
  while (cursor < tokens.length && tokens[cursor] !== "") {
    const statusToken = tokens[cursor++] ?? "";
    const status = statusOf(statusToken);
    const firstPath = tokens[cursor++] ?? "";
    const hasTwoPaths = status === "renamed" || status === "copied";
    const secondPath = hasTwoPaths ? (tokens[cursor++] ?? "") : firstPath;
    const counts = numstat[files.length] ?? { additions: 0, deletions: 0, binary: false };
    files.push({
      oldPath: status === "added" ? null : firstPath,
      newPath: status === "deleted" ? null : secondPath,
      status,
      additions: counts.additions,
      deletions: counts.deletions,
      binary: counts.binary,
    });
  }
  return files;
};

/** A `--name-status -z` record: what happened to a file, and its paths. */
interface NameStatusRecord {
  readonly status: DiffFileStatus;
  readonly oldPath: string | null;
  readonly newPath: string | null;
}

/**
 * `--name-status -z` records whose every part git ended with a NUL: output cut short (a byte cap,
 * a deadline) loses its half record, never reads one as whole.
 */
export const nameStatusRecords = (raw: string): ReadonlyArray<NameStatusRecord> => {
  const tokens = raw.split("\0");
  // Every token but the last was ended by a NUL.
  const ended = tokens.length - 1;
  const records: Array<NameStatusRecord> = [];
  let cursor = 0;
  while (cursor < ended && tokens[cursor] !== "") {
    const status = statusOf(tokens[cursor] ?? "");
    const twoPaths = status === "renamed" || status === "copied";
    const width = twoPaths ? 3 : 2;
    if (cursor + width > ended) break;
    const first = tokens[cursor + 1] ?? "";
    const second = twoPaths ? (tokens[cursor + 2] ?? "") : first;
    records.push({
      status,
      oldPath: status === "added" ? null : first,
      newPath: status === "deleted" ? null : second,
    });
    cursor += width;
  }
  return records;
};

/** A `--numstat -z` record: a file's counts, under its new path (a deleted file's old one). */
interface NumstatRecord extends NumstatEntry {
  readonly path: string;
}

/** `--numstat -z` records git ended, as `nameStatusRecords` takes them. */
export const numstatRecords = (raw: string): ReadonlyArray<NumstatRecord> => {
  const records: Array<NumstatRecord> = [];
  let cursor = 0;
  while (cursor < raw.length) {
    const firstTab = raw.indexOf("\t", cursor);
    const secondTab = firstTab < 0 ? -1 : raw.indexOf("\t", firstTab + 1);
    if (secondTab < 0) break;
    const added = raw.slice(cursor, firstTab);
    const deleted = raw.slice(firstTab + 1, secondTab);
    let next = secondTab + 1;
    let at: string;
    if (raw[next] === "\0") {
      // A rename or copy: `\0old\0new\0`.
      const oldEnd = raw.indexOf("\0", next + 1);
      const newEnd = oldEnd < 0 ? -1 : raw.indexOf("\0", oldEnd + 1);
      if (newEnd < 0) break;
      at = raw.slice(oldEnd + 1, newEnd);
      next = newEnd + 1;
    } else {
      const end = raw.indexOf("\0", next);
      if (end < 0) break;
      at = raw.slice(next, end);
      next = end + 1;
    }
    records.push({
      path: at,
      additions: added === "-" ? 0 : Number(added),
      deletions: deleted === "-" ? 0 : Number(deleted),
      binary: added === "-" || deleted === "-",
    });
    cursor = next;
  }
  return records;
};

/** One entry of a directory as it stands on each side of a range: a tree, a file, or absent. */
interface TreeLevelEntry {
  /** The name as git wrote it: bytes, since a name need not be UTF-8. */
  readonly name: Buffer;
  readonly oldTree: string | null;
  readonly newTree: string | null;
  /** The entry is a file (a blob, a symlink or a gitlink) on at least one side. */
  readonly file: boolean;
}

const TREE_MODE = "040000";
const ABSENT_MODE = "000000";

/** The NUL-ended fields of git's `-z` output; a field the output ends without (cut short) is dropped. */
const nulFields = (raw: Buffer): ReadonlyArray<Buffer> => {
  const fields: Array<Buffer> = [];
  let start = 0;
  for (let end = raw.indexOf(0, start); end >= 0; end = raw.indexOf(0, start)) {
    fields.push(raw.subarray(start, end));
    start = end + 1;
  }
  return fields;
};

/**
 * `diff-tree --raw -z` records of one directory compared across a range, without recursing:
 * `:<old mode> <new mode> <old sha> <new sha> <status>\0<name>\0`.
 */
const rawDiffEntries = (raw: Buffer): ReadonlyArray<TreeLevelEntry> => {
  const fields = nulFields(raw);
  const entries: Array<TreeLevelEntry> = [];
  for (let cursor = 0; cursor + 1 < fields.length; cursor += 2) {
    const [oldMode, newMode, oldSha, newSha] = (fields[cursor] ?? Buffer.alloc(0))
      .toString("latin1")
      .slice(1)
      .split(" ");
    if (oldMode === undefined || newMode === undefined || newSha === undefined) break;
    if (oldSha === undefined) break;
    entries.push({
      name: fields[cursor + 1] ?? Buffer.alloc(0),
      oldTree: oldMode === TREE_MODE ? oldSha : null,
      newTree: newMode === TREE_MODE ? newSha : null,
      file:
        (oldMode !== TREE_MODE && oldMode !== ABSENT_MODE) ||
        (newMode !== TREE_MODE && newMode !== ABSENT_MODE),
    });
  }
  return entries;
};

/**
 * `ls-tree -z` records of one directory that is on one side of a range only, so every entry is
 * added (`side: "new"`) or deleted: `<mode> <type> <sha>\t<name>\0`.
 */
const lsTreeEntries = (raw: Buffer, side: "old" | "new"): ReadonlyArray<TreeLevelEntry> => {
  const entries: Array<TreeLevelEntry> = [];
  for (const field of nulFields(raw)) {
    const tab = field.indexOf(9);
    if (tab < 0) break;
    const [mode, , sha] = field.subarray(0, tab).toString("latin1").split(" ");
    if (mode === undefined || sha === undefined) break;
    const tree = mode === TREE_MODE ? sha : null;
    entries.push({
      name: field.subarray(tab + 1),
      oldTree: side === "old" ? tree : null,
      newTree: side === "new" ? tree : null,
      file: tree === null,
    });
  }
  return entries;
};

/** A git run under the budget left to the operation that asks for it. */
export type CappedRun = (args: ReadonlyArray<string>) => Effect.Effect<CappedBytes, GitError>;

/** One pathspec of a floor: a file, or a directory the walk took whole (every file below it). */
export interface SelectedPath {
  readonly path: Buffer;
  readonly whole: boolean;
}

/**
 * The first files of a range, as pathspecs: `complete` when they cover all of its files, `cut`
 * when a directory read was cut short (past the budget, or the bytes), so no wider walk helps.
 */
export interface Selection {
  readonly items: ReadonlyArray<SelectedPath>;
  readonly complete: boolean;
  readonly cut: boolean;
}

const SLASH = Buffer.from("/");

/**
 * The first `limit` files of the range `a..b`, in git's order (a directory's entries by name,
 * each directory's files before the next entry), found one directory at a time: a directory on
 * both sides is compared without recursing (`diff-tree`), one on a single side is read
 * (`ls-tree`). Each read is one directory, so the first files cost their depth in reads however
 * wide the range is. A directory the walk took whole is selected as one pathspec, so a wide floor
 * stays a short command line; the files of the directory it stopped in are selected one by one.
 * A directory read cut short (past the budget, or the bytes) leaves the selection incomplete.
 * Renames are not paired: a moved file is its old path and its new one.
 */
export const firstChangedPaths = (
  a: string,
  b: string,
  limit: number,
  run: CappedRun,
): Effect.Effect<Selection, GitError> =>
  Effect.gen(function* () {
    const items: Array<SelectedPath> = [];
    let files = 0;
    let complete = true;
    let cut = false;
    const read = (oldTree: string | null, newTree: string | null) =>
      Effect.gen(function* () {
        if (oldTree === null && newTree === null) return [];
        const listed = yield* run(
          oldTree !== null && newTree !== null
            ? ["diff-tree", "--raw", "-z", "--no-renames", oldTree, newTree]
            : ["ls-tree", "-z", newTree ?? oldTree ?? ""],
        );
        if (listed.cut) {
          complete = false;
          cut = true;
        }
        return oldTree !== null && newTree !== null
          ? rawDiffEntries(listed.stdout)
          : lsTreeEntries(listed.stdout, newTree !== null ? "new" : "old");
      });
    /** Walks one directory; true when every entry below it was taken. */
    const level = (
      prefix: Buffer,
      oldTree: string | null,
      newTree: string | null,
    ): Effect.Effect<boolean, GitError> =>
      Effect.gen(function* () {
        const entries = yield* read(oldTree, newTree);
        for (const entry of entries) {
          if (files >= limit) {
            complete = false;
            return false;
          }
          const at = Buffer.concat([prefix, entry.name]);
          // Git orders a file before a directory of the same name, whichever side has which.
          if (entry.file) {
            items.push({ path: at, whole: false });
            files += 1;
          }
          if (entry.oldTree !== null || entry.newTree !== null) {
            const mark = items.length;
            const whole = yield* level(Buffer.concat([at, SLASH]), entry.oldTree, entry.newTree);
            if (!whole) return false;
            items.splice(mark, items.length - mark, { path: at, whole: true });
          }
        }
        return complete;
      });
    yield* level(Buffer.alloc(0), a, b);
    return { items, complete, cut };
  });

/** What a floor's pathspecs may add up to: well inside every platform's argument limit. */
export const SELECTION_BYTES = 256 * 1024;

/** A valid UTF-8 character at `at`, as its byte length, or 0 where the bytes are not one. */
const utf8Length = (bytes: Buffer, at: number): number => {
  const lead = bytes[at] ?? 0;
  const length =
    lead < 0x80 ? 1 : lead < 0xc2 ? 0 : lead < 0xe0 ? 2 : lead < 0xf0 ? 3 : lead < 0xf5 ? 4 : 0;
  if (length === 0 || at + length > bytes.length) return 0;
  const sequence = bytes.subarray(at, at + length);
  return Buffer.from(sequence.toString("utf8"), "utf8").equals(sequence) ? length : 0;
};

const GLOB_META = new Set(["\\", "*", "?", "[", "]"]);

/**
 * `path` as pathspecs git takes literally. A name of valid UTF-8 is `:(literal)` itself. A
 * name with other bytes cannot be an argument (a string carries only UTF-8), so it is a
 * `:(glob)` with `?` for each such byte (wildmatch matches bytes), its wildcards escaped; the
 * listing is then filtered to the names selected, in case the glob matched a sibling too.
 * A directory taken whole matches as its own name and as everything below it.
 */
export const pathspecsOf = ({ path: name, whole }: SelectedPath): ReadonlyArray<string> => {
  const text = name.toString("utf8");
  if (Buffer.from(text, "utf8").equals(name)) {
    return [`:(literal)${text}`];
  }
  let glob = "";
  for (let at = 0; at < name.length; ) {
    const length = utf8Length(name, at);
    if (length === 0) {
      glob += "?";
      at += 1;
      continue;
    }
    const character = name.subarray(at, at + length).toString("utf8");
    glob += GLOB_META.has(character) ? `\\${character}` : character;
    at += length;
  }
  return whole ? [`:(glob)${glob}`, `:(glob)${glob}/**`] : [`:(glob)${glob}`];
};

/** The paths of each `--name-status -z` record, as git wrote them: bytes, for an exact match. */
export const rawNameStatusPaths = (
  raw: Buffer,
): ReadonlyArray<{ readonly oldPath: Buffer | null; readonly newPath: Buffer | null }> => {
  const fields = nulFields(raw);
  const records: Array<{ oldPath: Buffer | null; newPath: Buffer | null }> = [];
  let cursor = 0;
  while (cursor < fields.length && (fields[cursor]?.length ?? 0) > 0) {
    const status = statusOf(fields[cursor]?.toString("latin1") ?? "");
    const width = status === "renamed" || status === "copied" ? 3 : 2;
    if (cursor + width > fields.length) break;
    const first = fields[cursor + 1] ?? Buffer.alloc(0);
    const second = width === 3 ? (fields[cursor + 2] ?? Buffer.alloc(0)) : first;
    records.push({
      oldPath: status === "added" ? null : first,
      newPath: status === "deleted" ? null : second,
    });
    cursor += width;
  }
  return records;
};

/** Whether a listed path, as git wrote it, is one the selection asked for: the same bytes. */
export const selectedBy =
  (items: ReadonlyArray<SelectedPath>) =>
  (listed: Buffer | null): boolean =>
    listed !== null &&
    items.some(
      ({ path: name, whole }) =>
        listed.equals(name) ||
        (whole &&
          listed.length > name.length &&
          listed.subarray(0, name.length).equals(name) &&
          listed[name.length] === SLASH[0]),
    );

export const sha = (value: string) => Sha.make(value);

const commitOf = (storePath: string, ref: string) =>
  git(["rev-parse", `${ref}^{commit}`], storePath);

export const knownBaseSha = (storePath: string, baseRef: string) =>
  commitOf(storePath, `refs/remotes/origin/${baseRef}`).pipe(
    Effect.catch(() => commitOf(storePath, baseRef)),
  );

/**
 * Every session branch Mend makes (`mend/<name>`, `mend/wt/<id>`, `mend/session/<id>`), and the
 * name a landing pushes one under on origin (docs/adr/0007-landing.md).
 */
export const SESSION_BRANCHES = "refs/heads/mend/*";

/** A short branch name that is one of Mend's session branches, or a landed one. */
export const isSessionBranch = (name: string): boolean => name.startsWith("mend/");

/**
 * Make one tree group-writable with setgid directories — the filesystem half of
 * `core.sharedRepository=group`. Entries another uid owns are skipped silently: chmod is the
 * owner's privilege, and the policy exists precisely so future writes stop needing this.
 */
export const shareTree = async (root: string): Promise<void> => {
  const stack: Array<string> = [root];
  while (stack.length > 0) {
    const dir = stack.pop();
    if (dir === undefined) break;
    try {
      await fs.promises.chmod(dir, ((await fs.promises.stat(dir)).mode & 0o7777) | 0o2070);
    } catch {
      continue;
    }
    for (const entry of await fs.promises.readdir(dir, { withFileTypes: true })) {
      const target = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        stack.push(target);
      } else if (entry.isFile()) {
        try {
          await fs.promises.chmod(target, ((await fs.promises.stat(target)).mode & 0o7777) | 0o060);
        } catch {
          // Another uid's file — covered by the policy from here on.
        }
      }
    }
  }
};

/** Untracked paths — invisible to `git diff <base>` but part of the change. */
export const untrackedIn = (worktreePath: string) =>
  git(["ls-files", "--others", "--exclude-standard", "-z"], worktreePath).pipe(
    Effect.map((out) => out.split("\0").filter((name) => name !== "")),
  );

export const capListing = (
  paths: ReadonlyArray<string>,
  limit: number,
  after?: string,
): FileListing => {
  const sorted = paths
    .filter((entry) => entry !== "" && (after === undefined || entry > after))
    .toSorted();
  return { files: sorted.slice(0, limit), truncated: sorted.length > limit };
};

/** File system lookups a disk measurement keeps in flight at once. */
export const DISK_WALK_IN_FLIGHT = 64;

/** Only a lookup that answers ENOENT proves a path is gone: a refused one says nothing. */
export const confirmedAbsent = (target: string): Promise<boolean> =>
  fs.promises.lstat(target).then(
    () => false,
    (error: unknown) => error instanceof Error && "code" in error && error.code === "ENOENT",
  );

export const rmBestEffort = async (
  target: string,
): Promise<{ readonly leftover: string | null }> => {
  try {
    await fs.promises.rm(target, { recursive: true, force: true });
  } catch {
    // EACCES on container-uid files — what survives is reported by the caller.
  }
  return { leftover: (await confirmedAbsent(target)) ? null : target };
};

/** Where a named worktree lives relative to its project's bare repo. */
export const worktreePathOf = (storePath: string, name: string) =>
  path.join(worktreesRootOf(storePath), name);

/**
 * The project's worktrees directory — the ROOT a standby workspace mounts (ADR-0001): every
 * worktree of the project sits directly under it, and the workspace binds one at claim.
 */
export const worktreesRootOf = (storePath: string) =>
  path.join(path.dirname(storePath), "worktrees");

/**
 * Where a session's harvested harness state lives (plan: the session store).
 * Holds the raw native state tarball, the primary transcript, and the
 * manifest — written automatically at settle, read automatically at relaunch.
 */
export const sessionStatePathOf = (storePath: string, sessionId: string) =>
  path.join(path.dirname(storePath), "sessions", sessionId);

/**
 * Where ONE agent process's harvested harness state lives — harness state is per agent
 * process, not per session (a session holds several over its life). Older sessions kept it at
 * the session root; readers fall back there.
 */
export const processStatePathOf = (storePath: string, sessionId: string, processId: string) =>
  path.join(sessionStatePathOf(storePath, sessionId), "processes", processId);

/**
 * Where a session's LIVE harness home lives: the durable backing directory mounted read-write
 * into every workspace of the session, holding the harness state dirs (`.claude`, `.codex`, …)
 * that the workspace symlinks into `$HOME` at boot. State written here survives any workspace
 * death — harvest-at-settle reads it, and a relaunch after a crash resumes from it. It is also
 * the server-side seam for managing what a harness sees in `$HOME` (skills, settings) without
 * a workspace exec.
 */
export const harnessHomePathOf = (storePath: string, sessionId: string) =>
  path.join(sessionStatePathOf(storePath, sessionId), "harness-home");

/** One regular blob returned by `Store.listSubtreeBlobs`. */
export interface SubtreeBlobEntry {
  readonly path: string;
  readonly size: number;
}

/**
 * Parse NUL-separated `git ls-tree -r -l -z` output, keeping regular blobs (`100644` / `100755`)
 * up to `limit` and dropping symlinks (`120000`) and submodules (`160000`).
 */
export const parseSubtreeBlobListing = (
  out: string,
  limit: number,
): ReadonlyArray<SubtreeBlobEntry> => {
  if (limit <= 0 || out === "") return [];
  const entries: Array<SubtreeBlobEntry> = [];
  for (const record of out.split("\0")) {
    if (record === "") continue;
    const tab = record.indexOf("\t");
    if (tab === -1) continue;
    const [mode, type, , sizeText] = record.slice(0, tab).trim().split(/\s+/);
    if ((mode !== "100644" && mode !== "100755") || type !== "blob") continue;
    const size = Number(sizeText);
    if (!Number.isSafeInteger(size) || size < 0) continue;
    entries.push({ path: record.slice(tab + 1), size });
    if (entries.length >= limit) break;
  }
  return entries;
};
