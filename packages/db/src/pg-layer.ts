import { PgClient } from "@effect/sql-pg";
import { Config, Effect, Layer, Redacted, String as Str } from "effect";
import type { SqlClient, SqlError } from "effect/sql";

import { DEFAULT_POOL_MAX } from "./client.ts";
import { guardListens } from "./events.ts";

/** Every LISTEN on the pool is counted, and none may take its last connection (`guardListens`). */
export const ListenGuardLayer: Layer.Layer<never, never, PgClient.PgClient> = Layer.effectDiscard(
  Effect.flatMap(PgClient.PgClient, (sql) => Effect.sync(() => guardListens(sql))),
);

const PgPoolLayer = PgClient.layerConfig({
  url: Config.Redacted("DATABASE_URL").pipe(
    // The dev-compose default; every real deployment sets DATABASE_URL.
    Config.orElse(() => Config.succeed(Redacted.make("postgres://mend:mend@localhost:5434/mend"))),
  ),
  applicationName: Config.succeed("mend"),
  // Mend shares its database server with Sealant, and a small hosted Postgres allows few
  // connections (alpha's allows 50 for both). An unset cap is the client's default of 10 per pool,
  // and Mend holds three pools; say it (docs: "The database runs out of connections").
  maxConnections: Config.Int("MEND_DATABASE_POOL_MAX").pipe(Config.withDefault(DEFAULT_POOL_MAX)),
  transformResultNames: Config.succeed(Str.snakeToCamel),
  transformQueryNames: Config.succeed(Str.camelToSnake),
});

/**
 * Mend's pool, with its LISTEN guard installed on it. Consumers yield the pool's clients; the guard
 * is given the same pool const, so both hold one pool.
 */
export const PgLayer: Layer.Layer<
  PgClient.PgClient | SqlClient.SqlClient,
  Config.ConfigError | SqlError.SqlError
> = Layer.mergeAll(PgPoolLayer, ListenGuardLayer.pipe(Layer.provide(PgPoolLayer)));
