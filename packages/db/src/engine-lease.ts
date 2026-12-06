import { PgClient, PgConnection } from "@effect/sql-pg";
import { logFailure } from "@mend/telemetry";
import {
  Cause,
  Config,
  Context,
  Duration,
  Effect,
  Exit,
  Layer,
  Option,
  Ref,
  Schedule,
  Schema,
  Scope,
} from "effect";
import type { SqlError } from "effect/sql/SqlError";

/**
 * The advisory lock one session engine holds over its database (`EngineLease`). Advisory locks
 * are per database, so two installs that share a Postgres server with separate databases never
 * meet here.
 */
export const ENGINE_LEASE_KEY = "mend:session-engine";

/** How often the lock's connection is checked, unless `MEND_ENGINE_LEASE_HEARTBEAT` says otherwise. */
export const ENGINE_LEASE_HEARTBEAT = Duration.seconds(5);

/** Another Mend engine holds this database: this one does not start. */
export class EngineLeaseHeldError extends Schema.TaggedError<EngineLeaseHeldError>()(
  "EngineLeaseHeldError",
  { message: Schema.String },
) {}

/** The lock went with its connection, and another engine took it before this one could again. */
export class EngineLeaseLostError extends Schema.TaggedError<EngineLeaseLostError>()(
  "EngineLeaseLostError",
  { message: Schema.String },
) {}

const HELD_MESSAGE =
  "Another Mend server's session engine is running against this database. Stop it first, or point this server at a database of its own. Mend runs one engine per database: two would launch, recover and stop the same sessions.";

const LOST_MESSAGE =
  "This Mend server lost its database's engine lock, and another server's engine holds it now. This server stops so that only one engine runs its sessions.";

const WATCH_FAILED_MESSAGE =
  "This Mend server could no longer check that it holds its database's engine lock. It stops, as if the lock were lost, so that two engines never run the same sessions.";

/**
 * What the process does once it has lost the lock to another engine: it must stop, since that
 * engine now runs its sessions. The composition root ends the process; a test observes it.
 */
export class EngineLeaseLost extends Context.Service<
  EngineLeaseLost,
  { readonly onLost: (error: EngineLeaseLostError) => Effect.Effect<void> }
>()("@mend/db/EngineLeaseLost") {}

/** How often the lock's connection is checked: `MEND_ENGINE_LEASE_HEARTBEAT`, 5 seconds unset. */
const HeartbeatConfig = Config.Duration("MEND_ENGINE_LEASE_HEARTBEAT").pipe(
  Config.withDefault(ENGINE_LEASE_HEARTBEAT),
);

/** The pool's connection settings, for one connection of the lease's own outside the pool. */
const leaseConnectionOf = (config: PgClient.PgClient["config"]): PgConnection.Config => ({
  ...(config.url === undefined ? {} : { url: config.url }),
  ...(config.host === undefined ? {} : { host: config.host }),
  ...(config.port === undefined ? {} : { port: config.port }),
  ...(config.path === undefined ? {} : { path: config.path }),
  ...(config.ssl === undefined ? {} : { ssl: config.ssl }),
  ...(config.database === undefined ? {} : { database: config.database }),
  ...(config.username === undefined ? {} : { username: config.username }),
  ...(config.password === undefined ? {} : { password: config.password }),
  ...(config.connectTimeout === undefined ? {} : { connectTimeout: config.connectTimeout }),
  ...(config.stream === undefined ? {} : { stream: config.stream }),
  applicationName: "mend-engine-lease",
  // A peer that went away is noticed by the heartbeat's own timeout as well.
  keepAlive: Duration.seconds(10),
  prepare: false,
});

interface Held {
  readonly connection: PgConnection.PgConnection;
  readonly scope: Scope.Closeable;
}

/**
 * Takes the lock on a connection of its own, or answers none when another session of the
 * database holds it. A connection that took nothing is closed at once.
 */
const take = (config: PgConnection.Config): Effect.Effect<Option.Option<Held>, SqlError> =>
  Effect.uninterruptibleMask((restore) =>
    Effect.gen(function* () {
      const scope = yield* Scope.make();
      const taken = yield* restore(
        Effect.gen(function* () {
          const connection = yield* PgConnection.make(config).pipe(Scope.provide(scope));
          const result = yield* connection.query(
            "select pg_try_advisory_lock(hashtextextended($1, 0)) as held",
            [ENGINE_LEASE_KEY],
          );
          return result.rows[0]?.["held"] === true ? Option.some(connection) : Option.none();
        }),
      ).pipe(
        Effect.onExit((exit) => (Exit.isFailure(exit) ? Scope.close(scope, exit) : Effect.void)),
      );
      if (Option.isNone(taken)) {
        yield* Scope.close(scope, Exit.void);
        return Option.none<Held>();
      }
      return Option.some<Held>({ connection: taken.value, scope });
    }),
  );

/** Gives the lock back and closes its connection; closing alone would release it too. */
const giveBack = (held: Held): Effect.Effect<void> =>
  held.connection
    .query("select pg_advisory_unlock(hashtextextended($1, 0))", [ENGINE_LEASE_KEY])
    .pipe(
      Effect.timeout(Duration.seconds(5)),
      Effect.ignore({ log: "Warn", message: "engine lease: query failed; skipped" }),
      Effect.andThen(Scope.close(held.scope, Exit.void)),
    );

/** How long the lease waits for the database again after its connection dropped. */
const RETAKE_SCHEDULE = Schedule.exponential("500 millis").pipe(
  Schedule.modifyDelay(({ duration }) =>
    Effect.succeed(Duration.min(duration, Duration.seconds(15))),
  ),
);

/**
 * The database's engine lock (`ENGINE_LEASE_KEY`), held by a session-level advisory lock on one
 * connection of the lease's own (never one of the pool's: a pinned pool connection is one fewer
 * for queries, ADR 0017's outage). Taken as the layer builds; another engine holding it fails the
 * build at once with `EngineLeaseHeldError`. Given back when the layer's scope closes.
 *
 * The connection is checked every `heartbeat`. One that dropped took the lock with it: the lease
 * takes it again on a new connection, waiting for the database as long as it takes, since no
 * engine can do anything there meanwhile. Found taken by another engine by then, the lock is lost
 * for good and `onLost` runs: two engines must never run one database's sessions.
 */
const make: Effect.Effect<
  EngineLease["Service"],
  EngineLeaseHeldError | SqlError | Config.ConfigError,
  PgClient.PgClient | EngineLeaseLost | Scope.Scope
> = Effect.gen(function* () {
  const pg = yield* PgClient.PgClient;
  const { onLost } = yield* EngineLeaseLost;
  const config = leaseConnectionOf(pg.config);
  const heartbeat = yield* HeartbeatConfig;
  const first = yield* take(config);
  if (Option.isNone(first)) return yield* new EngineLeaseHeldError({ message: HELD_MESSAGE });
  const held = yield* Ref.make<Option.Option<Held>>(first);
  yield* Effect.addFinalizer(() =>
    Ref.getAndSet(held, Option.none()).pipe(
      Effect.flatMap((current) => (Option.isNone(current) ? Effect.void : giveBack(current.value))),
    ),
  );
  yield* Effect.logInfo("engine lease: this server's session engine holds the database").pipe(
    Effect.annotateLogs({ key: ENGINE_LEASE_KEY }),
  );

  const check = Effect.gen(function* () {
    const current = yield* Ref.get(held);
    if (Option.isNone(current)) return "lost" as const;
    const alive = yield* current.value.connection.query("select 1").pipe(
      Effect.timeout(heartbeat),
      Effect.as(true),
      Effect.orElseSucceed(() => false),
    );
    if (alive) return "held" as const;
    yield* Ref.set(held, Option.none());
    yield* Scope.close(current.value.scope, Exit.void);
    yield* Effect.logWarning("engine lease: the lock's connection dropped · taking the lock again");
    const again = yield* take(config).pipe(
      Effect.tapError((error) =>
        Effect.logWarning("engine lease: the database did not answer · asking again").pipe(
          Effect.annotateLogs({ error: error.message }),
        ),
      ),
      Effect.retry(RETAKE_SCHEDULE),
    );
    if (Option.isNone(again)) return "lost" as const;
    yield* Ref.set(held, again);
    yield* Effect.logInfo("engine lease: the lock is this server's again");
    return "held" as const;
  });

  // Watches the lock until it is lost. A watch that breaks (a bug, a failure no retry covers) can
  // no longer say whether this server holds the lock, so it fails safe as if the lock were lost:
  // a quiet dead watch would let a second engine take the database while this one ran on.
  const watch = Effect.sleep(heartbeat).pipe(
    Effect.andThen(check),
    Effect.repeat({ while: (state) => state === "held" }),
    Effect.as(LOST_MESSAGE),
    Effect.catchCauseIf(
      (cause) => !Cause.hasInterruptsOnly(cause),
      (cause) =>
        Effect.logError("engine lease: the lock's watch failed", cause).pipe(
          Effect.as(WATCH_FAILED_MESSAGE),
        ),
    ),
  );
  yield* watch.pipe(
    Effect.flatMap((message) =>
      Effect.logError(`engine lease: ${message}`).pipe(
        Effect.andThen(onLost(new EngineLeaseLostError({ message }))),
      ),
    ),
    logFailure("engine lease: stopping after the lock was lost failed"),
    Effect.forkScoped,
  );
  return EngineLease.of({ key: ENGINE_LEASE_KEY });
});

/**
 * This process's session engine is the database's one engine (`ENGINE_LEASE_KEY`), for as long as
 * the service lives. The engine is built only over it (`SessionEngineLive`), so recovery, the
 * reapers and every launch run under the lock, and nothing of the engine outlives it.
 */
export class EngineLease extends Context.Service<
  EngineLease,
  {
    /** The lock this process holds. */
    readonly key: string;
  }
>()("@mend/db/EngineLease") {
  /**
   * The lock for a process that is alone by construction (tests over a fake database, a build
   * check): nothing is taken.
   */
  /**
   * The lock, taken as the layer builds (see `make`): what to do on losing it is the root's
   * `EngineLeaseLost`, and the heartbeat is `MEND_ENGINE_LEASE_HEARTBEAT`.
   */
  static readonly layer: Layer.Layer<
    EngineLease,
    EngineLeaseHeldError | SqlError | Config.ConfigError,
    PgClient.PgClient | EngineLeaseLost
  > = Layer.effect(this, make);

  static readonly layerUnshared: Layer.Layer<EngineLease> = Layer.succeed(
    EngineLease,
    EngineLease.of({ key: ENGINE_LEASE_KEY }),
  );
}
