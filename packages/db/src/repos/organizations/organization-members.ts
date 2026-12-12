import { PgClient } from "@effect/sql-pg";
import { OrganizationId } from "@mend/domain";
import { OrganizationMember, type OrganizationRole } from "@mend/domain/workbench";
import { and, asc, count, eq, gt, isNull, or, sql as rawSql } from "drizzle-orm";
import { DateTime, Effect, Layer } from "effect";
import * as Context from "effect/Context";

import { MendDB } from "../../client.ts";
import { notifyEvent } from "../../events.ts";
import {
  credentialOrganizations,
  t3ProjectDefaults,
  deviceTokens,
  organizationMembers,
  organizations,
} from "../../schema/workbench.ts";
import {
  AccessKeyCannotSwitchError,
  AlreadyInOrganizationError,
  LastOwnerError,
  MemberNotFoundError,
  type OrganizationMembership,
  OrganizationNotFoundError,
  type SignIn,
} from "../organizations.ts";
import { isForeignKeyViolation, isUniqueViolation } from "../unique-violation.ts";
import {
  decodeMember,
  lockOrganization,
  deleteMembership,
  otherOwnerRemains,
  roleIn,
  toOrganization,
} from "./internal.ts";

const toMembership = (row: {
  readonly organization: typeof organizations.$inferSelect;
  readonly role: OrganizationRole;
  readonly joinedAt: Date;
}): OrganizationMembership => ({
  organization: toOrganization(row.organization),
  role: row.role,
  joinedAt: row.joinedAt,
});

/** Who belongs to which organization, with what role, and which organization each account has active. */
export interface OrganizationMembersRepoShape {
  readonly memberships: (userId: string) => Effect.Effect<ReadonlyArray<OrganizationMembership>>;
  readonly membershipIn: (
    organizationId: OrganizationId,
    userId: string,
  ) => Effect.Effect<OrganizationMembership | null>;
  readonly activeMembership: (signIn: SignIn) => Effect.Effect<OrganizationMembership | null>;
  readonly t3Destination: (userId: string) => Effect.Effect<OrganizationId | null>;
  readonly setT3Destination: (
    userId: string,
    organizationId: OrganizationId,
  ) => Effect.Effect<void, MemberNotFoundError>;
  readonly switchActive: (
    signIn: SignIn,
    organizationId: OrganizationId,
  ) => Effect.Effect<OrganizationMembership, MemberNotFoundError | AccessKeyCannotSwitchError>;
  readonly roleOf: (
    organizationId: OrganizationId,
    userId: string,
  ) => Effect.Effect<OrganizationRole | null>;
  /** The roster with each account's public facts: owners first, then by name. */
  readonly members: (
    organizationId: OrganizationId,
  ) => Effect.Effect<ReadonlyArray<OrganizationMember>>;
  readonly memberCount: (organizationId: OrganizationId) => Effect.Effect<number>;
  readonly addMember: (
    organizationId: OrganizationId,
    userId: string,
    role: OrganizationRole,
    addedByUserId: string | null,
  ) => Effect.Effect<OrganizationMember, OrganizationNotFoundError | AlreadyInOrganizationError>;
  readonly setRole: (
    organizationId: OrganizationId,
    userId: string,
    role: OrganizationRole,
  ) => Effect.Effect<OrganizationMember, MemberNotFoundError | LastOwnerError>;
  /**
   * Remove the membership. Deactivating the account, closing its connections and stopping its
   * sessions are the member-removal service's job; this is only the row, under the owner lock,
   * and, in the same transaction, the workspace SSH key revocation the removal owes
   * (`ssh_key_revocations`), held off for `revocationLease` while the remover makes the first
   * attempt itself. Answers the obligation's id, which fences that attempt.
   */
  readonly removeMember: (
    organizationId: OrganizationId,
    userId: string,
    revocation: { readonly actorUserId: string; readonly revocationLeaseMs: number },
  ) => Effect.Effect<
    { readonly revocationId: string | null },
    MemberNotFoundError | LastOwnerError
  >;
}

/** Who belongs to which organization, with what role, and which organization each account has active. */
export class OrganizationMembersRepo extends Context.Service<
  OrganizationMembersRepo,
  OrganizationMembersRepoShape
>()("@mend/db/repos/organizations/OrganizationMembersRepo") {
  static readonly make: Effect.Effect<
    OrganizationMembersRepoShape,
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
    const membershipColumns = {
      organization: organizations,
      role: organizationMembers.role,
      joinedAt: organizationMembers.createdAt,
    };
    const memberships = Effect.fnUntraced(function* (userId: string) {
      const rows = yield* db
        .select(membershipColumns)
        .from(organizationMembers)
        .innerJoin(organizations, eq(organizations.id, organizationMembers.organizationId))
        .where(eq(organizationMembers.userId, userId))
        .orderBy(
          rawSql`${organizationMembers.lastChosenAt} DESC NULLS LAST`,
          asc(organizationMembers.createdAt),
          asc(organizationMembers.organizationId),
        )
        .pipe(Effect.orDie);
      return rows.map(toMembership);
    });
    const membershipIn = Effect.fnUntraced(function* (
      organizationId: OrganizationId,
      userId: string,
    ) {
      const [row] = yield* db
        .select(membershipColumns)
        .from(organizationMembers)
        .innerJoin(organizations, eq(organizations.id, organizationMembers.organizationId))
        .where(
          and(
            eq(organizationMembers.organizationId, organizationId),
            eq(organizationMembers.userId, userId),
          ),
        )
        .limit(1)
        .pipe(Effect.orDie);
      return row === undefined ? null : toMembership(row);
    });
    const pinned = (userId: string, credential: string) =>
      db
        .select(membershipColumns)
        .from(credentialOrganizations)
        .innerJoin(
          organizationMembers,
          and(
            eq(organizationMembers.organizationId, credentialOrganizations.organizationId),
            eq(organizationMembers.userId, credentialOrganizations.userId),
          ),
        )
        .innerJoin(organizations, eq(organizations.id, organizationMembers.organizationId))
        .where(
          and(
            eq(credentialOrganizations.credential, credential),
            eq(credentialOrganizations.userId, userId),
          ),
        )
        .limit(1)
        .pipe(
          Effect.orDie,
          Effect.map(([row]) => (row === undefined ? null : toMembership(row))),
        );
    // The membership in the organization a live key was created in, or null once its person left.
    const keyMembership = Effect.fnUntraced(function* (userId: string, keyId: string) {
      const now = yield* DateTime.nowAsDate;
      const [row] = yield* db
        .select(membershipColumns)
        .from(deviceTokens)
        .innerJoin(
          organizationMembers,
          and(
            eq(organizationMembers.organizationId, deviceTokens.organizationId),
            eq(organizationMembers.userId, deviceTokens.userId),
          ),
        )
        .innerJoin(organizations, eq(organizations.id, organizationMembers.organizationId))
        .where(
          and(
            eq(deviceTokens.id, keyId),
            eq(deviceTokens.kind, "access_key"),
            eq(deviceTokens.userId, userId),
            isNull(deviceTokens.revokedAt),
            or(isNull(deviceTokens.expiresAt), gt(deviceTokens.expiresAt, now)),
          ),
        )
        .limit(1)
        .pipe(Effect.orDie);
      return row === undefined ? null : toMembership(row);
    });
    const activeMembership = Effect.fnUntraced(function* (signIn: SignIn) {
      const { userId, credential } = signIn;
      if (credential?.startsWith("key:") === true) {
        return yield* keyMembership(userId, credential.slice("key:".length));
      }
      if (credential !== null) {
        const held = yield* pinned(userId, credential);
        if (held !== null) return held;
      }
      const [first] = yield* memberships(userId);
      if (first === undefined || credential === null) return first ?? null;
      yield* db
        .insert(credentialOrganizations)
        .values({ credential, userId, organizationId: first.organization.id })
        .onConflictDoNothing({ target: credentialOrganizations.credential })
        .pipe(
          Effect.catchTag("EffectDrizzleQueryError", (error) =>
            isForeignKeyViolation(error) ? Effect.void : Effect.die(error),
          ),
        );
      return (yield* pinned(userId, credential)) ?? (yield* memberships(userId))[0] ?? null;
    });
    // A sole membership needs no choice. With several, only an explicit preference counts.
    const t3Destination = Effect.fnUntraced(function* (userId: string) {
      const rows = yield* db
        .select({
          id: organizationMembers.organizationId,
          chosen: t3ProjectDefaults.organizationId,
        })
        .from(organizationMembers)
        .leftJoin(t3ProjectDefaults, eq(t3ProjectDefaults.userId, organizationMembers.userId))
        .where(eq(organizationMembers.userId, userId))
        .limit(2)
        .pipe(Effect.orDie);
      const [first, second] = rows;
      if (first === undefined) return null;
      return second === undefined ? first.id : first.chosen;
    });
    const setT3Destination = Effect.fnUntraced(function* (
      userId: string,
      organizationId: OrganizationId,
    ) {
      // The composite foreign key also covers leaving while the choice is being saved.
      yield* db
        .insert(t3ProjectDefaults)
        .values({ userId, organizationId })
        .onConflictDoUpdate({ target: t3ProjectDefaults.userId, set: { organizationId } })
        .pipe(
          Effect.catchTag("EffectDrizzleQueryError", (error) =>
            isForeignKeyViolation(error)
              ? Effect.fail(new MemberNotFoundError({ userId, organizationId }))
              : Effect.die(error),
          ),
        );
    });
    const switchActive = Effect.fnUntraced(function* (
      signIn: SignIn,
      organizationId: OrganizationId,
    ) {
      const { userId, credential } = signIn;
      if (credential?.startsWith("key:") === true) {
        return yield* new AccessKeyCannotSwitchError({ credential });
      }
      yield* db
        .transaction((tx) =>
          Effect.gen(function* () {
            const [chosen] = yield* tx
              .update(organizationMembers)
              .set({ lastChosenAt: yield* DateTime.nowAsDate })
              .where(
                and(
                  eq(organizationMembers.organizationId, organizationId),
                  eq(organizationMembers.userId, userId),
                ),
              )
              .returning({ userId: organizationMembers.userId })
              .pipe(Effect.orDie);
            if (chosen === undefined) {
              return yield* new MemberNotFoundError({ organizationId, userId });
            }
            if (credential === null) return;
            const [before] = yield* tx
              .select({ organizationId: credentialOrganizations.organizationId })
              .from(credentialOrganizations)
              .where(eq(credentialOrganizations.credential, credential))
              .for("update")
              .pipe(Effect.orDie);
            if (before?.organizationId === organizationId) return;
            yield* tx
              .insert(credentialOrganizations)
              .values({ credential, userId, organizationId })
              .onConflictDoUpdate({
                target: credentialOrganizations.credential,
                set: { userId, organizationId, chosenAt: yield* DateTime.nowAsDate },
              })
              .pipe(Effect.orDie);
            // Rides the transaction: delivered at commit, so no process closes before the pin moved.
            yield* notifyEvent(sql, { type: "sign-in-organization", userId, credential });
          }),
        )
        .pipe(Effect.catchTag("SqlError", (error) => Effect.die(error)));
      const membership = yield* membershipIn(organizationId, userId);
      if (membership === null) return yield* new MemberNotFoundError({ organizationId, userId });
      return membership;
    });
    const roleOf = Effect.fnUntraced(function* (organizationId: OrganizationId, userId: string) {
      return yield* roleIn(db, organizationId, userId);
    });
    const members = Effect.fnUntraced(function* (organizationId: OrganizationId) {
      const rows = yield* sql`
        SELECT m.organization_id AS "organizationId", m.user_id AS "userId", u.name, u.email,
               m.role, m.created_at AS "joinedAt"
          FROM organization_members m
          JOIN "user" u ON u.id = m.user_id
         WHERE m.organization_id = ${organizationId}
         ORDER BY (m.role = 'owner') DESC, lower(u.name) ASC, m.created_at ASC`.pipe(Effect.orDie);
      return rows.map((row) => decodeMember(row));
    });
    const memberCount = Effect.fnUntraced(function* (organizationId: OrganizationId) {
      const [row] = yield* db
        .select({ total: count() })
        .from(organizationMembers)
        .where(eq(organizationMembers.organizationId, organizationId))
        .pipe(Effect.orDie);
      return row?.total ?? 0;
    });
    const addMember = Effect.fnUntraced(function* (
      organizationId: OrganizationId,
      userId: string,
      role: OrganizationRole,
      addedByUserId: string | null,
    ) {
      yield* byId(organizationId);
      const inserted = yield* db
        .insert(organizationMembers)
        .values({ organizationId, userId, role, addedByUserId })
        .pipe(
          Effect.as(true),
          Effect.catchTag("EffectDrizzleQueryError", (error) =>
            isUniqueViolation(error) ? Effect.succeed(false) : Effect.die(error),
          ),
        );
      if (!inserted) return yield* new AlreadyInOrganizationError({ userId, organizationId });
      const member = yield* memberRow(organizationId, userId);
      if (member === null) return yield* Effect.die(new Error("membership insert left no row"));
      yield* announce(organizationId);
      return member;
    });
    const setRole = Effect.fnUntraced(function* (
      organizationId: OrganizationId,
      userId: string,
      role: OrganizationRole,
    ) {
      yield* db
        .transaction((tx) =>
          Effect.gen(function* () {
            yield* lockOrganization(tx, organizationId);
            const current = yield* roleIn(tx, organizationId, userId);
            if (current === null) {
              return yield* new MemberNotFoundError({ organizationId, userId });
            }
            if (
              current === "owner" &&
              role === "member" &&
              !(yield* otherOwnerRemains(tx, organizationId, userId))
            ) {
              return yield* new LastOwnerError({ organizationId });
            }
            yield* tx
              .update(organizationMembers)
              .set({ role })
              .where(
                and(
                  eq(organizationMembers.organizationId, organizationId),
                  eq(organizationMembers.userId, userId),
                ),
              )
              .pipe(Effect.orDie);
          }),
        )
        .pipe(Effect.catchTag("SqlError", (error) => Effect.die(error)));
      const member = yield* memberRow(organizationId, userId);
      if (member === null) return yield* new MemberNotFoundError({ organizationId, userId });
      yield* announce(organizationId);
      return member;
    });
    const removeMember = Effect.fnUntraced(function* (
      organizationId: OrganizationId,
      userId: string,
      revocation: { readonly actorUserId: string; readonly revocationLeaseMs: number },
    ) {
      const revocationId = crypto.randomUUID();
      const owed = yield* db
        .transaction((tx) =>
          deleteMembership(tx, organizationId, userId, {
            id: revocationId,
            actorUserId: revocation.actorUserId,
            leaseMs: revocation.revocationLeaseMs,
          }),
        )
        .pipe(Effect.catchTag("SqlError", (error) => Effect.die(error)));
      yield* announce(organizationId);
      return { revocationId: owed ? revocationId : null };
    });
    return OrganizationMembersRepo.of({
      memberships,
      membershipIn,
      t3Destination,
      setT3Destination,
      activeMembership,
      switchActive,
      roleOf,
      members,
      memberCount,
      addMember,
      setRole,
      removeMember,
    });
  });
  static readonly layer: Layer.Layer<OrganizationMembersRepo, never, MendDB | PgClient.PgClient> =
    Layer.effect(this, this.make);
}
