import {
  ChangeId,
  ChangeLandingId,
  ProjectId,
  ProjectRepositoryId,
  SessionId,
  Sha,
} from "@mend/domain";
import { describe, expect, it } from "vitest";

import type { ChangeLandingDto } from "./api.ts";
import {
  acrossMarks,
  acrossToolbar,
  landAcrossLabel,
  landWorktreeRequestOf,
  lastProblem,
  latestAttempt,
  mergeResults,
  problemWords,
  pullRequestLabel,
  type RepositoryDrafts,
  type RepositoryLandingDto,
  type RepositoryResultDto,
  resultReference,
  resultSentence,
  rowOutcome,
  shownRelations,
  standingOf,
  type WorktreeLandingDto,
} from "./land-across.ts";

const PUSHED = Sha.make("a41c9e2".padEnd(40, "0"));
let made = 0;

const pullRequest = (number: number, state: "open" | "merged" = "open") => ({
  number,
  url: `https://github.com/northwind/checkout-api/pull/${number}`,
  state,
  title: null,
  observedAt: new Date("2026-12-27T09:00:00Z"),
});

const landing = (overrides: Partial<ChangeLandingDto> = {}): ChangeLandingDto => ({
  id: ChangeLandingId.make(`landing-${(made += 1)}`),
  changeId: ChangeId.make("c-api"),
  sessionId: SessionId.make("session-1"),
  projectId: ProjectId.make("project-1"),
  checkpointId: null,
  checkpointRef: null,
  checkpointSha: null,
  commitSha: null,
  remoteBranch: "mend/tax-lines",
  pushedSha: PUSHED,
  oneOff: false,
  trigger: "manual",
  pullRequest: pullRequest(88),
  pullRequestCrossRepository: false,
  pullRequestHeadOwner: null,
  outcome: "pull-request",
  message: null,
  userId: "ada",
  togetherId: null,
  issue: null,
  createdAt: new Date("2026-12-27T09:00:00Z"),
  ...overrides,
});

const MOVED =
  "origin has moved · mend/tax-lines has 1 commit Mend has not seen · ! [rejected] (fetch first)";
const refused = (overrides: Partial<ChangeLandingDto> = {}) =>
  landing({
    outcome: "refused",
    pushedSha: null,
    pullRequest: null,
    message: MOVED,
    ...overrides,
  });

const repository = (
  name: string,
  overrides: Partial<RepositoryLandingDto> = {},
): RepositoryLandingDto => ({
  repositoryId: ProjectRepositoryId.make(`r-${name}`),
  name,
  changeId: ChangeId.make(`c-${name}`),
  branch: "mend/tax-lines",
  base: "main",
  change: { files: 2, additions: 61, deletions: 9 },
  changedSinceLanding: null,
  landings: [],
  pullRequest: { available: true, reason: null },
  relation: null,
  ...overrides,
});

const EMPTY = { change: { files: 0, additions: 0, deletions: 0 } };
const SETTLED = { landings: [landing()], changedSinceLanding: 0 };

const worktree = (...repositories: ReadonlyArray<RepositoryLandingDto>): WorktreeLandingDto => ({
  name: "tax-lines",
  issue: "CHK-212",
  repositories,
});

describe("what a repository's row offers", () => {
  it.each([
    ["one never landed", repository("api"), "lands", "New pull request"],
    ["one with no change", repository("api", EMPTY), "empty", "Nothing to land"],
    ["one the last landing covers", repository("api", SETTLED), "settled", "In #88"],
    [
      "one with work since",
      repository("api", { ...SETTLED, changedSinceLanding: 2 }),
      "lands",
      "Updates #88",
    ],
    [
      "one whose pull request merged",
      repository("api", {
        landings: [landing({ pullRequest: pullRequest(88, "merged") })],
        changedSinceLanding: 1,
      }),
      "lands",
      "New pull request",
    ],
    [
      "one opened outside Mend",
      repository("api", {
        landings: [landing({ outcome: "adopted", trigger: "adopted", pushedSha: null })],
      }),
      "lands",
      "Updates #88",
    ],
    [
      "one with its origin elsewhere",
      repository("api", {
        pullRequest: {
          available: false,
          reason: "pull request unavailable · origin is on gitlab.com, not GitHub",
        },
      }),
      "lands",
      "Push only",
    ],
  ])("%s", (_name, each, standing, words) => {
    expect(standingOf(each)).toBe(standing);
    expect(rowOutcome(each)).toBe(words);
  });

  it("offers again what was refused, or pushed without its pull request, and says why", () => {
    const moved = repository("web", { landings: [refused()] });
    expect(standingOf(moved)).toBe("lands");
    expect(lastProblem(moved)).toBe(
      "The remote branch has a commit this worktree doesn't have. Pull it in from the session, then land again.",
    );
    const half = repository("web", {
      changedSinceLanding: 0,
      landings: [landing({ outcome: "failed", pullRequest: null, message: "HTTP 502" })],
    });
    expect(standingOf(half)).toBe("lands");
    expect(lastProblem(half)).toBe("Pushed a41c9e2, but the pull request wasn't opened: HTTP 502");
    expect(lastProblem(repository("web", SETTLED))).toBeNull();
  });

  it("keeps the remote's words for any other refusal, and counts the commits it can", () => {
    expect(problemWords(refused({ message: "GH006: Protected branch update failed" }))).toBe(
      "GH006: Protected branch update failed",
    );
    expect(problemWords(refused({ message: MOVED.replace("1 commit", "3 commits") }))).toContain(
      "has 3 commits this worktree",
    );
  });
});

const three = worktree(
  repository("api", { relation: "fixes" }),
  repository("web", { relation: "part-of" }),
  repository("sdk", { ...EMPTY }),
);
const shown = (drafts: RepositoryDrafts, each = three) =>
  Object.fromEntries(shownRelations(each, drafts));

describe("how each body names the issue", () => {
  it("says Fixes in the first picked and Part of in the rest", () => {
    expect(shown({})).toEqual({ "c-api": "fixes", "c-web": "part-of" });
    expect(shown({ "c-api": { picked: false } })).toEqual({
      "c-api": "part-of",
      "c-web": "fixes",
    });
  });

  it("moves Fixes when a person gives it to another", () => {
    expect(shown({ "c-web": { relation: "fixes" } })).toEqual({
      "c-api": "part-of",
      "c-web": "fixes",
    });
  });

  it("keeps what an open pull request says", () => {
    const opened = landing({ issue: { key: "CHK-212", relation: "fixes" } });
    const each = worktree(
      repository("api", { relation: "part-of" }),
      repository("web", { relation: "fixes", landings: [opened], changedSinceLanding: 1 }),
    );
    expect(shown({}, each)).toEqual({ "c-api": "part-of", "c-web": "fixes" });
  });
});

describe("what the dialog asks for", () => {
  const two = worktree(
    repository("api", { relation: "fixes" }),
    repository("web", { relation: "part-of" }),
    repository("sdk", EMPTY),
  );
  const ask = (drafts: RepositoryDrafts, title = "Tax lines") =>
    landWorktreeRequestOf({ worktree: two, drafts, title, startTitle: "Tax lines" });

  it("leaves the title and the issue to Mend until a person changes them", () => {
    expect(ask({})).toEqual({
      repositories: [
        { changeId: "c-api", title: null, relation: null },
        { changeId: "c-web", title: null, relation: null },
      ],
      branch: null,
      pullRequest: true,
      title: null,
    });
  });

  it("sends every relation as shown once one was changed, and each own title", () => {
    const asked = ask(
      { "c-web": { relation: "fixes", title: " Show tax in the summary " } },
      "Tax per line",
    );
    expect(asked.title).toBe("Tax per line");
    expect(asked.repositories).toEqual([
      { changeId: "c-api", title: null, relation: "part-of" },
      { changeId: "c-web", title: "Show tax in the summary", relation: "fixes" },
    ]);
  });

  it("names what it will land", () => {
    expect(landAcrossLabel(["api", "web"])).toBe("Land 2 repositories");
    expect(landAcrossLabel(["web"])).toBe("Land web");
  });
});

const result = (
  name: string,
  row: ChangeLandingDto | null,
  notStarted: string | null = null,
): RepositoryResultDto => ({
  name,
  changeId: ChangeId.make(`c-${name}`),
  report: row === null ? null : { landing: row, pullRequest: { _tag: "off" } },
  notStarted,
});

describe("how it went", () => {
  it("says which landed and which did not, and names each by its pull request or branch", () => {
    const results = [result("api", landing()), result("web", refused())];
    expect(resultSentence(results)).toBe("api landed. web wasn't pushed: the remote branch moved.");
    expect(results.map(resultReference)).toEqual(["northwind/checkout-api#88", "mend/tax-lines"]);
  });

  it("keeps the ones that landed beside a retry's answer", () => {
    const before = [result("api", landing()), result("web", refused())];
    const after = mergeResults(before, [result("web", landing())]);
    expect(resultSentence(after)).toBe("api and web landed.");
  });
});

describe("what the toolbar and the conversation say", () => {
  it("offers Land, then Land again while something is left, then what landed", () => {
    expect(acrossToolbar(worktree(repository("api")), true).action).toBe("land");
    expect(
      acrossToolbar(worktree(repository("api", SETTLED), repository("web")), true).action,
    ).toBe("land-again");
    expect(acrossToolbar(worktree(repository("api", SETTLED)), true).action).toBe("landed");
    // Someone else's change is theirs to land.
    expect(acrossToolbar(worktree(repository("api")), false).action).toBeNull();
    expect(acrossToolbar(worktree(repository("api", EMPTY)), true).action).toBeNull();
  });

  it("names a pull request by its repository, and says when it has a conflict", () => {
    const [api] = acrossToolbar(worktree(repository("api", SETTLED)), true).pullRequests;
    if (api === undefined) throw new Error("no pull request");
    expect(pullRequestLabel(api)).toBe("api #88 open");
    expect(pullRequestLabel({ ...api, conflict: true })).toBe("api #88 open, has a conflict");
    expect(pullRequestLabel({ ...api, repository: null })).toBe("Pull request #88 open");
  });

  it("marks landings made together as one line, whatever became of each", () => {
    const first = { togetherId: "one", createdAt: new Date("2026-12-27T09:00:00Z") };
    const second = { togetherId: "two", createdAt: new Date("2026-12-27T10:00:00Z") };
    const repositories = [
      { name: "api", changeId: ChangeId.make("c-api"), landings: [landing(first)] },
      {
        name: "web",
        changeId: ChangeId.make("c-web"),
        landings: [landing({ ...second, pullRequest: pullRequest(41) }), refused(first)],
      },
    ];
    const marks = acrossMarks(repositories, "session-1");
    expect(marks.map(({ label }) => label)).toEqual([
      "api landed. web wasn't pushed: the remote branch moved.",
      "web landed.",
    ]);
    expect(marks[1]?.pullRequests.map(({ label }) => label)).toEqual(["web #41"]);
    expect(latestAttempt(repositories)).toEqual({ sentence: "web landed.", failed: false });
    expect(acrossMarks(repositories, "another-session")).toEqual([]);
  });
});
