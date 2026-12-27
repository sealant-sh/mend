import type { ExternalIssue } from "./feature-map.ts";
import type {
  ChangeLanding,
  IssueRelation,
  LandedIssue,
  LandedPullRequest,
  RepositoryLandings,
  WorktreePullRequest,
} from "./landing.ts";

/**
 * Landing a worktree of several repositories (docs/adr/0032, "Landing across repositories"): each
 * lands on its own, and these say what they came to together. Plain rules, free of Effect.
 */

/** What a worktree's pull requests read as together: the session glyph's colour. */
export type PullRequestsState = "conflict" | "open" | "merged" | "none";

/**
 * Conflict if any has a conflict, else open if any is open, else merged once all are merged, else
 * none. Only an open pull request can be in conflict.
 */
export const pullRequestsState = (
  pullRequests: ReadonlyArray<Pick<LandedPullRequest, "state" | "conflict">>,
): PullRequestsState => {
  const open = pullRequests.filter(({ state }) => state === "open");
  if (open.some(({ conflict }) => conflict === true)) return "conflict";
  if (open.length > 0) return "open";
  return pullRequests.length > 0 && pullRequests.every(({ state }) => state === "merged")
    ? "merged"
    : "none";
};

/** The newest pull request a change's landings recorded (newest first); null when none did. */
export const recordedPullRequest = (
  landings: ReadonlyArray<Pick<ChangeLanding, "pullRequest">>,
): LandedPullRequest | null =>
  landings.find((landing) => landing.pullRequest !== null)?.pullRequest ?? null;

/** Every repository's pull request, in the project's order; a repository with none is left out. */
export const worktreePullRequests = (
  repositories: ReadonlyArray<Pick<RepositoryLandings, "name" | "landings">>,
): ReadonlyArray<WorktreePullRequest> =>
  repositories.flatMap(({ name, landings }) => {
    const pullRequest = recordedPullRequest(landings);
    if (pullRequest === null) return [];
    const { number, url, state, conflict } = pullRequest;
    return [{ repository: name, number, url, state, ...(conflict === true ? { conflict } : {}) }];
  });

/** `github.com/org/web/pull/41` as GitHub links it from another repository: `org/web#41`. */
export const pullRequestReference = (pullRequest: Pick<LandedPullRequest, "url" | "number">) => {
  const slug = /^https?:\/\/[^/]+\/([^/]+\/[^/]+)\/pull\/\d+/.exec(pullRequest.url)?.[1];
  return slug === undefined ? `#${pullRequest.number}` : `${slug}#${pullRequest.number}`;
};

// ─── How it went ────────────────────────────────────────────────────────────

/** How one repository's landing went, as far as the sentence needs it. */
export interface RepositoryOutcome {
  readonly name: string;
  /** Null when the landing didn't start; `message` then says why. */
  readonly landing: Pick<ChangeLanding, "outcome" | "pushedSha" | "message"> | null;
  readonly message?: string;
}

/** The landing did all it was asked: pushed, with its pull request when it wanted one. */
export const landedCleanly = (landing: RepositoryOutcome["landing"]): boolean =>
  landing !== null &&
  landing.pushedSha !== null &&
  (landing.outcome === "pushed" || landing.outcome === "pull-request");

const and = (names: ReadonlyArray<string>): string =>
  names.length < 2
    ? (names[0] ?? "")
    : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;

/** `origin has moved · …` is how a refused push that must be pulled in first starts. */
export const remoteMoved = (message: string | null): boolean =>
  message !== null && /origin has moved|non-fast-forward|fetch first/i.test(message);

const notLanded = ({ name, landing }: RepositoryOutcome): string => {
  if (landing === null) return `${name} didn't land.`;
  if (landing.pushedSha !== null) return `${name} was pushed, but its pull request wasn't opened.`;
  if (remoteMoved(landing.message)) return `${name} wasn't pushed: the remote branch moved.`;
  return `${name} wasn't pushed.`;
};

/**
 * What landing several repositories came to: "api and web landed. sdk wasn't pushed: the remote
 * branch moved."
 */
export const acrossSentence = (outcomes: ReadonlyArray<RepositoryOutcome>): string => {
  const landed = outcomes.filter(({ landing }) => landedCleanly(landing)).map(({ name }) => name);
  return [
    ...(landed.length === 0 ? [] : [`${and(landed)} landed.`]),
    ...outcomes.filter(({ landing }) => !landedCleanly(landing)).map(notLanded),
  ].join(" ");
};

// ─── The Linear issue ───────────────────────────────────────────────────────

const escapeForPattern = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * The Linear issue a worktree is for, or null: one attached to its change on the Feature Map, else
 * a linear.app link, else a key of the team the project is mapped to, in the order `texts` come.
 * A bare key of any other team is not read as an issue: the pull request's body would close it.
 */
export const linkedLinearIssue = (input: {
  readonly attached: ReadonlyArray<Pick<ExternalIssue, "source" | "key">>;
  /** What was asked for, and what the work is called; newest or most telling first. */
  readonly texts: ReadonlyArray<string>;
  readonly teamKey: string | null;
}): string | null => {
  const attached = input.attached.find(({ source }) => source === "linear");
  if (attached !== undefined) return attached.key.trim().toUpperCase();
  for (const text of input.texts) {
    const link = /https?:\/\/linear\.app\/[^\s/]+\/issue\/([a-z][a-z0-9]*-\d+)/i.exec(text)?.[1];
    if (link !== undefined) return link.toUpperCase();
  }
  if (input.teamKey === null) return null;
  // A branch spells it in lower case: `mend/chk-212-tax-lines`.
  const key = new RegExp(`(?<![a-z0-9])${escapeForPattern(input.teamKey)}-\\d+(?![a-z0-9])`, "i");
  for (const text of input.texts) {
    const found = key.exec(text)?.[0];
    if (found !== undefined) return found.toUpperCase();
  }
  return null;
};

/**
 * How each change's next pull request names the issue: as its last landing did, else `fixes` for
 * the first one opened and `part-of` for the rest.
 */
export const issueRelations = (
  changes: ReadonlyArray<{
    readonly changeId: string;
    /** Newest first. */
    readonly landings: ReadonlyArray<Pick<ChangeLanding, "issue" | "pullRequest">>;
    /** Whether it has anything to land now. */
    readonly lands: boolean;
  }>,
  key: string,
): ReadonlyMap<string, IssueRelation> => {
  const recorded = new Map<string, IssueRelation>(
    changes.flatMap(({ changeId, landings }) => {
      const issue: LandedIssue | null =
        landings.find((landing) => landing.pullRequest !== null && landing.issue?.key === key)
          ?.issue ?? null;
      return issue === null ? [] : [[changeId, issue.relation] as const];
    }),
  );
  let named = recorded.size > 0;
  return new Map(
    changes.flatMap(({ changeId, lands }): ReadonlyArray<readonly [string, IssueRelation]> => {
      const kept = recorded.get(changeId);
      if (kept !== undefined) return [[changeId, kept]];
      if (!lands) return [];
      const relation = named ? "part-of" : "fixes";
      named = true;
      return [[changeId, relation]];
    }),
  );
};
