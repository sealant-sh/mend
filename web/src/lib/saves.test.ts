import { describe, expect, it } from "vitest";

import type { Failure } from "#/api/client.ts";
import type { Saves } from "#/api/generated.ts";

import { anyExporting, bytes, chainName, discardRefusal, earlierWords, exportPartGoing, exportPartState, exportRefusal, exportWords, headline, idleWords, keptBehind, leftBehind, discardableOf, machineOf, placeOf, recoverRefusal, secsAgo, type Stale, tellAgent, withoutWords } from "./saves.ts";

const saves = (over: Partial<Saves> = {}): Saves => ({ state: "live", label: "saving as it goes", ...over });

const stale = (over: Partial<Stale> = {}): Stale => ({ workspace: "s-1a2b3c4d", label: "not saved · another workspace took over · workspace kept", unsaved: 3, since_secs: 600, can: ["export"], ...over });

describe("whether the work is safe, in a sentence", () => {
  it("says when it was saved while all is well", () => {
    expect(headline(saves({ last_secs: 120 }))).toEqual({ words: "Saved 2 minutes ago. It saves as it goes.", safe: true });
    expect(headline(saves({ last_secs: -1 })).safe).toBe(true);
    expect(headline(saves({ state: "saved", last_secs: 30 })).words).toBe("All its work is saved: the final save was just now.");
  });

  it("says what isn't saved, and why, when the server reads a trouble", () => {
    expect(headline(saves({ why: "the store doesn't answer", last_secs: 14 * 60 }))).toEqual({ words: "The last 14 minutes aren't saved yet: the store doesn't answer.", safe: false });
    expect(headline(saves({ why: "the store doesn't answer.", last_secs: 50 })).words).toBe("The last minute isn't saved yet: the store doesn't answer.");
    expect(headline(saves({ state: "not_saved", why: "no answer from the workspace" }))).toEqual({ words: "Its work isn't all saved: no answer from the workspace. The workspace is kept until it is.", safe: false });
  });

  it("never names the server's parts", () => {
    for (const s of [saves({ last_secs: 5 }), saves({ why: "x", last_secs: 900 }), saves({ state: "not_saved", why: "y" }), saves({ state: "saving" })]) {
      expect(headline(s).words).not.toMatch(/chain|capture|bulk|stale|ledger/i);
    }
  });
});

describe("the parts of the saves, and their size", () => {
  it("names each part for what it holds", () => {
    expect(chainName("repo")).toBe("The code");
    expect(chainName("repo", ["https://github.com/acme/api.git"])).toBe("The code");
    expect(chainName("repo", ["https://github.com/acme/api.git", "https://github.com/acme/web.git", "https://github.com/acme/docs.git"])).toBe("The code (api and 2 more)");
    expect(chainName("home")).toBe("The agent's home");
    expect(chainName("bulk-linux-x86_64")).toBe("Dependencies and build files");
  });

  it("says bytes in a person's units, and an age in words", () => {
    expect(bytes(512)).toBe("512 bytes");
    expect(bytes(1536)).toBe("1.5 KiB");
    expect(bytes(300 * 1024 * 1024)).toBe("300 MiB");
    expect(secsAgo(10)).toBe("just now");
    expect(secsAgo(3 * 3600)).toBe("3 hours ago");
  });

  it("says what the idle stop does in full: nothing is lost, and the next prompt goes on", () => {
    const w = idleWords("2027-01-01T18:00:00Z");
    expect(w).toContain("it stops on its own at");
    expect(w).toContain("Nothing is lost");
    expect(w).toContain("the next prompt goes on from where it stopped");
  });
});

describe("work left on another machine, and its export", () => {
  it("finds the machine from the session's workspaces, by its name and never its id", () => {
    const s = saves({ workspaces: [{ node: "0b5c3f4e-1d2a-4c6b-9e8f-7a1b2c3d4e5f", machine: "mac-mini", workspace: "s-1a2b3c4d", inc: 1, label: "kept", words: "kept" }, { node: "9f8e7d6c-5b4a-4321-8fed-cba987654321", workspace: "s-5e6f", inc: 1, label: "kept", words: "kept" }] });
    expect(machineOf(s, stale({ node: "0b5c3f4e-1d2a-4c6b-9e8f-7a1b2c3d4e5f", workspace: "s-1a2b3c4d" }))).toBe("mac-mini");
    expect(machineOf(s, stale({ node: "9f8e7d6c-5b4a-4321-8fed-cba987654321", workspace: "s-5e6f" }))).toBeNull();
    expect(machineOf(s, stale({ workspace: "other" }))).toBeNull();
    // The stale record's own name comes first.
    expect(machineOf(s, stale({ workspace: "s-5e6f", machine: "big-box" }))).toBe("big-box");
  });

  it("tells two machines apart though the session's workspace has one name on both", () => {
    const A = "0b5c3f4e-1d2a-4c6b-9e8f-7a1b2c3d4e5f";
    const B = "9f8e7d6c-5b4a-4321-8fed-cba987654321";
    const s = saves({
      stale: [stale({ node: A, workspace: "s-1a2b3c4d" }), stale({ node: B, workspace: "s-1a2b3c4d", can: [] })],
      workspaces: [{ node: A, machine: "mac-mini", workspace: "s-1a2b3c4d", inc: 1, label: "kept", words: "kept" }, { node: B, machine: "big-box", workspace: "s-1a2b3c4d", inc: 1, label: "kept", words: "kept", can: ["discard"] }],
    });
    const [onA, onB] = s.stale ?? [];
    expect(placeOf(onA ?? stale())).not.toBe(placeOf(onB ?? stale()));
    expect(machineOf(s, onA ?? stale())).toBe("mac-mini");
    expect(machineOf(s, onB ?? stale())).toBe("big-box");
    expect(leftBehind(s)).toEqual(["mac-mini", "big-box"]);
    // Each takes what its own machine's workspace may do, never the other's.
    expect(discardableOf(s, onB ?? stale())).toBe(true);
    expect(discardableOf(saves({ stale: [stale({ node: A, workspace: "s-1a2b3c4d", can: [] })], workspaces: s.workspaces ?? [] }), stale({ node: A, workspace: "s-1a2b3c4d", can: [] }))).toBe(false);
    // Work left on one machine hides no kept workspace on another.
    const kept = saves({ stale: [stale({ node: A, workspace: "s-1a2b3c4d" })], workspaces: [{ node: B, machine: "big-box", workspace: "s-1a2b3c4d", inc: 1, label: "kept", words: "kept", can: ["discard"] }] });
    expect(keptBehind(kept)).toEqual(["big-box"]);
  });

  it("says where an export stands, and reads again while one is on its way", () => {
    expect(exportWords(stale(), "mac-mini", "/srv/repos/checkout")).toBeNull();
    expect(exportWords(stale({ export: "asked", branch: "b" }), null, "")?.words).toBe("Asked for b: it waits for that machine to send the work.");
    expect(exportWords(stale({ export: "asked", branch: "mend/export/1a2b3c4d-1" }), "mac-mini", "/srv/repos/checkout")?.words).toBe("Asked for mend/export/1a2b3c4d-1 of /srv/repos/checkout: it waits for mac-mini to send the work.");
    expect(exportWords(stale({ export: "exported", branch: "mend/export/1a2b3c4d-1", commit: "4f1c2d9e8b7a" }), "mac-mini", "")?.words).toBe("Exported to mend/export/1a2b3c4d-1, commit 4f1c2d9.");
    expect(exportWords(stale({ export: "failed", export_why: "the machine never sent it." }), "mac-mini", "")).toEqual({ words: "The export failed: the machine never sent it. Exporting again tries again.", warn: true });
    expect(anyExporting(saves({ stale: [stale({ export: "uploaded" })] }))).toBe(true);
    expect(anyExporting(saves({ stale: [stale({ export: "exported" })] }))).toBe(false);
    expect(anyExporting(undefined)).toBe(false);
  });

  it("never says asking again is safe after no answer, since each ask makes a branch of its own", () => {
    const lost = exportRefusal({ kind: "unreachable" });
    expect(lost.reread).toBe(true);
    expect(lost.detail).toContain("each ask makes a branch of its own");
    const refused = (code: string): Failure => ({ kind: "refused", status: 409, code, message: "m", retryAfter: null });
    expect(exportRefusal(refused("git_login")).fix).toBe("logins");
    expect(exportRefusal(refused("git_consent")).fix).toBe("allow");
  });

  it("describes multi-repository export parts and partial outcomes, keeping partial work flagged", () => {
    const parts = [
      { repository: "api", state: "exported", commit: "4f1c2d9e8b7a" },
      { repository: "docs", state: "gone" },
      { repository: "web", state: "failed", why: "GitHub refused the push" },
    ];
    const partial = stale({ export: "partial", branch: "mend/export/1a2b3c4d-2", export_why: "web failed", export_parts: parts });
    expect(exportWords(partial, "mac-mini", "api and 2 more")).toEqual({
      words: "Partially exported to mend/export/1a2b3c4d-2. Some repositories exported and others didn't. Exporting again tries a new branch.",
      warn: true,
    });
    expect(exportWords(stale({ export: "exported", branch: "mend/export/1a2b3c4d-2", export_parts: [{ repository: "api", state: "exported", commit: "4f1c2d9e8b7a" }] }), "mac-mini", "api and 2 more")).toEqual({
      words: "Exported to mend/export/1a2b3c4d-2.",
      warn: false,
    });
    expect(exportWords(stale({ export: "asked", branch: "mend/export/1a2b3c4d-2", export_parts: [{ repository: "api", state: "pending" }] }), "mac-mini", "api and 2 more")?.words).toBe(
      "Asked for mend/export/1a2b3c4d-2 across each repository: it waits for mac-mini to send the work.",
    );
    expect(exportPartState({ repository: "api", state: "pending" }, "mac-mini")).toBe("Waiting for mac-mini");
    expect(exportPartState({ repository: "api", state: "uploaded" }, "mac-mini")).toBe("Pushing");
    expect(exportPartState({ repository: "api", state: "exported" }, "mac-mini")).toBe("Exported");
    expect(exportPartState({ repository: "docs", state: "gone" }, "mac-mini")).toBe("Not in the workspace");
    expect(exportPartState({ repository: "web", state: "refused" }, "mac-mini")).toBe("Refused");
    expect(exportPartState({ repository: "web", state: "failed" }, "mac-mini")).toBe("Failed");
    expect(exportPartGoing({ repository: "api", state: "uploaded" })).toBe(true);
    expect(exportPartGoing({ repository: "api", state: "exported" })).toBe(false);
    expect(anyExporting(saves({ stale: [stale({ export: "partial", export_parts: [{ repository: "api", state: "pending" }] })] }))).toBe(true);
    expect(anyExporting(saves({ stale: [partial] }))).toBe(false);
    // Partial export is still left behind until everything is exported or discarded.
    const withPartial = saves({ last_secs: 120, stale: [{ ...partial, machine: "mac-mini" }] });
    expect(leftBehind(withPartial)).toEqual(["mac-mini"]);
    expect(headline(withPartial, { sinceRead: 0, answered: true, leftOn: leftBehind(withPartial) })).toEqual({
      words: "Saved 2 minutes ago, but earlier work is only on mac-mini.",
      safe: false,
    });
  });
});

describe("the first sentence, kept true while it is looked at", () => {
  const known = (over: Partial<{ sinceRead: number; answered: boolean; leftOn: ReadonlyArray<string | null> }> = {}) => ({ sinceRead: 0, answered: true, leftOn: [], ...over });

  it("counts the age on from when it was read", () => {
    expect(headline(saves({ last_secs: 130 }), known({ sinceRead: 600 })).words).toBe("Saved 12 minutes ago. It saves as it goes.");
  });

  it("claims only what was so when Mend last answered, once it doesn't", () => {
    expect(headline(saves({ last_secs: 130 }), known({ sinceRead: 600, answered: false }))).toEqual({ words: "Saved 12 minutes ago, when Mend last answered.", safe: false });
    expect(headline(saves({ last_secs: -1 }), known({ answered: false })).safe).toBe(false);
  });

  it("says work only on another machine is part of the answer, and isn't safe till exported", () => {
    expect(headline(saves({ last_secs: 120 }), known({ leftOn: ["mac-mini"] }))).toEqual({ words: "Saved 2 minutes ago, but earlier work is only on mac-mini.", safe: false });
    expect(headline(saves({ last_secs: -1 }), known({ leftOn: [null, null] })).words).toBe("Nothing is saved here yet, and earlier work is only on another machine.");
    expect(headline(saves({ last_secs: 60 }), known({ leftOn: ["mac-mini", "big-box"] })).words).toBe("Saved a minute ago, but earlier work is only on mac-mini and big-box.");
    expect(headline(saves({ state: "not_saved", why: "disk full" }), known({ leftOn: ["mac-mini"] })).words).toBe("Its work isn't all saved: disk full. The workspace is kept until it is. Earlier work is only on mac-mini.");
  });

  it("counts as left behind only work no export has taken", () => {
    const s = saves({ stale: [stale({ workspace: "a", export: "exported" }), stale({ node: "0b5c3f4e-1d2a-4c6b-9e8f-7a1b2c3d4e5f", workspace: "b", export: "asked" }), stale({ workspace: "c" })], workspaces: [{ node: "0b5c3f4e-1d2a-4c6b-9e8f-7a1b2c3d4e5f", machine: "mac-mini", workspace: "b", inc: 1, label: "kept", words: "kept" }] });
    expect(leftBehind(s)).toEqual(["mac-mini", null]);
  });
});

describe("after a lost save, and a discard", () => {
  const lost = saves({ last_secs: 300, recover: [{ chain: "repo", n: 9, lost: 1, earlier: [{ chain: "repo", n: 4, kind: "auto", secs: 720 }] }] });

  it("says nothing runs until the owner chooses, to them and to anyone else", () => {
    expect(headline(lost, { sinceRead: 0, answered: true, leftOn: [], chooser: null })).toEqual({ words: "Part of its saves is lost: the store no longer has some of what the code's last save needs. Nothing runs until you choose how to go on.", safe: false });
    expect(headline(lost, { sinceRead: 0, answered: true, leftOn: [], chooser: "Ada Lovelace" }).words).toBe("Part of its saves is lost, and nothing runs until Ada Lovelace chooses how to go on.");
  });

  it("names each choice by the part and the save, and offers the agent the files left out", () => {
    expect(earlierWords("repo", { kind: "auto", secs: 720 })).toBe("Go back to the code as saved 12 minutes ago, as it went");
    expect(withoutWords("home")).toBe("Go on from the agent's home's latest save without the files it can't bring back");
    expect(tellAgent(["a.ts", "b.ts"], 14)).toBe("After a lost save, these files couldn't be brought back and are missing now: a.ts, b.ts, and 12 more. Check what depended on them before you go on.");
  });

  it("reads a discard's preview again when what it loses changed, and says a running turn in words", () => {
    const refused = (code: string): Failure => ({ kind: "refused", status: 409, code, message: "m", retryAfter: null });
    expect(discardRefusal(refused("changed")).again).toBe(true);
    expect(discardRefusal(refused("busy"))).toMatchObject({ title: "A turn runs in it.", again: false });
    expect(discardRefusal(refused("export_pending"))).toMatchObject({ title: "An export of this work is on its way.", again: false });
    expect(recoverRefusal(refused("conflict")).title).toBe("That choice no longer stands.");
  });
});

describe("a kept workspace that may hold unsaved work", () => {
  const kept = saves({ last_secs: 60, workspaces: [{ node: "0b5c3f4e-1d2a-4c6b-9e8f-7a1b2c3d4e5f", machine: "mac-mini", workspace: "s-old-1", inc: 1, label: "kept", words: "kept", can: ["discard"] }, { node: "9f8e7d6c-5b4a-4321-8fed-cba987654321", machine: "big-box", workspace: "s-new", inc: 1, label: "saving", words: "saving" }] });

  it("is no warning for the workspace saving as it goes while its saves hold, and stays one when a save failed or is behind", () => {
    const live = { node: "9f8e7d6c-5b4a-4321-8fed-cba987654321", machine: "test", workspace: "s-1a2b3c4d", inc: 1, label: "kept", words: "saving as it goes · workspace kept", can: ["discard"], saving: true };
    const holding = saves({ last_secs: 0, workspaces: [live] });
    expect(keptBehind(holding)).toEqual([]);
    expect(headline(holding, { sinceRead: 0, answered: true, leftOn: [], keptOn: keptBehind(holding) })).toEqual({ words: "Saved just now. It saves as it goes.", safe: true });
    // Its saves in trouble (behind): the warning stays, whatever the workspace says of itself.
    const behind = saves({ last_secs: 300, why: "the store doesn't answer", workspaces: [live] });
    expect(keptBehind(behind)).toEqual(["test"]);
    // The session's save failed: the same.
    const failed = saves({ state: "not_saved", why: "the last save failed", workspaces: [live] });
    expect(keptBehind(failed)).toEqual(["test"]);
    // A kept workspace the server doesn't say saves (another machine's, a reason of its own) warns as before.
    expect(keptBehind(saves({ workspaces: [{ ...live, saving: false }] }))).toEqual(["test"]);
  });

  it("is in the first sentence, and isn't safe", () => {
    expect(keptBehind(kept)).toEqual(["mac-mini"]);
    // A machine with no name is "another machine", never its id.
    const unnamed = saves({ last_secs: 60, workspaces: [{ node: "0b5c3f4e-1d2a-4c6b-9e8f-7a1b2c3d4e5f", workspace: "s-old-1", inc: 1, label: "kept", words: "kept", can: ["discard"] }] });
    expect(keptBehind(unnamed)).toEqual([null]);
    expect(headline(unnamed, { sinceRead: 0, answered: true, leftOn: [], keptOn: keptBehind(unnamed) }).words).toBe("Saved a minute ago, but a workspace kept on another machine may hold work that isn't saved.");
    expect(headline(kept, { sinceRead: 0, answered: true, leftOn: [], keptOn: keptBehind(kept) })).toEqual({ words: "Saved a minute ago, but a workspace kept on mac-mini may hold work that isn't saved.", safe: false });
    expect(headline(kept, { sinceRead: 0, answered: true, leftOn: ["big-box"], keptOn: ["mac-mini"] }).words).toBe("Saved a minute ago, but earlier work is only on big-box, and a workspace kept on mac-mini may hold work that isn't saved.");
  });
});
