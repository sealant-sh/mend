import { SessionListsRepo, SessionCaptureDrainsRepo } from "@mend/db";
import type { WorktreeId } from "@mend/domain";
import { asSealantUser, type WorkspaceRef, SealantWorkspaces } from "@mend/sealant";
import { Effect } from "effect";

/** Resolve the writable workspace shared by resource reads and Add, excluding saved executors. */
export const resourceWorkspace = Effect.gen(function* () {
  const sessionLists = yield* SessionListsRepo;
  const sessionCaptureDrains = yield* SessionCaptureDrainsRepo;
  const sealantWorkspaces = yield* SealantWorkspaces;
  // A settled agent may still have a live shell.
  const liveWorkspace = Effect.fnUntraced(function* (worktreeId: WorktreeId) {
    const members = yield* sessionLists.listForWorktree(worktreeId);
    const flushed = new Set(
      yield* Effect.forEach(members, (member) =>
        sessionCaptureDrains.finalFlushedWorkspace(member.id),
      ),
    );
    for (const session of members) {
      const id = session.sealantWorkspaceId;
      if (id === null || flushed.has(id)) continue;
      const found = yield* Effect.gen(function* () {
        const status = yield* sealantWorkspaces.workspaceStatus(id);
        const workspace: WorkspaceRef = { id };
        return status === "queued" || status === "running" || status === "ready"
          ? { workspace, owner: session.ownerUserId }
          : null;
      }).pipe(asSealantUser(session.ownerUserId));
      if (found !== null) return found;
    }
    return null;
  });

  return liveWorkspace;
});
