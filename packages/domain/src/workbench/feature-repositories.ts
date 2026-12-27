import type {
  FeatureArchitecture,
  FeatureEvidence,
  FeatureMap,
  ReadAt,
  RepositoryCommit,
} from "./feature-map.ts";
import { workspaceCheckoutPath } from "./workspace-repo.ts";
import type { WorktreeCheckouts } from "./worktree-set.ts";

/**
 * The Feature Map across a project's repositories (docs/adr/0032): which repository a file is in,
 * the commit each was read at, and what an update reads in each. Plain rules, free of Effect.
 *
 * A file in one of several repositories is written `api:src/routes/x.ts`. In a project of one it is
 * the path alone, and so is a file saved before the project took its second: those are the first
 * repository's.
 */

/** A project's repository as the map links to it. */
export interface MapRepository {
  readonly id: string;
  /** Its name in the project, and its folder in a workspace. */
  readonly name: string;
  readonly originUrl: string | null;
  readonly defaultBranch: string;
}

export interface RepositoryPath {
  readonly repository: string;
  readonly path: string;
}

/** `api:src/x.ts` as its repository and path; null for a bare path or an address. */
export const splitRepositoryPath = (value: string): RepositoryPath | null => {
  const match = /^([a-z0-9][a-z0-9._-]{0,63}):(?!\/)(.+)$/.exec(value.trim());
  const [, repository, path] = match ?? [];
  return repository === undefined || path === undefined ? null : { repository, path };
};

/**
 * A file as the map keeps it, from however an agent wrote it: `api:src/x.ts`, `api/src/x.ts` or
 * `/workspace/repo/api/src/x.ts`. A path that names none of `names` is answered without one.
 */
const qualifiedPath = (value: string, names: ReadonlyArray<string>): string => {
  const written = value.trim();
  const named = splitRepositoryPath(written);
  if (named !== null && names.includes(named.repository))
    return `${named.repository}:${named.path.replace(/^\.\//, "")}`;
  const path = written.replace(/^\/workspace\/repo\//, "").replace(/^\.\//, "");
  const at = path.indexOf("/");
  const folder = path.slice(0, at);
  return at > 0 && at < path.length - 1 && names.includes(folder)
    ? `${folder}:${path.slice(at + 1)}`
    : path;
};

type Commits = ReadAt["commits"];

/** What a worktree started from in each of its repositories; undefined when it is one repository. */
export const checkoutCommits = ({
  rootId,
  checkouts,
}: Pick<WorktreeCheckouts, "rootId" | "checkouts">): Commits =>
  rootId === null
    ? undefined
    : checkouts.map(({ repository, worktree }) => ({
        repository: repository.id,
        name: repository.name,
        commit: worktree.baseSha,
      }));

/** `qualifiedPath` among the repositories read; every path as it is in a project of one. */
export const placedPath = (value: string, commits: Commits): string =>
  commits === undefined
    ? value
    : qualifiedPath(
        value,
        commits.map(({ name }) => name),
      );

/** The files that name none of the repositories read: nothing says which one they are in. */
export const unplacedFiles = (
  files: ReadonlyArray<string>,
  commits: Commits,
): ReadonlyArray<string> => {
  if (commits === undefined) return [];
  const names = new Set(commits.map(({ name }) => name));
  return files.filter((file) => {
    const place = splitRepositoryPath(placedPath(file, commits));
    return place === null || !names.has(place.repository);
  });
};

/** Evidence with each file and spec in its repository. A spec can be a web address. */
export const placedEvidence = <E extends Pick<typeof FeatureEvidence.Type, "files" | "specs">>(
  evidence: E,
  commits: Commits,
): E => ({
  ...evidence,
  files: evidence.files.map((file) => placedPath(file, commits)),
  ...(evidence.specs === undefined
    ? {}
    : {
        specs: evidence.specs.map((spec) =>
          /^https?:/i.test(spec.path) ? spec : { ...spec, path: placedPath(spec.path, commits) },
        ),
      }),
});

type Architecture = Pick<FeatureArchitecture, "flows" | "stateMachines" | "schema">;

/** An architecture with every file it cites as `place` writes it. */
export const withArchitectureFiles = (
  { flows, stateMachines, schema }: Architecture,
  place: (file: string) => string,
): Architecture => {
  const cited = <T extends { readonly file?: string }>(item: T): T =>
    item.file === undefined ? item : { ...item, file: place(item.file) };
  return {
    ...(flows === undefined
      ? {}
      : { flows: flows.map((flow) => ({ ...flow, steps: flow.steps.map(cited) })) }),
    ...(stateMachines === undefined
      ? {}
      : {
          stateMachines: stateMachines.map((machine) => ({
            ...machine,
            sourceFile: place(machine.sourceFile),
            transitions: machine.transitions.map(cited),
          })),
        }),
    ...(schema === undefined
      ? {}
      : {
          schema: {
            ...schema,
            schemaFile: place(schema.schemaFile),
            queries: schema.queries.map((query) => ({ ...query, file: place(query.file) })),
          },
        }),
  };
};

export const placedArchitecture = (architecture: Architecture, commits: Commits): Architecture =>
  withArchitectureFiles(architecture, (file) => placedPath(file, commits));

/** Every file an architecture cites. */
export const architectureFiles = (architecture: Architecture): ReadonlyArray<string> => {
  const files: Array<string> = [];
  withArchitectureFiles(architecture, (file) => {
    files.push(file);
    return file;
  });
  return files;
};

/** Where a file of the map is: its words, and what a link to it needs. */
export interface CodePlace {
  /** As a person reads it: without the repository when the project has only one. */
  readonly words: string;
  /** Null when the project no longer has the repository. */
  readonly repository: MapRepository | null;
  readonly path: string;
  /** The commit it was read at, or a branch when nothing says which commit. */
  readonly ref: string;
}

/** The repository and commit a file of the map is read in, by what was saved beside it. */
export const codePlace = (
  repositories: ReadonlyArray<MapRepository>,
  at: ReadAt,
  file: string,
): CodePlace => {
  const byId = (id: string) => repositories.find((repository) => repository.id === id) ?? null;
  const named = splitRepositoryPath(file);
  const commit = at.commits?.find(({ name }) => name === named?.repository);
  // Found by its id: a repository renamed since keeps the files it had.
  const repository =
    commit !== undefined
      ? byId(commit.repository)
      : (repositories.find(({ name }) => name === named?.repository) ?? null);
  if (named !== null && (commit !== undefined || repository !== null)) {
    return {
      words:
        repository === null
          ? file
          : repositories.length === 1
            ? named.path
            : `${repository.name}:${named.path}`,
      repository,
      path: named.path,
      ref:
        commit?.commit ??
        (repository === null || repository.id === repositories[0]?.id
          ? at.commit
          : repository.defaultBranch),
    };
  }
  const [first] = at.commits ?? [];
  return {
    words: file,
    repository: first === undefined ? (repositories[0] ?? null) : byId(first.repository),
    path: file,
    ref: at.commit,
  };
};

/**
 * A file of the map as a change's file is named today: with its repository's current name in front
 * when the project has several, so the two can be compared.
 */
export const currentFile = (
  repositories: ReadonlyArray<MapRepository>,
  at: ReadAt,
  file: string,
): string => {
  const { repository, path } = codePlace(repositories, at, file);
  return repositories.length > 1 && repository !== null ? `${repository.name}:${path}` : path;
};

/** Which commits a reading is of: `1a2b3c4`, or `web 1a2b3c4, api 5d6e7f8` across repositories. */
export const readingWords = (
  at: ReadAt,
  /** Leave out the repositories not named here, by id, unless that leaves none. */
  only: ReadonlyArray<string> = [],
): string => {
  const commits = at.commits ?? [];
  const named = commits.filter(({ repository }) => only.includes(repository));
  const shown = named.length > 0 ? named : commits;
  return shown.length === 0
    ? at.commit.slice(0, 7)
    : shown.map(({ name, commit }) => `${name} ${commit.slice(0, 7)}`).join(", ");
};

/** The repositories `files` are in, by id, in the order of `commits`. */
export const repositoriesOfFiles = (
  files: ReadonlyArray<string>,
  commits: ReadonlyArray<RepositoryCommit>,
): ReadonlyArray<string> => {
  const names = new Set(files.map((file) => splitRepositoryPath(file)?.repository));
  return commits.flatMap(({ repository, name }) => (names.has(name) ? [repository] : []));
};

/** A repository a session starts in: the branch it starts from there, and that branch's commit. */
export interface StartedRepository {
  readonly id: string;
  readonly name: string;
  readonly branch: string;
  /** Null when nobody has read it; the session's own HEAD says. */
  readonly commit: string | null;
}

/** What an update reads in one repository: from the commit the map holds to where it starts. */
export interface RepositoryRange<R> {
  readonly repository: R;
  /** Null for a repository the map has never read. */
  readonly from: string | null;
}

/**
 * Where the map stands in each of the project's repositories. One mapped before the map kept a
 * commit for each was read in the first repository only.
 */
export const repositoryRanges = <R extends { readonly id: string }>(
  map: Pick<FeatureMap, "reviewedCommit" | "reviewedCommits">,
  repositories: ReadonlyArray<R>,
): ReadonlyArray<RepositoryRange<R>> =>
  repositories.map((repository, at) => ({
    repository,
    from:
      map.reviewedCommits === undefined
        ? at === 0
          ? (map.reviewedCommit ?? null)
          : null
        : (map.reviewedCommits.find((each) => each.repository === repository.id)?.commit ?? null),
  }));

/** The repositories the map was read in that the project no longer has. */
export const repositoriesGone = (
  map: Pick<FeatureMap, "reviewedCommits">,
  repositories: ReadonlyArray<{ readonly id: string }>,
): ReadonlyArray<RepositoryCommit> =>
  (map.reviewedCommits ?? []).filter(
    (each) => !repositories.some((repository) => repository.id === each.repository),
  );

/** How a range reads: `moved` where there is something to read since, `unknown` with no head read. */
export const rangeState = (
  range: RepositoryRange<Pick<StartedRepository, "commit">>,
): "new" | "moved" | "current" | "unknown" => {
  if (range.from === null) return "new";
  if (range.repository.commit === null) return "unknown";
  return range.repository.commit === range.from ? "current" : "moved";
};

/** What an agent is told about the repositories in its workspace, before anything else. */
export const repositoryLines = (
  repositories: ReadonlyArray<StartedRepository>,
): ReadonlyArray<string> => [
  `This project has ${repositories.length} Git repositories, side by side. /workspace/repo itself is a plain folder, not a Git repository:`,
  ...repositories.map(
    ({ name, branch, commit }) =>
      `- ${name}: ${workspaceCheckoutPath(name)}, from branch ${branch}${commit === null ? "" : ` at ${commit}`}`,
  ),
  `Run Git in each one, such as \`git -C ${workspaceCheckoutPath(repositories[0]?.name ?? null)} ls-files\` or \`git -C ${workspaceCheckoutPath(repositories[0]?.name ?? null)} log\`. HEAD there is the commit to read, also where it differs from the one above. Wherever these instructions say \`git ls-files\`, \`git log\` or \`gh pr list\`, run it once per repository.`,
  `Name the repository in front of every file you cite, as \`<repository>:<path>\` with the path inside that repository, such as \`${repositories[0]?.name ?? "api"}:src/routes/x.ts\`. Mend refuses a file with no repository. One feature can have files in several repositories.`,
];

/** The commits an update reads, repository by repository. */
export const rangeLines = (
  ranges: ReadonlyArray<RepositoryRange<StartedRepository>>,
  gone: ReadonlyArray<RepositoryCommit>,
): ReadonlyArray<string> => [
  ...ranges.map((range) => {
    const { name, commit } = range.repository;
    const git = `git -C ${workspaceCheckoutPath(name)}`;
    switch (rangeState(range)) {
      case "new":
        return `- ${name}: new to the map. Read all of it, and add its features or its files to the features they belong to.`;
      case "current":
        return `- ${name}: ${range.from}..${commit}, no new commits. Check with \`${git} rev-parse HEAD\`, and go on when it says the same.`;
      case "moved":
      case "unknown":
        return `- ${name}: ${range.from}..${commit ?? "HEAD"}. Review \`${git} diff --name-status ${range.from} HEAD\` and the affected code.`;
    }
  }),
  ...gone.map(
    ({ name }) =>
      `- ${name}: no longer in the project. Archive the features only it had, and take its files out of the others.`,
  ),
];
