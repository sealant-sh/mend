import { describe, expect, it } from "vitest";

import type { Failure } from "#/api/client.ts";
import type { Saves } from "#/api/generated.ts";

import { anyExporting, bytes, chainName, exportRefusal, exportWords, headline, idleWords, leftBehind, machineOf, secsAgo, type Stale } from "./saves.ts";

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
  it("finds the machine from the session's workspaces", () => {
    const s = saves({ workspaces: [{ node: "mac-mini", workspace: "s-1a2b3c4d", inc: 1, label: "kept", words: "kept" }] });
    expect(machineOf(s, "s-1a2b3c4d")).toBe("mac-mini");
    expect(machineOf(s, "other")).toBeNull();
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
    const s = saves({ stale: [stale({ workspace: "a", export: "exported" }), stale({ workspace: "b", export: "asked" }), stale({ workspace: "c" })], workspaces: [{ node: "mac-mini", workspace: "b", inc: 1, label: "kept", words: "kept" }] });
    expect(leftBehind(s)).toEqual(["mac-mini", null]);
  });
});
