import * as crypto from "node:crypto";

import { Effect, Schema, Clock } from "effect";

import { type BlobNotFoundError, BlobStoreError, BlobStore } from "../blob-store.ts";
import { CaptureIntegrityError, digestOfKey } from "./keys.ts";
import type { GitObjectFormat } from "./manifest.ts";
import { proofKey, proofStands } from "./read-pass.ts";

// ─── Sharing the thread ─────────────────────────────────────────────────────

/**
 * How long verification holds the event loop before it lets other work run (alpha, Mend 0.34.2:
 * a seal over a 1.57 GB capture held the API's thread for 10+ minutes and every other request
 * waited 6–10 of them). Hashing, decompressing and decoding stored bytes all run on the one
 * thread that serves every request, so each such loop calls `cooperate` between steps.
 */
const COOPERATE_SLICE_MS = 8;

/**
 * When the current stretch of `cooperate` calls began holding the thread: set by the first call
 * of a stretch, cleared by a `setImmediate` that runs only once the thread is given up — by a
 * yield, or by the work ending or awaiting I/O.
 */
let stretchStartedAt: number | null = null;
const endStretch = () => {
  stretchStartedAt = null;
};

/**
 * Yield to the event loop — timers, sockets, every other fiber — once the thread has been held
 * `COOPERATE_SLICE_MS` since this stretch of work began; otherwise nothing, so work that ends
 * sooner runs as it always did. `Effect.yieldNow` reschedules the fiber through the scheduler's
 * `setImmediate`, after pending I/O callbacks run. The stretch is measured on the host's
 * monotonic clock, never Effect's `Clock`: what it meters is how long this thread really ran, and
 * a test clock that stands still would let verification hold the thread for good.
 */
export const cooperate: Effect.Effect<void> = Effect.suspend(() => {
  const now = performance.now();
  if (stretchStartedAt === null) {
    stretchStartedAt = now;
    setImmediate(endStretch);
    return Effect.void;
  }
  return now - stretchStartedAt < COOPERATE_SLICE_MS ? Effect.void : Effect.yieldNow;
});

/** How many bytes one hash step takes before `cooperate` (a 64 MiB pack is 16 steps). */
const HASH_SLICE_BYTES = 4 * 1024 * 1024;

/**
 * The hex digest of `bytes` under `algorithm`, hashed a slice at a time with `cooperate`
 * between slices: a whole-pack hash never holds the thread for the whole pack.
 */
export const digestSliced = (
  algorithm: "sha1" | "sha256",
  bytes: Uint8Array,
): Effect.Effect<string> =>
  Effect.gen(function* () {
    const hash = crypto.createHash(algorithm);
    for (let at = 0; at < bytes.byteLength; at += HASH_SLICE_BYTES) {
      hash.update(bytes.subarray(at, Math.min(bytes.byteLength, at + HASH_SLICE_BYTES)));
      yield* cooperate;
    }
    return hash.digest("hex");
  });

export const verifyDigest = (key: string, bytes: Uint8Array) =>
  Effect.gen(function* () {
    const expected = digestOfKey(key);
    if (expected === null) return;
    const actual = yield* digestSliced("sha256", bytes);
    if (actual !== expected) {
      return yield* new CaptureIntegrityError({ key, expected, actual });
    }
  });

/**
 * A check of stored bytes the Mend host could not finish — the copy broke, the disk filled, git
 * was killed — rather than one that found them wrong (review 2026-09-28 (13) #1): nothing about
 * the bytes was observed, and the check runs again on the next ask.
 */
export class CaptureCheckUnfinishedError extends Schema.TaggedError<CaptureCheckUnfinishedError>()(
  "CaptureCheckUnfinishedError",
  { key: Schema.String, reason: Schema.String },
) {}

/** The sha256 of `key`'s bytes, streamed (a bulk pack can be gigabytes). */
const sha256Of = (
  key: string,
): Effect.Effect<string, BlobNotFoundError | BlobStoreError, BlobStore> =>
  Effect.gen(function* () {
    const store = yield* BlobStore;
    const stream = yield* store.getStream(key);
    // A stream that broke part way is the store not answering, never other bytes (review
    // 2026-09-28 (13) #1): a read-back that hashed nothing concluded nothing.
    return yield* Effect.tryPromise({
      try: async () => {
        const hash = crypto.createHash("sha256");
        for await (const chunk of stream) hash.update(chunk);
        return hash.digest("hex");
      },
      catch: (cause) => new BlobStoreError({ operation: "get", key, cause }),
    });
  });

/** A git pack index's two trailing SHA-1s: the pack's checksum, then its own. */
const GIT_IDX_TRAILER = 40;
const GIT_PACK_TRAILER = 20;

/**
 * Whether the object already stored under a capture key holds the bytes the key names (cross-repo
 * decision 19: an existing object is accepted only once its bytes are verified): a pack, a dir
 * pack, a tree or a manifest hashes to the sha256 its key ends in; a git pack index
 * (`packs/<sha>.idx`) checksums to its own trailer and names the checksum its pack ends in. The
 * reason it does not, or null when it does.
 */
export const storedObjectProblem = (
  key: string,
  options?: {
    /**
     * Answer from a standing proof this process already took of the key's bytes (`proofStands`:
     * on a store that refuses overwrites, any; otherwise one taken once no upload URL could
     * replace them) instead of reading them again. Off by default: a seal's read-back
     * (`storedCaptureProblem`) reads every key, whatever was proven before.
     */
    readonly reuseProofs?: boolean;
  },
): Effect.Effect<string | null, BlobNotFoundError | BlobStoreError, BlobStore> =>
  Effect.gen(function* () {
    const store = yield* BlobStore;
    if (options?.reuseProofs === true) {
      const provenAt = contentVerified.get(proofKey(store, key));
      if (provenAt !== undefined && (yield* proofStands(store, key, provenAt))) return null;
    }
    const atMs = yield* Clock.currentTimeMillis;
    const problem = yield* readStoredObjectProblem(key);
    if (problem === null) rememberContentVerified(store, key, atMs);
    return problem;
  });

/**
 * Keys whose stored bytes this process read whole and found to be what their name says
 * (`storedObjectProblem`, and every whole read verified against its key: a pack's payloads, a
 * dir pack, a chunk source's pack), by store and key, with when the read began. What
 * `storedObjectProblem` answers from when asked to reuse proofs. Bounded, the oldest dropped
 * first.
 */
const CONTENT_VERIFIED_KEYS = 200_000;
export const contentVerified = new Map<string, number>();

export const rememberContentVerified = (
  store: typeof BlobStore.Service,
  key: string,
  atMs: number,
) => {
  const cacheKey = proofKey(store, key);
  contentVerified.delete(cacheKey);
  contentVerified.set(cacheKey, atMs);
  for (const oldest of contentVerified.keys()) {
    if (contentVerified.size <= CONTENT_VERIFIED_KEYS) break;
    contentVerified.delete(oldest);
  }
};

/**
 * Git packs this process copied down whole from a store, hashed to their key and passed
 * `git index-pack --verify` beside the index stored with them (`runner.ts` `installPack`), by
 * store and key: the SHA-256 of that index, the object format `index-pack` ran in (a pair sound
 * as SHA-1 says nothing about it as SHA-256; Astra review, 2026-10-03), and when the read began.
 * A seal's read-back asked to reuse proofs (`storedCaptureProblem`) compares the index stored now
 * with that digest instead of copying the pack down and verifying it again (2026-10-02: a 627 MB
 * pack was verified twice in one Stop, 6 s at register and 7.9 s at the seal). Bounded, the oldest
 * dropped first.
 */
const GIT_PACKS_VERIFIED_KEPT = 20_000;
export const gitPackVerified = new Map<
  string,
  { readonly idxSha256: string; readonly format: GitObjectFormat; readonly atMs: number }
>();

export const rememberGitPackVerified = (
  store: typeof BlobStore.Service,
  key: string,
  idxSha256: string,
  format: GitObjectFormat,
  atMs: number,
) => {
  const cacheKey = proofKey(store, key);
  gitPackVerified.delete(cacheKey);
  gitPackVerified.set(cacheKey, { idxSha256, format, atMs });
  for (const oldest of gitPackVerified.keys()) {
    if (gitPackVerified.size <= GIT_PACKS_VERIFIED_KEPT) break;
    gitPackVerified.delete(oldest);
  }
};

const readStoredObjectProblem = (
  key: string,
): Effect.Effect<string | null, BlobNotFoundError | BlobStoreError, BlobStore> =>
  Effect.gen(function* () {
    const store = yield* BlobStore;
    if (key.endsWith(".idx")) {
      const bytes = yield* store.get(key);
      if (bytes.byteLength < GIT_IDX_TRAILER) return `${key} is too short to be a pack index`;
      const body = bytes.subarray(0, bytes.byteLength - 20);
      const own = Buffer.from(bytes.subarray(bytes.byteLength - 20)).toString("hex");
      if ((yield* digestSliced("sha1", body)) !== own) {
        return `${key} does not checksum to its own trailer`;
      }
      const packKey = key.slice(0, -".idx".length);
      const packHead = yield* store.head(packKey);
      if (packHead === null) return `${key} names a pack that is not stored`;
      const packTrailer = yield* store.getRange(
        packKey,
        Math.max(0, packHead.size - GIT_PACK_TRAILER),
        GIT_PACK_TRAILER,
      );
      const named = Buffer.from(
        bytes.subarray(bytes.byteLength - GIT_IDX_TRAILER, bytes.byteLength - 20),
      ).toString("hex");
      return Buffer.from(packTrailer).toString("hex") === named
        ? null
        : `${key} indexes another pack than ${packKey}`;
    }
    const expected = digestOfKey(key);
    if (expected === null) return `${key} names no sha256`;
    const actual = yield* sha256Of(key);
    return actual === expected
      ? null
      : `${key} holds bytes that hash to ${actual || "nothing readable"}`;
  });
