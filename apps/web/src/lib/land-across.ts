import {
  acrossSentence,
  forkPullRequestReason,
  type IssueRelation,
  landedCleanly,
  openForkPullRequest,
  pullRequestReference,
  pullRequestToUpdate,
  recordedPullRequest,
  remoteMoved,
  worktreePullRequests,
} from "@mend/domain/workbench";

import type {
  ChangeLandingDto,
  ChangeLandingsDto,
  LandWorktreeReportDto,
  SessionDetailDto,
  WorktreePullRequestDto,
} from "#/lib/api";

/**
 * Landing a worktree of several repositories (docs/adr/0032; Doop "Flow 4a · Land dialog" and
 * "Flow 4b · Land result, one failed"): what each repository's row offers, what the pull requests'
 * bodies say, how it went, and what the toolbar and the conversation say about it. Pure.
 */

export type WorktreeLandingDto = NonNullable<ChangeLandingsDto["worktree"]>;
export type RepositoryLandingDto = WorktreeLandingDto["repositories"][number];
export type RepositoryResultDto = LandWorktreeReportDto["repositories"][number];

/**
 * What landing would do for a repository: `lands` something new (or finishes what didn't land),
 * nothing because the last landing has it all (`settled`), or nothing because it has no change.
 */
export type Standing = "lands" | "settled" | "empty";

export const standingOf = (repository: RepositoryLandingDto): Standing => {
  const { landings, change, changedSinceLanding } = repository;
  if (!landings.some(({ pushedSha }) => pushedSha !== null))
    return change?.files === 0 ? "empty" : "lands";
  // A count Mend couldn't read may hide something new: the landing finds out.
  if (changedSinceLanding !== 0) return "lands";
  const attempt = landings.find(({ outcome }) => outcome !== "adopted");
  return attempt !== undefined && landedCleanly(attempt) ? "settled" : "lands";
};

/** The right-hand words of a repository's row: what happens to its pull request. */
export const rowOutcome = (repository: RepositoryLandingDto): string => {
  const recorded = recordedPullRequest(repository.landings);
  switch (standingOf(repository)) {
    case "empty":
      return "Nothing to land";
    case "settled":
      return recorded === null ? "On origin" : `In #${recorded.number}`;
    case "lands": {
      if (opensNoPullRequest(repository) !== null) return "Push only";
      const updates = pullRequestToUpdate(repository.landings);
      return updates === null ? "New pull request" : `Updates #${updates.number}`;
    }
  }
};

/** Why a repository's landing has no pull request step; null when it has one. */
export const opensNoPullRequest = (repository: RepositoryLandingDto): string | null => {
  if (!repository.pullRequest.available) {
    const words = (repository.pullRequest.reason ?? "").replace(/^pull request unavailable · /, "");
    return words === "" ? "no pull request can be opened" : words;
  }
  const fork = openForkPullRequest(repository.landings);
  return fork === null ? null : forkPullRequestReason(fork);
};

/** What the last attempt left undone, for the row it is retried from; null when it went through. */
export const lastProblem = (repository: RepositoryLandingDto): string | null => {
  const attempt = repository.landings.find(({ outcome }) => outcome !== "adopted");
  return attempt === undefined || landedCleanly(attempt) ? null : problemWords(attempt);
};

/** A refused or failed landing in a sentence or two: what happened, and what to do. */
export const problemWords = (landing: ChangeLandingDto): string => {
  const words = landing.message ?? "No reason was given.";
  if (landing.pushedSha !== null)
    return `Pushed ${landing.pushedSha.slice(0, 7)}, but the pull request wasn't opened: ${words}`;
  if (!remoteMoved(landing.message)) return words;
  const unseen = Number(/has (\d+) commits? Mend/.exec(words)?.[1] ?? Number.NaN);
  return unseen === 1
    ? "The remote branch has a commit this worktree doesn't have. Pull it in from the session, then land again."
    : `The remote branch has ${Number.isNaN(unseen) ? "" : `${unseen} `}commits this worktree doesn't have. Pull them in from the session, then land again.`;
};

/** How the body names the issue, as the row's select offers it. */
export const RELATION_WORDS: Readonly<Record<IssueRelation, (key: string) => string>> = {
  fixes: (key) => `body says "Fixes ${key}"`,
  "part-of": (key) => `body says "Part of ${key}"`,
  none: (key) => `body doesn't name ${key}`,
};

/** What a person set for a repository; absent keys are as Mend would have them. */
export interface RepositoryDraft {
  readonly picked?: boolean;
  readonly title?: string;
  readonly relation?: IssueRelation;
}

export type RepositoryDrafts = Readonly<Record<string, RepositoryDraft>>;

export const isPicked = (repository: RepositoryLandingDto, drafts: RepositoryDrafts): boolean =>
  standingOf(repository) === "lands" && (drafts[repository.changeId]?.picked ?? true);

/** Its pull request already names the issue: it keeps saying what it said. */
const opened = (repository: RepositoryLandingDto): boolean =>
  repository.landings.some(({ pullRequest, issue }) => pullRequest !== null && issue !== null);

/**
 * How each row's body names the issue: as the person set it, else as Mend would for the
 * repositories picked, "Fixes" in the first and "Part of" in the rest. One already open says what
 * it said.
 */
export const shownRelations = (
  worktree: WorktreeLandingDto,
  drafts: RepositoryDrafts,
): ReadonlyMap<string, IssueRelation> => {
  let named = worktree.repositories.some(
    (repository) => opened(repository) || drafts[repository.changeId]?.relation === "fixes",
  );
  return new Map(
    worktree.repositories.flatMap((repository): ReadonlyArray<[string, IssueRelation]> => {
      const set = drafts[repository.changeId]?.relation;
      if (set !== undefined) return [[repository.changeId, set]];
      if (repository.relation === null || opensNoPullRequest(repository) !== null) return [];
      if (opened(repository)) return [[repository.changeId, repository.relation]];
      if (!isPicked(repository, drafts)) return [[repository.changeId, "part-of"]];
      const relation = named ? "part-of" : "fixes";
      named = true;
      return [[repository.changeId, relation]];
    }),
  );
};

/**
 * What the request carries. The shared title is sent only once it was changed, and the relations
 * only once one was: left alone, Mend decides as each lands, so "Fixes" goes in the first that
 * really opens.
 */
export const landWorktreeRequestOf = (input: {
  readonly worktree: WorktreeLandingDto;
  readonly drafts: RepositoryDrafts;
  readonly title: string;
  readonly startTitle: string;
}) => {
  const { worktree, drafts } = input;
  const relations = Object.values(drafts).some(({ relation }) => relation !== undefined)
    ? shownRelations(worktree, drafts)
    : null;
  const shared = input.title.trim();
  return {
    repositories: worktree.repositories
      .filter((repository) => isPicked(repository, drafts))
      .map(({ changeId }) => {
        const own = drafts[changeId]?.title?.trim() ?? "";
        return {
          changeId,
          title: own === "" ? null : own,
          relation: relations?.get(changeId) ?? null,
        };
      }),
    branch: null,
    pullRequest: true,
    title: shared === "" || shared === input.startTitle.trim() ? null : shared,
  };
};

/** "Land 2 repositories", "Land web": the button says what it does. */
export const landAcrossLabel = (names: ReadonlyArray<string>): string =>
  names.length === 1 ? `Land ${names[0]}` : `Land ${names.length} repositories`;

export const landAgainLabel = (names: ReadonlyArray<string>): string =>
  names.length === 1 ? `Land ${names[0]} again` : `Land ${names.length} repositories again`;

// ─── How it went ────────────────────────────────────────────────────────────

const outcomeOf = ({ name, report, notStarted }: RepositoryResultDto) => ({
  name,
  landing: report?.landing ?? null,
  ...(notStarted === null ? {} : { message: notStarted }),
});

export const wentThrough = (result: RepositoryResultDto): boolean =>
  landedCleanly(result.report?.landing ?? null);

/** "api landed. web wasn't pushed: the remote branch moved." */
export const resultSentence = (results: ReadonlyArray<RepositoryResultDto>): string =>
  acrossSentence(results.map(outcomeOf));

/** Results after a retry: each repository's newest, in the order they were first landed. */
export const mergeResults = (
  before: ReadonlyArray<RepositoryResultDto>,
  next: ReadonlyArray<RepositoryResultDto>,
): ReadonlyArray<RepositoryResultDto> => {
  const again = new Map(next.map((result) => [result.changeId, result]));
  return [
    ...before.map((result) => again.get(result.changeId) ?? result),
    ...next.filter(({ changeId }) => !before.some((each) => each.changeId === changeId)),
  ];
};

/** What the row's mono reference names: the pull request, or the branch while there is none. */
export const resultReference = (result: RepositoryResultDto): string => {
  const landing = result.report?.landing;
  if (landing === undefined) return "";
  return landing.pullRequest === null
    ? landing.remoteBranch
    : pullRequestReference(landing.pullRequest);
};

/** What a landed repository's row says it did, after "Pushed a41c9e2". */
export const landedWords = (result: RepositoryResultDto): string => {
  switch (result.report?.pullRequest._tag) {
    case "opened":
      return " and opened the pull request";
    case "updated":
      return " to the pull request";
    default:
      return "";
  }
};

// ─── The toolbar, the tab and the conversation ──────────────────────────────

/** "api #88 open", or "Pull request #88 open" where there is no repository to name. */
export const pullRequestLabel = (pullRequest: WorktreePullRequestDto): string => {
  const state = pullRequest.conflict === true ? "open, has a conflict" : pullRequest.state;
  return pullRequest.repository === null
    ? `Pull request #${pullRequest.number} ${state}`
    : `${pullRequest.repository} #${pullRequest.number} ${state}`;
};

/** Every repository's pull request for the toolbar, and what its button does. */
export const acrossToolbar = (
  worktree: WorktreeLandingDto,
  owner: boolean,
): {
  readonly pullRequests: ReadonlyArray<WorktreePullRequestDto>;
  readonly action: "land" | "land-again" | "landed" | null;
} => {
  const anything = worktree.repositories.some(({ landings }) => landings.length > 0);
  const lands = worktree.repositories.some((repository) => standingOf(repository) === "lands");
  return {
    pullRequests: worktreePullRequests(worktree.repositories),
    action: owner && lands ? (anything ? "land-again" : "land") : anything ? "landed" : null,
  };
};

type RepositoryLandingsDto = NonNullable<SessionDetailDto["repositoryLandings"]>;

/** Landings made together, oldest group first, each in the project's order. */
const attempts = (repositories: RepositoryLandingsDto) => {
  const groups = new Map<
    string,
    Array<{ readonly name: string; readonly landing: ChangeLandingDto }>
  >();
  for (const { name, landings } of repositories) {
    for (const landing of landings) {
      if (landing.outcome === "adopted") continue;
      const key = landing.togetherId ?? landing.id;
      groups.set(key, [...(groups.get(key) ?? []), { name, landing }]);
    }
  }
  return [...groups.entries()]
    .map(([key, landed]) => ({
      key,
      landed,
      at: Math.max(...landed.map(({ landing }) => new Date(landing.createdAt).getTime())),
    }))
    .toSorted((a, b) => a.at - b.at);
};

/** How the last time the worktree was landed went; null when it never was. */
export const latestAttempt = (
  repositories: RepositoryLandingsDto,
): { readonly sentence: string; readonly failed: boolean } | null => {
  const last = attempts(repositories).at(-1);
  return last === undefined
    ? null
    : {
        sentence: acrossSentence(last.landed),
        failed: last.landed.some(({ landing }) => !landedCleanly(landing)),
      };
};

/** A landing of several repositories as the conversation marks it, whatever became of each. */
export interface AcrossMark {
  readonly key: string;
  /** "api and web landed. sdk wasn't pushed: the remote branch moved." */
  readonly label: string;
  readonly at: string;
  readonly pullRequests: ReadonlyArray<{ readonly label: string; readonly url: string }>;
}

export const acrossMarks = (
  repositories: RepositoryLandingsDto,
  sessionId: string,
): ReadonlyArray<AcrossMark> =>
  attempts(repositories)
    .filter(({ landed }) => landed.some(({ landing }) => landing.sessionId === sessionId))
    .map(({ key, landed, at }) => ({
      key: `landing:${key}`,
      label: acrossSentence(landed),
      at: new Date(at).toISOString(),
      pullRequests: landed.flatMap(({ name, landing }) =>
        landing.pullRequest === null
          ? []
          : [{ label: `${name} #${landing.pullRequest.number}`, url: landing.pullRequest.url }],
      ),
    }));
