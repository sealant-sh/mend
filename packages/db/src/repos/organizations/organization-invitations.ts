import { randomBytes } from "node:crypto";

import { PgClient } from "@effect/sql-pg";
import { InvitationId, OrganizationId } from "@mend/domain";
import {
  Invitation,
  Organization,
  OrganizationMember,
  invitationState,
} from "@mend/domain/workbench";
import { and, desc, eq, sql as rawSql } from "drizzle-orm";
import { DateTime, Effect, Layer } from "effect";
import * as Context from "effect/Context";

import { MendDB } from "../../client.ts";
import { notifyEvent } from "../../events.ts";
import {
  organizationInvitations,
  organizationMembers,
  organizations,
} from "../../schema/workbench.ts";
import {
  InvitationNotForYouError,
  InvitationSpentError,
  InvitationUnknownError,
  type MintedInvitation,
  type NewInvitation,
  OrganizationNotFoundError,
  type ResolvedInvitation,
} from "../organizations.ts";
import {
  decodeMember,
  hashToken,
  lockOrganization,
  roleIn,
  toInvitation,
  toOrganization,
} from "./internal.ts";

/** Invitations into an organization: created, listed, revoked, found by token and accepted. */
export interface OrganizationInvitationsRepoShape {
  readonly createInvitation: (
    invitation: NewInvitation,
  ) => Effect.Effect<MintedInvitation, OrganizationNotFoundError>;
  /** Every invitation of the organization, newest first, spent ones included. */
  readonly listInvitations: (
    organizationId: OrganizationId,
  ) => Effect.Effect<ReadonlyArray<Invitation>>;
  readonly revokeInvitation: (
    organizationId: OrganizationId,
    invitationId: InvitationId,
  ) => Effect.Effect<Invitation, InvitationUnknownError | InvitationSpentError>;
  readonly invitationByToken: (
    token: string,
  ) => Effect.Effect<ResolvedInvitation, InvitationUnknownError>;
  /**
   * Spend the invitation. A member of the same organization is promoted by an owner invitation
   * and otherwise keeps its role.
   */
  readonly acceptInvitation: (
    token: string,
    user: { readonly id: string; readonly email: string },
  ) => Effect.Effect<
    { readonly organization: Organization; readonly member: OrganizationMember },
    InvitationUnknownError | InvitationSpentError | InvitationNotForYouError
  >;
}

/** Invitations into an organization: created, listed, revoked, found by token and accepted. */
export class OrganizationInvitationsRepo extends Context.Service<
  OrganizationInvitationsRepo,
  OrganizationInvitationsRepoShape
>()("@mend/db/repos/organizations/OrganizationInvitationsRepo") {
  static readonly make: Effect.Effect<
    OrganizationInvitationsRepoShape,
    never,
    MendDB | PgClient.PgClient
  > = Effect.gen(function* () {
    const db = yield* MendDB;
    const sql = yield* PgClient.PgClient;
    const announce = (organizationId: OrganizationId) =>
      notifyEvent(sql, { type: "organization", organizationId });
    /** One membership joined with the account's facts; null when there is none. */
    const memberRow = Effect.fnUntraced(function* (organizationId: OrganizationId, userId: string) {
      const rows = yield* sql`
        SELECT m.organization_id AS "organizationId", m.user_id AS "userId", u.name, u.email,
               m.role, m.created_at AS "joinedAt"
          FROM organization_members m
          JOIN "user" u ON u.id = m.user_id
         WHERE m.organization_id = ${organizationId} AND m.user_id = ${userId}
         LIMIT 1`.pipe(Effect.orDie);
      return rows[0] === undefined ? null : decodeMember(rows[0]);
    });
    const byId = Effect.fnUntraced(function* (id: OrganizationId) {
      const [row] = yield* db
        .select()
        .from(organizations)
        .where(eq(organizations.id, id))
        .limit(1)
        .pipe(Effect.orDie);
      if (row === undefined) return yield* new OrganizationNotFoundError({ organizationId: id });
      return toOrganization(row);
    });
    const createInvitation = Effect.fnUntraced(function* (invitation: NewInvitation) {
      yield* byId(invitation.organizationId);
      // 32 random bytes, url-safe: the link is the whole secret.
      const token = randomBytes(32).toString("base64url");
      const [row] = yield* db
        .insert(organizationInvitations)
        .values({
          id: InvitationId.make(crypto.randomUUID()),
          organizationId: invitation.organizationId,
          tokenHash: hashToken(token),
          role: invitation.role,
          email: invitation.email === null ? null : invitation.email.trim().toLowerCase(),
          createdByUserId: invitation.createdByUserId,
          expiresAt: invitation.expiresAt,
        })
        .returning()
        .pipe(Effect.orDie);
      if (row === undefined)
        return yield* Effect.die(new Error("invitation insert returned no row"));
      yield* announce(invitation.organizationId);
      const minted: MintedInvitation = { invitation: toInvitation(row), token };
      return minted;
    });
    const listInvitations = Effect.fnUntraced(function* (organizationId: OrganizationId) {
      const rows = yield* db
        .select()
        .from(organizationInvitations)
        .where(eq(organizationInvitations.organizationId, organizationId))
        .orderBy(desc(organizationInvitations.createdAt))
        .pipe(Effect.orDie);
      return rows.map(toInvitation);
    });
    const revokeInvitation = Effect.fnUntraced(function* (
      organizationId: OrganizationId,
      invitationId: InvitationId,
    ) {
      const [existing] = yield* db
        .select()
        .from(organizationInvitations)
        .where(
          and(
            eq(organizationInvitations.id, invitationId),
            eq(organizationInvitations.organizationId, organizationId),
          ),
        )
        .limit(1)
        .pipe(Effect.orDie);
      if (existing === undefined) return yield* new InvitationUnknownError();
      if (existing.acceptedAt !== null) {
        return yield* new InvitationSpentError({ state: "accepted" });
      }
      if (existing.revokedAt !== null) return toInvitation(existing);
      const [row] = yield* db
        .update(organizationInvitations)
        .set({ revokedAt: yield* DateTime.nowAsDate })
        .where(
          and(
            eq(organizationInvitations.id, invitationId),
            rawSql`${organizationInvitations.acceptedAt} IS NULL`,
          ),
        )
        .returning()
        .pipe(Effect.orDie);
      if (row === undefined) return yield* new InvitationSpentError({ state: "accepted" });
      yield* announce(organizationId);
      return toInvitation(row);
    });
    const invitationByToken = Effect.fnUntraced(function* (token: string) {
      const [row] = yield* db
        .select({ invitation: organizationInvitations, organization: organizations })
        .from(organizationInvitations)
        .innerJoin(organizations, eq(organizations.id, organizationInvitations.organizationId))
        .where(eq(organizationInvitations.tokenHash, hashToken(token)))
        .limit(1)
        .pipe(Effect.orDie);
      if (row === undefined) return yield* new InvitationUnknownError();
      const invitation = toInvitation(row.invitation);
      const resolved: ResolvedInvitation = {
        invitation,
        organization: toOrganization(row.organization),
        state: invitationState(invitation, yield* DateTime.nowAsDate),
      };
      return resolved;
    });
    const acceptInvitation = Effect.fn("OrganizationInvitationsRepo.acceptInvitation")(function* (
      token: string,
      user: { readonly id: string; readonly email: string },
    ) {
      const organizationId = yield* db
        .transaction((tx) =>
          Effect.gen(function* () {
            const [row] = yield* tx
              .select()
              .from(organizationInvitations)
              .where(eq(organizationInvitations.tokenHash, hashToken(token)))
              .limit(1)
              .for("update")
              .pipe(Effect.orDie);
            if (row === undefined) return yield* new InvitationUnknownError();
            const state = invitationState(row, yield* DateTime.nowAsDate);
            if (state !== "open") return yield* new InvitationSpentError({ state });
            if (row.email !== null && row.email !== user.email.trim().toLowerCase()) {
              return yield* new InvitationNotForYouError();
            }
            yield* lockOrganization(tx, row.organizationId);
            const existing = yield* roleIn(tx, row.organizationId, user.id);
            if (existing === null) {
              yield* tx
                .insert(organizationMembers)
                .values({
                  organizationId: row.organizationId,
                  userId: user.id,
                  role: row.role,
                  addedByUserId: row.createdByUserId,
                })
                .pipe(Effect.orDie);
            } else if (existing === "member" && row.role === "owner") {
              yield* tx
                .update(organizationMembers)
                .set({ role: "owner" })
                .where(
                  and(
                    eq(organizationMembers.organizationId, row.organizationId),
                    eq(organizationMembers.userId, user.id),
                  ),
                )
                .pipe(Effect.orDie);
            }
            yield* tx
              .update(organizationInvitations)
              .set({ acceptedByUserId: user.id, acceptedAt: yield* DateTime.nowAsDate })
              .where(eq(organizationInvitations.id, row.id))
              .pipe(Effect.orDie);
            return row.organizationId;
          }),
        )
        .pipe(Effect.catchTag("SqlError", (error) => Effect.die(error)));
      const organization = yield* byId(organizationId).pipe(Effect.orDie);
      const member = yield* memberRow(organizationId, user.id);
      if (member === null)
        return yield* Effect.die(new Error("accepted invitation left no membership"));
      yield* announce(organizationId);
      return { organization, member };
    });
    return OrganizationInvitationsRepo.of({
      createInvitation,
      listInvitations,
      revokeInvitation,
      invitationByToken,
      acceptInvitation,
    });
  });
  static readonly layer: Layer.Layer<
    OrganizationInvitationsRepo,
    never,
    MendDB | PgClient.PgClient
  > = Layer.effect(this, this.make);
}
