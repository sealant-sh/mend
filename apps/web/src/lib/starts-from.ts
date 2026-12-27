import type { StartedRepository } from "@mend/domain/workbench";

/**
 * Where a new worktree starts, in a project with several repositories (docs/adr/0032, "Starting
 * work"): "Start from" takes one branch name, each repository that has it starts there, and the
 * others start from their own default branch. The composer says which before the session starts.
 */

/** One repository, as far as its branches are read. */
export interface StartingRepository {
  readonly name: string;
  readonly defaultBranch: string;
  /** Null while its branches are read, or when they couldn't be. */
  readonly branches: ReadonlyArray<string> | null;
}

/** One of a project's repositories, with the commit each of its branches is at. */
export interface ProjectRepository extends StartingRepository {
  readonly id: string;
  /** Empty while its branches are read, or when they couldn't be. */
  readonly heads: ReadonlyArray<{ readonly name: string; readonly sha: string }>;
}

/** The branch and commit each repository starts from, by the same rule as `startsFromParts`. */
export const startedRepositories = (
  repositories: ReadonlyArray<ProjectRepository>,
  start: string | null,
): ReadonlyArray<StartedRepository> =>
  repositories.map(({ id, name, defaultBranch, branches, heads }) => {
    // Nobody could read whether it has the branch: the session finds out when it starts.
    if (start !== null && branches === null)
      return { id, name, branch: `${start} if it has one, else ${defaultBranch}`, commit: null };
    const branch = start !== null && branches?.includes(start) ? start : defaultBranch;
    return { id, name, branch, commit: heads.find((head) => head.name === branch)?.sha ?? null };
  });

/** A sentence in pieces: a branch is set in the code face. */
export type WordPart = { readonly text: string } | { readonly branch: string };

const LIST = new Intl.ListFormat("en", { type: "conjunction" });

export const nameList = (names: ReadonlyArray<string>): string => LIST.format(names);

/** The repositories that start on each default branch, in the order they are listed. */
const byDefaultBranch = (repositories: ReadonlyArray<StartingRepository>) => {
  const groups = new Map<string, Array<string>>();
  for (const { name, defaultBranch } of repositories)
    groups.set(defaultBranch, [...(groups.get(defaultBranch) ?? []), name]);
  return [...groups];
};

const defaultParts = (repositories: ReadonlyArray<StartingRepository>): ReadonlyArray<WordPart> =>
  byDefaultBranch(repositories).flatMap(([branch, names], at) => [
    { text: at === 0 ? "from " : ", and from " },
    { branch },
    { text: ` in ${nameList(names)}` },
  ]);

/**
 * "Starts from `feat/x` in api and web, and from `main` in sdk, which has no such branch." `start`
 * is null when nobody picked a branch.
 */
export const startsFromParts = (
  repositories: ReadonlyArray<StartingRepository>,
  start: string | null,
): ReadonlyArray<WordPart> => {
  if (start === null) return [{ text: "Starts " }, ...defaultParts(repositories), { text: "." }];
  const unread = repositories.filter(({ branches }) => branches === null);
  const having = repositories.filter(({ branches }) => branches?.includes(start) === true);
  const lacking = repositories.filter(({ branches }) => branches?.includes(start) === false);
  const lead: ReadonlyArray<WordPart> =
    having.length === 0
      ? [{ text: "Starts from " }, { branch: start }, { text: " where a repository has it" }]
      : [
          { text: "Starts from " },
          { branch: start },
          { text: ` in ${nameList(having.map(({ name }) => name))}` },
        ];
  const rest: ReadonlyArray<WordPart> =
    lacking.length === 0
      ? [{ text: "." }]
      : [
          { text: ", and " },
          ...defaultParts(lacking),
          {
            text:
              lacking.length === 1 ? ", which has no such branch." : ", which have no such branch.",
          },
        ];
  return unread.length === 0
    ? [...lead, ...rest]
    : [
        ...lead,
        ...rest,
        {
          text: ` Mend checks ${nameList(unread.map(({ name }) => name))} when the session starts.`,
        },
      ];
};

/** One branch "Start from" offers, and the repositories that have it. */
export interface StartingBranch {
  readonly name: string;
  /** Empty when every repository has it. */
  readonly only: ReadonlyArray<string>;
}

/** Every branch of the project's repositories once, in the order each repository lists its own. */
export const startingBranches = (
  repositories: ReadonlyArray<StartingRepository>,
): ReadonlyArray<StartingBranch> => {
  const having = new Map<string, Array<string>>();
  for (const { name, branches } of repositories)
    for (const branch of branches ?? []) having.set(branch, [...(having.get(branch) ?? []), name]);
  return [...having].map(([name, only]) => ({
    name,
    only: only.length === repositories.length ? [] : only,
  }));
};
