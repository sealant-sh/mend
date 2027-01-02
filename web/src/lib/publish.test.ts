import { describe, expect, it } from "vitest";

import { answerWords } from "#/components/request-card.tsx";

import { whichQuery } from "./change.ts";
import { EMPTY, fold, type PublishAsk, type Request, type SessionEvent } from "./conversation.ts";
import { baseDefaultUnread, baseNotDefault, commitsWords, descriptionWords, filesCount, firstMarks, forgeRunsCount, forgeRunsWords, hostOf, linksUnknownWords, moreWords, noAnswerWords, notifiesWords, publishOutcome, savedAt, sharedLogin, yesWords } from "./publish.ts";

/** An ask to push, as 8a's `turn.request` says it (docs/blood-git-logins.md, 8). */
const land: PublishAsk = {
  tool: "land",
  landing: "l1",
  branch: "mend/fix-login",
  repository: "github.com/acme/app",
  login: "ada-gh",
  checkpoint: 4,
  commit: "3f9c2e1aa0b1c2d3e4f5a6b7c8d9e0f1a2b3c4d5",
  saved_at: "2027-01-01T14:02:09Z",
  files: [{ path: "src/login.ts", status: "modified", added: 3, removed: 1, binary: false }],
};

const pull: PublishAsk = { ...land, tool: "pull_request", base: "main", title: "Fix the login redirect loop", body: "Fixes #41.", notifies: ["#41"], links: [] };

let seq = 0;
const ev = <E extends SessionEvent>(kind: E["kind"], data: E["data"]): SessionEvent => ({ seq: ++seq, kind, data }) as SessionEvent;

const asked = (p: PublishAsk): Request => {
  seq = 0;
  const c = [ev("turn.queued", { turn_id: "t1", ordinal: 1, prompt: "p" }), ev("turn.running", { turn_id: "t1" }), ev("turn.request", { turn_id: "t1", request: { id: "r1", ask: "approval", kind: "publish", title: "Push mend/fix-login", publish: p } })].reduce(fold, EMPTY);
  const r = c.turns.get("t1")?.requests.get("r1");
  if (r === undefined) throw new Error("no request");
  return r;
};

describe("an ask to publish", () => {
  it("is kept whole in the fold, and only for kind publish", () => {
    expect(asked(land).publish).toEqual(land);
    seq = 0;
    const other = [ev("turn.queued", { turn_id: "t1", ordinal: 1, prompt: "p" }), ev("turn.request", { turn_id: "t1", request: { id: "r1", ask: "approval", kind: "command", title: "ls", publish: land } })].reduce(fold, EMPTY);
    expect(other.turns.get("t1")?.requests.get("r1")?.publish).toBeNull();
  });

  it("says yes in the words of what it does", () => {
    expect(yesWords(land)).toBe("Push it");
    expect(yesWords(pull)).toBe("Open it");
    // A base that is not the default is marked; one that is, or none known, is not.
    expect(baseNotDefault({ ...pull, base: "release", base_default: "main" })).toBe(true);
    expect(baseNotDefault({ ...pull, base: "main", base_default: "main" })).toBe(false);
    expect(baseNotDefault({ ...pull, base: "release" })).toBe(false);
    expect(baseNotDefault({ ...land, base: "release", base_default: "main" })).toBe(false);
    // The default unread when asked: said so on a pull request's ask, never on a branch's.
    expect(baseDefaultUnread({ ...pull, base: "release", base_default_unread: true })).toBe(true);
    expect(baseDefaultUnread({ ...pull, base: "release", base_default_unread: false })).toBe(false);
    expect(baseDefaultUnread({ ...land, base_default_unread: true })).toBe(false);
    expect(notifiesWords(pull)).toBe("It would notify, or close:");
    expect(notifiesWords(land)).toBe("Its commits' messages would notify, or close:");
    // A list the ask holds cut: how many more there are; none when all are shown, or an older server's.
    expect(moreWords(1_250, 200)).toBe(", and 1,050 more");
    expect(moreWords(200, 200)).toBe("");
    expect(moreWords(undefined, 3)).toBe("");
  });

  it("says what became of it, and that nothing was published when it wasn't", () => {
    const r = asked(land);
    const accepted = { ...r, answer: { turn_id: "t1", request_id: "r1", decision: "accept", by: "owner" } };
    const words = (req: typeof r, p = land, landed?: { state: string; reason: string }) => publishOutcome(req, p, landed)?.words;
    expect(publishOutcome(r, land, undefined)).toBeNull();
    expect(publishOutcome(accepted, land, undefined)).toEqual({ words: "Accepted: pushing mend/fix-login…", tone: "going" });
    expect(words(accepted, land, { state: "pushed", reason: "" })).toBe("Pushed mend/fix-login to github.com/acme/app.");
    expect(words(accepted, land, { state: "nothing", reason: "" })).toBe("Nothing new to push: mend/fix-login already holds this change.");
    expect(publishOutcome(accepted, land, { state: "refused", reason: "github.com refused the push: mend/fix-login is protected." })).toEqual({ words: "Accepted, but not pushed: github.com refused the push: mend/fix-login is protected.", tone: "warning" });
    expect(words(accepted, land, { state: "failed", reason: "github.com didn't answer" })).toBe("Accepted, but the push failed: github.com didn't answer.");
    expect(words(accepted, land, { state: "failed", reason: "" })).toBe("Accepted, but the push failed.");
    expect(words({ ...r, answer: { turn_id: "t1", request_id: "r1", decision: "decline", by: "owner" } })).toBe("Declined: nothing was pushed.");
    expect(words({ ...r, answer: { turn_id: "t1", request_id: "r1", decision: "decline", by: "owner" } }, pull)).toBe("Declined: nothing was pushed or opened.");
    expect(words({ ...r, answer: { turn_id: "t1", request_id: "r1", by: "server", reason: "the deadline passed" } })).toBe("Nobody answered in time: nothing was pushed.");
    expect(words({ ...r, closed: "the turn ended before anyone answered" })).toBe("The turn ended before anyone answered: nothing was pushed.");
    expect(words({ ...r, closed: "" })).toBe("The request was withdrawn: nothing was pushed.");
  });

  it("says what nobody answering comes to", () => {
    expect(noAnswerWords(land)).toBe("If nobody answers before the turn ends, nothing is pushed.");
    expect(noAnswerWords(pull)).toBe("If nobody answers before the turn ends, nothing is pushed or opened.");
  });

  it("names the host, not the forge, and says what a file it runs risks", () => {
    expect(hostOf("github.com/acme/app")).toBe("github.com");
    expect(hostOf("https://gitlab.example.org:8443/acme/app")).toBe("gitlab.example.org:8443");
    expect(hostOf("/srv/repos/app")).toBeNull();
    expect(forgeRunsWords("github.com/acme/app", 1)).toBe("github.com may run this file as soon as it's pushed, with the repository's secrets:");
    expect(forgeRunsWords("github.com/acme/app", 2)).toBe("github.com may run these files as soon as they're pushed, with the repository's secrets:");
    expect(forgeRunsWords("/srv/repos/app", 1)).toBe("The repository's host may run this file as soon as it's pushed, with the repository's secrets:");
    expect(descriptionWords("github.com/acme/app")).toBe("exactly as github.com will get it");
  });

  it("says when the change was saved on the reader's clock", () => {
    const now = new Date("2027-01-01T18:00:00Z");
    expect(savedAt("2027-01-01T14:02:09Z", now, "UTC")).toBe("14:02");
    expect(savedAt("2027-01-01T14:02:09Z", now, "Europe/Athens")).toBe("16:02");
    expect(savedAt("2026-12-31T09:05:00Z", now, "UTC")).toBe("31 Dec 2026, 09:05");
    expect(savedAt("2027-01-02T09:05:00Z", new Date("2027-03-01T00:00:00Z"), "UTC")).toBe("2 Jan, 09:05");
    expect(savedAt("soon", now, "UTC")).toBe("soon");
  });

  it("counts what the ask holds fewer of, and says the commits only when there are more than one", () => {
    expect(filesCount(land)).toBe(1);
    expect(filesCount({ ...land, files_count: 12_345, cut: true })).toBe(12_345);
    expect(forgeRunsCount({ ...land, forge_runs: [land.files[0]!], forge_runs_count: 5, forge_runs_cut: true })).toBe(5);
    expect(linksUnknownWords("github.com/acme/app")).toBe("The server couldn't read where the commit's links lead, so every file it changes is taken as one github.com may run.");
    expect(commitsWords(land)).toBeNull();
    expect(commitsWords({ ...land, commits: 1 })).toBeNull();
    expect(commitsWords({ ...land, commits: 3 })).toBe("It pushes 3 commits.");
    expect(commitsWords({ ...land, commits: 3, earlier: ["leak.env"] })).toBe("It pushes 3 commits. Earlier ones hold files that aren't in the change below, and they're pushed too:");
    expect(firstMarks({ ...land, earlier: ["config/\u200bsecret.pem"] })).toEqual({ char: "⟨U+200B⟩", byte: null });
  });

  it("says what a mark is by one the ask holds, and a byte's only when there is one", () => {
    expect(firstMarks(pull)).toEqual({ char: null, byte: null });
    expect(firstMarks({ ...pull, body: "See [the docs](https://example.com)\u202e and \u200b" })).toEqual({ char: "⟨U+202E⟩", byte: null });
    expect(firstMarks({ ...land, files: [{ path: "a\ufffdb", path_hex: "61ff62", status: "added", added: 0, removed: 0, binary: true }] })).toEqual({ char: null, byte: "⟨0xFF⟩" });
    expect(firstMarks({ ...pull, links: [{ words: "docs", address: "https://example.com/\u200b" }], files: [{ path: "a\ufffdb", path_hex: "61fe62", status: "added", added: 0, removed: 0, binary: true }] })).toEqual({ char: "⟨U+200B⟩", byte: "⟨0xFE⟩" });
    // A file named only among those the forge runs is looked at too.
    expect(firstMarks({ ...land, files: [], forge_runs: [{ path: ".github/workflows/\u2066ci.yml", status: "added", added: 1, removed: 0, binary: false }] })).toEqual({ char: "⟨U+2066⟩", byte: null });
  });

  it("says a refused answer pushed nothing", () => {
    expect(answerWords({ kind: "refused", status: 500, code: "", message: "", retryAfter: null }, true, true).detail).toMatch(/Nothing was pushed\. Try again, or Don't\.$/);
  });
});

describe("which change is read", () => {
  it("asks for a turn's, a checkpoint's, or the whole session's", () => {
    expect(whichQuery("")).toBe("");
    expect(whichQuery("t3")).toBe("turn=3");
    expect(whichQuery("c12")).toBe("checkpoint=12");
  });
});

describe("the server's own closing words, said once", () => {
  // apps/mend-server/src/tools.blood and landing.blood, as the server writes them.
  const DECLINED_BY_PERSON = "The person declined: nothing was pushed or opened.";
  const DECLINED_NO_ANSWER = "Nobody answered in time: nothing was published.";
  const DECLINED_TURN_OVER = "The turn ended before anyone answered: nothing was pushed.";
  const DECLINED_GONE = "The agent gave up the call before anyone answered: nothing was pushed.";
  const DECLINED_AGAIN = "The person declined this already: change something, or ask them what they'd like.";
  const LOGIN_CHANGED = "the Git login changed since this was asked: nothing was pushed; the agent can call land again, and its person is asked again";

  it("says each as a person reads it, with no second 'nothing was pushed'", () => {
    const r = asked(land);
    const accepted = { ...r, answer: { turn_id: "t1", request_id: "r1", decision: "accept", by: "owner" } };
    expect(publishOutcome({ ...r, closed: DECLINED_GONE }, land, undefined)?.words).toBe("The agent gave up the call before anyone answered: nothing was pushed.");
    expect(publishOutcome({ ...r, closed: DECLINED_TURN_OVER }, land, undefined)?.words).toBe("The turn ended before anyone answered: nothing was pushed.");
    expect(publishOutcome({ ...r, closed: "the turn ended before anyone answered" }, land, undefined)?.words).toBe("The turn ended before anyone answered: nothing was pushed.");
    expect(publishOutcome(accepted, land, { state: "refused", reason: LOGIN_CHANGED })?.words).toBe("Accepted, but the Git login changed since this was asked: nothing was pushed; the agent can call land again, and its person is asked again.");
    expect(publishOutcome(accepted, land, { state: "refused", reason: DECLINED_AGAIN })?.words).toBe("Accepted, but not pushed: the person declined this already: change something, or ask them what they'd like.");
    expect(publishOutcome(accepted, land, { state: "declined", reason: DECLINED_NO_ANSWER })?.words).toBe("Nobody answered in time: nothing was published.");
    expect(publishOutcome(accepted, land, { state: "declined", reason: DECLINED_BY_PERSON })?.words).toBe("The person declined: nothing was pushed or opened.");
    for (const words of [DECLINED_BY_PERSON, DECLINED_NO_ANSWER, DECLINED_TURN_OVER, DECLINED_GONE, LOGIN_CHANGED]) {
      for (const out of [publishOutcome({ ...r, closed: words }, land, undefined), publishOutcome(accepted, land, { state: "refused", reason: words }), publishOutcome(accepted, land, { state: "failed", reason: words }), publishOutcome(accepted, land, { state: "declined", reason: words })]) {
        expect((out?.words.match(/nothing was (pushed|published|opened)/g) ?? []).length, `${words} → ${out?.words}`).toBe(1);
      }
    }
  });

  it("leaves the note of a declined landing saying it once too", () => {
    const note = (reason: string) => {
      const c = [ev("landing.ended", { landing: "l1", branch: "mend/fix-login", state: "declined", reason })].reduce(fold, EMPTY);
      const e = c.entries.at(-1);
      return e?.kind === "note" ? e.note.words : "";
    };
    expect(note(DECLINED_GONE)).toBe("Nothing was pushed to mend/fix-login: the agent gave up the call before anyone answered.");
  });
});

describe("which landings a card speaks for", () => {
  it("names the landing of each ask to publish, and no other", async () => {
    const { cardedLandings } = await import("./conversation.ts");
    const r = asked(land);
    expect(r.publish?.landing).toBe("l1");
    seq = 0;
    const c = [ev("turn.queued", { turn_id: "t1", ordinal: 1, prompt: "p" }), ev("turn.request", { turn_id: "t1", request: { id: "r1", ask: "approval", kind: "publish", title: "t", publish: land } }), ev("landing.ended", { landing: "l1", branch: "mend/fix-login", state: "pushed" }), ev("landing.ended", { landing: "l9", branch: "mend/mine", state: "pushed" })].reduce(fold, EMPTY);
    expect([...cardedLandings(c)]).toEqual(["l1"]);
    const notes = c.entries.flatMap((e) => (e.kind === "note" ? [e.note.landing] : []));
    expect(notes).toEqual(["l1", "l9"]);
  });
});

describe("the note a declined landing leaves", () => {
  const note = (reason: string) => {
    const c = [ev("landing.ended", { landing: "l1", branch: "mend/fix-login", state: "declined", reason })].reduce(fold, EMPTY);
    const e = c.entries.at(-1);
    return e?.kind === "note" ? e.note.words : "";
  };
  it("says what came of it once, in the server's reason's words", () => {
    expect(note("The person declined: nothing was pushed or opened.")).toBe("Nothing was pushed to mend/fix-login: it was declined.");
    expect(note("Nobody answered in time: nothing was published.")).toBe("Nothing was pushed to mend/fix-login: nobody answered in time.");
    expect(note("The turn ended before anyone answered: nothing was pushed.")).toBe("Nothing was pushed to mend/fix-login: the turn ended before anyone answered.");
    expect(note("")).toBe("Nothing was pushed to mend/fix-login: it was declined.");
  });
});

describe("a landing's note in the server's words", () => {
  it("keeps a host's own spelling at its start", () => {
    const c = [ev("landing.ended", { landing: "l1", branch: "mend/fix-login", state: "refused", reason: "github.com refused the push: mend/fix-login is protected" })].reduce(fold, EMPTY);
    const e = c.entries.at(-1);
    expect(e?.kind === "note" ? e.note.words : "").toBe("github.com refused the push: mend/fix-login is protected.");
  });
});

describe("multi-repository publish asks and outcomes", () => {
  const severalLand: PublishAsk = {
    ...land,
    repository: "",
    login: "",
    commit: "",
    files: [],
    parts: [
      {
        name: "api",
        repository: "github.com/acme/api",
        login: "ada-gh",
        commit: "1111111000000000000000000000000000000000",
        files: [{ path: "src/a.ts", status: "modified", added: 2, removed: 0, binary: false }],
        forge_runs: [{ path: ".github/workflows/\u200bci.yml", status: "added", added: 1, removed: 0, binary: false }],
      },
      {
        name: "web",
        repository: "github.com/acme/web",
        login: "ada-gh",
        commit: "2222222000000000000000000000000000000000",
        files: [{ path: "src/b.ts", status: "added", added: 5, removed: 0, binary: false }],
      },
    ],
    skipped: ["docs (no changes)"],
    beside: ["scratch.txt"],
    beside_more: 1,
  };

  it("names multi-repo push actions, finds shared logins, scans marks in parts/skipped/beside, and reports partial outcomes", () => {
    expect(yesWords(severalLand)).toBe("Push to 2 repositories");
    const [p0, p1] = severalLand.parts ?? [];
    expect(sharedLogin(severalLand.parts ?? [])).toBe("ada-gh");
    expect(p0 !== undefined && p1 !== undefined ? sharedLogin([{ ...p0, login: "ada-gh" }, { ...p1, login: "ada-gl" }]) : "missing").toBeNull();
    expect(firstMarks(severalLand)).toEqual({ char: "⟨U+200B⟩", byte: null });
    expect(firstMarks({ ...severalLand, parts: [], beside: ["\u202enotes.txt"] })).toEqual({ char: "⟨U+202E⟩", byte: null });

    const r = asked(severalLand);
    const accepted = { ...r, answer: { turn_id: "t1", request_id: "r1", decision: "accept", by: "owner" } };
    expect(publishOutcome(accepted, severalLand, { state: "pushed", reason: "" })).toEqual({
      words: "Pushed mend/fix-login to 2 repositories.",
      tone: "plain",
    });
    expect(publishOutcome(accepted, severalLand, { state: "partial", reason: "pushed api; web refused: branch diverged" })).toEqual({
      words: "Partially landed: pushed api; web refused: branch diverged. Check the Change tab for what pushed and what didn't.",
      tone: "warning",
    });
  });

  it("folds partial landing notes and repository-named pull request notes in the conversation", () => {
    seq = 0;
    const c = [
      ev("landing.ended", { landing: "l1", branch: "mend/fix", state: "partial", reason: "pushed api; web failed" }),
      ev("pull_request.changed", { pull_request: "p1", forge: "github", repository_name: "api", state: "open", number: 7, head: "mend/fix", base: "main" }),
    ].reduce(fold, EMPTY);
    const notes = c.entries.flatMap((e) => (e.kind === "note" ? [e.note] : []));
    expect(notes[0]).toMatchObject({ words: "Partially landed on mend/fix: Pushed api; web failed.", tone: "warning" });
    expect(notes[1]).toMatchObject({ words: "Pull request #7 in api is open: mend/fix into main.", tone: "plain" });
  });
});
