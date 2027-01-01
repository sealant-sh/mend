import type { Failure } from "#/api/client.ts";
import type { ProjectDeletion } from "#/api/generated.ts";

import { failureWords, sentence, type Words } from "./words.ts";

/**
 * What a project's page says of renaming it, moving a repository to a new address, and deleting it
 * (docs/blood-projects.md). The server decides each again: what it refuses is said in its words.
 */

export type DeletionSession = NonNullable<ProjectDeletion["each"]>[number];

/** At most this many of a deletion's sessions are listed; the rest are counted. */
export const SESSIONS_SHOWN = 8;

/** What is never touched by a deletion, said where it is asked and in the dialog. */
export const NOT_TOUCHED = "The repository itself isn't touched: branches and pull requests already pushed stay.";

/** The store's own last words for each session, which the dialog says once for all of them. */
const STAYS = /\s*Branches already landed or exported to the project's repository are yours and stay\.\s*$/;

const count = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;

/** A session's words of what goes with it, without the sentence said once for all. */
export const lostWords = (e: DeletionSession): string => sentence(e.lost.replace(STAYS, ""));

/**
 * The sessions a deletion lists: those with changes never pushed first, as the server orders the
 * rest, at most `max` of them, and how many more there are.
 */
export const listed = (each: ReadonlyArray<DeletionSession>, max = SESSIONS_SHOWN): { readonly shown: ReadonlyArray<DeletionSession>; readonly more: number; readonly hidden: ReadonlyArray<DeletionSession> } => {
  const ordered = [...each.filter((e) => e.unlanded === true), ...each.filter((e) => e.unlanded !== true)];
  return { shown: ordered.slice(0, max), more: Math.max(0, ordered.length - max), hidden: ordered.slice(max) };
};

/** What goes with the project, in one sentence. */
export const goesWith = (sessions: number): string =>
  sessions === 0
    ? "It goes with its variables and secrets. It has no sessions."
    : sessions === 1
      ? "It goes with its variables and secrets, and its 1 session: its conversation, changes and saves, for everyone in it."
      : `It goes with its variables and secrets, and its ${sessions} sessions: their conversations, changes and saves, for everyone in them.`;

/** Another person's sessions in the project, which go with it. */
export const othersWords = (who: string, sessions: number): string => (sessions === 1 ? `${who} has 1 session in it. It goes too.` : `${who} has ${sessions} sessions in it. They go too.`);

/** The sessions not listed: how many, and how many of them have changes never pushed. */
export const moreWords = (hidden: ReadonlyArray<DeletionSession>): string => {
  const unlanded = hidden.filter((e) => e.unlanded === true).length;
  return unlanded === 0 ? `And ${hidden.length} more.` : `And ${hidden.length} more, ${unlanded} with changes never pushed.`;
};

/** The store's words of why a session keeps its project from being deleted now, in the console's. */
const BUSY: ReadonlyArray<readonly [string, string]> = [
  ["a turn of it is running: stop it first (mend stop)", "a turn of it is running. Stop it from its page, then check again."],
  ["a landing of it is under way: wait for it to end (mend land shows it), then delete", "a landing of it is under way. Wait for it to end, then check again."],
];

/** Why the project can't be deleted now: the session it is about, when the words name one the preview lists, and why. */
export const busyWords = (busy: string, each: ReadonlyArray<DeletionSession>): { readonly session: DeletionSession | null; readonly why: string } => {
  const e = each.find((x) => busy.startsWith(`${x.label}: `)) ?? null;
  const rest = e === null ? busy : busy.slice(e.label.length + 2);
  const said = BUSY.find(([store]) => rest === store)?.[1] ?? sentence(rest.replace(/\s*\(mend [^)]*\)/g, ""));
  return { session: e, why: said };
};

/** A sentence of the server's that may begin with an address someone typed: capitalised only when it doesn't. */
const saidAsIs = (words: string): string => (/^[a-z][a-z0-9+.-]*:\/\//i.test(words) ? (words.endsWith(".") ? words : `${words}.`) : sentence(words));

/** The button that deletes, saying what goes. */
export const deleteWords = (name: string, sessions: number): string => (sessions === 0 ? `Delete ${name}` : `Delete ${name} and ${count(sessions, "session", "sessions")}`);

/** Where a person lands, said once: what was deleted. */
export const deletedWords = (name: string, sessions: number): string => (sessions === 0 ? `Deleted ${name}.` : `Deleted ${name} and its ${count(sessions, "session", "sessions")}.`);

/** A refused deletion, in the server's words; `changed` when the preview is to be read again. */
export const deletionRefusal = (f: Failure): Words & { readonly changed: boolean } => {
  if (f.kind === "refused") {
    switch (f.code) {
      case "changed":
        return { title: "It changed while you were looking.", detail: "Nothing was deleted. Here is what would go now.", changed: true };
      case "busy":
      case "unsaved":
        return { title: "Nothing was deleted.", detail: sentence(f.message), changed: false };
    }
    if (f.status === 403) return { title: "Only the project's creator, or an owner of the organization, deletes it.", detail: "Nothing was deleted.", changed: false };
  }
  return { ...failureWords(f, "Deleting the project"), changed: false };
};

/** A refused rename, in the server's words. */
export const renameRefusal = (f: Failure): Words => {
  if (f.kind === "refused" && f.code === "invalid") return { title: "That name can't be used.", detail: sentence(f.message) };
  if (f.kind === "refused" && f.status === 403) return { title: "Only the project's creator, or an owner of the organization, renames it.", detail: "Its name is as it was." };
  return failureWords(f, "Renaming the project");
};

/** A refused address, in the console's words around the address typed (`url`), or the server's; `login` when a Git login would let it be read. */
export const addressRefusal = (f: Failure, url = ""): Words & { readonly login: boolean } => {
  if (f.kind === "refused") {
    switch (f.code) {
      case "invalid":
        return { title: "That address can't be used.", detail: saidAsIs(f.message), login: false };
      case "not_readable":
        return { title: "The new address can't be read.", detail: `Mend can't read ${url === "" ? "it" : url} with your Git login for that host, or without one. Connect one that reads it, or check the address. Nothing was changed.`, login: true };
      case "unreached":
        return { title: "The address is as it was.", detail: `The server couldn't reach ${url === "" ? "it" : url}. For a forge on your own network, the server's operator names it with --forge-host.`, login: false };
      case "too_large":
        return { title: "Its history couldn't be looked through.", detail: saidAsIs(f.message), login: true };
      case "no_shared_history":
      case "unchecked":
      case "moved":
      case "landing":
        return { title: "The address is as it was.", detail: saidAsIs(f.message), login: false };
      case "no_logins":
        return { title: "This server can't check a new address.", detail: sentence(f.message), login: false };
    }
    if (f.status === 403) return { title: "Only an owner of the organization, or the project's creator, changes its address.", detail: "The address is as it was.", login: false };
  }
  return { ...failureWords(f, "Changing the address"), login: false };
};
