import { CaptureRetentionRepo, CheckpointsRepo, StoreRefsRepo, CaptureChainsRepo } from "@mend/db";
import { Sha } from "@mend/domain";
import { type Checkpoint, checkpointAt, setOrdinalOf } from "@mend/domain/workbench";
import { derivedPackPrefix, ensureCaptureCache, ChangeActions } from "@mend/sessions";
import {
  BlobStore,
  type BlobStoreError,
  GitOpsRunner,
  GIT_OBJECT_ID,
  holdsCommitOn,
  PushRefusedError,
  landedRefOf,
  packIdxKeyOf,
  type CaptureManifest,
} from "@mend/store";
import { Effect, Layer } from "effect";

import {
  branchWords,
  CACHE_NOT_READY,
  COMMIT_NOT_KEPT,
  gitWords,
  landingPushWords,
  missingWords,
} from "./git-words.ts";
import { LandingGit, LandingStepError, type LandingPlace } from "./landing.ts";

/**
 * `LandingGit` for a capture-backed session (ADR 0002, the default store kind): the worktree has
 * no directory beside Mend, so steps 1 to 3 run in the runner cache that already serves the
 * change's review diff (docs/adr/0007-landing.md, "Where each step runs"). The push goes from
 * that cache to the project's origin URL. Nothing runs in an executor.
 *
 * Mend's commit never reaches the executor's branch: the cache's refs are rewritten from the
 * capture on every `ensure`. So a landing's commit is packed under the project's derived prefix,
 * like a derived checkpoint, and the landed head is kept under `refs/mend/landed/<worktree>` in
 * `store_refs`, which every later `ensure` brings back. The next landing parents on it and the
 * agent's head by the store's `planLanding`, so it fast-forwards from what origin holds even
 * after the agent committed. A bundle's commit is neither uploaded nor kept.
 */

export { landedRefOf };

const stepError = (step: LandingStepError["step"], message: string) =>
  new LandingStepError({ step, message });

/** Only the immutable capture's HEAD/ref names the agent head; merged store refs may be newer. */
const agentHeadOf = (manifest: CaptureManifest): Effect.Effect<Sha, LandingStepError> => {
  const git = manifest.sections.git;
  const head = git.head.startsWith("refs/") ? git.refs[git.head] : git.head;
  return head === undefined || !GIT_OBJECT_ID.test(head)
    ? Effect.fail(
        stepError("checkpoint", "the capture does not name an agent head · nothing published"),
      )
    : Effect.succeed(Sha.make(head));
};

/** How many checkpoints a landing takes while captures keep registering under it. */
const HEAD_MOVED_ATTEMPTS = 3;

export const LandingGitCapturedLayer: Layer.Layer<
  LandingGit,
  never,
  | ChangeActions
  | BlobStore
  | GitOpsRunner
  | StoreRefsRepo
  | CheckpointsRepo
  | CaptureChainsRepo
  | CaptureRetentionRepo
> = Layer.effect(
  LandingGit,
  Effect.gen(function* () {
    const engineChangeActions = yield* ChangeActions;
    const changeActions = yield* ChangeActions;
    const captureRetention = yield* CaptureRetentionRepo;
    const captureChains = yield* CaptureChainsRepo;
    const blobs = yield* BlobStore;
    const runner = yield* GitOpsRunner;
    const refs = yield* StoreRefsRepo;
    const checkpoints = yield* CheckpointsRepo;

    /** The cache over the worktree's chain head, with Mend's derived packs installed. */
    const ensureOf = (place: LandingPlace, step: LandingStepError["step"]) =>
      ensureCaptureCache(place.project.id, place.worktree.id).pipe(
        Effect.provideService(CaptureChainsRepo, captureChains),
        Effect.provideService(CaptureRetentionRepo, captureRetention),
        Effect.provideService(BlobStore, blobs),
        Effect.provideService(GitOpsRunner, runner),
        Effect.provideService(StoreRefsRepo, refs),
        Effect.mapError((error) =>
          stepError(step, error._tag === "GitError" ? gitWords(error, null) : error.message),
        ),
      );
    const cacheOf = (place: LandingPlace, step: LandingStepError["step"]) =>
      ensureOf(place, step).pipe(Effect.map((ready) => ready.cache));

    /** Restore only the checkpoint's exact capture and its worktree's derived objects. */
    const historicalOf = (place: LandingPlace, checkpoint: Checkpoint) =>
      Effect.gen(function* () {
        const missing = (reason: string) =>
          stepError(
            "checkpoint",
            `the checkpoint's historical Git evidence is unavailable · ${reason} · bundle not made`,
          );
        if (checkpoint.worktreeId !== place.worktree.id) {
          return yield* missing("the checkpoint belongs to another worktree");
        }
        const captureId = yield* checkpoints.captureIdOf(checkpoint.id, place.worktree.id);
        if (captureId === null) return yield* missing("its recorded capture is no longer retained");
        const ready = yield* ensureCaptureCache(place.project.id, place.worktree.id, {
          captureId,
        }).pipe(
          Effect.provideService(CaptureChainsRepo, captureChains),
          Effect.provideService(CaptureRetentionRepo, captureRetention),
          Effect.provideService(BlobStore, blobs),
          Effect.provideService(GitOpsRunner, runner),
          Effect.provideService(StoreRefsRepo, refs),
          Effect.mapError((error) => stepError("checkpoint", `${error.message} · bundle not made`)),
        );
        const agentHead = yield* agentHeadOf(ready.manifest).pipe(
          Effect.mapError(() => missing("its capture does not name an agent head")),
        );
        const checkpointTree = yield* runner
          .treeOf(ready.cache, checkpoint.sha)
          .pipe(Effect.mapError(() => missing("its checkpoint Git objects are not retained")));
        const capturedTree = yield* runner
          .treeOf(ready.cache, ready.worktreeTree)
          .pipe(Effect.mapError(() => missing("its captured tree is not retained")));
        if (checkpointTree !== capturedTree)
          return yield* missing("its checkpoint tree differs from its recorded capture");
        yield* runner
          .treeOf(ready.cache, agentHead)
          .pipe(Effect.mapError(() => missing("its agent Git objects are not retained")));
        return { cache: ready.cache, agentHead };
      });

    const originOf = (place: LandingPlace, step: LandingStepError["step"]) =>
      place.repository.originUrl === null
        ? Effect.fail(stepError(step, "the project has no origin"))
        : Effect.succeed(place.repository.originUrl);

    return {
      withMutation: engineChangeActions.withWorktreeGit,
      // Every landing comes through here — the Land panel, Slack's button, `mend land` and a
      // completed turn — so this is where it waits for the executor's captures
      // (`landingCheckpoint`): a flush that caught up, or a known absence of anything more.
      // Unknown is not caught up. The agent's head is read from the very capture the checkpoint
      // was derived from; a capture registered in between is read again, and a head that keeps
      // moving refuses the landing rather than pair one capture's tree with another's branch.
      //
      // In a worktree of several repositories that checkpoint is one in each at one moment: the
      // engine answers the first's, and another repository lands its own of the same moment
      // (docs/adr/0032). One landing right after them lands at `moment`, with no new checkpoint,
      // while its head is still the capture it was taken from.
      checkpoint: (scope, trigger, moment) =>
        Effect.gen(function* () {
          const heldAt = (at: number) =>
            Effect.gen(function* () {
              const checkpoint = checkpointAt(
                yield* checkpoints.listForWorktree(scope.worktree.id),
                at,
              );
              if (checkpoint === null) return null;
              const captureId = yield* checkpoints.captureIdOf(checkpoint.id, scope.worktree.id);
              return { checkpoint, captureId };
            });
          if (moment !== undefined) {
            const held = yield* heldAt(moment);
            const ready = yield* ensureOf(scope, "checkpoint");
            if (held !== null && held.captureId === ready.head.id) {
              return {
                checkpoint: held.checkpoint,
                agentHead: yield* agentHeadOf(ready.manifest),
              };
            }
          }
          for (let attempt = 1; ; attempt += 1) {
            const asked = yield* changeActions.landingCheckpoint(scope.session.id, trigger).pipe(
              Effect.tapError((error) =>
                error._tag === "GitError" || error._tag === "CapturesBehindError"
                  ? Effect.void
                  : Effect.logWarning("landing: no checkpoint taken").pipe(
                      Effect.annotateLogs({ sessionId: scope.session.id, error: error._tag }),
                    ),
              ),
              Effect.mapError((error) =>
                stepError(
                  "checkpoint",
                  error._tag === "GitError"
                    ? gitWords(error, null)
                    : error._tag === "CapturesBehindError"
                      ? error.stopping
                        ? "the session is stopping · nothing landed · land after it settles"
                        : `the workspace's captures have not caught up · asked ${error.attempts} times · nothing landed · try again`
                      : `${missingWords(error._tag)} · nothing landed`,
                ),
              ),
            );
            const taken =
              scope.worktree.id === scope.session.worktreeId
                ? asked
                : yield* heldAt(setOrdinalOf(asked.checkpoint));
            if (taken === null) {
              return yield* stepError(
                "checkpoint",
                "this repository isn't in the worktree yet · nothing landed · start the session again",
              );
            }
            const ready = yield* ensureOf(scope, "checkpoint");
            if (taken.captureId === null || ready.head.id === taken.captureId) {
              return {
                checkpoint: taken.checkpoint,
                agentHead: yield* agentHeadOf(ready.manifest),
              };
            }
            if (attempt >= HEAD_MOVED_ATTEMPTS) {
              return yield* stepError(
                "checkpoint",
                "the workspace's captures kept moving while landing · nothing landed · try again",
              );
            }
          }
        }),
      latest: (scope) =>
        Effect.gen(function* () {
          const checkpoint = yield* checkpoints.latestForWorktree(scope.worktree.id);
          if (checkpoint === null) return { checkpoint, agentHead: scope.worktree.baseSha };
          const historical = yield* historicalOf(scope, checkpoint);
          return { checkpoint, agentHead: historical.agentHead };
        }),
      commit: (scope, input) =>
        Effect.gen(function* () {
          const historical = input.keep ? null : yield* historicalOf(scope, input.checkpoint);
          if (historical !== null && historical.agentHead !== input.agentHead) {
            return yield* stepError(
              "commit",
              "the supplied agent head differs from the checkpoint's recorded head · bundle not made",
            );
          }
          const cache = historical?.cache ?? (yield* cacheOf(scope, "commit"));
          const landed = yield* runner
            .landingCommit(cache, {
              agentHead: input.agentHead,
              lastLanded: input.lastLanded,
              checkpoint: input.checkpoint.sha,
              author: input.author,
              message: input.message,
            })
            .pipe(
              Effect.tapError((error) =>
                error._tag === "GitError"
                  ? Effect.void
                  : Effect.logWarning("landing: the runner cache failed at commit").pipe(
                      Effect.annotateLogs({
                        sessionId: scope.session.id,
                        error: error._tag,
                        cause: String(error.cause),
                      }),
                    ),
              ),
              Effect.mapError((error) =>
                stepError(
                  "commit",
                  error._tag === "GitError" ? gitWords(error, null) : CACHE_NOT_READY,
                ),
              ),
            );
          const result = {
            head: landed.head,
            commitSha: landed.written?.sha ?? null,
            nothingNew: landed.nothingNew,
          };
          // A bundle's commit stays in this cache for the bundle and nowhere else.
          if (!input.keep) return result;
          if (landed.written !== null) {
            const { derived } = landed.written;
            const key = `${derivedPackPrefix(scope.project.id)}${derived.packSha256}`;
            // What failed goes to the log; the landing's record says what it means.
            const notKept = (error: BlobStoreError) =>
              Effect.logWarning("landing: the landing commit was not kept").pipe(
                Effect.annotateLogs({
                  sessionId: scope.session.id,
                  error: error._tag,
                  operation: error.operation,
                  key: error.key,
                  cause: String(error.cause),
                }),
              );
            const kept = <A>(write: Effect.Effect<A, BlobStoreError>) =>
              write.pipe(
                Effect.tapError(notKept),
                Effect.mapError(() => stepError("commit", COMMIT_NOT_KEPT)),
              );
            yield* kept(blobs.put(key, derived.pack, { ifAbsent: true }));
            yield* kept(blobs.put(packIdxKeyOf(key), derived.idx, { ifAbsent: true }));
            yield* captureRetention.recordPacks([
              {
                key,
                class: "git",
                bytes: derived.pack.byteLength,
                worktreeId: scope.worktree.id,
                epoch: null,
                platform: null,
              },
            ]);
          }
          const name = landedRefOf(scope.worktree.id);
          const existing = yield* refs.get(scope.repository.id, name);
          if (existing?.sha !== landed.head) {
            yield* refs
              .set(scope.repository.id, name, landed.head, existing?.version ?? null)
              .pipe(
                Effect.mapError(() =>
                  stepError("commit", `${name} moved while landing · another landing ran at once`),
                ),
              );
          }
          return result;
        }),
      push: (scope, input) =>
        Effect.gen(function* () {
          const remote = input.remote ?? (yield* originOf(scope, "push"));
          const cache = yield* cacheOf(scope, "push");
          return yield* runner
            .push(cache, {
              remote,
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
                    stepError(
                      "push",
                      gitWords(
                        error,
                        scope.repository.gitAuthMode,
                        scope.repository.originUrl,
                        input.remote,
                      ),
                    ),
                  ),
                InvalidBranchError: (error) => Effect.fail(stepError("push", branchWords(error))),
              }),
            );
        }),
      changedFiles: (scope, input) =>
        Effect.gen(function* () {
          const cache = yield* cacheOf(scope, "files");
          return yield* runner
            .diffFileFacts(cache, input.base, input.head)
            .pipe(Effect.mapError((error) => stepError("files", gitWords(error, null))));
        }),
      probe: (place, input) =>
        Effect.gen(function* () {
          const remote = yield* originOf(place, "probe");
          const cache = yield* cacheOf(place, "probe");
          return yield* runner
            .probeRemote(cache, {
              remote,
              sha: input.sha,
              remoteBranch: input.remoteBranch,
              remoteEnv: input.remoteEnv,
            })
            .pipe(
              Effect.mapError((error) =>
                stepError(
                  "probe",
                  error._tag === "GitError"
                    ? gitWords(error, place.repository.gitAuthMode, place.repository.originUrl)
                    : branchWords(error),
                ),
              ),
            );
        }),
      holds: (scope, input) =>
        Effect.gen(function* () {
          const cache =
            input.checkpoint === undefined
              ? yield* cacheOf(scope, "bundle")
              : (yield* historicalOf(scope, input.checkpoint)).cache;
          return yield* holdsCommitOn(cache.path, input.sha, input.base);
        }).pipe(Effect.catch(() => Effect.succeed(false))),
      bundle: (scope, input) =>
        Effect.gen(function* () {
          const cache =
            input.checkpoint === undefined
              ? yield* cacheOf(scope, "bundle")
              : (yield* historicalOf(scope, input.checkpoint)).cache;
          return yield* runner.bundle(cache, input).pipe(
            Effect.catchTags({
              GitError: (error) => Effect.fail(stepError("bundle", gitWords(error, null))),
              InvalidBranchError: (error) => Effect.fail(stepError("bundle", branchWords(error))),
            }),
          );
        }),
    };
  }),
);
