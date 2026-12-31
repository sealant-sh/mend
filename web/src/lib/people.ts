import type { Failure } from "#/api/client.ts";
import type { Invitation, Org } from "#/api/generated.ts";

import { failureWords, sentence, type Words } from "./words.ts";

/**
 * The organization's people in words (docs/blood-access.md, "Organizations"). Two people may share
 * a name, so a person is always said with their login beside it, in a list and in a question.
 */

export type Member = Org["members"][number];

/** A person as a question can name them: "Ada Lovelace (ada2)". */
export const who = (m: { readonly name: string; readonly login?: string }): string => ((m.login ?? "") === "" ? m.name : `${m.name} (${m.login})`);

export const roleWord = (role: string): string => (role === "owner" ? "Owner" : role === "member" ? "Member" : sentence(role));

/** What an invitation's state is, in a word. */
export const invitationState = (i: Invitation): string => {
  switch (i.state) {
    case "open":
      return "Waiting";
    case "accepted":
      return "Accepted";
    case "revoked":
      return "Revoked";
    case "expired":
      return "Expired";
  }
  return sentence(i.state);
};

/**
 * What removing someone does, said before it's done: their sessions, their private projects,
 * their machines, their logins and keys; then what can be undone.
 */
export const removalWords = (org: string): ReadonlyArray<string> => [
  "Their sessions are saved and stopped now, never discarded, and prompts of theirs still queued are dropped. Everyone who sees a session's project can still read it.",
  "Their private projects stay, unseen; an owner can take one over.",
  "Their own machines take no new work, and are cut off in an hour; what those didn't save stays on them.",
  `Their logins in running workspaces end at once, and their access keys for ${org} are revoked.`,
  "They can be invited again: they come back with their login and password, but not their old access keys.",
];

/** What leaving does, said to the person who leaves. */
export const leavingWords = (org: string): ReadonlyArray<string> => [
  `Your sessions in ${org} are saved and stopped now, never discarded. Everyone who sees their projects can still read them.`,
  "Your private projects stay, unseen; an owner can take one over.",
  "Your own machines take no new work, and are cut off in an hour.",
  `Your access keys for ${org} are revoked. To come back, you need a new invitation.`,
];

/** A refusal of a change to the organization's people, and what to do instead. */
export type PeopleRefusal = Words & { readonly fix: "owner" | null };

export const peopleRefusal = (f: Failure, what: string): PeopleRefusal => {
  if (f.kind === "refused") {
    switch (f.code) {
      case "last_owner":
        return { title: "An organization keeps at least one owner.", detail: "Make someone else an owner first.", fix: "owner" };
      case "only_organization":
        // Only leaving meets it: no one leaves their only organization themselves.
        return { title: "This is your only organization.", detail: "Ask one of its owners to remove you instead.", fix: null };
      case "forbidden":
        return { title: "Only the organization's owners do that.", detail: sentence(f.message), fix: null };
      case "invalid":
        return { title: "That can't be done as it is.", detail: sentence(f.message), fix: null };
    }
  }
  return { ...failureWords(f, what), fix: null };
};
