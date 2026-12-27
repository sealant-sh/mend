import * as path from "node:path";

import { Sha, WorktreeId } from "@mend/domain";
import {
  BlobStore,
  type CaptureManifest,
  captureIdOf,
  captureKeys,
  git,
  INDEX_TREE_REF,
  WORKTREE_TREE_REF,
  worktreePathOf,
  pathExists,
} from "@mend/store";
import { Clock, Duration, Effect } from "effect";

import { bulkSectionOfCache, readDependencyCache } from "./dependency-cache.ts";
import type { makeCapturedCheckpoints } from "./session-repository-captured-checkpoints.ts";
import type { CapturedRepositoryContext } from "./session-repository-captured-context.ts";
import type { makeCapturedCreates } from "./session-repository-captured-creates.ts";
import type { makeCapturedPacks } from "./session-repository-captured-packs.ts";
import {
  CAPTURE_ZERO_LOOK,
  CAPTURE_ZERO_WAIT,
  captureZeroSource,
  checkpointRef,
  gitFailure,
  initialWorkspaceTree,
} from "./session-repository-captured-words.ts";
import { SessionRepository } from "./session-repository.ts";

/** A worktree attached to a capture chain: capture 0 claimed, a directory backfilled, and a standby's worktree prepared. */
export const makeCapturedAttaches = (
  ctx: CapturedRepositoryContext,
  prior: ReturnType<typeof makeCapturedPacks> &
    ReturnType<typeof makeCapturedCheckpoints> &
    ReturnType<typeof makeCapturedCreates>,
) => {
  const {
    storeWorktrees,
    projectRepositories,
    worktrees,
    history,
    blobs,
    captureChains,
    refs,
    channel,
  } = ctx;
  const { blobFailure, uploadBasePack } = prior;
  /**
   * The Mend claim capture 0 registers under. Another caller finishing the same creation holds
   * it meanwhile (a creator and a session joining its worktree both run the creation's tail):
   * the claim waits for that caller's capture 0, for up to one Mend claim's lease, and answers
   * `registered` once it is there. A claim taken after it registered is given back at once.
   */
  const claimCaptureZero = Effect.fnUntraced(function* (storePath: string, worktreeId: WorktreeId) {
    const deadline = (yield* Clock.currentTimeMillis) + Duration.toMillis(CAPTURE_ZERO_WAIT);
    while (true) {
      const claim = yield* captureChains
        .claim(worktreeId, `mend:${worktreeId}`)
        .pipe(Effect.catchTag("WorktreeLeasedError", () => Effect.succeed(null)));
      const head = (yield* captureChains.headOf(worktreeId))?.head ?? null;
      if (claim !== null && head === null) return claim;
      if (claim !== null) yield* captureChains.release(worktreeId, claim.epoch);
      if (head !== null) return "registered" as const;
      if ((yield* Clock.currentTimeMillis) >= deadline) {
        return yield* gitFailure(storePath, "attach", "the worktree is leased before capture 0");
      }
      yield* Effect.sleep(CAPTURE_ZERO_LOOK);
    }
  });

  const attachWorktree: NonNullable<SessionRepository["Service"]["attachWorktree"]> = (
    projectId,
    worktreeId,
  ) =>
    Effect.gen(function* () {
      const worktree = yield* worktrees
        .byId(worktreeId)
        .pipe(Effect.mapError(() => gitFailure("", "attach", `worktree ${worktreeId} has no row`)));
      const repository = yield* projectRepositories.ofWorktree(worktreeId);
      yield* captureChains.init(worktreeId);
      const existing = yield* captureChains.headOf(worktreeId);
      if (existing?.head !== null && existing?.head !== undefined) return;
      // A legacy directory (the deprecated co-located store made it): its files, HEAD and
      // branch are the truth capture 0 must carry — not the base the row remembers.
      const legacyDir = worktreePathOf(repository.storePath, worktree.directory);
      const legacy = (yield* Effect.promise(() => pathExists(path.join(legacyDir, ".git"))))
        ? yield* backfillFromDirectory(repository.storePath, legacyDir, worktreeId)
        : null;
      const fork = yield* history.forkBoundaryForWorktree(worktreeId);
      const source = captureZeroSource(worktree, legacy, fork);
      const packs =
        fork === null
          ? [
              (yield* uploadBasePack(projectId, repository.storePath, source.basePackTip)).key,
              ...source.extraPacks,
            ]
          : source.extraPacks;
      const trees =
        source.trees ??
        (yield* git(["rev-parse", `${source.baseCheckpoint}^{tree}`], repository.storePath).pipe(
          Effect.map((tree) => ({ worktreeTree: Sha.make(tree), indexTree: Sha.make(tree) })),
        ));
      // The project's object format (e2e8 F4): capture 0 of a SHA-256 project named 64-digit
      // ids under no `object_format`, and sealantd restored them into a SHA-1 repository. Named
      // when it is not `sha1`, as sealantd names it (the `object_format` manifest feature).
      const objectFormat = (yield* git(
        ["rev-parse", "--show-object-format"],
        repository.storePath,
      )).trim();
      if (legacy !== null) {
        yield* Effect.logInfo(
          "capture mode: legacy worktree backfilled · capture 0 is the directory's current files",
        ).pipe(
          Effect.annotateLogs({
            worktreeId,
            headSha: source.head,
            checkpointSha: source.baseCheckpoint,
            directory: legacyDir,
          }),
        );
      }
      yield* refs.set(repository.id, `refs/mend/base/${worktreeId}`, worktree.baseSha, null).pipe(
        Effect.ignore({
          log: "Warn",
          message: "session repository captured: the worktree's base ref was not set",
        }),
      );
      // Capture 0 under a Mend-held epoch: the CAS needs a live lease; the release right
      // after lets the executor's first plan claim the next epoch at once.
      const claimed = yield* claimCaptureZero(repository.storePath, worktreeId);
      if (claimed === "registered") return;
      const finish = Effect.gen(function* () {
        const keys = captureKeys(worktreeId, claimed.epoch);
        // The workspace class starts with a real empty `harness/` directory. sealantd restores
        // that virtual entry into the configured harness root before it installs capture watches.
        const workspace = initialWorkspaceTree(worktreeId, claimed.epoch);
        yield* Effect.forEach(
          workspace.objects,
          ([key, bytes]) =>
            blobs
              .put(key, bytes, { ifAbsent: true })
              .pipe(Effect.catch(blobFailure(repository.storePath, "put"))),
          { discard: true },
        );
        const manifest: CaptureManifest = {
          worktree_id: worktreeId,
          n: 0,
          parent: null,
          epoch: claimed.epoch,
          seq: 0,
          kind: "checkpoint",
          created_at: new Date(yield* Clock.currentTimeMillis).toISOString(),
          sections: {
            git: {
              packs,
              refs: {
                [`refs/heads/${worktree.branch}`]: source.head,
                [WORKTREE_TREE_REF]: trees.worktreeTree,
                [INDEX_TREE_REF]: trees.indexTree,
              },
              head: `refs/heads/${worktree.branch}`,
              fsck: "verified",
              ...(objectFormat === "sha1" ? {} : { object_format: objectFormat }),
            },
            workspace: { root: workspace.root, packs: [] },
            bulk: "pending",
          },
          checkpoint: {
            ordinal: 0,
            sha: source.baseCheckpoint,
            ref: checkpointRef(worktreeId, 0),
          },
        };
        const bytes = new Uint8Array(Buffer.from(JSON.stringify(manifest), "utf8"));
        const id = captureIdOf(bytes);
        const manifestKey = keys.manifest(id);
        yield* blobs
          .put(manifestKey, bytes, { ifAbsent: true })
          .pipe(Effect.catch(blobFailure(repository.storePath, "put")));
        yield* captureChains
          .register({
            worktreeId,
            id,
            n: 0,
            parent: null,
            epoch: claimed.epoch,
            seq: 0n,
            kind: "checkpoint",
            manifestKey,
            sections: manifest.sections,
            gitFsck: "verified",
          })
          .pipe(
            Effect.mapError((error) =>
              gitFailure(repository.storePath, "attach", `capture 0: ${error.reason}`),
            ),
          );
        yield* refs
          .set(repository.id, checkpointRef(worktreeId, 0), source.baseCheckpoint, null)
          .pipe(
            Effect.ignore({
              log: "Warn",
              message: "session repository captured: the capture 0 checkpoint ref was not set",
            }),
          );
        if (legacy !== null) {
          yield* refs.set(repository.id, `refs/heads/${worktree.branch}`, source.head, null).pipe(
            Effect.ignore({
              log: "Warn",
              message: "session repository captured: a capture ref was not set",
            }),
          );
        }
        const row = yield* captureChains.captureById(id);
        if (row !== null) channel.publish(row);
      });
      yield* finish.pipe(Effect.ensuring(captureChains.release(worktreeId, claimed.epoch)));
    });

  /**
   * The legacy backfill (ADR-0002 amended 2026-09-13, decision 24): one co-located checkpoint
   * of the directory — `add -A` under a temporary index, `write-tree`, `commit-tree` on the
   * directory's HEAD — under its own ref namespace so it collides with no ordinal the engine
   * hands out. Its closure is what the base pack carries.
   */
  const backfillFromDirectory = Effect.fnUntraced(function* (
    storePath: string,
    dir: string,
    worktreeId: WorktreeId,
  ) {
    const headSha = Sha.make(yield* git(["rev-parse", "--verify", "HEAD"], dir));
    const snapshot = yield* storeWorktrees.checkpoint(dir, `backfill-${worktreeId}`, 0, headSha);
    void storePath;
    return { headSha, checkpointSha: snapshot.sha };
  });

  const prepareStandby: NonNullable<SessionRepository["Service"]["prepareStandby"]> = (
    repository,
    alias,
    epoch,
    baseSha,
    platform,
  ) =>
    Effect.gen(function* () {
      const { projectId } = repository;
      const base =
        baseSha ?? (yield* storeWorktrees.resolveBase(repository.storePath, null, null)).baseSha;
      const basePack = yield* uploadBasePack(projectId, repository.storePath, base);
      const baseTree = yield* git(
        ["rev-parse", "--verify", `${base}^{tree}`],
        repository.storePath,
      );
      // As capture 0 names it (e2e8 F4).
      const objectFormat = (yield* git(
        ["rev-parse", "--show-object-format"],
        repository.storePath,
      )).trim();
      const keys = captureKeys(alias, epoch);
      const workspace = initialWorkspaceTree(alias, epoch);
      yield* Effect.forEach(
        workspace.objects,
        ([key, bytes]) =>
          blobs
            .put(key, bytes, { ifAbsent: true })
            .pipe(Effect.catch(blobFailure(repository.storePath, "put"))),
        { discard: true },
      );
      // The project's cache holds its first repository's tree, which its install job builds.
      const cached =
        platform !== undefined &&
        (yield* projectRepositories.ofProject({ id: projectId })).id === repository.id;
      const cache = !cached
        ? null
        : yield* readDependencyCache(projectId, platform).pipe(
            Effect.provideService(BlobStore, blobs),
            Effect.catch(blobFailure(repository.storePath, "cache")),
          );
      const manifest: CaptureManifest = {
        worktree_id: alias,
        n: 0,
        parent: null,
        epoch,
        seq: 0,
        kind: "checkpoint",
        // Fixed per standby, so the same inputs address the same manifest.
        created_at: new Date(epoch).toISOString(),
        sections: {
          git: {
            packs: [basePack.key],
            refs: {
              [`refs/heads/${repository.defaultBranch}`]: base,
              [WORKTREE_TREE_REF]: baseTree,
              [INDEX_TREE_REF]: baseTree,
            },
            head: `refs/heads/${repository.defaultBranch}`,
            fsck: "verified",
            ...(objectFormat === "sha1" ? {} : { object_format: objectFormat }),
          },
          workspace: { root: workspace.root, packs: [] },
          bulk: cache === null ? "pending" : bulkSectionOfCache(cache),
        },
      };
      const bytes = new Uint8Array(Buffer.from(JSON.stringify(manifest), "utf8"));
      const captureId = captureIdOf(bytes);
      const manifestKey = keys.manifest(captureId);
      yield* blobs
        .put(manifestKey, bytes, { ifAbsent: true })
        .pipe(Effect.catch(blobFailure(repository.storePath, "put")));
      return { captureId, manifestKey, manifest, baseSha: base };
    });

  return { claimCaptureZero, attachWorktree, backfillFromDirectory, prepareStandby };
};
