import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import type { Failure } from "#/api/client.ts";
import type { Landing, PullRequest } from "#/api/generated.ts";

import { bodyNote, draftBody, emptyWords, going, LANDED, landingState, landRefusal, live, mergeRefusal, movedWords, numbered, wayChoice, waysOf, PULLED, pullable, pullRefusal, pullState } from "./landing.ts";

const refused = (status: number, code: string, message: string): Failure => ({ kind: "refused", status, code, message, retryAfter: null });

const landing = (over: Partial<Landing> = {}): Landing => ({ id: "l1", branch: "mend/fix-cart", state: "pushed", words: "pushed", asked_at: "2026-12-31T10:00:00Z", repository: "https://github.com/acme/checkout.git", ...over });

const pull = (over: Partial<PullRequest> = {}): PullRequest => ({ id: "p1", landing: "l1", repository: "https://github.com/acme/checkout.git", head: "mend/fix-cart", base: "main", title: "Fix the cart", body: "", state: "open", words: "open", asked_at: "2026-12-31T10:00:00Z", ...over });

describe("a landing's refusals, in words", () => {
  it("says what fixes a Git login's refusal: a login connected, or the person's allowed", () => {
    expect(landRefusal(refused(409, "git_login", "connect a GitHub login for github.com"))).toMatchObject({ title: "Connect a Git login first.", fix: "logins" });
    expect(landRefusal(refused(409, "git_consent", "allow your login"))).toMatchObject({ fix: "allow" });
    expect(landRefusal(refused(409, "git_without", "you said without"))).toMatchObject({ title: "You chose no Git login for this project.", fix: "allow" });
  });

  it("drops the CLI's flag from a branch refusal, and asks for another name here", () => {
    const r = landRefusal(refused(409, "branch", "mend/main is the project's default branch: name another with --as"));
    expect(r.detail).toBe("mend/main is the project's default branch. Name another above.");
    expect(r.detail).not.toContain("--as");
  });

  it("asks again the same only when no answer came, never after the server's word", () => {
    expect(landRefusal({ kind: "unreachable" })).toMatchObject({ again: true, title: "Mend doesn't know whether the landing was asked." });
    expect(landRefusal(refused(409, "running", "a turn of the session is running")).again).toBe(false);
    expect(landRefusal(refused(500, "internal", "the store failed")).again).toBe(true);
  });
});

describe("a pull request's refusals, in words", () => {
  it("names each code of the ask in the console's words", () => {
    expect(pullRefusal(refused(409, "no_landing", "no landing pushed")).title).toBe("No landing has pushed yet.");
    expect(pullRefusal(refused(409, "not_github", "Mend makes pull requests on GitHub and merge requests on GitLab only"))).toMatchObject({ title: "Mend makes these on GitHub and GitLab only." });
    expect(pullRefusal(refused(409, "git_consent", "allow")).fix).toBe("allow");
    expect(pullRefusal({ kind: "unreachable" }).again).toBe(true);
  });
});

describe("whether a pull request may be asked from a landing", () => {
  it("only from one that pushed to a repository by URL, with none live for it", () => {
    expect(pullable(landing(), [])).toBe(true);
    expect(pullable(landing({ state: "nothing" }), [])).toBe(false);
    expect(pullable(landing({ repository: "/srv/repos/checkout" }), [])).toBe(false);
    expect(pullable(landing(), [pull()])).toBe(false);
    expect(pullable(landing(), [pull({ state: "asked" })])).toBe(false);
    // One merged or closed is no longer the one there: a new one may be asked.
    expect(pullable(landing(), [pull({ state: "merged" })])).toBe(true);
    expect(pullable(landing(), [pull({ landing: "l0" })])).toBe(true);
  });
});

describe("a landing's and a pull request's state, in a word", () => {
  it("says a done landing's state shortly, and one going in the server's words", () => {
    expect(landingState(landing())).toBe("Pushed");
    expect(landingState(landing({ state: "refused", words: "not landed · protected" }))).toBe("Not landed");
    expect(landingState(landing({ state: "marking", words: "waiting for the workspace to save its work" }))).toBe("Waiting for the workspace to save its work.");
    expect(pullState(pull())).toBe("Open");
    expect(pullState(pull({ state: "asked" }))).toBe("Asked of GitHub");
  });
});

/** The states the API document lists for a schema's `state`, from its description's `code` words (the tests run in `web/`). */
const documented = (schema: string): ReadonlyArray<string> => {
  const doc = JSON.parse(readFileSync(join(process.cwd(), "..", "docs", "api", "openapi.json"), "utf8")) as { components: { schemas: Record<string, { properties: Record<string, { description?: string }> }> } };
  const description = doc.components.schemas[schema]?.properties["state"]?.description ?? "";
  return [...description.matchAll(/`([a-z_]+)`/g)].map((m) => m[1] ?? "");
};

describe("every state the API document lists has its words", () => {
  it("a landing's: a word once done, the server's words while it goes", () => {
    const states = documented("Landing");
    expect(states).toContain("pushed");
    for (const state of states) {
      const l = landing({ state, words: "doing it" });
      expect(going(l) || LANDED[state] !== undefined, state).toBe(true);
    }
  });

  it("a pull request's: a word each, and the live ones are the one there for their landing", () => {
    // The document names none yet: until it does, the states docs/blood-git-logins.md gives.
    const listed = documented("PullRequest");
    const states = listed.length > 0 ? listed : ["asked", "open", "merging", "merged", "closed", "refused", "failed"];
    for (const state of states) expect(PULLED[state], state).toBeDefined();
    expect(live(pull({ state: "merging" }))).toBe(true);
    expect(pullable(landing(), [pull({ state: "merging" })])).toBe(false);
    expect(pullState(pull({ state: "merging" }))).toBe("Merging");
  });
});

describe("what an empty field sends", () => {
  it("says whose words go in its place, by the preview's from", () => {
    expect(emptyWords("commits")).toBe("Left empty, the agent's own words are sent.");
    expect(emptyWords("mend")).toBe("Left empty, Mend's own words are sent.");
    // A description set by the preview or the person goes as it stands, "" as none; untouched and
    // not filled by a preview (still reading, or unread), it is left out: the server's words go.
    expect(draftBody("", true, false)).toBe("");
    expect(draftBody("", true, true)).toBe("");
    expect(draftBody("", false, true)).toBe("");
    expect(draftBody("", false, false)).toBeUndefined();
    expect(draftBody("Because.", false, true)).toBe("Because.");
    expect(bodyNote("commits", false)).toBe("Left empty, it goes with no description.");
    expect(bodyNote(null, true)).toBe("Left empty, the agent's own words are sent, or Mend's when it has none.");
    expect(emptyWords(null)).toContain("or Mend's when it has none");
  });
});

describe("a merge's refusals and what changed", () => {
  it("reads the pull request again on moved, a method to name, or one no longer open", () => {
    expect(mergeRefusal(refused(409, "moved", "the branch moved since you looked: look again"))).toMatchObject({ title: "The branch moved since you looked.", reread: true });
    expect(mergeRefusal(refused(409, "merge_method", "this repository allows merge and squash: name one"))).toMatchObject({ title: "Choose how to merge it.", detail: "This repository allows merge and squash: name one.", reread: true });
    expect(mergeRefusal(refused(409, "not_open", "pull request #42 is closed: only an open one merges")).reread).toBe(true);
    expect(mergeRefusal(refused(409, "git_login", "connect")).fix).toBe("logins");
    expect(mergeRefusal({ kind: "unreachable" })).toMatchObject({ again: true, title: "Mend doesn't know whether the merge was asked." });
  });

  it("says a head or a base that changed since the person looked", () => {
    const seen = pull({ head_sha: "4f1c2d9e8b7a", base: "main" });
    expect(movedWords(seen, pull({ head_sha: "9a8b7c6d5e4f", base: "main" }))).toBe("Its head is 9a8b7c6 now, not 4f1c2d9 as you saw it.");
    expect(movedWords(seen, pull({ head_sha: "4f1c2d9e8b7a", base: "release" }))).toBe("It goes into release now, not main.");
    expect(movedWords(seen, seen)).toBe("");
  });

  it("names each way in the server's words, and each request by its forge's own name and number", () => {
    const gitlab = pull({ forge: "gitlab", methods: ["merge", "squash"], ways: [{ way: "merge", words: "with a merge commit" }, { way: "squash", words: "squashed into one commit, then a merge commit" }] });
    expect(waysOf(gitlab).map((w) => wayChoice(w.words))).toEqual(["With a merge commit", "Squashed into one commit, then a merge commit"]);
    expect(waysOf(pull({ methods: ["squash"] }))).toEqual([{ way: "squash", words: "squash" }]);
    expect(numbered("gitlab", 12)).toBe("!12");
    expect(numbered("github", 12)).toBe("#12");
    expect(pullState(pull({ forge: "gitlab", state: "asked" }))).toBe("Asked of GitLab");
  });
});
