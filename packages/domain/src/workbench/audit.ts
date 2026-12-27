import { Schema } from "effect";

import { AuditEventId, OrganizationId } from "../ids.ts";
import { Timestamp } from "../timestamp.ts";

/**
 * What an organization's audit log records (docs/adr/0003-organizations-and-tenancy.md): changes to
 * who belongs, who may see what, and what the organization shares. Session activity lives in the
 * session record, not here.
 */
export const AuditAction = Schema.Literals([
  "invitation.created",
  "invitation.revoked",
  "invitation.accepted",
  "member.added",
  "member.role_changed",
  "member.removed",
  "member.left",
  "project.visibility_changed",
  "project.renamed",
  "project.taken_over",
  "project.removed",
  "project.restored",
  "project.purge_started",
  "project.purged",
  // An owner moved a project's environment to one the organization's new runtime runs, in the
  // same step as choosing it (SLNT-796).
  "project.environment_moved",
  "folder.created",
  // `data.name` is the new name, `data.from` the old one.
  "folder.renamed",
  "folder.removed",
  "reference.added",
  "reference.removed",
  "session.shared_control_on",
  "session.shared_control_off",
  // Shared control for one person (docs/adr/0026, decision 7): `data.userId` names them.
  "session.shared_control_granted",
  "session.shared_control_taken_back",
  // The owner ended a session's workspace with captures still pending: work was discarded.
  "session.unsaved_discarded",
  // Mend stopped a session whose owner no longer has access to where it ran (mend#558): a removed
  // member, or a joiner who can no longer see the project. The session's owner is the actor.
  "session.stopped_no_access",
  "member.password_reset_issued",
  "organization.created",
  "organization.renamed",
  // An owner changed the defaults every project in the organization inherits.
  "organization.settings_changed",
  // An owner moved the organization's environment to one its new runtime runs (SLNT-796).
  "organization.environment_moved",
  "recovery.owner_granted",
  "recovery.password_reset_issued",
  // docs/adr/0006-slack.md, "Audit".
  "slack.installed",
  "slack.replaced",
  "slack.removed",
  "slack.settings_changed",
  "slack.link_created",
  "slack.link_removed",
  "slack.session_started",
  "slack.channel_default_set",
  "slack.channel_default_cleared",
  // Organization → Integrations → Linear. The key is never recorded.
  "linear.connected",
  "linear.replaced",
  "linear.disconnected",
  "linear.project_mapped",
  "linear.project_unmapped",
  // Organization → Integrations → Jira. The API token is never recorded.
  "jira.connected",
  "jira.replaced",
  "jira.disconnected",
  "jira.project_mapped",
  "jira.project_unmapped",
  // Organization → Integrations → Sentry. The auth token is never recorded.
  "sentry.connected",
  "sentry.replaced",
  "sentry.disconnected",
  "sentry.agent_writes_allowed",
  "sentry.agent_writes_refused",
  "sentry.project_mapped",
  "sentry.project_unmapped",
  // docs/adr/0007-landing.md, "What Mend records and shows": the owner's credentials pushed, and
  // `gh` spoke as them.
  "change.landed",
  "change.pull_request_refreshed",
  "change.bundle_downloaded",
  // A pull request opened outside Mend was read with the owner's `gh` and recorded.
  "change.pull_request_adopted",
  "worktree.handed_off",
  // A person imported their own Claude or Codex conversation into a session (SLNT-895). The
  // event names the session and how much arrived, never a path or a byte of the conversation.
  "session.conversation_imported",
  // A tool opened a session's page in its own frame (docs/adr/0031): the embed link was redeemed.
  // `data.client` names the tool, `data.frameOrigin` the page that framed it, `data.credential`
  // the kind of credential that minted the link (`session`, `device` or `key`).
  "session.embed_opened",
  // docs/WORKSPACE-SSH.md: a key the workspace SSH gateway accepts for an account was registered,
  // or archived so the gateway refuses it. The subject is the member who holds the key.
  "ssh_key.added",
  "ssh_key.removed",
  // A member was removed and some of their keys are still active (or unread): Mend keeps trying,
  // and each key it archives later is its own `ssh_key.removed`.
  "ssh_key.revocation_pending",
  // docs/adr/0023-access-keys.md, "Audit". `used` is written the first time a key is used and then
  // at most once an hour while it stays in use.
  "access_key.created",
  "access_key.revoked",
  "access_key.used",
  // An owner connected, replaced or removed the organization's Boat key (SLNT-790). The subject
  // is sealant's Boat account; the key is never recorded.
  "boat_key.connected",
  "boat_key.replaced",
  "boat_key.removed",
  // The key was pointed at another Boat wallet it can bill (SLNT-821): `wallet` is Boat's id for
  // it (`personal` for the key's own account), `walletName` the organization's name when known.
  "boat_key.wallet_changed",
  // Organization → Access policies (ADR 0025's 2026-11-24 amendment). The subject is the policy;
  // `data.name` its name, `data.revision` the revision written, `data.elevated` whether it is.
  "access_policy.created",
  "access_policy.updated",
  "access_policy.removed",
  // A durable revocation (`data.kind` host, secret or all; `data.target`; `data.policyId`, or none
  // for every policy). The subject is the revocation.
  "access_policy.revoked",
  // A project's own policy was replaced by a copy of a template (`data.policyId`, `data.revision`,
  // `data.elevated`). The subject is the project.
  "project.access_policy_assigned",
  // A project secret was made Brokered (an elevated binding), or an owner turned a Brokered one
  // back to Direct. The subject is the project; `data.secret` the secret's name, never its value.
  "project.secret_brokered",
  "project.secret_unbrokered",
  // Paired personal compute nodes (ADR 0030): owner or member removal revoked a paired node.
  "node.revoked",
]);
export type AuditAction = typeof AuditAction.Type;

/** Small facts beside an action: the new role, the previous creator, a name. Never secrets. */
export const AuditData = Schema.Record(
  Schema.String,
  Schema.Union([Schema.String, Schema.Number, Schema.Boolean, Schema.Null]),
);
export type AuditData = typeof AuditData.Type;

/** The access key an action was taken with, by its name when it was read. */
export const AuditAccessKey = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
});
export type AuditAccessKey = typeof AuditAccessKey.Type;

/** One recorded action: who did what to which subject, and when. */
export class AuditEvent extends Schema.Class<AuditEvent>("AuditEvent")({
  id: AuditEventId,
  organizationId: OrganizationId,
  /** The account that acted. */
  actorUserId: Schema.String,
  action: AuditAction,
  /**
   * What the action touched: `member`, `invitation`, `project`, `session`, `folder`, `reference`,
   * `organization` (its name or defaults), `slack` (the organization's Slack app), `change` (a
   * landing), `access_key` or `boat_key` (sealant's Boat account behind the organization's key).
   */
  subjectType: Schema.String,
  subjectId: Schema.String,
  data: AuditData,
  createdAt: Timestamp,
  /** The access key the actor acted with (docs/adr/0023-access-keys.md); null otherwise. */
  accessKey: Schema.NullOr(AuditAccessKey),
}) {}

/** The most one audit page returns. */
export const AUDIT_PAGE_MAX = 200;
