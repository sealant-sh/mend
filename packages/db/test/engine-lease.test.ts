import { PgClient } from "@effect/sql-pg";
import {
  ConfigProvider,
  Deferred,
  Duration,
  Effect,
  Exit,
  Fiber,
  Layer,
  Redacted,
  Scope,
} from "effect";
import { SqlClient } from "effect/sql";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  ENGINE_LEASE_KEY,
  EngineLease,
  EngineLeaseLost,
  type EngineLeaseLostError,
} from "../src/engine-lease.ts";
import { postgresTestConfig } from "./postgres.ts";

/** Runs in a throwaway PostgreSQL database. See postgresTestConfig for local opt-out. */
const postgres = postgresTestConfig();
const SCRATCH_DB = `mend_engine_lease_test_${process.pid}_${Date.now()}`;
const scratchUrl = (() => {
  const url = new URL(postgres.adminUrl);
  url.pathname = `/${SCRATCH_DB}`;
  return url.toString();
})();
const adminLayer = PgClient.layer({ url: Redacted.make(postgres.adminUrl) });
const withAdmin = <A, E>(effect: Effect.Effect<A, E, SqlClient.SqlClient>) =>
  Effect.runPromise(effect.pipe(Effect.provide(adminLayer), Effect.scoped));

/** One Mend server's pool over the scratch database. */
const serverPool = () => PgClient.layer({ url: Redacted.make(scratchUrl) });

/** One server's engine lease, built in `scope`; its exit says whether it took the lock. */
const buildLease = (
  scope: Scope.Scope,
  onLost: (error: EngineLeaseLostError) => Effect.Effect<void> = () => Effect.void,
  heartbeat: Duration.Duration = Duration.millis(100),
) =>
  Layer.buildWithScope(
    EngineLease.layer.pipe(
      Layer.provide(serverPool()),
      Layer.provide(Layer.succeed(EngineLeaseLost, { onLost })),
      Layer.provide(
        ConfigProvider.layerAdd(
          ConfigProvider.fromUnknown({
            MEND_ENGINE_LEASE_HEARTBEAT: `${Duration.toMillis(heartbeat)} millis`,
          }),
          { asPrimary: true },
        ),
      ),
    ),
    scope,
  ).pipe(Effect.exit);

/** Reads `effect` until `done` holds, for up to ten seconds. */
const eventually = <A, E, R>(effect: Effect.Effect<A, E, R>, done: (value: A) => boolean) =>
  Effect.gen(function* () {
    for (let attempt = 0; attempt < 200; attempt++) {
      const value = yield* effect;
      if (done(value)) return value;
      yield* Effect.sleep("50 millis");
    }
    return yield* effect;
  });

/** Ends a backend of the scratch database, as a dropped connection would. */
const terminate = (pid: number) =>
  Effect.promise(() =>
    withAdmin(
      Effect.flatMap(SqlClient.SqlClient, (sql) => sql`SELECT pg_terminate_backend(${pid})`),
    ),
  );

/** The backends holding the engine lock in the scratch database, by application name. */
const lockHolders = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  return yield* sql<{ readonly applicationName: string; readonly pid: number }>`
    SELECT a.application_name AS "applicationName", a.pid
    FROM pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid
    WHERE l.locktype = 'advisory' AND l.granted AND a.datname = ${SCRATCH_DB}`;
});

/** How many backends of the scratch database wait for an advisory lock. */
const waitingForTheLock = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ readonly waiting: number }>`
    SELECT count(*)::int AS waiting
    FROM pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid
    WHERE l.locktype = 'advisory' AND NOT l.granted AND a.datname = ${SCRATCH_DB}`;
  return rows[0]?.waiting ?? 0;
});

describe.skipIf(postgres.skip)("one session engine per database", () => {
  beforeAll(async () => {
    await withAdmin(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql.unsafe(`CREATE DATABASE ${SCRATCH_DB}`);
      }),
    );
  });

  afterAll(async () => {
    await withAdmin(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql.unsafe(`DROP DATABASE IF EXISTS ${SCRATCH_DB} WITH (FORCE)`);
      }),
    );
  });

  it("refuses a second engine while the first holds the database, and lets one start once it has shut down", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const first = yield* Scope.make();
        const held = yield* buildLease(first);
        expect(Exit.isSuccess(held)).toBe(true);

        const second = yield* Scope.make();
        const refused = yield* buildLease(second);
        expect(Exit.isFailure(refused)).toBe(true);
        if (Exit.isFailure(refused)) {
          expect(String(refused.cause)).toContain("EngineLeaseHeldError");
        }
        yield* Scope.close(second, Exit.void);

        // A clean shutdown gives the lock back at once: the next server starts.
        yield* Scope.close(first, Exit.void);
        const third = yield* Scope.make();
        const next = yield* buildLease(third);
        expect(Exit.isSuccess(next)).toBe(true);
        yield* Scope.close(third, Exit.void);
      }),
    );
    expect(await withAdmin(lockHolders)).toEqual([]);
  });

  it("holds the lock on a connection of its own, outside the pool", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const scope = yield* Scope.make();
        const held = yield* buildLease(scope);
        expect(Exit.isSuccess(held)).toBe(true);
        const holders = yield* Effect.promise(() => withAdmin(lockHolders));
        expect(holders.map((holder) => holder.applicationName)).toEqual(["mend-engine-lease"]);
        yield* Scope.close(scope, Exit.void);
      }),
    );
  });

  it("takes the lock again on a new connection when its connection drops and nobody took it", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const lost = yield* Deferred.make<EngineLeaseLostError>();
        const scope = yield* Scope.make();
        yield* buildLease(scope, (error) => Deferred.succeed(lost, error).pipe(Effect.asVoid));
        const [before] = yield* Effect.promise(() => withAdmin(lockHolders));
        if (before === undefined) return yield* Effect.die("the lease holds nothing");
        yield* terminate(before.pid);
        // Held again by a new backend of the lease, and never reported lost.
        const again = yield* eventually(
          Effect.promise(() => withAdmin(lockHolders)),
          (holders) => holders.length === 1 && holders[0]?.pid !== before.pid,
        );
        expect(again.map((holder) => holder.applicationName)).toEqual(["mend-engine-lease"]);
        expect(yield* Deferred.isDone(lost)).toBe(false);
        yield* Scope.close(scope, Exit.void);
      }),
    );
  });

  it("reports the lock lost when its connection drops and another engine takes it first", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const lost = yield* Deferred.make<EngineLeaseLostError>();
        const scope = yield* Scope.make();
        yield* buildLease(
          scope,
          (error) => Deferred.succeed(lost, error).pipe(Effect.asVoid),
          Duration.millis(300),
        );
        const [before] = yield* Effect.promise(() => withAdmin(lockHolders));
        if (before === undefined) return yield* Effect.die("the lease holds nothing");
        // Another server's engine, already waiting for the lock: it takes it the moment the
        // first one's connection is gone, before the first can take it again, and keeps it.
        const rivalHolds = yield* Deferred.make<void>();
        const rival = yield* Effect.gen(function* () {
          const pg = yield* PgClient.PgClient;
          const connection = yield* pg.reserve;
          yield* connection.executeRaw("select pg_advisory_lock(hashtextextended($1, 0))", [
            ENGINE_LEASE_KEY,
          ]);
          yield* Deferred.succeed(rivalHolds, undefined);
          return yield* Effect.never;
        }).pipe(Effect.scoped, Effect.provide(serverPool()), Effect.forkChild);
        yield* eventually(
          Effect.promise(() => withAdmin(waitingForTheLock)),
          (waiting) => waiting > 0,
        );
        yield* terminate(before.pid);
        yield* Deferred.await(rivalHolds).pipe(Effect.timeout("10 seconds"));
        const error = yield* Deferred.await(lost).pipe(Effect.timeout("10 seconds"));
        expect(error._tag).toBe("EngineLeaseLostError");
        yield* Scope.close(scope, Exit.void);
        yield* Fiber.interrupt(rival);
      }),
    );
  });

  it("is nothing to take for a process alone by construction", async () => {
    const key = await Effect.runPromise(
      Effect.map(EngineLease, (lease) => lease.key).pipe(Effect.provide(EngineLease.layerUnshared)),
    );
    expect(key).toBe(ENGINE_LEASE_KEY);
  });
});
