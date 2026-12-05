import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { Effect, Result } from "effect";
import * as Context from "effect/Context";

import { git } from "./git.ts";
import { failedFreshen, fetchedFreshen, skippedFreshen } from "./handoff.ts";
import { refuseRemoteCredentials } from "./remote-credentials.ts";
import { gitRemoteEnvironment, type GitRemoteEnvironment } from "./remote-operation-env.ts";
import { type StoreConfig } from "./store.ts";
import { sha, shareTree } from "./store.ts";

/**
 * The git and disk steps more than one store service takes, over one store root. Built per service
 * with the service's `StoreConfig`: a handful of closures, nothing opened.
 */
export const makeStoreGit = (config: StoreConfig["Service"]) => {
    /**
     * Dependency and artifact stores are never review content. This is
     * git-level policy — `$GIT_COMMON_DIR/info/exclude`, which every linked
     * worktree inherits — so diffs, status, and checkpoints all agree,
     * without touching the project's own .gitignore. Found live: a workspace
     * `pnpm install` dumped `.pnpm-store` (62k files) into the worktree of a
     * repo that doesn't ignore it, and the review diff drowned.
     */
    const MEND_EXCLUDES = ["node_modules/", ".pnpm-store/", ".npm/", "__pycache__/", ".venv/"];

    const ensureExcludes = (storePath: string) =>
      Effect.sync(() => {
        const file = path.join(storePath, "info", "exclude");
        fs.mkdirSync(path.dirname(file), { recursive: true });
        const current = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
        const missing = MEND_EXCLUDES.filter((entry) => !current.includes(entry));
        if (missing.length > 0) {
          fs.appendFileSync(
            file,
            `\n# mend: dependency stores are not review content\n${missing.join("\n")}\n`,
          );
        }
      });

    /**
     * Root-uid defense (a 2026-08-30 bug): workspace containers run git as ROOT
     * against this very gitdir (the worktree's real state lives here, so the pod mounts it),
     * and a root-side `git gc --auto` used to leave `packed-refs` and `refs/heads/mend/`
     * root-owned — after which this process (uid 1000) could not create a session ref and
     * every provision failed. `core.sharedRepository=group` makes every git — root's
     * included — create group-writable files and setgid directories, so whatever uid wrote
     * last, the group keeps write. The one-time walk repairs what THIS uid already owns;
     * files another uid left behind need the out-of-band chown (only root may re-group them).
     * Skipped entirely once the config records the policy — the walk must not tax every
     * worktree create.
     */
    const ensureSharedGroup = Effect.fnUntraced(function* (storePath: string) {
      const current = yield* git(["config", "--get", "core.sharedRepository"], storePath).pipe(
        Effect.catch(() => Effect.succeed("")),
      );
      if (current === "group") return;
      yield* git(["config", "core.sharedRepository", "group"], storePath);
      yield* Effect.sync(() => shareTree(storePath));
    });

    const headSha = Effect.fnUntraced(function* (dir: string) {
      const head = yield* git(["rev-parse", "HEAD"], dir);
      return sha(head);
    });

    /**
     * Freshen one base ref from the project origin before resolving it — best-effort by
     * contract: a session must start offline, on a disconnected bridge, or against a gone
     * remote, just on the base the store already has. `remoteEnv` null means the caller could
     * not resolve credentials (and said why); no fetch is attempted at all.
     */
    const freshenBase = Effect.fn("Store.freshenBase")(function* (
      storePath: string,
      baseRef: string,
      remoteEnv: GitRemoteEnvironment | null,
    ) {
      if (remoteEnv === null) {
        return skippedFreshen("this server has no credential of yours for origin");
      }
      const fetched = yield* refuseRemoteCredentials(storePath).pipe(
        Effect.andThen(
          gitRemoteEnvironment(remoteEnv, {
            direction: "read",
            remote: "origin",
            repositoryPath: storePath,
            env: {},
          }),
        ),
        Effect.flatMap((env) => git(["fetch", "origin", baseRef], storePath, env)),
        Effect.result,
      );
      if (Result.isSuccess(fetched)) return fetchedFreshen;
      yield* Effect.logDebug("store: base freshen skipped").pipe(
        Effect.annotateLogs({ storePath, baseRef, stderr: fetched.failure.stderr }),
      );
      return failedFreshen(fetched.failure.stderr);
    }, Effect.scoped);

  return { MEND_EXCLUDES, ensureExcludes, ensureSharedGroup, headSha, freshenBase };
};

export type StoreGit = ReturnType<typeof makeStoreGit>;
