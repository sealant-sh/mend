import * as zlib from "node:zlib";

import { Schema, Effect } from "effect";

import { BlobStore } from "../blob-store.ts";
import { type DirObject, DirObjectWire } from "./dir-objects.ts";
import {
  CaptureFormatError,
  CaptureIntegrityError,
  type CaptureReadError,
  sha256Hex,
} from "./keys.ts";
import { CaptureManifest } from "./manifest.ts";
import { cooperate } from "./object-checks.ts";
import { PackIndexEntry } from "./read-pass.ts";

// ─── Codec ──────────────────────────────────────────────────────────────────

const decodeJson =
  <S extends Schema.Codec<unknown, unknown, never, unknown>>(schema: S, what: string) =>
  (key: string, bytes: Uint8Array): Effect.Effect<S["Type"], CaptureFormatError> =>
    Effect.try({
      try: () => Schema.decodeUnknownSync(schema)(JSON.parse(Buffer.from(bytes).toString("utf8"))),
      catch: (cause) =>
        new CaptureFormatError({
          key,
          reason: `${what}: ${cause instanceof Error ? cause.message : String(cause)}`,
        }),
    });

export const decodeManifest = decodeJson(CaptureManifest, "manifest");

/**
 * A dir object's JSON, with every integer `mtime` read from its source text as a `bigint`
 * (`JSON.parse` source text access, Node 21+): nanoseconds since the epoch overflow a double's
 * 53 bits, and a rounded mtime is a changed one.
 */
const parseDirObjectJson = (text: string): unknown =>
  JSON.parse(text, (key: string, value: unknown, context?: { readonly source?: string }) =>
    key === "mtime" &&
    typeof value === "number" &&
    context?.source !== undefined &&
    /^-?\d+$/.test(context.source)
      ? BigInt(context.source)
      : value,
  );

const decodeDirObjectWire = (
  key: string,
  bytes: Uint8Array,
): Effect.Effect<typeof DirObjectWire.Type, CaptureFormatError> =>
  Effect.try({
    try: () =>
      Schema.decodeUnknownSync(DirObjectWire)(
        parseDirObjectJson(Buffer.from(bytes).toString("utf8")),
      ),
    catch: (cause) =>
      new CaptureFormatError({
        key,
        reason: `dir object: ${cause instanceof Error ? cause.message : String(cause)}`,
      }),
  });
const isWrappedDirObject = (
  wire: typeof DirObjectWire.Type,
): wire is { readonly entries: DirObject } => !Array.isArray(wire);
export const decodeDirObject = (
  key: string,
  bytes: Uint8Array,
): Effect.Effect<DirObject, CaptureFormatError> =>
  decodeDirObjectWire(key, bytes).pipe(
    Effect.map((wire): DirObject => (isWrappedDirObject(wire) ? wire.entries : wire)),
  );

// ─── CDC packs ──────────────────────────────────────────────────────────────

export const CDC_PACK_MAGIC = "SLCP0001";
const MAGIC_BYTES = Buffer.from(CDC_PACK_MAGIC, "ascii");
const PackIndex = Schema.Array(PackIndexEntry);

/**
 * Parse the trailing index: `… | index JSON | u64 LE index length | "SLCP0001"`. Offsets are
 * checked against the pack's extent so a corrupt index cannot read past it.
 */
const PACK_TRAILER_BYTES = 16;

/**
 * Where a pack's index lies, from its 16-byte trailer (`u64 LE index length | "SLCP0001"`) and
 * the pack's size: `[indexStart, packSize - 16)`.
 */
const packIndexExtent = (
  key: string,
  trailer: Buffer,
  packSize: number,
): Effect.Effect<number, CaptureFormatError> =>
  Effect.gen(function* () {
    if (packSize < PACK_TRAILER_BYTES || trailer.length !== PACK_TRAILER_BYTES) {
      return yield* new CaptureFormatError({ key, reason: "pack shorter than its trailer" });
    }
    if (!trailer.subarray(8).equals(MAGIC_BYTES)) {
      return yield* new CaptureFormatError({ key, reason: "bad pack magic" });
    }
    const dataEnd = BigInt(packSize - PACK_TRAILER_BYTES) - trailer.readBigUInt64LE(0);
    if (dataEnd < 0n) {
      return yield* new CaptureFormatError({ key, reason: "index length exceeds pack" });
    }
    return Number(dataEnd);
  });

/** Decode the index bytes and check every entry lies inside the pack's data (`[0, indexStart)`). */
const decodePackIndex = (
  key: string,
  index: Buffer,
  indexStart: number,
): Effect.Effect<ReadonlyArray<PackIndexEntry>, CaptureFormatError> =>
  Effect.gen(function* () {
    const entries = yield* decodeJson(PackIndex, "pack index")(key, index);
    for (const entry of entries) {
      if (entry.offset < 0 || entry.length < 0 || entry.offset + entry.length > indexStart) {
        return yield* new CaptureFormatError({
          key,
          reason: `chunk ${entry.hash} lies outside the pack's data`,
        });
      }
    }
    return entries;
  });

/**
 * Parse the trailing index: `… | index JSON | u64 LE index length | "SLCP0001"`. Offsets are
 * checked against the pack's extent so a corrupt index cannot read past it.
 */
export const readPackIndex = (
  key: string,
  pack: Uint8Array,
): Effect.Effect<ReadonlyArray<PackIndexEntry>, CaptureFormatError> =>
  Effect.gen(function* () {
    const buffer = Buffer.from(pack.buffer, pack.byteOffset, pack.byteLength);
    const trailer = buffer.subarray(Math.max(0, buffer.length - PACK_TRAILER_BYTES));
    const indexStart = yield* packIndexExtent(key, trailer, buffer.length);
    return yield* decodePackIndex(
      key,
      buffer.subarray(indexStart, buffer.length - PACK_TRAILER_BYTES),
      indexStart,
    );
  });

/** How much of a pack's end one ranged GET asks for: the trailer and, usually, the whole index. */
const PACK_TAIL_BYTES = 256 * 1024;

/**
 * A pack's index without the pack: one ranged GET of its tail (a second when the index is
 * larger than the tail). `size` is the pack's, as a HEAD reported it.
 */
export const readPackIndexRemote = (
  key: string,
  size: number,
): Effect.Effect<ReadonlyArray<PackIndexEntry>, CaptureReadError, BlobStore> =>
  Effect.gen(function* () {
    const store = yield* BlobStore;
    const tailStart = Math.max(0, size - PACK_TAIL_BYTES);
    const tail = Buffer.from(yield* store.getRange(key, tailStart, size - tailStart));
    if (tail.length !== size - tailStart) {
      return yield* new CaptureFormatError({
        key,
        reason: `pack is ${tailStart + tail.length} bytes, not the ${size} its HEAD reported`,
      });
    }
    const indexStart = yield* packIndexExtent(
      key,
      tail.subarray(Math.max(0, tail.length - PACK_TRAILER_BYTES)),
      size,
    );
    const indexLength = size - PACK_TRAILER_BYTES - indexStart;
    const index =
      indexStart >= tailStart
        ? tail.subarray(indexStart - tailStart, tail.length - PACK_TRAILER_BYTES)
        : Buffer.from(yield* store.getRange(key, indexStart, indexLength));
    if (index.length !== indexLength) {
      return yield* new CaptureFormatError({ key, reason: "pack index cut short" });
    }
    return yield* decodePackIndex(key, index, indexStart);
  });

/**
 * Decompress one chunk and verify its hash and size against the index entry. A chunk is at most
 * 4 MiB (sealantd `MAX_CHUNK_SIZE`); every caller walks many of them, so each first lets other
 * work run once the thread has been held long enough (`cooperate`).
 */
export const readChunk = (
  key: string,
  pack: Uint8Array,
  entry: PackIndexEntry,
): Effect.Effect<Uint8Array, CaptureFormatError | CaptureIntegrityError> =>
  Effect.gen(function* () {
    yield* cooperate;
    const compressed = pack.subarray(entry.offset, entry.offset + entry.length);
    const bytes = yield* Effect.try({
      try: () =>
        // `maxOutputLength` must be ≥ 1; an empty chunk still decompresses to nothing.
        new Uint8Array(
          zlib.zstdDecompressSync(compressed, { maxOutputLength: Math.max(1, entry.size) }),
        ),
      catch: (cause) =>
        new CaptureFormatError({
          key,
          reason: `chunk ${entry.hash}: ${cause instanceof Error ? cause.message : String(cause)}`,
        }),
    });
    if (bytes.byteLength !== entry.size) {
      return yield* new CaptureFormatError({
        key,
        reason: `chunk ${entry.hash}: size ${bytes.byteLength}, index says ${entry.size}`,
      });
    }
    const actual = sha256Hex(bytes);
    if (actual !== entry.hash) {
      return yield* new CaptureIntegrityError({ key, expected: entry.hash, actual });
    }
    return bytes;
  });
