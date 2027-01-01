import { describe, expect, it } from "vitest";

import { addressRefusal, busyWords, type DeletionSession, deletedWords, deleteWords, deletionRefusal, goesWith, listed, lostWords, moreWords, othersWords, renameRefusal } from "./project-actions.ts";

const session = (n: number, unlanded = false): DeletionSession => ({ session: `s${n}`, label: `“Session ${n}” (0000000${n})`, lost: `its conversation and its ${n} turns. Branches already landed or exported to the project's repository are yours and stay.`, unlanded });

describe("a project's deletion", () => {
  it("lists the sessions with changes never pushed first, then the rest as the server orders them, at most eight", () => {
    const each = [session(1), session(2, true), session(3), session(4, true)];
    expect(listed(each).shown.map((e) => e.session)).toEqual(["s2", "s4", "s1", "s3"]);
    expect(listed(each).more).toBe(0);
    const forty = Array.from({ length: 40 }, (_, i) => session(i, i === 30));
    const l = listed(forty);
    expect(l.shown).toHaveLength(8);
    expect(l.shown[0]?.session).toBe("s30");
    expect(l.more).toBe(32);
    expect(moreWords(l.hidden)).toBe("And 32 more.");
    // Those never pushed come first, so the hidden have some only when more than eight do.
    const many = Array.from({ length: 12 }, (_, i) => session(i, i < 11));
    expect(moreWords(listed(many).hidden)).toBe("And 4 more, 3 with changes never pushed.");
  });

  it("says why it can't be deleted now about the session it names, in the console's words, leaving the command to the CLI", () => {
    const each = [session(1), session(2)];
    const b = busyWords("“Session 2” (00000002): a turn of it is running: stop it first (mend stop)", each);
    expect(b.session?.session).toBe("s2");
    expect(b.why).toBe("a turn of it is running. Stop it from its page, then check again.");
    expect(busyWords("something else (mend x)", each)).toEqual({ session: null, why: "Something else." });
  });

  it("says each session's words once, without the sentence said for all of them", () => {
    expect(lostWords(session(3))).toBe("Its conversation and its 3 turns.");
  });

  it("says what goes, what the button deletes, and where the person lands", () => {
    expect(goesWith(0)).toBe("It goes with its variables and secrets. It has no sessions.");
    expect(goesWith(1)).toBe("It goes with its variables and secrets, and its 1 session: its conversation, changes and saves, for everyone in it.");
    expect(othersWords("Bea Example (bea)", 1)).toBe("Bea Example (bea) has 1 session in it. It goes too.");
    expect(othersWords("Bea Example (bea)", 2)).toBe("Bea Example (bea) has 2 sessions in it. They go too.");
    expect(goesWith(3)).toBe("It goes with its variables and secrets, and its 3 sessions: their conversations, changes and saves, for everyone in them.");
    expect(deleteWords("checkout", 1)).toBe("Delete checkout and 1 session");
    expect(deleteWords("checkout", 0)).toBe("Delete checkout");
    expect(deletedWords("checkout", 3)).toBe("Deleted checkout and its 3 sessions.");
    expect(deletedWords("checkout", 0)).toBe("Deleted checkout.");
  });

  it("says the server's refusals in its words, and reads again when it changed", () => {
    const f = (code: string, message: string, status = 409) => deletionRefusal({ kind: "refused", status, code, message, retryAfter: null });
    expect(f("changed", "…").changed).toBe(true);
    expect(f("busy", "a turn of it is running: stop it first (mend stop)").detail).toBe("A turn of it is running: stop it first (mend stop).");
    expect(f("forbidden", "…", 403).title).toBe("Only the project's creator, or an owner of the organization, deletes it.");
  });
});

describe("a rename and a new address", () => {
  it("says the server's refusals, and offers a Git login where one would let the address be read", () => {
    expect(renameRefusal({ kind: "refused", status: 400, code: "invalid", message: "a name is at most 80 characters", retryAfter: null }).detail).toBe("A name is at most 80 characters.");
    const a = (code: string) => addressRefusal({ kind: "refused", status: 409, code, message: "nothing was changed", retryAfter: null }, "https://git.acme.test/acme/app.git");
    expect(a("not_readable").detail).toBe("Mend can't read https://git.acme.test/acme/app.git with your Git login for that host, or without one. Connect one that reads it, or check the address. Nothing was changed.");
    // A sentence of the server's that begins with the address stays as the person typed it.
    expect(addressRefusal({ kind: "refused", status: 409, code: "no_shared_history", message: "https://git.acme.test/acme/app.git shares no history with this project's sessions: nothing was changed", retryAfter: null }).detail).toBe("https://git.acme.test/acme/app.git shares no history with this project's sessions: nothing was changed.");
    expect(a("not_readable").login).toBe(true);
    expect(a("too_large").login).toBe(true);
    expect(a("no_shared_history").login).toBe(false);
    expect(a("no_shared_history").title).toBe("The address is as it was.");
  });
});
