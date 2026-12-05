import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { Sha } from "@mend/domain";
import { type WorktreeBranchTarget } from "@mend/domain/workbench";
import { Effect, Layer, Result } from "effect";
import * as Context from "effect/Context";

import { noSignerGitEnv } from "./git-auth.ts";
import { git, gitCommitOf, GitError, gitHead } from "./git.ts";
import { createLocalWorktree as createLocalWorktreeIn } from "./local-worktree.ts";
import { refuseRemoteCredentials } from "./remote-credentials.ts";
import { gitRemoteEnvironment, type GitRemoteEnvironment } from "./remote-operation-env.ts";
import { resolveWorktreeBranchTarget } from "./worktree-branch-target.ts";
import { StoreConfig } from "./store.ts";
import {
  type CheckpointSnapshot,
  type SessionWorktree,
  knownBaseSha,
  rmBestEffort,
  sha,
  shareTree,
  worktreePathOf,
} from "./store.ts";
import { makeStoreGit } from "./store-git.ts";

/** A project's worktrees: made, forked, reset, renamed and removed, and checkpointed. */
export interface StoreWorktreesShape {
  /**
   * Create a worktree on its own branch from `base` (default branch when null). The caller
   * owns identity: `directory` under the store's `worktrees/` parent and the full `branch`
   * name. `remoteEnv` freshens the base from origin first — best-effort, so an unreachable
   * remote costs currency, never the session; null skips the fetch (caller had no credentials).
   * `targetBranch` instead checks out an existing named branch or creates the requested branch
   * from a ref. It is mutually exclusive with a non-null base.
   */
  readonly createWorktree: (
    storePath: string,
    identity: { readonly directory: string; readonly branch: string },
    base: string | null,
    remoteEnv: GitRemoteEnvironment | null,
    targetBranch?: WorktreeBranchTarget,
  ) => Effect.Effect<SessionWorktree, GitError>;
  /** A new visible branch at recorded HEAD with the selected checkpoint restored unstaged. */
  readonly forkWorktree: (
    storePath: string,
    identity: { readonly directory: string; readonly branch: string },
    source: {
      readonly gitHead: Sha;
      readonly checkpointSha: Sha;
      readonly reviewBase: { readonly sha: Sha; readonly ref: string };
    },
  ) => Effect.Effect<SessionWorktree, GitError>;
  /** Local's existing default branch, never reset or checked out a second time. */
  readonly createLocalWorktree: (
    storePath: string,
    directory: string,
    defaultBranch: string,
  ) => Effect.Effect<SessionWorktree, GitError>;
  /**
   * The base a new worktree starts from, resolved the way `createWorktree` resolves it (the
   * default branch when null; origin freshened first when credentials are given) — for
   * adapters that create no directory here (the capture store).
   */
  readonly resolveBase: (
    storePath: string,
    base: string | null,
    remoteEnv: GitRemoteEnvironment | null,
  ) => Effect.Effect<{ readonly baseRef: string; readonly baseSha: Sha }, GitError>;
  /**
   * Rename the branch a worktree is on in place (`git branch -m`) — the display-identity
   * half of a rename; the directory never moves (workspace bind mounts point there).
   */
  readonly renameBranch: (
    worktreePath: string,
    newBranch: string,
  ) => Effect.Effect<void, GitError>;
  /**
   * Freshen an existing worktree to `base` (default branch when null) without recreating it:
   * hard-reset the session branch, then clean untracked files. Ignore rules — including the
   * store-level excludes — keep dependency stores in place. For a bind-mounted worktree the
   * reset is immediately visible inside a running workspace.
   */
  readonly resetWorktree: (
    storePath: string,
    name: string,
    base: string | null,
    remoteEnv: GitRemoteEnvironment | null,
  ) => Effect.Effect<
    { readonly path: string; readonly baseSha: Sha; readonly baseRef: string },
    GitError
  >;
  /** Remove a session worktree; checkpoint refs survive in the bare repo. */
  readonly removeWorktree: (storePath: string, name: string) => Effect.Effect<void, GitError>;
  /**
   * Best-effort worktree removal for session deletion: git first, then a
   * plain rm for what git refuses (container-uid files from workspace
   * builds). Never fails — a surviving path is reported, not thrown.
   */
  readonly removeWorktreeForce: (
    storePath: string,
    name: string,
  ) => Effect.Effect<{ readonly leftover: string | null }>;
  /**
   * Snapshot the worktree without touching HEAD, index, or files: throwaway
   * index → write-tree → commit-tree (parented on the previous checkpoint)
   * → update-ref `refs/mend/checkpoints/<scope>/<n>`. `scope` is the chain's
   * namespace — the worktree id (legacy refs used session ids; rows store
   * their refs, so both stay resolvable).
   */
  readonly checkpoint: (
    worktreePath: string,
    scope: string,
    index: number,
    parent: Sha | null,
  ) => Effect.Effect<CheckpointSnapshot, GitError>;
  readonly headSha: (dir: string) => Effect.Effect<Sha, GitError>;
}

/** A project's worktrees: made, forked, reset, renamed and removed, and checkpointed. */
export class StoreWorktrees extends Context.Service<StoreWorktrees, StoreWorktreesShape>()("@mend/store/StoreWorktrees") {
  static readonly make: Effect.Effect<StoreWorktreesShape, never, StoreConfig> = Effect.gen(function* () {
    const config = yield* StoreConfig;
    const { ensureExcludes, ensureSharedGroup, headSha, freshenBase } = makeStoreGit(config);

    /**
     * Resolve a requested base to a commit, preferring what origin says over the store's own
     * head: local `refs/heads/*` freeze at adoption, while `refs/remotes/origin/*` move with
     * every fetch — so the remote-tracking name is the current answer and the local name is
     * the fallback (shas, tags, and never-pushed local branches). A base the store does not
     * know at all gets one authenticated fetch (a branch pushed but never fetched — adopt
     * configures the refspec for exactly this). If git then proves both names missing, a
     * successful fetch reports the unknown base; a failed fetch or refusal keeps its original
     * reason, and a resolution that failed any other way keeps its own.
     */
    const resolveBaseSha = Effect.fnUntraced(function* (
      storePath: string,
      baseRef: string,
      remoteEnv: GitRemoteEnvironment | null,
    ) {
      return yield* knownBaseSha(storePath, baseRef).pipe(
        Effect.catch(() =>
          Effect.gen(function* () {
            const fetched = yield* refuseRemoteCredentials(storePath).pipe(
              Effect.andThen(
                // Without a signer, ssh refuses rather than answer as the server process.
                gitRemoteEnvironment(remoteEnv ?? noSignerGitEnv(), {
                  direction: "read",
                  remote: "origin",
                  repositoryPath: storePath,
                  env: {},
                }).pipe(Effect.flatMap((env) => git(["fetch", "origin"], storePath, env))),
              ),
              Effect.result,
            );
            // A ref that became available locally still wins after a failed best-effort fetch.
            const commit = yield* gitCommitOf(baseRef, storePath).pipe(
              Effect.flatMap((found) =>
                found === null
                  ? gitCommitOf(`origin/${baseRef}`, storePath)
                  : Effect.succeed(found),
              ),
              Effect.mapError((cause) => (Result.isFailure(fetched) ? fetched.failure : cause)),
            );
            if (commit !== null) return commit;
            return yield* Effect.fail(
              Result.isFailure(fetched)
                ? fetched.failure
                : new GitError({
                    args: ["rev-parse", `${baseRef}^{commit}`],
                    cwd: storePath,
                    exitCode: 1,
                    stderr: `base "${baseRef}" is not a branch, tag, or commit this project's store knows (origin was fetched and it is still unknown) — push it to the project origin or start from another base`,
                    unknownBase: baseRef,
                  }),
            );
          }),
        ),
      );
    }, Effect.scoped);

    const createWorktree = Effect.fn("Store.createWorktree")(function* (
      storePath: string,
      identity: { readonly directory: string; readonly branch: string },
      base: string | null,
      remoteEnv: GitRemoteEnvironment | null,
      targetBranch?: WorktreeBranchTarget,
    ) {
      if (targetBranch !== undefined && base !== null)
        return yield* new GitError({
          args: ["worktree", "add"],
          cwd: storePath,
          exitCode: null,
          stderr: "Choose either base or targetBranch, not both.",
        });
      // The worktree's admin dir, and on the co-located store the whole store, reach a workspace.
      yield* refuseRemoteCredentials(storePath);
      // Idempotent: stores adopted before the exclude or shared-group policies get them here.
      yield* ensureExcludes(storePath);
      yield* ensureSharedGroup(storePath);
      const baseRef =
        targetBranch?.refName ??
        base ??
        (yield* git(["symbolic-ref", "--short", "HEAD"], storePath));
      if (targetBranch !== undefined) {
        const target = yield* resolveWorktreeBranchTarget(storePath, targetBranch);
        const worktreePath = path.join(path.dirname(storePath), "worktrees", identity.directory);
        yield* git(
          target.create
            ? [
                "worktree",
                "add",
                "--no-track",
                "-b",
                target.branch,
                "--",
                worktreePath,
                target.sha,
              ]
            : ["worktree", "add", "--", worktreePath, target.branch],
          storePath,
        );
        if (target.upstream !== null)
          yield* git(
            ["branch", `--set-upstream-to=${target.upstream}`, target.branch],
            storePath,
          );
        yield* Effect.sync(() =>
          shareTree(path.join(storePath, "worktrees", identity.directory)),
        );
        return {
          path: worktreePath,
          name: identity.directory,
          branch: target.branch,
          baseSha: target.sha,
          baseRef,
        };
      }
      yield* freshenBase(storePath, baseRef, remoteEnv);
      const baseSha = yield* resolveBaseSha(storePath, baseRef, remoteEnv);
      const { directory, branch } = identity;
      // Backstop behind the worktrees table's uniqueness: a branch that already
      // exists means the name is in use (possibly by a pre-pivot session row).
      const taken = yield* git(
        ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`],
        storePath,
      ).pipe(Effect.result);
      if (taken._tag === "Success") {
        return yield* new GitError({
          args: ["worktree", "add"],
          cwd: storePath,
          exitCode: null,
          stderr: `branch "${branch}" already exists in this project — pick another worktree name`,
        });
      }
      const worktreePath = path.join(path.dirname(storePath), "worktrees", directory);
      yield* git(["worktree", "add", "-b", branch, worktreePath, baseSha], storePath);
      // `git worktree add` does not shared-perm its admin dir the way ref writes are; the
      // checkpoint index and HEAD for this worktree live there, so share it explicitly.
      yield* Effect.sync(() => shareTree(path.join(storePath, "worktrees", directory)));
      return { path: worktreePath, name: directory, branch, baseSha: sha(baseSha), baseRef };
    });

    const forkWorktree: StoreWorktreesShape["forkWorktree"] = (storePath, identity, source) =>
      Effect.gen(function* () {
        yield* git(
          ["merge-base", "--is-ancestor", source.reviewBase.sha, source.gitHead],
          storePath,
        );
        yield* git(["cat-file", "-e", `${source.checkpointSha}^{tree}`], storePath);
        const target = worktreePathOf(storePath, identity.directory);
        const retainedRef = `refs/mend/forks/${identity.directory}`;
        const exists = fs.existsSync(path.join(target, ".git"));
        if (!exists) {
          yield* git(
            ["worktree", "add", "--no-track", "-b", identity.branch, target, source.gitHead],
            storePath,
          );
        } else {
          const head = yield* git(["rev-parse", "HEAD"], target);
          const branch = yield* git(["symbolic-ref", "--short", "HEAD"], target);
          if (head !== source.gitHead || branch !== identity.branch)
            return yield* new GitError({
              args: ["fork"],
              cwd: target,
              exitCode: null,
              stderr: "The reserved fork worktree has changed. Recovery is required.",
            });
        }
        // Only the new, not-yet-published child is touched. A retry after preparation uses its
        // durable receipt and never calls this again after child turns can be admitted.
        yield* git(["read-tree", "--reset", "-u", source.checkpointSha], target);
        yield* git(["reset", "--mixed", source.gitHead], target);
        yield* git(["update-ref", retainedRef, source.checkpointSha], storePath);
        yield* Effect.sync(() =>
          shareTree(path.join(storePath, "worktrees", identity.directory)),
        );
        return {
          path: target,
          name: identity.directory,
          branch: identity.branch,
          baseSha: source.reviewBase.sha,
          baseRef: source.reviewBase.ref,
        };
      });

    const createLocalWorktree = Effect.fnUntraced(function* (
      storePath: string,
      directory: string,
      defaultBranch: string,
    ) {
      yield* refuseRemoteCredentials(storePath);
      yield* ensureExcludes(storePath);
      yield* ensureSharedGroup(storePath);
      const created = yield* createLocalWorktreeIn(storePath, directory, defaultBranch);
      yield* Effect.sync(() => shareTree(path.join(storePath, "worktrees", directory)));
      return created;
    });

    const resolveBase = Effect.fn("Store.resolveBase")(function* (
      storePath: string,
      base: string | null,
      remoteEnv: GitRemoteEnvironment | null,
    ) {
      const baseRef = base ?? (yield* git(["symbolic-ref", "--short", "HEAD"], storePath));
      yield* freshenBase(storePath, baseRef, remoteEnv);
      const baseSha = yield* resolveBaseSha(storePath, baseRef, remoteEnv);
      return { baseRef, baseSha: sha(baseSha) };
    });

    const renameBranch = Effect.fnUntraced(function* (worktreePath: string, newBranch: string) {
      yield* git(["branch", "-m", newBranch], worktreePath);
    });

    const resetWorktree = Effect.fn("Store.resetWorktree")(function* (
      storePath: string,
      name: string,
      base: string | null,
      remoteEnv: GitRemoteEnvironment | null,
    ) {
      const worktreePath = path.join(path.dirname(storePath), "worktrees", name);
      yield* refuseRemoteCredentials(storePath);
      const baseRef = base ?? (yield* git(["symbolic-ref", "--short", "HEAD"], storePath));
      yield* freshenBase(storePath, baseRef, remoteEnv);
      const baseSha = yield* resolveBaseSha(storePath, baseRef, remoteEnv);
      yield* git(["reset", "--hard", baseSha], worktreePath);
      yield* git(["clean", "-fd"], worktreePath);
      return { path: worktreePath, baseSha: sha(baseSha), baseRef };
    });

    const removeWorktree = Effect.fn("Store.removeWorktree")(function* (
      storePath: string,
      name: string,
    ) {
      const worktreePath = path.join(path.dirname(storePath), "worktrees", name);
      yield* git(["worktree", "remove", "--force", worktreePath], storePath);
    });

    const removeWorktreeForce = Effect.fnUntraced(function* (storePath: string, name: string) {
      const worktreePath = path.join(path.dirname(storePath), "worktrees", name);
      yield* git(["worktree", "remove", "--force", worktreePath], storePath).pipe(
        Effect.ignore({ log: "Warn", message: "store: git failed; skipped" }),
      );
      const result = yield* Effect.sync(() => rmBestEffort(worktreePath));
      // Drop the stale registration when the directory did go away.
      yield* git(["worktree", "prune"], storePath).pipe(
        Effect.ignore({ log: "Warn", message: "store: git failed; skipped" }),
      );
      return result;
    });

    const checkpoint = Effect.fn("Store.checkpoint")(function* (
      worktreePath: string,
      scope: string,
      index: number,
      parent: Sha | null,
    ) {
      const tmpIndex = path.join(os.tmpdir(), `mend-checkpoint-${scope}-${index}-${process.pid}`);
      const env = { GIT_INDEX_FILE: tmpIndex };
      const snapshot = Effect.gen(function* () {
        yield* git(["add", "-A"], worktreePath, env);
        const tree = yield* git(["write-tree"], worktreePath, env);
        const message = `mend checkpoint ${index}`;
        const commitArgs =
          parent === null
            ? ["commit-tree", tree, "-m", message]
            : ["commit-tree", tree, "-p", parent, "-m", message];
        const commit = yield* git(commitArgs, worktreePath);
        const ref = `refs/mend/checkpoints/${scope}/${index}`;
        yield* git(["update-ref", ref, commit], worktreePath);
        const observedHead = sha(yield* git(["rev-parse", "HEAD"], worktreePath));
        return { ref, sha: sha(commit), gitHead: observedHead };
      });
      return yield* snapshot.pipe(
        Effect.ensuring(Effect.sync(() => fs.rmSync(tmpIndex, { force: true }))),
      );
    });

    return StoreWorktrees.of({
      createWorktree,
      forkWorktree,
      createLocalWorktree,
      resolveBase,
      renameBranch,
      resetWorktree,
      removeWorktree,
      removeWorktreeForce,
      checkpoint,
      headSha,
    });
  });

  static readonly layer: Layer.Layer<StoreWorktrees, never, StoreConfig> = Layer.effect(this, this.make);
}
