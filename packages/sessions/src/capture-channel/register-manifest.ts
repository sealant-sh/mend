import { isDeepStrictEqual } from "node:util";

import {
  type BulkSectionReady,
  captureIdOf,
  decodeManifest,
  dirPacksOf,
  FORMAT_DIR_OBJECTS,
  FORMAT_DIR_PACKS,
  isCaptureObjectKey,
  sectionFormatOf,
} from "@mend/store";
import { Effect } from "effect";

import { bad, CaptureRouteError, storeError } from "./errors.ts";
import type { SessionContext } from "./session-context.ts";
import type { RegisterRequest } from "./wire.ts";

const SHA256_HEX = /^[0-9a-f]{64}$/;

/** Every pack and dir pack a bulk section names. */
export const bulkKeysOf = (section: BulkSectionReady): ReadonlyArray<string> => [
  ...section.packs,
  ...dirPacksOf(section),
];

/**
 * The manifest a register names, read back AS STORED and checked against the request: its
 * capture id, its identity fields and every key it names. `chunked` is every chunked section it
 * holds — its workspace, its bulk and every other platform's.
 */
export const readRegisteredManifest = (session: SessionContext, input: RegisterRequest) =>
  Effect.gen(function* () {
    const {
      channel: { blobs },
      worktreeId,
      underOwnPrefix,
    } = session;
    if (
      !underOwnPrefix(input.manifest_key, input.epoch) ||
      !isCaptureObjectKey(input.manifest_key)
    ) {
      return yield* bad(
        "manifest_key must be …/manifests/<sha256> under the caller's epoch prefix",
      );
    }
    // The id is the digest of the bytes AS STORED — read them back rather than trust the
    // request's copy; a lost-ack retry re-registers the same id from identical bytes.
    const stored = yield* blobs.get(input.manifest_key).pipe(
      Effect.catchTag("BlobNotFoundError", () =>
        Effect.fail(
          new CaptureRouteError({
            status: 422,
            reason: "missing-objects",
            message: "the manifest has not landed in the bucket",
            missing: [input.manifest_key],
          }),
        ),
      ),
      Effect.catch((error) =>
        error._tag === "CaptureRouteError"
          ? Effect.fail(error)
          : storeError("reading the manifest", input.manifest_key)(error),
      ),
    );
    if (captureIdOf(stored) !== input.capture_id) {
      return yield* new CaptureRouteError({
        status: 422,
        reason: "capture-id-mismatch",
        message: "capture_id is not the sha256 of the manifest bytes at manifest_key",
      });
    }
    // Everything below reads the manifest AS STORED — what a restore will read — and the
    // request's copy must be that same document: a register never validates one manifest
    // and acknowledges another (review 2026-09-28 #17).
    const storedJson = yield* Effect.try({
      try: (): unknown => JSON.parse(Buffer.from(stored).toString("utf8")),
      catch: () => bad("the manifest at manifest_key is not JSON"),
    });
    if (!isDeepStrictEqual(storedJson, input.manifest)) {
      return yield* bad("the request's manifest is not the manifest stored at manifest_key");
    }
    const manifest = yield* decodeManifest(input.manifest_key, stored).pipe(
      Effect.mapError((error) => bad(`manifest: ${error.reason}`)),
    );
    if (
      manifest.worktree_id !== worktreeId ||
      manifest.epoch !== input.epoch ||
      manifest.n !== input.n ||
      manifest.parent !== input.parent
    ) {
      return yield* bad("the manifest's identity fields disagree with the request");
    }
    // Every key the manifest names must be one capture object — a pack, its index, a dir
    // pack, a format-1 dir object root — before anything below asks the bucket about it: a
    // prefix, an empty entry or a stray word in a packs list is refused here, never HEAD-ed.
    // A format-2 root is a dir object digest, not a key (its bytes are in the dir packs),
    // and must be one. A pending bulk section names nothing and needs nothing. Every bulk
    // section captured on another platform (`other_bulk`, sealantd PR #101) is checked the
    // same way.
    const bulk = manifest.sections.bulk === "pending" ? null : manifest.sections.bulk;
    const otherBulk = Object.values(manifest.sections.other_bulk ?? {});
    const chunked = [manifest.sections.workspace, ...(bulk === null ? [] : [bulk]), ...otherBulk];
    const rootKeys = chunked
      .filter((section) => sectionFormatOf(section) === FORMAT_DIR_OBJECTS)
      .map((section) => section.root)
      .filter((root) => root !== "");
    const malformed = [
      ...manifest.sections.git.packs,
      ...manifest.sections.workspace.packs,
      ...dirPacksOf(manifest.sections.workspace),
      ...(bulk === null ? [] : bulkKeysOf(bulk)),
      ...otherBulk.flatMap(bulkKeysOf),
      ...rootKeys,
    ].filter((key) => !isCaptureObjectKey(key));
    if (malformed.length > 0) {
      return yield* bad(
        `the manifest names ${malformed.length} key(s) that are not capture objects (…/packs/<sha256>, …/trees/<sha256>): ${malformed
          .slice(0, 3)
          .map((key) => JSON.stringify(key))
          .join(", ")}`,
      );
    }
    // A chunked class lists packs and dir packs, never a pack index. An index key names its
    // pack's digest, not its own bytes', and nothing below would check one as the pack it
    // is listed as (Astra review, 2026-10-02).
    const listedIndexes = chunked
      .flatMap((section) => [...section.packs, ...dirPacksOf(section)])
      .filter((key) => key.endsWith(".idx"));
    if (listedIndexes.length > 0) {
      return yield* bad(
        `a chunked section lists ${listedIndexes.length} pack index key(s) as packs: ${listedIndexes
          .slice(0, 3)
          .map((key) => JSON.stringify(key))
          .join(", ")}`,
      );
    }
    const badDigests = chunked
      .filter((section) => sectionFormatOf(section) === FORMAT_DIR_PACKS)
      .filter(
        (section) =>
          section.root !== "" &&
          (!SHA256_HEX.test(section.root) || dirPacksOf(section).length === 0),
      )
      .map((section) => section.root);
    if (badDigests.length > 0) {
      return yield* bad(
        `a format-2 section names its root dir object by sha256 digest and lists the dir packs holding it: ${badDigests
          .slice(0, 2)
          .map((root) => JSON.stringify(root))
          .join(", ")}`,
      );
    }
    return { manifest, bulk, otherBulk, chunked };
  });
