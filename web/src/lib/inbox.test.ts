import { describe, expect, it } from "vitest";

import type { SessionSummary } from "#/api/generated.ts";

import { tomorrowMorning } from "#/components/sidebar-inbox.tsx";

import { grouped, groupOf, landingOf, nextSnoozeEnd, waitIsMine, waitWords, rowLine, stateWord } from "./inbox.ts";

const ME = { id: "ada", operator: false };
const OPERATOR = { id: "otto", operator: true };
const NOW = Date.parse("2027-01-02T12:00:00Z");

const s = (over: Partial<SessionSummary>): SessionSummary =>
  ({
    id: "s1",
    project_id: "p1",
    project_name: "checkout",
    title: "Fix the cart",
    owner_id: ME.id,
    owner_name: "Ada Lovelace",
    agent: "codex",
    state: "idle",
    waiting_on: "",
    waiting_reason: "",
    active_at: "2027-01-02T11:00:00Z",
    created_at: "2027-01-02T10:00:00Z",
    last_outcome: "",
    added: 0,
    removed: 0,
    files: 0,
    landing: "",
    done_at: "",
    snoozed_until: "",
    save: "live",
    ...over,
  }) as SessionSummary;

describe("the inbox's groups", () => {
  it("keeps a session whose last turn failed to review, whatever it changed or landed, until it's marked done or a turn goes well", () => {
    // A start that failed at getting the code changed nothing: still to review, never folded in Done.
    expect(groupOf(s({ state: "failed", last_outcome: "failed", files: 0 }), ME, NOW)).toBe("review");
    expect(groupOf(s({ state: "idle", last_outcome: "failed", files: 0, landing: "pushed" }), ME, NOW)).toBe("review");
    // Marked done, it's done; a later turn that went well goes by the usual rule.
    expect(groupOf(s({ state: "failed", last_outcome: "failed", done_at: "2027-01-02T11:30:00Z" }), ME, NOW)).toBe("done");
    expect(groupOf(s({ state: "completed", last_outcome: "completed", files: 0 }), ME, NOW)).toBe("done");
    // Stopped by the person: as before.
    expect(groupOf(s({ state: "stopped", last_outcome: "interrupted", files: 0 }), ME, NOW)).toBe("done");
  });

  it("puts what asks its owner, or needs their login, first", () => {
    expect(groupOf(s({ state: "waiting_on_you", waiting_on: "request" }), ME, NOW)).toBe("waiting");
    expect(groupOf(s({ state: "waiting", waiting_on: "login", waiting_reason: "no_login" }), ME, NOW)).toBe("waiting");
    expect(groupOf(s({ state: "waiting", waiting_on: "git_consent", waiting_reason: "git_consent" }), ME, NOW)).toBe("waiting");
    // Someone else's session that waits on its owner is not waiting on me.
    expect(groupOf(s({ state: "waiting_on_you", waiting_on: "request", owner_id: "bea", owner_name: "Bea" }), ME, NOW)).toBe("running");
    expect(groupOf(s({ state: "waiting", waiting_on: "machine", waiting_reason: "no_machine" }), ME, NOW)).toBe("running");
    expect(groupOf(s({ state: "waiting", waiting_on: "server", waiting_reason: "git_probe" }), ME, NOW)).toBe("running");
    expect(groupOf(s({ state: "waiting", waiting_on: "other", waiting_reason: "a_newer_reason" }), ME, NOW)).toBe("running");
    // A turn whose agent has finished while its checkpoint is saved asks nobody: it stays with the
    // running ones, said in its own words, for its owner too.
    expect(groupOf(s({ state: "waiting", waiting_on: "machine", waiting_reason: "checkpointing" }), ME, NOW)).toBe("running");
    expect(stateWord(s({ state: "waiting", waiting_on: "machine", waiting_reason: "checkpointing" }), ME)).toBe("Finished, saving its checkpoint");
  });

  it("puts a server that keeps no logins on its operator, whoever owns the session", () => {
    const keyless = s({ state: "waiting", waiting_on: "operator", waiting_reason: "no_logins_kept" });
    expect(groupOf(keyless, ME, NOW)).toBe("running");
    expect(groupOf(keyless, OPERATOR, NOW)).toBe("waiting");
    expect(rowLine(keyless, OPERATOR)).toBe("Server keeps no logins · checkout · Ada Lovelace");
  });

  it("says a wait in the reason's words, and another's wait on its owner as theirs", () => {
    expect(rowLine(s({ state: "waiting", waiting_on: "git_consent", waiting_reason: "git_consent" }), ME)).toBe("Asks about your Git login · checkout");
    expect(rowLine(s({ state: "waiting_on_you", waiting_on: "request" }), ME)).toBe("Asks you · checkout");
    expect(stateWord(s({ state: "waiting", waiting_on: "machine", waiting_reason: "node_silent" }), ME)).toBe("Its machine isn't answering");
    expect(stateWord(s({ state: "waiting", waiting_on: "server", waiting_reason: "removal_holds" }), ME)).toBe("Finishing its last clean-up");
    expect(stateWord(s({ state: "waiting", waiting_on: "other", waiting_reason: "a_newer_reason" }), ME)).toBe("Waiting");
    expect(stateWord(s({ state: "waiting", waiting_on: "login", waiting_reason: "no_login", owner_id: "bea", owner_name: "Bea" }), ME)).toBe("Waiting on Bea");
    expect(rowLine(s({ state: "waiting", waiting_on: "login", waiting_reason: "no_login", owner_id: "bea", owner_name: "Bea" }), ME)).toBe("Waiting on Bea · checkout");
    expect(rowLine(s({ state: "waiting", waiting_on: "machine", waiting_reason: "no_machine", owner_id: "bea", owner_name: "Bea" }), ME)).toBe("No machine can take it · checkout · Bea");
  });

  it("puts work whose last save failed before everything, for its owner", () => {
    expect(groupOf(s({ state: "completed", done_at: "2027-01-01T00:00:00Z", save: "not_saved" }), ME, NOW)).toBe("waiting");
    expect(rowLine(s({ save: "not_saved" }), ME)).toContain("Work not saved");
  });

  it("sends a change not landed to review, and the rest to done", () => {
    expect(groupOf(s({ state: "completed", files: 2, added: 10, removed: 1 }), ME, NOW)).toBe("review");
    expect(groupOf(s({ state: "completed", files: 2, landing: "pushed" }), ME, NOW)).toBe("done");
    expect(groupOf(s({ state: "completed", files: 2, landing: "nothing" }), ME, NOW)).toBe("done");
    // A landed session that worked on past it comes back to review, and says so.
    const workedOn = { ...s({ state: "completed", files: 3, added: 5, removed: 0, landing: "pushed" }), since_landing: true };
    expect(groupOf(workedOn, ME, NOW)).toBe("review");
    expect(rowLine(workedOn, ME)).toBe("Changed since landing · checkout · +5 −0");
    const landedOnly = { ...s({ state: "completed", files: 3, landing: "pushed" }), since_landing: false };
    expect(groupOf(landedOnly, ME, NOW)).toBe("done");
    // A landing that did not land leaves the change to review; one under way is running.
    expect(groupOf(s({ state: "completed", files: 2, landing: "partial" }), ME, NOW)).toBe("review");
    expect(rowLine(s({ state: "completed", files: 2, added: 4, removed: 1, landing: "partial" }), ME)).toBe("Partially landed · checkout · +4 −1");
    expect(groupOf(s({ state: "completed", files: 2, landing: "failed" }), ME, NOW)).toBe("review");
    expect(groupOf(s({ state: "completed", files: 2, landing: "refused" }), ME, NOW)).toBe("review");
    expect(groupOf(s({ state: "completed", files: 2, landing: "pushing" }), ME, NOW)).toBe("running");
    // A newer server's state is never taken as landed.
    expect(groupOf(s({ state: "completed", files: 2, landing: "queued_elsewhere" }), ME, NOW)).toBe("review");
    expect(groupOf(s({ state: "completed", files: 0 }), ME, NOW)).toBe("done");
    expect(groupOf(s({ state: "running" }), ME, NOW)).toBe("running");
  });

  it("keeps a mark: done, and snoozed until a time still to come", () => {
    expect(groupOf(s({ state: "completed", files: 3, done_at: "2027-01-02T00:00:00Z" }), ME, NOW)).toBe("done");
    expect(groupOf(s({ state: "completed", files: 3, snoozed_until: "2027-01-03T00:00:00Z" }), ME, NOW)).toBe("snoozed");
    expect(groupOf(s({ state: "completed", files: 3, snoozed_until: "2027-01-01T00:00:00Z" }), ME, NOW)).toBe("review");
  });

  it("filters to mine and by search, and orders by last activity", () => {
    const all = [
      s({ id: "a", state: "running", active_at: "2027-01-02T09:00:00Z" }),
      s({ id: "b", state: "running", active_at: "2027-01-02T11:30:00Z", title: "Speed up search" }),
      s({ id: "c", state: "running", owner_id: "bea", owner_name: "Bea" }),
    ];
    expect(grouped(all, ME, NOW, { mine: false, search: "" }).running.map((x) => x.id)).toEqual(["b", "c", "a"]);
    expect(grouped(all, ME, NOW, { mine: true, search: "" }).running.map((x) => x.id)).toEqual(["b", "a"]);
    expect(grouped(all, ME, NOW, { mine: false, search: "SEARCH" }).running.map((x) => x.id)).toEqual(["b"]);
  });

  it("says each state in a word, and a newer server's as it is", () => {
    expect(stateWord(s({ state: "failed" }), ME)).toBe("Failed");
    expect(stateWord(s({ state: "waiting_on_you", owner_id: "bea", owner_name: "Bea" }), ME)).toBe("Waiting on Bea");
    expect(stateWord(s({ state: "paused_for_review" }), ME)).toBe("Paused for review");
    expect(rowLine(s({ state: "completed", files: 1, added: 3, removed: 2, owner_id: "bea", owner_name: "Bea" }), ME)).toBe("Completed · checkout · +3 −2 · Bea");
  });
});

describe("a landing, by its row's state", () => {
  it("says each state in words, and only pushed and nothing as landed", () => {
    expect(landingOf("")).toBeNull();
    expect(landingOf("pushed")).toEqual({ words: "Landed", landed: true, going: false });
    expect(landingOf("marking")?.going).toBe(true);
    expect(landingOf("failed")?.words).toBe("Landing failed");
    expect(landingOf("a_newer_state")).toEqual({ words: "A newer state", landed: false, going: false });
    expect(rowLine(s({ state: "completed", files: 1, added: 3, removed: 2, landing: "pushed" }), ME)).toBe("Landed · checkout · +3 −2");
  });
});

describe("a wait's words, by its reason", () => {
  it("says each reason in its own short words", () => {
    const codes = ["no_login", "login_refused", "git_consent", "no_logins_kept", "no_machine", "node_silent", "node_drained", "removal_holds", "git_probe"];
    const words = codes.map(waitWords);
    expect(new Set(words).size).toBe(codes.length);
    expect(words).not.toContain("Waiting");
    expect(waitWords("git_consent")).toBe("Asks about your Git login");
  });

  it("is a plain wait for a code this console does not know, or none", () => {
    expect(waitWords("a_newer_reason")).toBe("Waiting");
    expect(waitWords("")).toBe("Waiting");
    expect(waitWords("toString")).toBe("Waiting");
  });
});

describe("whose a wait is, by who must act", () => {
  it("is the owner's for a request, a login and the Git-login question", () => {
    for (const w of ["request", "login", "git_consent"]) {
      expect(waitIsMine(w, true, false)).toBe(true);
      expect(waitIsMine(w, false, true)).toBe(false);
    }
  });

  it("is the operator's for a server without its key, whoever owns the session", () => {
    expect(waitIsMine("operator", false, true)).toBe(true);
    expect(waitIsMine("operator", true, false)).toBe(false);
  });

  it("is no one's for a machine, the server, or a word this console does not know", () => {
    for (const w of ["machine", "server", "other", "", "a_newer_word"]) expect(waitIsMine(w, true, true)).toBe(false);
  });
});

describe("a snooze", () => {
  it("comes back at 9:00 tomorrow in the browser's own time", () => {
    const now = new Date(2027, 0, 2, 23, 30);
    const back = new Date(tomorrowMorning(now));
    expect([back.getFullYear(), back.getMonth(), back.getDate(), back.getHours(), back.getMinutes()]).toEqual([2027, 0, 3, 9, 0]);
  });

  it("says when the soonest one still to come ends, so the list is drawn again then", () => {
    const sessions = [
      s({ id: "a", snoozed_until: "2027-01-03T09:00:00Z" }),
      s({ id: "b", snoozed_until: "2027-01-02T18:00:00Z" }),
      s({ id: "c", snoozed_until: "2027-01-01T09:00:00Z" }),
      s({ id: "d", snoozed_until: "2027-01-02T13:00:00Z", done_at: "2027-01-02T11:00:00Z" }),
    ];
    expect(nextSnoozeEnd(sessions, NOW)).toBe(Date.parse("2027-01-02T18:00:00Z"));
    expect(nextSnoozeEnd([s({})], NOW)).toBeNull();
  });
});
