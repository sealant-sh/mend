import { Schema, Effect } from "effect";

import { BlobStore } from "../blob-store.ts";
import { readChunk } from "./codec.ts";
import { bytesOfPair } from "./dir-objects.ts";
import {
  CaptureFormatError,
  CaptureIntegrityError,
  type CaptureReadError,
  ChunkNotFoundError,
  HEX64,
} from "./keys.ts";
import { type WorkspaceSection, WORKTREE_META_FORMAT } from "./manifest.ts";
import { digestSliced } from "./object-checks.ts";
import type { PackIndexEntry } from "./read-pass.ts";
import { packEntriesOf } from "./restorability.ts";
import { isPlainRelative } from "./restore-namespace.ts";
import { MetaDocument, type WorktreeMetaDocument } from "./worktree-meta.ts";

// ─── Verifying the worktree metadata ───────────────────────────────────────

/**
 * The worktree metadata document's JSON, with every integer `mtime` read from its source text as
 * a `bigint` (as `parseDirObjectJson` reads a dir object's): nanoseconds since the epoch overflow
 * a double's 53 bits.
 */
const parseMetaDocumentJson = (text: string): unknown =>
  JSON.parse(text, (key: string, value: unknown, context?: { readonly source?: string }) =>
    key === "mtime" &&
    typeof value === "number" &&
    context?.source !== undefined &&
    /^-?\d+$/.test(context.source)
      ? BigInt(context.source)
      : value,
  );

/**
 * The document's own rules, as sealantd's `MetaDocument::decode` enforces them before a restore
 * writes anything: a format it reads, every path plain and relative with raw bytes that agree
 * with its key, a mode on everything but a symlink, hardlink groups of two or more files of the
 * document, shared links from a file of the document to a plain relative member, cross-class
 * groups of two or more distinct plain members. The reason, or null when the document restores.
 */
const decodeMetaDocument = (
  bytes: Uint8Array,
): { readonly document: WorktreeMetaDocument } | { readonly problem: string } => {
  let document: WorktreeMetaDocument;
  try {
    document = Schema.decodeUnknownSync(MetaDocument)(
      parseMetaDocumentJson(Buffer.from(bytes).toString("utf8")),
    );
  } catch (cause) {
    return { problem: cause instanceof Error ? cause.message : String(cause) };
  }
  const problem = metaDocumentProblem(document);
  return problem === null ? { document } : { problem };
};

const metaDocumentProblem = (document: WorktreeMetaDocument): string | null => {
  if (document.format < 1 || document.format > WORKTREE_META_FORMAT) {
    return `format ${document.format}; Mend reads up to ${WORKTREE_META_FORMAT}`;
  }
  const kinds = new Map<string, string>();
  for (const entry of document.entries) {
    const bytesOfPath = bytesOfPair(entry.path, entry.raw_path);
    if (bytesOfPath === null || !isPlainRelative(bytesOfPath))
      return `path ${JSON.stringify(entry.path)}`;
    if (entry.kind !== "symlink" && entry.mode === undefined) {
      return `${JSON.stringify(entry.path)} has no mode`;
    }
    kinds.set(entry.path, entry.kind);
  }
  const isFile = (key: string) => kinds.get(key) === "file";
  for (const group of document.hardlinks ?? []) {
    if (group.length < 2 || !group.every(isFile)) {
      return `hardlink group ${JSON.stringify(group)} does not name files of the document`;
    }
  }
  for (const link of document.shared ?? []) {
    const member = bytesOfPair(link.member, link.raw_member);
    if (!isFile(link.path) || member === null || member.length === 0 || !isPlainRelative(member)) {
      return `shared link ${JSON.stringify(link)}`;
    }
  }
  // Each cross-class group: two or more distinct members (class and bytes), each a plain,
  // non-empty relative path whose raw bytes agree with its key.
  for (const group of document.cross_links ?? []) {
    const seen = new Set<string>();
    for (const link of group) {
      const member = bytesOfPair(link.member, link.raw_member);
      const id = member === null ? "" : `${link.class}:${member.toString("hex")}`;
      if (member === null || member.length === 0 || !isPlainRelative(member) || seen.has(id)) {
        return `cross-class link ${JSON.stringify(link)}`;
      }
      seen.add(id);
    }
    if (seen.size < 2) {
      return `cross-class link group ${JSON.stringify(group)} names fewer than two members`;
    }
  }
  return null;
};

/**
 * Establish that a workspace section's worktree metadata document restores, as sealantd's
 * materializer reads it: a format Mend reads, packs among the section's own, every chunk in one
 * of them, the chunks adding up to `size` bytes whose sha256 is `sha256`, and a document that
 * decodes under its own rules. Reads the listed packs' indexes and each chunk by ranged GET.
 * Answers the document (null when the section has none), for the caller to check it against the
 * worktree tree it applies to (`metaNamespaceProblem`).
 */
export const verifyWorktreeMeta = (
  section: WorkspaceSection,
  options?: { readonly sizes?: ReadonlyMap<string, number> },
): Effect.Effect<WorktreeMetaDocument | null, CaptureReadError, BlobStore> =>
  Effect.gen(function* () {
    const meta = section.worktree_meta;
    if (meta === undefined) return null;
    const key = `worktree_meta ${meta.sha256}`;
    const fail = (reason: string) => Effect.fail(new CaptureFormatError({ key, reason }));
    if (meta.format < 1 || meta.format > WORKTREE_META_FORMAT) {
      return yield* fail(`format ${meta.format}; Mend reads up to ${WORKTREE_META_FORMAT}`);
    }
    if (!Number.isSafeInteger(meta.size) || meta.size < 0) return yield* fail(`size ${meta.size}`);
    if (!HEX64.test(meta.sha256)) return yield* fail("sha256 is not a sha256 digest");
    const outside = meta.packs.filter((pack) => !section.packs.includes(pack));
    if (outside.length > 0) {
      return yield* fail(`packs not among the section's: ${outside.slice(0, 3).join(", ")}`);
    }
    const store = yield* BlobStore;
    const where = new Map<string, { readonly pack: string; readonly entry: PackIndexEntry }>();
    for (const pack of new Set(meta.packs)) {
      for (const entry of (yield* packEntriesOf(pack, options?.sizes?.get(pack))).values()) {
        if (!where.has(entry.hash)) where.set(entry.hash, { pack, entry });
      }
    }
    let total = 0;
    for (const hash of meta.chunks) {
      const location = where.get(hash);
      if (location === undefined) return yield* new ChunkNotFoundError({ hash });
      total += location.entry.size;
    }
    if (total !== meta.size) {
      return yield* fail(`its chunks hold ${total} bytes, the section says ${meta.size}`);
    }
    const parts: Array<Uint8Array> = [];
    for (const hash of meta.chunks) {
      const location = where.get(hash);
      if (location === undefined) return yield* new ChunkNotFoundError({ hash });
      const compressed = yield* store.getRange(
        location.pack,
        location.entry.offset,
        location.entry.length,
      );
      parts.push(yield* readChunk(location.pack, compressed, { ...location.entry, offset: 0 }));
    }
    const document = Buffer.concat(parts);
    const actual = yield* digestSliced("sha256", document);
    if (actual !== meta.sha256) {
      return yield* new CaptureIntegrityError({ key, expected: meta.sha256, actual });
    }
    const decoded = decodeMetaDocument(document);
    if ("problem" in decoded) return yield* fail(`document: ${decoded.problem}`);
    return decoded.document;
  });
