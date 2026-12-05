import { PgClient } from "@effect/sql-pg";
import { OrganizationId } from "@mend/domain";
import { Organization, type OrganizationRole } from "@mend/domain/workbench";
import { asc, count, eq, sql as rawSql } from "drizzle-orm";
import { DateTime, Effect, Layer } from "effect";
import * as Context from "effect/Context";

import { MendDB } from "../../client.ts";
import { notifyEvent } from "../../events.ts";
import { instanceRoles, organizationMembers, organizations } from "../../schema/workbench.ts";
import {
  NotSoleOrganizationError,
  OrganizationNameTakenError,
  OrganizationNotFoundError,
} from "../organizations.ts";
import { nameTaken, toOrganization } from "./internal.ts";

/** The instance's organizations: created, found, renamed, counted, and the first account's claim on the sole one. */
export interface OrganizationsRepoShape {
  readonly count: () => Effect.Effect<number>;
  /** Every organization with its member and owner counts, by name: the operator's list. */
  readonly listWithCounts: () => Effect.Effect<
    ReadonlyArray<{
      readonly organization: Organization;
      readonly memberCount: number;
      readonly ownerCount: number;
    }>
  >;
  /** The only organization; `MEND_TENANCY=single` operations and bootstrap use it. */
  readonly sole: () => Effect.Effect<Organization, NotSoleOrganizationError>;
  readonly byId: (id: OrganizationId) => Effect.Effect<Organization, OrganizationNotFoundError>;
  /**
   * Create an organization. With `ownerUserId` that account is its owner from the same
   * transaction, so it never exists without one; without it, it has no members and the
   * operator invites its first owner.
   */
  readonly create: (
    name: string,
    createdByUserId: string | null,
    ownerUserId?: string,
  ) => Effect.Effect<Organization, OrganizationNameTakenError>;
  readonly rename: (
    id: OrganizationId,
    name: string,
  ) => Effect.Effect<Organization, OrganizationNotFoundError | OrganizationNameTakenError>;
  /**
   * Make the account owner of the sole organization and the operator, when nobody holds either
   * yet. Serialized by an advisory lock, so two first registrations racing produce one owner;
   * the loser stays a membership-less account that sees nothing.
   */
  readonly bootstrapFirstAccount: (userId: string) => Effect.Effect<boolean>;
}

/** The instance's organizations: created, found, renamed, counted, and the first account's claim on the sole one. */
export class OrganizationsRepo extends Context.Service<OrganizationsRepo, OrganizationsRepoShape>()(
  "@mend/db/repos/organizations/OrganizationsRepo",
) {
  static readonly make: Effect.Effect<OrganizationsRepoShape, never, MendDB | PgClient.PgClient> =
    Effect.gen(function* () {
      const db = yield* MendDB;
      const sql = yield* PgClient.PgClient;
      const announce = (organizationId: OrganizationId) =>
        notifyEvent(sql, { type: "organization", organizationId });
      const countOrganizations = Effect.fnUntraced(function* () {
        const [row] = yield* db.select({ total: count() }).from(organizations).pipe(Effect.orDie);
        return row?.total ?? 0;
      });
      const sole = Effect.fnUntraced(function* () {
        const rows = yield* db
          .select()
          .from(organizations)
          .orderBy(asc(organizations.createdAt), asc(organizations.id))
          .limit(2)
          .pipe(Effect.orDie);
        const [only] = rows;
        if (rows.length !== 1 || only === undefined) {
          return yield* new NotSoleOrganizationError({ count: yield* countOrganizations() });
        }
        return toOrganization(only);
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
      const create = Effect.fnUntraced(function* (
        name: string,
        createdByUserId: string | null,
        ownerUserId?: string,
      ) {
        const row = yield* db
          .transaction((tx) =>
            Effect.gen(function* () {
              const [inserted] = yield* tx
                .insert(organizations)
                .values({
                  id: OrganizationId.make(crypto.randomUUID()),
                  name: name.trim(),
                  createdByUserId,
                })
                .returning()
                .pipe(Effect.catchTag("EffectDrizzleQueryError", nameTaken(name)));
              if (inserted === undefined) {
                return yield* Effect.die(new Error("organization insert returned no row"));
              }
              if (ownerUserId !== undefined) {
                yield* tx
                  .insert(organizationMembers)
                  .values({
                    organizationId: inserted.id,
                    userId: ownerUserId,
                    role: "owner",
                    addedByUserId: ownerUserId,
                  })
                  .pipe(Effect.orDie);
              }
              return inserted;
            }),
          )
          .pipe(Effect.catchTag("SqlError", (error) => Effect.die(error)));
        const created = toOrganization(row);
        yield* announce(created.id);
        return created;
      });
      const rename = Effect.fnUntraced(function* (id: OrganizationId, name: string) {
        const [row] = yield* db
          .update(organizations)
          .set({ name: name.trim(), updatedAt: yield* DateTime.nowAsDate })
          .where(eq(organizations.id, id))
          .returning()
          .pipe(Effect.catchTag("EffectDrizzleQueryError", nameTaken(name)));
        if (row === undefined) return yield* new OrganizationNotFoundError({ organizationId: id });
        yield* announce(id);
        return toOrganization(row);
      });
      const memberCount = Effect.fnUntraced(function* (organizationId: OrganizationId) {
        const [row] = yield* db
          .select({ total: count() })
          .from(organizationMembers)
          .where(eq(organizationMembers.organizationId, organizationId))
          .pipe(Effect.orDie);
        return row?.total ?? 0;
      });
      const listWithCounts = Effect.fnUntraced(function* () {
        const rows = yield* db
          .select()
          .from(organizations)
          .orderBy(asc(organizations.name))
          .pipe(Effect.orDie);
        const counts = yield* db
          .select({
            organizationId: organizationMembers.organizationId,
            role: organizationMembers.role,
            total: count(),
          })
          .from(organizationMembers)
          .groupBy(organizationMembers.organizationId, organizationMembers.role)
          .pipe(Effect.orDie);
        const totalOf = (organizationId: OrganizationId, role?: OrganizationRole) =>
          counts
            .filter(
              (entry) =>
                entry.organizationId === organizationId &&
                (role === undefined || entry.role === role),
            )
            .reduce((sum, entry) => sum + entry.total, 0);
        return rows.map((row) => ({
          organization: toOrganization(row),
          memberCount: totalOf(row.id),
          ownerCount: totalOf(row.id, "owner"),
        }));
      });
      const bootstrapFirstAccount = Effect.fn("OrganizationsRepo.bootstrapFirstAccount")(function* (
        userId: string,
      ) {
        // Bootstrap only exists on an instance with exactly one organization.
        const organization = yield* sole().pipe(
          Effect.catchTag("NotSoleOrganizationError", () => Effect.succeed(null)),
        );
        if (organization === null) return false;
        const bootstrapped = yield* db
          .transaction((tx) =>
            Effect.gen(function* () {
              yield* tx
                .execute(rawSql`select pg_advisory_xact_lock(hashtext('mend:bootstrap'))`)
                .pipe(Effect.orDie);
              const [memberRows] = yield* tx
                .select({ total: count() })
                .from(organizationMembers)
                .pipe(Effect.orDie);
              const [roles] = yield* tx
                .select({ total: count() })
                .from(instanceRoles)
                .pipe(Effect.orDie);
              if ((memberRows?.total ?? 0) > 0 || (roles?.total ?? 0) > 0) return false;
              yield* tx
                .insert(organizationMembers)
                .values({ organizationId: organization.id, userId, role: "owner" })
                .pipe(Effect.orDie);
              yield* tx
                .insert(instanceRoles)
                .values({ userId, role: "operator" })
                .pipe(Effect.orDie);
              return true;
            }),
          )
          .pipe(Effect.catchTag("SqlError", (error) => Effect.die(error)));
        if (bootstrapped) yield* announce(organization.id);
        return bootstrapped;
      });
      return OrganizationsRepo.of({
        count: countOrganizations,
        listWithCounts,
        sole,
        byId,
        create,
        rename,
        bootstrapFirstAccount,
      });
    });
  static readonly layer: Layer.Layer<OrganizationsRepo, never, MendDB | PgClient.PgClient> =
    Layer.effect(this, this.make);
}
