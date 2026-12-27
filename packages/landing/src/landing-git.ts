import { CheckpointsRepo } from "@mend/db";
import { Sha } from "@mend/domain";
import { ChangeActions } from "@mend/sessions";
import {
  git as gitIn,
  type GitError,
  holdsCommitOn,
  PushRefusedError,
  worktreePathOf,
  StoreReads,
  StoreRemotes,
  StoreWorktrees,
  type StoreWorktreesShape,
  type StoreServices,
} from "@mend/store";
import { Effect, Layer } from "effect";

import { branchWords, gitWords, landingPushWords, missingWords } from "./git-words.ts";
import { LandingGit, LandingStepError, type LandingPlace } from "./landing.ts";

/**
 * `LandingGit` for a co-located session: the worktree is a linked worktree of the project's bare
 * store on this machine, so every step runs against the store with `Store`
 * (docs/adr/0007-landing.md, "Where each step runs"). Mend's commit is written in the bare store
 * and kept under `refs/mend/landed/<worktree>`; `mend/<name>` never moves, so the worktree's
 * files, index and HEAD are never touched and the agent's next commit reverts nothing. A
 * capture-backed session (ADR 0002) uses the runner cache instead (`LandingGitCapturedLayer`).
 */

const worktreeDir = (scope: LandingPlace) =>
  worktreePathOf(scope.repository.storePath, scope.worktree.directory);

/**
 * The agent's head as of `at`: the newest commit on the worktree's first-parent line committed
 * by then, else the base. A bundle from an older checkpoint must not sit on a newer agent commit,
 * whose work the checkpoint's tree would undo.
 */
const agentHeadAsOf = (
  store: Pick<StoreWorktreesShape, "headSha">,
  scope: LandingPlace,
  at: Date,
): Effect.Effect<Sha, GitError> =>
  Effect.gen(function* () {
    const head = yield* store.headSha(worktreeDir(scope));
    const asOf = yield* gitIn(
      ["rev-list", "-1", "--first-parent", `--before=@${Math.floor(at.getTime() / 1000)}`, head],
      scope.repository.storePath,
    );
    return asOf === "" ? scope.worktree.baseSha : Sha.make(asOf);
  });

export const LandingGitColocatedLayer: Layer.Layer<
  LandingGit,
  never,
  StoreServices | ChangeActions | CheckpointsRepo
> = Layer.effect(
  LandingGit,
  Effect.gen(function* () {
    const storeWorktrees = yield* StoreWorktrees;
    const storeReads = yield* StoreReads;
    const storeRemotes = yield* StoreRemotes;
    const engineChangeActions = yield* ChangeActions;
    const changeActions = yield* ChangeActions;
    const checkpoints = yield* CheckpointsRepo;

    return {
      withMutation: engineChangeActions.withWorktreeGit,
      checkpoint: (scope, trigger) =>
        Effect.gen(function* () {
          // Read before the snapshot, so everything H holds is in the checkpoint's tree: a
          // commit the agent makes in between is in the tree and joins at the next landing.
          const agentHead = yield* storeWorktrees.headSha(worktreeDir(scope));
          const checkpoint = yield* changeActions.checkpointNow(scope.session.id, trigger);
          return { checkpoint, agentHead };
        }).pipe(
          Effect.tapError((error) =>
            error._tag === "GitError"
              ? Effect.void
              : Effect.logWarning("landing: no checkpoint taken").pipe(
                  Effect.annotateLogs({ sessionId: scope.session.id, error: error._tag }),
                ),
          ),
          Effect.mapError(
            (error) =>
              new LandingStepError({
                step: "checkpoint",
                message:
                  error._tag === "GitError"
                    ? gitWords(error, null)
                    : `${missingWords(error._tag)} · nothing landed`,
              }),
          ),
        ),
      latest: (scope) =>
        Effect.gen(function* () {
          const checkpoint = yield* checkpoints.latestForWorktree(scope.worktree.id);
          const agentHead =
            checkpoint === null
              ? yield* storeWorktrees.headSha(worktreeDir(scope))
              : yield* agentHeadAsOf(storeWorktrees, scope, checkpoint.createdAt);
          return { checkpoint, agentHead };
        }).pipe(
          Effect.mapError(
            (error) => new LandingStepError({ step: "checkpoint", message: gitWords(error, null) }),
          ),
        ),
      commit: (scope, input) =>
        storeRemotes
          .landingCommit(scope.repository.storePath, {
            agentHead: input.agentHead,
            lastLanded: input.lastLanded,
            checkpoint: input.checkpoint.sha,
            author: input.author,
            message: input.message,
            keepFor: input.keep ? scope.worktree.id : null,
          })
          .pipe(
            Effect.map((landed) => ({
              head: landed.head,
              commitSha: landed.written?.sha ?? null,
              nothingNew: landed.nothingNew,
            })),
            Effect.mapError(
              (error) => new LandingStepError({ step: "commit", message: gitWords(error, null) }),
            ),
          ),
      push: (scope, input) =>
        storeRemotes
          .push(scope.repository.storePath, {
            remote: input.remote ?? "origin",
            sha: input.sha,
            remoteBranch: input.remoteBranch,
            remoteEnv: input.remoteEnv,
          })
          .pipe(
            Effect.catchTags({
              PushRefusedError: (error) =>
                Effect.fail(
                  new PushRefusedError({
                    ...error,
                    message: landingPushWords(
                      error.message,
                      scope.repository.originUrl,
                      input.remote,
                    ),
                  }),
                ),
              GitError: (error) =>
                Effect.fail(
                  new LandingStepError({
                    step: "push",
                    message: gitWords(
                      error,
                      scope.repository.gitAuthMode,
                      scope.repository.originUrl,
                      input.remote,
                    ),
                  }),
                ),
              InvalidBranchError: (error) =>
                Effect.fail(new LandingStepError({ step: "push", message: branchWords(error) })),
            }),
          ),
      changedFiles: (scope, input) =>
        storeReads
          .diffFileFacts(scope.repository.storePath, input.base, input.head)
          .pipe(
            Effect.mapError(
              (error) => new LandingStepError({ step: "files", message: gitWords(error, null) }),
            ),
          ),
      probe: (place, input) =>
        storeRemotes
          .probeRemote(place.repository.storePath, {
            remote: "origin",
            sha: input.sha,
            remoteBranch: input.remoteBranch,
            remoteEnv: input.remoteEnv,
          })
          .pipe(
            Effect.mapError(
              (error) =>
                new LandingStepError({
                  step: "probe",
                  message:
                    error._tag === "GitError"
                      ? gitWords(error, place.repository.gitAuthMode, place.repository.originUrl)
                      : branchWords(error),
                }),
            ),
          ),
      holds: (scope, input) =>
        holdsCommitOn(scope.repository.storePath, input.sha, input.base).pipe(
          Effect.catch(() => Effect.succeed(false)),
        ),
      bundle: (scope, input) =>
        storeRemotes.bundle(scope.repository.storePath, input).pipe(
          Effect.catchTags({
            GitError: (error) =>
              Effect.fail(new LandingStepError({ step: "bundle", message: gitWords(error, null) })),
            InvalidBranchError: (error) =>
              Effect.fail(new LandingStepError({ step: "bundle", message: branchWords(error) })),
          }),
        ),
    };
  }),
);
