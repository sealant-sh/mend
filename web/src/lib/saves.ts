import type { Failure } from "#/api/client.ts";
import type { Saves } from "#/api/generated.ts";

import { repositoriesText } from "./address.ts";
import { failureWords, sentence, type Words } from "./words.ts";

/**
 * A session's saves in a person's words (`GET /sessions/{id}/saves`, docs/blood-capture.md). The
 * one question a person comes with, whether their work is safe, is answered first, in a sentence;
 * the parts the server keeps it in are named for what they hold, never "chain" or "capture".
 */

export type Stale = NonNullable<Saves["stale"]>[number];
export type ExportPart = NonNullable<Stale["export_parts"]>[number];
export type Placed = NonNullable<Saves["workspaces"]>[number];
export type Chain = NonNullable<Saves["chains"]>[number];

/** A span of seconds ago, in words: "just now", "2 minutes ago", "3 hours ago", "2 days ago". */
export const secsAgo = (secs: number): string => {
  if (secs < 45) return "just now";
  const m = Math.round(secs / 60);
  if (m < 60) return m === 1 ? "a minute ago" : `${m} minutes ago`;
  const h = Math.round(m / 60);
  if (h < 24) return h === 1 ? "an hour ago" : `${h} hours ago`;
  const d = Math.round(h / 24);
  return d === 1 ? "yesterday" : `${d} days ago`;
};

/** A span of seconds, as "the last 14 minutes": what isn't saved yet. */
const lastSpan = (secs: number): string => {
  const m = Math.max(1, Math.round(secs / 60));
  if (m < 60) return m === 1 ? "the last minute" : `the last ${m} minutes`;
  const h = Math.round(m / 60);
  return h === 1 ? "the last hour" : `the last ${h} hours`;
};

/** The server's words as a clause inside a sentence of ours: without its own full stop. */
const clause = (text: string): string => text.trim().replace(/[.]+$/, "");

/**
 * What the page knows besides the answer it read: how long ago it read it (`sinceRead`, so an age
 * counts on between reads), whether Mend still answers (`answered`: a read that failed, or none
 * for a while, and the sentence claims only what was so when it last did), and the machines
 * holding work no export has taken yet (`leftOn`, `null` for one the page can't name).
 */
export interface Known {
  readonly sinceRead: number;
  readonly answered: boolean;
  readonly leftOn: ReadonlyArray<string | null>;
  /** The machines of kept workspaces that may hold work no save has. */
  readonly keptOn?: ReadonlyArray<string | null>;
  /** Who chooses how to go on after a lost save: `null` when it is the person reading. */
  readonly chooser?: string | null;
}

/** Machines in a sentence: "mac-mini", "mac-mini and big-box", or "another machine" for one unnamed. */
const machines = (on: ReadonlyArray<string | null>): string => {
  const named = [...new Set(on.map((m) => m ?? "another machine"))];
  return named.length <= 1 ? (named[0] ?? "another machine") : `${named.slice(0, -1).join(", ")} and ${named[named.length - 1]}`;
};

/**
 * The machines of workspaces kept because their work isn't confirmed saved (`label` `kept`, which
 * the owner may discard), apart from the work left behind, which says so itself. The one saving as it
 * goes is kept too (`saving`), and holds nothing unsaved while its saves hold (`live`, no trouble
 * said): only a save that failed, or is behind, makes it one.
 */
export const keptBehind = (s: Saves): ReadonlyArray<string | null> => {
  const left = new Set((s.stale ?? []).map(placeOf));
  // Its saves holding now: live, with no trouble said. A failed or late save keeps the warning.
  const holding = s.state === "live" && (s.why ?? "") === "";
  return (s.workspaces ?? []).filter((w) => w.label === "kept" && (w.can ?? []).includes("discard") && !left.has(placeOf(w)) && !(holding && w.saving === true)).map(nameOf);
};

/**
 * Where a workspace is: its machine and its name together. A session's workspace has one name on
 * every machine (`s-<session>`), so its name alone never tells two machines apart.
 */
export const placeOf = (w: { readonly node?: string; readonly workspace: string }): string => `${w.node ?? ""}/${w.workspace}`;

/** A workspace's machine by its name; `null` when it has none, never its id. */
const nameOf = (w: { readonly machine?: string }): string | null => ((w.machine ?? "") === "" ? null : (w.machine ?? null));

/** The work left behind no export has taken: exported work is safe on its branch. */
export const leftBehind = (s: Saves): ReadonlyArray<string | null> => (s.stale ?? []).filter((w) => w.export !== "exported").map((w) => machineOf(s, w));

/** The answer to "is my work safe?", first, in a sentence; and whether it is cause for care. */
export const headline = (s: Saves, known: Known = { sinceRead: 0, answered: true, leftOn: [] }): { readonly words: string; readonly safe: boolean } => {
  const read = s.last_secs ?? -1;
  const last = read >= 0 ? read + Math.max(0, known.sinceRead) : -1;
  const why = clause(s.why ?? "");
  const left = known.leftOn.length > 0 ? machines(known.leftOn) : "";
  const keptOn = known.keptOn ?? [];
  const kept = keptOn.length > 0 ? `${keptOn.length === 1 ? "a workspace" : "workspaces"} kept on ${machines(keptOn)} may hold work that isn't saved` : "";
  const base = ((): { readonly words: string; readonly safe: boolean } => {
    // A save that lost part of what it needs: nothing runs until the owner chooses.
    const lost = s.recover ?? [];
    if (lost.length > 0 && known.answered) {
      const part = lost.length === 1 ? `${chainName(lost[0]?.chain ?? "").replace(/^T/, "t")}'s last save needs` : "the last saves of some parts need";
      return { words: known.chooser === null || known.chooser === undefined ? `Part of its saves is lost: the store no longer has some of what ${part}. Nothing runs until you choose how to go on.` : `Part of its saves is lost, and nothing runs until ${known.chooser} chooses how to go on.`, safe: false };
    }
    // Mend doesn't answer: the sentence says only what was so when it last did.
    if (!known.answered) return { words: last >= 0 ? `Saved ${secsAgo(last)}, when Mend last answered.` : "Mend doesn't answer, so the page can't say whether its work is saved.", safe: false };
    switch (s.state) {
      case "saved":
        return { words: last >= 0 ? `All its work is saved: the final save was ${secsAgo(last)}.` : "All its work is saved.", safe: true };
      case "saving":
      case "stopping":
        return { words: "Its last work is being saved now, as the session stops.", safe: true };
      case "not_saved":
        return { words: `Its work isn't all saved: ${why === "" ? "the workspace didn't say how its last save went" : why}. The workspace is kept until it is.`, safe: false };
    }
    // Saving as it goes; a trouble the server reads is why the newest work isn't saved yet.
    if (why !== "") return { words: last >= 0 ? `T${lastSpan(last).slice(1)} ${last < 120 ? "isn't" : "aren't"} saved yet: ${why}.` : `Nothing is saved yet: ${why}.`, safe: false };
    if (last < 0) return { words: "Nothing to save yet: it saves as it goes once its workspace starts.", safe: true };
    return { words: `Saved ${secsAgo(last)}. It saves as it goes.`, safe: true };
  })();
  if (left === "" && kept === "") return base;
  // Work only on another machine, or a kept workspace's that may be unsaved, is part of the
  // answer, and it isn't safe till exported or discarded.
  const elsewhere = [left === "" ? "" : `earlier work is only on ${left}`, kept].filter((x) => x !== "").join(", and ");
  if (base.safe && last >= 0 && known.answered && (s.state === "live" || s.state === "saved")) return { words: `Saved ${secsAgo(last)}, but ${elsewhere}.`, safe: false };
  if (base.safe && last < 0) return { words: `Nothing is saved here yet, and ${elsewhere}.`, safe: false };
  return { words: `${base.words} ${elsewhere.charAt(0).toUpperCase()}${elsewhere.slice(1)}.`, safe: false };
};

/** What each part of a session's saves holds, in its own words. */
export const chainName = (chain: string, repositories: ReadonlyArray<string> = []): string => {
  if (chain === "repo") return repositories.length > 1 ? `The code (${repositoriesText(repositories)})` : "The code";
  if (chain === "home") return "The agent's home";
  if (chain.startsWith("bulk-")) return "Dependencies and build files";
  return chain;
};

/** How the newest save of a part was made. */
export const kindWords = (kind: string): string => (kind === "final" ? "the final save" : kind === "mark" ? "at a turn's end" : "as it went");

/** Bytes, in a person's units. */
export const bytes = (n: number): string => {
  if (n < 1024) return `${n} bytes`;
  const units = ["KiB", "MiB", "GiB", "TiB"];
  let v = n / 1024;
  let u = 0;
  while (v >= 1024 && u < units.length - 1) {
    v /= 1024;
    u += 1;
  }
  return `${v < 10 ? v.toFixed(1) : Math.round(v)} ${units[u]}`;
};

/**
 * What the idle stop does, in full: when, that nothing is lost, and that the next prompt goes on
 * from here. `at` is when, in the server's UTC.
 */
export const idleWords = (at: string): string => {
  const t = Date.parse(at);
  const when = Number.isNaN(t) ? at : new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" }).format(new Date(t));
  return `If nothing more is asked of it, it stops on its own at ${when}. Nothing is lost: its work is saved first, and the next prompt goes on from where it stopped. A process started in it, a dev server too, stops with it.`;
};

/**
 * The machine stale workspace `w` was on, by its name: its record's own, else the session's
 * workspace in the same place (`placeOf`). `null` when none has a name: a machine's id is no word
 * for a person.
 */
export const machineOf = (s: Saves, w: Stale): string | null => {
  if ((w.machine ?? "") !== "") return w.machine ?? null;
  const same = (s.workspaces ?? []).find((x) => placeOf(x) === placeOf(w));
  return same === undefined ? null : nameOf(same);
};

/** Whether the owner may discard stale workspace `w`: its record says so, or the session's workspace in the same place does. */
export const discardableOf = (s: Saves, w: Stale): boolean => (w.can ?? []).includes("discard") || (s.workspaces ?? []).some((x) => placeOf(x) === placeOf(w) && (x.can ?? []).includes("discard"));

/** How a machine is named in a sentence: by its name, or, with none known, as "that machine". */
export const machineWords = (machine: string | null): { readonly title: string; readonly there: string } =>
  machine === null ? { title: "Work left on another machine", there: "that machine" } : { title: `Work left on ${machine}`, there: machine };

/** Whether an export part is still on its way: waiting on the machine, or being pushed. */
export const exportPartGoing = (p: ExportPart): boolean => p.state === "pending" || p.state === "uploaded";

/** One repository's part of a multi-repository export, in words. */
export const exportPartState = (p: ExportPart, machine: string | null): string => {
  switch (p.state) {
    case "pending":
      return `Waiting for ${machineWords(machine).there}`;
    case "uploaded":
      return "Pushing";
    case "exported":
      return "Exported";
    case "gone":
      return "Not in the workspace";
    case "refused":
      return "Refused";
    case "failed":
      return "Failed";
    default:
      return sentence(p.state);
  }
};

/** An export still on its way: asked, or uploaded and being pushed. */
export const exporting = (w: Stale): boolean => w.export === "asked" || w.export === "uploaded" || (w.export_parts ?? []).some(exportPartGoing);

/** Whether any export of the session is on its way: the page reads the saves again while one is. */
export const anyExporting = (s: Saves | undefined): boolean => (s?.stale ?? []).some(exporting);

/** Where an export stands, in words. */
export const exportWords = (w: Stale, machine: string | null, repository: string): { readonly words: string; readonly warn: boolean } | null => {
  const branch = w.branch ?? "";
  const several = (w.export_parts ?? []).length > 0;
  const into = repository === "" ? "" : ` of ${repository}`;
  if (several) {
    switch (w.export ?? "") {
      case "":
        return null;
      case "asked":
        return { words: `Asked for ${branch} across each repository: it waits for ${machineWords(machine).there} to send the work.`, warn: false };
      case "uploaded":
        return { words: `Mend has the work, and is pushing ${branch} to each repository.`, warn: false };
      case "exported":
        return { words: `Exported to ${branch}.`, warn: false };
      case "partial":
        return { words: `Partially exported to ${branch}. Some repositories exported and others didn't. Exporting again tries a new branch.`, warn: true };
      case "refused":
        return { words: `Not exported: ${clause(w.export_why ?? "")}.`, warn: true };
      case "failed":
        return { words: `The export failed: ${clause(w.export_why ?? "")}. Exporting again tries again.`, warn: true };
    }
    return { words: sentence(w.export ?? ""), warn: false };
  }
  switch (w.export ?? "") {
    case "":
      return null;
    case "asked":
      return { words: `Asked for ${branch}${into}: it waits for ${machineWords(machine).there} to send the work.`, warn: false };
    case "uploaded":
      return { words: `Mend has the work, and is pushing it to ${branch}${into}.`, warn: false };
    case "exported":
      return { words: `Exported to ${branch}${into}${(w.commit ?? "") === "" ? "" : `, commit ${(w.commit ?? "").slice(0, 7)}`}.`, warn: false };
    case "partial":
      return { words: `Partially exported to ${branch}${into}: ${clause(w.export_why ?? "")}.`, warn: true };
    case "refused":
      return { words: `Not exported: ${clause(w.export_why ?? "")}.`, warn: true };
    case "failed":
      return { words: `The export failed: ${clause(w.export_why ?? "")}. Exporting again tries again.`, warn: true };
  }
  return { words: sentence(w.export ?? ""), warn: false };
};

/** What a refused export says, and what fixes it. */
export type ExportRefusal = Words & { readonly fix: "logins" | "allow" | null; readonly reread: boolean };

export const exportRefusal = (f: Failure): ExportRefusal => {
  // No answer: the ask may have been taken, and each ask is an export of its own with a branch of
  // its own; so the saves are read again to see, before anyone asks again.
  if (f.kind === "unreachable") return { title: "Mend doesn't know whether the export was asked.", detail: "The server didn't answer. Look below before you ask again: each ask makes a branch of its own.", fix: null, reread: true };
  if (f.kind === "refused") {
    switch (f.code) {
      case "git_login":
        return { title: "Connect a Git login first.", detail: "Mend pushes the work with your own Git login for this repository's host, and you have none that works there. Connect one, then export again.", fix: "logins", reread: false };
      case "git_consent":
        return { title: "May your Git login push to this project's repository?", detail: "Someone else made this project, so Mend pushes with your login only once you allow it.", fix: "allow", reread: false };
      case "git_without":
        return { title: "You chose no Git login for this project.", detail: "Nothing is pushed without one. Allow your login to export here.", fix: "allow", reread: false };
      case "busy":
        return { title: "An export is already on its way.", detail: sentence(f.message), fix: null, reread: true };
      case "invalid":
        return { title: "That work can't be exported.", detail: sentence(f.message), fix: null, reread: true };
    }
  }
  return { ...failureWords(f, "The export"), fix: null, reread: false };
};

/** A recover's choice, as a button says it: back to an earlier save, or on without what's lost. */
export const earlierWords = (chain: string, e: { readonly kind: string; readonly secs: number }): string => `Go back to ${chainName(chain).replace(/^T/, "t")} as saved ${secsAgo(e.secs)}, ${kindWords(e.kind)}`;

export const withoutWords = (chain: string): string => `Go on from ${chainName(chain).replace(/^T/, "t")}'s latest save without the files it can't bring back`;

/** What the next prompt could tell the agent of files a recover left out: unsent, for the person to change. */
export const tellAgent = (files: ReadonlyArray<string>, count: number): string => {
  const shown = files.slice(0, 50);
  const more = count - shown.length;
  return `After a lost save, these files couldn't be brought back and are missing now: ${shown.join(", ")}${more > 0 ? `, and ${more} more` : ""}. Check what depended on them before you go on.`;
};

/** A discard that wasn't done, in words; and whether its preview is read again. */
export const discardRefusal = (f: Failure): Words & { readonly again: boolean } => {
  if (f.kind === "unreachable") return { title: "Mend doesn't know whether it was discarded.", detail: "The server didn't answer. The saves below say, once read again.", again: false };
  if (f.kind === "refused") {
    switch (f.code) {
      case "changed":
        return { title: "What's on that machine changed since this opened.", detail: "This is what discarding loses now.", again: true };
      case "busy":
        return { title: "A turn runs in it.", detail: "Stop the session first, then discard.", again: false };
      // The server's own guard beside the page's: the work hasn't left the machine yet.
      case "export_pending":
        return { title: "An export of this work is on its way.", detail: "Discard it once that's done: until then the work is only on that machine.", again: false };
      case "ambiguous":
        return { title: "Which machine's workspace?", detail: sentence(f.message), again: false };
    }
  }
  return { ...failureWords(f, "The discard"), again: false };
};

/** A recover that wasn't done, in words. */
export const recoverRefusal = (f: Failure): Words => {
  if (f.kind === "unreachable") return { title: "Mend doesn't know whether it went on.", detail: "The server didn't answer. The saves below say, once read again." };
  if (f.kind === "refused") {
    switch (f.code) {
      case "conflict":
        return { title: "That choice no longer stands.", detail: sentence(f.message) };
      case "no_store":
        return { title: "This server keeps no saves.", detail: "Whoever runs it can start it with a store." };
    }
  }
  return failureWords(f, "Going on");
};
