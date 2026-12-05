import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";

import { CaptureRetentionRepo, CaptureChainsRepo, StoreRefsRepo, type CaptureRow } from "@mend/db";
import { type ProjectId, Sha, WorktreeId } from "@mend/domain";
import {
  BlobStore,
  decodeManifest,
  git,
  GitOpsRunner,
  packIdxKeyOf,
  sha256Hex,
} from "@mend/store";
import { Effect } from "effect";

import { derivedPackPrefix, ensureCaptureCache } from "./worktree-reads.ts";
import { gitFailure } from "./session-repository-captured-words.ts";
import type { CapturedRepositoryContext } from "./session-repository-captured-context.ts";

/** A bucket call that failed, as the git failure the repository reports. */
const blobFailure = (cwd: string, what: string) => (error: { readonly _tag: string }) =>
  gitFailure(cwd, what, `bucket: ${error._tag}`);

/** The packs a captured worktree's history is kept in: the cache prepared for a capture, packs put in the bucket, and a capture's manifest read back. */
export const makeCapturedPacks = (ctx: CapturedRepositoryContext) => {
  const { blobs, captureRetention, captureChains, refs, runner } = ctx;
  const prepared = (
    projectId: ProjectId,
    worktreeId: WorktreeId,
    historical?: { readonly captureId: string },
    exactHead = false,
  ) =>
    ensureCaptureCache(projectId, worktreeId, historical, exactHead).pipe(
      Effect.provideService(CaptureChainsRepo, captureChains),
      Effect.provideService(CaptureRetentionRepo, captureRetention),
      Effect.provideService(BlobStore, blobs),
      Effect.provideService(GitOpsRunner, runner),
      Effect.provideService(StoreRefsRepo, refs),
    );
  const putPack = Effect.fnUntraced(function* (
    storePath: string,
    key: string,
    pack: Uint8Array,
    idx: Uint8Array,
  ) {
    yield* blobs
      .put(key, pack, { ifAbsent: true })
      .pipe(Effect.catch(blobFailure(storePath, "put")));
    yield* blobs
      .put(packIdxKeyOf(key), idx, { ifAbsent: true })
      .pipe(Effect.catch(blobFailure(storePath, "put")));
    yield* captureRetention.recordPacks([
      {
        key,
        class: "git",
        bytes: pack.byteLength,
        worktreeId: null,
        epoch: null,
        platform: null,
      },
    ]);
    return { key, bytes: pack.byteLength };
  });

  const uploadBasePack = Effect.fnUntraced(function* (
    projectId: ProjectId,
    storePath: string,
    sha: Sha,
  ) {
    // Staged inside the store repository's object directory, as the runner stages its derived
    // packs: `pack-objects` renames its temporary pack into place, and a rename across
    // filesystems fails with EXDEV (a tmpfs `/tmp` against the store's disk — observed).
    const staging = path.join(storePath, "objects", `base-pack-${crypto.randomUUID()}`);
    fs.mkdirSync(staging, { recursive: true });
    const attempt = Effect.gen(function* () {
      const name = yield* git(
        ["pack-objects", "-q", "--revs", path.join(staging, "p")],
        storePath,
        undefined,
        undefined,
        `${sha}\n`,
      );
      const pack = new Uint8Array(fs.readFileSync(path.join(staging, `p-${name}.pack`)));
      const idx = new Uint8Array(fs.readFileSync(path.join(staging, `p-${name}.idx`)));
      return yield* putPack(
        storePath,
        `${derivedPackPrefix(projectId)}${sha256Hex(pack)}`,
        pack,
        idx,
      );
    });
    return yield* attempt.pipe(
      Effect.ensuring(Effect.sync(() => fs.rmSync(staging, { recursive: true, force: true }))),
    );
  });

  const headManifest = (row: CaptureRow) =>
    blobs.get(row.manifestKey).pipe(
      Effect.flatMap((bytes) => decodeManifest(row.manifestKey, bytes)),
      Effect.mapError((error) => gitFailure("", "manifest", `${row.manifestKey}: ${error._tag}`)),
    );

  return { prepared, blobFailure, putPack, uploadBasePack, headManifest };
};
