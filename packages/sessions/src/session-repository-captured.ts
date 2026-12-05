import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";

import {
  CaptureRetentionRepo,
  CaptureChainsRepo,
  ProjectsRepo,
  SessionHistoryRepo,
  StoreRefsRepo,
  WorktreesRepo,
  type CaptureRow,
} from "@mend/db";
import { type ProjectId, Sha, WorktreeId } from "@mend/domain";
import {
  HexSha,
  type TurnBoundary,
  type Worktree,
  type WorktreeHandoff,
} from "@mend/domain/workbench";
import {
  BlobStore,
  type CaptureManifest,
  captureIdOf,
  captureKeys,
  decodeManifest,
  encodeDirObject,
  git,
  GitError,
  GitOpsRunner,
  INDEX_TREE_REF,
  packIdxKeyOf,
  sha256Hex,
  WORKTREE_TREE_REF,
  worktreePathOf,
  resolveWorktreeBranchTarget,
  StoreWorktrees,
  type StoreServices,
} from "@mend/store";
import { Clock, Duration, Effect, Layer } from "effect";

import { CaptureChannel } from "./capture-channel.ts";
import { bulkSectionOfCache, readDependencyCache } from "./dependency-cache.ts";
import {
  saveRollbackRecovery,
  restoreRollbackFiles,
  inspectRollbackFiles,
  hydrateRollbackRecovery,
  retainRollbackFileEvidence,
} from "./rollback-files.ts";
import { SessionRepository, WorktreeNameTakenError } from "./session-repository.ts";
import { derivedPackPrefix, ensureCaptureCache } from "./worktree-reads.ts";

/**
 * The capture-store adapter of the session authority (ADR-0002 "SessionRepositoryCapturedLive"):
 * the same port as `session-repository.ts`, served without a directory. Identities resolve to
 * chain heads in Postgres and objects in the bucket; git runs on the runner's cache when Mend
 * itself has to compute something.
 *
 * - `createWorktree` resolves the base and writes the branch ref; `attachWorktree` (called once
 *   the worktree row exists) packs the base, uploads it under the project prefix and registers
 *   capture 0 — an empty workspace class over the base's git section — under a Mend-held epoch
 *   that is released at once, so the executor's first `plan.get` claims epoch + 1. A worktree
 *   that still has a DIRECTORY in the store (adopted before captures, ADR-0002 amended
 *   2026-09-13) is backfilled instead of rebased: capture 0's tree is a final co-located
 *   checkpoint of the directory's current files, so uncommitted work rides into the bucket.
 * - `checkpoint` takes the newest `checkpoint` capture when the executor already posted one for
 *   this ordinal; otherwise — unless the engine flushed the lease holder first (`flushed`,
 *   `workspace.capture.flush()` since SDK 0.31.0) — it waits briefly for one to land, and then
 *   derives the snapshot on the runner from the head capture's worktree tree: the same commit
 *   the co-located store would have made, packed under `projects/<project>/packs/`, its ref in
 *   `store_refs`. The checkpoint row then names the capture it was observed from.
 * - `worktreeMount` answers undefined: nothing is co-located.
 */

/**
 * How long a Mend-requested checkpoint waits for the executor's own `checkpoint` capture: one
 * quiet window of sealantd's cadence (2 s quiet / 10 s maximum while dirty, ADR-0015).
 */
export const CHECKPOINT_WAIT = Duration.seconds(2);

/** How long capture 0 waits for another caller registering it: one Mend claim's lease. */
const CAPTURE_ZERO_WAIT = Duration.seconds(30);
const CAPTURE_ZERO_LOOK = Duration.millis(100);

const checkpointRef = (worktreeId: string, index: number) =>
  `refs/mend/checkpoints/${worktreeId}/${index}`;

const observedHead = (manifest: CaptureManifest): Sha | undefined => {
  const section = manifest.sections.git;
  if (section === undefined) return undefined;
  const head = section.refs[section.head] ?? section.head;
  return /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(head) ? Sha.make(head) : undefined;
};

const gitFailure = (cwd: string, what: string, detail: string) =>
  new GitError({ args: ["capture", what], cwd, exitCode: null, stderr: detail });

export interface CaptureZeroSource {
  readonly head: Sha;
  /** Checkpoint ordinal 0, where Review anchors: a handoff's M, never its snapshot W. */
  readonly baseCheckpoint: Sha;
  readonly trees: { readonly worktreeTree: Sha; readonly indexTree: Sha } | null;
  readonly basePackTip: Sha;
  readonly extraPacks: ReadonlyArray<string>;
}

export const captureZeroSource = (
  worktree: Worktree,
  legacy: { readonly headSha: Sha; readonly checkpointSha: Sha } | null,
  fork: TurnBoundary | null = null,
): CaptureZeroSource => {
  if (fork !== null && fork.repositorySeed !== null)
    return {
      head: fork.gitHead,
      baseCheckpoint: fork.checkpointSha,
      trees: {
        worktreeTree: fork.repositorySeed.worktreeTree,
        indexTree: fork.repositorySeed.indexTree,
      },
      basePackTip: fork.reviewBase.sha,
      extraPacks: fork.repositorySeed.packs,
    };
  if (worktree.handoff !== null) {
    const handoff = worktree.handoff;
    return {
      head: Sha.make(handoff.head),
      baseCheckpoint: Sha.make(handoff.mergeBase),
      trees: {
        worktreeTree: Sha.make(handoff.worktreeTree),
        indexTree: Sha.make(handoff.indexTree),
      },
      basePackTip: Sha.make(handoff.mergeBase),
      extraPacks: [handoff.deltaPack],
    };
  }
  const head = legacy?.headSha ?? worktree.baseSha;
  const baseCheckpoint = legacy?.checkpointSha ?? worktree.baseSha;
  return { head, baseCheckpoint, trees: null, basePackTip: baseCheckpoint, extraPacks: [] };
};

/** Seed the virtual harness root so sealantd materializes and watches it before startup. */
const initialWorkspaceTree = (worktreeId: string, epoch: number) => {
  const keys = captureKeys(worktreeId, epoch);
  const harnessRoot = encodeDirObject([]);
  const harnessRootKey = keys.tree(sha256Hex(harnessRoot));
  const workspaceRoot = encodeDirObject([
    {
      name: "harness",
      kind: "dir",
      mode: 0o755,
      size: 0,
      mtime: 0,
      child: harnessRootKey,
    },
  ]);
  const workspaceRootKey = keys.tree(sha256Hex(workspaceRoot));
  return {
    root: workspaceRootKey,
    objects: new Map([
      [harnessRootKey, harnessRoot],
      [workspaceRootKey, workspaceRoot],
    ]),
  };
};

export const SessionRepositoryCapturedLive: Layer.Layer<
  SessionRepository,
  never,
  | StoreServices
  | WorktreesRepo
  | BlobStore
  | StoreRefsRepo
  | GitOpsRunner
  | CaptureChannel
  | CaptureChainsRepo
  | CaptureRetentionRepo
  | SessionHistoryRepo
  | ProjectsRepo
> = Layer.effect(
  SessionRepository,
  Effect.gen(function* () {
    const storeWorktrees = yield* StoreWorktrees;
    const projects = yield* ProjectsRepo;
    const worktrees = yield* WorktreesRepo;
    const history = yield* SessionHistoryRepo;
    const blobs = yield* BlobStore;
    const captureRetention = yield* CaptureRetentionRepo;
    const captureChains = yield* CaptureChainsRepo;
    const refs = yield* StoreRefsRepo;
    const runner = yield* GitOpsRunner;
    const channel = yield* CaptureChannel;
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
    const blobFailure = (cwd: string, what: string) => (error: { readonly _tag: string }) =>
      gitFailure(cwd, what, `bucket: ${error._tag}`);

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

    const createWorktree: SessionRepository["Service"]["createWorktree"] = (
      projectId,
      identity,
      start,
      remoteEnv,
    ) =>
      Effect.gen(function* () {
        const project = yield* projects.byId(projectId);
        // The branch is the worktree's ref, moved only by Mend (`store_refs`), and inserted only:
        // a name already taken is refused the way the co-located adapter refuses an existing
        // branch.
        const claimBranchAt = (sha: Sha) =>
          refs.set(projectId, `refs/heads/${identity.branch}`, sha, null).pipe(
            Effect.mapError(
              () =>
                new WorktreeNameTakenError({
                  branch: identity.branch,
                  message: `branch "${identity.branch}" already exists in this project — pick another worktree name`,
                }),
            ),
          );
        if (start.kind === "fork") {
          if (start.boundary.repositorySeed === null)
            return yield* gitFailure(
              project.storePath,
              "fork",
              "The selected boundary has no retained captured Git objects.",
            );
          const existing = yield* refs.get(projectId, `refs/heads/${identity.branch}`);
          if (existing === null) yield* claimBranchAt(start.boundary.gitHead);
          else if (existing.sha !== start.boundary.gitHead)
            return yield* gitFailure(
              project.storePath,
              "fork",
              "The reserved child branch changed. Recovery is required.",
            );
          return {
            name: identity.directory,
            branch: identity.branch,
            baseSha: start.boundary.reviewBase.sha,
            baseRef: start.boundary.reviewBase.ref,
            handoff: null,
          };
        }
        if (start.kind === "handoff") {
          const { admitted, ownerUserId } = start;
          const delta = yield* putPack(
            project.storePath,
            captureKeys(identity.id, 0).pack(sha256Hex(admitted.deltaPack.pack)),
            admitted.deltaPack.pack,
            admitted.deltaPack.idx,
          );
          yield* claimBranchAt(admitted.head);
          const handoff: WorktreeHandoff = {
            machine: admitted.trailers.machine,
            localBranch: admitted.trailers.localBranch,
            cutAt: admitted.trailers.cutAt,
            head: HexSha.make(admitted.head),
            index: HexSha.make(admitted.index),
            checkpoint: HexSha.make(admitted.snapshot),
            mergeBase: HexSha.make(admitted.mergeBase),
            worktreeTree: HexSha.make(admitted.worktreeTree),
            indexTree: HexSha.make(admitted.indexTree),
            ownerUserId,
            deltaPack: delta.key,
            commitsAhead: admitted.commitsAhead,
            previous: start.previous,
          };
          return {
            name: identity.directory,
            branch: identity.branch,
            baseSha: admitted.mergeBase,
            baseRef: admitted.defaultBranch,
            handoff,
          };
        }
        if (start.kind === "local") {
          const name = `refs/heads/${project.defaultBranch}`;
          const existing = yield* refs.get(projectId, name);
          const resolved =
            existing ??
            (yield* Effect.gen(function* () {
              const base = yield* storeWorktrees.resolveBase(project.storePath, name, null);
              return yield* refs
                .set(projectId, name, base.baseSha, null)
                .pipe(Effect.catchTag("StoreRefConflictError", () => refs.get(projectId, name)));
            }));
          if (resolved === null)
            return yield* Effect.die(new Error("Local branch disappeared after creation"));
          return {
            name: identity.directory,
            branch: project.defaultBranch,
            baseSha: resolved.sha,
            baseRef: project.defaultBranch,
            handoff: null,
          };
        }
        // Native first-message launch names a base; standalone creation names targetBranch.
        // Both must read the named workspace's newest capture and retain its commit closure.
        const prepareBranch = (refName: string) =>
          Effect.gen(function* () {
            const retainedRefs = yield* refs.refsMap(projectId);
            const existingWorktrees = yield* worktrees.listForProject(projectId);
            const branchRef = `refs/heads/${refName}`;
            const source = existingWorktrees.find((row) => row.branch === refName);
            const saved =
              source === undefined
                ? null
                : yield* prepared(projectId, source.id, undefined, true).pipe(
                    Effect.mapError(() =>
                      gitFailure(
                        project.storePath,
                        "worktree add",
                        "Mend could not read the selected branch's newest saved Git objects. Refresh and try again.",
                      ),
                    ),
                  );
            const savedHead = saved?.manifest.sections.git.refs[branchRef];
            if (saved !== null && savedHead === undefined)
              return yield* gitFailure(
                project.storePath,
                "worktree add",
                "The selected branch is absent from its worktree's newest saved capture. Refresh and try again.",
              );
            // Agent commits update the workspace capture, not the project's retained branch refs.
            // Resolve the named source from that capture even when the store still has an older tip.
            const selectedRefs =
              savedHead === undefined ? retainedRefs : { ...retainedRefs, [branchRef]: savedHead };
            const selectedHead =
              selectedRefs[branchRef] ?? selectedRefs[`refs/remotes/${refName}`] ?? refName;
            const present = yield* git(
              ["cat-file", "-e", `${selectedHead}^{commit}`],
              project.storePath,
            ).pipe(Effect.result);
            if (present._tag === "Failure") {
              const retainedSource = existingWorktrees.find(
                (row) => retainedRefs[`refs/heads/${row.branch}`] === selectedHead,
              );
              const ready =
                saved ??
                (retainedSource === undefined
                  ? null
                  : yield* prepared(projectId, retainedSource.id, undefined, true).pipe(
                      Effect.mapError(() =>
                        gitFailure(
                          project.storePath,
                          "worktree add",
                          "Mend could not read the selected branch's saved Git objects. Refresh and try again.",
                        ),
                      ),
                    ));
              if (ready !== null) {
                // Copy only the selected commit closure from the verified local cache. No workspace,
                // credentials or refs move, and capture zero can now pack this exact checkout.
                yield* git(
                  [
                    "fetch",
                    "--no-tags",
                    "--no-recurse-submodules",
                    "--no-write-fetch-head",
                    ready.cache.path,
                    selectedHead,
                  ],
                  project.storePath,
                );
              }
            }
            return { selectedRefs, existingWorktrees, savedHead };
          });
        if (start.targetBranch !== undefined) {
          const targetBranch = start.targetBranch;
          if (start.base !== null)
            return yield* gitFailure(
              project.storePath,
              "worktree add",
              "Choose either base or targetBranch, not both.",
            );
          const { selectedRefs, existingWorktrees } = yield* prepareBranch(targetBranch.refName);
          const target = yield* resolveWorktreeBranchTarget(
            project.storePath,
            start.targetBranch,
            selectedRefs,
          );
          if (existingWorktrees.some((row) => row.branch === target.branch))
            return yield* new WorktreeNameTakenError({
              branch: target.branch,
              message: `Branch "${target.branch}" is already checked out in a worktree.`,
            });
          const current = yield* refs.get(projectId, `refs/heads/${target.branch}`);
          if (target.create || current === null)
            yield* refs.set(projectId, `refs/heads/${target.branch}`, target.sha, null).pipe(
              Effect.mapError(
                () =>
                  new WorktreeNameTakenError({
                    branch: target.branch,
                    message: `Branch "${target.branch}" changed while creating the worktree. Try again.`,
                  }),
              ),
            );
          return {
            name: identity.directory,
            branch: target.branch,
            baseSha: target.sha,
            baseRef: start.targetBranch.refName,
            handoff: null,
          };
        }
        const selectedBase = start.base;
        const saved = selectedBase === null ? null : yield* prepareBranch(selectedBase);
        const resolved = yield* storeWorktrees.resolveBase(
          project.storePath,
          saved?.savedHead ?? selectedBase,
          remoteEnv,
        );
        yield* claimBranchAt(resolved.baseSha);
        return {
          name: identity.directory,
          branch: identity.branch,
          baseSha: resolved.baseSha,
          baseRef:
            saved?.savedHead === undefined ? resolved.baseRef : (selectedBase ?? resolved.baseRef),
          handoff: null,
        };
      });

    /**
     * The Mend claim capture 0 registers under. Another caller finishing the same creation holds
     * it meanwhile (a creator and a session joining its worktree both run the creation's tail):
     * the claim waits for that caller's capture 0, for up to one Mend claim's lease, and answers
     * `registered` once it is there. A claim taken after it registered is given back at once.
     */
    const claimCaptureZero = Effect.fnUntraced(function* (
      storePath: string,
      worktreeId: WorktreeId,
    ) {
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
        const project = yield* projects.byId(projectId);
        const worktree = yield* worktrees
          .byId(worktreeId)
          .pipe(
            Effect.mapError(() =>
              gitFailure(project.storePath, "attach", `worktree ${worktreeId} has no row`),
            ),
          );
        yield* captureChains.init(worktreeId);
        const existing = yield* captureChains.headOf(worktreeId);
        if (existing?.head !== null && existing?.head !== undefined) return;
        // A legacy directory (the deprecated co-located store made it): its files, HEAD and
        // branch are the truth capture 0 must carry — not the base the row remembers.
        const legacyDir = worktreePathOf(project.storePath, worktree.directory);
        const legacy = fs.existsSync(path.join(legacyDir, ".git"))
          ? yield* backfillFromDirectory(project.storePath, legacyDir, worktreeId)
          : null;
        const fork = yield* history.forkBoundaryForWorktree(worktreeId);
        const source = captureZeroSource(worktree, legacy, fork);
        const packs =
          fork === null
            ? [
                (yield* uploadBasePack(projectId, project.storePath, source.basePackTip)).key,
                ...source.extraPacks,
              ]
            : source.extraPacks;
        const trees =
          source.trees ??
          (yield* git(["rev-parse", `${source.baseCheckpoint}^{tree}`], project.storePath).pipe(
            Effect.map((tree) => ({ worktreeTree: Sha.make(tree), indexTree: Sha.make(tree) })),
          ));
        // The project's object format (e2e8 F4): capture 0 of a SHA-256 project named 64-digit
        // ids under no `object_format`, and sealantd restored them into a SHA-1 repository. Named
        // when it is not `sha1`, as sealantd names it (the `object_format` manifest feature).
        const objectFormat = (yield* git(
          ["rev-parse", "--show-object-format"],
          project.storePath,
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
        yield* refs.set(projectId, `refs/mend/base/${worktreeId}`, worktree.baseSha, null).pipe(
          Effect.ignore({
            log: "Warn",
            message: "session repository captured: the worktree's base ref was not set",
          }),
        );
        // Capture 0 under a Mend-held epoch: the CAS needs a live lease; the release right
        // after lets the executor's first plan claim the next epoch at once.
        const claimed = yield* claimCaptureZero(project.storePath, worktreeId);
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
                .pipe(Effect.catch(blobFailure(project.storePath, "put"))),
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
            .pipe(Effect.catch(blobFailure(project.storePath, "put")));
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
                gitFailure(project.storePath, "attach", `capture 0: ${error.reason}`),
              ),
            );
          yield* refs
            .set(projectId, checkpointRef(worktreeId, 0), source.baseCheckpoint, null)
            .pipe(
              Effect.ignore({
                log: "Warn",
                message: "session repository captured: the capture 0 checkpoint ref was not set",
              }),
            );
          if (legacy !== null) {
            yield* refs.set(projectId, `refs/heads/${worktree.branch}`, source.head, null).pipe(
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

    const renameBranch: SessionRepository["Service"]["renameBranch"] = (
      projectId,
      worktreeName,
      newBranch,
    ) =>
      Effect.gen(function* () {
        const project = yield* projects.byId(projectId);
        const worktree = yield* worktrees.byName(projectId, worktreeName);
        if (worktree === null) {
          return yield* gitFailure(project.storePath, "rename", `no worktree "${worktreeName}"`);
        }
        const current = yield* refs.get(projectId, `refs/heads/${worktree.branch}`);
        const sha = current?.sha ?? worktree.baseSha;
        yield* refs
          .set(projectId, `refs/heads/${newBranch}`, sha, null)
          .pipe(
            Effect.mapError(() =>
              gitFailure(project.storePath, "rename", `branch "${newBranch}" already exists`),
            ),
          );
        if (current !== null) {
          yield* refs.remove(projectId, current.name, current.version).pipe(
            Effect.ignore({
              log: "Warn",
              message: "session repository captured: remove failed; skipped",
            }),
          );
        }
        // The executor learns the new ref on its next plan; a rename never moves bytes.
      });

    const resetWorktree: SessionRepository["Service"]["resetWorktree"] = (
      projectId,
      worktreeName,
    ) =>
      projects
        .byId(projectId)
        .pipe(
          Effect.flatMap((project) =>
            gitFailure(
              project.storePath,
              "reset",
              `worktree "${worktreeName}" cannot be reset in capture mode: a new capture 0 is a new worktree, and the hot pool does not freshen captured worktrees`,
            ),
          ),
        );

    const removeWorktreeForce: SessionRepository["Service"]["removeWorktreeForce"] = (
      projectId,
      worktreeName,
    ) =>
      Effect.gen(function* () {
        yield* projects.byId(projectId);
        const worktree = yield* worktrees.byName(projectId, worktreeName);
        if (worktree === null) return { leftover: null };
        // Release the lease under its epoch; the chain stays and retention retires the packs.
        const lease = yield* captureChains.leaseOf(worktree.id);
        if (lease !== null && lease.live) yield* captureChains.release(worktree.id, lease.epoch);
        return { leftover: null };
      });

    const checkpoint: SessionRepository["Service"]["checkpoint"] = (input) =>
      Effect.gen(function* () {
        const project = yield* projects.byId(input.projectId);
        const worktreeId = WorktreeId.make(input.scope);
        const chain = yield* captureChains.headOf(worktreeId);
        if (chain?.head === null || chain?.head === undefined) {
          return yield* gitFailure(project.storePath, "checkpoint", "no capture registered yet");
        }
        // 1. The executor already posted a checkpoint capture for this ordinal.
        const fromHead = yield* headManifest(chain.head);
        if (fromHead.checkpoint !== undefined && fromHead.checkpoint.ordinal === input.index) {
          return {
            ref: fromHead.checkpoint.ref,
            sha: Sha.make(fromHead.checkpoint.sha),
            captureId: chain.head.id,
            gitHead: observedHead(fromHead),
          };
        }
        // 2. Wait briefly for one to land (the turn boundary the executor snaps at) — only
        //    while an executor holds the worktree and the engine could not flush it first; a
        //    flushed head is already the disk as of now, and a dead lease has nobody to wait for.
        const lease = yield* captureChains.leaseOf(worktreeId);
        const landed =
          lease !== null && lease.live && input.flushed !== true
            ? yield* channel.awaitRegister(
                worktreeId,
                (row) => row.kind === "checkpoint" && row.n > (chain.head?.n ?? -1),
                CHECKPOINT_WAIT,
              )
            : null;
        if (landed !== null) {
          const manifest = yield* headManifest(landed);
          if (manifest.checkpoint !== undefined && manifest.checkpoint.ordinal === input.index) {
            return {
              ref: manifest.checkpoint.ref,
              sha: Sha.make(manifest.checkpoint.sha),
              captureId: landed.id,
              gitHead: observedHead(manifest),
            };
          }
        }
        // 3. Capture 0 alone on the chain: no executor has captured anything, so the worktree
        //    is byte for byte capture 0 and the checkpoint is its commit, observed at capture 0.
        //    Session create lands here (the worktree-start checkpoint is ordinal 0, the
        //    session-start one ordinal 1, and no executor has booted) — the derive path below
        //    would otherwise run a runner over an empty workspace class and fail.
        if (chain.head.n === 0 && fromHead.checkpoint !== undefined) {
          const ref = checkpointRef(worktreeId, input.index);
          const base = Sha.make(fromHead.checkpoint.sha);
          const sha =
            input.index === 0
              ? base
              : yield* worktrees.byId(worktreeId).pipe(
                  Effect.map((row) =>
                    row.handoff === null ? base : Sha.make(row.handoff.checkpoint),
                  ),
                  Effect.orDie,
                );
          const existing = yield* refs.get(input.projectId, ref);
          yield* refs
            .set(input.projectId, ref, sha, existing?.version ?? null)
            .pipe(
              Effect.mapError(() =>
                gitFailure(
                  project.storePath,
                  "checkpoint",
                  `${ref} moved underneath the checkpoint`,
                ),
              ),
            );
          yield* Effect.logInfo(
            "capture mode: checkpoint observed at capture 0 · no executor capture yet",
          ).pipe(Effect.annotateLogs({ worktreeId, ordinal: input.index, sha }));
          return { ref, sha, captureId: chain.head.id, gitHead: observedHead(fromHead) };
        }
        // 4. Derive on the runner from the head capture's worktree tree — observed, never live.
        const ready = yield* prepared(input.projectId, worktreeId).pipe(
          Effect.catchTag("WorktreeNotCapturedError", (error) =>
            Effect.fail(gitFailure(project.storePath, "checkpoint", error.message)),
          ),
        );
        const derived = yield* runner
          .commitTree(ready.cache, {
            tree: ready.worktreeTree,
            parent: input.parent,
            message: `mend checkpoint ${input.index} · observed at capture ${ready.head.n}`,
          })
          .pipe(
            Effect.catchTag("RunnerCacheError", (error) =>
              Effect.fail(gitFailure(project.storePath, "checkpoint", String(error.cause))),
            ),
          );
        const key = `${derivedPackPrefix(input.projectId)}${derived.packSha256}`;
        yield* blobs
          .put(key, derived.pack, { ifAbsent: true })
          .pipe(Effect.catch(blobFailure(project.storePath, "put")));
        yield* blobs
          .put(packIdxKeyOf(key), derived.idx, { ifAbsent: true })
          .pipe(Effect.catch(blobFailure(project.storePath, "put")));
        yield* captureRetention.recordPacks([
          {
            key,
            class: "git",
            bytes: derived.pack.byteLength,
            worktreeId: worktreeId,
            epoch: null,
            platform: null,
          },
        ]);
        const ref = checkpointRef(worktreeId, input.index);
        const existing = yield* refs.get(input.projectId, ref);
        yield* refs
          .set(input.projectId, ref, derived.sha, existing?.version ?? null)
          .pipe(
            Effect.mapError(() =>
              gitFailure(project.storePath, "checkpoint", `${ref} moved underneath the checkpoint`),
            ),
          );
        return {
          ref,
          sha: derived.sha,
          captureId: ready.head.id,
          gitHead: observedHead(ready.manifest),
        };
      });

    const retainHistory: SessionRepository["Service"]["retainHistory"] = (input) =>
      Effect.gen(function* () {
        if (input.captureId === null)
          return yield* gitFailure(
            "",
            "retain-history",
            "The boundary has no captured Git evidence.",
          );
        const ready = yield* prepared(input.projectId, input.worktreeId, {
          captureId: input.captureId,
        }).pipe(Effect.mapError((error) => gitFailure("", "retain-history", error.message)));
        yield* git(
          ["merge-base", "--is-ancestor", input.reviewBase.sha, input.gitHead],
          ready.cache.path,
        );
        const worktreeTree = yield* runner.treeOf(ready.cache, input.checkpointSha);
        const indexTree = yield* runner.treeOf(ready.cache, input.gitHead);
        const objectFormat = (yield* git(
          ["rev-parse", "--show-object-format"],
          ready.cache.path,
        )).trim();
        if (objectFormat !== "sha1" && objectFormat !== "sha256")
          return yield* gitFailure("", "retain-history", "Unsupported Git object format.");
        const staging = path.join(
          ready.cache.path,
          "objects",
          `history-pack-${crypto.randomUUID()}`,
        );
        fs.mkdirSync(staging, { recursive: true });
        const retained = yield* Effect.gen(function* () {
          const name = yield* git(
            ["pack-objects", "-q", "--revs", path.join(staging, "p")],
            ready.cache.path,
            undefined,
            undefined,
            `${input.checkpointSha}\n${input.gitHead}\n${input.reviewBase.sha}\n`,
          );
          const pack = new Uint8Array(fs.readFileSync(path.join(staging, `p-${name}.pack`)));
          const idx = new Uint8Array(fs.readFileSync(path.join(staging, `p-${name}.idx`)));
          return yield* putPack(
            ready.cache.path,
            `${derivedPackPrefix(input.projectId)}${sha256Hex(pack)}`,
            pack,
            idx,
          );
        }).pipe(
          Effect.ensuring(Effect.sync(() => fs.rmSync(staging, { recursive: true, force: true }))),
        );
        yield* refs
          .set(
            input.projectId,
            `refs/mend/history/${input.id}/checkpoint`,
            input.checkpointSha,
            null,
          )
          .pipe(Effect.orDie);
        yield* refs
          .set(input.projectId, `refs/mend/history/${input.id}/head`, input.gitHead, null)
          .pipe(Effect.orDie);
        return { packs: [retained.key], objectFormat, worktreeTree, indexTree };
      });

    const packCheckpoint: NonNullable<SessionRepository["Service"]["packCheckpoint"]> = (input) =>
      Effect.gen(function* () {
        const ready = yield* prepared(
          input.projectId,
          input.worktreeId,
          input.captureId === null ? undefined : { captureId: input.captureId },
        ).pipe(Effect.mapError((error) => gitFailure("", "pack-checkpoint", error.message)));
        // The base is in every workspace of the worktree; without it here, pack everything.
        const haveHere = yield* git(
          ["cat-file", "-e", `${input.have}^{commit}`],
          ready.cache.path,
        ).pipe(
          Effect.as(true),
          Effect.catch(() => Effect.succeed(false)),
        );
        const objects = yield* git(
          ["rev-list", "--objects", input.sha, ...(haveHere ? ["--not", input.have] : [])],
          ready.cache.path,
        );
        const staging = path.join(
          ready.cache.path,
          "objects",
          `restore-pack-${crypto.randomUUID()}`,
        );
        fs.mkdirSync(staging, { recursive: true });
        return yield* Effect.gen(function* () {
          const name = yield* git(
            ["pack-objects", "-q", path.join(staging, "p")],
            ready.cache.path,
            undefined,
            undefined,
            `${objects}\n`,
          );
          return new Uint8Array(fs.readFileSync(path.join(staging, `p-${name}.pack`)));
        }).pipe(
          Effect.ensuring(Effect.sync(() => fs.rmSync(staging, { recursive: true, force: true }))),
        );
      });

    const worktreeMount: SessionRepository["Service"]["worktreeMount"] = (projectId) =>
      projects.byId(projectId).pipe(Effect.map(() => undefined));

    const prepareStandby: NonNullable<SessionRepository["Service"]["prepareStandby"]> = (
      projectId,
      alias,
      epoch,
      baseSha,
      platform,
    ) =>
      Effect.gen(function* () {
        const project = yield* projects.byId(projectId);
        const base = baseSha ?? (yield* storeWorktrees.resolveBase(project.storePath, null, null)).baseSha;
        const basePack = yield* uploadBasePack(projectId, project.storePath, base);
        const baseTree = yield* git(["rev-parse", "--verify", `${base}^{tree}`], project.storePath);
        // As capture 0 names it (e2e8 F4).
        const objectFormat = (yield* git(
          ["rev-parse", "--show-object-format"],
          project.storePath,
        )).trim();
        const keys = captureKeys(alias, epoch);
        const workspace = initialWorkspaceTree(alias, epoch);
        yield* Effect.forEach(
          workspace.objects,
          ([key, bytes]) =>
            blobs
              .put(key, bytes, { ifAbsent: true })
              .pipe(Effect.catch(blobFailure(project.storePath, "put"))),
          { discard: true },
        );
        const cache =
          platform === undefined
            ? null
            : yield* readDependencyCache(projectId, platform).pipe(
                Effect.provideService(BlobStore, blobs),
                Effect.catch(blobFailure(project.storePath, "cache")),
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
                [`refs/heads/${project.defaultBranch}`]: base,
                [WORKTREE_TREE_REF]: baseTree,
                [INDEX_TREE_REF]: baseTree,
              },
              head: `refs/heads/${project.defaultBranch}`,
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
          .pipe(Effect.catch(blobFailure(project.storePath, "put")));
        return { captureId, manifestKey, manifest, baseSha: base };
      });

    return {
      saveRollbackRecovery,
      restoreRollbackFiles,
      inspectRollbackFiles,
      hydrateRollbackRecovery,
      retainRollbackFileEvidence,
      createWorktree,
      attachWorktree,
      prepareStandby,
      renameBranch,
      resetWorktree,
      removeWorktreeForce,
      checkpoint,
      packCheckpoint,
      retainHistory,
      worktreeMount,
    };
  }),
);

/** A stable executor id for Mend's own short-lived claims (capture 0, retention). */
export const mendExecutorId = () => `mend:${crypto.randomUUID()}`;
