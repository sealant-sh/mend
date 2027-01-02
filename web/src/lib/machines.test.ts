import { describe, expect, it } from "vitest";

import { elsewhereFor, facts, isIn, limitOf, type Machine, ordered, REASONS, reasons, standbyLine, standbysMoving, stateSentence, TROUBLE, whoseWords } from "./machines.ts";

const machine = (over: Partial<Machine> = {}): Machine => ({ id: "m1", name: "mac-mini", whose: "person", owner: "Ada Lovelace", state: "connected", seen_secs: 5, slots: 4, sessions: 1, running: 0, free_memory_mib: 12_288, free_disk_mib: 81_920, reported_secs: 20, ...over }) as Machine;

const seen = { sinceRead: 0, elsewhere: true, server: "0.2.0" };

describe("a machine's reasons, the one to act on first", () => {
  it("are said in one order: removing, version, never, away, image failed, memory, disk, image preparing, drained, full", () => {
    expect(REASONS).toEqual(["removing", "version", "never", "away", "image_failed", "memory", "disk", "image_preparing", "drained", "full"]);
    // Drained, and silent since: the silence is the one to look at first.
    expect(reasons(machine({ state: "away" }))).toEqual(["away"]);
    const both = machine({ state: "drained", version_problem: "upgrade mend-node to 0.2.0", sessions: 4, max_sessions: 4 });
    expect(reasons(both)).toEqual(["version", "drained", "full"]);
    expect(stateSentence(both, seen).words).toMatch(/^It takes no new work: it runs another version, and this server 0\.2\.0\. Upgrade mend-node/);
    // The rest follow as facts.
    expect(facts(both, seen).slice(0, 2)).toEqual(["Drained: it takes nothing new.", "Runs 4 of the 4 sessions it runs at once."]);
  });

  it("says a workspace image being prepared, or one it couldn't prepare, with why; nothing before it said", () => {
    const failed = machine({ image: "mend-base:3f2a", image_state: "failed", image_why: "docker build: no space left on device" });
    expect(reasons(failed)).toEqual(["image_failed"]);
    expect(stateSentence(failed, seen)).toEqual({ words: "It couldn't prepare its workspace image (mend-base:3f2a): docker build: no space left on device. It tries again by itself, and takes no new session until it has it.", trouble: true });
    const preparing = machine({ image: "mend-base:3f2a", image_state: "preparing" });
    expect(stateSentence(preparing, seen)).toEqual({ words: "Getting its workspace image (mend-base:3f2a) ready: it takes a new session once it has it.", trouble: false });
    // Drained while it prepares: the image is said first, drained follows as a fact.
    expect(facts(machine({ state: "drained", image_state: "failed" }), seen)[0]).toBe("Drained: it takes nothing new.");
    expect(facts(machine({ state: "drained", image_state: "preparing", image_why: "" }), seen)[0]).toBe("Drained: it takes nothing new.");
    expect(facts(machine({ state: "away", seen_secs: 120, image_state: "failed", image_why: "pull refused" }), seen)[0]).toBe("Its workspace image couldn't be prepared: pull refused. It tries again by itself.");
    // Ready says which; "" says nothing of an image.
    expect(facts(machine({ image: "mend-base:3f2a", image_state: "ready" }), seen)).toContain("Workspace image mend-base:3f2a, ready.");
    expect(reasons(machine({ image_state: "" }))).toEqual([]);
    expect(facts(machine({ image: "mend-base:3f2a", image_state: "" }), seen).join(" ")).not.toContain("image");
  });

  it("puts a machine that couldn't prepare its image with those that can't take work, and one preparing with drained and full", () => {
    const list = [machine({ id: "ok", name: "ok" }), machine({ id: "prep", name: "prep", image_state: "preparing" }), machine({ id: "bad", name: "bad", image_state: "failed" })];
    expect(ordered(list).map((m) => m.id)).toEqual(["bad", "prep", "ok"]);
    expect(TROUBLE.has("image_failed")).toBe(true);
    expect(TROUBLE.has("image_preparing")).toBe(false);
  });

  it("says where sessions go when it can't run them: elsewhere, or they wait, when no other machine may take them", () => {
    expect(stateSentence(machine({ state: "away", seen_secs: 180 }), seen).words).toBe("Not heard from for 3 minutes. What it hadn't saved is only on it. Its sessions go on on another machine at their next prompt.");
    expect(stateSentence(machine({ state: "away", seen_secs: 180 }), { ...seen, elsewhere: false }).words).toContain("Its sessions wait for it, as no other machine may take them.");
    expect(stateSentence(machine({ state: "drained" }), { ...seen, elsewhere: false }).words).toContain("wait for it");
  });

  it("counts an age on from its read", () => {
    expect(stateSentence(machine({ state: "away", seen_secs: 60 }), { ...seen, sinceRead: 120 }).words).toContain("for 3 minutes");
  });

  it("says each state in a sentence", () => {
    expect(stateSentence(machine(), seen)).toEqual({ words: "Connected.", trouble: false });
    expect(stateSentence(machine({ state: "never", seen_secs: -1 }), seen).words).toBe("Paired, but never heard from. Is mend-node running on it?");
    expect(stateSentence(machine({ sessions: 4 }), seen).words).toBe("Full: it runs 4 of the 4 sessions it runs at once. A new one goes elsewhere, or waits.");
    expect(stateSentence(machine({ min_memory_mib: 2048, free_memory_mib: 1229 }), seen).words).toBe("Short of room: 1.2 GiB of memory free, and sessions here need 2.0 GiB.");
    expect(stateSentence(machine({ state: "removing" }), seen).trouble).toBe(true);
  });

  it("says how many sessions it runs at once in a person's words", () => {
    expect(limitOf(machine({ max_sessions: 2 }))).toBe(2);
    expect(limitOf(machine())).toBe(4);
    expect(facts(machine({ running: 1 }), seen)).toContain("Runs 1 of the 4 sessions it runs at once, 1 with a turn going.");
  });
});

describe("whose a machine is, and the list's order", () => {
  it("names another member by name, never with a pronoun", () => {
    expect(whoseWords(machine())).toBe("Yours");
    // Two people may share a name: `limited`, not the name, tells another's machine from one's own.
    expect(whoseWords(machine({ owner: "Ada Lovelace", limited: true }))).toBe("Ada Lovelace's");
    expect(whoseWords(machine({ owner: "Bea Example", limited: true }))).toBe("Bea Example's");
    expect(whoseWords(machine({ whose: "organization", owner: "" }))).toBe("The organization's");
  });

  it("puts the machines that can't take work first", () => {
    const list = [machine({ id: "a", name: "alpha" }), machine({ id: "b", name: "beta", state: "away" }), machine({ id: "c", name: "gamma" })];
    expect(ordered(list).map((m) => m.name)).toEqual(["beta", "alpha", "gamma"]);
    expect(elsewhereFor(list, list[1] as Machine)).toBe(true);
    expect(elsewhereFor([list[1] as Machine], list[1] as Machine)).toBe(false);
    // Another member's machine, as an owner sees it, is no place for this person's sessions.
    expect(elsewhereFor([list[1] as Machine, machine({ id: "d", limited: true })], list[1] as Machine)).toBe(false);
  });
});

describe("a machine in two states at once", () => {
  it("reads the server's \"drained, away\" as both, the silence first", () => {
    const m = machine({ state: "drained, away", seen_secs: 3_600 });
    expect(isIn(m, "drained")).toBe(true);
    expect(isIn(m, "away")).toBe(true);
    expect(reasons(m)).toEqual(["away", "drained"]);
    expect(stateSentence(m, seen).words).toMatch(/^Not heard from for an hour\./);
    // Drained and never heard from: the server says away with no time.
    expect(reasons(machine({ state: "drained, away", seen_secs: -1 }))).toEqual(["never", "drained"]);
  });
});

describe("another member's machine, as an owner sees it", () => {
  it("says only when it was last heard, not what it runs, which isn't told", () => {
    expect(facts(machine({ owner: "Bea Example", limited: true, seen_secs: 9, sessions: 0 }), seen)).toEqual(["Last heard just now."]);
  });
});

describe("drained and full aren't trouble", () => {
  it("says them plainly, and lists them after the machines in trouble", () => {
    expect(TROUBLE.has("drained")).toBe(false);
    expect(TROUBLE.has("full")).toBe(false);
    expect(stateSentence(machine({ state: "drained" }), seen).trouble).toBe(false);
    expect(stateSentence(machine({ sessions: 4 }), seen).trouble).toBe(false);
    const list = [machine({ id: "a", name: "alpha" }), machine({ id: "b", name: "beta", state: "drained" }), machine({ id: "c", name: "gamma", state: "away" })];
    expect(ordered(list).map((m) => m.name)).toEqual(["gamma", "beta", "alpha"]);
  });
});

describe("hot standbys on a machine", () => {
  it("hides standbys when off and none remain, and shows ready, warming, and turning off", () => {
    expect(standbyLine(machine())).toBeNull();
    expect(facts(machine(), seen).join(" ")).not.toContain("Standbys");
    expect(standbysMoving(machine())).toBe(false);

    const warming = machine({ standby_target: 2, standbys_ready: 1, standbys_warming: 1 });
    expect(standbyLine(warming)).toBe("Standbys: 1 of 2 ready, 1 warming.");
    expect(facts(warming, seen)).toContain("Standbys: 1 of 2 ready, 1 warming.");
    expect(standbysMoving(warming)).toBe(true);

    const full = machine({ standby_target: 2, standbys_ready: 2, standbys_warming: 0 });
    expect(standbyLine(full)).toBe("Standbys: 2 of 2 ready.");
    expect(standbysMoving(full)).toBe(false);

    const noneReady = machine({ standby_target: 2, standbys_ready: 0, standbys_warming: 0 });
    expect(standbyLine(noneReady)).toBe("Standbys: 0 of 2 ready.");
    expect(standbysMoving(noneReady)).toBe(false);

    const turningOff = machine({ standby_target: 0, standbys_ready: 1, standbys_warming: 0 });
    expect(standbyLine(turningOff)).toBe("Standbys: turning off (1 still on the machine).");
    expect(standbysMoving(turningOff)).toBe(true);

    // Limited or never heard from: never shown.
    expect(standbyLine(machine({ limited: true, standby_target: 2, standbys_ready: 1 }))).toBeNull();
    expect(standbysMoving(machine({ limited: true, standby_target: 2, standbys_warming: 1 }))).toBe(false);
    expect(standbyLine(machine({ state: "never", seen_secs: -1, standby_target: 2 }))).toBeNull();
  });
});
