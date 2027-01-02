import type { AuditPage } from "#/api/generated.ts";

import { sentence } from "./words.ts";

/**
 * The organization's activity (`GET /org/audit`, docs/blood-access.md, "The audit log") in words:
 * one sentence for each action code the API document lists (`AUDIT_ACTIONS`), from the row's
 * details and the names the server reads beside it (`actor_login`, `subject_name`): a person by
 * name and login, a removed one too, never by an id alone; another member's private project as a
 * private project. A code this console has no words for (a newer server's, or an older row's) is
 * shown as it is.
 */

export type AuditEvent = AuditPage["events"][number];

type Detail = Readonly<Record<string, unknown>>;

const detailOf = (e: AuditEvent): Detail => {
  try {
    const v: unknown = JSON.parse(e.detail);
    return typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Detail) : {};
  } catch {
    return {};
  }
};

const text = (d: Detail, k: string): string => (typeof d[k] === "string" ? (d[k] as string) : "");
const num = (d: Detail, k: string): number | null => (typeof d[k] === "number" ? (d[k] as number) : null);

const count = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;

/** Who did it: by name and login; the server when no one did. */
export const actorOf = (e: AuditEvent): string => {
  if (e.actor === "") return "The server";
  return (e.actor_login ?? "") === "" ? e.actor_name : `${e.actor_name} (${e.actor_login})`;
};

const named = (e: AuditEvent): string => e.subject_name ?? "";
const someone = (e: AuditEvent): string => (named(e) === "" ? "someone" : named(e));
// A project the reader doesn't see is another member's private one: its name isn't theirs to read.
const project = (e: AuditEvent): string => (named(e) === "" ? "a private project" : `the project ${named(e)}`);
const machine = (e: AuditEvent): string => (named(e) === "" ? "a machine" : `the machine ${named(e)}`);
const role = (r: string): string => (r === "owner" ? "an owner" : r === "member" ? "a member" : r);
const lasting = (days: number | null): string => (days === null ? "" : days === 0 ? ", which never expires" : `, for ${count(days, "day", "days")}`);

/** Each listed code's sentence, after who did it. */
const SAYS: Readonly<Record<string, (e: AuditEvent, d: Detail) => string>> = {
  "organization.created": (_e, d) => `made the organization${text(d, "name") === "" ? "" : ` ${text(d, "name")}`}.`,
  "organization.renamed": (_e, d) => (text(d, "from") !== "" && text(d, "to") !== "" ? `renamed the organization from ${text(d, "from")} to ${text(d, "to")}.` : "renamed the organization."),
  "organization.limit_set": (_e, d) => `set how many sessions the organization may have open at once to ${num(d, "max_open_sessions") ?? "a new limit"}.`,
  "organization.budget_set": () => "updated the organization's resource budgets, as the server's operator.",
  "organization.deleted": (_e, d) => `deleted the organization${text(d, "name") === "" ? "" : ` ${text(d, "name")}`}.`,
  "invitation.created": (_e, d) => `made an invitation to join as ${role(text(d, "role") || "member")}${lasting(num(d, "days"))}.`,
  "invitation.revoked": () => "revoked an invitation.",
  "invitation.accepted": (_e, d) => `joined by an invitation, as ${role(text(d, "role") || "member")}.`,
  "member.added": (_e, d) => `became ${role(text(d, "role") || "member")} of the organization.`,
  "member.role_changed": (e, d) => (e.actor === e.subject ? `became ${role(text(d, "role"))}${text(d, "by") === "invitation" ? ", by an invitation" : ""}.` : `made ${someone(e)} ${role(text(d, "role"))}.`),
  "member.budget_set": (e) => `updated the resource budgets of ${someone(e)}.`,
  "member.removed": (e, d) => `removed ${someone(e)} from the organization${(num(d, "keys_revoked") ?? 0) > 0 ? `, and their ${count(num(d, "keys_revoked") ?? 0, "access key was", "access keys were")} revoked` : ""}.`,
  "member.left": () => "left the organization.",
  "member.password_reset_issued": (e) => `gave ${someone(e)} a reset link.`,
  "recovery.password_reset_issued": (e) => `gave ${someone(e)} a reset link, as the server's operator.`,
  "account.password_changed": (e, d) => {
    const who = e.actor === e.subject ? "changed their password" : `changed the password of ${someone(e)}`;
    const how = text(d, "why") === "reset link" ? " with a reset link" : text(d, "why") === "set on the server" ? " on the server itself" : "";
    const ended = num(d, "sign_ins_ended") ?? 0;
    return `${who}${how}${ended > 0 ? `; ${count(ended, "other sign-in", "other sign-ins")} ended` : ""}.`;
  },
  "account.disabled": (e) => `disabled the account of ${someone(e)}, as the server's operator.`,
  "account.enabled": (e) => `enabled the account of ${someone(e)} again, as the server's operator.`,
  "account.deleted": (e, d) => (text(d, "by") === "operator" ? `deleted the account of ${someone(e)}, as the server's operator.` : "deleted their account."),
  "access_key.created": (_e, d) => {
    const how = text(d, "by") === "invitation" ? " when they joined" : text(d, "by") === "approval" ? " by approving mend login" : "";
    const key = text(d, "name") === "" ? "an access key" : `the access key “${text(d, "name")}”`;
    return `made ${key}${how}${lasting(num(d, "days"))}.`;
  },
  "access_key.revoked": (e) => (named(e) === "" ? "revoked one of their access keys." : `revoked the access key “${named(e)}”.`),
  "project.visibility_changed": (e, d) => (d["shared"] === true ? `shared ${project(e)} with the organization.` : `made ${named(e) === "" ? "a project" : `the project ${named(e)}`} private.`),
  // The row holds no name, old or new: who renamed which project, and nothing of what it was.
  "project.renamed": () => "renamed a project.",
  "project.taken_over": (e) => `took over ${project(e)} from the member who made it, who has left.`,
  // The row holds no address, old or new: which repository, and whether its host changed.
  // How many sessions went with it; a private project's name went too, so it is said as one.
  "project.deleted": (e, d) => `deleted ${project(e)}${(num(d, "sessions") ?? 0) > 0 ? ` and its ${count(num(d, "sessions") ?? 0, "session", "sessions")}` : ""}.`,
  "project.repository_changed": (e, d) => `gave the repository of ${project(e)} a new address${d["host_changed"] === true ? ", on another host" : ""}.`,
  "project.network_changed": (e, d) => {
    const mode = text(d, "mode") === "restricted" ? `Restricted, with ${count(num(d, "hosts") ?? 0, "host", "hosts")}` : "Standard";
    return `changed the network policy of ${project(e)} to ${mode}.`;
  },
  // Its name and lane, never a value, which the row does not hold.
  "project.env_changed": (e, d) => {
    const lane = text(d, "lane") === "secret" ? "secret" : "variable";
    const name = text(d, "name");
    const what = text(d, "change");
    const thing = name === "" ? `a ${lane}` : `the ${lane} ${name}`;
    if (what === "removed") return `removed ${thing} from ${project(e)}.`;
    if (what === "changed") return `changed ${thing} of ${project(e)}.`;
    if (what === "moved") return `moved ${name === "" ? "a variable" : `the variable ${name}`} of ${project(e)} to its secrets.`;
    return `added ${thing} to ${project(e)}.`;
  },
  "git_login.consented": (e, d) => `answered whether their Git login may be used for ${project(e)}: ${text(d, "answer") || "answered"}.`,
  // Written when the stop is asked: whether its save then worked is `GET /org/departed`'s to say.
  "session.stopped_no_access": (e) => `stopped a session of ${someone(e)}, who no longer has access to it.`,
  "machine.paired": (_e, d) => `paired the machine ${text(d, "name") || "a machine"}, ${text(d, "whose") === "organization" ? "the organization's" : "their own"}.`,
  "machine.renamed": (_e, d) => (text(d, "name") === "" ? "renamed a machine." : `renamed a machine ${text(d, "name")}.`),
  "machine.drained": (e) => `drained ${machine(e)}: it takes nothing new.`,
  "machine.undrained": (e) => `let ${machine(e)} take work again.`,
  "machine.limited": (e, d) => {
    const s = num(d, "sessions") ?? 0;
    return `changed the limits of ${machine(e)}${s > 0 ? `: ${count(s, "session", "sessions")} at once` : ""}.`;
  },
  "machine.forgotten": (e, d) => `wrote off ${machine(e)}${(num(d, "workspaces_lost") ?? 0) > 0 ? `; what ${count(num(d, "workspaces_lost") ?? 0, "workspace", "workspaces")} on it hadn't saved is lost` : ""}.`,
  "machine.removed": (e) => `removed ${machine(e)}: drained, its workspaces removed, then cut off.`,
  // The destination's kind only: never its host, nor anything of a DSN.
  "server.error_reporting_changed": (_e, d) => (text(d, "to") === "makers" ? "turned this server's error reports on, to the people who make Mend." : text(d, "to") === "own" ? "turned this server's error reports on, to its own Sentry." : "turned this server's error reports off."),
  "machine.cut_off": (e, d) => `cut off ${machine(e)}${text(d, "why") === "" ? "" : `: ${text(d, "why")}`}.`,
  // That a terminal opened and closed, how long and how much: never what was typed or shown.
  "terminal.opened": () => "opened a terminal in their session's workspace.",
  "terminal.closed": (_e, d) => {
    if (text(d, "why") === "never_connected") return "asked for a terminal that never connected.";
    const secs = num(d, "seconds") ?? 0;
    const mins = Math.round(secs / 60);
    const long = secs < 60 ? count(secs, "second", "seconds") : count(mins, "minute", "minutes");
    return `closed a terminal after ${long}${text(d, "why") === "access" ? ", their access having ended" : ""}.`;
  },
  "ssh.opened": () => "opened an SSH tunnel to their session's workspace.",
  "ssh.closed": (_e, d) => {
    if (text(d, "why") === "never_connected") return "asked for an SSH tunnel that never connected.";
    const secs = num(d, "seconds") ?? 0;
    const mins = Math.round(secs / 60);
    const long = secs < 60 ? count(secs, "second", "seconds") : count(mins, "minute", "minutes");
    return `closed an SSH tunnel after ${long}${text(d, "why") === "access" ? ", their access having ended" : ""}.`;
  },
  // An agent's call of Mend's tools, in words of the server's fixed list: never what the agent or a forge wrote.
  "agent.tool_called": (_e, d) => {
    const tool = text(d, "tool") === "pull_request" ? "open a pull request" : "land its work";
    const outcome = text(d, "outcome");
    if (outcome === "more") return `had their agent call Mend's tools ${count(num(d, "count") ?? 0, "more time", "more times")} in one turn.`;
    const came = ({
      refused: "which was refused",
      there: "and was shown the one already open",
      declined: "which they declined",
      no_answer: "which nobody answered in time",
      turn_over: "whose turn ended first",
      gone: "which the agent gave up",
      pushed: "which pushed its branch",
      nothing: "with nothing new to push",
      opened: "which opened it",
      pushed_no_pull: "which pushed its branch, though the forge made no pull request",
      failed: "which failed",
    } as Record<string, string>)[outcome] ?? "which ended";
    return `had their agent ask to ${tool}, ${came}.`;
  },
};

/** Whether this console has words for `code`. */
export const hasWords = (code: string): boolean => Object.hasOwn(SAYS, code);

/** A row in one sentence: who, then what, from its details; a code with no words, as it is. */
export const activityWords = (e: AuditEvent): string => {
  const who = actorOf(e);
  const says = SAYS[e.action];
  if (says === undefined) return `${who}: ${e.action}`;
  return sentence(`${who} ${says(e, detailOf(e))}`);
};
