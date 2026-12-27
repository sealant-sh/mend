import { ReviewRepository } from "@mend/api-contracts";
import {
  CheckpointsRepo,
  type RepositoryChange,
  ReviewSlicesRepo,
  WorktreeChangesRepo,
} from "@mend/db";
import type { ChangeId, ProjectId, WorktreeId } from "@mend/domain";
import {
  type Checkpoint,
  checkpointAt,
  DiffDigest,
  type ReviewSlice,
  setOrdinalOf,
} from "@mend/domain/workbench";
import { WorktreeReads } from "@mend/sessions";
import { Effect } from "effect";

import { digestReviewPatch } from "./review-diff.ts";

/**
 * A review of a worktree of several repositories (docs/adr/0032): each has a change, a chain and
 * slices of its own, and one moment of the worktree is a checkpoint in each at one set ordinal.
 */

/** One repository's change with its checkpoints, oldest first. */
interface ReviewedRepository extends RepositoryChange {
  readonly chain: ReadonlyArray<Checkpoint>;
}

/** Every repository of the worktree, in order; one row for a worktree of one repository. */
export const reviewedRepositories = Effect.fnUntraced(function* (worktreeId: WorktreeId) {
  const checkpoints = yield* CheckpointsRepo;
  const across = yield* (yield* WorktreeChangesRepo).acrossWorktree(worktreeId);
  return yield* Effect.forEach(across, (each) =>
    checkpoints
      .listForWorktree(each.change.worktreeId)
      .pipe(Effect.map((chain): ReviewedRepository => ({ ...each, chain }))),
  );
});

/**
 * The change a worktree answers by for all its repositories: the first one's, which its sessions
 * name. The tour, the passes and the follow-ups of the worktree are kept on it.
 */
export const leadChange = Effect.fnUntraced(function* (change: {
  readonly id: ChangeId;
  readonly worktreeId: WorktreeId;
}) {
  const [lead] = yield* (yield* WorktreeChangesRepo).acrossWorktree(change.worktreeId);
  return lead?.change ?? change;
});

/** Whether every repository still holds what it held at `at`: a review pinned there is current. */
export const worktreeStandsAt = Effect.fnUntraced(function* (
  projectId: ProjectId,
  repositories: ReadonlyArray<ReviewedRepository>,
  at: Checkpoint,
) {
  const reads = yield* WorktreeReads;
  for (const { change, chain } of repositories) {
    const held = checkpointAt(chain, setOrdinalOf(at));
    if (held === null) continue;
    if (!(yield* reads.worktreeMatchesCommit(projectId, change.worktreeId, held.sha)).value)
      return false;
  }
  return true;
});

/**
 * The review `slice` opened on one change, across the worktree: every repository sliced from the
 * same two moments, under the same key, so asking again answers the same slices. Null when the
 * worktree is one repository.
 */
export const reviewAcross = Effect.fnUntraced(function* (
  repositories: ReadonlyArray<ReviewedRepository>,
  opened: {
    /** The key it was opened under. */
    readonly key: string;
    readonly slice: ReviewSlice;
    readonly checkpointA: Checkpoint;
    readonly checkpointB: Checkpoint;
  },
) {
  const slices = yield* ReviewSlicesRepo;
  const reads = yield* WorktreeReads;
  if (!repositories.some(({ name }) => name !== null)) return null;
  return (yield* Effect.forEach(
    repositories,
    ({ change, repositoryId, name, baseRef, chain }) =>
      Effect.gen(function* () {
        const own = change.id === opened.slice.changeId;
        const checkpointA = own
          ? opened.checkpointA
          : checkpointAt(chain, setOrdinalOf(opened.checkpointA));
        const checkpointB = own
          ? opened.checkpointB
          : checkpointAt(chain, setOrdinalOf(opened.checkpointB));
        // Still being made: it has nothing to review yet.
        if (name === null || checkpointA === null || checkpointB === null) return [];
        const sliceOf = Effect.gen(function* () {
          if (own) return opened.slice;
          if (checkpointA.sha === checkpointB.sha) return null;
          const existing = yield* slices.byIdempotencyKey(change.id, opened.key);
          if (existing !== null) return existing;
          const patch = (yield* reads.diffRange(
            change.projectId,
            change.worktreeId,
            checkpointA.sha,
            checkpointB.sha,
          )).value;
          if (patch === "") return null;
          return yield* slices.create({
            changeId: change.id,
            checkpointAId: checkpointA.id,
            checkpointBId: checkpointB.id,
            diffDigest: DiffDigest.make(digestReviewPatch(patch)),
            idempotencyKey: opened.key,
          });
        });
        return [
          new ReviewRepository({
            repositoryId,
            name,
            changeId: change.id,
            branch: change.branch,
            baseRef,
            slice: yield* sliceOf,
            checkpointA,
            checkpointB,
          }),
        ];
      }),
    { concurrency: "unbounded" },
  )).flat();
});
