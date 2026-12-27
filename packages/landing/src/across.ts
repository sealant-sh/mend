import type {
  ChangeLandingsRepo,
  RepositoryChange,
  SessionGitOpRow,
  WorktreeChangesRepo,
} from "@mend/db";
import type { ChangeId, WorktreeId } from "@mend/domain";
import {
  type ChangeLanding,
  pullRequestReference,
  recordedPullRequest,
  type ProjectRepository,
} from "@mend/domain/workbench";
import { parseGitRemoteCommand } from "@mend/sessions";
import { Effect } from "effect";

/**
 * A change's place among the repositories of its worktree (docs/adr/0032): each lands on its own,
 * and its pull request names the others'.
 */
export interface AcrossWorktree {
  /**
   * The repository's name; null when the worktree is that one repository, and then landing it says
   * nothing of a worktree.
   */
  readonly name: string | null;
  /**
   * The first repository's change: what Mend writes about the whole worktree, the tour included, is
   * kept on it, and its sessions name its checkout.
   */
  readonly lead: { readonly changeId: ChangeId; readonly worktreeId: WorktreeId };
  /** The other repositories, in order, with their landings, newest first. */
  readonly others: ReadonlyArray<
    RepositoryChange & { readonly landings: ReadonlyArray<ChangeLanding> }
  >;
}

export const acrossWorktreeOf = (
  repos: {
    readonly changes: WorktreeChangesRepo["Service"];
    readonly landings: ChangeLandingsRepo["Service"];
  },
  change: { readonly id: ChangeId; readonly worktreeId: WorktreeId },
): Effect.Effect<AcrossWorktree> =>
  Effect.gen(function* () {
    const across = yield* repos.changes.acrossWorktree(change.worktreeId);
    const first = across[0]?.change ?? change;
    const name = across.find((each) => each.change.id === change.id)?.name ?? null;
    return {
      name,
      lead: { changeId: first.id, worktreeId: first.worktreeId },
      others:
        name === null
          ? []
          : yield* Effect.forEach(
              across.filter((each) => each.change.id !== change.id),
              (each) =>
                repos.landings
                  .listForChange(each.change.id)
                  .pipe(Effect.map((landings) => ({ ...each, landings }))),
            ),
    };
  });

/** The others' pull requests as this one's body names them; a closed one is no longer in play. */
export const siblingReferences = (across: AcrossWorktree): ReadonlyArray<string> =>
  across.others.flatMap(({ landings }) => {
    const pullRequest = recordedPullRequest(landings);
    return pullRequest === null || pullRequest.state === "closed"
      ? []
      : [pullRequestReference(pullRequest)];
  });

/** A remote's path as every spelling of it agrees: no leading slash, no `.git`. */
const repositoryPath = (path: string): string =>
  path
    .replace(/^\/+/, "")
    .replace(/\/+$/, "")
    .replace(/\.git$/, "")
    .toLowerCase();

const originPath = (originUrl: string): string =>
  repositoryPath(
    originUrl.includes("://")
      ? new URL(originUrl).pathname
      : originUrl.slice(originUrl.indexOf(":") + 1),
  );

/**
 * Whether a git operation of the session's went to `repository`. The transport's log names the
 * remote, never a repository of the project, and a worktree of several pushes to each.
 */
export const wentTo = (
  op: Pick<SessionGitOpRow, "command">,
  repository: Pick<ProjectRepository, "originUrl">,
): boolean => {
  const target = parseGitRemoteCommand(op.command);
  return (
    target !== null &&
    repository.originUrl !== null &&
    repositoryPath(target.repository) === originPath(repository.originUrl)
  );
};
