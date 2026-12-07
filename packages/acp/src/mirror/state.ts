import { Schema } from "effect";

/**
 * What the live copy keeps under `<git-dir>/mend/` (ADR 0029, _What it remembers_), as it is
 * written to disk. Every file there is decoded with these schemas on the way in.
 */

/** The starting tree the listing compares with. */
export const MirrorFrom = Schema.Literals(["start", "base"]);
export type MirrorFrom = typeof MirrorFrom.Type;

export const BlobAlgorithmSchema = Schema.Literals(["sha1", "sha256"]);

/** One path as the copy left it, or found it: a regular file, a symbolic link, or nothing. */
export const PathEntry = Schema.Union([
  Schema.TaggedStruct("File", {
    blob: Schema.String,
    executable: Schema.Boolean,
  }),
  Schema.TaggedStruct("Link", {
    target: Schema.String,
    blob: Schema.String,
  }),
  Schema.TaggedStruct("Absent", {}),
]).pipe(Schema.toTaggedUnion("_tag"));
export type PathEntry = typeof PathEntry.Type;

export const MIRROR_STATE_VERSION = 1;

/** `mirror.json`: which session this folder copies, and what the copy last wrote at each path. */
export const MirrorState = Schema.Struct({
  version: Schema.Literal(MIRROR_STATE_VERSION),
  server: Schema.String,
  sessionId: Schema.String,
  worktreeId: Schema.String,
  from: MirrorFrom,
  /** The algorithm of the server's blob ids, once a listing named one. */
  algorithm: Schema.NullOr(BlobAlgorithmSchema),
  /** The capture of the last pass that finished. */
  lastCapture: Schema.NullOr(Schema.String),
  /** What the copy last wrote, or found already right, at each path it took on. */
  paths: Schema.Record(Schema.String, PathEntry),
  /** Paths the copy never writes: what the handoff left behind. */
  neverCopied: Schema.Array(Schema.String),
});
export type MirrorState = typeof MirrorState.Type;

/**
 * `originals/<key>.json`: a path as it was before the copy first changed it. `Absent` is the
 * marker that it did not exist; a `File`'s bytes are `originals/<key>.bytes`.
 */
export const OriginalRecord = Schema.Struct({
  path: Schema.String,
  entry: PathEntry,
  /** A file's permission bits as they were, put back with it. */
  permissions: Schema.optionalKey(Schema.Int),
});
export type OriginalRecord = typeof OriginalRecord.Type;

/**
 * One line of `journal.jsonl`: written before the copy changes a path, so a write that landed
 * after the last `mirror.json` is still known as the copy's own after a crash.
 */
export const JournalLine = Schema.Struct({
  path: Schema.String,
  entry: PathEntry,
});
export type JournalLine = typeof JournalLine.Type;

export const MirrorStateJson = Schema.fromJsonString(MirrorState);
export const OriginalRecordJson = Schema.fromJsonString(OriginalRecord);
export const JournalLineJson = Schema.fromJsonString(JournalLine);

/** The blob id an entry holds, when it holds bytes. */
export const blobOfEntry = (entry: PathEntry): string | null =>
  entry._tag === "Absent" ? null : entry.blob;

/** Whether two entries leave the same thing at a path. */
export const sameEntry = (a: PathEntry, b: PathEntry): boolean => {
  switch (a._tag) {
    case "Absent":
      return b._tag === "Absent";
    case "File":
      return b._tag === "File" && a.blob === b.blob && a.executable === b.executable;
    case "Link":
      return b._tag === "Link" && a.target === b.target;
  }
};

export const emptyState = (input: {
  readonly server: string;
  readonly sessionId: string;
  readonly worktreeId: string;
  readonly from: MirrorFrom;
  readonly neverCopied: ReadonlyArray<string>;
}): MirrorState => ({
  version: MIRROR_STATE_VERSION,
  server: input.server,
  sessionId: input.sessionId,
  worktreeId: input.worktreeId,
  from: input.from,
  algorithm: null,
  lastCapture: null,
  paths: {},
  neverCopied: [...input.neverCopied],
});
