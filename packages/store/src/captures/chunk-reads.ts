import { Effect, Clock } from "effect";

import { BlobStore } from "../blob-store.ts";
import { decodeDirObject, readChunk, readPackIndex } from "./codec.ts";
import type { DirEntry, DirObject } from "./dir-objects.ts";
import { CaptureFormatError, type CaptureReadError, ChunkNotFoundError, HEX64 } from "./keys.ts";
import {
  type ChunkedSection,
  dirPacksOf,
  FORMAT_DIR_OBJECTS,
  sectionFormatOf,
} from "./manifest.ts";
import { cooperate, rememberContentVerified, verifyDigest } from "./object-checks.ts";
import {
  CaptureReadPass,
  type CaptureReadPassState,
  type ChunkSource,
  type DirReader,
  type PackIndexEntry,
  proofKey,
  proofStands,
} from "./read-pass.ts";

// ─── Chunk resolution across a manifest's packs ─────────────────────────────

/**
 * Index every pack a section lists (a chunk may sit in any of them, across epochs) and serve
 * chunks from at most `maxResident` fully fetched packs at a time, least recently used first.
 * Packs are sha256-verified on fetch, so a prior epoch's bytes are trusted only by content.
 */
export const makeChunkSource = (
  packKeys: ReadonlyArray<string>,
  options?: { readonly maxResident?: number },
): Effect.Effect<ChunkSource, CaptureReadError, BlobStore> =>
  Effect.gen(function* () {
    const store = yield* BlobStore;
    const maxResident = Math.max(1, options?.maxResident ?? 4);
    const where = new Map<string, { readonly pack: string; readonly entry: PackIndexEntry }>();
    const resident = new Map<string, Uint8Array>();

    const fetchPack = (key: string) =>
      Effect.gen(function* () {
        const atMs = yield* Clock.currentTimeMillis;
        const bytes = yield* store.get(key);
        yield* verifyDigest(key, bytes);
        rememberContentVerified(store, key, atMs);
        resident.delete(key);
        resident.set(key, bytes);
        while (resident.size > maxResident) {
          const oldest = resident.keys().next().value;
          if (oldest === undefined) break;
          resident.delete(oldest);
        }
        return bytes;
      });

    for (const key of packKeys) {
      const bytes = yield* fetchPack(key);
      const entries = yield* readPackIndex(key, bytes);
      for (const entry of entries) {
        // First listing wins; a chunk present in two packs carries the same bytes by definition.
        if (!where.has(entry.hash)) where.set(entry.hash, { pack: key, entry });
      }
    }

    const locate = (hash: string) => where.get(hash) ?? null;

    const chunk = (hash: string) =>
      Effect.gen(function* () {
        const location = where.get(hash);
        if (location === undefined) return yield* new ChunkNotFoundError({ hash });
        const cached = resident.get(location.pack);
        if (cached !== undefined) {
          // Touch: most recently used goes to the back of the map.
          resident.delete(location.pack);
          resident.set(location.pack, cached);
        }
        const bytes = cached ?? (yield* fetchPack(location.pack));
        return yield* readChunk(location.pack, bytes, location.entry);
      });

    return { chunk, locate };
  });

interface OpenedPack {
  readonly bytes: Uint8Array;
  readonly entries: ReadonlyArray<PackIndexEntry>;
  /** When the bytes were read from the store (ms), for `proofStands`. */
  readonly atMs: number;
}

/** The pass's chunk source for `section`'s packs, made once per pass; a fresh one outside a pass. */
export const passChunkSource = (
  section: ChunkedSection,
): Effect.Effect<ChunkSource, CaptureReadError, BlobStore> =>
  Effect.gen(function* () {
    const pass = yield* CaptureReadPass;
    if (pass === null) return yield* makeChunkSource(section.packs);
    const id = section.packs.join(",");
    const known = pass.chunkSources.get(id);
    if (known !== undefined) return known;
    const source = yield* makeChunkSource(section.packs);
    pass.chunkSources.set(id, source);
    return source;
  });

/** How many decompressed chunk bytes a pass keeps for member digests. */
export const PASS_CHUNK_BYTES = 64 * 1024 * 1024;

/**
 * Run `self` as one verification pass (`CaptureReadPassState`) over the current store — or inside
 * the pass already running, when there is one.
 */
export const withCaptureReadPass = <A, E, R>(
  self: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R | BlobStore> =>
  Effect.gen(function* () {
    const current = yield* CaptureReadPass;
    const store = yield* BlobStore;
    if (current !== null && current.store === store.identity) return yield* self;
    const pass: CaptureReadPassState = {
      store: store.identity,
      startedAtMs: yield* Clock.currentTimeMillis,
      dirReaders: new Map(),
      indexes: new Map(),
      locations: new Map(),
      chunks: new Map(),
      chunkBytes: 0,
      digests: new Map(),
      chunkSources: new Map(),
    };
    return yield* Effect.provideService(self, CaptureReadPass, pass);
  });

// ─── Dir objects across a section's formats ─────────────────────────────────

/** What names a chunked section's contents: its root, its packs and its dir packs. */
export const sectionIdentity = (section: ChunkedSection): string =>
  [section.root, section.packs.join(","), dirPacksOf(section).join(",")].join("\u0000");

/** The pass's reader for `section`'s dir objects, made once per pass; a fresh one outside a pass. */
export const passDirReader = (
  section: ChunkedSection,
): Effect.Effect<DirReader, CaptureReadError, BlobStore> =>
  Effect.gen(function* () {
    const pass = yield* CaptureReadPass;
    if (pass === null) return yield* makeDirReader(section);
    const id = sectionIdentity(section);
    const known = pass.dirReaders.get(id);
    if (known !== undefined) return known;
    const reader = yield* makeDirReader(section);
    pass.dirReaders.set(id, reader);
    return reader;
  });

/**
 * Dir packs already fetched, by store and key. A pack key is the sha256 of its bytes and every
 * pack is verified against it on fetch; an entry stands while `proofStands`. The cache is bounded
 * by bytes and drops the least recently used pack first. A restore, a harvest listing and the
 * file reads after it share one fetch of each dir pack instead of one per call.
 */
const DIR_PACK_CACHE_BYTES = 64 * 1024 * 1024;
const dirPackCache = new Map<string, OpenedPack>();
let dirPackCacheBytes = 0;

const rememberDirPack = (key: string, pack: OpenedPack) => {
  if (pack.bytes.byteLength > DIR_PACK_CACHE_BYTES) return;
  const previous = dirPackCache.get(key);
  if (previous !== undefined) {
    dirPackCache.delete(key);
    dirPackCacheBytes -= previous.bytes.byteLength;
  }
  dirPackCache.set(key, pack);
  dirPackCacheBytes += pack.bytes.byteLength;
  for (const [oldest, held] of dirPackCache) {
    if (dirPackCacheBytes <= DIR_PACK_CACHE_BYTES) break;
    dirPackCache.delete(oldest);
    dirPackCacheBytes -= held.bytes.byteLength;
  }
};

/** Fetch (or reuse) one dir pack: verified against its key, its trailing index read. */
const openDirPack = (key: string): Effect.Effect<OpenedPack, CaptureReadError, BlobStore> =>
  Effect.gen(function* () {
    const store = yield* BlobStore;
    const cacheKey = proofKey(store, key);
    const cached = dirPackCache.get(cacheKey);
    if (cached !== undefined && (yield* proofStands(store, key, cached.atMs))) {
      // Touch: most recently used goes to the back of the map.
      dirPackCache.delete(cacheKey);
      dirPackCache.set(cacheKey, cached);
      return cached;
    }
    const atMs = yield* Clock.currentTimeMillis;
    const bytes = yield* store.get(key);
    yield* verifyDigest(key, bytes);
    rememberContentVerified(store, key, atMs);
    const entries = yield* readPackIndex(key, bytes);
    const opened = { bytes, entries, atMs };
    rememberDirPack(cacheKey, opened);
    return opened;
  });

/** How many decoded dir entries one format-2 reader keeps (`makeDirReader`). */
const DECODED_DIR_ENTRIES = 2_000_000;

/** How many dir packs are fetched at once (sealantd's materializer fetches eight at a time). */
const DIR_PACK_GETS_IN_FLIGHT = 8;

/**
 * A reader for one section's dir objects. Format 1 GETs each dir object by its key as the walk
 * reaches it. Format 2 fetches every dir pack the section lists up front (in parallel, each at
 * most once, cached across readers) and resolves digests through their trailing indexes; a
 * digest no listed pack holds is a malformed capture, never a guess.
 */
export const makeDirReader = (
  section: ChunkedSection,
): Effect.Effect<DirReader, CaptureReadError, BlobStore> =>
  Effect.gen(function* () {
    const store = yield* BlobStore;
    if (sectionFormatOf(section) === FORMAT_DIR_OBJECTS) {
      const read = (key: string) =>
        Effect.gen(function* () {
          const bytes = yield* store.get(key);
          yield* verifyDigest(key, bytes);
          return yield* decodeDirObject(key, bytes);
        });
      return { read };
    }
    const packKeys = [...new Set(dirPacksOf(section))];
    const opened = yield* Effect.forEach(packKeys, openDirPack, {
      concurrency: DIR_PACK_GETS_IN_FLIGHT,
    });
    const where = new Map<string, { readonly key: string; readonly entry: PackIndexEntry }>();
    for (const [at, key] of packKeys.entries()) {
      for (const entry of opened[at]?.entries ?? []) {
        // First listing wins; a dir object in two packs carries the same bytes by definition.
        if (!where.has(entry.hash)) where.set(entry.hash, { key, entry });
      }
      yield* cooperate;
    }
    const bytesOf = new Map(packKeys.map((key, at) => [key, opened[at]?.bytes] as const));
    // Decoded dir objects by digest (alpha, Mend 0.34.2): every lookup by path walks from the
    // root, and a seal's link checks look up thousands of members, so without it each lookup
    // decompressed, hashed and decoded every dir on its path again — a `node_modules/.pnpm` of
    // a thousand entries once per member. The bytes are the dir packs this reader already holds,
    // verified against the digest the first time; the same digest decodes the same.
    const decoded = new Map<string, DirObject>();
    let decodedEntries = 0;
    const read = (digest: string) =>
      Effect.gen(function* () {
        yield* cooperate;
        const known = decoded.get(digest);
        if (known !== undefined) return known;
        if (!HEX64.test(digest)) {
          return yield* new CaptureFormatError({
            key: digest,
            reason: "a format-2 section names dir objects by sha256 digest, not by key",
          });
        }
        const location = where.get(digest);
        const pack = location === undefined ? undefined : bytesOf.get(location.key);
        if (location === undefined || pack === undefined) {
          return yield* new CaptureFormatError({
            key: digest,
            reason: `dir object ${digest} is in no dir pack the section lists`,
          });
        }
        // `readChunk` verifies the bytes against the entry's hash, which is the digest asked.
        const bytes = yield* readChunk(location.key, pack, location.entry);
        const entries = yield* decodeDirObject(digest, bytes);
        if (decodedEntries + entries.length <= DECODED_DIR_ENTRIES) {
          decoded.set(digest, entries);
          decodedEntries += entries.length;
        }
        return entries;
      });
    return { read };
  });

/**
 * Whether any dir object of a section names an entry by raw bytes (`raw_name` / `raw_target`):
 * a reader that ignores those fields would lay down the escaped key instead. Walks every dir
 * object; stops at the first one found.
 */
export const sectionHoldsRawNames = (
  section: ChunkedSection,
): Effect.Effect<boolean, CaptureReadError, BlobStore> =>
  sectionHoldsEntry(
    section,
    (entry) => entry.raw_name !== undefined || entry.raw_target !== undefined,
  );

/** Whether any dir entry of `section`, walked from its root, is one `holds` says. */
export const sectionHoldsEntry = (
  section: ChunkedSection,
  holds: (entry: DirEntry) => boolean,
): Effect.Effect<boolean, CaptureReadError, BlobStore> =>
  Effect.gen(function* () {
    if (section.root === "") return false;
    const dirs = yield* makeDirReader(section);
    const visited = new Set<string>();
    const queue = [section.root];
    while (queue.length > 0) {
      const ref = queue.pop();
      if (ref === undefined) break;
      if (visited.has(ref)) continue;
      visited.add(ref);
      for (const entry of yield* dirs.read(ref)) {
        if (holds(entry)) return true;
        if (entry.kind === "dir" && entry.child !== undefined) queue.push(entry.child);
      }
    }
    return false;
  });
