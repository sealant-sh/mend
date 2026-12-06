import { Schema, Effect } from "effect";
import * as Context from "effect/Context";

import type { BlobStore } from "../blob-store.ts";
import type { DirObject } from "./dir-objects.ts";
import type { CaptureReadError } from "./keys.ts";

// ─── What a read pass shares ───────────────────────────────────────────────

/**
 * The shapes chunk and dir reads share, and the pass that lets one read of a capture reuse what it
 * fetched and proved (`withCaptureReadPass`).
 */

export const PackIndexEntry = Schema.Struct({
  hash: Schema.String,
  /** Compressed offset and length inside the pack. */
  offset: Schema.Int,
  length: Schema.Int,
  /** Uncompressed size. */
  size: Schema.Int,
});
export type PackIndexEntry = typeof PackIndexEntry.Type;

export interface ChunkSource {
  /** The chunk's bytes, decompressed and verified. */
  readonly chunk: (hash: string) => Effect.Effect<Uint8Array, CaptureReadError>;
  /** Which pack holds a chunk; null when none of the listed packs does. */
  readonly locate: (
    hash: string,
  ) => { readonly pack: string; readonly entry: PackIndexEntry } | null;
}

/** Reads the dir objects of one chunked section, whatever its format. */
export interface DirReader {
  /**
   * The dir object a section names: by key in format 1 (`root`, `child` are keys), by digest in
   * format 2 (`root`, `child` are digests into the section's dir packs). Verified against its
   * digest either way.
   */
  readonly read: (ref: string) => Effect.Effect<DirObject, CaptureReadError>;
}

/**
 * What a cache here holds about a key is a proof about one store's object (review 2026-09-28 (6)
 * #9, cross-repo decision 19): kept under the store's identity beside the key, and standing only
 * when it was taken once nothing could replace the bytes any more — at once on a store that
 * refuses to replace an object, otherwise after every PUT URL minted for the key has expired
 * (`BlobStore.replaceableUntil`). A proof taken earlier is taken again.
 */
export const proofKey = (store: typeof BlobStore.Service, key: string) =>
  `${store.identity}\u0000${key}`;

export const proofStands = (
  store: typeof BlobStore.Service,
  key: string,
  atMs: number,
): Effect.Effect<boolean> =>
  Effect.gen(function* () {
    // A proof this very pass took stands for the rest of it (e2e8 F2): the pass's own read-back
    // is the proof it acts on. Across passes, the rule above holds unchanged.
    const pass = yield* CaptureReadPass;
    if (pass !== null && pass.store === store.identity && atMs >= pass.startedAtMs) return true;
    return atMs >= (yield* store.replaceableUntil(key));
  });

/**
 * One verification pass over a store's objects — a register's checks, a seal's read-back — and
 * what it has read so far (e2e8 F2). On a bucket that does not refuse overwrites every cached
 * proof is void while an upload URL could still replace the bytes (`proofStands`), and the
 * register's seal checks looked every member up through a fresh read of every pack its class
 * lists: one sealing register on the Mend repository read ~40 GB of GETs for 0.78 GB of packs
 * and outran sealantd's 60 s timeout. Inside a pass a proof the pass took itself stands, so each
 * pack is read whole at most once, each dir pack and each pack index at most once, and each chunk
 * a member's digest needs is one ranged read at most once. Nothing outlives the pass: the next
 * pass reads again, as `proofStands` requires.
 */
export interface CaptureReadPassState {
  /** The store the pass reads (`BlobStore.identity`): proofs about another store never count. */
  readonly store: string;
  /** When the pass began (ms): a proof taken at or after it is the pass's own. */
  readonly startedAtMs: number;
  /** Dir readers by section identity (`sectionIdentity`). */
  readonly dirReaders: Map<string, DirReader>;
  /** Pack index entries by pack key, hash → entry. */
  readonly indexes: Map<string, ReadonlyMap<string, PackIndexEntry>>;
  /** Where each chunk of a section is (`sectionIdentity`): hash → pack key and entry. */
  readonly locations: Map<
    string,
    ReadonlyMap<string, { readonly pack: string; readonly entry: PackIndexEntry }>
  >;
  /** Decompressed, verified chunks by hash, bounded by `PASS_CHUNK_BYTES`. */
  readonly chunks: Map<string, Uint8Array>;
  chunkBytes: number;
  /** Member digests by how they were taken and the chunks they hash (`as`, size, chunk list). */
  readonly digests: Map<string, string | null>;
  /**
   * Chunk sources by section identity: a pass that reads several files of one section fetches
   * each pack once, not once per file (2026-10-03: a Codex memory read-back of 33 small files
   * fetched the same 64 MiB pack 33 times, 28 s of a Stop on the box).
   */
  readonly chunkSources: Map<string, ChunkSource>;
}

/** The pass the current fiber reads in; null outside one (`withCaptureReadPass`). */
export const CaptureReadPass: Context.Reference<CaptureReadPassState | null> =
  Context.Reference<CaptureReadPassState | null>("@mend/store/captures/read-pass/CaptureReadPass", {
    defaultValue: () => null,
  });
