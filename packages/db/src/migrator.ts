import { Layer } from "effect";
import { Migrator, type SqlClient, type SqlError } from "effect/sql";

import { migrations } from "./migrations.ts";

/** Runs pending migrations at boot, inside a transaction, tracked in `mend_migrations`. */
export const MigratorLayer: Layer.Layer<
  never,
  Migrator.MigrationError | SqlError.SqlError,
  SqlClient.SqlClient
> = Layer.effectDiscard(
  Migrator.make({})({
    loader: Migrator.fromRecord(migrations),
    table: "mend_migrations",
  }),
);
