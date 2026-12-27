import * as fs from "node:fs";
import * as path from "node:path";

import { type ProjectId, type ProjectRepositoryId, Sha } from "@mend/domain";
import { type FirstCommit, RepositoryCloneUrl } from "@mend/domain/workbench";
import { Effect, Exit, Layer } from "effect";
import * as Context from "effect/Context";

import { readOnceMoreOverHttp1 } from "./git-auth.ts";
import { git, GitError, gitReportingProgress } from "./git.ts";
import { type FreshenOutcome } from "./handoff.ts";
import { refuseRemoteCredentials } from "./remote-credentials.ts";
import { gitRemoteEnvironment, type GitRemoteEnvironment } from "./remote-operation-env.ts";
import { makeStoreGit } from "./store-git.ts";
import { StoreConfig } from "./store.ts";
import {
  AdoptError,
  type AdoptProgress,
  type AdoptedRepo,
  type BranchListingOptions,
  CreateRepositoryError,
  DISK_WALK_IN_FLIGHT,
  SESSION_BRANCHES,
  type StoreBranch,
  UNSETTLED_REPOSITORY_MARKER,
  type UnsettledRepository,
  confirmedAbsent,
  isSessionBranch,
  refuseUnsupportedRepository,
  rmBestEffort,
  sha,
  worktreesRootOf,
} from "./store.ts";

/** `for-each-ref` line → parts; the formats below join with a tab (refnames cannot hold one). */
const branchLine = (line: string): { name: string; sha: Sha; committedAt: string } | null => {
  const [name, refSha, committedAt] = line.split("\t");
  if (name === undefined || name === "" || refSha === undefined || committedAt === undefined)
    return null;
  return { name, sha: sha(refSha), committedAt };
};

/**
 * The store segment of a repository added to a project (docs/adr/0032). A project's first
 * repository keeps the project's own directory, so nothing moved when projects gained more.
 */
export const repositoryDirectoryOf = (
  projectId: ProjectId,
  repositoryId: ProjectRepositoryId,
): string => path.join(projectId, "repositories", repositoryId);

/** A project's repository in the store: made, adopted, settled, freshened and listed, and its disk measured, kept or removed. */
export interface StoreRepositoriesShape {
  /**
   * Create a bare repository at the store path segment `directory` holding only `firstCommit` on
   * `main`, with no origin.
   */
  readonly createRepository: (
    directory: string,
    firstCommit: FirstCommit,
  ) => Effect.Effect<AdoptedRepo, CreateRepositoryError>;
  /** Its project row exists: the created repository is no longer the sweep's to decide. */
  readonly settleCreatedRepository: (storePath: string) => Effect.Effect<void>;
  /** Created repositories not yet settled, oldest first. */
  readonly unsettledRepositories: () => Effect.Effect<ReadonlyArray<UnsettledRepository>>;
  /**
   * Clone a parsed network Git `source` into the store as a bare repo.
   * `remoteEnv` carries the resolved auth (`GIT_SSH_COMMAND`, prompt policy)
   * from the git-auth seam — the store itself never decides credentials. `directory` is the
   * store path segment: the project id for projects adopted after organizations, because names
   * are unique only within an organization (docs/adr/0003-organizations-and-tenancy.md).
   */
  readonly adopt: (
    directory: string,
    source: RepositoryCloneUrl,
    remoteEnv: GitRemoteEnvironment,
    /** Hears each step as it happens: git's own progress while it clones, then the checks. */
    onProgress?: (progress: AdoptProgress) => void,
  ) => Effect.Effect<AdoptedRepo, AdoptError>;
  /**
   * Copy the store repository at `source` into the store under `directory`, for a project taking a
   * repository another project already has (docs/adr/0032, "Combining projects"). Nothing is
   * fetched from origin, and the two share no file. The copy has the source's branches, tags and
   * last view of origin, without its session branches.
   */
  readonly copyRepository: (
    directory: string,
    source: { readonly storePath: string; readonly originUrl: string | null },
  ) => Effect.Effect<AdoptedRepo, GitError>;
  /**
   * Make `branch` the one the repository starts from. A branch only origin has gets a local head
   * at origin's commit. Fails when the store has no such branch.
   */
  readonly setDefaultBranch: (storePath: string, branch: string) => Effect.Effect<void, GitError>;
  /**
   * Fetch every origin branch into the store — remote-tracking names AND local heads, so
   * session bases and the default-branch tree both read current. Never prunes: session
   * branches live in `refs/heads` and a deleted upstream branch must not take them along.
   */
  readonly refreshFromOrigin: (
    storePath: string,
    remoteEnv: GitRemoteEnvironment,
  ) => Effect.Effect<void, GitError>;
  /** Branches a session can base on — origin's view merged with local-only heads. */
  readonly listBranches: (
    storePath: string,
    options?: BranchListingOptions,
  ) => Effect.Effect<ReadonlyArray<StoreBranch>, GitError>;
  /**
   * Why a removed project's kept files cannot be restored as they are (the bare repository and,
   * for each of `directories`, its worktree checkout), in words for the person; null: they can.
   */
  readonly retainedStoreProblem: (
    storePath: string,
    directories: ReadonlyArray<string>,
  ) => Effect.Effect<string | null>;
  /**
   * Bytes on disk under the store directories of a project's repositories, a file two of them hold
   * counted once; null when any cannot be measured.
   */
  readonly projectDiskUsage: (storePaths: ReadonlyArray<string>) => Effect.Effect<number | null>;
  /**
   * Remove the project's whole store directory (bare repo + worktrees).
   * Same honesty contract: a path that would not delete is the answer, and only a lookup that
   * found nothing there counts as deleted. `outsideRoot`: the recorded directory is outside the
   * store root Mend runs with now (`MEND_STORE_ROOT` changed since adoption), so nothing was
   * touched.
   */
  readonly removeProjectStore: (
    storePath: string,
  ) => Effect.Effect<{ readonly leftover: string | null; readonly outsideRoot?: string }>;
  /**
   * Remove one repository of a project and its worktrees' directories, leaving the project's other
   * repositories: a first repository's directory holds theirs.
   */
  readonly removeRepository: (
    storePath: string,
  ) => Effect.Effect<{ readonly leftover: string | null }>;
  /**
   * What is left of a project's own directory once its repositories are removed: the parents of
   * the repositories added to it, and files a removed first repository left.
   */
  readonly removeProjectDirectory: (
    projectId: ProjectId,
  ) => Effect.Effect<{ readonly leftover: string | null }>;
  readonly freshenBase: (
    storePath: string,
    baseRef: string,
    remoteEnv: GitRemoteEnvironment | null,
  ) => Effect.Effect<FreshenOutcome>;
}

/** A project's repository in the store: made, adopted, settled, freshened and listed, and its disk measured, kept or removed. */
export class StoreRepositories extends Context.Service<StoreRepositories, StoreRepositoriesShape>()(
  "@mend/store/StoreRepositories",
) {
  static readonly make: Effect.Effect<StoreRepositoriesShape, never, StoreConfig> = Effect.gen(
    function* () {
      const config = yield* StoreConfig;
      const { ensureExcludes, ensureSharedGroup, freshenBase } = makeStoreGit();

      const withinStore = (directory: string) => {
        const relative = path.relative(path.resolve(config.root), path.resolve(directory));
        return (
          relative !== "" &&
          relative !== ".." &&
          !relative.startsWith(`..${path.sep}`) &&
          !path.isAbsolute(relative)
        );
      };

      /** Throws when `entry` is missing. A configured root reached through a link is fine. */
      const linkFreeBelowRoot = async (entry: string): Promise<boolean> =>
        (await fs.promises.realpath(entry)) ===
        path.join(
          await fs.promises.realpath(config.root),
          path.relative(path.resolve(config.root), path.resolve(entry)),
        );

      const createRepository = Effect.fn("StoreRepositories.createRepository")(function* (
        directory: string,
        firstCommit: FirstCommit,
      ) {
        const projectDir = path.join(config.root, directory);
        const storePath = path.join(projectDir, "repo.git");
        let claimed = false;
        const attempt = Effect.gen(function* () {
          yield* Effect.tryPromise({
            try: async () => {
              if (directory === "." || directory === ".." || path.basename(directory) !== directory)
                throw new Error("Invalid store directory");
              await fs.promises.mkdir(config.root, { recursive: true });
              await fs.promises.mkdir(projectDir);
              claimed = true;
              await fs.promises.writeFile(path.join(projectDir, UNSETTLED_REPOSITORY_MARKER), "", {
                flag: "wx",
              });
            },
            catch: (cause) =>
              new CreateRepositoryError({
                directory,
                message: "Could not create the project directory.",
                cause,
              }),
          });
          const at = yield* Effect.try({
            try: () => firstCommit.at.toISOString(),
            catch: (cause) =>
              new CreateRepositoryError({
                directory,
                message: "Invalid first commit date.",
                cause,
              }),
          });
          // The host's global and system git config (hooks, templates, identity) never reach it.
          const env = {
            GIT_CONFIG_GLOBAL: "/dev/null",
            GIT_CONFIG_SYSTEM: "/dev/null",
            GIT_CONFIG_COUNT: "0",
            GIT_AUTHOR_NAME: firstCommit.author.name,
            GIT_AUTHOR_EMAIL: firstCommit.author.email,
            GIT_AUTHOR_DATE: at,
            GIT_COMMITTER_NAME: firstCommit.author.name,
            GIT_COMMITTER_EMAIL: firstCommit.author.email,
            GIT_COMMITTER_DATE: at,
          };
          yield* git(
            [
              "init",
              "--bare",
              "--initial-branch=main",
              "--object-format=sha1",
              "--template=",
              storePath,
            ],
            config.root,
            env,
          );
          const blob = yield* git(
            ["hash-object", "-w", "--stdin"],
            storePath,
            env,
            undefined,
            firstCommit.readme,
          );
          const tree = yield* git(
            ["mktree"],
            storePath,
            env,
            undefined,
            `100644 blob ${blob}\tREADME.md\n`,
          );
          const head = yield* git(
            ["-c", "commit.gpgSign=false", "commit-tree", tree, "-m", "Initial commit"],
            storePath,
            env,
          );
          yield* git(["update-ref", "refs/heads/main", head, "0".repeat(40)], storePath, env);
          yield* ensureExcludes(storePath);
          yield* ensureSharedGroup(storePath);
          return { storePath, defaultBranch: "main", headSha: Sha.make(head) };
        });
        return yield* attempt.pipe(
          Effect.mapError((cause) =>
            cause instanceof CreateRepositoryError
              ? cause
              : new CreateRepositoryError({
                  directory,
                  message: "Could not initialize the project repository.",
                  cause,
                }),
          ),
          Effect.onExit((exit) =>
            Exit.isSuccess(exit) || !claimed
              ? Effect.void
              : Effect.promise(() => fs.promises.rm(projectDir, { recursive: true, force: true })),
          ),
        );
      });

      const settleCreatedRepository = Effect.fnUntraced(function* (storePath: string) {
        const marker = path.join(path.dirname(storePath), UNSETTLED_REPOSITORY_MARKER);
        yield* Effect.tryPromise({
          try: () => fs.promises.rm(marker, { force: true }),
          catch: (error) => error,
        }).pipe(
          Effect.catch((error) =>
            Effect.logWarning("store: a created repository's marker was not removed").pipe(
              Effect.annotateLogs({ marker, error: String(error) }),
            ),
          ),
        );
      });

      const unsettledRepositories = Effect.fnUntraced(function* () {
        const entries = yield* Effect.tryPromise({
          try: () =>
            fs.promises.readdir(config.root).catch((error: unknown) => {
              if (error instanceof Error && "code" in error && error.code === "ENOENT") return [];
              throw error;
            }),
          catch: (error) => error,
        }).pipe(
          Effect.catch((error) =>
            Effect.as(
              Effect.logWarning("store: the store root could not be listed").pipe(
                Effect.annotateLogs({ root: config.root, error: String(error) }),
              ),
              [],
            ),
          ),
        );
        const unsettled: Array<UnsettledRepository> = [];
        for (const entry of entries) {
          const marker = path.join(config.root, entry, UNSETTLED_REPOSITORY_MARKER);
          const stat = yield* Effect.tryPromise({
            try: () =>
              fs.promises.stat(marker).catch((error: unknown) => {
                if (
                  error instanceof Error &&
                  "code" in error &&
                  (error.code === "ENOENT" || error.code === "ENOTDIR")
                )
                  return undefined;
                throw error;
              }),
            catch: (error) => error,
          }).pipe(
            Effect.catch((error) =>
              Effect.logWarning("store: an unsettled marker could not be read").pipe(
                Effect.annotateLogs({ marker, error: String(error) }),
                Effect.as(undefined),
              ),
            ),
          );
          if (stat?.isFile() === true)
            unsettled.push({
              storePath: path.join(config.root, entry, "repo.git"),
              markedAtMs: stat.mtimeMs,
            });
        }
        return unsettled.toSorted((a, b) => a.markedAtMs - b.markedAtMs);
      });

      const adopt = Effect.fn("StoreRepositories.adopt")(function* (
        directory: string,
        source: RepositoryCloneUrl,
        remoteEnv: GitRemoteEnvironment,
        onProgress: (progress: AdoptProgress) => void = () => undefined,
      ) {
        const projectDir = path.join(config.root, directory);
        const storePath = path.join(projectDir, "repo.git");
        const attempt = Effect.gen(function* () {
          yield* Effect.promise(() => fs.promises.mkdir(config.root, { recursive: true }));
          const env = yield* gitRemoteEnvironment(remoteEnv, {
            direction: "clone",
            remote: source,
            env: {},
            cwd: config.root,
            destinationPath: storePath,
            cloneKind: "bare",
          });
          onProgress({ _tag: "Cloning", git: null });
          yield* readOnceMoreOverHttp1(
            (http) =>
              gitReportingProgress(
                [...http, "clone", "--bare", "--progress", "--", source, storePath],
                config.root,
                env,
                (progress) => onProgress({ _tag: "Cloning", git: progress }),
              ),
            (error) => error.stderr,
          );
          onProgress({ _tag: "Checking" });
          // A SHA-256 repository is refused before anything is made of it, and the clone it just
          // made is removed.
          // Refused, died or interrupted there: nothing would remove that clone after.
          yield* refuseUnsupportedRepository(storePath).pipe(
            Effect.onError(() =>
              Effect.promise(() => fs.promises.rm(storePath, { recursive: true, force: true })),
            ),
          );
          // Bare clones don't fetch new branches by default — make later syncs sane.
          yield* git(
            ["config", "remote.origin.fetch", "+refs/heads/*:refs/remotes/origin/*"],
            storePath,
          );
          yield* ensureExcludes(storePath);
          yield* ensureSharedGroup(storePath);
          const defaultBranch = yield* git(["symbolic-ref", "--short", "HEAD"], storePath);
          const head = yield* git(["rev-parse", "HEAD"], storePath);
          return { storePath, defaultBranch, headSha: sha(head) };
        });
        return yield* attempt.pipe(
          // git removes the clone it could not finish, but not the directory it made to hold it.
          Effect.onError(() =>
            Effect.promise(async () => {
              const left = await fs.promises.readdir(projectDir).catch(() => null);
              if (left !== null && left.length === 0) await fs.promises.rmdir(projectDir);
            }),
          ),
          Effect.catch((cause) => Effect.fail(new AdoptError({ directory, source, cause }))),
        );
      }, Effect.scoped);

      const setDefaultBranch = Effect.fnUntraced(function* (storePath: string, branch: string) {
        yield* git(["check-ref-format", "--branch", branch], storePath);
        const head = `refs/heads/${branch}`;
        yield* git(["rev-parse", "--verify", "--quiet", `${head}^{commit}`], storePath).pipe(
          Effect.catch(() =>
            git(
              ["rev-parse", "--verify", `refs/remotes/origin/${branch}^{commit}`],
              storePath,
            ).pipe(Effect.flatMap((at) => git(["update-ref", head, at], storePath))),
          ),
        );
        yield* git(["symbolic-ref", "HEAD", head], storePath);
      });

      const copyRepository = Effect.fn("StoreRepositories.copyRepository")(function* (
        directory: string,
        source: { readonly storePath: string; readonly originUrl: string | null },
      ) {
        const projectDir = path.join(config.root, directory);
        const storePath = path.join(projectDir, "repo.git");
        const attempt = Effect.gen(function* () {
          const defaultBranch = yield* git(["symbolic-ref", "--short", "HEAD"], source.storePath);
          yield* Effect.promise(() => fs.promises.mkdir(projectDir, { recursive: true }));
          yield* git(["init", "--bare", "--template=", storePath], config.root);
          // A fetch over the local transport, not `clone --local`: that one hard-links objects, and
          // a workspace writing through a shared file would reach the other project.
          yield* git(
            [
              "-c",
              "gc.auto=0",
              "-c",
              "maintenance.auto=false",
              "fetch",
              "--no-tags",
              "--no-write-fetch-head",
              source.storePath,
              "+refs/heads/*:refs/heads/*",
              "+refs/remotes/origin/*:refs/remotes/origin/*",
              "+refs/tags/*:refs/tags/*",
              `^${SESSION_BRANCHES}`,
            ],
            storePath,
          );
          if (source.originUrl !== null) {
            yield* git(["config", "remote.origin.url", source.originUrl], storePath);
            yield* git(
              ["config", "remote.origin.fetch", "+refs/heads/*:refs/remotes/origin/*"],
              storePath,
            );
          }
          yield* setDefaultBranch(storePath, defaultBranch);
          yield* ensureExcludes(storePath);
          yield* ensureSharedGroup(storePath);
          return {
            storePath,
            defaultBranch,
            headSha: sha(yield* git(["rev-parse", "HEAD"], storePath)),
          };
        });
        return yield* attempt.pipe(
          Effect.onError(() =>
            Effect.promise(() => fs.promises.rm(projectDir, { recursive: true, force: true })),
          ),
        );
      });

      const refreshFromOrigin = Effect.fn("StoreRepositories.refreshFromOrigin")(function* (
        storePath: string,
        remoteEnv: GitRemoteEnvironment,
      ) {
        // Both refspecs in one fetch: heads for the store's own tree reads (files listing,
        // default-branch resolution), remote-tracking for base resolution. Forced — the store
        // holds no local work on origin's branches. Sessions commit on `mend/*` only, and
        // landings push `mend/*` to origin (docs/adr/0007-landing.md), so the negative refspec
        // keeps origin's `mend/*` from overwriting, or refusing to fetch into, a session branch a
        // worktree has checked out.
        yield* refuseRemoteCredentials(storePath);
        const env = yield* gitRemoteEnvironment(remoteEnv, {
          direction: "read",
          remote: "origin",
          repositoryPath: storePath,
          env: {},
        });
        yield* git(
          [
            "fetch",
            "origin",
            "+refs/heads/*:refs/heads/*",
            "+refs/heads/*:refs/remotes/origin/*",
            `^${SESSION_BRANCHES}`,
          ],
          storePath,
          env,
        );
      }, Effect.scoped);

      const listBranches = Effect.fnUntraced(function* (
        storePath: string,
        options?: BranchListingOptions,
      ) {
        const fields = "%09%(objectname)%09%(committerdate:iso-strict)";
        const defaultBranch = yield* git(["symbolic-ref", "--short", "HEAD"], storePath);
        // Origin's view wins where both exist: local heads freeze at adoption, remote-tracking
        // refs move with every fetch. Local-only heads still list (bases can be local).
        const remote = options?.localOnly
          ? ""
          : yield* git(
              ["for-each-ref", `--format=%(refname:lstrip=3)${fields}`, "refs/remotes/origin"],
              storePath,
            );
        const local = yield* git(
          ["for-each-ref", `--format=%(refname:lstrip=2)${fields}`, "refs/heads"],
          storePath,
        );
        const byName = new Map<string, { name: string; sha: Sha; committedAt: string }>();
        // Session branches (`mend/<name>`, `mend/wt/<id>`, `mend/session/<id>`) and the branches
        // landings push to origin under the same names are never a base.
        for (const line of local.split("\n")) {
          const parsed = branchLine(line);
          if (parsed === null || (!options?.includeSessionBranches && isSessionBranch(parsed.name)))
            continue;
          byName.set(parsed.name, parsed);
        }
        for (const line of remote.split("\n")) {
          const parsed = branchLine(line);
          if (
            parsed === null ||
            parsed.name === "HEAD" ||
            (!options?.includeSessionBranches && isSessionBranch(parsed.name))
          )
            continue;
          byName.set(parsed.name, parsed);
        }
        return [...byName.values()]
          .toSorted((a, b) => b.committedAt.localeCompare(a.committedAt))
          .map((entry) => ({ ...entry, isDefault: entry.name === defaultBranch }));
      });

      const retainedStoreProblem = Effect.fnUntraced(function* (
        storePath: string,
        directories: ReadonlyArray<string>,
      ) {
        const problem = yield* Effect.promise(async () => {
          const parent = path.dirname(storePath);
          if (!withinStore(parent))
            return `The kept repository is at ${storePath}, outside the store root ${config.root} Mend runs with now. Run Mend with the store root it was adopted under to restore it.`;
          try {
            if (!(await linkFreeBelowRoot(storePath)))
              return "The kept repository uses a symbolic link. Its identity needs recovery.";
            if (!(await fs.promises.stat(storePath)).isDirectory())
              return "The kept repository is missing.";
            for (const directory of directories) {
              const base = path.join(parent, "worktrees");
              const checkout = path.resolve(base, directory);
              if (!checkout.startsWith(`${base}${path.sep}`))
                return "A kept worktree path is outside its project.";
              if (
                !(await linkFreeBelowRoot(checkout)) ||
                !(await fs.promises.stat(checkout)).isDirectory()
              )
                return `The kept worktree ${directory} is missing.`;
            }
            return null;
          } catch {
            return "The kept repository or one of its worktrees is missing or unreadable.";
          }
        });
        if (problem !== null) return problem;
        return yield* git(["rev-parse", "--is-bare-repository"], storePath).pipe(
          Effect.map((value) =>
            value.trim() === "true" ? null : "The kept repository is not a bare repository.",
          ),
          Effect.orElseSucceed(() => "The kept repository cannot be read by git."),
        );
      });

      // Off the event loop: a kept project's worktrees can hold hundreds of thousands of files.
      const projectDiskUsage = Effect.fnUntraced(function* (storePaths: ReadonlyArray<string>) {
        const parents = storePaths.map((storePath) => path.dirname(storePath));
        if (!parents.every(withinStore)) return null;
        return yield* Effect.promise(async () => {
          try {
            for (const parent of parents) if (!(await linkFreeBelowRoot(parent))) return null;
            const seen = new Set<string>();
            let total = 0;
            let pending = [...parents];
            while (pending.length > 0) {
              const level = pending;
              pending = [];
              for (let start = 0; start < level.length; start += DISK_WALK_IN_FLIGHT) {
                await Promise.all(
                  level.slice(start, start + DISK_WALK_IN_FLIGHT).map(async (entry) => {
                    const stat = await fs.promises.lstat(entry);
                    const identity = `${stat.dev}:${stat.ino}`;
                    if (seen.has(identity)) return;
                    seen.add(identity);
                    total += stat.blocks * 512;
                    if (stat.isDirectory())
                      for (const child of await fs.promises.readdir(entry))
                        pending.push(path.join(entry, child));
                  }),
                );
              }
            }
            return total;
          } catch {
            return null;
          }
        });
      });

      const removeProjectStore = Effect.fn("StoreRepositories.removeProjectStore")(function* (
        storePath: string,
      ) {
        return yield* Effect.promise(
          async (): Promise<{
            readonly leftover: string | null;
            readonly outsideRoot?: string;
          }> => {
            const parent = path.dirname(storePath);
            if (!withinStore(parent)) return { leftover: parent, outsideRoot: config.root };
            if (await confirmedAbsent(parent)) return { leftover: null };
            try {
              if (!(await linkFreeBelowRoot(parent))) return { leftover: parent };
            } catch {
              return { leftover: parent };
            }
            return rmBestEffort(parent);
          },
        );
      });

      const removeRepository = Effect.fn("StoreRepositories.removeRepository")(function* (
        storePath: string,
      ) {
        return yield* Effect.promise(async (): Promise<{ readonly leftover: string | null }> => {
          const parent = path.dirname(storePath);
          if (!withinStore(parent)) return { leftover: storePath };
          if (await confirmedAbsent(parent)) return { leftover: null };
          try {
            if (!(await linkFreeBelowRoot(parent))) return { leftover: storePath };
          } catch {
            return { leftover: storePath };
          }
          await fs.promises.rm(path.join(parent, UNSETTLED_REPOSITORY_MARKER), { force: true });
          const worktrees = await rmBestEffort(worktreesRootOf(storePath));
          const repository = await rmBestEffort(storePath);
          const left = await fs.promises.readdir(parent).catch(() => null);
          if (left !== null && left.length === 0) await rmBestEffort(parent);
          return { leftover: repository.leftover ?? worktrees.leftover };
        });
      });

      const removeProjectDirectory = Effect.fnUntraced(function* (projectId: ProjectId) {
        const { leftover } = yield* removeProjectStore(
          path.join(config.root, projectId, "repo.git"),
        );
        return { leftover };
      });

      return StoreRepositories.of({
        copyRepository,
        setDefaultBranch,
        removeRepository,
        removeProjectDirectory,
        createRepository,
        settleCreatedRepository,
        unsettledRepositories,
        adopt,
        refreshFromOrigin,
        listBranches,
        retainedStoreProblem,
        projectDiskUsage,
        removeProjectStore,
        freshenBase,
      });
    },
  );

  static readonly layer: Layer.Layer<StoreRepositories, never, StoreConfig> = Layer.effect(
    this,
    this.make,
  );
}
