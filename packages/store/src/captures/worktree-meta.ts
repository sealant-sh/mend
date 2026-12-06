import { Schema } from "effect";

import { bytesOfPair } from "./dir-objects.ts";

// ─── The worktree metadata overlay ──────────────────────────────────────────

export const MetaDocument = Schema.Struct({
  format: Schema.Int,
  entries: Schema.Array(
    Schema.Struct({
      path: Schema.String,
      raw_path: Schema.optionalKey(Schema.String),
      kind: Schema.Literals(["file", "symlink", "dir"]),
      mode: Schema.optionalKey(Schema.Int),
      /**
       * Nanoseconds since the epoch. Read from the document's text as a `bigint` when it is an
       * integer (`parseMetaDocumentJson`): a double rounds nanoseconds, and two mtimes one apart
       * are two promises (review 2026-09-28 (7) #10).
       */
      mtime: Schema.Union([Schema.BigInt, Schema.Number]),
    }),
  ),
  hardlinks: Schema.optionalKey(Schema.Array(Schema.Array(Schema.String))),
  shared: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        path: Schema.String,
        class: Schema.Literals(["workspace", "bulk"]),
        member: Schema.String,
        raw_member: Schema.optionalKey(Schema.String),
      }),
    ),
  ),
  /**
   * Inodes the workspace and bulk classes both name and no tracked file does (sealantd
   * `worktree_meta.rs` `cross_links`): each group every name those classes carry of one inode.
   */
  cross_links: Schema.optionalKey(
    Schema.Array(
      Schema.Array(
        Schema.Struct({
          class: Schema.Literals(["workspace", "bulk"]),
          member: Schema.String,
          raw_member: Schema.optionalKey(Schema.String),
        }),
      ),
    ),
  ),
});

/** The worktree metadata document (sealantd `worktree_meta.rs` `MetaDocument`), decoded. */
export type WorktreeMetaDocument = typeof MetaDocument.Type;

/** What a path of the worktree tree is, from its git mode: a blob, a symlink, a tree, a gitlink. */
export type WorktreeTreeKind = "file" | "symlink" | "dir" | "gitlink";

/**
 * Whether the worktree metadata document names only paths the restore will find as it says
 * (review 2026-09-28 (3) #20). sealantd applies the document after the git class checked out the
 * worktree tree (`worktree_meta.rs` `apply`): it creates a missing directory, but a file or a
 * symlink the document names must already be there, of that kind, or the materialize fails. The
 * document's scope is the worktree tree's own paths, so `tracked` — every path of that tree, hex
 * of its bytes → its kind — is the namespace a file, a symlink (and so every hardlink member) must
 * be found in; a directory the document names must not be a file or a link there. The reason, or
 * null when the document applies.
 */
export const metaNamespaceProblem = (
  document: WorktreeMetaDocument,
  tracked: ReadonlyMap<string, WorktreeTreeKind>,
  treeName = "the worktree tree",
): string | null => {
  for (const entry of document.entries) {
    const bytes = bytesOfPair(entry.path, entry.raw_path);
    if (bytes === null) return `path ${JSON.stringify(entry.path)}`;
    if (bytes.length === 0) continue;
    const found = tracked.get(bytes.toString("hex"));
    if (entry.kind === "dir") {
      if (found !== undefined && found !== "dir") {
        return `${JSON.stringify(entry.path)} is a directory in the document, a ${found} in ${treeName}`;
      }
      continue;
    }
    if (found !== entry.kind) {
      return `${JSON.stringify(entry.path)} is a ${entry.kind} in the document, ${
        found === undefined ? "absent from" : `a ${found} in`
      } ${treeName}`;
    }
  }
  return null;
};
