import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { pipeline } from "node:stream/promises";

import { Sha } from "@mend/domain";
import { makeKeyedLocks } from "@mend/domain/keyed-locks";
import { Clock, Effect, Layer, Schema } from "effect";
import * as Context from "effect/Context";

import { type BlobNotFoundError, BlobStore, type BlobStoreError } from "./blob-store.ts";
import {
  bytesOfKey,
  digestOfKey,
  GIT_OBJECT_ID,
  gitObjectFormatOf,
  gitObjectIdPattern,
  packIdxKeyOf,
  rememberContentVerified,
  rememberGitPackVerified,
  sha256Hex,
  type CaptureManifest,
  type GitObjectFormat,
  verifyGitPack,
} from "./captures.ts";
import { pathExists } from "./fs-async.ts";
import { git, GitError, gitExitUnexplained, gitHostFaultWords, gitRejectsContent } from "./git.ts";
import {
  type BundleEmptyError,
  type BundleInput,
  type BundleTooLargeError,
  type ChangeBundle,
  createChangeBundle,
  type InvalidBranchError,
  type LandedCommit,
  type LandingCommitInput,
  type ProbeInput,
  probeRemoteBranch,
  pushBranch,
  type PushInput,
  type Pushed,
  type PushRefusedError,
  type RemoteBranchState,
  writeLandingCommit,
} from "./landing.ts";
import { StoreReads } from "./store-reads.ts";
import {
  type ChangedFile,
  type DiffFileFact,
  type DiffFileFactsListing,
  type DiffFileFactsOptions,
  type DiffRangeOptions,
  type FileListing,
  type FileRead,
  type GrepQuery,
  type GrepResult,
  isSessionBranch,
  type StoreBranch,
  type BranchListingOptions,
  StoreConfig,
} from "./store.ts";

/**
 * Git operations over captures (ADR-0002 "runner.ts"): a bare-repo cache per project at
 * `<MEND_STORE_ROOT>/_cache/runner/<project>/repo.git`, filled from the git-class packs a
 * manifest lists and pointed at the refs the caller supplies, then today's `Store` bodies run
 * unchanged with the cache as their repository. The cache is never truth: it is rebuilt from the
 * bucket at will, and every pack that enters it is sha256- and `index-pack --verify`-checked.
 */

export class RunnerPackError extends Schema.TaggedError<RunnerPackError>()("RunnerPackError", {
  key: Schema.String,
  reason: Schema.String,
}) {}

export class RunnerCacheError extends Schema.TaggedError<RunnerCacheError>()("RunnerCacheError", {
  repositoryId: Schema.String,
  cause: Schema.Defect(),
  /**
   * `index-pack --verify` exited on its own with words neither list explains
   * (`gitExitUnexplained`, review 2026-09-28 (14) #4): the same words again are git's answer.
   */
  unexplained: Schema.optionalKey(Schema.Boolean),
}) {}

export type RunnerError =
  | RunnerPackError
  | RunnerCacheError
  | GitError
  | BlobNotFoundError
  | BlobStoreError;

/** A prepared cache: the path git runs in and the refs the operation sees. */
export interface RunnerCache {
  readonly repositoryId: string;
  readonly path: string;
  /** Merged view: the supplied store refs, overridden by the manifest's own refs. */
  readonly refs: Readonly<Record<string, string>>;
  /** The manifest's `sections.git.head`: a refname or a sha. */
  readonly head: string;
}

export interface EnsureInput {
  readonly repositoryId: string;
  readonly manifest: CaptureManifest;
  /** Project refs from `store_refs` (`refs/heads/*`, `refs/remotes/origin/*`, `refs/mend/base/*`). */
  readonly storeRefs: Readonly<Record<string, string>>;
  /**
   * Git packs Mend itself wrote under `projects/<project>/packs/` (checkpoint commits derived
   * on a runner, ADR-0002 "Review"): installed beside the manifest's packs, never promoted by
   * the executor.
   */
  readonly extraPacks?: ReadonlyArray<string>;
}

/** A commit the runner made and packed; the caller stores the pack and records the ref. */
export interface DerivedCommit {
  readonly sha: Sha;
  /** `pack-<sha256>` bytes plus the index, content-addressed by the pack's sha256. */
  readonly packSha256: string;
  readonly pack: Uint8Array;
  readonly idx: Uint8Array;
}

/**
 * Landing's commit on a runner: what was written and its pack. The cache moves no ref (its refs
 * are rewritten on every `ensure`), so the caller stores the pack under the project's derived
 * prefix and keeps the landed head under `refs/mend/landed/<worktree>` in `store_refs`, as it
 * does for a derived checkpoint. The executor's branch never sees Mend's commit.
 */
export interface RunnerLandingCommit {
  readonly head: Sha;
  readonly written: (LandedCommit & { readonly derived: DerivedCommit }) | null;
  readonly nothingNew: boolean;
}

export interface BlameLine {
  readonly sha: Sha;
  readonly originalLine: number;
  readonly finalLine: number;
  readonly author: string;
  readonly authoredAt: string;
  readonly summary: string;
  readonly content: string;
}

export interface LogEntry {
  readonly sha: Sha;
  readonly author: string;
  readonly authoredAt: string;
  readonly subject: string;
}

export class GitOpsRunner extends Context.Service<
  GitOpsRunner,
  {
    /**
     * Install the manifest's git packs that the cache lacks (verified before they land), write
     * `packed-refs` and `HEAD`, and hand back the cache handle every operation takes. Serialised
     * per project; idempotent.
     */
    readonly ensure: (input: EnsureInput) => Effect.Effect<RunnerCache, RunnerError>;
    /** Resolve a ref or sha through the handle's refs first, then git. */
    readonly resolve: (cache: RunnerCache, ref: string) => Effect.Effect<Sha, GitError>;
    readonly diffRange: (
      cache: RunnerCache,
      a: string,
      b: string,
      options?: DiffRangeOptions,
    ) => Effect.Effect<string, GitError>;
    readonly diffFileFacts: (
      cache: RunnerCache,
      a: string,
      b: string,
      options?: { readonly ignoreWhitespace?: boolean },
    ) => Effect.Effect<ReadonlyArray<DiffFileFact>, GitError>;
    readonly diffFileFactsBounded: (
      cache: RunnerCache,
      a: string,
      b: string,
      options: DiffFileFactsOptions,
    ) => Effect.Effect<DiffFileFactsListing, GitError>;
    readonly changedFiles: (
      cache: RunnerCache,
      a: string,
      b: string,
    ) => Effect.Effect<ReadonlyArray<ChangedFile>, GitError>;
    readonly listTreeFiles: (
      cache: RunnerCache,
      ref: string,
      limit: number,
      after?: string,
    ) => Effect.Effect<FileListing, GitError>;
    /** The start of one file of `ref`'s tree (`Store.readBlob`); null when none is there. */
    readonly readBlob: (
      cache: RunnerCache,
      ref: string,
      relative: string,
      maxBytes: number,
    ) => Effect.Effect<FileRead | null, GitError>;
    /** Lines of `ref`'s tree matching `query` (`Store.grep`). */
    readonly grep: (
      cache: RunnerCache,
      ref: string,
      query: GrepQuery,
      limit: number,
    ) => Effect.Effect<GrepResult, GitError>;
    readonly headSha: (cache: RunnerCache) => Effect.Effect<Sha, GitError>;
    /** Branch tips and default branch from this handle, even after another capture is ensured. */
    readonly listBranches: (
      cache: RunnerCache,
      options?: BranchListingOptions,
    ) => Effect.Effect<ReadonlyArray<StoreBranch>, GitError>;
    readonly blame: (
      cache: RunnerCache,
      ref: string,
      file: string,
    ) => Effect.Effect<ReadonlyArray<BlameLine>, GitError>;
    readonly log: (
      cache: RunnerCache,
      ref: string,
      options?: { readonly limit?: number; readonly path?: string },
    ) => Effect.Effect<ReadonlyArray<LogEntry>, GitError>;
    /** The tree a commit-ish or tree-ish names (`<ref>^{tree}`). */
    readonly treeOf: (cache: RunnerCache, ref: string) => Effect.Effect<Sha, GitError>;
    /**
     * `commit-tree` over `tree` with `parent`, then a self-contained pack of that one commit —
     * the runner's replacement for the co-located `add -A; write-tree; commit-tree` checkpoint
     * (`store.ts` L720–744) when the executor did not post a `checkpoint` capture itself.
     */
    readonly commitTree: (
      cache: RunnerCache,
      input: { readonly tree: string; readonly parent: Sha | null; readonly message: string },
    ) => Effect.Effect<DerivedCommit, GitError | RunnerCacheError>;
    /**
     * Landing step 2 for a capture-backed session (docs/adr/0007-landing.md "Where each step
     * runs"): Mend's commit of the checkpoint's tree, parented by `planLanding` on the last
     * landing and the agent's head, or nothing when an existing commit already is what lands.
     * `agentHead`, `lastLanded` and `checkpoint` resolve through the handle.
     */
    readonly landingCommit: (
      cache: RunnerCache,
      input: LandingCommitInput,
    ) => Effect.Effect<RunnerLandingCommit, GitError | RunnerCacheError>;
    /** Landing step 3 from the cache: fast-forward only, to `input.remote` (the origin URL). */
    readonly push: (
      cache: RunnerCache,
      input: PushInput,
    ) => Effect.Effect<Pushed, GitError | InvalidBranchError | PushRefusedError>;
    readonly probeRemote: (
      cache: RunnerCache,
      input: ProbeInput,
    ) => Effect.Effect<RemoteBranchState, GitError | InvalidBranchError>;
    /** The `mend pull` bundle from the cache; `base` and `tip` resolve through the handle. */
    readonly bundle: (
      cache: RunnerCache,
      input: BundleInput,
    ) => Effect.Effect<
      ChangeBundle,
      GitError | InvalidBranchError | BundleTooLargeError | BundleEmptyError
    >;
  }
>()("@mend/store/GitOpsRunner") {
  // ─── Live ───────────────────────────────────────────────────────────────────
  static readonly layer: Layer.Layer<GitOpsRunner, never, StoreReads | StoreConfig | BlobStore> =
    Layer.effect(
      GitOpsRunner,
      Effect.gen(function* () {
        const config = yield* StoreConfig;
        const store = yield* StoreReads;
        const blobs = yield* BlobStore;
        const locks = yield* makeKeyedLocks<string>();

        const cacheIo = <A>(repositoryId: string, run: () => Promise<A>) =>
          Effect.tryPromise({
            try: run,
            catch: (cause) => new RunnerCacheError({ repositoryId, cause }),
          });

        /** Fetch pack + idx into a temp dir, verify both ways, then move them under objects/pack. */
        const installPack = (
          repositoryId: string,
          cache: string,
          key: string,
          format: GitObjectFormat,
        ) =>
          Effect.gen(function* () {
            const digest = digestOfKey(key);
            if (digest === null) {
              return yield* new RunnerPackError({ key, reason: "pack key carries no sha256" });
            }
            const packDir = path.join(cache, "objects", "pack");
            const finalPack = path.join(packDir, `pack-${digest}.pack`);
            const finalIdx = path.join(packDir, `pack-${digest}.idx`);
            if (
              yield* Effect.promise(
                async () => (await pathExists(finalPack)) && pathExists(finalIdx),
              )
            )
              return false;
            const staging = path.join(cache, "objects", `incoming-${crypto.randomUUID()}`);
            const stagedPack = path.join(staging, `pack-${digest}.pack`);
            const stagedIdx = path.join(staging, `pack-${digest}.idx`);
            const attempt = Effect.gen(function* () {
              yield* cacheIo(repositoryId, () => fs.promises.mkdir(staging, { recursive: true }));
              // When the read began: what a proof about these bytes is dated from.
              const readAtMs = yield* Clock.currentTimeMillis;
              const stream = yield* blobs.getStream(key);
              const hash = crypto.createHash("sha256");
              // A download that did not finish — the stream broke, the disk filled — is the
              // host's, never the pack's (review 2026-09-28 (13) #1): nothing about the bytes was
              // observed.
              yield* Effect.tryPromise({
                try: async () => {
                  stream.on("data", (chunk: Buffer | string) => hash.update(chunk));
                  await pipeline(stream, fs.createWriteStream(stagedPack));
                },
                catch: (cause) =>
                  new RunnerCacheError({
                    repositoryId,
                    cause: new Error(
                      `download of ${key}: ${cause instanceof Error ? cause.message : String(cause)}`,
                    ),
                  }),
              });
              const actual = hash.digest("hex");
              if (actual !== digest) {
                return yield* new RunnerPackError({
                  key,
                  reason: `pack bytes hash to ${actual}, key says ${digest}`,
                });
              }
              const idx = yield* blobs.get(packIdxKeyOf(key));
              yield* cacheIo(repositoryId, () => fs.promises.writeFile(stagedIdx, idx));
              // `index-pack --verify` rejecting the bytes is about the pack; one the host could
              // not finish (killed, out of disk or memory) concluded nothing about it.
              yield* verifyGitPack(stagedPack, format).pipe(
                Effect.mapError((error) =>
                  gitRejectsContent(error)
                    ? new RunnerPackError({ key, reason: `index-pack --verify: ${error.stderr}` })
                    : new RunnerCacheError({
                        repositoryId,
                        cause: new Error(
                          `index-pack --verify of ${key} did not finish: ${gitHostFaultWords(error)}`,
                        ),
                        ...(gitExitUnexplained(error) ? { unexplained: true } : {}),
                      }),
                ),
              );
              // The pack hashed to its key and passed `index-pack --verify` beside this index: a
              // seal's read-back need not copy it down again (`storedCaptureProblem`).
              rememberContentVerified(blobs, key, readAtMs);
              rememberGitPackVerified(blobs, key, sha256Hex(idx), format, readAtMs);
              yield* cacheIo(repositoryId, async () => {
                await fs.promises.mkdir(packDir, { recursive: true });
                await fs.promises.rename(stagedIdx, finalIdx);
                await fs.promises.rename(stagedPack, finalPack);
              });
              return true;
            });
            return yield* attempt.pipe(
              Effect.ensuring(
                Effect.promise(() => fs.promises.rm(staging, { recursive: true, force: true })),
              ),
            );
          });

        const pruneCaches = (keep: string) =>
          Effect.promise(async () => {
            const root = runnerCacheRootOf(config.root);
            if (!(await pathExists(root))) return;
            const projects = (
              await Promise.all(
                (
                  await fs.promises.readdir(root, { withFileTypes: true })
                )
                  .filter((entry) => entry.isDirectory() && entry.name !== keep)
                  .map(async (entry) => {
                    const marker = path.join(root, entry.name, LAST_USED);
                    const at = await fs.promises.stat(marker).then(
                      (stat) => stat.mtimeMs,
                      () => 0,
                    );
                    return { name: entry.name, at };
                  }),
              )
            ).toSorted((a, b) => a.at - b.at);
            const excess = projects.length + 1 - RUNNER_CACHE_PROJECTS;
            for (const stale of projects.slice(0, Math.max(0, excess))) {
              await fs.promises.rm(path.join(root, stale.name), { recursive: true, force: true });
            }
          });

        const ensure = Effect.fnUntraced(function* (input: EnsureInput) {
          const { repositoryId, manifest } = input;
          const format = gitObjectFormatOf(manifest.sections.git);
          if (format === null) {
            return yield* new RunnerPackError({
              key: manifest.sections.git.packs[0] ?? "",
              reason: `object format ${JSON.stringify(manifest.sections.git.object_format)} is not one Mend reads`,
            });
          }
          const cache = runnerCachePathOf(config.root, repositoryId, format);
          return yield* locks.withLock(repositoryId)(
            Effect.gen(function* () {
              if (!(yield* Effect.promise(() => pathExists(path.join(cache, "HEAD"))))) {
                yield* cacheIo(repositoryId, () => fs.promises.mkdir(cache, { recursive: true }));
                yield* git(["init", "-q", "--bare", `--object-format=${format}`], cache);
              }
              for (const key of [...manifest.sections.git.packs, ...(input.extraPacks ?? [])]) {
                yield* installPack(repositoryId, cache, key, format);
              }
              // The manifest's refs are the worktree's own view (its branch tips, checkpoint
              // refs) and win over the project's store refs inside this cache; `store_refs`
              // stays the only durable authority — nothing here writes back to it.
              const refs: Record<string, string> = {
                ...input.storeRefs,
                ...manifest.sections.git.refs,
              };
              const head = manifest.sections.git.head;
              // Reads run beside this, outside the lock, so each file is replaced whole by a
              // rename. HEAD written in place is empty for a moment: git then finds no repository
              // here and `git diff` compares two missing files ("Could not access", SLNT-1264).
              yield* cacheIo(repositoryId, async () => {
                await replaceFile(cache, "packed-refs", renderPackedRefs(refs, format));
                await replaceFile(cache, "HEAD", renderHead(head));
                const marker = path.join(path.dirname(cache), LAST_USED);
                await fs.promises.writeFile(marker, "");
              });
              yield* pruneCaches(repositoryId);
              return { repositoryId, path: cache, refs, head } satisfies RunnerCache;
            }),
          );
        });

        const resolve = Effect.fnUntraced(function* (cache: RunnerCache, ref: string) {
          if (GIT_OBJECT_ID.test(ref)) return Sha.make(ref);
          const direct = cache.refs[ref];
          if (direct !== undefined) return Sha.make(direct);
          if (ref === "HEAD") {
            const head = cache.refs[cache.head];
            if (head !== undefined) return Sha.make(head);
            if (GIT_OBJECT_ID.test(cache.head)) return Sha.make(cache.head);
          }
          return Sha.make(yield* git(["rev-parse", "--verify", `${ref}^{commit}`], cache.path));
        });

        // Ref arguments resolve through the handle before git sees them, so an operation is
        // immune to a sibling ensure rewriting packed-refs underneath it.
        const diffRange = Effect.fnUntraced(function* (
          cache: RunnerCache,
          a: string,
          b: string,
          options?: DiffRangeOptions,
        ) {
          const [shaA, shaB] = yield* Effect.all([resolve(cache, a), resolve(cache, b)]);
          return yield* store.diffRange(cache.path, shaA, shaB, options);
        });

        const diffFileFacts = Effect.fnUntraced(function* (
          cache: RunnerCache,
          a: string,
          b: string,
          options?: { readonly ignoreWhitespace?: boolean },
        ) {
          const [shaA, shaB] = yield* Effect.all([resolve(cache, a), resolve(cache, b)]);
          return yield* store.diffFileFacts(cache.path, shaA, shaB, options);
        });

        const diffFileFactsBounded = Effect.fnUntraced(function* (
          cache: RunnerCache,
          a: string,
          b: string,
          options: DiffFileFactsOptions,
        ) {
          const [shaA, shaB] = yield* Effect.all([resolve(cache, a), resolve(cache, b)]);
          return yield* store.diffFileFactsBounded(cache.path, shaA, shaB, options);
        });

        const changedFiles = Effect.fnUntraced(function* (
          cache: RunnerCache,
          a: string,
          b: string,
        ) {
          const [shaA, shaB] = yield* Effect.all([resolve(cache, a), resolve(cache, b)]);
          return yield* store.changedFiles(cache.path, shaA, shaB);
        });

        const listTreeFiles = Effect.fnUntraced(function* (
          cache: RunnerCache,
          ref: string,
          limit: number,
          after?: string,
        ) {
          const sha = yield* resolve(cache, ref);
          return yield* store.listTreeFiles(cache.path, sha, limit, after);
        });

        const readBlob = Effect.fnUntraced(function* (
          cache: RunnerCache,
          ref: string,
          relative: string,
          maxBytes: number,
        ) {
          const sha = yield* resolve(cache, ref);
          return yield* store.readBlob(cache.path, sha, relative, maxBytes);
        });

        const grep = Effect.fnUntraced(function* (
          cache: RunnerCache,
          ref: string,
          query: GrepQuery,
          limit: number,
        ) {
          const sha = yield* resolve(cache, ref);
          return yield* store.grep(cache.path, sha, query, limit);
        });

        const headSha = Effect.fnUntraced(function* (cache: RunnerCache) {
          return yield* resolve(cache, "HEAD");
        });

        const listBranches = Effect.fnUntraced(function* (
          cache: RunnerCache,
          options?: BranchListingOptions,
        ) {
          // The on-disk refs belong to the most recent ensure, not necessarily this handle.
          // Preserve Store's origin-over-local precedence and exclusion of session branches.
          const refs = Object.entries(cache.refs)
            .map(([key, sha]) => ({ ref: bytesOfKey(key).toString("utf8"), sha }))
            .toSorted((a, b) => Buffer.compare(Buffer.from(a.ref), Buffer.from(b.ref)));
          const byName = new Map<string, string>();
          for (const prefix of ["refs/heads/", "refs/remotes/origin/"]) {
            if (options?.localOnly && prefix !== "refs/heads/") continue;
            for (const { ref, sha } of refs) {
              if (!ref.startsWith(prefix)) continue;
              const name = ref.slice(prefix.length);
              if (
                (!options?.includeSessionBranches && isSessionBranch(name)) ||
                (prefix === "refs/remotes/origin/" && name === "HEAD")
              )
                continue;
              if (
                !GIT_OBJECT_ID.test(sha) ||
                ref.includes("\r") ||
                ref.includes("\n") ||
                ref.includes("\0")
              )
                continue;
              byName.set(name, sha);
            }
          }
          if (byName.size === 0) return [];
          // Ask for immutable object IDs over stdin, avoiding both mutable refs and argv limits.
          const args = ["log", "--no-walk=unsorted", "--format=%H%x09%cI", "--stdin"];
          const raw = yield* git(
            args,
            cache.path,
            undefined,
            undefined,
            `${[...new Set(byName.values())].join("\n")}\n`,
          );
          const dates = new Map<string, string>();
          for (const line of raw.split("\n")) {
            const [sha, committedAt] = line.split("\t");
            if (
              sha !== undefined &&
              GIT_OBJECT_ID.test(sha) &&
              committedAt !== undefined &&
              /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:Z|[+-]\d{2}:\d{2})$/.test(committedAt)
            ) {
              dates.set(sha, committedAt);
            }
          }
          const defaultBranch = bytesOfKey(cache.head)
            .toString("utf8")
            .replace(/^refs\/heads\//, "");
          const branches: Array<StoreBranch> = [];
          for (const [name, sha] of byName) {
            const committedAt = dates.get(sha);
            if (committedAt === undefined) {
              return yield* Effect.fail(
                new GitError({
                  args,
                  cwd: cache.path,
                  exitCode: null,
                  stderr: `Git branch metadata missing for captured commit ${sha}`,
                }),
              );
            }
            branches.push({
              name,
              sha: Sha.make(sha),
              committedAt,
              isDefault: name === defaultBranch,
            });
          }
          return branches.toSorted((a, b) => b.committedAt.localeCompare(a.committedAt));
        });

        const blame = Effect.fn("GitOpsRunner.blame")(function* (
          cache: RunnerCache,
          ref: string,
          file: string,
        ) {
          const sha = yield* resolve(cache, ref);
          const raw = yield* git(["blame", "--line-porcelain", sha, "--", file], cache.path);
          return parseLinePorcelain(raw);
        });

        const log = Effect.fnUntraced(function* (
          cache: RunnerCache,
          ref: string,
          options?: { readonly limit?: number; readonly path?: string },
        ) {
          const sha = yield* resolve(cache, ref);
          const args = ["log", `--format=${LOG_FORMAT}`];
          if (options?.limit !== undefined) args.push("-n", String(options.limit));
          args.push(sha);
          if (options?.path !== undefined) args.push("--", options.path);
          return parseLog(yield* git(args, cache.path));
        });

        const treeOf = Effect.fnUntraced(function* (cache: RunnerCache, ref: string) {
          const direct = HEX40.test(ref) ? ref : cache.refs[ref];
          const target = direct ?? ref;
          return Sha.make(yield* git(["rev-parse", "--verify", `${target}^{tree}`], cache.path));
        });

        /** A self-contained pack of one commit object the runner wrote. */
        const packCommit = Effect.fnUntraced(function* (cache: RunnerCache, commit: Sha) {
          const staging = path.join(cache.path, "objects", `derived-${crypto.randomUUID()}`);
          yield* cacheIo(cache.repositoryId, () => fs.promises.mkdir(staging, { recursive: true }));
          const attempt = Effect.gen(function* () {
            // Only the commit object: its tree and parent are already in the cache's packs, and a
            // reader installs every pack the manifest lists before this one.
            const name = yield* git(
              ["pack-objects", "-q", path.join(staging, "p")],
              cache.path,
              undefined,
              undefined,
              `${commit}\n`,
            );
            const pack = yield* cacheIo(
              cache.repositoryId,
              async () =>
                new Uint8Array(await fs.promises.readFile(path.join(staging, `p-${name}.pack`))),
            );
            const idx = yield* cacheIo(
              cache.repositoryId,
              async () =>
                new Uint8Array(await fs.promises.readFile(path.join(staging, `p-${name}.idx`))),
            );
            const packSha256 = crypto.createHash("sha256").update(pack).digest("hex");
            return { sha: commit, packSha256, pack, idx } satisfies DerivedCommit;
          });
          return yield* attempt.pipe(
            Effect.ensuring(
              Effect.promise(() => fs.promises.rm(staging, { recursive: true, force: true })),
            ),
          );
        });

        const commitTree = Effect.fnUntraced(function* (
          cache: RunnerCache,
          input: { readonly tree: string; readonly parent: Sha | null; readonly message: string },
        ) {
          const tree = yield* treeOf(cache, input.tree);
          const args =
            input.parent === null
              ? ["commit-tree", tree, "-m", input.message]
              : ["commit-tree", tree, "-p", input.parent, "-m", input.message];
          const commit = yield* git(args, cache.path);
          return yield* packCommit(cache, Sha.make(commit));
        });

        const landingCommit = Effect.fn("GitOpsRunner.landingCommit")(function* (
          cache: RunnerCache,
          input: LandingCommitInput,
        ) {
          const [agentHead, checkpoint] = yield* Effect.all([
            resolve(cache, input.agentHead),
            resolve(cache, input.checkpoint),
          ]);
          const lastLanded =
            input.lastLanded === null ? null : yield* resolve(cache, input.lastLanded);
          const landed = yield* writeLandingCommit(cache.path, {
            ...input,
            agentHead,
            lastLanded,
            checkpoint,
          });
          if (landed.written === null) {
            return {
              head: landed.head,
              written: null,
              nothingNew: landed.nothingNew,
            } satisfies RunnerLandingCommit;
          }
          const derived = yield* packCommit(cache, landed.written.sha);
          return {
            head: landed.head,
            written: { ...landed.written, derived },
            nothingNew: false,
          } satisfies RunnerLandingCommit;
        });

        const push = Effect.fn("GitOpsRunner.push")(function* (
          cache: RunnerCache,
          input: PushInput,
        ) {
          const sha = yield* resolve(cache, input.sha);
          return yield* pushBranch(cache.path, { ...input, sha });
        });

        const probeRemote = Effect.fn("GitOpsRunner.probeRemote")(function* (
          cache: RunnerCache,
          input: ProbeInput,
        ) {
          const sha = yield* resolve(cache, input.sha);
          return yield* probeRemoteBranch(cache.path, { ...input, sha });
        });

        const bundle = Effect.fn("GitOpsRunner.bundle")(function* (
          cache: RunnerCache,
          input: BundleInput,
        ) {
          const [base, tip] = yield* Effect.all([
            resolve(cache, input.base),
            resolve(cache, input.tip),
          ]);
          return yield* createChangeBundle(cache.path, { ...input, base, tip });
        });

        return {
          landingCommit,
          push,
          probeRemote,
          bundle,
          ensure,
          resolve,
          diffRange,
          diffFileFacts,
          diffFileFactsBounded,
          changedFiles,
          listTreeFiles,
          readBlob,
          grep,
          headSha,
          listBranches,
          blame,
          log,
          treeOf,
          commitTree,
        };
      }),
    );
}

// ─── Paths ──────────────────────────────────────────────────────────────────

export const runnerCacheRootOf = (storeRoot: string) => path.join(storeRoot, "_cache", "runner");

/**
 * A repository's runner cache: `repo.git` for SHA-1 captures; a SHA-256 capture's packs go to a
 * repository made in that format beside it (`repo-sha256.git`), since one repository holds one
 * object format (review 2026-09-28 (8) #10).
 */
export const runnerCachePathOf = (
  storeRoot: string,
  repositoryId: string,
  format: GitObjectFormat = "sha1",
) =>
  path.join(
    runnerCacheRootOf(storeRoot),
    repositoryId,
    format === "sha1" ? "repo.git" : `repo-${format}.git`,
  );

/** How many project caches stay on disk; the least recently ensured go first. */
export const RUNNER_CACHE_PROJECTS = 32;

const LAST_USED = "last-used";
const HEX40 = /^[0-9a-f]{40}$/;

// ─── Parsers ────────────────────────────────────────────────────────────────

/** `git blame --line-porcelain`: a header line, attribute lines, then a tab-led content line. */
export const parseLinePorcelain = (raw: string): ReadonlyArray<BlameLine> => {
  const out: Array<BlameLine> = [];
  let current: {
    sha: string;
    originalLine: number;
    finalLine: number;
    author: string;
    authoredAt: string;
    summary: string;
  } | null = null;
  for (const line of raw.split("\n")) {
    if (current === null) {
      const header = /^([0-9a-f]{40}) (\d+) (\d+)(?: \d+)?$/.exec(line);
      if (header === null) continue;
      current = {
        sha: header[1] ?? "",
        originalLine: Number(header[2]),
        finalLine: Number(header[3]),
        author: "",
        authoredAt: "",
        summary: "",
      };
      continue;
    }
    if (line.startsWith("\t")) {
      out.push({ ...current, sha: Sha.make(current.sha), content: line.slice(1) });
      current = null;
    } else if (line.startsWith("author ")) {
      current.author = line.slice("author ".length);
    } else if (line.startsWith("author-time ")) {
      current.authoredAt = new Date(Number(line.slice("author-time ".length)) * 1000).toISOString();
    } else if (line.startsWith("summary ")) {
      current.summary = line.slice("summary ".length);
    }
  }
  return out;
};

const LOG_FORMAT = "%H%x09%an%x09%aI%x09%s";

export const parseLog = (raw: string): ReadonlyArray<LogEntry> =>
  raw === ""
    ? []
    : raw.split("\n").flatMap((line) => {
        const [sha, author = "", authoredAt = "", ...subject] = line.split("\t");
        return sha === undefined || !HEX40.test(sha)
          ? []
          : [{ sha: Sha.make(sha), author, authoredAt, subject: subject.join("\t") }];
      });

/**
 * `packed-refs` in git's sorted, fully-peeled form, as bytes. A capture names refs by key (sealantd
 * `gitpack.rs`): a ref name that is not UTF-8 is escaped into `U+10FF80..=U+10FFFF`, and is
 * written here as the bytes it stands for, never as the escaped text; lines sort by those bytes,
 * as git reads a `sorted` file. A name whose bytes hold a newline, a carriage return or NUL would
 * break the file's lines and is left out, as a value that is not a sha is. Refnames are otherwise
 * validated by git on read.
 */
export const renderPackedRefs = (
  refs: Readonly<Record<string, string>>,
  format: GitObjectFormat = "sha1",
): Buffer => {
  const id = gitObjectIdPattern(format);
  const lines = Object.entries(refs)
    .filter(([, sha]) => id.test(sha))
    .map(([name, sha]) => ({ name: bytesOfKey(name), sha }))
    .filter(({ name }) => !name.includes(0x0a) && !name.includes(0x0d) && !name.includes(0))
    .toSorted((a, b) => Buffer.compare(a.name, b.name))
    .map(({ name, sha }) => Buffer.concat([Buffer.from(`${sha} `), name, Buffer.from("\n")]));
  return Buffer.concat([Buffer.from("# pack-refs with: peeled fully-peeled sorted\n"), ...lines]);
};

/** `HEAD`'s text: `ref: <name>` (the name's bytes, as `renderPackedRefs` writes them) or a sha. */
export const renderHead = (head: string): Buffer =>
  head.startsWith("refs/")
    ? Buffer.concat([Buffer.from("ref: "), bytesOfKey(head), Buffer.from("\n")])
    : Buffer.from(`${head}\n`);

/** Replace `name` in `dir` whole: a reader sees the old bytes or the new, never a part. */
const replaceFile = async (dir: string, name: string, bytes: string | Uint8Array) => {
  const tmp = path.join(dir, `${name}.${process.pid}.${crypto.randomUUID()}`);
  try {
    await fs.promises.writeFile(tmp, bytes);
    await fs.promises.rename(tmp, path.join(dir, name));
  } catch (error) {
    await fs.promises.rm(tmp, { force: true });
    throw error;
  }
};
