import type { ReactNode } from "react";

import {
  addedWords,
  type ChangeFile,
  type FileGroup,
  filterGroups,
  removedWords,
} from "#/lib/change-files";
import type { RepositoryFiles } from "#/lib/review-across";

import { ChangeFileTree } from "./change-file-tree.tsx";

/**
 * A repository's place in the file list (Doop "Change repository heading"): its name and counts,
 * then the branch it is on and where that branch started. One with nothing changed is one quiet
 * line, so it reads as looked at rather than missing.
 */
function RepositoryHeading({
  repository,
  touch,
}: {
  readonly repository: RepositoryFiles;
  readonly touch: boolean;
}) {
  const inset = touch ? "px-4" : "px-2";
  if (repository.groups.length === 0)
    return (
      <h4 className={`${inset} pt-3 pb-1 text-row font-normal text-muted-foreground`}>
        <span className="font-medium">{repository.name}</span> · no changes
      </h4>
    );
  return (
    <div className={`grid min-w-0 grid-cols-1 gap-px ${inset} pt-3 pb-1`}>
      <div className="flex items-baseline gap-2">
        <h4 className="min-w-0 flex-1 truncate text-row font-semibold">{repository.name}</h4>
        <span className="flex shrink-0 gap-2 text-right font-mono text-2xs">
          {repository.additions > 0 ? (
            <span className="min-w-[30px] text-success">{addedWords(repository.additions)}</span>
          ) : null}
          {repository.deletions > 0 ? (
            <span className="min-w-6 text-destructive">{removedWords(repository.deletions)}</span>
          ) : null}
        </span>
      </div>
      {/* A worktree nobody named has a long branch: it gives way, and the base always shows. */}
      <p className="flex min-w-0 font-mono text-2xs text-muted-foreground">
        <span className="min-w-0 truncate" title={repository.branch}>
          {repository.branch}
        </span>
        {repository.baseRef === null ? null : (
          <span className="max-w-1/2 shrink-0 truncate pl-1.5" title={repository.baseRef}>
            <span aria-hidden>← </span>
            <span className="sr-only">from </span>
            {repository.baseRef}
          </span>
        )}
      </p>
    </div>
  );
}

/**
 * The change's files as the column and the narrow view's picker list them: one tree, or, in a
 * worktree of several repositories, one under each repository's heading. `filter` narrows the files;
 * a repository with none left goes too.
 */
export function ReviewFileList({
  groups,
  repositories,
  filter,
  ...tree
}: {
  readonly groups: ReadonlyArray<FileGroup>;
  /** Null when the worktree is one repository: no heading says so. */
  readonly repositories: ReadonlyArray<RepositoryFiles> | null;
  readonly filter: string;
  readonly selected: string | null;
  readonly viewed: (file: ChangeFile) => boolean;
  readonly onSelect: (path: string) => void;
  readonly onViewed?: (file: ChangeFile, viewed: boolean) => void;
  readonly size?: "default" | "touch";
}): ReactNode {
  if (repositories === null)
    return <ChangeFileTree groups={filterGroups(groups, filter)} {...tree} />;
  const filtering = filter.trim() !== "";
  return (
    <div className="grid grid-cols-1 gap-1">
      {repositories.map((repository) => {
        const shown = filterGroups(repository.groups, filter);
        if (filtering && shown.length === 0) return null;
        return (
          <section
            key={repository.name}
            aria-label={repository.name}
            className="grid min-w-0 grid-cols-1 gap-px"
          >
            <RepositoryHeading repository={repository} touch={tree.size === "touch"} />
            {shown.length === 0 ? null : (
              <ChangeFileTree
                groups={shown}
                label={`Changed files in ${repository.name}`}
                {...tree}
              />
            )}
          </section>
        );
      })}
    </div>
  );
}
