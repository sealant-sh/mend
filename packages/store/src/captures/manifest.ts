import { Schema } from "effect";

import { sha256Hex } from "./keys.ts";

// ─── Manifest ───────────────────────────────────────────────────────────────

export const CaptureKind = Schema.Literals(["auto", "turn", "checkpoint", "suspend", "final"]);
export type CaptureKind = typeof CaptureKind.Type;

export const GitFsckOutcome = Schema.Literals(["verified", "failed", "unverified"]);
export type GitFsckOutcome = typeof GitFsckOutcome.Type;

export const GitSection = Schema.Struct({
  packs: Schema.Array(Schema.String),
  refs: Schema.Record(Schema.String, Schema.String),
  head: Schema.String,
  fsck: GitFsckOutcome,
  /**
   * Symbolic refs other than `HEAD`, name → target (sealantd `manifest.rs`); each is in `refs`
   * too, by the sha it resolved to. Absent when there are none.
   */
  symrefs: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
  /**
   * The `git_trees` manifest feature (sealantd review 3): the working tree as `git add -A`
   * stages it — what a review diffs. When present, `refs` is the repository's refs whatever
   * their names (`refs/sealant/capture/*` included) and nothing in it is a tree of Mend's.
   */
  worktree_tree: Schema.optionalKey(Schema.String),
  /** `git_trees`: the index as a tree, when it could be written as one. */
  index_tree: Schema.optionalKey(Schema.String),
  /**
   * `git_trees`: the worktree tree with every regular file's blob holding the bytes on disk,
   * before any clean filter, end-of-line or encoding conversion — what a restore checks out and
   * writes back unsmudged.
   */
  raw_tree: Schema.optionalKey(Schema.String),
  /**
   * The `object_format` manifest feature (sealantd review 8 #10): the repository's object format
   * (`extensions.objectFormat`) when it is not `sha1` — `sha256`. Every object id the section
   * names is of that format (64 hex digits for `sha256`), and every repository that reads its
   * packs — the restore's, the verifier's — is made in it. Absent: `sha1`.
   */
  object_format: Schema.optionalKey(Schema.String),
  /**
   * The `ref_format` manifest feature (sealantd review 9 #1, cross-repo decision 24): the backend
   * the repository keeps its refs in (`extensions.refStorage`) when it is not `files` —
   * `reftable`. The capture read `HEAD`, the refs and the reflogs through git in that backend; a
   * restore initializes its repository with it, and the verifier reads the section's packs in a
   * repository of it. Absent: `files`.
   */
  ref_format: Schema.optionalKey(Schema.String),
});
export type GitSection = typeof GitSection.Type;

/** The ref backends Mend verifies and plans: a section's `ref_format`, `files` when absent. */
export type GitRefFormat = "files" | "reftable";

/** The section's ref backend; null when it names one Mend does not read. */
export const gitRefFormatOf = (section: GitSection): GitRefFormat | null => {
  const format = section.ref_format ?? "files";
  return format === "files" || format === "reftable" ? format : null;
};

/** The object formats Mend verifies and plans: a section's `object_format`, `sha1` when absent. */
export type GitObjectFormat = "sha1" | "sha256";

/** The section's object format; null when it names one Mend does not read. */
export const gitObjectFormatOf = (section: GitSection): GitObjectFormat | null => {
  const format = section.object_format ?? "sha1";
  return format === "sha1" || format === "sha256" ? format : null;
};

/** An object id of `format`: 40 hex digits for `sha1`, 64 for `sha256`. */
export const gitObjectIdPattern = (format: GitObjectFormat): RegExp =>
  format === "sha256" ? /^[0-9a-f]{64}$/ : /^[0-9a-f]{40}$/;

/** An object id of either format. */
export const GIT_OBJECT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

/** The section names its trees in their own fields (`git_trees`) rather than as pseudo-refs. */
export const gitSectionHoldsTrees = (section: GitSection): boolean =>
  section.worktree_tree !== undefined;

/**
 * The worktree tree: `worktree_tree`, else the `refs/sealant/capture/worktree` pseudo-ref of a
 * section written before `git_trees`. Undefined when the section names none.
 */
export const worktreeTreeOf = (section: GitSection): string | undefined =>
  gitSectionHoldsTrees(section) ? section.worktree_tree : section.refs[WORKTREE_TREE_REF];

/** The index tree: `index_tree` in a `git_trees` section, else the index pseudo-ref. */
export const indexTreeOf = (section: GitSection): string | undefined =>
  gitSectionHoldsTrees(section) ? section.index_tree : section.refs[INDEX_TREE_REF];

/** The tree a restore checks out: `raw_tree` when the section has one, else the worktree tree. */
export const rawTreeOf = (section: GitSection): string | undefined =>
  section.raw_tree ?? worktreeTreeOf(section);

/**
 * Every tree the section names beside its refs (`worktree_tree`, `index_tree`, `raw_tree`, or
 * the two pseudo-refs of a section before `git_trees`): each is a pack closure tip.
 */
export const gitSectionTrees = (section: GitSection): ReadonlyArray<string> =>
  [worktreeTreeOf(section), indexTreeOf(section), section.raw_tree].filter(
    (tree): tree is string => tree !== undefined && tree !== "",
  );

/** Section format 1: one object per directory at `…/trees/<sha256>`, named by key. */
export const FORMAT_DIR_OBJECTS = 1;
/** Section format 2: dir objects in the dir packs a section lists, named by digest. */
export const FORMAT_DIR_PACKS = 2;
/** The highest section format Mend reads — and so the highest `plan.get` may announce. */
export const MAX_SECTION_FORMAT = FORMAT_DIR_PACKS;

/** A section's `format`: absent reads 1; anything but 1 or 2 does not decode. */
export const SectionFormat = Schema.Literals([FORMAT_DIR_OBJECTS, FORMAT_DIR_PACKS]);
export type SectionFormat = typeof SectionFormat.Type;

const chunkedSectionFields = {
  /** Format 1: the root dir object's key. Format 2: its digest. */
  root: Schema.String,
  packs: Schema.Array(Schema.String),
  format: Schema.optionalKey(SectionFormat),
  /** Format 2: every dir pack the tree needs, across epochs. Absent in format 1. */
  dir_packs: Schema.optionalKey(Schema.Array(Schema.String)),
};

/** The worktree metadata document format Mend reads (sealantd `WORKTREE_META_FORMAT`). */
export const WORKTREE_META_FORMAT = 1;

/**
 * `sections.workspace.worktree_meta` (sealantd `manifest.rs` `WorktreeMeta`): the worktree
 * metadata overlay — exact modes, nanosecond mtimes, untracked directories and hardlink groups of
 * the working tree the worktree pseudo-ref describes — a JSON document CDC chunked into the
 * workspace section's own packs. A restore needs it whenever it is present: sealantd's
 * materializer refuses a document whose chunks do not add up to `size` and `sha256`, or whose
 * format it does not read.
 */
export const WorktreeMeta = Schema.Struct({
  format: Schema.Int,
  size: Schema.Int,
  sha256: Schema.String,
  chunks: Schema.Array(Schema.String),
  packs: Schema.Array(Schema.String),
});
export type WorktreeMeta = typeof WorktreeMeta.Type;

export const WorkspaceSection = Schema.Struct({
  ...chunkedSectionFields,
  worktree_meta: Schema.optionalKey(WorktreeMeta),
  /**
   * The class's roots that were symlinks to a directory when captured (sealantd review 8 #1:
   * `.git` linked from beside the worktree, a harness home configured as a link), root name → the
   * link text, as a key. Informational: the class holds what the link named, and a restore writes
   * a real directory there. Carried as written, so a plan hands it on.
   */
  root_links: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
});
export type WorkspaceSection = typeof WorkspaceSection.Type;

export const BulkSectionReady = Schema.Struct({
  ...chunkedSectionFields,
  platform: Schema.String,
});
export type BulkSectionReady = typeof BulkSectionReady.Type;
export const BulkSection = Schema.Union([BulkSectionReady, Schema.Literal("pending")]);
export type BulkSection = typeof BulkSection.Type;

/**
 * `sections.other_bulk` (sealantd PR #101, "`other_bulk` in a manifest"): the bulk sections
 * captured on OTHER platforms, keyed by `<os>-<arch>-<libc>`, each a bulk section as `bulk` is.
 * An executor that continues a head whose bulk section was built elsewhere carries that section
 * here, capture after capture, so moving a session between an arm64 and an amd64 executor never
 * drops the other platform's dependency tree. Absent when empty, so a manifest without one
 * decodes and encodes exactly as before.
 *
 * Readers ignore it — a capture's files are its `bulk` section's — except `plan.get`
 * (`bulkSectionFor`), register (it validates every entry like a bulk section), retention (it
 * keeps every object an entry names) and the engine's install decision.
 */
export const OtherBulkSections = Schema.Record(Schema.String, BulkSectionReady);
export type OtherBulkSections = typeof OtherBulkSections.Type;

/** A section whose files are CDC-chunked: the workspace section or a ready bulk section. */
export type ChunkedSection = WorkspaceSection | BulkSectionReady;

/** The section's format; absent is format 1, as every capture before dir packs. */
export const sectionFormatOf = (section: ChunkedSection): SectionFormat =>
  section.format ?? FORMAT_DIR_OBJECTS;

/** The dir packs a section lists — none in format 1. */
export const dirPacksOf = (section: ChunkedSection): ReadonlyArray<string> =>
  sectionFormatOf(section) === FORMAT_DIR_PACKS ? (section.dir_packs ?? []) : [];

export const CaptureCheckpoint = Schema.Struct({
  ordinal: Schema.Int,
  sha: Schema.String,
  ref: Schema.String,
});

export const CaptureSections = Schema.Struct({
  git: GitSection,
  workspace: WorkspaceSection,
  bulk: BulkSection,
  other_bulk: Schema.optionalKey(OtherBulkSections),
});
export type CaptureSections = typeof CaptureSections.Type;

/**
 * `final_seal` (cross-repo decision 1, 2026-09-28): sealantd, when a final flush completes —
 * everything shipped, writers stopped — registers a sealing capture carrying it. `executor` is the
 * executor sealantd was planned as, `epoch` the lease epoch it held. Register records it on the
 * chain only when it is complete and names the registering executor and epoch; it is then the
 * only store-side evidence that the executor's work is saved.
 */
export const FinalSeal = Schema.Struct({
  complete: Schema.Boolean,
  epoch: Schema.Int,
  executor: Schema.String,
  /**
   * Where in the executor's own history it sealed (cross-repo decision 17), when sealantd stamps
   * it: the daemon process, which boot of the disk that was, and the number the seal took in
   * that boot's order (the answer to the flush that sealed comes after it). Absent (an older
   * daemon): nothing orders the seal against an answer.
   */
  boot_id: Schema.optionalKey(Schema.String),
  boot_generation: Schema.optionalKey(Schema.Int),
  observation: Schema.optionalKey(Schema.Int),
});
export type FinalSeal = typeof FinalSeal.Type;

export const CaptureManifest = Schema.Struct({
  worktree_id: Schema.String,
  n: Schema.Int,
  parent: Schema.NullOr(Schema.String),
  epoch: Schema.Int,
  seq: Schema.Int,
  kind: CaptureKind,
  created_at: Schema.String,
  sections: CaptureSections,
  checkpoint: Schema.optionalKey(CaptureCheckpoint),
  final_seal: Schema.optionalKey(FinalSeal),
});
export type CaptureManifest = typeof CaptureManifest.Type;

/**
 * Every bulk section a manifest holds, by platform: each `other_bulk` entry stamped for the
 * platform it is keyed by, then `bulk` when captured, which wins over an entry of its own
 * platform (sealantd `Sections::bulk_by_platform`). An entry whose key and stamp disagree is no
 * platform's to restore and is left out.
 */
export const bulkSectionsByPlatform = (
  sections: CaptureSections,
): ReadonlyMap<string, BulkSectionReady> => {
  const all = new Map<string, BulkSectionReady>();
  for (const [platform, section] of Object.entries(sections.other_bulk ?? {})) {
    if (section.platform === platform) all.set(platform, section);
  }
  if (sections.bulk !== "pending") all.set(sections.bulk.platform, sections.bulk);
  return all;
};

/**
 * The bulk section an executor of `platform` may restore (sealantd PR #101, `registrar.rs`
 * "`platform` on `plan.get`"): `bulk` when it was captured on that platform, else the section
 * `other_bulk` carries for it, else `"pending"` — never a tree built for another platform.
 */
export const bulkSectionFor = (sections: CaptureSections, platform: string): BulkSection =>
  bulkSectionsByPlatform(sections).get(platform) ?? "pending";

const sameKeys = (x: ReadonlyArray<string>, y: ReadonlyArray<string>): boolean =>
  x.length === y.length && x.every((key, at) => key === y[at]);

/** Whether two bulk sections name the same tree: same platform, root, format, packs and dir packs. */
export const sameBulkSection = (a: BulkSectionReady, b: BulkSectionReady): boolean =>
  a.platform === b.platform &&
  a.root === b.root &&
  sectionFormatOf(a) === sectionFormatOf(b) &&
  sameKeys(a.packs, b.packs) &&
  sameKeys(dirPacksOf(a), dirPacksOf(b));

/** The two CDC-packed classes a manifest can materialize; git is served by the runner. */
export type CaptureClass = "workspace" | "bulk";

/**
 * Pseudo-refs sealantd adds beside the repository's refs (sealantd `manifest.rs`): a tree of
 * the working tree at snap time — tracked files with their uncommitted edits plus untracked,
 * non-ignored files — and the tree written from the index. Both are pack closure tips; Mend's
 * runner diffs against the first exactly where the co-located store ran `add -A; write-tree`.
 */
export const WORKTREE_TREE_REF = "refs/sealant/capture/worktree";
export const INDEX_TREE_REF = "refs/sealant/capture/index";
/**
 * Where the two pseudo-refs live in a section written before `git_trees`. Only the two exact
 * names above were ever trees; in a `git_trees` section every name here is a user ref.
 */
export const PSEUDO_REF_PREFIX = "refs/sealant/capture/";

/**
 * The change summary an executor posts after a `checkpoint` register (ADR-0002 "Review"):
 * the same shape the review page computes on a runner, so a claimed and an observed summary
 * are comparable field by field. Shape owned by Mend; sealantd sends it as opaque JSON.
 */
export const ChangeSummaryFile = Schema.Struct({
  path: Schema.String,
  additions: Schema.Int,
  deletions: Schema.Int,
});
export const ChangeSummary = Schema.Struct({
  base_sha: Schema.String,
  files: Schema.Array(ChangeSummaryFile),
  diff: Schema.String,
});
export type ChangeSummary = typeof ChangeSummary.Type;
export const decodeChangeSummary = Schema.decodeUnknownEffect(ChangeSummary);

/** Where a posted summary lands: `changes/<worktree>/<n>/summary.json`, written by Mend. */
export const changeSummaryKey = (worktreeId: string, n: number) =>
  `changes/${worktreeId}/${n}/summary.json`;

/** Immutable recomputed bytes; executor reposts keep writing their separate claimed key. */
export const observedChangeSummaryKey = (worktreeId: string, n: number, bytes: Uint8Array) =>
  `changes/${worktreeId}/${n}/observed-${sha256Hex(bytes)}.json`;
