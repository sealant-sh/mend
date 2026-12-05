import { createHash } from "node:crypto";

import { OrganizationId } from "@mend/domain";
import { Invitation, Organization, OrganizationMember } from "@mend/domain/workbench";
import { and, count, eq, ne, sql as rawSql } from "drizzle-orm";
import { Clock, DateTime, Effect, Schema } from "effect";

import { type MendDatabase } from "../../client.ts";
import {
  organizationInvitations,
  organizationMembers,
  organizations,
  sshKeyRevocations,
} from "../../schema/workbench.ts";
import {
  LastOwnerError,
  MemberNotFoundError,
  OrganizationNameTakenError,
} from "../organizations.ts";
import { isUniqueViolation } from "../unique-violation.ts";

export const toOrganization = (row: typeof organizations.$inferSelect): Organization =>
  new Organization(row);

export const toInvitation = (row: typeof organizationInvitations.$inferSelect): Invitation =>
  new Invitation(row);

export const hashToken = (token: string) => createHash("sha256").update(token).digest("hex");

export const nameTaken =
  (name: string) =>
  (error: { readonly cause: unknown }): Effect.Effect<never, OrganizationNameTakenError> =>
    isUniqueViolation(error)
      ? Effect.fail(new OrganizationNameTakenError({ name: name.trim() }))
      : Effect.die(error);

export const decodeMember = Schema.decodeUnknownSync(OrganizationMember);

/** The query surface shared by the root client and a transaction handle. */
export type Tx = Pick<MendDatabase, "select" | "insert" | "update" | "delete" | "execute">;

export const lockOrganization = (tx: Tx, organizationId: OrganizationId) =>
  tx
    .execute(
      rawSql`select pg_advisory_xact_lock(hashtext(${`mend:organization:${organizationId}`}))`,
    )
    .pipe(Effect.orDie);

/** Under the organization lock: whether owners other than `userId` remain. */
export const otherOwnerRemains = (tx: Tx, organizationId: OrganizationId, userId: string) =>
  Effect.gen(function* () {
    const [row] = yield* tx
      .select({ owners: count() })
      .from(organizationMembers)
      .where(
        and(
          eq(organizationMembers.organizationId, organizationId),
          eq(organizationMembers.role, "owner"),
          ne(organizationMembers.userId, userId),
        ),
      )
      .pipe(Effect.orDie);
    return (row?.owners ?? 0) > 0;
  });

export const roleIn = (tx: Tx, organizationId: OrganizationId, userId: string) =>
  Effect.gen(function* () {
    const [row] = yield* tx
      .select({ role: organizationMembers.role })
      .from(organizationMembers)
      .where(
        and(
          eq(organizationMembers.organizationId, organizationId),
          eq(organizationMembers.userId, userId),
        ),
      )
      .limit(1)
      .pipe(Effect.orDie);
    return row?.role ?? null;
  });

/** End one membership, inside the caller's transaction, and owe its SSH key revocation when it was the account's last. */
export const deleteMembership = Effect.fnUntraced(function* (
  tx: Tx,
  organizationId: OrganizationId,
  userId: string,
  revocation: { readonly id: string; readonly actorUserId: string; readonly leaseMs: number },
) {
  yield* lockOrganization(tx, organizationId);
  yield* tx
    .execute(rawSql`select pg_advisory_xact_lock(hashtext(${`mend:account:${userId}`}))`)
    .pipe(Effect.orDie);
  const current = yield* roleIn(tx, organizationId, userId);
  if (current === null) return yield* new MemberNotFoundError({ organizationId, userId });
  if (current === "owner" && !(yield* otherOwnerRemains(tx, organizationId, userId))) {
    return yield* new LastOwnerError({ organizationId });
  }
  yield* tx
    .delete(organizationMembers)
    .where(
      and(
        eq(organizationMembers.organizationId, organizationId),
        eq(organizationMembers.userId, userId),
      ),
    )
    .pipe(Effect.orDie);
  const [left] = yield* tx
    .select({ total: count() })
    .from(organizationMembers)
    .where(eq(organizationMembers.userId, userId))
    .pipe(Effect.orDie);
  if ((left?.total ?? 0) > 0) return false;
  const owed = {
    id: revocation.id,
    organizationId,
    actorUserId: revocation.actorUserId,
    requestedAt: yield* DateTime.nowAsDate,
    attempts: 0,
    nextAttemptAt: new Date((yield* Clock.currentTimeMillis) + revocation.leaseMs),
    outstanding: null,
    lastError: null,
  };
  yield* tx
    .insert(sshKeyRevocations)
    .values({ userId, ...owed })
    .onConflictDoUpdate({ target: sshKeyRevocations.userId, set: owed })
    .pipe(Effect.orDie);
  return true;
});
