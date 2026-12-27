import * as zlib from "node:zlib";

import { Effect } from "effect";

import type { BlobStore } from "../blob-store.ts";
import { makeDirReader } from "./chunk-reads.ts";
import { CDC_PACK_MAGIC } from "./codec.ts";
import { encodeDirObject } from "./dir-objects.ts";
import { type captureKeys, type CaptureReadError, sha256Hex } from "./keys.ts";
import {
  dirPacksOf,
  FORMAT_DIR_PACKS,
  sectionFormatOf,
  type WorkspaceSection,
} from "./manifest.ts";

/** One chunk in the pack container sealantd reads: `[zstd chunk][index JSON][u64 LE index length][magic]`. */
const packOf = (chunk: Uint8Array): Uint8Array => {
  const compressed = zlib.zstdCompressSync(chunk);
  const index = Buffer.from(
    JSON.stringify([
      { hash: sha256Hex(chunk), offset: 0, length: compressed.length, size: chunk.byteLength },
    ]),
    "utf8",
  );
  const trailer = Buffer.alloc(8);
  trailer.writeBigUInt64LE(BigInt(index.length));
  return new Uint8Array(
    Buffer.concat([compressed, index, trailer, Buffer.from(CDC_PACK_MAGIC, "ascii")]),
  );
};

/**
 * A workspace section holding one top-level entry of another's, with the objects to store before
 * a manifest names it. The entry is named where it is stored, not copied: only the new root is
 * written, under `keys`. Null when the section has no such entry.
 */
export const sectionOfEntry = Effect.fnUntraced(function* (
  section: WorkspaceSection,
  name: string,
  keys: ReturnType<typeof captureKeys>,
): Effect.fn.Return<
  {
    readonly section: WorkspaceSection;
    readonly objects: ReadonlyMap<string, Uint8Array>;
  } | null,
  CaptureReadError,
  BlobStore
> {
  if (section.root === "") return null;
  const entries = yield* (yield* makeDirReader(section)).read(section.root);
  const entry = entries.find((candidate) => candidate.name === name);
  if (entry === undefined) return null;
  const root = encodeDirObject([entry]);
  if (sectionFormatOf(section) === FORMAT_DIR_PACKS) {
    const pack = packOf(root);
    const key = keys.pack(sha256Hex(pack));
    return {
      section: {
        root: sha256Hex(root),
        packs: section.packs,
        format: FORMAT_DIR_PACKS,
        dir_packs: [...dirPacksOf(section), key],
      },
      objects: new Map([[key, pack]]),
    };
  }
  const key = keys.tree(sha256Hex(root));
  return { section: { root: key, packs: section.packs }, objects: new Map([[key, root]]) };
});
