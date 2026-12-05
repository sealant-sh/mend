import { PgClient } from "@effect/sql-pg";
import { LINUX_UID_FIRST, LINUX_UID_RANGE, LinuxIdentity } from "@mend/domain/workbench";
import { Effect, Layer } from "effect";
import * as Context from "effect/Context";

import { LinuxIdentityExhaustedError, linuxLoginNameOf } from "../harness-layouts.ts";
import { uniqueViolationConstraint } from "../unique-violation.ts";
import { NAME_ATTEMPTS, identityOf } from "./internal.ts";

/** Each account's Linux identity in a person layout: a stable name and uid, allocated the first time. */
export interface LinuxIdentitiesRepoShape {
  /** The account's identity, allocating it the first time: a stable name and uid. */
  readonly ensureIdentity: (
    accountId: string,
  ) => Effect.Effect<LinuxIdentity, LinuxIdentityExhaustedError>;
  /** The identities these accounts already have; an account without one is left out. */
  readonly identitiesOf: (
    accountIds: ReadonlyArray<string>,
  ) => Effect.Effect<ReadonlyArray<LinuxIdentity>>;
  /**
   * The identities with these login names (a home is `/home/<name>`): whose a home sealant lists
   * is, when its person runs nothing Mend could name them by.
   */
  readonly identitiesNamed: (
    names: ReadonlyArray<string>,
  ) => Effect.Effect<ReadonlyArray<LinuxIdentity>>;
}

/** Each account's Linux identity in a person layout: a stable name and uid, allocated the first time. */
export class LinuxIdentitiesRepo extends Context.Service<
  LinuxIdentitiesRepo,
  LinuxIdentitiesRepoShape
>()("@mend/db/repos/harness-layouts/LinuxIdentitiesRepo") {
  static readonly make: Effect.Effect<LinuxIdentitiesRepoShape, never, PgClient.PgClient> =
    Effect.gen(function* () {
      const sql = yield* PgClient.PgClient;
      const identityRow = (accountId: string) =>
        sql`
          SELECT user_id AS "userId", name, uid FROM linux_identities
          WHERE user_id = ${accountId}`.pipe(
          Effect.orDie,
          Effect.map((rows) => (rows[0] === undefined ? null : identityOf(rows[0]))),
        );
      const ensureIdentity = Effect.fnUntraced(function* (accountId: string) {
        const existing = yield* identityRow(accountId);
        if (existing !== null) return existing;
        // Concurrent first runs of different accounts race for the same next uid; the loser of
        // the unique key asks again. A name another account holds moves on to the next proposal.
        for (let attempt = 0, races = 0; attempt < NAME_ATTEMPTS && races < 64; ) {
          const name = linuxLoginNameOf(accountId, attempt);
          const inserted = yield* sql`
            INSERT INTO linux_identities (user_id, name, uid)
            SELECT ${accountId}, ${name}, COALESCE(MAX(uid), ${LINUX_UID_FIRST - 1}) + 1
              FROM linux_identities
            ON CONFLICT (user_id) DO NOTHING
            RETURNING user_id AS "userId", name, uid`.pipe(
            Effect.map((rows) => ({ rows, violated: null })),
            Effect.catch((error) =>
              Effect.succeed({ rows: [], violated: uniqueViolationConstraint(error) ?? "other" }),
            ),
          );
          if (inserted.rows[0] !== undefined) return identityOf(inserted.rows[0]);
          const now = yield* identityRow(accountId);
          if (now !== null) return now;
          if (inserted.violated === "other") {
            return yield* new LinuxIdentityExhaustedError({
              accountId,
              message: `no uid left in ${LINUX_UID_RANGE.first}–${LINUX_UID_RANGE.last}`,
            });
          }
          if (inserted.violated === "linux_identities_name_key") attempt++;
          else races++;
        }
        return yield* new LinuxIdentityExhaustedError({
          accountId,
          message: "no Linux login name could be allocated",
        });
      });
      const identitiesOf = Effect.fnUntraced(function* (accountIds: ReadonlyArray<string>) {
        if (accountIds.length === 0) return [];
        const rows = yield* sql`
          SELECT user_id AS "userId", name, uid FROM linux_identities
          WHERE user_id IN ${sql.in([...accountIds])}
          ORDER BY uid`.pipe(Effect.orDie);
        return rows.map(identityOf);
      });
      const identitiesNamed = Effect.fnUntraced(function* (names: ReadonlyArray<string>) {
        if (names.length === 0) return [];
        const rows = yield* sql`
          SELECT user_id AS "userId", name, uid FROM linux_identities
          WHERE name IN ${sql.in([...names])}
          ORDER BY uid`.pipe(Effect.orDie);
        return rows.map(identityOf);
      });
      return LinuxIdentitiesRepo.of({
        ensureIdentity,
        identitiesOf,
        identitiesNamed,
      });
    });
  static readonly layer: Layer.Layer<LinuxIdentitiesRepo, never, PgClient.PgClient> = Layer.effect(
    this,
    this.make,
  );
}
