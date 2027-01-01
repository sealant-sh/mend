import type { Failure } from "#/api/client.ts";
import type { OperatorOrgList, OperatorPeople } from "#/api/generated.ts";

import { failureWords, sentence, type Words } from "./words.ts";

/**
 * What the server's operator manages, in words (docs/blood-access.md, "The operator"): its
 * organizations, with their counts and limits, and its accounts. None of it reads what an
 * organization holds.
 */

export type OperatorOrg = OperatorOrgList["organizations"][number];
export type Account = OperatorPeople["people"][number];

const count = (n: number, one: string, many: string): string => `${n.toLocaleString("en")} ${n === 1 ? one : many}`;

/** "4 members, 1 owner · 2 sessions open, of at most 10". */
export const orgLine = (o: OperatorOrg): string => {
  const open = count(o.open_sessions, "session open", "sessions open");
  return `${count(o.members, "member", "members")}, ${count(o.owners, "owner", "owners")} · ${o.max_open_sessions < 0 ? `${open}, no limit` : `${open}, of at most ${o.max_open_sessions.toLocaleString("en")}`}`;
};

/** "Ada Lovelace (ada)": an account by name and login. */
export const accountName = (a: Account): string => ((a.login ?? "") === "" ? a.name : `${a.name} (${a.login})`);

/** "In 2 organizations · the operator · disabled". */
export const accountLine = (a: Account): string =>
  [a.organizations === 0 ? "In no organization" : `In ${count(a.organizations, "organization", "organizations")}`, a.operator ? "this server's operator" : "", a.disabled ? "disabled" : ""].filter((x) => x !== "").join(" · ");

/** Letters that don't come apart into a letter and its marks, as they are typed without them. */
const PLAIN: Readonly<Record<string, string>> = { ø: "o", ł: "l", ß: "ss", æ: "ae", œ: "oe", đ: "d", ð: "d", þ: "th", ı: "i" };

/** Text as it is searched: lower case, with no accents, so "olaf" finds Ólafsdóttir and "soren" Søren. */
export const folded = (text: string): string =>
  text
    .toLocaleLowerCase("en")
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .replace(/[øłßæœđðþı]/g, (c) => PLAIN[c] ?? c);

/** The accounts whose name or login has `text` in it, whatever its case or accents; all of them for none. */
export const accountsMatching = (all: ReadonlyArray<Account>, text: string): ReadonlyArray<Account> => {
  const t = folded(text.trim());
  return t === "" ? all : all.filter((a) => folded(a.name).includes(t) || folded(a.login ?? "").includes(t));
};

/** More accounts than this, and the list can be searched. */
export const FIND_FROM = 8;

/** A limit typed in the form: a whole number of sessions, or none for no limit; null when it can't be read. */
export const limitOf = (text: string): number | null => {
  const t = text.trim();
  if (t === "") return -1;
  return /^\d+$/.test(t) && Number(t) <= 1_000_000 ? Number(t) : null;
};

/** The days a first owner's invitation works, as the server keeps them: 1 to 30. */
export const invitationDays = (text: string): number => Math.min(30, Math.max(1, Math.trunc(Number(text)) || 1));

export const operatorRefusal = (f: Failure, what: string): Words => {
  if (f.kind === "refused") {
    switch (f.code) {
      case "operator":
        return { title: "The operator's own account can't be disabled.", detail: "No one could then run the server." };
      case "not_disabled":
        return { title: "That account isn't disabled.", detail: "Someone may have enabled it already; the list is read again." };
      case "forbidden":
        return { title: "Only this server's operator does that, signed in with their password.", detail: sentence(f.message) };
      case "invalid":
        return { title: "That can't be done as it is.", detail: sentence(f.message) };
    }
  }
  return failureWords(f, what);
};
