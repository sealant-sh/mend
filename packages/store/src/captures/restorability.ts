import { Effect, Clock, Semaphore, Exit, Schema, Result } from "effect";

import { BlobStore, BlobNotFoundError } from "../blob-store.ts";
import { PACK_VERIFY_WORKERS, verifyPackOnWorker } from "../pack-verify-pool.ts";
import { passDirReader } from "./chunk-reads.ts";
import { captureSegments, entryAt } from "./class-reads.ts";
import { readChunk, readPackIndex, readPackIndexRemote } from "./codec.ts";
import {
  type DirEntry,
  nameBytesOf,
  pathSegmentBytes,
  symlinkTargetBytesOf,
} from "./dir-objects.ts";
import {
  CaptureFormatError,
  CaptureIntegrityError,
  type CaptureReadError,
  contentDigestOfKey,
  digestOfKey,
} from "./keys.ts";
import type { ChunkedSection } from "./manifest.ts";
import { cooperate, rememberContentVerified, verifyDigest } from "./object-checks.ts";
import { CaptureReadPass, type PackIndexEntry, proofKey, proofStands } from "./read-pass.ts";

// ─── Restorability ──────────────────────────────────────────────────────────

/**
 * Pack index entries by hash, per store and pack key, while the read stands (`proofStands`);
 * bounded by entries, the least recently used pack dropped first. A register whose section
 * re-lists its parent's packs reads only the new packs' indexes.
 */
const PACK_INDEX_CACHE_ENTRIES = 1_000_000;
interface PackIndexRead {
  readonly entries: ReadonlyMap<string, PackIndexEntry>;
  readonly atMs: number;
}
const packIndexCache = new Map<string, PackIndexRead>();
let packIndexCacheEntries = 0;

const rememberPackIndex = (cacheKey: string, read: PackIndexRead) => {
  if (read.entries.size > PACK_INDEX_CACHE_ENTRIES) return;
  const previous = packIndexCache.get(cacheKey);
  if (previous !== undefined) {
    packIndexCache.delete(cacheKey);
    packIndexCacheEntries -= previous.entries.size;
  }
  packIndexCache.set(cacheKey, read);
  packIndexCacheEntries += read.entries.size;
  for (const [oldest, held] of packIndexCache) {
    if (packIndexCacheEntries <= PACK_INDEX_CACHE_ENTRIES) break;
    packIndexCache.delete(oldest);
    packIndexCacheEntries -= held.entries.size;
  }
};

/** Index entries by hash (first listing wins; a chunk twice in one pack is the same bytes). */
const entriesByHash = (
  entries: ReadonlyArray<PackIndexEntry>,
): ReadonlyMap<string, PackIndexEntry> => {
  const byHash = new Map<string, PackIndexEntry>();
  for (const entry of entries) if (!byHash.has(entry.hash)) byHash.set(entry.hash, entry);
  return byHash;
};

/** A pack's index as read at `atMs` — from its whole bytes, or its trailing index. */
const notePackIndex = (
  store: typeof BlobStore.Service,
  key: string,
  entries: ReadonlyMap<string, PackIndexEntry>,
  atMs: number,
): Effect.Effect<void> =>
  Effect.gen(function* () {
    rememberPackIndex(proofKey(store, key), { entries, atMs });
    const pass = yield* CaptureReadPass;
    if (pass !== null && pass.store === store.identity) pass.indexes.set(key, entries);
  });

/** One pack's index entries by hash, from its trailing index (ranged reads; cached by key). */
export const packEntriesOf = (
  key: string,
  knownSize: number | undefined,
): Effect.Effect<ReadonlyMap<string, PackIndexEntry>, CaptureReadError, BlobStore> =>
  Effect.gen(function* () {
    const store = yield* BlobStore;
    const pass = yield* CaptureReadPass;
    const inPass =
      pass !== null && pass.store === store.identity ? pass.indexes.get(key) : undefined;
    if (inPass !== undefined) return inPass;
    const cacheKey = proofKey(store, key);
    const cached = packIndexCache.get(cacheKey);
    if (cached !== undefined && (yield* proofStands(store, key, cached.atMs))) {
      packIndexCache.delete(cacheKey);
      packIndexCache.set(cacheKey, cached);
      if (pass !== null && pass.store === store.identity) pass.indexes.set(key, cached.entries);
      return cached.entries;
    }
    const atMs = yield* Clock.currentTimeMillis;
    const size = knownSize ?? (yield* store.head(key))?.size;
    if (size === undefined) return yield* new BlobNotFoundError({ key });
    const entries = entriesByHash(yield* readPackIndexRemote(key, size));
    yield* notePackIndex(store, key, entries, atMs);
    return entries;
  });

/**
 * Pack keys whose every chunk was decompressed and hashed (`verifyPackPayloads`), by store and
 * key, with when the bytes were read. Bounded, the oldest dropped first.
 *
 * What was proven is about bytes: these bytes hash to the key's digest, and every chunk in them
 * decodes. Whatever is stored under the key later either is those bytes or does not hash to the
 * key. So for a key whose name is its digest the proof never lapses, and what a seal still has to
 * establish is only that the stored object hashes to its name once nothing can replace it
 * (`storedCaptureProblem`, which every seal on a store that replaces objects waits for). Before
 * 2026-10-02 the proof lapsed with `proofStands`, and every seal in the 20 minutes after a start
 * decompressed every pack again. A key that names no digest keeps the old rule.
 */
const PAYLOAD_VERIFIED_KEYS = 200_000;
const payloadVerified = new Map<string, number>();

const rememberPayloadVerified = (cacheKey: string, atMs: number) => {
  payloadVerified.delete(cacheKey);
  payloadVerified.set(cacheKey, atMs);
  for (const oldest of payloadVerified.keys()) {
    if (payloadVerified.size <= PAYLOAD_VERIFIED_KEYS) break;
    payloadVerified.delete(oldest);
  }
};

/**
 * Establish that every chunk of every pack in `keys` is readable, without restoring anything:
 * the pack's bytes hash to its key, its index lies inside it, and every entry decompresses to
 * the size it states and hashes to the chunk it names (`readChunk`). What a restore needs of the
 * bytes, where `verifySectionRestorable` checks only the indexes: a pack can carry a valid index
 * and the right key while a frame inside it does not decode (review 2026-09-28 (4) #13). Packs
 * are read one at a time; a key verified before is not read again.
 */
export const verifyPackPayloads = (
  keys: ReadonlyArray<string>,
): Effect.Effect<
  { readonly packs: number; readonly chunks: number },
  CaptureReadError,
  BlobStore
> =>
  Effect.gen(function* () {
    const store = yield* BlobStore;
    let packs = 0;
    let chunks = 0;
    yield* Effect.forEach(
      [...new Set(keys)],
      (key) =>
        Effect.gen(function* () {
          const cacheKey = proofKey(store, key);
          const proven = Effect.gen(function* () {
            const verifiedAt = payloadVerified.get(cacheKey);
            // Never a pack index key: its name is its pack's digest, not its own bytes'
            // (Astra review, 2026-10-02).
            return (
              verifiedAt !== undefined &&
              (contentDigestOfKey(key) !== null || (yield* proofStands(store, key, verifiedAt)))
            );
          });
          if (yield* proven) return;
          // Another caller is verifying this very pack (a register's warm-up, a retry): its
          // answer is this one's. One that failed or was cut short is done again here.
          const running = payloadsInFlight.get(cacheKey);
          if (running !== undefined && (yield* Effect.promise(() => running)) && (yield* proven)) {
            return;
          }
          const { promise, resolve } = Promise.withResolvers<boolean>();
          payloadsInFlight.set(cacheKey, promise);
          yield* Effect.gen(function* () {
            const atMs = yield* Clock.currentTimeMillis;
            const entries = yield* verifyPackBytes(key, yield* store.get(key)).pipe(
              // The worker could not run the check (it would not start, it died): that says
              // nothing about the pack. Read again and checked here, as before there were
              // workers.
              Effect.catchTag("PackWorkerUnavailable", () =>
                store.get(key).pipe(Effect.flatMap((bytes) => verifyPackBytesHere(key, bytes))),
              ),
            );
            rememberContentVerified(store, key, atMs);
            chunks += entries.length;
            packs += 1;
            rememberPayloadVerified(cacheKey, atMs);
            // Its index, read from the very bytes just verified: a member lookup later in the
            // pass does not read it again.
            yield* notePackIndex(store, key, entriesByHash(entries), atMs);
          }).pipe(
            // Every caller's packs in memory at once are bounded together, not per call.
            Semaphore.withPermit(packVerifications),
            Effect.onExit((exit) =>
              Effect.sync(() => {
                if (payloadsInFlight.get(cacheKey) === promise) payloadsInFlight.delete(cacheKey);
                resolve(Exit.isSuccess(exit));
              }),
            ),
          );
        }),
      { concurrency: PACK_VERIFY_WORKERS, discard: true },
    );
    return { packs, chunks };
  });

/** Pack verifications under way, by store and key, each answering whether it passed. */
const payloadsInFlight = new Map<string, Promise<boolean>>();

/** Packs held in memory for verification at once, whoever asked. */
const packVerifications: Semaphore.Semaphore = Semaphore.makeUnsafe(PACK_VERIFY_WORKERS);

/** The worker pool could not run a check; nothing was observed about the pack. */
class PackWorkerUnavailable extends Schema.TaggedError<PackWorkerUnavailable>()(
  "PackWorkerUnavailable",
  { reason: Schema.String },
) {}

/** One pack verified on this thread: its digest, its index, every chunk (`readChunk`). */
const verifyPackBytesHere = (
  key: string,
  bytes: Uint8Array,
): Effect.Effect<ReadonlyArray<PackIndexEntry>, CaptureFormatError | CaptureIntegrityError> =>
  Effect.gen(function* () {
    yield* verifyDigest(key, bytes);
    const entries = yield* readPackIndex(key, bytes);
    for (const entry of entries) yield* readChunk(key, bytes, entry);
    return entries;
  });

/**
 * One pack verified on a worker thread (`pack-verify-pool.ts`): the same checks as
 * `verifyPackBytesHere`, in the same order of precedence (a pack that does not hash to its key
 * is that, whatever its index says). The index is decoded and bounds-checked here; the worker
 * hashes the pack and decompresses and hashes each chunk. `bytes` is handed to the worker.
 */
const verifyPackBytes = (
  key: string,
  bytes: Uint8Array,
): Effect.Effect<
  ReadonlyArray<PackIndexEntry>,
  CaptureFormatError | CaptureIntegrityError | PackWorkerUnavailable
> =>
  Effect.gen(function* () {
    const index = yield* readPackIndex(key, bytes).pipe(Effect.result);
    if (Result.isFailure(index)) {
      // No index to hand a worker: the digest is checked here, and it decides first.
      yield* verifyDigest(key, bytes);
      return yield* Effect.fail(index.failure);
    }
    const entries = index.success;
    // The worker takes the buffer itself: a view into a larger one is copied out first.
    const whole =
      bytes.buffer instanceof ArrayBuffer &&
      bytes.byteOffset === 0 &&
      bytes.byteLength === bytes.buffer.byteLength
        ? bytes.buffer
        : bytes.slice().buffer;
    const problem = yield* Effect.tryPromise({
      try: () => verifyPackOnWorker(digestOfKey(key), entries, whole),
      catch: (cause) =>
        new PackWorkerUnavailable({
          reason: cause instanceof Error ? cause.message : String(cause),
        }),
    });
    if (problem === null) return entries;
    return yield* problem.tag === "integrity"
      ? new CaptureIntegrityError({ key, expected: problem.expected, actual: problem.actual })
      : new CaptureFormatError({ key, reason: problem.reason });
  });

/** What a restorability check walked. */
export interface SectionCheck {
  readonly dirs: number;
  readonly files: number;
  readonly chunks: number;
  readonly hardlinks: number;
}

/** How many pack indexes are read at once. */
export const PACK_INDEX_READS_IN_FLIGHT = 8;

/**
 * Establish that a chunked section restores, without restoring it: the root and every dir object
 * below it are where the section says (format 1: their keys; format 2: the dir packs it lists);
 * every entry is well formed (a safe, unique name; a dir's child, a symlink's target); every
 * chunk a file names is in a pack the section lists, and the chunk sizes the packs' indexes
 * give add up to the file's size; every hardlink member's canonical path names a file inside the
 * class, of the member's size. What the materializers need, checked before a register is
 * acknowledged (`capture-channel.ts`), so a capture Mend accepted is one it can restore.
 *
 * Chunk bytes are not decompressed: the packs are content-addressed and verified whole on every
 * restore; this check reads only their trailing indexes (cached by key), and the dir objects. A
 * register that would seal reads the bytes too (`verifyPackPayloads`).
 */
export const verifySectionRestorable = (
  section: ChunkedSection,
  options?: {
    /** Pack sizes a HEAD just reported (the caller's), so the check does not HEAD them again. */
    readonly sizes?: ReadonlyMap<string, number>;
  },
): Effect.Effect<SectionCheck, CaptureReadError, BlobStore> =>
  Effect.gen(function* () {
    const stats = { dirs: 0, files: 0, chunks: 0, hardlinks: 0 };
    if (section.root === "") return stats;
    const dirs = yield* passDirReader(section);
    const packs = [...new Set(section.packs)];
    const indexes = yield* Effect.forEach(
      packs,
      (key) => packEntriesOf(key, options?.sizes?.get(key)),
      { concurrency: PACK_INDEX_READS_IN_FLIGHT },
    );
    const chunkSizes = new Map<string, number>();
    for (const entries of indexes) {
      for (const [hash, entry] of entries) {
        if (!chunkSizes.has(hash)) chunkSizes.set(hash, entry.size);
      }
      yield* cooperate;
    }
    const fail = (at: string, reason: string) =>
      Effect.fail(new CaptureFormatError({ key: section.root, reason: `${at || "/"}: ${reason}` }));
    const checkChunks = (entry: DirEntry, at: string) =>
      Effect.gen(function* () {
        let bytes = 0;
        for (const hash of entry.chunks ?? []) {
          const size = chunkSizes.get(hash);
          if (size === undefined) {
            return yield* fail(at, `chunk ${hash} is in no pack the section lists`);
          }
          bytes += size;
          stats.chunks += 1;
        }
        if (bytes !== entry.size) {
          return yield* fail(at, `its chunks hold ${bytes} bytes, the entry says ${entry.size}`);
        }
        stats.files += 1;
      });
    // Canonical path → the sizes its members advertise.
    const hardlinkTargets = new Map<string, Set<number>>();
    // A dir object reached twice (the same subtree at two paths) is checked once: its digest or
    // key names its bytes, and every path inside it is relative to it.
    const visited = new Set<string>();
    const queue: Array<{ readonly ref: string; readonly at: string }> = [
      { ref: section.root, at: "" },
    ];
    while (queue.length > 0) {
      const next = queue.pop();
      if (next === undefined) break;
      if (visited.has(next.ref)) continue;
      visited.add(next.ref);
      stats.dirs += 1;
      yield* cooperate;
      const entries = yield* dirs.read(next.ref);
      const names = new Set<string>();
      for (const entry of entries) {
        const at = next.at === "" ? entry.name : `${next.at}/${entry.name}`;
        // The bytes laid down: `raw_name` when present, agreeing with the key; never the key.
        if (nameBytesOf(entry) === null) {
          return yield* fail(
            next.at,
            `unsafe or malformed name "${entry.name}"${entry.raw_name === undefined ? "" : ` (raw_name ${entry.raw_name})`}`,
          );
        }
        if (names.has(entry.name)) return yield* fail(at, "listed twice");
        names.add(entry.name);
        switch (entry.kind) {
          case "dir": {
            if (entry.child === undefined) return yield* fail(at, "dir without child");
            queue.push({ ref: entry.child, at });
            break;
          }
          case "symlink": {
            if (entry.target === undefined) return yield* fail(at, "symlink without target");
            if (symlinkTargetBytesOf(entry) === null) {
              return yield* fail(
                at,
                `malformed symlink target${entry.raw_target === undefined ? "" : ` (raw_target ${entry.raw_target})`}`,
              );
            }
            break;
          }
          case "hardlink-group": {
            const target =
              entry.target === undefined || pathSegmentBytes(entry.target) === null
                ? null
                : captureSegments(entry.target);
            if (target === null) {
              return yield* fail(at, `hardlink target escapes or is missing: ${entry.target}`);
            }
            const canonical = target.join("/");
            const sizes = hardlinkTargets.get(canonical) ?? new Set<number>();
            sizes.add(entry.size);
            hardlinkTargets.set(canonical, sizes);
            stats.hardlinks += 1;
            // A member without chunks holds no bytes of its own; the canonical member does.
            if (entry.chunks === undefined) break;
            yield* checkChunks(entry, at);
            break;
          }
          case "file": {
            yield* checkChunks(entry, at);
            break;
          }
        }
      }
    }

    for (const [canonical, sizes] of hardlinkTargets) {
      const segments = canonical.split("/");
      const holder = yield* entryAt(dirs, section.root, segments);
      if (
        holder === null ||
        !(
          holder.kind === "file" ||
          (holder.kind === "hardlink-group" &&
            holder.chunks !== undefined &&
            captureSegments(holder.target ?? "")?.join("/") === canonical)
        )
      ) {
        return yield* fail(canonical, "a hardlink group's canonical member is not a file");
      }
      for (const size of sizes) {
        if (size !== holder.size) {
          return yield* fail(
            canonical,
            `a hardlink member advertises ${size} bytes, the canonical member holds ${holder.size}`,
          );
        }
      }
    }
    return stats;
  });
