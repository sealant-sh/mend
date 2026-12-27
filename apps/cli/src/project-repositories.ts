import { ProjectRepositoryEntry, RepositoryRemovalReport } from "@mend/api-contracts";
import {
  AMBIENT_REMOVED_GUIDANCE,
  droppedWords,
  repositoryCloneUrlIssue,
} from "@mend/domain/workbench";
import { Schema } from "effect";

import type { CommandResult } from "./command-result.ts";
import { usageOf } from "./help.ts";
import type { ApiCall } from "./pair.ts";
import { MendRequestError } from "./server-request.ts";
import { forceLifts } from "./worktree-remove.ts";

/**
 * `mend project repo add|list|remove`: the Git repositories a project owns (docs/adr/0032). The
 * server clones, names and refuses; this parses the words and prints what it answered. Not
 * `mend repo add`, which adds another project to one session.
 */

export type ProjectRepoArgs =
  | {
      readonly verb: "add";
      readonly source:
        | { readonly url: string }
        | { readonly project: string; readonly repository: string | null };
      readonly name: string | null;
      readonly auth: "mend-key" | "bridge" | null;
      readonly project: string | null;
    }
  | { readonly verb: "list"; readonly project: string | null }
  | {
      readonly verb: "remove";
      readonly name: string;
      readonly force: boolean;
      readonly project: string | null;
    };

const VALUED = ["--project", "--from-project", "--repository", "--name", "--auth"] as const;
type Valued = (typeof VALUED)[number];
const isValued = (word: string): word is Valued => VALUED.some((flag) => flag === word);

const TAKES: Readonly<Record<ProjectRepoArgs["verb"], ReadonlyArray<string>>> = {
  add: ["--project", "--from-project", "--repository", "--name", "--auth"],
  list: ["--project"],
  remove: ["--project", "--force"],
};

const verbOf = (word: string | undefined): ProjectRepoArgs["verb"] | null =>
  word === "add" || word === "list" || word === "remove" ? word : word === "rm" ? "remove" : null;

/** `args` starts after `mend project`. */
export const parseProjectRepoArgs = (
  args: ReadonlyArray<string>,
): { readonly args: ProjectRepoArgs } | { readonly error: string } => {
  const verb = args[0] === "repo" ? verbOf(args[1]) : null;
  if (verb === null)
    return { error: "mend project repo takes add, list or remove · mend help project repo add" };
  const usage = usageOf(`project repo ${verb}`);
  const values = new Map<Valued, string>();
  const words: Array<string> = [];
  let force = false;
  for (let index = 2; index < args.length; index += 1) {
    const arg = args[index] ?? "";
    if (arg === "--json") continue;
    if (!arg.startsWith("--")) {
      words.push(arg);
      continue;
    }
    if (!TAKES[verb].includes(arg)) return { error: `unknown option ${arg} · ${usage}` };
    if (!isValued(arg)) {
      force = true;
      continue;
    }
    const value = args[index + 1];
    if (value === undefined || value.startsWith("--")) return { error: `${arg} needs a value` };
    values.set(arg, value);
    index += 1;
  }
  const project = values.get("--project") ?? null;
  if (verb === "list") return words.length === 0 ? { args: { verb, project } } : { error: usage };
  const [word] = words;
  if (words.length > 1) return { error: `one repository at a time · ${usage}` };
  if (verb === "remove")
    return word === undefined ? { error: usage } : { args: { verb, name: word, force, project } };
  const from = values.get("--from-project") ?? null;
  const repository = values.get("--repository") ?? null;
  const auth = values.get("--auth") ?? null;
  if ((word === undefined) === (from === null))
    return { error: `give a Git URL or --from-project, one of the two · ${usage}` };
  if (auth === "ambient") return { error: AMBIENT_REMOVED_GUIDANCE };
  if (auth !== null && auth !== "mend-key" && auth !== "bridge")
    return { error: `--auth takes "mend-key" or "bridge", not "${auth}"` };
  const name = values.get("--name") ?? null;
  if (from !== null) {
    if (auth !== null) return { error: "--auth goes with a Git URL: a copy keeps its own" };
    return {
      args: { verb, source: { project: from, repository }, name, auth: null, project },
    };
  }
  if (repository !== null) return { error: "--repository goes with --from-project" };
  const url = word ?? "";
  const issue = repositoryCloneUrlIssue(url);
  if (issue !== null) return { error: issue };
  return { args: { verb, source: { url }, name, auth, project } };
};

export interface ProjectRepoDeps {
  /** The raw request: a refusal arrives as a MendRequestError with its status and words. */
  readonly api: ApiCall;
  /** The named project, or the one the current directory belongs to; it fails when none is. */
  readonly project: (
    explicit: string | null,
  ) => Promise<{ readonly id: string; readonly name: string }>;
}

/** What a command did: the lines a terminal reads and the data `--json` answers. */
export interface ProjectRepoOutcome {
  readonly lines: ReadonlyArray<string>;
  readonly data: unknown;
}

/** A command that could not go ahead, in words for the person. */
export class ProjectRepoRefused extends Error {}

const decodeEntry = Schema.decodeUnknownSync(Schema.toCodecJson(ProjectRepositoryEntry));
const decodeEntries = Schema.decodeUnknownSync(
  Schema.toCodecJson(Schema.Array(ProjectRepositoryEntry)),
);
const decodeReport = Schema.decodeUnknownSync(Schema.toCodecJson(RepositoryRemovalReport));

const repositoriesOf = async (api: ApiCall, projectId: string) =>
  decodeEntries(await api("GET", `/projects/${encodeURIComponent(projectId)}/repositories`));

const named = (
  repositories: ReadonlyArray<ProjectRepositoryEntry>,
  name: string,
  project: string,
): ProjectRepositoryEntry => {
  const found = repositories.find((repository) => repository.name === name);
  if (found !== undefined) return found;
  throw new ProjectRepoRefused(
    `${project} has no repository named ${name} · it has ${repositories.map((repository) => repository.name).join(", ")}`,
  );
};

const plural = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;

const shown = (repository: ProjectRepositoryEntry): ReadonlyArray<string> => [
  `${repository.name} · ${repository.originUrl ?? "no origin"}`,
  `  default branch ${repository.defaultBranch} · git access ${repository.gitAuthMode} · install ${repository.installCommand ?? repository.detectedInstallCommand ?? "none"} · ${plural(repository.worktrees, "worktree", "worktrees")}`,
];

/** Where sessions work: in every repository, once there are several. */
const sessionsLine = (
  project: string,
  repositories: ReadonlyArray<ProjectRepositoryEntry>,
): ReadonlyArray<string> => {
  return repositories.length < 2
    ? []
    : [
        `every worktree in ${project} gets a checkout of ${repositories.map(({ name }) => name).join(", ")} · one made before takes a repository when its next session starts`,
      ];
};

export const runProjectRepo = async (
  deps: ProjectRepoDeps,
  args: ProjectRepoArgs,
): Promise<ProjectRepoOutcome> => {
  const project = await deps.project(args.project);
  const route = `/projects/${encodeURIComponent(project.id)}/repositories`;
  const base = { id: project.id, name: project.name };
  switch (args.verb) {
    case "list": {
      const repositories = await repositoriesOf(deps.api, project.id);
      return {
        lines: [...repositories.flatMap(shown), ...sessionsLine(project.name, repositories)],
        data: { project: base, repositories },
      };
    }
    case "add": {
      const source =
        "url" in args.source
          ? {
              from: "url",
              url: args.source.url,
              ...(args.auth === null ? {} : { gitAuthMode: args.auth }),
            }
          : await sourceProject(deps, args.source);
      const repository = decodeEntry(
        await deps.api("POST", route, {
          source,
          ...(args.name === null ? {} : { name: args.name }),
        }),
      );
      return {
        lines: [
          `added · ${repository.name} · to ${project.name}`,
          ...shown(repository).slice(1),
          ...sessionsLine(project.name, await repositoriesOf(deps.api, project.id)),
        ],
        data: { project: base, repository },
      };
    }
    case "remove": {
      const repository = named(await repositoriesOf(deps.api, project.id), args.name, project.name);
      const report = await deps
        .api(
          "DELETE",
          `${route}/${encodeURIComponent(repository.id)}${args.force ? "?force=true" : ""}`,
        )
        .then(decodeReport, (error: unknown) => {
          if (error instanceof MendRequestError && forceLifts(error))
            throw new ProjectRepoRefused(
              `${error.message}\n  mend project repo remove ${args.name}${args.project === null ? "" : ` --project ${args.project}`} --force drops them and removes it`,
            );
          throw error;
        });
      return {
        lines: [
          ...report.resourceStatusLines,
          ...report.dropped.map((blocker) => `dropped · ${droppedWords(blocker)}`),
          `removed · ${report.name}${report.worktrees === 0 ? "" : ` · its checkout in ${plural(report.worktrees, "worktree", "worktrees")} went with it`}`,
          ...(report.leftover === null ? [] : [`left behind · ${report.leftover}`]),
        ],
        data: { project: base, report },
      };
    }
  }
};

const sourceProject = async (
  deps: ProjectRepoDeps,
  source: { readonly project: string; readonly repository: string | null },
) => {
  const from = await deps.project(source.project);
  return {
    from: "project",
    projectId: from.id,
    ...(source.repository === null
      ? {}
      : {
          repositoryId: named(await repositoriesOf(deps.api, from.id), source.repository, from.name)
            .id,
        }),
  };
};

/** The same command for an agent: one envelope, and a refusal of the words as `usage`. */
export const projectRepoJson = async (
  deps: ProjectRepoDeps,
  words: ReadonlyArray<string>,
): Promise<CommandResult<unknown>> => {
  const parsed = parseProjectRepoArgs(words);
  if ("error" in parsed)
    return {
      status: "usage",
      error: {
        code: "usage",
        message: parsed.error,
        fix: "Run mend help project repo add, mend help project repo list or mend help project repo remove.",
      },
    };
  try {
    return { status: "done", data: (await runProjectRepo(deps, parsed.args)).data };
  } catch (error) {
    if (!(error instanceof ProjectRepoRefused)) throw error;
    return {
      status: "failed",
      error: {
        code: "repository_refused",
        message: error.message,
        fix: "Run mend project repo list --json, land or stop what the message names, then try again.",
      },
    };
  }
};
