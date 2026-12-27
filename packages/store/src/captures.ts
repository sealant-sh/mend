/**
 * The capture format of sealantd ADR-0015 ("Capture format"), read-side only: Mend never writes
 * a capture (project promotion is a server-side copy of whole objects). Everything here is pure
 * over bytes except `materialize`, which fetches through `BlobStore` and writes a directory.
 *
 * Mend reads these manifest fields and no others (ADR-0002): `worktree_id`, `n`, `parent`,
 * `epoch`, `seq`, `kind`, `created_at`, `sections.git.{packs, refs, head, fsck}`,
 * `sections.workspace.{root, packs, format?, dir_packs?}`,
 * `sections.bulk.{root, packs, platform, format?, dir_packs?} | "pending"`,
 * `sections.other_bulk?.<platform>` (each a ready bulk section),
 * `checkpoint?.{ordinal, sha, ref}`, `sections.workspace.worktree_meta?` (validated at register),
 * `final_seal?.{complete, epoch, executor}`. Unknown fields are not decoded.
 *
 * The chunked sections are versioned one by one (sealantd `manifest.rs`, PR #99 "Dir packs"),
 * because one manifest can hold both: a capture staged over a head an older executor wrote
 * carries that head's bulk section as it is.
 *
 * - Format 1 (`format` absent): every dir object is its own object at `…/trees/<sha256>`, and
 *   `root` and every `child` are those keys. Every capture before dir packs.
 * - Format 2: dir objects travel in dir packs — the CDC pack container, one zstd entry per dir
 *   object, the entry hash being the dir object's sha256 — keyed `…/packs/<sha256>` and listed
 *   in `dir_packs`; `root` and every `child` are dir object digests, not keys.
 *
 * A section in a format above `MAX_SECTION_FORMAT` does not decode: nothing is read from, or
 * registered with, a capture Mend could not restore.
 *
 * The reading lives under `captures/`, one module per part of the format; this module is the
 * entry every caller imports.
 */

export {
  CaptureKind,
  GitFsckOutcome,
  GitSection,
  gitRefFormatOf,
  gitObjectFormatOf,
  gitObjectIdPattern,
  GIT_OBJECT_ID,
  gitSectionHoldsTrees,
  worktreeTreeOf,
  indexTreeOf,
  rawTreeOf,
  gitSectionTrees,
  FORMAT_DIR_OBJECTS,
  FORMAT_DIR_PACKS,
  MAX_SECTION_FORMAT,
  SectionFormat,
  WORKTREE_META_FORMAT,
  WorktreeMeta,
  WorkspaceSection,
  BulkSectionReady,
  BulkSection,
  OtherBulkSections,
  sectionFormatOf,
  dirPacksOf,
  CaptureCheckpoint,
  CaptureSections,
  FinalSeal,
  CaptureManifest,
  bulkSectionsByPlatform,
  bulkSectionFor,
  sameBulkSection,
  WORKTREE_TREE_REF,
  INDEX_TREE_REF,
  PSEUDO_REF_PREFIX,
  ChangeSummaryFile,
  ChangeSummary,
  decodeChangeSummary,
  changeSummaryKey,
  observedChangeSummaryKey,
  type GitRefFormat,
  type GitObjectFormat,
  type ChunkedSection,
  type CaptureClass,
} from "./captures/manifest.ts";
export {
  DirEntryKind,
  DirEntry,
  DirObject,
  stringifyExact,
  encodeDirObject,
  keyOfBytes,
  bytesOfKey,
  isEscapedKey,
  gitSectionHoldsRawNames,
  rawOfKey,
  bytesOfPair,
  nameBytesOf,
  symlinkTargetBytesOf,
} from "./captures/dir-objects.ts";
export {
  CaptureFormatError,
  CaptureIntegrityError,
  ChunkNotFoundError,
  CaptureSectionPendingError,
  MaterializeError,
  sha256Hex,
  captureIdOf,
  captureKeys,
  digestOfKey,
  contentDigestOfKey,
  packIdxKeyOf,
  captureSourceKey,
  isCaptureSourceKey,
  isCaptureObjectKey,
  type CaptureReadError,
} from "./captures/keys.ts";
export {
  cooperate,
  CaptureCheckUnfinishedError,
  storedObjectProblem,
  rememberContentVerified,
  rememberGitPackVerified,
} from "./captures/object-checks.ts";
export {
  decodeManifest,
  decodeDirObject,
  CDC_PACK_MAGIC,
  readPackIndex,
  readPackIndexRemote,
  readChunk,
} from "./captures/codec.ts";
export {
  PackIndexEntry,
  CaptureReadPass,
  type ChunkSource,
  type DirReader,
  type CaptureReadPassState,
} from "./captures/read-pass.ts";
export {
  makeChunkSource,
  withCaptureReadPass,
  makeDirReader,
  sectionHoldsRawNames,
} from "./captures/chunk-reads.ts";
export {
  isWideTime,
  sectionHoldsWideTimes,
  worktreeMetaHoldsWideTimes,
  mtimeNanos,
  materialize,
  type MaterializeStats,
} from "./captures/materialize.ts";
export {
  collectTreeKeys,
  keysNeededBy,
  listCaptureDir,
  GIT_PATH_MAX_BYTES,
  pathsBeyondGit,
  pathsBeyondGitWords,
  statCaptureEntry,
  resolveCaptureFileEntry,
  readCaptureFile,
  readCaptureFileBytes,
  listCaptureFiles,
  type PathsBeyondGit,
} from "./captures/class-reads.ts";
export {
  verifyPackPayloads,
  verifySectionRestorable,
  type SectionCheck,
} from "./captures/restorability.ts";
export {
  metaNamespaceProblem,
  type WorktreeMetaDocument,
  type WorktreeTreeKind,
} from "./captures/worktree-meta.ts";
export {
  restoreNamespaceProblem,
  metaInodeProblem,
  inodeMetadataProblem,
  crossLinksProblem,
  linkTopologyProblem,
  type RestoreTreePath,
} from "./captures/restore-namespace.ts";
export { verifyWorktreeMeta } from "./captures/meta-verify.ts";
export { sectionOfEntry } from "./captures/section-entry.ts";
export {
  keysOfSections,
  chunkedIndexKeysOf,
  treePrefixesOfSections,
  captureKeyOwner,
} from "./captures/capture-rows.ts";
export { verifyGitPack, storedCaptureProblem } from "./captures/stored-captures.ts";
