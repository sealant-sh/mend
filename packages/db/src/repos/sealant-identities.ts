import { PgClient } from "@effect/sql-pg";
import { SealantIdentityStore, SealantPlatformError, type MendUserRecord } from "@mend/sealant";
import { Effect, Layer } from "effect";

import { failTransientStorage } from "../errors.ts";

/**
 * The Mend user ↔ Sealant user mapping (docs/SEALANT-IDENTITY.md), one row per
 * account once it first touches the platform. Accounts are better-auth's
 * `user` table; the mapping is Mend's. Both are read with plain SQL here —
 * better-auth owns the `user` schema, so the drizzle schema does not model it.
 */
export const SealantIdentityStoreLayer: Layer.Layer<
  SealantIdentityStore,
  never,
  PgClient.PgClient
> = Layer.effect(
  SealantIdentityStore,
  Effect.gen(function* () {
    const sql = yield* PgClient.PgClient;

    const user = Effect.fnUntraced(function* (userId: string) {
      const rows = yield* sql<MendUserRecord>`
        SELECT id, email, name FROM "user" WHERE id = ${userId} LIMIT 1`.pipe(
        storageAway("SealantIdentityStore.user"),
      );
      const row = rows[0];
      return row === undefined ? null : { id: row.id, email: row.email, name: row.name };
    });

    const sealantUserId = Effect.fnUntraced(function* (userId: string) {
      const rows = yield* sql<{ readonly sealantUserId: string }>`
        SELECT sealant_user_id FROM user_sealant_identities WHERE user_id = ${userId} LIMIT 1`.pipe(
        storageAway("SealantIdentityStore.sealantUserId"),
      );
      return rows[0]?.sealantUserId ?? null;
    });

    const record = Effect.fnUntraced(function* (userId: string, sealantId: string) {
      yield* sql`
        INSERT INTO user_sealant_identities (user_id, sealant_user_id)
        VALUES (${userId}, ${sealantId})
        ON CONFLICT (user_id) DO UPDATE SET sealant_user_id = EXCLUDED.sealant_user_id`.pipe(
        storageAway("SealantIdentityStore.record"),
      );
    });

    return { user, sealantUserId, record };
  }),
);

/**
 * A statement storage could not take for a reason that passes, as the retryable platform error
 * every sealant call already fails with (`storage_unavailable`, 503); any other failure dies.
 */
const storageAway =
  (operation: string) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, SealantPlatformError, R> =>
    effect.pipe(
      failTransientStorage(operation),
      Effect.mapError(
        (error) =>
          new SealantPlatformError({
            code: "storage_unavailable",
            status: 503,
            message: `Mend's storage did not answer (${error.operation})`,
            cause: error,
          }),
      ),
    );
