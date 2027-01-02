import type { Failure } from "#/api/client.ts";
import type { MachineList } from "#/api/generated.ts";

import { bytes, secsAgo } from "./saves.ts";
import { failureWords, sentence, type Words } from "./words.ts";

/**
 * A person's machines in their words (`GET /machines`, docs/blood-machines.md): what each is
 * doing, and when one can't take work, why, first. A machine can have several reasons at once (a
 * drained machine that has gone silent, one too old and full); the sentence says the one to act
 * on first, by the order below, and the rest follow as facts.
 */

export type Machine = MachineList["machines"][number];

/** Why a machine takes no new work, or none now. */
export type Reason = "removing" | "version" | "never" | "away" | "image_failed" | "memory" | "disk" | "image_preparing" | "drained" | "full";

/**
 * The order a machine's reasons are said in, the one to act on first: being removed ends
 * everything else; a version that stops it needs an upgrade before anything else matters; a
 * machine never or no longer heard from needs looking at; a workspace image it couldn't prepare
 * (it tries again by itself) and short of room come next. An image being prepared, drained and
 * full are a machine doing its job or someone's choice: said after, and not as trouble.
 */
export const REASONS: ReadonlyArray<Reason> = ["removing", "version", "never", "away", "image_failed", "memory", "disk", "image_preparing", "drained", "full"];

/** The reasons that are trouble, said in the warning color; an image being prepared, drained and full are not. */
export const TROUBLE: ReadonlySet<Reason> = new Set(["removing", "version", "never", "away", "image_failed", "memory", "disk"]);

/**
 * Whether a machine is in state `s`. The server's `state` can hold two, "drained, away" or
 * "removing, away", when a drained or removing machine isn't connected either.
 */
export const isIn = (m: Machine, s: string): boolean => m.state.split(",").some((x) => x.trim() === s);

/** A machine's reasons for taking no new work, in the order they are said. */
export const reasons = (m: Machine): ReadonlyArray<Reason> => {
  const has: Record<Reason, boolean> = {
    removing: isIn(m, "removing"),
    version: (m.version_problem ?? "") !== "",
    never: isIn(m, "never") || (isIn(m, "away") && (m.seen_secs ?? -1) < 0),
    away: isIn(m, "away") && (m.seen_secs ?? -1) >= 0,
    // Its workspace image, as it said; "" before it said is nothing to say.
    image_failed: m.image_state === "failed",
    image_preparing: m.image_state === "preparing",
    drained: isIn(m, "drained"),
    memory: (m.min_memory_mib ?? 0) > 0 && (m.free_memory_mib ?? -1) >= 0 && (m.free_memory_mib ?? 0) < (m.min_memory_mib ?? 0),
    disk: (m.min_disk_mib ?? 0) > 0 && (m.free_disk_mib ?? -1) >= 0 && (m.free_disk_mib ?? 0) < (m.min_disk_mib ?? 0),
    full: limitOf(m) > 0 && (m.sessions ?? 0) >= limitOf(m),
  };
  return REASONS.filter((r) => has[r]);
};

/** How many sessions it runs at once: the person's limit when set, else its own slots; 0 for no bound known. */
export const limitOf = (m: Machine): number => ((m.max_sessions ?? 0) > 0 ? (m.max_sessions ?? 0) : (m.slots ?? 0));

/** Hot standby counts on this machine, or `null` when standbys are off and none remain. */
export const standbyLine = (m: Machine): string | null => {
  if (m.limited === true || isIn(m, "never")) return null;
  const target = m.standby_target ?? 0;
  const ready = m.standbys_ready ?? 0;
  const warming = m.standbys_warming ?? 0;
  if (target <= 0 && ready <= 0 && warming <= 0) return null;
  if (target <= 0) {
    const left = ready + warming;
    return `Standbys: turning off (${left} still on the machine).`;
  }
  return `Standbys: ${ready} of ${target} ready${warming > 0 ? `, ${warming} warming` : ""}.`;
};

/** Whether this machine's standby pool is changing (warming new ones or turning off). */
export const standbysMoving = (m: Machine): boolean => {
  if (m.limited === true) return false;
  const target = m.standby_target ?? 0;
  const ready = m.standbys_ready ?? 0;
  const warming = m.standbys_warming ?? 0;
  return warming > 0 || (target <= 0 && ready > 0);
};

/**
 * Whose it is, in a word: the organization's, another member's by name, or the person's own. A
 * person sees only their own machines and the organization's, and an owner others' as `limited`:
 * that, never a name two people may share, tells another's from theirs.
 */
export const whoseWords = (m: Machine): string => (m.whose === "organization" ? "The organization's" : m.limited === true ? `${m.owner ?? "Another member"}'s` : "Yours");

/**
 * What the page knows besides the list it read: how long ago it read it (an age counts on between
 * reads), and whether a session that can't run here may run on another machine instead.
 */
export interface Seen {
  readonly sinceRead: number;
  readonly elsewhere: boolean;
  /** This server's version, beside the machine's. */
  readonly server: string;
}

/** A span of seconds, as "a minute", "3 minutes", "an hour", "2 days": how long it has been quiet. */
export const span = (secs: number): string => {
  const m = Math.max(1, Math.round(secs / 60));
  if (m < 60) return m === 1 ? "a minute" : `${m} minutes`;
  const h = Math.round(m / 60);
  if (h < 24) return h === 1 ? "an hour" : `${h} hours`;
  const d = Math.round(h / 24);
  return d === 1 ? "a day" : `${d} days`;
};

/** The machine's own words as the end of a sentence, kept as they are but for a full stop. */
const stop = (t: string): string => (/[.!?]$/.test(t.trim()) ? t.trim() : `${t.trim()}.`);

/** " (node:22)": which image, when it said. */
const imageName = (m: Machine): string => ((m.image ?? "") === "" ? "" : ` (${m.image})`);

const heard = (m: Machine, sinceRead: number): number => ((m.seen_secs ?? -1) < 0 ? -1 : (m.seen_secs ?? 0) + sinceRead);

/** Where its sessions go when it can't run them: on another machine, or they wait for it. */
const goOn = (seen: Seen): string => (seen.elsewhere ? "Its sessions go on on another machine at their next prompt." : "Its sessions wait for it, as no other machine may take them.");

/** The sentence a machine is said by, first: its first reason, or that it's well. */
export const stateSentence = (m: Machine, seen: Seen): { readonly words: string; readonly trouble: boolean } => {
  const first = reasons(m)[0];
  const ago = heard(m, seen.sinceRead);
  switch (first) {
    case "removing":
      return { words: "Being removed: its sessions are saved and stopped. It's cut off within the hour, and what it didn't save stays on it.", trouble: true };
    case "version":
      return { words: `It takes no new work: it runs ${(m.version ?? "") === "" ? "another version" : m.version}, and this server ${seen.server === "" ? "another" : seen.server}. ${sentence(m.version_problem ?? "")}`, trouble: true };
    case "never":
      return { words: "Paired, but never heard from. Is mend-node running on it?", trouble: true };
    case "away":
      return { words: `${ago < 0 ? "Not heard from since it was paired" : `Not heard from for ${span(ago)}`}. What it hadn't saved is only on it. ${goOn(seen)}`, trouble: true };
    case "image_failed":
      return { words: `It couldn't prepare its workspace image${imageName(m)}${(m.image_why ?? "") === "" ? "." : `: ${stop(m.image_why ?? "")}`} It tries again by itself, and takes no new session until it has it.`, trouble: true };
    case "image_preparing":
      return { words: `Getting its workspace image${imageName(m)} ready: it takes a new session once it has it.${(m.image_why ?? "") === "" ? "" : ` ${sentence(m.image_why ?? "")}`}`, trouble: false };
    case "drained":
      return { words: `Drained: it takes nothing new. Sessions that were on it were saved. ${goOn(seen)}`, trouble: false };
    case "memory":
      return { words: `Short of room: ${bytes((m.free_memory_mib ?? 0) * 1024 * 1024)} of memory free, and sessions here need ${bytes((m.min_memory_mib ?? 0) * 1024 * 1024)}.`, trouble: true };
    case "disk":
      return { words: `Short of room: ${bytes((m.free_disk_mib ?? 0) * 1024 * 1024)} of disk free, and sessions here need ${bytes((m.min_disk_mib ?? 0) * 1024 * 1024)}.`, trouble: true };
    case "full":
      return { words: `Full: it runs ${m.sessions ?? 0} of the ${limitOf(m)} sessions it runs at once. A new one goes elsewhere, or waits.`, trouble: false };
    default:
      return { words: isIn(m, "connected") ? "Connected." : sentence(m.state), trouble: false };
  }
};

/** The facts below the sentence: the other reasons, then what it runs and has, each saying when. */
export const facts = (m: Machine, seen: Seen): ReadonlyArray<string> => {
  const out: string[] = [];
  const rest = reasons(m).slice(1);
  const ago = heard(m, seen.sinceRead);
  for (const r of rest) {
    if (r === "away") out.push(`${ago < 0 ? "Not heard from since it was paired" : `Not heard from for ${span(ago)}`}.`);
    else if (r === "drained") out.push("Drained: it takes nothing new.");
    // "full" isn't said again: the line of what it runs says so.
    else if (r === "memory") out.push(`Short of memory: ${bytes((m.free_memory_mib ?? 0) * 1024 * 1024)} free.`);
    else if (r === "disk") out.push(`Short of disk: ${bytes((m.free_disk_mib ?? 0) * 1024 * 1024)} free.`);
    else if (r === "version") out.push(sentence(m.version_problem ?? ""));
    else if (r === "never") out.push("Never heard from.");
    else if (r === "image_failed") out.push(`Its workspace image couldn't be prepared${(m.image_why ?? "") === "" ? "." : `: ${stop(m.image_why ?? "")}`} It tries again by itself.`);
    else if (r === "image_preparing") out.push("Getting its workspace image ready.");
  }
  // Another member's machine, as an owner sees it: only what it is, whose, and when it was last heard.
  if (m.limited === true) return ago >= 0 ? [`Last heard ${secsAgo(ago)}.`] : [];
  const limit = limitOf(m);
  if (!isIn(m, "never")) out.push(limit > 0 ? `Runs ${m.sessions ?? 0} of the ${limit} sessions it runs at once${(m.running ?? 0) > 0 ? `, ${m.running} with a turn going` : ""}.` : `Runs ${m.sessions ?? 0} sessions.`);
  const sb = standbyLine(m);
  if (sb !== null) out.push(sb);
  const said = (m.reported_secs ?? -1) < 0 ? -1 : (m.reported_secs ?? 0) + seen.sinceRead;
  if (said >= 0 && (m.free_memory_mib ?? -1) >= 0) out.push(`${bytes((m.free_memory_mib ?? 0) * 1024 * 1024)} memory and ${bytes((m.free_disk_mib ?? 0) * 1024 * 1024)} disk free, said ${secsAgo(said)}.`);
  if (ago >= 0 && isIn(m, "connected")) out.push(`Last heard ${secsAgo(ago)}${(m.addr ?? "") === "" ? "" : `, from ${m.addr}`}.`);
  if (m.image_state === "ready" && (m.image ?? "") !== "") out.push(`Workspace image ${m.image}, ready.`);
  const what = [m.platform ?? "", (m.version ?? "") === "" ? "" : `mend-node ${m.version}`].filter((x) => x !== "").join(", ");
  if (what !== "") out.push(`${what}.`);
  return out;
};

/**
 * Whether a session can go on elsewhere when this machine can't run it: another machine the
 * person may use, connected and taking work. One person's sessions never go to another's machine.
 */
export const elsewhereFor = (all: ReadonlyArray<Machine>, m: Machine): boolean => all.some((o) => o.id !== m.id && !o.limited && reasons(o).length === 0 && isIn(o, "connected"));

/** Where a machine stands in the list: in trouble first, then drained or full, then the rest. */
const rank = (m: Machine): number => {
  const r = reasons(m);
  return r.some((x) => TROUBLE.has(x)) ? 0 : r.length > 0 ? 1 : 2;
};

/** The machines in trouble first, then those drained or full, then the rest, each by name. */
export const ordered = (all: ReadonlyArray<Machine>): ReadonlyArray<Machine> => [...all].sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name));

/** What a change to a machine says when it's refused. */
export const changeRefusal = (f: Failure): Words => {
  if (f.kind === "refused" && f.code === "removing") return { title: "It's being removed.", detail: "A machine being removed can't take sessions again." };
  if (f.kind === "refused" && f.code === "invalid") return { title: "That can't be set.", detail: sentence(f.message) };
  return failureWords(f, "The change");
};
