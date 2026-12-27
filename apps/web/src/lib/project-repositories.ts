import type { AddProjectRepository, UpdateProjectRepository } from "@mend/api-contracts";
import type { RemovalBlocker, UnlandedFile } from "@mend/domain/workbench";

import type { ProjectRepositoryDto } from "./api.ts";
import { shortOrigin } from "./projects.ts";
import { failureWords } from "./refusal.ts";
import { removalRefusalDataOf } from "./removal-refusal.ts";

/** How Mend signs in to a repository's Git host, as its row and the dialogs name it. */
export const GIT_ACCESS_NAMES: Readonly<Record<ProjectRepositoryDto["gitAuthMode"], string>> = {
  "mend-key": "Mend key",
  bridge: "Your computer's key",
};

/** The repository's address without its transport, or that it has none. */
export const originWords = (repository: Pick<ProjectRepositoryDto, "originUrl">): string =>
  repository.originUrl === null ? "Made in Mend" : shortOrigin(repository.originUrl);

/** Mend's copy of the repository, for a sentence: the address it came from, or its name. */
const copyWords = (repository: Pick<ProjectRepositoryDto, "originUrl" | "name">): string =>
  repository.originUrl === null ? repository.name : shortOrigin(repository.originUrl);

/** Where sessions work, which is the first repository until they work across all of them. */
export const whereSessionsWork = (
  projectName: string,
  repositories: ReadonlyArray<Pick<ProjectRepositoryDto, "name">>,
): string => {
  const [first, second] = repositories;
  if (first === undefined) return `${projectName} has no repository.`;
  return second === undefined
    ? `Sessions in ${projectName} work in this repository.`
    : `Sessions in ${projectName} work in ${first.name}. Mend keeps the other repositories with the project, but sessions don't check them out yet.`;
};

const plural = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;

/** "4 sessions · 2 worktrees", of the project a repository is copied from. */
export const inUseWords = (
  repositories: ReadonlyArray<Pick<ProjectRepositoryDto, "worktrees" | "sessions">>,
): string => {
  const sum = (of: "worktrees" | "sessions") =>
    repositories.reduce((total, repository) => total + repository[of], 0);
  return `${plural(sum("sessions"), "session", "sessions")} · ${plural(sum("worktrees"), "worktree", "worktrees")}`;
};

/** What removing a repository deletes, before it is asked for. */
export const removalWords = (
  repository: Pick<ProjectRepositoryDto, "id" | "name" | "originUrl" | "worktrees" | "sessions">,
  repositories: ReadonlyArray<Pick<ProjectRepositoryDto, "id" | "name">>,
): string => {
  const sentences = [`Mend deletes its copy of ${copyWords(repository)}.`];
  if (repository.worktrees > 0) {
    const them = repository.worktrees === 1 ? "its" : "their";
    const sessions =
      repository.sessions === 0
        ? ""
        : ` and ${them} ${plural(repository.sessions, "session", "sessions")}, history included`;
    sentences.push(
      `This also deletes ${plural(repository.worktrees, "worktree", "worktrees")}${sessions}.`,
    );
  }
  const [first, second] = repositories;
  if (first?.id === repository.id && second !== undefined)
    sentences.push(`New sessions will work in ${second.name}.`);
  if (repository.originUrl !== null)
    sentences.push("The repository on the Git host doesn't change.");
  sentences.push("You can't undo this.");
  return sentences.join(" ");
};

/** One thing that keeps a repository in the project. */
export interface RepositoryBlocker {
  readonly key: string;
  /** The worktree it is in; null when the refusal names none. */
  readonly worktree: string | null;
  readonly line: string;
}

/** A repository removal that didn't happen, as the dialog lays it out. */
export interface RepositoryRemovalRefusal {
  readonly blockers: ReadonlyArray<RepositoryBlocker>;
  /** Whether pressing on drops what is left, and how many worktrees' work that is. */
  readonly forceable: boolean;
  readonly dropped: number;
}

const whose = (
  owner: { readonly userId: string; readonly name: string } | null,
  viewerId: string,
): string => (owner === null ? "A" : owner.userId === viewerId ? "Your" : `${owner.name}'s`);

const ACTIVITY: Readonly<
  Record<Extract<RemovalBlocker, { _tag: "SessionLive" }>["activity"], string>
> = {
  live: "is running",
  starting: "is starting",
  stopping: "is stopping",
  "process-running": "still has a process running",
  "forward-open": "still has a Service open",
};

/** How many of a change's files are named before the rest are counted. */
const NAMED_FILES = 3;

/** "2 files, +12 −3 (src/a.ts and src/b.ts)" */
const filesWords = (files: ReadonlyArray<UnlandedFile>): string => {
  const sum = (of: "additions" | "deletions") => files.reduce((total, file) => total + file[of], 0);
  const named = files.slice(0, NAMED_FILES).map(({ path }) => path);
  const more = files.length - named.length;
  const names = LIST.format(more === 0 ? named : [...named, `${more} more`]);
  return `${plural(files.length, "file", "files")}, +${sum("additions")} −${sum("deletions")}${files.length === 0 ? "" : ` (${names})`}`;
};

const LIST = new Intl.ListFormat("en", { type: "conjunction" });

const standingWords = (
  standing: Extract<RemovalBlocker, { _tag: "Unlanded" }>["standing"],
): string => {
  switch (standing._tag) {
    case "never-landed":
      return `hasn't been landed: ${filesWords(standing.files)}`;
    case "changed-since-landing":
      return `has changed since it was landed: ${filesWords(standing.files)}`;
    case "no-remote":
      return `isn't on any remote: ${filesWords(standing.files)}`;
    case "origin-moved":
      return `was landed to ${standing.landed.remoteBranch}, which no longer has it`;
    case "origin-unchecked":
      return "was landed, but Mend couldn't check that the Git host still has it";
    case "unread":
      return "couldn't be read";
  }
};

const lineOf = (blocker: RemovalBlocker, viewerId: string): string => {
  switch (blocker._tag) {
    case "SessionLive":
      return `${whose(blocker.owner, viewerId)} session ${ACTIVITY[blocker.activity]}. Stop it first.`;
    case "SetupRunning":
      return "A Service is being set up. Stop it first.";
    case "Saving":
      return "Its workspace is still saving. Try again once that has finished.";
    case "Unlanded":
      return `${whose(blocker.owner, viewerId)} change ${standingWords(blocker.standing)}.`;
    case "NestedRepositories":
      return `It holds repositories added in a session: ${blocker.repositories.map(({ path }) => path).join(", ")}.`;
    case "RemovalUnderway":
      return "Another removal in this project is under way. Try again shortly.";
    case "ResourcesDeclared":
      return `The project has resources: ${blocker.names.join(", ")}.`;
    case "ResourcePreservationFailed":
      return blocker.message;
  }
};

/** A refused removal by what stands in the way; null for any other failure. */
export const repositoryRefusalOf = (
  cause: unknown,
  viewerId: string,
): RepositoryRemovalRefusal | null => {
  const refusal = removalRefusalDataOf(cause);
  if (refusal === null || refusal.scope !== "repository") return null;
  const live = new Set(
    refusal.blockers.flatMap((blocker) =>
      blocker._tag === "SessionLive" ? [blocker.worktreeId] : [],
    ),
  );
  // A running session's own workspace ends with it, so it would only say the session again.
  const shown = refusal.blockers.filter(
    (blocker) =>
      blocker._tag !== "Saving" ||
      !live.has(blocker.worktreeId) ||
      blocker.holds.some((hold) => hold.kind === "saving" || hold.kind === "not-saved"),
  );
  const blockers = shown.map((blocker, index) => ({
    key: `${blocker._tag}-${index}`,
    worktree: "worktreeName" in blocker ? blocker.worktreeName : null,
    line: lineOf(blocker, viewerId),
  }));
  return {
    blockers,
    forceable: refusal.forceWouldLift,
    dropped: new Set(blockers.map(({ worktree }) => worktree)).size,
  };
};

/** The button that drops unlanded changes with the repository. */
export const forceWords = (dropped: number): string =>
  dropped === 1 ? "Drop the change and remove" : `Drop ${dropped} changes and remove`;

/** The toast after a removal. */
export const removedWords = (report: {
  readonly name: string;
  readonly worktrees: number;
  readonly leftover: string | null;
}): string =>
  [
    report.worktrees === 0
      ? `${report.name} was removed.`
      : `${report.name} was removed with ${plural(report.worktrees, "worktree", "worktrees")}.`,
    report.leftover === null ? null : `Mend couldn't delete ${report.leftover}.`,
  ]
    .filter((sentence) => sentence !== null)
    .join(" ");

/** Why adding failed, in Mend's words. */
export const addFailure = (cause: unknown): string =>
  failureWords(cause, "Mend didn't answer. Try again.");

/** What a person asked to add. */
export type RepositoryRequest = Pick<
  typeof AddProjectRepository.Type,
  "source" | "name" | "adoptionId"
>;

/** What the edit form holds. An empty install command means the one the lockfile asks for. */
export interface RepositoryDraft {
  readonly name: string;
  readonly defaultBranch: string;
  readonly gitAuthMode: ProjectRepositoryDto["gitAuthMode"];
  readonly installCommand: string;
}

/** The fields the draft changed, or null when it changed none. */
export const changeOf = (
  repository: Pick<
    ProjectRepositoryDto,
    "name" | "defaultBranch" | "gitAuthMode" | "installCommand"
  >,
  draft: RepositoryDraft,
): typeof UpdateProjectRepository.Type | null => {
  const name = draft.name.trim();
  const installCommand = draft.installCommand.trim() === "" ? null : draft.installCommand.trim();
  const change = {
    ...(name === repository.name ? {} : { name }),
    ...(draft.defaultBranch === repository.defaultBranch
      ? {}
      : { defaultBranch: draft.defaultBranch }),
    ...(draft.gitAuthMode === repository.gitAuthMode ? {} : { gitAuthMode: draft.gitAuthMode }),
    ...(installCommand === repository.installCommand ? {} : { installCommand }),
  };
  return Object.keys(change).length === 0 ? null : change;
};
