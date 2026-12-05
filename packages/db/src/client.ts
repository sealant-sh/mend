// The shim is an ambient declaration, which an import cannot load; it rides with this module into
// every program that compiles the db package.
// oxlint-disable-next-line typescript/triple-slash-reference
/// <reference path="./drizzle-effect-sql-error.d.ts" />
import { PgClient } from "@effect/sql-pg";
import * as PgDrizzle from "drizzle-orm/effect-postgres";
import { Layer } from "effect";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";

import { relations } from "./schema/relations.ts";

/**
 * Postgres owns product state; Sealant owns raw recordings (docs/archive/ARCHITECTURE.md §3).
 * Tables/columns are snake_case; the client transforms to camelCase at the
 * boundary so rows decode straight into domain schemas.
 */
/** MEND_DATABASE_POOL_MAX when unset: the connections one Mend pool may hold. */
export const DEFAULT_POOL_MAX = 6;

/** Schema-aware Drizzle client over the same Effect PostgreSQL pool used by existing repositories. */
export type MendDatabase = PgDrizzle.EffectPgDatabase<typeof relations> & {
  readonly $client: PgClient.PgClient;
};

export const make: Effect.Effect<MendDatabase, never, PgClient.PgClient> =
  PgDrizzle.makeWithDefaults({ relations });

export class MendDB extends Context.Service<MendDB, MendDatabase>()("@mend/db/MendDB") {
  static readonly layer: Layer.Layer<MendDB, never, PgClient.PgClient> = Layer.effect(MendDB, make);
}
