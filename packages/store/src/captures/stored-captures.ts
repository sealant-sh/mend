import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pipeline as pipelinePromise } from "node:stream/promises";

import { Effect, Clock } from "effect";

import { type BlobNotFoundError, type BlobStoreError, BlobStore } from "../blob-store.ts";
import { type GitError, git, gitRejectsContent, gitHostFaultWords } from "../git.ts";
import { keysOfSections } from "./capture-rows.ts";
import { collectTreeKeys } from "./class-reads.ts";
import { decodeManifest } from "./codec.ts";
import { contentDigestOfKey, digestOfKey, packIdxKeyOf, sha256Hex } from "./keys.ts";
import { type GitObjectFormat, gitObjectFormatOf } from "./manifest.ts";
import {
  CaptureCheckUnfinishedError,
  contentVerified,
  gitPackVerified,
  rememberContentVerified,
  storedObjectProblem,
} from "./object-checks.ts";
import { proofKey } from "./read-pass.ts";

// ─── Git packs ──────────────────────────────────────────────────────────────

/**
 * `git index-pack --verify` over a pack whose `.idx` sits beside it (`<base>.pack` +
 * `<base>.idx`): the index must match the pack and every object must be intact.
 */
export const verifyGitPack = (
  packPath: string,
  format: GitObjectFormat = "sha1",
): Effect.Effect<void, GitError> =>
  git(
    ["index-pack", `--object-format=${format}`, "--verify", packPath],
    path.dirname(packPath),
  ).pipe(Effect.asVoid);

// ─── A sealed capture's bytes, read back ────────────────────────────────────

/**
 * Whether the git pack stored at `key` is still what register verified: it hashes to its name,
 * and `git index-pack --verify` over it and the index stored beside it passes — the index a
 * restore installs as it is (sealantd `install_pack`) must describe that very pack. The reason it
 * is not, or null.
 */
const storedGitPackProblem = (
  key: string,
  format: GitObjectFormat,
): Effect.Effect<
  string | null,
  BlobNotFoundError | BlobStoreError | CaptureCheckUnfinishedError,
  BlobStore
> =>
  Effect.gen(function* () {
    const store = yield* BlobStore;
    const expected = digestOfKey(key);
    if (expected === null) return `${key} names no sha256`;
    const idxKey = packIdxKeyOf(key);
    const idx = yield* store.get(idxKey);
    const readAtMs = yield* Clock.currentTimeMillis;
    const stream = yield* store.getStream(key);
    return yield* Effect.acquireUseRelease(
      Effect.promise(() => fs.promises.mkdtemp(path.join(os.tmpdir(), "mend-seal-pack-"))),
      (dir) =>
        Effect.gen(function* () {
          const packPath = path.join(dir, "pack.pack");
          // The pack copied down, hashed as it goes, and checked on the Mend host: a copy or a
          // check the host could not finish (the stream broke, the disk filled, git was killed)
          // concluded nothing about the stored bytes (review 2026-09-28 (13) #1) — only a hash
          // that is not the key's, or git rejecting them, does. One pass over the bytes: before
          // 2026-10-02 they were streamed once to hash and once more to copy.
          const actual = yield* Effect.tryPromise({
            try: async () => {
              const hash = crypto.createHash("sha256");
              stream.on("data", (chunk: Buffer | string) => hash.update(chunk));
              await pipelinePromise(stream, fs.createWriteStream(packPath));
              await fs.promises.writeFile(path.join(dir, "pack.idx"), idx);
              return hash.digest("hex");
            },
            catch: (cause) =>
              new CaptureCheckUnfinishedError({
                key,
                reason: `copying it to the Mend host: ${cause instanceof Error ? cause.message : String(cause)}`,
              }),
          });
          if (actual !== expected) {
            return `${key} holds bytes that hash to ${actual || "nothing readable"}`;
          }
          rememberContentVerified(store, key, readAtMs);
          return yield* verifyGitPack(packPath, format).pipe(
            Effect.as(null),
            Effect.catchTag("GitError", (error) =>
              gitRejectsContent(error)
                ? Effect.succeed(`${idxKey} does not index ${key}: ${error.stderr.trim()}`)
                : Effect.fail(
                    new CaptureCheckUnfinishedError({
                      key,
                      reason: `index-pack --verify did not finish: ${gitHostFaultWords(error)}`,
                    }),
                  ),
            ),
          );
        }),
      (dir) => Effect.promise(() => fs.promises.rm(dir, { recursive: true, force: true })),
    );
  });

/**
 * Whether every object the capture at `manifestKey` names is still what its name says, read back
 * from the store now (review 2026-09-28 (7) #8): the manifest, every pack, dir pack and format-1
 * dir object of its chunked classes (the worktree metadata document's packs are the workspace
 * class's own), and every git pack with the index a restore installs beside it. Every capture key
 * is content-addressed, so objects that read back as their names are the bytes register verified,
 * and what the seal said of them still holds. The reason one is not (missing, other bytes, an
 * index of another pack), or null. Fails only when the store could not be read (`BlobStoreError`)
 * or the Mend host could not finish a check (`CaptureCheckUnfinishedError`): nothing is concluded
 * then.
 *
 * With `proofs`, an object whose name is its digest is not read again when this process already
 * read it whole, at or after `sinceMs`, and found it to be what its name says: it is asked for
 * (`head`), so one that is gone is still found gone. `usedFromMs` is lowered to the earliest such
 * read the answer rests on. A sealing register has just read every pack it lists, and a Stop on a
 * self-hosted bucket read them all a second time here (2026-10-02). The caller decides what
 * `sinceMs` is safe (`sealStandingOf`: nothing could replace the bytes from then on). A git pack
 * this process copied down and verified beside its index at or after `sinceMs`
 * (`rememberGitPackVerified`) is asked for, and its index is read and compared with the one
 * verified then: the same index means `index-pack --verify` would say what it said. The
 * manifest, every other git pack and every pack index are read each time.
 */
export const storedCaptureProblem = (
  manifestKey: string,
  options?: { readonly proofs?: { readonly sinceMs: number; usedFromMs: number } },
): Effect.Effect<string | null, BlobStoreError | CaptureCheckUnfinishedError, BlobStore> =>
  Effect.gen(function* () {
    const store = yield* BlobStore;
    const own = yield* storedObjectProblem(manifestKey);
    if (own !== null) return own;
    const manifest = yield* store.get(manifestKey).pipe(
      Effect.flatMap((bytes) => decodeManifest(manifestKey, bytes)),
      Effect.result,
    );
    if (manifest._tag === "Failure") {
      const error = manifest.failure;
      if (error._tag === "BlobStoreError") return yield* Effect.fail(error);
      return error._tag === "BlobNotFoundError"
        ? `${manifestKey} is not stored`
        : `${manifestKey} does not decode`;
    }
    const sections = manifest.success.sections;
    const keys = new Set(keysOfSections(sections));
    for (const cls of ["workspace", "bulk"] as const) {
      const trees = yield* collectTreeKeys(manifest.success, cls, {
        limit: Number.POSITIVE_INFINITY,
      }).pipe(Effect.result);
      if (trees._tag === "Failure") {
        const error = trees.failure;
        if (error._tag === "BlobStoreError") return yield* Effect.fail(error);
        return `the ${cls} class's dir objects do not read back: ${error._tag}`;
      }
      for (const key of trees.success) keys.add(key);
    }
    const gitPacks = new Set(sections.git.packs);
    const format = gitObjectFormatOf(sections.git);
    if (format === null && gitPacks.size > 0) {
      return `the git section's object format ${JSON.stringify(sections.git.object_format)} is not one Mend reads`;
    }
    const proofs = options?.proofs;
    for (const key of keys) {
      if (key.endsWith(".idx") && gitPacks.has(key.slice(0, -".idx".length))) continue;
      if (proofs !== undefined && gitPacks.has(key)) {
        const content = contentVerified.get(proofKey(store, key));
        const verified = gitPackVerified.get(proofKey(store, key));
        if (
          content !== undefined &&
          content >= proofs.sinceMs &&
          verified !== undefined &&
          verified.atMs >= proofs.sinceMs &&
          verified.format === (format ?? "sha1")
        ) {
          if ((yield* store.head(key)) === null) return `${key} is not stored`;
          const idxKey = packIdxKeyOf(key);
          const idx = yield* store
            .get(idxKey)
            .pipe(Effect.catchTag("BlobNotFoundError", () => Effect.succeed(null)));
          if (idx === null) return `${idxKey} is not stored`;
          if (sha256Hex(idx) === verified.idxSha256) {
            proofs.usedFromMs = Math.min(proofs.usedFromMs, content, verified.atMs);
            continue;
          }
          // Another index is stored now: the pack is checked against it, in full.
        }
      }
      if (
        proofs !== undefined &&
        key !== manifestKey &&
        !gitPacks.has(key) &&
        contentDigestOfKey(key) !== null
      ) {
        const provenAt = contentVerified.get(proofKey(store, key));
        if (provenAt !== undefined && provenAt >= proofs.sinceMs) {
          if ((yield* store.head(key)) === null) return `${key} is not stored`;
          proofs.usedFromMs = Math.min(proofs.usedFromMs, provenAt);
          continue;
        }
      }
      const problem = yield* (
        gitPacks.has(key) ? storedGitPackProblem(key, format ?? "sha1") : storedObjectProblem(key)
      ).pipe(Effect.catchTag("BlobNotFoundError", () => Effect.succeed(`${key} is not stored`)));
      if (problem !== null) return problem;
    }
    return null;
  }).pipe(
    Effect.catchTag("BlobNotFoundError", (error) => Effect.succeed(`${error.key} is not stored`)),
  );
