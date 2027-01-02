import type { Failure } from "#/api/client.ts";
import type { AccountDeleted, AccountDeletion, OrgDeleted, OrgDeletion } from "#/api/generated.ts";

import { failureWords, sentence, type Words } from "./words.ts";

/**
 * Pure copy, blocker checks, and refusal wording for deleting an account or an organization
 * (`docs/blood-deletion.md`). Both use a two-step preview-and-confirm flow matching project
 * deletion (`project-actions.ts`).
 */

const count = (n: number, one: string, many: string): string => `${n.toLocaleString("en")} ${n === 1 ? one : many}`;

/** Strip CLI-only hints like `(mend stop)` or `(`mend org delete`)` from server messages. */
const stripCli = (text: string): string => text.replace(/\s*\(`?mend [^)]*`?\)/g, "").trim();

const joinNames = (names: ReadonlyArray<string>): string => {
  if (names.length <= 1) return names[0] ?? "";
  if (names.length === 2) return `${names[0]} and ${names[1]}`;
  return `${names.slice(0, -1).join(", ")}, and ${names[names.length - 1]}`;
};

export interface DeletionBlocker {
  readonly kind: "last_operator" | "sole_owner" | "last_organization" | "busy";
  readonly title: string;
  readonly detail: string;
}

/** Reasons an account cannot be deleted right now, in the order to act on them. */
export const accountBlockers = (d: AccountDeletion, self: boolean): ReadonlyArray<DeletionBlocker> => {
  const out: DeletionBlocker[] = [];
  if (d.last_operator === true) {
    out.push({
      kind: "last_operator",
      title: self ? "You are this server's only operator." : "This account is this server's only operator.",
      detail: "Make another account an operator first so someone can still run the server.",
    });
  }
  const sole = d.sole_owner_orgs ?? [];
  if (sole.length > 0) {
    const names = joinNames(sole.map((o) => o.name));
    out.push({
      kind: "sole_owner",
      title: self
        ? sole.length === 1
          ? `You are the only owner of ${names}.`
          : `You are the only owner of ${sole.length} organizations.`
        : sole.length === 1
          ? `This account is the only owner of ${names}.`
          : `This account is the only owner of ${sole.length} organizations.`,
      detail:
        sole.length === 1
          ? `Add another owner to ${names}, or delete it first.`
          : `Add another owner to ${names}, or delete them first.`,
    });
  }
  if (out.length === 0 && (d.busy ?? "") !== "") {
    out.push({
      kind: "busy",
      title: "It can't be deleted now.",
      detail: sentence(stripCli(d.busy ?? "")),
    });
  }
  return out;
};

/** Honest summary lines of what deleting an account does. */
export const accountImpacts = (d: AccountDeletion, self: boolean): ReadonlyArray<string> => {
  const out: string[] = [];
  if (d.private_projects > 0 || d.private_sessions > 0) {
    const parts: string[] = [];
    if (d.private_projects > 0) parts.push(count(d.private_projects, "private project", "private projects"));
    if (d.private_sessions > 0) parts.push(count(d.private_sessions, "private session", "private sessions"));
    out.push(`${parts.join(" and ")} ${d.private_projects + d.private_sessions === 1 ? "is" : "are"} deleted permanently, with variables, secrets, and saves.`);
  } else {
    out.push("No private projects or private sessions to delete.");
  }
  if (d.shared_sessions > 0) {
    out.push(`${count(d.shared_sessions, "session", "sessions")} in shared projects ${d.shared_sessions === 1 ? "is" : "are"} stopped and saved, and ${d.shared_sessions === 1 ? "stays" : "stay"} for ${d.shared_sessions === 1 ? "its organization" : "their organizations"}.`);
  }
  if (d.personal_machines > 0) {
    out.push(`${count(d.personal_machines, "personal machine", "personal machines")} ${d.personal_machines === 1 ? "is" : "are"} drained and removed.`);
  }
  out.push(
    self
      ? "Your memberships, access keys, browser sign-ins, and agent and Git logins end immediately. Your login becomes free for future accounts."
      : "Their memberships, access keys, browser sign-ins, and agent and Git logins end immediately. Their login becomes free for future accounts.",
  );
  return out;
};

/** What the person types to confirm deleting an account: its login when set, else its name. */
export const accountConfirmTarget = (d: AccountDeletion): string => ((d.login ?? "") !== "" ? (d.login ?? d.name) : d.name);

export type DeletionRefusal = Words & { readonly changed: boolean; readonly wrongPassword: boolean };

/** A refused account deletion, in plain words. */
export const accountDeletionRefusal = (f: Failure, self: boolean): DeletionRefusal => {
  if (f.kind === "refused") {
    switch (f.code) {
      case "wrong_password":
        return { title: "That isn't your current password.", detail: "Nothing was deleted. Check your password and try again.", changed: false, wrongPassword: true };
      case "changed":
        return { title: "The account changed while you were looking.", detail: "Nothing was deleted. Here is what would go now.", changed: true, wrongPassword: false };
      case "sole_owner":
        return { title: "Nothing was deleted.", detail: sentence(stripCli(f.message)), changed: true, wrongPassword: false };
      case "last_operator":
        return { title: "This is the server's only operator.", detail: "Nothing was deleted. Make another account an operator first.", changed: true, wrongPassword: false };
      case "operator":
        return { title: "An operator's account can't be deleted here.", detail: "Nothing was deleted.", changed: false, wrongPassword: false };
      case "busy":
      case "unsaved":
        return { title: "Nothing was deleted.", detail: sentence(stripCli(f.message)), changed: true, wrongPassword: false };
      case "short_of_memory":
        return { title: "Mend couldn't check your password just now.", detail: sentence(f.message), changed: false, wrongPassword: false };
    }
    if (f.status === 503 && f.code === "busy") {
      return { title: "Mend couldn't check your password just now.", detail: sentence(f.message), changed: false, wrongPassword: false };
    }
    if (f.status === 403) {
      return {
        title: self ? "Sign in with your password to delete your account." : "Only this server's operator deletes accounts, signed in with their password.",
        detail: "Nothing was deleted.",
        changed: false,
        wrongPassword: false,
      };
    }
  }
  return { ...failureWords(f, self ? "Deleting your account" : "Deleting the account"), changed: false, wrongPassword: false };
};

/** Status sentence shown after an operator deletes an account. */
export const accountDeletedWords = (label: string, r: AccountDeleted): string => {
  const gone: string[] = [];
  if (r.private_projects > 0) gone.push(count(r.private_projects, "private project", "private projects"));
  if (r.private_sessions > 0) gone.push(count(r.private_sessions, "private session", "private sessions"));
  if (r.personal_machines > 0) gone.push(count(r.personal_machines, "personal machine", "personal machines"));
  return gone.length === 0 ? `Deleted ${label}.` : `Deleted ${label} (${gone.join(", ")}).`;
};

/** Reasons an organization cannot be deleted right now. */
export const orgBlockers = (d: OrgDeletion): ReadonlyArray<DeletionBlocker> => {
  const out: DeletionBlocker[] = [];
  if (d.last_organization === true) {
    out.push({
      kind: "last_organization",
      title: "This is the server's only organization.",
      detail: "Make another organization first so the server keeps at least one.",
    });
  }
  if (out.length === 0 && (d.busy ?? "") !== "") {
    out.push({
      kind: "busy",
      title: "It can't be deleted now.",
      detail: sentence(stripCli(d.busy ?? "")),
    });
  }
  return out;
};

/** Honest summary lines of what deleting an organization does. */
export const orgImpacts = (d: OrgDeletion): ReadonlyArray<string> => {
  const out: string[] = [];
  if (d.projects > 0 || d.sessions > 0) {
    out.push(`${count(d.projects, "project", "projects")} and ${count(d.sessions, "session", "sessions")} are deleted permanently, with their variables, secrets, changes, and saves.`);
  } else {
    out.push("No projects or sessions to delete.");
  }
  if (d.machines > 0) {
    out.push(`${count(d.machines, "machine", "machines")} ${d.machines === 1 ? "is" : "are"} drained and removed.`);
  }
  out.push(
    d.members > 0
      ? `${count(d.members, "member", "members")} lose access to it, and its invitations, access keys, and browser sign-ins end immediately.`
      : "Its invitations, access keys, and browser sign-ins end immediately.",
  );
  out.push("Repositories on Git hosts aren't touched: branches and pull requests already pushed stay.");
  return out;
};

/** A refused organization deletion, in plain words. */
export const orgDeletionRefusal = (f: Failure, asOperator: boolean): DeletionRefusal => {
  if (f.kind === "refused") {
    switch (f.code) {
      case "wrong_password":
        return { title: "That isn't your current password.", detail: "Nothing was deleted. Check your password and try again.", changed: false, wrongPassword: true };
      case "changed":
        return { title: "The organization changed while you were looking.", detail: "Nothing was deleted. Here is what would go now.", changed: true, wrongPassword: false };
      case "last_organization":
        return { title: "This is the server's only organization.", detail: "Nothing was deleted. Make another organization first.", changed: true, wrongPassword: false };
      case "busy":
      case "unsaved":
        return { title: "Nothing was deleted.", detail: sentence(stripCli(f.message)), changed: true, wrongPassword: false };
      case "short_of_memory":
        return { title: "Mend couldn't check your password just now.", detail: sentence(f.message), changed: false, wrongPassword: false };
    }
    if (f.status === 503 && f.code === "busy") {
      return { title: "Mend couldn't check your password just now.", detail: sentence(f.message), changed: false, wrongPassword: false };
    }
    if (f.status === 403) {
      return {
        title: asOperator ? "Only this server's operator deletes organizations here, signed in with their password." : "Only an owner of the organization deletes it, signed in with their password.",
        detail: "Nothing was deleted.",
        changed: false,
        wrongPassword: false,
      };
    }
  }
  return { ...failureWords(f, "Deleting the organization"), changed: false, wrongPassword: false };
};

/** Status sentence shown after an operator deletes an organization. */
export const orgDeletedWords = (name: string, r: OrgDeleted): string => {
  if (r.projects === 0 && r.sessions === 0) return `Deleted ${name}.`;
  return `Deleted ${name} (${count(r.projects, "project", "projects")}, ${count(r.sessions, "session", "sessions")}).`;
};
