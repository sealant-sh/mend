import { describe, expect, it } from "vitest";

import { consentWords } from "#/components/git-consent.tsx";
import { safeUrl } from "#/components/rich-text.tsx";
import { answerWords, requestOutcome } from "#/components/request-card.tsx";

import { busy, type Conversation, EMPTY, fold, modelWords, namesModel, openRequest, prepend, type SessionEvent } from "./conversation.ts";
import { markdownBlocks } from "./markdown-blocks.ts";

const all = (events: ReadonlyArray<SessionEvent>): Conversation => events.reduce(fold, EMPTY);

let seq = 0;
const ev = <E extends SessionEvent>(kind: E["kind"], data: E["data"]): SessionEvent => ({ seq: ++seq, kind, data }) as SessionEvent;

describe("a conversation folded from its record", () => {
  it("keeps a turn's text runs and items in the order they came, and an item's latest word", () => {
    seq = 0;
    const c = all([
      ev("turn.queued", { turn_id: "t1", ordinal: 1, prompt: "Fix the cart" }),
      ev("turn.running", { turn_id: "t1" }),
      ev("turn.text", { turn_id: "t1", text: "Looking at " }),
      ev("turn.text", { turn_id: "t1", text: "the cart." }),
      ev("turn.item", { turn_id: "t1", item: { id: "i1", kind: "command", status: "started", title: "npm test" } }),
      ev("turn.text", { turn_id: "t1", text: "Tests ran." }),
      ev("turn.item", { turn_id: "t1", item: { id: "i1", kind: "command", status: "finished", title: "npm test", text: "1 passed", failed: false } }),
      ev("turn.settled", { turn_id: "t1", outcome: "completed" }),
    ]);
    const t = c.turns.get("t1");
    expect(t?.parts).toEqual([
      { kind: "text", text: "Looking at the cart." },
      { kind: "item", id: "i1" },
      { kind: "text", text: "Tests ran." },
    ]);
    expect(t?.items.get("i1")).toMatchObject({ done: true, text: "1 passed" });
    expect(t?.phase).toBe("settled");
    expect(t?.outcome).toBe("completed");
    expect(busy(c)).toBe(false);
    expect(c.lastSeq).toBe(8);
  });

  it("skips an event it has folded already, so a stream that follows on changes nothing twice", () => {
    seq = 0;
    const text = ev("turn.text", { turn_id: "t1", text: "once" });
    const c = all([ev("turn.queued", { turn_id: "t1", ordinal: 1, prompt: "p" }), text]);
    expect(fold(c, text)).toBe(c);
  });

  it("holds a request until it is answered or closed, and says which one is open", () => {
    seq = 0;
    const asked = all([
      ev("turn.queued", { turn_id: "t1", ordinal: 1, prompt: "p" }),
      ev("turn.running", { turn_id: "t1" }),
      ev("turn.request", { turn_id: "t1", request: { id: "r1", ask: "approval", kind: "command", title: "rm -rf build", reason: "to clean" } }),
    ]);
    expect(openRequest(asked)?.request.title).toBe("rm -rf build");
    const answered = fold(asked, ev("turn.answer", { turn_id: "t1", request_id: "r1", decision: "accept", by: "owner" }));
    expect(openRequest(answered)).toBeNull();
    expect(answered.turns.get("t1")?.requests.get("r1")?.answer?.decision).toBe("accept");
    const closed = fold(asked, ev("turn.request_closed", { turn_id: "t1", request_id: "r1", reason: "the turn ended" }));
    expect(openRequest(closed)).toBeNull();
  });

  it("says what the session waits for until its turn runs, in the server's words", () => {
    seq = 0;
    const waiting = all([
      ev("turn.queued", { turn_id: "t1", ordinal: 1, prompt: "p" }),
      ev("session.waiting", { turn_id: "t1", reason: "the prompt waits for a machine to connect" }),
    ]);
    expect(waiting.waiting).toEqual({ words: "The prompt waits for a machine to connect.", turn: "t1" });
    expect(busy(waiting)).toBe(true);
    expect(fold(waiting, ev("turn.running", { turn_id: "t1" })).waiting).toBeNull();
  });

  it("keeps the step a turn's start is in, in the server's words, until the agent says anything", () => {
    seq = 0;
    const starting = all([
      ev("turn.queued", { turn_id: "t1", ordinal: 1, prompt: "p" }),
      ev("turn.running", { turn_id: "t1" }),
      ev("turn.step", { turn_id: "t1", step: "workspace", words: "Preparing the workspace" }),
      ev("turn.step", { turn_id: "t1", step: "code", words: "Getting the code: web, 2 of 3", name: "web", at: 2, of: 3 }),
    ]);
    expect(starting.turns.get("t1")?.step).toBe("Getting the code: web, 2 of 3");
    // A step of a kind this console does not know is shown in its words all the same.
    const newer = fold(starting, ev("turn.step", { turn_id: "t1", step: "warming", words: "Warming the caches" }));
    expect(newer.turns.get("t1")?.step).toBe("Warming the caches");
    // Once the agent said something, a late step shows nothing new.
    const said = fold(fold(newer, ev("turn.text", { turn_id: "t1", text: "Hello" })), ev("turn.step", { turn_id: "t1", step: "agent", words: "Starting the agent" }));
    expect(said.turns.get("t1")?.step).toBe("Warming the caches");
    expect(said.turns.get("t1")?.parts.length).toBe(1);
  });

  it("keeps the start's last step through what the agent says it runs on, until its first words", () => {
    seq = 0;
    const c = all([
      ev("turn.queued", { turn_id: "t1", ordinal: 1, prompt: "p" }),
      ev("turn.running", { turn_id: "t1" }),
      ev("turn.step", { turn_id: "t1", step: "agent", words: "Starting the agent" }),
      ev("turn.step", { turn_id: "t1", step: "working", words: "The agent is working" }),
      ev("turn.model", { turn_id: "t1", model: "", effort: "", ran_model: "gpt-5", ran_effort: "high" }),
    ]);
    expect(c.turns.get("t1")?.step).toBe("The agent is working");
    expect(c.turns.get("t1")?.parts.length).toBe(0);
  });

  it("puts what happened to the session between turns, in order, with a warning where it needs one", () => {
    seq = 0;
    const c = all([
      ev("turn.queued", { turn_id: "t1", ordinal: 1, prompt: "p" }),
      ev("turn.settled", { turn_id: "t1", outcome: "completed" }),
      ev("checkpoint.made", { n: 1, commit: "abc" }),
      ev("landing.ended", { landing: "l1", branch: "mend/fix", state: "failed", reason: "the push was refused" }),
      ev("save.settled", { ask: 1, state: "not_saved", reason: "its machine did not answer" }),
    ]);
    // A checkpoint is routine, and stays out; a landing that failed and work not saved are said.
    expect(c.entries.map((e) => (e.kind === "turn" ? `turn ${e.id}` : `${e.note.tone}: ${e.note.words}`))).toEqual([
      "turn t1",
      "warning: The push was refused.",
      "warning: Its machine did not answer.",
    ]);
  });

  it("says what the network policy refused in the server's words, and an agent's own call quietly", () => {
    seq = 0;
    const c = all([
      ev("network.refused", { host: "pypi.org", code: "not_listed", count: 3, words: "pypi.org is not on this project's network policy. An owner can allow it.", command: "mend project network web allow pypi.org" }),
      ev("network.refused", { host: "api.anthropic.com", code: "not_listed", count: 1, agent_own: "claude", words: "Claude Code itself calls api.anthropic.com, for its own use" }),
    ]);
    expect(c.entries.map((e) => (e.kind === "note" ? `${e.note.tone}: ${e.note.words}` : e.id))).toEqual([
      "warning: pypi.org is not on this project's network policy. An owner can allow it.",
      "plain: Claude Code itself calls api.anthropic.com, for its own use.",
    ]);
    // The command comes apart from the words, to copy whole; none where there is none.
    expect(c.entries.map((e) => (e.kind === "note" ? e.note.command : ""))).toEqual(["mend project network web allow pypi.org", ""]);
  });

  it("says when a change of the project's variables and secrets applies", () => {
    seq = 0;
    const c = all([ev("project.env_changed", { revision: 2, name: "PORT", change: "added", words: "the project's variables and secrets changed: this applies from your next message" })]);
    expect(c.entries.map((e) => (e.kind === "note" ? `${e.note.tone}: ${e.note.words}` : e.id))).toEqual(["plain: The project's variables and secrets changed: this applies from your next message."]);
  });

  it("leaves routine saves and checkpoints out, and says a move only when the machine is another, by its name", () => {
    seq = 0;
    const a = "0b1e2f3a-4c5d-4e6f-8a9b-0c1d2e3f4a5b";
    const b = "3f2a9c1e-7b4d-4e8a-9c2f-1a2b3c4d5e6f";
    const c = all([
      ev("workspace.placed", { node: a, machine: "first", workspace: "w", inc: 1 }),
      ev("save.settled", { ask: 1, state: "saved" }),
      ev("checkpoint.made", { n: 2, commit: "b" }),
      // Made again on the same machine: `inc` 2 there, and no move.
      ev("workspace.placed", { node: a, machine: "first", workspace: "w", inc: 2 }),
      ev("landing.started", { landing: "l", branch: "mend/x" }),
      // The first workspace on another machine: `inc` 1 there, and a move, said by its name.
      ev("workspace.placed", { node: b, machine: "second", workspace: "w", inc: 1 }),
      ev("landing.ended", { landing: "l", branch: "mend/x", state: "pushed" }),
      // An event written before machines had names in it: a move, and never the id.
      ev("workspace.placed", { node: a, workspace: "w", inc: 3 }),
    ]);
    expect(c.entries.map((e) => (e.kind === "note" ? e.note.words : e.id))).toEqual(["It moved to another machine, second.", "Landed on mend/x.", "It moved to another machine."]);
  });

  it("says what became of a pull request on GitHub, with a warning when it was not made", () => {
    seq = 0;
    const pr = { pull_request: "p", head: "mend/first", base: "main" };
    const c = all([
      ev("pull_request.changed", { ...pr, state: "open", number: 12, url: "https://github.com/o/r/pull/12" }),
      ev("pull_request.changed", { ...pr, state: "merging", number: 12 }),
      ev("pull_request.changed", { ...pr, state: "merged", number: 12 }),
      ev("pull_request.changed", { ...pr, state: "closed", number: 13 }),
      ev("pull_request.changed", { ...pr, state: "refused", number: 0, reason: "the branch has no commits that main does not have" }),
      ev("pull_request.changed", { ...pr, state: "failed", reason: "it could not be made in an hour of trying; the last try: GitHub did not answer in time" }),
    ]);
    expect(c.entries.map((e) => (e.kind === "note" ? `${e.note.tone}: ${e.note.words}` : e.id))).toEqual([
      "plain: Pull request #12 is open: mend/first into main.",
      "plain: Merging pull request #12.",
      "plain: Pull request #12 was merged.",
      "plain: Pull request #13 was closed without merging.",
      "warning: The branch has no commits that main does not have.",
      "warning: It could not be made in an hour of trying; the last try: GitHub did not answer in time.",
    ]);
  });

  it("says how an export ended, and nothing while it is on its way", () => {
    seq = 0;
    const x = { workspace: "s-1", node: "3f2a9c1e-7b4d-4e8a-9c2f-1a2b3c4d5e6f", machine: "second", branch: "mend/export/abcd1234-1" };
    const c = all([
      ev("export.changed", { ...x, state: "asked" }),
      ev("export.changed", { ...x, state: "uploaded", commit: "c0ffee0" }),
      ev("export.changed", { ...x, state: "exported", commit: "c0ffee0" }),
      ev("export.changed", { ...x, state: "partial", reason: "api exported; web failed" }),
      ev("export.changed", { ...x, state: "failed", reason: "its machine sent nothing for 30 minutes" }),
    ]);
    expect(c.entries.map((e) => (e.kind === "note" ? `${e.note.tone}: ${e.note.words}` : e.id))).toEqual([
      "plain: The work left on second was exported as the branch mend/export/abcd1234-1.",
      "warning: Part of the work left on second was exported as the branch mend/export/abcd1234-1. Api exported; web failed.",
      "warning: Its machine sent nothing for 30 minutes.",
    ]);
    expect(c.savesSeq).toBe(5);
    // Never the machine's id: with no name, or from an older event, it is "another machine".
    const unnamed = all([ev("export.changed", { workspace: "s-1", node: "3f2a9c1e-7b4d-4e8a-9c2f-1a2b3c4d5e6f", state: "exported", branch: "mend/export/x" })]);
    expect(unnamed.entries.map((e) => (e.kind === "note" ? e.note.words : e.id))).toEqual(["The work left on another machine was exported as the branch mend/export/x."]);
  });
});

describe("what became of a request, in words", () => {
  const open = { id: "r1", ask: "approval", kind: "command", title: "rm -rf build", reason: "", questions: [], deadline: "", publish: null, answer: null, delivered: null, closed: null };

  it("says how the owner answered, or that nobody did in time, or that it was withdrawn", () => {
    expect(requestOutcome(open)).toBeNull();
    expect(requestOutcome({ ...open, answer: { turn_id: "t", request_id: "r1", decision: "accept_for_session", by: "owner" } })).toBe("Approved for the rest of the session.");
    expect(requestOutcome({ ...open, answer: { turn_id: "t", request_id: "r1", decision: "decline", by: "owner" } })).toBe("Denied.");
    expect(requestOutcome({ ...open, answer: { turn_id: "t", request_id: "r1", by: "server", reason: "the deadline passed, so it was declined" } })).toBe("Nobody answered in time: the deadline passed, so it was declined");
    expect(requestOutcome({ ...open, answer: { turn_id: "t", request_id: "r1", answers: [{ question: "q", answer: "a" }], by: "owner" } })).toBe("Answered.");
    expect(requestOutcome({ ...open, closed: "" })).toBe("The request was withdrawn.");
  });

  it("says nothing ran only when the server refused the answer, and doesn't know when no answer came", () => {
    const lost = answerWords({ kind: "unreachable" }, true);
    expect(lost.title).toBe("Mend doesn't know whether your answer arrived.");
    expect(lost.detail).not.toContain("Nothing ran");
    const refused = answerWords({ kind: "refused", status: 500, code: "internal", message: "the server failed", retryAfter: null }, true);
    expect(refused.title).toBe("Your answer wasn't sent.");
    expect(refused.detail).toContain("Nothing ran.");
  });

  it("says a server that keeps no logins can't use a Git login, and never to wait", () => {
    const words = consentWords({ kind: "refused", status: 503, code: "no_logins", message: "this server keeps no logins", retryAfter: null });
    expect(words.title).toBe("This server keeps no logins.");
    expect(words.detail).not.toContain("Try again");
  });
});

describe("what the agent wrote, drawn as Markdown", () => {
  it("cuts a reply into blocks at blank lines outside code fences, and joined again they are the reply", () => {
    const text = "First paragraph.\n\n```ts\nconst a = 1;\n\nconst b = 2;\n```\n\n- one\n- two";
    const blocks = markdownBlocks(text);
    expect(blocks.join("")).toBe(text);
    expect(blocks).toHaveLength(3);
    expect(blocks[1]).toContain("const b = 2;");
  });

  it("keeps a list item's second paragraph and fence in the item, and a loose list one list", () => {
    const text = "Steps:\n\n1. Find the bug.\n\n    It was in the tax.\n\n    ```ts\n    const net = sum - discount;\n    ```\n\n2. Fix it.\n\nDone.";
    const blocks = markdownBlocks(text);
    expect(blocks.join("")).toBe(text);
    expect(blocks).toEqual(["Steps:\n\n", "1. Find the bug.\n\n    It was in the tax.\n\n    ```ts\n    const net = sum - discount;\n    ```\n\n2. Fix it.\n\n", "Done."]);
  });

  it("keeps a link's address only for http, https and mailto", () => {
    expect(safeUrl("https://example.com/a?b=1")).toBe("https://example.com/a?b=1");
    expect(safeUrl("mailto:ada@example.com")).toBe("mailto:ada@example.com");
    expect(safeUrl("javascript:alert(1)")).toBe("");
    expect(safeUrl("data:text/html,hi")).toBe("");
    expect(safeUrl("/relative")).toBe("");
  });
});

describe("a record read a page at a time", () => {
  // Turn 2 is queued while turn 1 runs: turn 1's text and end come after turn 2's first event.
  const record = (): SessionEvent[] => {
    seq = 0;
    return [
      ev("turn.queued", { turn_id: "t1", ordinal: 1, prompt: "first" }),
      ev("turn.running", { turn_id: "t1" }),
      ev("turn.text", { turn_id: "t1", text: "Working on " }),
      ev("turn.queued", { turn_id: "t2", ordinal: 2, prompt: "second" }),
      ev("turn.text", { turn_id: "t1", text: "the first." }),
      ev("turn.item", { turn_id: "t1", item: { id: "i1", kind: "command", status: "finished", title: "npm test" } }),
      ev("turn.settled", { turn_id: "t1", outcome: "completed" }),
      ev("turn.running", { turn_id: "t2" }),
      ev("turn.text", { turn_id: "t2", text: "On the second." }),
    ];
  };

  it("is the same conversation whole, or split at a later turn's first event and put together", () => {
    const events = record();
    const whole = events.reduce(fold, EMPTY);
    const at = 4; // turn 2's first event
    const older = events.filter((e) => e.seq < at).reduce(fold, EMPTY);
    const newer = events.filter((e) => e.seq >= at).reduce(fold, { ...EMPTY, lastSeq: at - 1 });
    // The newer page met turn 1's end without turn 1: kept for later, not lost.
    expect(newer.orphans.map((e) => e.seq)).toEqual([5, 6, 7]);
    const joined = prepend(older, newer);
    expect(joined.entries).toEqual(whole.entries);
    expect([...joined.turns.entries()]).toEqual([...whole.turns.entries()]);
    expect(joined.orphans).toEqual([]);
    expect(joined.lastSeq).toBe(whole.lastSeq);
  });

  it("says a move across a page's edge once, where it fell, wherever the record is cut", () => {
    seq = 0;
    const events = [
      ev("workspace.placed", { node: "n-a", workspace: "w", inc: 1 }),
      ev("turn.queued", { turn_id: "t1", ordinal: 1, prompt: "first" }),
      ev("turn.running", { turn_id: "t1" }),
      ev("workspace.placed", { node: "n-a", workspace: "w", inc: 2 }),
      ev("turn.settled", { turn_id: "t1", outcome: "completed" }),
      ev("turn.queued", { turn_id: "t2", ordinal: 2, prompt: "second" }),
      ev("workspace.placed", { node: "n-b", machine: "second", workspace: "w", inc: 1 }),
      ev("turn.running", { turn_id: "t2" }),
      ev("landing.ended", { landing: "l", branch: "mend/x", state: "pushed" }),
    ];
    const whole = events.reduce(fold, EMPTY);
    expect(whole.entries.map((e) => (e.kind === "note" ? e.note.words : e.id))).toEqual(["t1", "t2", "It moved to another machine, second.", "Landed on mend/x."]);
    for (let at = 2; at <= events.length; at += 1) {
      const older = events.filter((e) => e.seq < at).reduce(fold, EMPTY);
      const newer = events.filter((e) => e.seq >= at).reduce(fold, { ...EMPTY, lastSeq: at - 1 });
      const joined = prepend(older, newer);
      expect(joined.entries, `cut at ${at}`).toEqual(whole.entries);
      expect(joined.node).toBe("n-b");
    }
  });

  it("keeps the number of the last landing's or pull request's event, across pages too", () => {
    seq = 0;
    const events = [
      ev("landing.started", { landing: "l", branch: "mend/x" }),
      ev("turn.queued", { turn_id: "t1", ordinal: 1, prompt: "first" }),
      ev("landing.ended", { landing: "l", branch: "mend/x", state: "pushed" }),
      ev("pull_request.changed", { pull_request: "p", state: "open", head: "mend/x", base: "main", number: 7, url: "https://github.com/acme/checkout/pull/7" }),
      ev("turn.running", { turn_id: "t1" }),
    ];
    expect(events.reduce(fold, EMPTY).landingSeq).toBe(4);
    expect(events.slice(0, 2).reduce(fold, EMPTY).landingSeq).toBe(1);
    const older = events.filter((e) => e.seq < 3).reduce(fold, EMPTY);
    const newer = events.filter((e) => e.seq >= 3).reduce(fold, { ...EMPTY, lastSeq: 2 });
    expect(prepend(older, newer).landingSeq).toBe(4);
  });

  it("keeps a turn's events until its page arrives, through two pages", () => {
    const events = record();
    const whole = events.reduce(fold, EMPTY);
    const first = events.filter((e) => e.seq < 2).reduce(fold, EMPTY);
    const middle = events.filter((e) => e.seq >= 2 && e.seq < 4).reduce(fold, { ...EMPTY, lastSeq: 1 });
    const last = events.filter((e) => e.seq >= 4).reduce(fold, { ...EMPTY, lastSeq: 3 });
    const joined = prepend(first, prepend(middle, last));
    expect(joined.entries).toEqual(whole.entries);
    expect([...joined.turns.entries()]).toEqual([...whole.turns.entries()]);
  });
});

describe("a merge request on GitLab", () => {
  it("is called a merge request, numbered as GitLab numbers it", () => {
    seq = 0;
    const c = [ev("pull_request.changed", { pull_request: "p", forge: "gitlab", state: "open", head: "mend/x", base: "main", number: 12, url: "https://gitlab.com/o/r/-/merge_requests/12" })].reduce(fold, EMPTY);
    expect(c.entries.map((e) => (e.kind === "note" ? e.note.words : ""))).toEqual(["Merge request !12 is open: mend/x into main."]);
  });
});

describe("what a turn ran on", () => {
  const t = (model: string, effort: string, ranModel: string, ranEffort: string) => ({ model, effort, ranModel, ranEffort });
  it("says it on the first turn, and then only when it changes", () => {
    expect(modelWords(t("", "", "", ""))).toBe("");
    expect(modelWords(t("sonnet", "high", "", ""))).toBe("");
    const first = t("", "", "gpt-5.4", "medium");
    expect(modelWords(first)).toBe("Ran on gpt-5.4, medium effort.");
    // The same again: nothing under every turn.
    expect(modelWords(t("", "", "gpt-5.4", "medium"), first)).toBe("");
    expect(modelWords(t("", "high", "gpt-5.4", "high"), first)).toBe("Ran on gpt-5.4, high effort.");
    // Claude doesn't say its effort where nothing was set: the chosen one stands in.
    expect(modelWords(t("claude-opus-5-6", "low", "claude-opus-5-6", ""))).toBe("Ran on claude-opus-5-6, low effort.");
  });
  it("says what was asked for only when that isn't what ran: never for an alias the agent resolved", () => {
    expect(modelWords(t("sonnet", "", "claude-sonnet-5-6", ""))).toBe("Ran on claude-sonnet-5-6.");
    expect(modelWords(t("sonnet[1m]", "", "claude-sonnet-5-6[1m]", ""))).toBe("Ran on claude-sonnet-5-6[1m].");
    expect(modelWords(t("default", "", "claude-opus-5-6", ""))).toBe("Ran on claude-opus-5-6.");
    expect(modelWords(t("gpt-5.4", "high", "gpt-5.4-safe", "high"))).toBe("Ran on gpt-5.4-safe, high effort. Asked for gpt-5.4.");
    expect(modelWords(t("gpt-5.4", "high", "gpt-5.4", "medium"))).toBe("Ran on gpt-5.4, medium effort. Asked for high effort.");
    // A reroute says so even when the turn before ran the same.
    const before = t("gpt-5.4", "", "gpt-5.4-safe", "");
    expect(modelWords(t("gpt-5.4", "", "gpt-5.4-safe", ""), before)).toBe("Ran on gpt-5.4-safe. Asked for gpt-5.4.");
    expect(namesModel("opus", "claude-opus-5-6") && !namesModel("gpt-5.4", "gpt-5.4-safe") && !namesModel("haiku", "claude-opus-5-6")).toBe(true);
  });
});
