import { createHash } from "node:crypto";

import {
  type AgentMemoryImportMerge,
  CODEX_MEMORY_DATABASE,
  containsLines,
  joinFrontmatter,
  lostLines,
  mergeFrontmatterLines,
  piProfileFileBytes,
  splitFrontmatter,
  unionLines,
} from "@mend/domain/workbench";
import { Effect } from "effect";

import type { DigestedFile, MemoryFile } from "./agent-memory/internal.ts";

/** A stored memory file, as the read-back rules see it. */
export interface StoredMemoryFile extends MemoryFile {
  readonly digest: string;
  readonly updatedBySession: string | null;
}

/** The SHA-256 of a file's bytes: what the session's delivery program records for it on disk. */
export const agentMemoryDigest = (file: Pick<MemoryFile, "encoding" | "contents">): string =>
  createHash("sha256")
    .update(piProfileFileBytes(file) ?? new Uint8Array())
    .digest("hex");

/** One thing a read-back does to the store. */
export type ReadBackStep =
  | {
      readonly kind: "save";
      readonly file: MemoryFile;
      readonly replacing: StoredMemoryFile | null;
    }
  | {
      readonly kind: "merge";
      readonly file: MemoryFile;
      readonly stored: StoredMemoryFile;
      /** The delivered version's digest, or null for a file the session made itself. */
      readonly base: string | null;
    }
  | { readonly kind: "delete"; readonly stored: StoredMemoryFile };

/**
 * What a session's memory, read back when its agent ended, does to the store (docs/adr/0009,
 * decision 3). `delivered` is what the session received (path to digest); a file the session did
 * not change since is not saved again, so another session's later save of it stands.
 *
 * - A file the session added or changed is saved when the store has not changed it since delivery,
 *   or changed it only through this session's own earlier read-back.
 * - When both changed it, text is merged; anything else takes the session's, and the stored one is
 *   kept as a version.
 * - A delivered file the session deleted is deleted, unless the store changed it meanwhile.
 */
export const planAgentMemoryReadBack = (input: {
  readonly delivered: Readonly<Record<string, string>>;
  readonly session: ReadonlyArray<MemoryFile & { readonly digest: string }>;
  readonly stored: ReadonlyMap<string, StoredMemoryFile>;
  readonly sessionId: string;
}): ReadonlyArray<ReadBackStep> => {
  const steps: Array<ReadBackStep> = [];
  const has = (path: string) => Object.hasOwn(input.delivered, path);
  for (const file of input.session) {
    const base = has(file.path) ? (input.delivered[file.path] ?? null) : null;
    if (base === file.digest) continue;
    const stored = input.stored.get(file.path) ?? null;
    const bare = { path: file.path, encoding: file.encoding, contents: file.contents };
    if (stored === null) {
      steps.push({ kind: "save", file: bare, replacing: null });
      continue;
    }
    if (stored.digest === file.digest) continue;
    if (stored.digest === base || stored.updatedBySession === input.sessionId) {
      steps.push({ kind: "save", file: bare, replacing: stored });
      continue;
    }
    steps.push(
      file.encoding === "utf8" && stored.encoding === "utf8"
        ? { kind: "merge", file: bare, stored, base }
        : { kind: "save", file: bare, replacing: stored },
    );
  }
  const read = new Set(input.session.map((file) => file.path));
  for (const [path, digest] of Object.entries(input.delivered)) {
    if (read.has(path)) continue;
    const stored = input.stored.get(path);
    if (stored !== undefined && stored.digest === digest) steps.push({ kind: "delete", stored });
  }
  return steps;
};

/** What one read-back did, path by path. */
export interface AgentMemoryReadBack {
  readonly saved: ReadonlyArray<string>;
  readonly merged: ReadonlyArray<string>;
  readonly deleted: ReadonlyArray<string>;
  /** Files the session holds that Mend does not store: outside the limits. */
  readonly skipped: ReadonlyArray<string>;
}

/** What `mend memory import` last imported from one checkout on one machine, for one file. */
export interface AgentMemoryImportBase {
  readonly path: string;
  readonly digest: string;
  /** A text file's contents; null for a binary one. */
  readonly contents: string | null;
}

/** One thing an import does to the store (docs/adr/0009, decision 4). */
export type ImportStep =
  | { readonly kind: "add"; readonly file: DigestedFile }
  | { readonly kind: "unchanged"; readonly file: DigestedFile }
  | { readonly kind: "update"; readonly file: DigestedFile; readonly replacing: StoredMemoryFile }
  | { readonly kind: "keepStored"; readonly file: DigestedFile }
  | { readonly kind: "removedInMend"; readonly file: DigestedFile }
  | {
      readonly kind: "merge";
      readonly file: DigestedFile;
      readonly stored: StoredMemoryFile;
      /** What this machine sent last time, when it was text; null for no shared version. */
      readonly base: string | null;
    }
  | {
      readonly kind: "mergeDatabase";
      readonly file: DigestedFile;
      readonly stored: StoredMemoryFile;
    }
  | { readonly kind: "conflict"; readonly file: DigestedFile; readonly stored: StoredMemoryFile };

/**
 * What files from a person's machine do to the store (docs/adr/0009, decision 4). `bases` is what
 * Mend last imported from the same checkout on the same machine; empty the first time, or from a
 * CLI that does not say where it runs. Nothing either side wrote is dropped:
 *
 * - A file Mend does not have is added, unless Mend removed it since the last import and this
 *   machine has not changed it since: then it is not added again.
 * - A file one side changed since the last import takes that side's.
 * - A file both changed, or any differing file with no last import, is merged: text keeping both
 *   sides' lines (three-way against the last import when there is one), Codex's summary database
 *   by conversation. Anything else is a conflict: Mend's stays.
 *
 * A file Mend has and this machine no longer sends is left in Mend.
 */
export const planAgentMemoryImport = (input: {
  readonly files: ReadonlyArray<DigestedFile>;
  readonly stored: ReadonlyMap<string, StoredMemoryFile>;
  readonly bases: ReadonlyMap<string, AgentMemoryImportBase>;
}): ReadonlyArray<ImportStep> =>
  input.files.map((file): ImportStep => {
    const stored = input.stored.get(file.path);
    const base = input.bases.get(file.path);
    if (stored === undefined) {
      return base?.digest === file.digest ? { kind: "removedInMend", file } : { kind: "add", file };
    }
    if (stored.digest === file.digest) return { kind: "unchanged", file };
    if (base?.digest === file.digest) return { kind: "keepStored", file };
    if (base?.digest === stored.digest) return { kind: "update", file, replacing: stored };
    if (file.encoding === "utf8" && stored.encoding === "utf8") {
      return { kind: "merge", file, stored, base: base?.contents ?? null };
    }
    if (file.path === CODEX_MEMORY_DATABASE && file.encoding === stored.encoding) {
      return { kind: "mergeDatabase", file, stored };
    }
    return { kind: "conflict", file, stored };
  });

/** What an import did, or would do (`AgentMemoryImported` on the wire). */
export interface AgentMemoryImportReport {
  readonly added: ReadonlyArray<string>;
  readonly unchanged: ReadonlyArray<string>;
  readonly updated: ReadonlyArray<string>;
  readonly merged: ReadonlyArray<{
    readonly path: string;
    readonly against: AgentMemoryImportMerge["against"];
    readonly missingLines: number;
    readonly storeMissingLines: number;
  }>;
  readonly keptStored: ReadonlyArray<string>;
  readonly removedInMend: ReadonlyArray<string>;
  readonly conflicting: ReadonlyArray<string>;
  readonly skipped: ReadonlyArray<string>;
}

/** Merges three versions of a text file; the session engine supplies it (`git merge-file`). */
export type MergeText = (input: {
  readonly base: string;
  readonly ours: string;
  readonly theirs: string;
}) => Effect.Effect<string>;

/**
 * Merges two of Codex's summary databases, each conversation's newer summary from either; the
 * server supplies it (SQLite). Null when the two cannot be merged (another schema, not a database).
 */
export type MergeDatabase = (input: {
  readonly ours: Uint8Array;
  readonly theirs: Uint8Array;
}) => Effect.Effect<Uint8Array | null>;

/**
 * Whether Codex's summary database `current` holds every summary `version` holds, at the same
 * revision or a newer one; the server supplies it (SQLite). False when either does not open.
 */
export type HoldsDatabase = (input: {
  readonly current: Uint8Array;
  readonly version: Uint8Array;
}) => Effect.Effect<boolean>;

/**
 * Whether `version`, kept beside `current` (the file the store holds after this step, null when
 * the path is deleted), is the only copy of something: a line `current` lacks or has fewer times,
 * or for a binary file any content (`holdsDatabase` for Codex's summary database, else the same
 * bytes). Such a version is pinned, and the cap never takes it.
 */
export const isSoleCopy = (
  version: MemoryFile,
  current: MemoryFile | null,
  holdsDatabase: HoldsDatabase,
): Effect.Effect<boolean> => {
  if (current === null) return Effect.succeed(true);
  if (version.encoding === "utf8" && current.encoding === "utf8") {
    return Effect.succeed(!containsLines(current.contents, version.contents));
  }
  if (version.encoding === current.encoding && version.contents === current.contents) {
    return Effect.succeed(false);
  }
  if (version.path === CODEX_MEMORY_DATABASE && version.encoding === current.encoding) {
    return holdsDatabase({
      current: piProfileFileBytes(current) ?? new Uint8Array(),
      version: piProfileFileBytes(version) ?? new Uint8Array(),
    }).pipe(Effect.map((holds) => !holds));
  }
  return Effect.succeed(true);
};

/**
 * What merging two versions of a memory file gave:
 * - `merged`: the contents, and the lines of each side they do not hold (`lostLines`, against the
 *   other side and the base); the caller keeps a side that lost lines whole, pinned, and says so;
 * - `unmergeable`: frontmatter outside the subset merged by key that differs, or files too
 *   different to align with no shared version. The caller keeps both whole.
 */
export type AgentMemoryTextMerge =
  | {
      readonly kind: "merged";
      readonly contents: string;
      readonly lostOurs: ReadonlyArray<string>;
      readonly lostTheirs: ReadonlyArray<string>;
    }
  | { readonly kind: "unmergeable" };

/** Text with LF line endings: how a merge compares lines. */
const lf = (text: string) => text.replaceAll("\r\n", "\n");

/**
 * Two versions of a memory file merged keeping both sides' lines (docs/adr/0009): three-way with
 * `merge` against `base`, else `unionLines`. Frontmatter on both sides is merged key by key, so a
 * union never writes a key twice; a key both set differently keeps `ours` and notes `theirs` as a
 * comment (`note`). Nothing is removed afterwards: the last step checks both sides against the
 * result. Line endings are compared as LF; the result keeps `ours`' (CRLF when `ours` has any).
 */
export const mergeAgentMemoryText = (input: {
  readonly path: string;
  readonly ours: string;
  readonly theirs: string;
  /** The shared version; null (or empty) for none. */
  readonly base: string | null;
  readonly note: string;
  readonly merge: MergeText;
}): Effect.Effect<AgentMemoryTextMerge> =>
  Effect.gen(function* () {
    const crlf = input.ours.includes("\r\n");
    const oursText = lf(input.ours);
    const theirsText = lf(input.theirs);
    const baseText = input.base === null || input.base === "" ? null : lf(input.base);
    const lines = (ours: string, theirs: string, base: string | null) =>
      base === null || base === ""
        ? Effect.succeed(unionLines(ours, theirs))
        : input.merge({ base, ours, theirs });
    const ours = splitFrontmatter(oursText);
    const theirs = splitFrontmatter(theirsText);
    const base = baseText === null ? null : splitFrontmatter(baseText);
    let merged: string | null;
    if (ours !== null && theirs !== null) {
      const front = mergeFrontmatterLines({
        ours: ours.lines,
        theirs: theirs.lines,
        base: base?.lines ?? null,
        note: input.note,
      });
      const body =
        front === null ? null : yield* lines(ours.body, theirs.body, base?.body ?? baseText);
      merged = front === null || body === null ? null : joinFrontmatter({ lines: front, body });
    } else {
      const whole = yield* lines(oursText, theirsText, baseText);
      merged = whole;
    }
    if (merged === null) return { kind: "unmergeable" };
    return {
      kind: "merged",
      contents: crlf ? merged.replaceAll("\n", "\r\n") : merged,
      lostOurs: lostLines({ side: oursText, other: theirsText, base: baseText, merged }),
      lostTheirs: lostLines({ side: theirsText, other: oursText, base: baseText, merged }),
    };
  });

/** Whose memory a capture-mode harness home holds, and the executor holding it. */
export interface AgentMemoryHome {
  /** Null: the person was removed, or nobody could be named. */
  readonly userId: string | null;
  /** The session whose launch made the executor; its row may be gone. */
  readonly sessionId: string | null;
  readonly workspaceId: string;
}

/** A worktree's home as the server records it: settled, and a hand-over not saved yet. */
export interface AgentMemoryHomes {
  readonly settled: AgentMemoryHome | null;
  readonly pending:
    | (AgentMemoryHome & { readonly epoch: number; readonly n: number | null })
    | null;
}
