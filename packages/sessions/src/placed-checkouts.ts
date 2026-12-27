import type { WorktreesRepo } from "@mend/db";
import type { WorktreeId } from "@mend/domain";
import { type WorktreeCheckout, workspaceCheckoutPath } from "@mend/domain/workbench";
import { Effect } from "effect";

/** One repository of a session's worktree, and where its workspace has it. */
export interface PlacedCheckout extends WorktreeCheckout {
  /** The repository's name in a worktree of several; null when it is the whole workspace. */
  readonly name: string | null;
  readonly path: string;
}

/**
 * The repositories in a session's workspace, in order, by the worktree it runs in. The first is the
 * one the session's own worktree id, change and checkpoints are of.
 */
export const placedCheckouts = (
  worktrees: WorktreesRepo["Service"],
  worktreeId: WorktreeId,
): Effect.Effect<ReadonlyArray<PlacedCheckout>> =>
  worktrees.checkoutsOf(worktreeId).pipe(
    Effect.orDie,
    Effect.map(({ rootId, checkouts }) =>
      checkouts.map((checkout) => {
        const name = rootId === null ? null : checkout.repository.name;
        return { ...checkout, name, path: workspaceCheckoutPath(name) };
      }),
    ),
  );
