import { call, type Failure, type Result } from "#/api/client.ts";
import { conforms } from "#/api/conforms.ts";
import { type Landing, type PullRequest, type PullRequestPreview, SCHEMAS } from "#/api/generated.ts";

import { failureWords, sentence, type Words } from "./words.ts";

/**
 * Landing a session's change and asking for its pull request, in words (docs/blood-git-logins.md,
 * PR 3 and PR 5). Each refusal has a title of the console's and the server's own words beside it,
 * and says what fixes it: a Git login connected, or the person's login allowed for the project.
 */

/** What a refusal says, what fixes it, and whether asking the same again is safe and may go. */
export type Refusal = Words & { readonly fix: "logins" | "allow" | null; readonly again: boolean };

const plain = (title: string, detail: string): Refusal => ({ title, detail, fix: null, again: false });

/** A Git login's refusal: the same for a landing and a pull request, decided as a push is. */
const gitRefusal = (code: string): Refusal | null => {
  switch (code) {
    case "git_login":
      // The server's words name the CLI's command; here the way is the link below.
      return { title: "Connect a Git login first.", detail: "Mend pushes with your own Git login for this repository's host, and you have none that works there. Connect one, then try again.", fix: "logins", again: false };
    case "git_consent":
      return { title: "May your Git login push to this project's repository?", detail: "Someone else made this project, so Mend pushes with your login only once you allow it.", fix: "allow", again: false };
    case "git_without":
      return { title: "You chose no Git login for this project.", detail: "Nothing is pushed without one. Allow your login to land here.", fix: "allow", again: false };
  }
  return null;
};

/** No answer: the ask may have been taken. Asking again under the same operation id is safe. */
const unanswered = (what: string): Refusal => ({ title: `Mend doesn't know whether the ${what} was asked.`, detail: "The server didn't answer. Trying again is safe: the server takes the same ask once.", fix: null, again: true });

/** A landing that wasn't asked, in words. */
export const landRefusal = (f: Failure): Refusal => {
  if (f.kind === "unreachable") return unanswered("landing");
  if (f.kind === "refused") {
    const git = gitRefusal(f.code);
    if (git !== null) return git;
    switch (f.code) {
      case "no_repository":
        return f.status === 404 && f.message !== "" ? plain("That repository isn't in this session.", sentence(f.message)) : plain("This project has no repository to land into.", "");
      case "no_change":
        return plain("Nothing to land yet.", sentence(f.message));
      case "branch":
        // The server's words name the CLI's flag; here the name is the field above.
        return plain("Name another branch.", `${sentence(f.message.replace(/: name another with --as$/, ""))} Name another above.`);
      case "invalid":
        return plain("That isn't a name Mend takes for a branch.", sentence(f.message));
      case "running":
        return plain("A turn is running.", "Land once it ends: a turn that runs changes the work while it is landed.");
      case "busy":
        return plain("Another landing is under way.", sentence(f.message));
    }
    if (f.status >= 500 || f.status === 429) return { ...failureWords(f, "The landing"), fix: null, again: true };
  }
  return { ...failureWords(f, "The landing"), fix: null, again: false };
};

/** A pull request that wasn't asked, in words. */
export const pullRefusal = (f: Failure): Refusal => {
  if (f.kind === "unreachable") return unanswered("pull request");
  if (f.kind === "refused") {
    const git = gitRefusal(f.code);
    if (git !== null) return git;
    switch (f.code) {
      case "several":
        return plain("Choose a repository first.", sentence(f.message));
      case "no_repository":
        return plain("That repository isn't in this session.", sentence(f.message));
      case "no_landing":
        return plain("No landing has pushed yet.", "Land the change first: a pull request is made from the branch a landing pushed.");
      case "not_github":
        return plain("Mend makes these on GitHub and GitLab only.", sentence(f.message));
      case "invalid":
        return plain("That can't be asked.", sentence(f.message));
    }
    if (f.status >= 500 || f.status === 429) return { ...failureWords(f, "The pull request"), fix: null, again: true };
  }
  return { ...failureWords(f, "The pull request"), fix: null, again: false };
};

/** A landing still going: the lander moves it on its own. */
export const going = (l: Landing): boolean => l.state === "marking" || l.state === "deriving" || l.state === "committing" || l.state === "asking" || l.state === "pushing";

/** A pull request still there on its forge, being asked for, or being merged: the one there for its landing. */
export const live = (p: PullRequest): boolean => p.state === "asked" || p.state === "open" || p.state === "merging";

export type LandingPart = NonNullable<Landing["parts"]>[number];

/** A landing part still going: waiting, ready to push, or pushing now. */
export const partGoing = (p: LandingPart): boolean => p.state === "pending" || p.state === "ready" || p.state === "pushing";

/** A landing part's state in plain words. */
export const PART_STATE: Readonly<Record<string, string>> = {
  pending: "Pending",
  ready: "Ready",
  pushing: "Pushing",
  pushed: "Pushed",
  nothing: "Nothing new",
  gone: "Removed",
  refused: "Not landed",
  declined: "Declined",
  failed: "Failed",
};

export const partState = (p: LandingPart): string => PART_STATE[p.state] ?? sentence(p.words);

/**
 * Whether a pull request may be asked from landing `l`: one that pushed to a repository on a forge
 * (by URL; a repository on the server's own disk has none), with none live for it already.
 * Multi-repository landings (`parts` non-empty) ask per pushed part instead (`partPullable`).
 */
export const pullable = (l: Landing, pulls: ReadonlyArray<PullRequest>): boolean => (l.parts ?? []).length === 0 && l.state === "pushed" && /^https?:\/\//.test(l.repository ?? "") && !pulls.some((p) => p.landing === l.id && live(p));

/**
 * Whether a pull request may be asked for one pushed repository part of a multi-repository landing:
 * works on both `pushed` and `partial` landings, once that part pushed to a forge URL with no live
 * pull request for `(landing, repository)`.
 */
export const partPullable = (l: Landing, part: LandingPart, pulls: ReadonlyArray<PullRequest>): boolean =>
  (l.state === "pushed" || l.state === "partial") &&
  part.state === "pushed" &&
  /^https?:\/\//.test(part.url ?? "") &&
  !pulls.some((p) => p.landing === l.id && (p.repository_name ?? "") === part.repository && live(p));

/**
 * Groups pull requests by `repository_name`, in `order` (from the session's repositories) followed
 * by any other repository names in appearance order. Returns `null` when no pull request names a
 * repository (single-repository sessions stay flat).
 */
export const groupPullRequests = (pulls: ReadonlyArray<PullRequest>, order: ReadonlyArray<string> = []): ReadonlyArray<{ readonly repository: string; readonly pulls: ReadonlyArray<PullRequest> }> | null => {
  if (!pulls.some((p) => (p.repository_name ?? "") !== "")) return null;
  const byRepo = new Map<string, PullRequest[]>();
  for (const p of pulls) {
    const name = p.repository_name ?? "";
    const list = byRepo.get(name) ?? [];
    list.push(p);
    byRepo.set(name, list);
  }
  const names: string[] = [];
  for (const name of order) if (byRepo.has(name) && !names.includes(name)) names.push(name);
  for (const name of byRepo.keys()) if (!names.includes(name)) names.push(name);
  return names.map((repository) => ({ repository, pulls: byRepo.get(repository) ?? [] }));
};

/** A commit's short name, as git shows it. */
export const shortCommit = (commit: string): string => commit.slice(0, 7);

/** A landing's state in a word, once it is done; one going says what it does in the server's words. */
export const LANDED: Readonly<Record<string, string>> = { pushed: "Pushed", partial: "Partially landed", nothing: "Nothing new", refused: "Not landed", declined: "Declined", failed: "Failed" };

export const landingState = (l: Landing): string => LANDED[l.state] ?? sentence(l.words);

/** A pull request's state in a word. */
export const PULLED: Readonly<Record<string, string>> = { asked: "Asked for", open: "Open", merging: "Merging", merged: "Merged", closed: "Closed", refused: "Refused", failed: "Failed" };

export const pullState = (p: PullRequest): string => (p.state === "asked" ? `Asked of ${forgeName(forgeOf(p))}` : (PULLED[p.state] ?? sentence(p.state)));

const resolve = (ref: string) => SCHEMAS[ref.replace("#/components/schemas/", "")];

/**
 * What asking for a pull request from landing `landing` would send (`GET
 * /sessions/{id}/pull-requests/preview`): the agent's own commits' words, or Mend's (`from:
 * "mend"`), into `base` or the repository's default branch. An ask with no title or body sends
 * exactly these.
 */
export const readPreview = (session: string, landing: string, base: string, repository = ""): Promise<Result<PullRequestPreview>> => {
  const schema = SCHEMAS["PullRequestPreview"];
  const params = [`landing=${encodeURIComponent(landing)}`, `base=${encodeURIComponent(base)}`, ...(repository === "" ? [] : [`repository=${encodeURIComponent(repository)}`])];
  const query = `?${params.join("&")}`;
  return call<PullRequestPreview>(`/sessions/${encodeURIComponent(session)}/pull-requests/preview${query}`, (v) => (schema === undefined ? "no schema" : conforms(v, schema, resolve)));
};

/**
 * What an ask sends as the description: as it stands, none for one left empty (GitHub allows
 * it), once the person or the preview has set it. Left out, so the server sends its own words,
 * whenever neither has: the preview still being read, or not read at all, and the field untouched.
 */
export const draftBody = (body: string, previewFilled: boolean, touched: boolean): string | undefined => (!previewFilled && !touched ? undefined : body);

/** What a description left empty says it sends: the server's words only when it is left out. */
export const bodyNote = (from: "commits" | "mend" | null, serverFills: boolean): string => (serverFills ? emptyWords(from) : "Left empty, it goes with no description.");

/** Whose words the server sends in place of a field left empty, by the preview's `from`. */
export const emptyWords = (from: "commits" | "mend" | null): string =>
  from === "mend" ? "Left empty, Mend's own words are sent." : from === "commits" ? "Left empty, the agent's own words are sent." : "Left empty, the agent's own words are sent, or Mend's when it has none.";

/** The forge a pull request is on: GitHub when it names none (a server older than GitLab's). */
export const forgeOf = (p: { readonly forge?: string }): "github" | "gitlab" => (p.forge === "gitlab" ? "gitlab" : "github");

/** The forge by name, the request by its forge's name, and its number as the forge writes it. */
export const forgeName = (f: "github" | "gitlab"): string => (f === "gitlab" ? "GitLab" : "GitHub");

export const requestNoun = (f: "github" | "gitlab"): string => (f === "gitlab" ? "merge request" : "pull request");

export const numbered = (f: "github" | "gitlab", n: number): string => (f === "gitlab" ? `!${n}` : `#${n}`);

/**
 * The ways a pull request's repository allows to merge it, each with what it does, in the server's
 * words (`ways`): "with a merge commit", "squashed into one commit, then fast-forward". A server
 * older than `ways` gives `methods` alone, and then the way's own name stands.
 */
export const waysOf = (p: PullRequest): ReadonlyArray<{ readonly way: string; readonly words: string }> => p.ways ?? (p.methods ?? []).map((m) => ({ way: m, words: m }));

/** A way's words as a choice: their first letter a capital. */
export const wayChoice = (words: string): string => (words === "" ? words : `${words.charAt(0).toUpperCase()}${words.slice(1)}`);

/** A merge that wasn't asked, in words. */
export const mergeRefusal = (f: Failure): Refusal & { readonly reread: boolean } => {
  if (f.kind === "unreachable") return { ...unanswered("merge"), reread: false };
  if (f.kind === "refused") {
    const git = gitRefusal(f.code);
    if (git !== null) return { ...git, reread: false };
    switch (f.code) {
      // What changed is said once the pull request is read again.
      case "moved":
        return { ...plain("The branch moved since you looked.", "Nothing was merged. Look at it again before you merge."), reread: true };
      case "merge_method":
        return { ...plain("Choose how to merge it.", sentence(f.message)), reread: true };
      case "not_open":
        return { ...plain("It isn't open any more.", sentence(f.message)), reread: true };
      case "not_github":
        return { ...plain("Mend merges these on GitHub and GitLab only.", sentence(f.message)), reread: false };
    }
    if (f.status >= 500 || f.status === 429) return { ...failureWords(f, "The merge"), fix: null, again: true, reread: false };
  }
  return { ...failureWords(f, "The merge"), fix: null, again: false, reread: false };
};

/** What changed on a pull request read again after a merge was refused as moved: its head, or its base. */
export const movedWords = (before: PullRequest, now: PullRequest): string => {
  const was = before.head_sha ?? "";
  const is = now.head_sha ?? "";
  if (now.base !== before.base) return `It goes into ${now.base} now, not ${before.base}.`;
  if (is !== "" && is !== was) return `Its head is ${shortCommit(is)} now, not ${shortCommit(was)} as you saw it.`;
  return "";
};
