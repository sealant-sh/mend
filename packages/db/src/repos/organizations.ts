import { OrganizationId } from "@mend/domain";
import {
  Invitation,
  Organization,
  type InvitationState,
  type OrganizationRole,
} from "@mend/domain/workbench";
import { Schema } from "effect";

import type { TicketCredential } from "./upgrade-tickets.ts";

export class OrganizationNotFoundError extends Schema.TaggedError<OrganizationNotFoundError>()(
  "OrganizationNotFoundError",
  { organizationId: Schema.String },
) {}

/** Another organization on this instance already has that name. */
export class OrganizationNameTakenError extends Schema.TaggedError<OrganizationNameTakenError>()(
  "OrganizationNameTakenError",
  { name: Schema.String },
) {}

/** The change would leave the organization with no owner. */
export class LastOwnerError extends Schema.TaggedError<LastOwnerError>()("LastOwnerError", {
  organizationId: Schema.String,
}) {}

/** The account is not a member of the organization. */
export class MemberNotFoundError extends Schema.TaggedError<MemberNotFoundError>()(
  "MemberNotFoundError",
  { organizationId: Schema.String, userId: Schema.String },
) {}

/** An access key acts in its own organization and never switches (docs/adr/0023, decision 3). */
export class AccessKeyCannotSwitchError extends Schema.TaggedError<AccessKeyCannotSwitchError>()(
  "AccessKeyCannotSwitchError",
  { credential: Schema.String },
) {}

export class AlreadyInOrganizationError extends Schema.TaggedError<AlreadyInOrganizationError>()(
  "AlreadyInOrganizationError",
  { userId: Schema.String, organizationId: Schema.String },
) {}

/** No invitation matches that token (or that id within the organization). */
export class InvitationUnknownError extends Schema.TaggedError<InvitationUnknownError>()(
  "InvitationUnknownError",
  {},
) {}

/** The invitation exists but cannot be used any more. */
export class InvitationSpentError extends Schema.TaggedError<InvitationSpentError>()(
  "InvitationSpentError",
  { state: Schema.Literals(["accepted", "revoked", "expired"]) },
) {}

/**
 * The invitation is bound to a different email. The bound address is deliberately not carried:
 * whoever holds the link must not learn who it was meant for.
 */
export class InvitationNotForYouError extends Schema.TaggedError<InvitationNotForYouError>()(
  "InvitationNotForYouError",
  {},
) {}

/** A single-organization operation found zero or several organizations. */
export class NotSoleOrganizationError extends Schema.TaggedError<NotSoleOrganizationError>()(
  "NotSoleOrganizationError",
  { count: Schema.Number },
) {}

export interface OrganizationMembership {
  readonly organization: Organization;
  readonly role: OrganizationRole;
  readonly joinedAt: Date;
}

/** An access key (`key:<id>`) acts in its key row's organization, never a pin (docs/adr/0023). */
export interface SignIn {
  /** A paired device requesting projects across its account’s memberships. */
  readonly projectScope?: "account";
  readonly userId: string;
  readonly credential: TicketCredential | null;
}

export interface NewInvitation {
  readonly organizationId: OrganizationId;
  readonly role: OrganizationRole;
  readonly email: string | null;
  readonly createdByUserId: string;
  readonly expiresAt: Date;
}

/** An invitation as minted: the row plus the one-time token that is never stored. */
export interface MintedInvitation {
  readonly invitation: Invitation;
  readonly token: string;
}

/** An invitation resolved by its token: the row, its organization, and what it can do now. */
export interface ResolvedInvitation {
  readonly invitation: Invitation;
  readonly organization: Organization;
  readonly state: InvitationState;
}
