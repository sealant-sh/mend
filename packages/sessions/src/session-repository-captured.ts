import {
  CaptureRetentionRepo,
  CaptureChainsRepo,
  ProjectRepositories,
  ProjectsRepo,
  SessionHistoryRepo,
  StoreRefsRepo,
  WorktreesRepo,
} from "@mend/db";
import { BlobStore, GitOpsRunner, StoreWorktrees, type StoreServices } from "@mend/store";
import { Effect, Layer } from "effect";

import { CaptureChannel } from "./capture-channel.ts";
import {
  saveRollbackRecovery,
  restoreRollbackFiles,
  inspectRollbackFiles,
  hydrateRollbackRecovery,
  retainRollbackFileEvidence,
} from "./rollback-files.ts";
import { makeCapturedAttaches } from "./session-repository-captured-attaches.ts";
import { makeCapturedCheckpoints } from "./session-repository-captured-checkpoints.ts";
import type { CapturedRepositoryContext } from "./session-repository-captured-context.ts";
import { makeCapturedCreates } from "./session-repository-captured-creates.ts";
import { makeCapturedPacks } from "./session-repository-captured-packs.ts";
import { makeCapturedRoots } from "./session-repository-captured-roots.ts";
import { gitFailure } from "./session-repository-captured-words.ts";
import { SessionRepository } from "./session-repository.ts";

export const SessionRepositoryCapturedLayer: Layer.Layer<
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
  | ProjectRepositories
> = Layer.effect(
  SessionRepository,
  Effect.gen(function* () {
    const storeWorktrees = yield* StoreWorktrees;
    const projects = yield* ProjectsRepo;
    const projectRepositories = yield* ProjectRepositories;
    const worktrees = yield* WorktreesRepo;
    const history = yield* SessionHistoryRepo;
    const blobs = yield* BlobStore;
    const captureRetention = yield* CaptureRetentionRepo;
    const captureChains = yield* CaptureChainsRepo;
    const refs = yield* StoreRefsRepo;
    const runner = yield* GitOpsRunner;
    const channel = yield* CaptureChannel;

    const ctx: CapturedRepositoryContext = {
      storeWorktrees,
      projects,
      projectRepositories,
      worktrees,
      history,
      blobs,
      captureRetention,
      captureChains,
      refs,
      runner,
      channel,
    };
    const step0 = makeCapturedPacks(ctx);
    const step1 = makeCapturedCheckpoints(ctx, { ...step0 });
    const step2 = makeCapturedCreates(ctx, { ...step0, ...step1 });
    const step3 = makeCapturedAttaches(ctx, { ...step0, ...step1, ...step2 });
    const { attachRoot, prepareStandbyRoot } = makeCapturedRoots(ctx, { ...step0, ...step3 });
    const {
      checkpoint,
      retainHistory,
      packCheckpoint,
      createWorktree,
      attachWorktree,
      prepareStandby,
    } = { ...step0, ...step1, ...step2, ...step3 };

    const renameBranch: SessionRepository["Service"]["renameBranch"] = (
      projectId,
      worktreeName,
      newBranch,
    ) =>
      Effect.gen(function* () {
        const repository = yield* projectRepositories.firstOf(projectId);
        const worktree = yield* worktrees.byName(projectId, worktreeName);
        if (worktree === null) {
          return yield* gitFailure(repository.storePath, "rename", `no worktree "${worktreeName}"`);
        }
        const current = yield* refs.get(repository.id, `refs/heads/${worktree.branch}`);
        const sha = current?.sha ?? worktree.baseSha;
        yield* refs
          .set(repository.id, `refs/heads/${newBranch}`, sha, null)
          .pipe(
            Effect.mapError(() =>
              gitFailure(repository.storePath, "rename", `branch "${newBranch}" already exists`),
            ),
          );
        if (current !== null) {
          yield* refs.remove(repository.id, current.name, current.version).pipe(
            Effect.ignore({
              log: "Warn",
              message: "session repository captured: remove failed; skipped",
            }),
          );
        }
        // The executor learns the new ref on its next plan; a rename never moves bytes.
      });

    const discardBranch: NonNullable<SessionRepository["Service"]["discardBranch"]> = (
      repository,
      branch,
    ) =>
      Effect.gen(function* () {
        const claimed = yield* refs.get(repository.id, `refs/heads/${branch}`);
        if (claimed === null) return;
        yield* refs.remove(repository.id, claimed.name, claimed.version).pipe(
          Effect.ignore({
            log: "Warn",
            message: "session repository captured: a claimed branch was not given back",
          }),
        );
      });

    const hasStart: NonNullable<SessionRepository["Service"]["hasStart"]> = (
      repository,
      refName,
      remoteEnv,
    ) =>
      Effect.gen(function* () {
        // A branch of another worktree's is a ref of Mend's own, in no store branch.
        if ((yield* refs.get(repository.id, `refs/heads/${refName}`)) !== null) return true;
        return yield* storeWorktrees.resolveBase(repository.storePath, refName, remoteEnv).pipe(
          Effect.as(true),
          Effect.catch((error) =>
            Effect.logInfo(
              "session repository captured: a repository does not have the start",
            ).pipe(
              Effect.annotateLogs({
                repository: repository.name,
                refName,
                unknown: error.unknownBase !== undefined,
              }),
              Effect.as(false),
            ),
          ),
        );
      });

    const resetWorktree: SessionRepository["Service"]["resetWorktree"] = (
      projectId,
      worktreeName,
    ) =>
      projectRepositories
        .firstOf(projectId)
        .pipe(
          Effect.flatMap((repository) =>
            gitFailure(
              repository.storePath,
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

    const worktreeMount: SessionRepository["Service"]["worktreeMount"] = (projectId) =>
      projects.byId(projectId).pipe(Effect.map(() => undefined));

    return {
      saveRollbackRecovery,
      restoreRollbackFiles,
      inspectRollbackFiles,
      hydrateRollbackRecovery,
      retainRollbackFileEvidence,
      createWorktree,
      attachWorktree,
      attachRoot,
      prepareStandby,
      prepareStandbyRoot,
      discardBranch,
      hasStart,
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
