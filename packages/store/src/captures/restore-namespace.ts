import * as crypto from "node:crypto";

import { Effect, Clock } from "effect";

import { BlobStore } from "../blob-store.ts";
import {
  PASS_CHUNK_BYTES,
  passDirReader,
  sectionIdentity,
  withCaptureReadPass,
} from "./chunk-reads.ts";
import { captureSegments, entryAt, resolveCaptureFileEntry } from "./class-reads.ts";
import { readChunk } from "./codec.ts";
import { bytesOfPair, type DirEntry, keyOfBytes, SLASH } from "./dir-objects.ts";
import { CaptureFormatError, type CaptureReadError, ChunkNotFoundError } from "./keys.ts";
import type { CaptureClass, CaptureManifest, ChunkedSection } from "./manifest.ts";
import { cooperate } from "./object-checks.ts";
import { CaptureReadPass, type DirReader, type PackIndexEntry } from "./read-pass.ts";
import { PACK_INDEX_READS_IN_FLIGHT, packEntriesOf } from "./restorability.ts";
import {
  metaNamespaceProblem,
  type WorktreeMetaDocument,
  type WorktreeTreeKind,
} from "./worktree-meta.ts";

// ─── The namespace a restore lays down ──────────────────────────────────────

/**
 * `metaNamespaceProblem` over the namespace the restore actually lays down (review 2026-09-28 (7)
 * #9, (8) #8), in sealantd's order (`materialize.rs`): the git class checks out `raw_tree` when the
 * section has one (`rawTreeOf`), not the worktree tree; the workspace class is written over it —
 * a name it carries (`tree/<path>`) is what that class holds there, whatever the checkout wrote,
 * and a name it carries as anything but a directory removes every checkout path below it; the
 * bulk class writes only where the checkout tree has no such path; the document applies last.
 * `restoreTree` is every path of the restore tree (trees included), hex of its bytes → its kind and
 * object. Every name the document gives must also lie below directories: an ancestor the
 * namespace holds as a file, a symlink or a gitlink is a path the strict apply cannot create or
 * match (a directory it names there fails `NotADirectory`). The reason, or null when the document
 * applies.
 */
/** Every proper ancestor of `bytes`, outermost first. */
const ancestorsOf = (bytes: Buffer): Array<Buffer> => {
  const out: Array<Buffer> = [];
  for (let at = bytes.indexOf(SLASH); at > 0; at = bytes.indexOf(SLASH, at + 1)) {
    out.push(bytes.subarray(0, at));
  }
  return out;
};

/** A path's bytes as a quoted key, for a problem's words. */
const quotedPath = (bytes: Buffer) => JSON.stringify(keyOfBytes(bytes));

/**
 * What a complete restore lays down at a path before the worktree metadata document applies
 * (sealantd materializes the git class's checkout of `restoreTree`, then the workspace class's
 * `tree/…` overlay over it, then the bulk class where neither put anything): `effectiveKind` —
 * what is there, or null for nothing — and `effectiveFile` — the file there and where its bytes
 * come from (the checkout's blob, or a class member), or why it is not a file. The overlay wins
 * over the checkout, the checkout over the bulk, and an overlay entry that is not a directory
 * replaces everything below it.
 */
const makeRestoreNamespace = (
  manifest: CaptureManifest,
  restoreTree: ReadonlyMap<string, RestoreTreePath>,
) => {
  const members = makeClassMembers(manifest);
  const workspaceKinds = new Map<string, WorktreeTreeKind | null>();
  const workspaceKind = (bytes: Buffer) =>
    Effect.gen(function* () {
      const hex = bytes.toString("hex");
      const known = workspaceKinds.get(hex);
      if (known !== undefined) return known;
      const found = yield* members.kindOf("workspace", `tree/${keyOfBytes(bytes)}`);
      workspaceKinds.set(hex, found);
      return found;
    });
  const effective = new Map<string, WorktreeTreeKind | null>();
  /** What the restore leaves at `bytes` before the document applies; null: nothing. */
  const effectiveKind = (bytes: Buffer): Effect.Effect<WorktreeTreeKind | null, never, BlobStore> =>
    Effect.gen(function* () {
      const hex = bytes.toString("hex");
      const known = effective.get(hex);
      if (known !== undefined) return known;
      let found: WorktreeTreeKind | null = yield* workspaceKind(bytes);
      if (found === null) {
        let replaced = false;
        for (const ancestor of ancestorsOf(bytes)) {
          const over = yield* workspaceKind(ancestor);
          if (over !== null && over !== "dir") replaced = true;
        }
        const checkout = replaced ? undefined : restoreTree.get(hex)?.kind;
        found =
          checkout !== undefined
            ? checkout
            : replaced
              ? null
              : yield* members.kindOf("bulk", keyOfBytes(bytes));
      }
      effective.set(hex, found);
      return found;
    });
  /** The file the restore lays down at `bytes`, and where its bytes come from; or why none is. */
  const effectiveFile = (bytes: Buffer): Effect.Effect<RestoredFile | string, never, BlobStore> =>
    Effect.gen(function* () {
      for (const ancestor of ancestorsOf(bytes)) {
        const over = yield* effectiveKind(ancestor);
        if (over !== null && over !== "dir") {
          return `${quotedPath(bytes)} lies below ${quotedPath(ancestor)}, a ${over} in the files the restore lays down`;
        }
      }
      const kind = yield* effectiveKind(bytes);
      if (kind === null)
        return `${quotedPath(bytes)} is absent from the files the restore lays down`;
      if (kind !== "file")
        return `${quotedPath(bytes)} is a ${kind} in the files the restore lays down`;
      if ((yield* workspaceKind(bytes)) !== null) {
        const member = yield* members.fileOf("workspace", `tree/${keyOfBytes(bytes)}`);
        return typeof member === "string" ? member : { source: "class", member };
      }
      const checkout = restoreTree.get(bytes.toString("hex"));
      if (checkout !== undefined) return { source: "checkout", object: checkout.object };
      const member = yield* members.fileOf("bulk", keyOfBytes(bytes));
      return typeof member === "string" ? member : { source: "class", member };
    });
  return { members, effectiveKind, effectiveFile };
};

/** A file a restore lays down: the checkout's blob, or a class member's bytes. */
type RestoredFile =
  | { readonly source: "checkout"; readonly object: string }
  | { readonly source: "class"; readonly member: ClassMember };

/**
 * How files a restore lays down are compared: the checkout's objects are git's (sha1, or sha256
 * in a SHA-256 repository), so a class member is hashed as the git blob of the same bytes to
 * compare with one; class members alone compare by sha256.
 */
const restoredFileDigestOf = (
  files: ReadonlyArray<RestoredFile>,
): "sha256" | "git-sha1" | "git-sha256" => {
  const object = files.find((file) => file.source === "checkout");
  return object === undefined || object.source !== "checkout"
    ? "sha256"
    : object.object.length === 64
      ? "git-sha256"
      : "git-sha1";
};

export const restoreNamespaceProblem = (
  manifest: CaptureManifest,
  document: WorktreeMetaDocument,
  restoreTree: ReadonlyMap<string, RestoreTreePath>,
): Effect.Effect<string | null, never, BlobStore> =>
  Effect.gen(function* () {
    const { effectiveKind } = makeRestoreNamespace(manifest, restoreTree);
    const namespace = new Map<string, WorktreeTreeKind>();
    for (const entry of document.entries) {
      const bytes = bytesOfPair(entry.path, entry.raw_path);
      if (bytes === null || bytes.length === 0) continue;
      for (const ancestor of ancestorsOf(bytes)) {
        const over = yield* effectiveKind(ancestor);
        if (over !== null && over !== "dir") {
          return `${JSON.stringify(entry.path)} lies below ${JSON.stringify(keyOfBytes(ancestor))}, a ${over} in the namespace the restore lays down`;
        }
      }
      const found = yield* effectiveKind(bytes);
      if (found !== null) namespace.set(bytes.toString("hex"), found);
    }
    return metaNamespaceProblem(document, namespace, "the tree the restore checks out");
  });

/** An mtime as the exact text of its nanoseconds (a `bigint`, or a double's own digits). */
const exactMtime = (mtime: bigint | number): string =>
  typeof mtime === "bigint"
    ? mtime.toString()
    : Number.isSafeInteger(mtime)
      ? BigInt(mtime).toString()
      : String(mtime);

/** A tracked name of the document, as a node of `metaInodeProblem`'s inode groups. */
const trackedNode = (key: string) => `tracked:${key}`;
/** A class's name, as a node of `metaInodeProblem`'s inode groups. */
const memberNode = (cls: string, key: string, raw?: string) =>
  `${cls}:${bytesOfPair(key, raw)?.toString("hex") ?? key}`;

/** The inodes the document's links make: each name's group (`find`), and whether it has one. */
const inodeGroupsOf = (document: WorktreeMetaDocument) => {
  const parent = new Map<string, string>();
  const find = (node: string): string => {
    let root = node;
    while (true) {
      const up = parent.get(root);
      if (up === undefined || up === root) break;
      root = up;
    }
    parent.set(node, root);
    return root;
  };
  const union = (a: string, b: string) => {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent.set(ra, rb);
  };
  for (const group of document.hardlinks ?? []) {
    const [first, ...rest] = group;
    if (first === undefined) continue;
    for (const other of rest) union(trackedNode(first), trackedNode(other));
  }
  for (const link of document.shared ?? []) {
    union(trackedNode(link.path), memberNode(link.class, link.member, link.raw_member));
  }
  for (const group of document.cross_links ?? []) {
    const [first, ...rest] = group;
    if (first === undefined) continue;
    for (const other of rest) {
      union(
        memberNode(first.class, first.member, first.raw_member),
        memberNode(other.class, other.member, other.raw_member),
      );
    }
  }
  return { empty: parent.size === 0, has: (node: string) => parent.has(node), find };
};

/** A mode and an mtime one name promises its inode, as text two promises compare by. */
const inodePromise = (mode: number | undefined, mtime: bigint | number | string) =>
  `mode ${mode === undefined ? "unset" : (mode & 0o7777).toString(8)} mtime ${
    typeof mtime === "string" ? mtime : exactMtime(mtime)
  }`;

/** One promise a name makes its inode: the name (for the reason), and the promise. */
interface InodePromise {
  readonly node: string;
  readonly name: string;
  readonly promise: string;
}

/** The first two differing promises one inode group is given, as a reason; null when none. */
const promisesProblem = (
  groups: ReturnType<typeof inodeGroupsOf>,
  promises: ReadonlyArray<InodePromise>,
): string | null => {
  const promised = new Map<string, { readonly name: string; readonly promise: string }>();
  for (const { node, name, promise } of promises) {
    if (!groups.has(node)) continue;
    const group = groups.find(node);
    const first = promised.get(group);
    if (first === undefined) {
      promised.set(group, { name, promise });
      continue;
    }
    if (first.promise !== promise) {
      return `${first.name} and ${name} are one inode, promised ${first.promise} and ${promise}`;
    }
  }
  return null;
};

/** The promises the document's own tracked file entries make. */
const trackedPromises = (document: WorktreeMetaDocument): Array<InodePromise> =>
  document.entries
    .filter((entry) => entry.kind === "file")
    .map((entry) => ({
      node: trackedNode(entry.path),
      name: JSON.stringify(entry.path),
      promise: inodePromise(entry.mode, entry.mtime),
    }));

/**
 * Whether every inode the document declares shared is promised one mode and one mtime (review
 * 2026-09-28 (7) #10), over the document's own tracked entries. A tracked `hardlinks` group, a
 * `shared` link from a tracked file to another class's name and a `cross_links` group each say
 * their names are one inode; groups that share a name are one inode too. sealantd links them,
 * then settles each entry the document names in turn — every one on the same inode — so of two
 * entries that promise the inode different modes or mtimes, the later one is what the restore
 * leaves and the earlier promise is broken. `inodeMetadataProblem` adds the class entries'
 * promises. The reason, or null when every connected group is promised one mode and one mtime.
 */
export const metaInodeProblem = (document: WorktreeMetaDocument): string | null => {
  const groups = inodeGroupsOf(document);
  return groups.empty ? null : promisesProblem(groups, trackedPromises(document));
};

/**
 * `metaInodeProblem` with every class name a link makes part of an inode (review 2026-09-28 (8)
 * #9): the entry its class lays that name down with — its mode and its mtime, the resolved file's
 * for a hardlink member — promises the inode too. sealantd writes each class name with its own
 * entry, then links the group onto its first member, so a class promise that differs from
 * another name's is broken by the restore — a group with no tracked member included. A class
 * name that does not resolve to a file of its class is a problem as well (never sealed on). The
 * reason, or null when every connected group is promised one mode and one mtime.
 */
export const inodeMetadataProblem = (
  manifest: CaptureManifest,
  document: WorktreeMetaDocument,
): Effect.Effect<string | null, never, BlobStore> =>
  Effect.gen(function* () {
    const groups = inodeGroupsOf(document);
    if (groups.empty) return null;
    const members = makeClassMembers(manifest);
    const named = [...(document.shared ?? []), ...(document.cross_links ?? []).flat()].map(
      (link) => ({ cls: link.class, member: link.member, raw: link.raw_member }),
    );
    const promises = trackedPromises(document);
    const seen = new Set<string>();
    for (const { cls, member, raw } of named) {
      const node = memberNode(cls, member, raw);
      if (seen.has(node)) continue;
      seen.add(node);
      const laid = yield* members.laidDownOf(cls, member);
      if (typeof laid === "string") return laid;
      promises.push({
        node,
        name: `${cls} member ${JSON.stringify(member)}`,
        promise: inodePromise(laid.mode, laid.mtime),
      });
    }
    return promisesProblem(groups, promises);
  });

/**
 * Whether every cross-class hardlink group the document declares is one the restore makes
 * (review 2026-09-28 (5) #11). sealantd's `apply` links a group's members onto the first one it
 * finds, but a member that is missing, is not a file, or holds other bytes is left as its class
 * restored it — no error, and the declared topology silently not restored. A seal says every
 * section restores as captured, so before one is recorded each member must be a file (a plain
 * file, or a hardlink member resolving to one) in its class's section — the workspace class's
 * `tree/…`, `.git/…`, `harness/…` namespace, the bulk class's worktree-relative one — and every
 * member of a group must hold the same bytes: the same chunks, or, chunked differently, the same
 * sha256 read back from the packs. The reason, or null when every group restores.
 */
export const crossLinksProblem = (
  manifest: CaptureManifest,
  document: WorktreeMetaDocument,
): Effect.Effect<string | null, never, BlobStore> =>
  Effect.gen(function* () {
    const groups = document.cross_links ?? [];
    if (groups.length === 0) return null;
    const members = makeClassMembers(manifest);
    for (const group of groups) {
      const found: Array<ClassMember> = [];
      for (const link of group) {
        const member = yield* members.fileOf(link.class, link.member);
        if (typeof member === "string") return member;
        found.push(member);
      }
      const [first, ...rest] = found;
      if (first === undefined) continue;
      if (rest.some((other) => other.size !== first.size)) {
        return `cross-class link group ${JSON.stringify(group)}: members hold different sizes`;
      }
      if (rest.every((other) => other.chunks === first.chunks)) continue;
      // Chunked differently: the bytes themselves decide.
      const digests = new Set<string>();
      for (const member of found) {
        const digest = yield* members.digestOf(member, "sha256");
        if (digest === null) {
          return `${member.cls} member ${JSON.stringify(member.member)} does not read`;
        }
        digests.add(digest);
      }
      if (digests.size > 1) {
        return `cross-class link group ${JSON.stringify(group)}: members hold different bytes`;
      }
    }
    return null;
  });

/** One file a class carries, as `makeClassMembers` found it. */
interface ClassMember {
  readonly cls: CaptureClass;
  /** Its path in the class, as the class names it. */
  readonly member: string;
  readonly size: number;
  /** Its chunk hashes, joined: two members with the same list hold the same bytes. */
  readonly chunks: string;
  /** Its chunk hashes, in order. */
  readonly chunkList: ReadonlyArray<string>;
}

/**
 * Where every chunk of `section` is — hash → the listed pack holding it and its entry — from the
 * packs' indexes (`packEntriesOf`), once per pass.
 */
const sectionChunkLocations = (
  section: ChunkedSection,
): Effect.Effect<
  ReadonlyMap<string, { readonly pack: string; readonly entry: PackIndexEntry }>,
  CaptureReadError,
  BlobStore
> =>
  Effect.gen(function* () {
    const pass = yield* CaptureReadPass;
    const id = sectionIdentity(section);
    const known = pass?.locations.get(id);
    if (known !== undefined) return known;
    const packs = [...new Set(section.packs)];
    const indexes = yield* Effect.forEach(packs, (key) => packEntriesOf(key, undefined), {
      concurrency: PACK_INDEX_READS_IN_FLIGHT,
    });
    const where = new Map<string, { readonly pack: string; readonly entry: PackIndexEntry }>();
    for (const [at, pack] of packs.entries()) {
      for (const [hash, entry] of indexes[at] ?? []) {
        // First listing wins; a chunk in two packs carries the same bytes by definition.
        if (!where.has(hash)) where.set(hash, { pack, entry });
      }
      yield* cooperate;
    }
    pass?.locations.set(id, where);
    return where;
  });

/**
 * One chunk's bytes, decompressed and verified against its hash: a ranged read of its extent in
 * the pack — never the whole pack — kept for the rest of the pass while the pass's chunk budget
 * allows.
 */
const passChunk = (
  pack: string,
  entry: PackIndexEntry,
): Effect.Effect<Uint8Array, CaptureReadError, BlobStore> =>
  Effect.gen(function* () {
    const pass = yield* CaptureReadPass;
    const known = pass?.chunks.get(entry.hash);
    if (known !== undefined) return known;
    const store = yield* BlobStore;
    const compressed = yield* store.getRange(pack, entry.offset, entry.length);
    if (compressed.byteLength !== entry.length) {
      return yield* new CaptureFormatError({ key: pack, reason: "a chunk's extent was cut short" });
    }
    const bytes = yield* readChunk(pack, compressed, { ...entry, offset: 0 });
    if (pass !== null && pass.chunkBytes + bytes.byteLength <= PASS_CHUNK_BYTES) {
      pass.chunks.set(entry.hash, bytes);
      pass.chunkBytes += bytes.byteLength;
    }
    return bytes;
  });

/**
 * A class member's bytes hashed — sha256, or as the git blob object a checkout of the same bytes
 * is — chunk by chunk (`passChunk`), each verified against its hash, the total against the size
 * the member advertises.
 */
const memberDigest = (
  section: ChunkedSection,
  member: ClassMember,
  as: "sha256" | "git-sha1" | "git-sha256",
): Effect.Effect<string, CaptureReadError, BlobStore> =>
  Effect.gen(function* () {
    const where = yield* sectionChunkLocations(section);
    const hash = crypto.createHash(as === "git-sha1" ? "sha1" : "sha256");
    // A git blob object: `blob <size>\0` then the bytes.
    if (as !== "sha256") hash.update(`blob ${member.size}\u0000`);
    let read = 0;
    for (const chunk of member.chunkList) {
      const location = where.get(chunk);
      if (location === undefined) return yield* new ChunkNotFoundError({ hash: chunk });
      const bytes = yield* passChunk(location.pack, location.entry);
      hash.update(bytes);
      read += bytes.byteLength;
    }
    if (read !== member.size) {
      return yield* new CaptureFormatError({
        key: section.root,
        reason: `${member.member}: read ${read} bytes, entry says ${member.size}`,
      });
    }
    return hash.digest("hex");
  });

/**
 * Member digests an earlier pass took (`digestOf`), by how the digest was taken and the chunks it
 * hashes. Every chunk read for one is checked against the hash that names it (`readChunk`), so a
 * digest is a fact about that list of chunk hashes, whatever store or pack the bytes came from,
 * and it never lapses. Before 2026-10-02 it was held as a proof about the packs and lapsed with
 * `proofStands`, so every seal in the 20 minutes after a start hashed every linked member again.
 * That the chunks are still in packs the section lists is asked each time (`packsHolding`); that
 * those packs still hold them is the seal's read-back. Bounded, the oldest dropped first.
 */
const MEMBER_DIGESTS_KEPT = 200_000;
const memberDigestProofs = new Map<string, { readonly digest: string; readonly atMs: number }>();

const rememberMemberDigest = (
  proofId: string,
  proof: { readonly digest: string; readonly atMs: number },
) => {
  memberDigestProofs.delete(proofId);
  memberDigestProofs.set(proofId, proof);
  for (const oldest of memberDigestProofs.keys()) {
    if (memberDigestProofs.size <= MEMBER_DIGESTS_KEPT) break;
    memberDigestProofs.delete(oldest);
  }
};

/** The packs holding `chunks`, in the order first read, each once; null when one is in none. */
const packsHolding = (
  where: ReadonlyMap<string, { readonly pack: string; readonly entry: PackIndexEntry }>,
  chunks: ReadonlyArray<string>,
): ReadonlyArray<string> | null => {
  const packs = new Set<string>();
  for (const chunk of chunks) {
    const location = where.get(chunk);
    if (location === undefined) return null;
    packs.add(location.pack);
  }
  return [...packs];
};

/**
 * The files a manifest's chunked classes carry, as a restore lays them down: `fileOf` finds a
 * member (a plain file, or a hardlink member resolving to one) in its class's section — the
 * workspace class's `tree/…`, `.git/…`, `harness/…` namespace, the bulk class's
 * worktree-relative one — or says why it is not one; `digestOf` reads its bytes back and hashes
 * them (sha256, or as the git blob object a checkout of the same bytes is). Dir readers are made
 * once per class.
 */
const makeClassMembers = (manifest: CaptureManifest) => {
  const readers = new Map<CaptureClass, DirReader>();
  const fileOf = (
    cls: CaptureClass,
    member: string,
  ): Effect.Effect<ClassMember | string, never, BlobStore> =>
    Effect.gen(function* () {
      const named = `${cls} member ${JSON.stringify(member)}`;
      const section = manifest.sections[cls];
      if (section === "pending") return `${named}: its class is pending`;
      const segments = captureSegments(member);
      if (segments === null || section.root === "") return `${named} is not in its class`;
      const reader =
        readers.get(cls) ?? (yield* passDirReader(section).pipe(Effect.orElseSucceed(() => null)));
      if (reader === null) return `${named}: its class's dir objects do not read`;
      readers.set(cls, reader);
      const entry = yield* entryAt(reader, section.root, segments).pipe(
        Effect.orElseSucceed(() => null),
      );
      if (entry === null || (entry.kind !== "file" && entry.kind !== "hardlink-group")) {
        return `${named} is not a file of its class`;
      }
      const holder = yield* resolveCaptureFileEntry(
        reader,
        section.root,
        segments.join("/"),
        entry,
      ).pipe(Effect.orElseSucceed(() => null));
      if (holder === null) return `${named} does not resolve to a file of its class`;
      return {
        cls,
        member: segments.join("/"),
        size: holder.size,
        chunks: (holder.chunks ?? []).join(","),
        chunkList: holder.chunks ?? [],
      };
    });
  /**
   * The entry `member`'s class lays that name down with — the resolved file's, for a hardlink
   * member — or why it is not a file of its class.
   */
  const laidDownOf = (
    cls: CaptureClass,
    member: string,
  ): Effect.Effect<DirEntry | string, never, BlobStore> =>
    Effect.gen(function* () {
      const named = `${cls} member ${JSON.stringify(member)}`;
      const section = manifest.sections[cls];
      if (section === "pending") return `${named}: its class is pending`;
      const segments = captureSegments(member);
      if (segments === null || section.root === "") return `${named} is not in its class`;
      const reader =
        readers.get(cls) ?? (yield* passDirReader(section).pipe(Effect.orElseSucceed(() => null)));
      if (reader === null) return `${named}: its class's dir objects do not read`;
      readers.set(cls, reader);
      const entry = yield* entryAt(reader, section.root, segments).pipe(
        Effect.orElseSucceed(() => null),
      );
      if (entry === null || (entry.kind !== "file" && entry.kind !== "hardlink-group")) {
        return `${named} is not a file of its class`;
      }
      const holder = yield* resolveCaptureFileEntry(
        reader,
        section.root,
        segments.join("/"),
        entry,
      ).pipe(Effect.orElseSucceed(() => null));
      return holder ?? `${named} does not resolve to a file of its class`;
    });
  /** What `member` is in its class, as a restore lays it down; null when the class has no such name. */
  const kindOf = (
    cls: CaptureClass,
    member: string,
  ): Effect.Effect<WorktreeTreeKind | null, never, BlobStore> =>
    Effect.gen(function* () {
      const section = manifest.sections[cls];
      if (section === "pending") return null;
      const segments = captureSegments(member);
      if (segments === null || section.root === "") return null;
      const reader =
        readers.get(cls) ?? (yield* passDirReader(section).pipe(Effect.orElseSucceed(() => null)));
      if (reader === null) return null;
      readers.set(cls, reader);
      const entry = yield* entryAt(reader, section.root, segments).pipe(
        Effect.orElseSucceed(() => null),
      );
      if (entry === null) return null;
      return entry.kind === "hardlink-group" ? "file" : entry.kind;
    });
  const digestOf = (
    member: ClassMember,
    as: "sha256" | "git-sha1" | "git-sha256",
  ): Effect.Effect<string | null, never, BlobStore> =>
    withCaptureReadPass(
      Effect.gen(function* () {
        const pass = yield* CaptureReadPass;
        const section = manifest.sections[member.cls];
        if (pass === null || section === "pending") return null;
        // Two members with one chunk list hold one set of bytes: hashed once per pass.
        const memo = `${as}\u0000${member.size}\u0000${member.chunks}`;
        if (pass.digests.has(memo)) return pass.digests.get(memo) ?? null;
        // Hashed in an earlier pass, and its chunks are in packs this section lists.
        const where = yield* sectionChunkLocations(section).pipe(Effect.orElseSucceed(() => null));
        const packs = where === null ? null : packsHolding(where, member.chunkList);
        const proofId = packs === null ? null : memo;
        const proven = proofId === null ? undefined : memberDigestProofs.get(proofId);
        if (proven !== undefined) {
          pass.digests.set(memo, proven.digest);
          return proven.digest;
        }
        const atMs = yield* Clock.currentTimeMillis;
        const digest = yield* memberDigest(section, member, as).pipe(
          Effect.orElseSucceed(() => null),
        );
        pass.digests.set(memo, digest);
        if (digest !== null && proofId !== null) {
          rememberMemberDigest(proofId, { digest, atMs });
        }
        return digest;
      }),
    );
  return { fileOf, laidDownOf, kindOf, digestOf };
};

/** A path of the tree a restore checks out: what it is, and the object git holds for it. */
export interface RestoreTreePath {
  readonly kind: WorktreeTreeKind;
  readonly object: string;
}

/**
 * Whether the tracked-side link topology the worktree metadata document declares is one the
 * complete restore makes (review 2026-09-28 (6) #10), over the files that restore lays down
 * (`makeRestoreNamespace`: the checkout of `restoreTree` — every path of the tree it checks out
 * (`rawTreeOf`), hex of its bytes → its kind and git object — the workspace class's overlay over
 * it and the bulk class where neither put anything; review 2026-09-28 (9) #7):
 * - each `hardlinks` group is files the restore lays down with the same bytes: every member a
 *   file there, every member the same bytes — sealantd relinks later members onto the first, so a
 *   member holding other bytes (in the checkout, or laid over it by the overlay) would be replaced
 *   by the first's;
 * - each `shared` link names a file the restore lays down and a file its class carries holding
 *   the same bytes (a member the class does not carry, or one holding other bytes, is a link the
 *   restore cannot make).
 * `cross_links` are checked by `crossLinksProblem`. The reason, or null when every link restores.
 */
export const linkTopologyProblem = (
  manifest: CaptureManifest,
  document: WorktreeMetaDocument,
  restoreTree: ReadonlyMap<string, RestoreTreePath>,
): Effect.Effect<string | null, never, BlobStore> =>
  Effect.gen(function* () {
    const { members, effectiveFile } = makeRestoreNamespace(manifest, restoreTree);
    const laidDown = (key: string, raw?: string) =>
      Effect.gen(function* () {
        const bytes = bytesOfPair(key, raw);
        if (bytes === null || bytes.length === 0) return `path ${JSON.stringify(key)}`;
        return yield* effectiveFile(bytes);
      });
    const bytesIdOf = (file: RestoredFile, as: "sha256" | "git-sha1" | "git-sha256") =>
      file.source === "checkout" ? Effect.succeed(file.object) : members.digestOf(file.member, as);
    for (const group of document.hardlinks ?? []) {
      const files: Array<RestoredFile> = [];
      for (const member of group) {
        const found = yield* laidDown(member);
        if (typeof found === "string") return `hardlink group ${JSON.stringify(group)}: ${found}`;
        files.push(found);
      }
      const as = restoredFileDigestOf(files);
      const ids = new Set<string>();
      for (const file of files) {
        const id = yield* bytesIdOf(file, as);
        if (id === null) return `hardlink group ${JSON.stringify(group)}: a member does not read`;
        ids.add(id);
      }
      if (ids.size > 1) {
        return `hardlink group ${JSON.stringify(group)}: members hold different bytes in the files the restore lays down`;
      }
    }
    for (const link of document.shared ?? []) {
      const named = `shared link ${JSON.stringify(link)}`;
      const tracked = yield* laidDown(link.path);
      if (typeof tracked === "string") return `${named}: ${tracked}`;
      const memberKey = bytesOfPair(link.member, link.raw_member);
      if (memberKey === null) return `${named}: its member does not decode`;
      const member = yield* members.fileOf(link.class, keyOfBytes(memberKey));
      if (typeof member === "string") return `${named}: ${member}`;
      const as = restoredFileDigestOf([tracked]);
      const trackedId = yield* bytesIdOf(tracked, as);
      if (trackedId === null) return `${named}: ${JSON.stringify(link.path)} does not read`;
      const digest = yield* members.digestOf(member, as);
      if (digest === null) return `${named}: its member does not read`;
      if (digest !== trackedId) {
        return `${named}: its member holds other bytes than ${JSON.stringify(link.path)}`;
      }
    }
    return null;
  });

/** `""` or a relative path of normal components (sealantd `worktree_meta.rs` `is_plain_relative`). */
export const isPlainRelative = (bytes: Buffer): boolean => {
  if (bytes.length === 0) return true;
  let start = 0;
  for (let at = 0; at <= bytes.length; at += 1) {
    if (at < bytes.length && bytes[at] !== SLASH) continue;
    const component = bytes.subarray(start, at);
    if (
      component.length === 0 ||
      component.includes(0) ||
      (component.length === 1 && component[0] === 0x2e) ||
      (component.length === 2 && component[0] === 0x2e && component[1] === 0x2e)
    ) {
      return false;
    }
    start = at + 1;
  }
  return true;
};
