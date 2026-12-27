import { ProjectRepositories } from "@mend/db";
import type { WorktreeId } from "@mend/domain";
import { redactRepositoryUrl } from "@mend/domain/workbench";
import { Effect, Layer } from "effect";
import * as Context from "effect/Context";

/**
 * The remotes of a captured workspace's repository. A session in capture mode works in a
 * repository sealantd builds itself — `git init`, then the head capture's packs — and a remote is
 * configuration of Mend's own store, which never travels in a capture. Without this the
 * repository has no `origin`, and `git push origin` inside a session fails before it reaches the
 * git transport. `plan.get` names them and sealantd sets them (sealantd ADR-0015, "Remotes of
 * the worktree"), at boot and at every re-plan.
 *
 * Only the name and the URL travel. The credential stays here: git's ssh inside the workspace is
 * the transport shim, and Mend signs on this machine (docs/GIT-ACCESS.md).
 */
export interface PlanRemote {
  readonly name: string;
  readonly url: string;
}

export class CaptureRemotes extends Context.Service<
  CaptureRemotes,
  {
    /**
     * The remotes of the repository a worktree is a checkout of. Never fails: one that cannot be
     * read names none.
     */
    readonly ofWorktree: (worktreeId: WorktreeId) => Effect.Effect<ReadonlyArray<PlanRemote>>;
  }
>()("@mend/sessions/CaptureRemotes") {
  /** No remotes travel (tests of the routes alone). */
  static readonly layerOff: Layer.Layer<CaptureRemotes> = Layer.succeed(CaptureRemotes, {
    ofWorktree: () => Effect.succeed([]),
  });

  static readonly layer: Layer.Layer<CaptureRemotes, never, ProjectRepositories> = Layer.effect(
    CaptureRemotes,
    Effect.gen(function* () {
      const projectRepositories = yield* ProjectRepositories;
      return {
        ofWorktree: (worktreeId) =>
          projectRepositories.ofWorktree(worktreeId).pipe(
            Effect.map((repository) =>
              repository.originUrl === null
                ? []
                : [{ name: "origin", url: workspaceRemoteUrl(repository.originUrl) }],
            ),
            Effect.catchDefect((cause) =>
              Effect.logWarning("capture remotes: the repository could not be read").pipe(
                Effect.annotateLogs({ worktreeId, cause: String(cause) }),
                Effect.as([]),
              ),
            ),
          ),
      };
    }),
  );
}

/**
 * The URL as the workspace may hold it, and as an exec's argv or a log line may carry it. An
 * adopted origin from before 0.36 can hold a credential in its user part: `https://user:token@host/…`,
 * `https://x-access-token:ghs_…@host/…`, `https://oauth2:glpat-…@host/…`, or a token alone as the
 * user name, `https://ghp_…@github.com/…` (review of mend#555, P2-2). Nothing secret enters a
 * workspace: the rule is `redactRepositoryUrl`, the one every project read applies.
 */
export const workspaceRemoteUrl = (originUrl: string): string => redactRepositoryUrl(originUrl);
