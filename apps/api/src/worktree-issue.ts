import {
  ConversationItemsRepo,
  LinearRepo,
  ProjectSettingsRepo,
  SessionListsRepo,
  WorktreesRepo,
} from "@mend/db";
import type { ProjectId, WorktreeId } from "@mend/domain";
import { linkedLinearIssue } from "@mend/domain/workbench";
import { Effect } from "effect";

/**
 * The Linear issue a worktree is for (docs/adr/0032, "Issue trackers"), such as `CHK-212`; null when
 * none is linked. A change started from an issue on the Feature Map names it; so does a session
 * whose request, title or branch does, in a project mapped to that issue's team. Nothing asks
 * Linear: the key is all a pull request's body needs.
 */
export const worktreeIssueOf = Effect.fnUntraced(function* (input: {
  readonly projectId: ProjectId;
  /** The checkout its sessions name. */
  readonly worktreeId: WorktreeId;
}) {
  const { projectId, worktreeId } = input;
  const [maps, mapping, members, worktree] = yield* Effect.all(
    [
      (yield* ProjectSettingsRepo).featureMapsForProjects([projectId]),
      (yield* LinearRepo).projectMapping(projectId),
      (yield* SessionListsRepo).listForWorktree(worktreeId),
      (yield* WorktreesRepo)
        .byId(worktreeId)
        .pipe(Effect.catchTag("WorktreeNotFoundError", () => Effect.succeed(null))),
    ],
    { concurrency: "unbounded" },
  );
  const ids = members.map((session) => session.id);
  const sessionIds = new Set<string>(ids);
  const changes = maps
    .flatMap(({ map }) => map.changes)
    .filter(
      (change) =>
        change.worktree === worktreeId ||
        change.attempts.some(({ session }) => session !== null && sessionIds.has(session)),
    );
  const asked = yield* (yield* ConversationItemsRepo).firstMessages(ids);
  return linkedLinearIssue({
    attached: changes.flatMap((change) => change.externalIssues ?? []),
    texts: [
      ...changes.flatMap((change) => [change.title, change.goal]),
      ...members.flatMap((session) => (session.label === null ? [] : [session.label])),
      ...(worktree === null ? [] : [worktree.branch]),
      ...asked.map((message) => message.input),
    ],
    teamKey: mapping?.teamKey ?? null,
  });
});
