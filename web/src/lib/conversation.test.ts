import { describe, expect, it } from "vitest";

import { consentWords } from "#/components/git-consent.tsx";
import { safeUrl } from "#/components/rich-text.tsx";
import { answerWords, requestOutcome } from "#/components/request-card.tsx";

import { busy, type Conversation, EMPTY, fold, openRequest, type SessionEvent } from "./conversation.ts";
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

  it("leaves routine saves and checkpoints out, and says a move only when the machine is another", () => {
    seq = 0;
    const c = all([
      ev("workspace.placed", { node: "n-a", workspace: "w", inc: 1 }),
      ev("save.settled", { ask: 1, state: "saved" }),
      ev("checkpoint.made", { n: 2, commit: "b" }),
      // Made again on the same machine: `inc` 2 there, and no move.
      ev("workspace.placed", { node: "n-a", workspace: "w", inc: 2 }),
      ev("landing.started", { landing: "l", branch: "mend/x" }),
      // The first workspace on another machine: `inc` 1 there, and a move.
      ev("workspace.placed", { node: "n-b", workspace: "w", inc: 1 }),
      ev("landing.ended", { landing: "l", branch: "mend/x", state: "pushed" }),
    ]);
    expect(c.entries.map((e) => (e.kind === "note" ? e.note.words : e.id))).toEqual(["It moved to another machine, n-b.", "Landed on mend/x."]);
  });

  it("says what became of a pull request on GitHub, with a warning when it was not made", () => {
    seq = 0;
    const pr = { pull_request: "p", head: "mend/first", base: "main" };
    const c = all([
      ev("pull_request.changed", { ...pr, state: "open", number: 12, url: "https://github.com/o/r/pull/12" }),
      ev("pull_request.changed", { ...pr, state: "merged", number: 12 }),
      ev("pull_request.changed", { ...pr, state: "closed", number: 13 }),
      ev("pull_request.changed", { ...pr, state: "refused", number: 0, reason: "the branch has no commits that main does not have" }),
      ev("pull_request.changed", { ...pr, state: "failed", reason: "it could not be made in an hour of trying; the last try: GitHub did not answer in time" }),
    ]);
    expect(c.entries.map((e) => (e.kind === "note" ? `${e.note.tone}: ${e.note.words}` : e.id))).toEqual([
      "plain: Pull request #12 is open: mend/first into main.",
      "plain: Pull request #12 was merged.",
      "plain: Pull request #13 was closed without merging.",
      "warning: The branch has no commits that main does not have.",
      "warning: It could not be made in an hour of trying; the last try: GitHub did not answer in time.",
    ]);
  });
});

describe("what became of a request, in words", () => {
  const open = { id: "r1", ask: "approval", kind: "command", title: "rm -rf build", reason: "", questions: [], deadline: "", answer: null, delivered: null, closed: null };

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
