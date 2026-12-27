import { describe, expect, it } from "vitest";

import { ChangeId, ChangeLandingId, ProjectId, Sha } from "../ids.ts";
import {
  acrossSentence,
  issueRelations,
  landedCleanly,
  linkedLinearIssue,
  pullRequestReference,
  pullRequestsState,
  worktreePullRequests,
} from "./landing-across.ts";
import {
  DESCRIPTION_END,
  describePullRequest,
  mergeDescription,
  ownerDescription,
  SIBLINGS_START,
  withSiblings,
} from "./landing-description.ts";
import {
  ChangeLanding,
  type LandedIssue,
  type LandedPullRequest,
  type LandingOutcome,
} from "./landing.ts";

const pullRequest = (
  number: number,
  state: LandedPullRequest["state"] = "open",
  more: Partial<LandedPullRequest> = {},
): LandedPullRequest => ({
  number,
  url: `https://github.com/org/web/pull/${number}`,
  state,
  title: null,
  observedAt: new Date("2026-12-27T09:00:00Z"),
  ...more,
});

const recorded = (opened: LandedPullRequest | null) =>
  new ChangeLanding({
    id: ChangeLandingId.make("landing-1"),
    changeId: ChangeId.make("change-1"),
    sessionId: null,
    projectId: ProjectId.make("project-1"),
    checkpointId: null,
    checkpointRef: null,
    checkpointSha: null,
    commitSha: null,
    remoteBranch: "mend/tax-lines",
    pushedSha: Sha.make("a".repeat(40)),
    trigger: "manual",
    pullRequest: opened,
    outcome: opened === null ? "pushed" : "pull-request",
    message: null,
    userId: "ada",
    createdAt: new Date("2026-12-27T09:00:00Z"),
  });

const read = (
  ...states: ReadonlyArray<"open" | "conflict" | "merged" | "closed">
): ReturnType<typeof pullRequestsState> =>
  pullRequestsState(
    states.map((state) =>
      state === "conflict" ? { state: "open", conflict: true } : { state, conflict: false },
    ),
  );

it.each([
  [["open", "conflict", "merged"], "conflict"],
  [["merged", "open"], "open"],
  [["open", "closed"], "open"],
  [["merged", "merged"], "merged"],
  [["merged", "closed"], "none"],
  [["closed"], "none"],
  [[], "none"],
] as const)("%j is %s", (states, expected) => {
  expect(read(...states)).toBe(expected);
});

const landing = (outcome: LandingOutcome, pushed: boolean, message: string | null = null) => ({
  outcome,
  pushedSha: pushed ? Sha.make("a".repeat(40)) : null,
  message,
});

const find = (
  texts: ReadonlyArray<string>,
  teamKey: string | null = "CHK",
  attached: Parameters<typeof linkedLinearIssue>[0]["attached"] = [],
) => linkedLinearIssue({ attached, texts, teamKey });

const history = (issue: LandedIssue | null) => [{ issue, pullRequest: pullRequest(1) }];

const change = (changeId: string, landings: ReturnType<typeof history> = [], lands = true) => ({
  changeId,
  landings,
  lands,
});

const relations = (...changes: ReadonlyArray<ReturnType<typeof change>>) =>
  Object.fromEntries(issueRelations(changes, "CHK-1"));

it("says Fixes in the first and Part of in the rest", () => {
  expect(relations(change("api"), change("web"), change("sdk"))).toEqual({
    api: "fixes",
    web: "part-of",
    sdk: "part-of",
  });
});

const section = (siblings: ReadonlyArray<string>, issue: LandedIssue | null = null) =>
  describePullRequest({
    tour: null,
    files: [],
    checks: [],
    checkpoint: null,
    links: { session: null, review: null, checkpoint: null },
    worktree: { siblings, issue },
  });
const LINE = "Also in this worktree: org/web#41, org/sdk#12";

describe("what a worktree's pull requests read as together", () => {
  it("reads a conflict only while the pull request is open", () => {
    expect(pullRequestsState([{ state: "merged", conflict: true }])).toBe("merged");
  });

  it("lists each repository's newest pull request, and leaves out one with none", () => {
    expect(
      worktreePullRequests([
        { name: "api", landings: [recorded(null), recorded(pullRequest(88))] },
        { name: "sdk", landings: [] },
        { name: "web", landings: [recorded(pullRequest(41, "open", { conflict: true }))] },
      ]),
    ).toEqual([
      { repository: "api", number: 88, url: "https://github.com/org/web/pull/88", state: "open" },
      {
        repository: "web",
        number: 41,
        url: "https://github.com/org/web/pull/41",
        state: "open",
        conflict: true,
      },
    ]);
  });

  it("names a pull request as GitHub links it from another repository", () => {
    expect(pullRequestReference(pullRequest(41))).toBe("org/web#41");
    expect(pullRequestReference({ number: 7, url: "not a url" })).toBe("#7");
  });
});

describe("what landing several came to", () => {
  const landed = landing("pull-request", true);

  it("names those that landed, then says what happened to each that didn't", () => {
    expect(
      acrossSentence([
        { name: "api", landing: landed },
        { name: "web", landing: landing("pushed", true) },
        {
          name: "sdk",
          landing: landing("refused", false, "origin has moved · mend/tax has 1 commit"),
        },
      ]),
    ).toBe("api and web landed. sdk wasn't pushed: the remote branch moved.");
  });

  it("tells a refusal, a pull request that wasn't opened and a landing that didn't start apart", () => {
    expect(
      acrossSentence([
        { name: "api", landing: landing("refused", false, "protected branch hook declined") },
        { name: "web", landing: landing("failed", true, "gh pr create · HTTP 502") },
        { name: "sdk", landing: null, message: "the worktree is held" },
      ]),
    ).toBe(
      "api wasn't pushed. web was pushed, but its pull request wasn't opened. sdk didn't land.",
    );
  });

  it("counts a landing as clean only when every step it was asked for finished", () => {
    expect(landedCleanly(landed)).toBe(true);
    expect(landedCleanly(landing("failed", true))).toBe(false);
    expect(landedCleanly(null)).toBe(false);
  });
});

describe("the Linear issue a worktree is for", () => {
  it("is the one attached to its change, before anything written", () => {
    expect(
      find(["CHK-1: tax"], "CHK", [
        { source: "github", key: "#9" },
        { source: "linear", key: "chk-212" },
      ]),
    ).toBe("CHK-212");
  });

  it("is a link to Linear, whichever team it is", () => {
    expect(find(["see https://linear.app/acme/issue/PAY-7/tax-lines please"])).toBe("PAY-7");
  });

  it("is a key of the project's own team, as a branch spells it too", () => {
    expect(find(["mend/chk-212-tax-lines"])).toBe("CHK-212");
  });

  it("is never another team's bare key, or the team's inside a longer word", () => {
    expect(find(["follow RFC-7231 and UTF-8"])).toBeNull();
    expect(find(["XCHK-21 and CHK-21a"])).toBeNull();
    expect(find(["CHK-212"], null)).toBeNull();
  });
});

describe("how each pull request names the issue", () => {
  it("leaves out a repository with nothing to land", () => {
    expect(relations(change("api", [], false), change("web"))).toEqual({ web: "fixes" });
  });

  it("keeps what a pull request already says, and adds no second Fixes", () => {
    expect(
      relations(change("api"), change("web", history({ key: "CHK-1", relation: "fixes" }))),
    ).toEqual({ api: "part-of", web: "fixes" });
  });

  it("keeps a person's Part of rather than closing the issue from the next one", () => {
    expect(
      relations(change("api", history({ key: "CHK-1", relation: "part-of" })), change("web")),
    ).toEqual({ api: "part-of", web: "part-of" });
  });

  it("starts again for another issue", () => {
    expect(relations(change("api", history({ key: "CHK-9", relation: "part-of" })))).toEqual({
      api: "fixes",
    });
  });
});

describe("a pull request's body in a worktree of several", () => {
  it("says nothing of a worktree when there is one repository", () => {
    const alone = describePullRequest({
      tour: null,
      files: [],
      checks: [],
      checkpoint: null,
      links: { session: null, review: null, checkpoint: null },
    });
    expect(alone).not.toContain(SIBLINGS_START);
    expect(alone).not.toContain("Also in this worktree");
  });

  it("names the issue and the siblings", () => {
    const body = section(["org/web#41", "org/sdk#12"], { key: "CHK-212", relation: "fixes" });
    expect(body).toContain("\nFixes CHK-212\n");
    expect(body).toContain(LINE);
    expect(section([], { key: "CHK-212", relation: "part-of" })).toContain("Part of CHK-212");
    expect(section([], { key: "CHK-212", relation: "none" })).not.toContain("CHK-212");
  });

  it("adds a sibling later and keeps every word around it", () => {
    const written = ownerDescription("Please read api first.", section([]));
    const edited = `${written}\n\nReviewed with Bob.`;
    const linked = withSiblings(edited, ["org/web#41", "org/sdk#12"]);
    expect(linked).toContain(LINE);
    expect(linked.replace(`${LINE}\n`, "")).toBe(edited);
    expect(withSiblings(linked, ["org/web#41", "org/sdk#12"])).toBe(linked);
    expect(withSiblings(linked, ["org/web#41"])).toContain("Also in this worktree: org/web#41\n");
  });

  it("puts the line in a section written before there were several", () => {
    const old = describePullRequest({
      tour: null,
      files: [],
      checks: [],
      checkpoint: null,
      links: { session: null, review: null, checkpoint: null },
    });
    const linked = withSiblings(old, ["org/web#41"]);
    expect(linked.indexOf("Also in this worktree")).toBeLessThan(linked.indexOf(DESCRIPTION_END));
    expect(linked.endsWith(DESCRIPTION_END)).toBe(true);
  });

  it("follows a person's own body, once, when a later landing writes Mend's section", () => {
    const linked = withSiblings("Opened by hand.", ["org/web#41"]);
    expect(linked.startsWith("Opened by hand.\n\n")).toBe(true);
    const landed = mergeDescription(linked, section(["org/web#41"]));
    expect(landed.startsWith("Opened by hand.\n\n")).toBe(true);
    expect(landed.split("Also in this worktree")).toHaveLength(2);
  });
});
