import type { Landed, PublishAsk, Request } from "./conversation.ts";
import { pathParts, textParts } from "./marks.ts";
import { sentence } from "./words.ts";

/**
 * A `publish` request in words (docs/blood-git-logins.md, 8): the agent called `land` or
 * `pull_request`, and the person says yes to exactly what is shown, or no. Each publish is asked
 * on its own, so the answers are `accept` and `decline` only.
 */

/** One repository's part of a multi-repository publish ask (`land` on a session of several). */
export type PublishPart = NonNullable<PublishAsk["parts"]>[number];

/** Whether a publish opens a pull request, not only pushes a branch. */
export const opensPull = (p: PublishAsk): boolean => p.tool === "pull_request";

/** The yes, in the words of what it does. */
export const yesWords = (p: PublishAsk): string => {
  if (opensPull(p)) return "Open it";
  const parts = p.parts ?? [];
  return parts.length > 1 ? `Push to ${parts.length} repositories` : "Push it";
};

/** The single Git login shared by every part of a multi-repository ask, or null if logins differ or any part uses none. */
export const sharedLogin = (parts: ReadonlyArray<PublishPart>): string | null => {
  if (parts.length === 0) return null;
  const first = parts[0]?.login ?? "";
  if (first === "") return null;
  return parts.every((part) => (part.login ?? "") === first) ? first : null;
};

/** A pull request into a branch that is not the repository's default, which the card marks. */
/** The repository's default branch could not be read when the person was asked: a base left unmarked is no good sign then. */
export const baseDefaultUnread = (p: PublishAsk): boolean => opensPull(p) && p.base_default_unread === true;
export const BASE_DEFAULT_UNREAD = "the repository's default branch could not be read, so whether this is it is not known";
export const baseNotDefault = (p: PublishAsk): boolean => opensPull(p) && (p.base ?? "") !== "" && (p.base_default ?? "") !== "" && p.base !== p.base_default;

/** ", and N more" when a list the ask holds is cut (its count in all is more than it shows), or "". */
export const moreWords = (count: number | undefined, shown: number): string => ((count ?? 0) > shown ? `, and ${((count ?? 0) - shown).toLocaleString("en")} more` : "");

/** What the list of whom an ask would notify is called: a pull request's text and its commits, or a push's commits alone. */
export const notifiesWords = (p: PublishAsk): string => (opensPull(p) ? "It would notify, or close:" : "Its commits' messages would notify, or close:");

/**
 * When the change was saved, on the reader's own clock: "14:02" today, "2 Jan, 14:02" another day
 * this year, "2 Jan 2026, 14:02" before. A time that cannot be read is said as it came.
 */
export const savedAt = (iso: string, now: Date = new Date(), timeZone?: string): string => {
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return iso;
  const at = new Date(t);
  const zone = timeZone === undefined ? {} : { timeZone };
  const day = (d: Date) => new Intl.DateTimeFormat("en-GB", { year: "numeric", month: "short", day: "numeric", ...zone }).format(d);
  const clock = new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit", hour12: false, ...zone }).format(at);
  if (day(at) === day(now)) return clock;
  const year = (d: Date) => new Intl.DateTimeFormat("en-GB", { year: "numeric", ...zone }).format(d);
  const dayMonth = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", ...(year(at) === year(now) ? {} : { year: "numeric" }), ...zone }).format(at);
  return `${dayMonth}, ${clock}`;
};

/** What nobody answering comes to, said beside the buttons. */
export const noAnswerWords = (p: PublishAsk): string => `If nobody answers before the turn ends, nothing is ${opensPull(p) ? "pushed or opened" : "pushed"}.`;

/**
 * The host a repository is on, as a person knows it (`github.com`), from the project's name for it:
 * `github.com/acme/app` or `https://github.com/acme/app`. None for a repository on the server's own
 * disk (`/srv/repos/app`).
 */
export const hostOf = (repository: string): string | null => {
  if (/^https?:\/\//.test(repository)) {
    try {
      return new URL(repository).host;
    } catch {
      return null;
    }
  }
  const first = repository.split("/")[0] ?? "";
  return first.includes(".") ? first : null;
};

/** What the files the forge runs risk: the host may run them on the push, with the repository's secrets. */
export const forgeRunsWords = (repository: string, n: number): string => {
  const host = hostOf(repository) ?? "The repository's host";
  return n === 1 ? `${host} may run this file as soon as it's pushed, with the repository's secrets:` : `${host} may run these files as soon as they're pushed, with the repository's secrets:`;
};

/** How many files the change has in all: `files` may hold fewer (`cut`). A server older than the count gives none. */
export const filesCount = (p: PublishAsk | PublishPart): number => Math.max(p.files_count ?? 0, (p.files ?? []).length);

/** How many of its files the host may run in all: the ask may name fewer (`forge_runs_cut`). */
export const forgeRunsCount = (p: PublishAsk | PublishPart): number => Math.max(p.forge_runs_count ?? 0, (p.forge_runs ?? []).length);

/** When the server couldn't read where the commit's links lead: every file is taken as one the host may run. */
export const linksUnknownWords = (repository: string): string => `The server couldn't read where the commit's links lead, so every file it changes is taken as one ${hostOf(repository) ?? "the repository's host"} may run.`;

/**
 * How many commits the push sends, said only when more than one: and the files earlier ones hold
 * that the change as a whole doesn't, which go too (a file added and removed again).
 */
export const commitsWords = (p: PublishAsk | PublishPart): string | null => {
  const n = p.commits ?? 0;
  if (n <= 1) return null;
  return (p.earlier ?? []).length === 0 ? `It pushes ${n.toLocaleString("en")} commits.` : `It pushes ${n.toLocaleString("en")} commits. Earlier ones hold files that aren't in the change below, and they're pushed too:`;
};

/** Where a pull request's description goes, by its host's name. */
export const descriptionWords = (repository: string): string => `exactly as ${hostOf(repository) ?? "the repository's host"} will get it`;

/**
 * The first mark of a character and the first of a byte in what the card shows, if any: the line
 * that says what marks are names these, never one the ask doesn't hold.
 */
export const firstMarks = (p: PublishAsk): { readonly char: string | null; readonly byte: string | null } => {
  let char: string | null = null;
  let byte: string | null = null;
  const look = (parts: ReadonlyArray<{ readonly text: string; readonly mark: boolean }>) => {
    for (const part of parts) {
      if (!part.mark) continue;
      if (part.text.startsWith("⟨0x")) byte ??= part.text;
      else char ??= part.text;
    }
  };
  look(textParts(p.title ?? ""));
  look(textParts(p.body ?? ""));
  for (const n of p.notifies ?? []) look(textParts(n));
  for (const l of p.links ?? []) {
    look(textParts(l.words));
    look(textParts(l.address));
  }
  for (const e of p.earlier ?? []) look(textParts(e));
  for (const f of [...p.files, ...(p.forge_runs ?? [])]) {
    look(pathParts(f.path, f.path_hex));
    if (f.old_path !== undefined && f.old_path !== "") look(pathParts(f.old_path, f.old_path_hex));
  }
  for (const part of p.parts ?? []) {
    look(textParts(part.name));
    look(textParts(part.repository));
    if ((part.login ?? "") !== "") look(textParts(part.login ?? ""));
    for (const n of part.notifies ?? []) look(textParts(n));
    for (const e of part.earlier ?? []) look(textParts(e));
    for (const f of [...(part.files ?? []), ...(part.forge_runs ?? [])]) {
      look(pathParts(f.path, f.path_hex));
      if (f.old_path !== undefined && f.old_path !== "") look(pathParts(f.old_path, f.old_path_hex));
    }
  }
  for (const s of p.skipped ?? []) look(textParts(s));
  for (const b of p.beside ?? []) look(textParts(b));
  return { char, byte };
};

/** What became of a publish request, in words, and how it reads: still going, done, or gone wrong. Null while it waits. */
export interface Outcome {
  readonly words: string;
  readonly tone: "going" | "plain" | "warning";
}

/**
 * Whether the server's words already say what came of it ("…: nothing was pushed.", "…: nothing
 * was published."): then they are said as they are, with nothing of the console's added after.
 */
export const saysNothingCame = (words: string): boolean => /\bnothing was (pushed|published|opened)\b/i.test(words);

/** The server's words as a clause after "Accepted, but": its first letter small, a host or path as it is. */
const clause = (words: string): string => {
  const t = words.trim();
  return /^[A-Z][a-z]/.test(t) ? t.charAt(0).toLowerCase() + t.slice(1) : t;
};

/** A sentence's end, once. */
const ended = (words: string): string => (/[.!?]$/.test(words.trim()) ? words.trim() : `${words.trim()}.`);

export const publishOutcome = (r: Request, p: PublishAsk, landed: Landed | undefined): Outcome | null => {
  const nothing = opensPull(p) ? "nothing was pushed or opened" : "nothing was pushed";
  const why = (reason: string | undefined) => (reason === undefined || reason.trim() === "" ? "" : `: ${clause(reason).replace(/\.$/, "")}`);
  const reason = landed?.reason ?? "";
  if (r.answer !== null) {
    if (r.answer.by === "server") return { words: `Nobody answered in time: ${nothing}.`, tone: "plain" };
    if (r.answer.decision === "decline") return { words: `Declined: ${nothing}.`, tone: "plain" };
    if (r.answer.decision !== "accept") return { words: r.answer.decision === undefined || r.answer.decision === "" ? "Answered." : `Answered: ${r.answer.decision}.`, tone: "plain" };
    // Accepted: the landing pushes, and says how it ended.
    const parts = p.parts ?? [];
    switch (landed?.state) {
      case undefined:
        return { words: `Accepted: pushing ${p.branch}…`, tone: "going" };
      case "pushed":
        if (parts.length > 1) return { words: `Pushed ${p.branch} to ${parts.length} repositories.`, tone: "plain" };
        return { words: `Pushed ${p.branch} to ${parts.length === 1 ? (parts[0]?.repository ?? p.repository) : p.repository}.`, tone: "plain" };
      case "partial":
        return {
          words: reason === "" ? "Partially landed. Check the Change tab for what pushed and what didn't." : `Partially landed: ${ended(clause(reason))} Check the Change tab for what pushed and what didn't.`,
          tone: "warning",
        };
      case "nothing":
        return { words: `Nothing new to push: ${p.branch} already holds this change.`, tone: "plain" };
      case "refused":
        return { words: saysNothingCame(reason) ? `Accepted, but ${ended(clause(reason))}` : `Accepted, but not pushed${why(reason)}.`, tone: "warning" };
      case "failed":
        return { words: saysNothingCame(reason) ? `Accepted, but ${ended(clause(reason))}` : `Accepted, but the push failed${why(reason)}.`, tone: "warning" };
      default:
        return { words: saysNothingCame(reason) ? ended(sentence(reason)) : `Nothing was pushed${why(reason)}.`, tone: "plain" };
    }
  }
  if (r.closed !== null) {
    if (r.closed === "") return { words: `The request was withdrawn: ${nothing}.`, tone: "plain" };
    return { words: saysNothingCame(r.closed) ? ended(sentence(r.closed)) : `${sentence(r.closed).replace(/\.$/, "")}: ${nothing}.`, tone: "plain" };
  }
  return null;
};
