import type { WorktreeChangedFile, WorktreeChangedFiles } from "@mend/api-contracts";

import { algorithmOf, type BlobAlgorithm } from "./blob-id.ts";
import { depthOf, pathRefusal } from "./paths.ts";
import type { MirrorReport } from "./report.ts";
import { type MirrorState, type OriginalRecord, type PathEntry, sameEntry } from "./state.ts";
import { type Folding, foldName } from "./store.ts";

/**
 * One pass's decisions, before it touches the folder (ADR 0029, _What it writes_). The folder's
 * desired state is the folder as it started plus the listing: a listed path is the session's
 * version, and a path the copy took on that left the listing goes back to its original.
 */

/** One path the pass brings level. */
export interface Work {
  readonly path: string;
  /** What the path should hold once the pass is done. */
  readonly target: PathEntry;
  /** The listing's line for it; null when it is going back to its original. */
  readonly listed: WorktreeChangedFile | null;
  /** The original it goes back to; null when it is a listed path. */
  readonly restore: OriginalRecord | null;
}

export interface PlanInput {
  readonly listing: WorktreeChangedFiles;
  readonly state: MirrorState;
  readonly originals: ReadonlyMap<string, OriginalRecord>;
  /** Paths the journal names: the copy may have written them since the last save. */
  readonly journaled: ReadonlySet<string>;
  readonly fileBytes: number;
  /** How the folder's file system compares names. */
  readonly folding: Folding;
}

export type Plan =
  | { readonly _tag: "Truncated"; readonly reports: ReadonlyArray<MirrorReport> }
  | {
      readonly _tag: "Plan";
      readonly algorithm: BlobAlgorithm | null;
      /** Paths whose target is nothing, deepest first, so a folder empties before it goes. */
      readonly removals: ReadonlyArray<Work>;
      /** Paths whose target is a file or a link, in path order, so parents come first. */
      readonly writes: ReadonlyArray<Work>;
      /** Paths the state forgets with no change to the folder. */
      readonly forget: ReadonlyArray<string>;
      readonly reports: ReadonlyArray<MirrorReport>;
    };

/** What a listed file should leave at its path, or why it cannot be copied. */
const targetOf = (
  file: WorktreeChangedFile,
): { readonly _tag: "Target"; readonly entry: PathEntry } | { readonly _tag: "Unservable" } => {
  if (file.status === "deleted") return { _tag: "Target", entry: { _tag: "Absent" } };
  if (file.blob === null) return { _tag: "Unservable" };
  if (file.mode === "120000")
    return file.linkTarget === null
      ? { _tag: "Unservable" }
      : { _tag: "Target", entry: { _tag: "Link", target: file.linkTarget, blob: file.blob } };
  return {
    _tag: "Target",
    entry: { _tag: "File", blob: file.blob, executable: file.mode === "100755" },
  };
};

const algorithmOfListing = (listing: WorktreeChangedFiles): BlobAlgorithm | null => {
  for (const file of listing.files) {
    const id = file.blob ?? file.previousBlob;
    if (id !== null) return algorithmOf(id);
  }
  return null;
};

export const planPass = (input: PlanInput): Plan => {
  const { listing, state } = input;
  if (listing.truncated) return { _tag: "Truncated", reports: [{ _tag: "Truncated" }] };

  const reports: Array<MirrorReport> = listing.skipped.map(
    (skipped: WorktreeChangedFiles["skipped"][number]): MirrorReport => ({
      _tag: "Skipped",
      path: skipped.path,
      reason: { _tag: "Server", reason: skipped.reason },
    }),
  );
  const neverCopied = new Set(state.neverCopied);
  const listed = new Set<string>();
  const work: Array<Work> = [];
  // On a file system that folds names, the first of two names it takes as one wins.
  const presentByCase = new Map<string, string>();

  const sorted = listing.files.toSorted((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  for (const file of sorted) {
    listed.add(file.path);
    const refusal = pathRefusal(file.path);
    if (refusal !== null) {
      reports.push({ _tag: "Skipped", path: file.path, reason: { _tag: "Path", refusal } });
      continue;
    }
    if (neverCopied.has(file.path)) {
      reports.push({ _tag: "LeftBehindChanged", path: file.path });
      continue;
    }
    const target = targetOf(file);
    if (target._tag === "Unservable") {
      reports.push({
        _tag: "Skipped",
        path: file.path,
        reason: { _tag: "Server", reason: file.mode === "120000" ? "link" : "path" },
      });
      continue;
    }
    if (target.entry._tag !== "Absent") {
      if (input.folding.case || input.folding.unicode) {
        const key = foldName(input.folding, file.path);
        const other = presentByCase.get(key);
        if (other !== undefined) {
          reports.push({ _tag: "Skipped", path: file.path, reason: { _tag: "Case", other } });
          continue;
        }
        presentByCase.set(key, file.path);
      }
      if (file.size !== null && file.size > input.fileBytes) {
        reports.push({
          _tag: "Skipped",
          path: file.path,
          reason: { _tag: "TooLarge", bytes: file.size, limit: input.fileBytes },
        });
        continue;
      }
    }
    const written = state.paths[file.path];
    // The copy already left exactly this there; a change the person made since is theirs.
    if (
      written !== undefined &&
      sameEntry(written, target.entry) &&
      !input.journaled.has(file.path)
    )
      continue;
    work.push({ path: file.path, target: target.entry, listed: file, restore: null });
  }

  const forget: Array<string> = [];
  const touched = new Set([
    ...Object.keys(state.paths),
    ...input.originals.keys(),
    ...input.journaled,
  ]);
  for (const path of [...touched].toSorted()) {
    if (listed.has(path)) continue;
    const original = input.originals.get(path);
    if (original === undefined || neverCopied.has(path) || pathRefusal(path) !== null) {
      // Nothing to put back: the copy found it already right, or never changed it.
      forget.push(path);
      continue;
    }
    work.push({ path, target: original.entry, listed: null, restore: original });
  }

  const removals = work
    .filter((item) => item.target._tag === "Absent")
    .toSorted((a, b) => depthOf(b.path) - depthOf(a.path) || (a.path < b.path ? -1 : 1));
  const writes = work
    .filter((item) => item.target._tag !== "Absent")
    .toSorted((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

  return {
    _tag: "Plan",
    algorithm: algorithmOfListing(listing) ?? state.algorithm,
    removals,
    writes,
    forget,
    reports,
  };
};
