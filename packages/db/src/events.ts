import type { PgClient } from "@effect/sql-pg";
import { MendPointer } from "@mend/api-contracts/events";
import { Effect, Schema, Stream } from "effect";
import type * as Scope from "effect/Scope";
import type { SqlError } from "effect/sql/SqlError";

/**
 * One NOTIFY channel carries every domain change; the SSE endpoint and the
 * dispatcher wake on it instead of tight-polling. Payloads are small pointers
 * ("something about this issue/run changed") — clients re-read state through
 * the API, they never trust the payload as data.
 */
export const MEND_EVENTS_CHANNEL = "mend_events";

/** The pointer union every NOTIFY on the channel carries (`MendPointer` in the API contract). */
export { MendPointer };

const encodeEvent = Schema.encodeEffect(Schema.fromJsonString(MendPointer));

/**
 * Inside a transaction the notify rides the transaction's own connection, so PostgreSQL delivers
 * it at COMMIT and drops it on ROLLBACK; outside one it is sent at once. `sql.notify` would check
 * out a second pooled connection and send before the caller commits.
 */
export const notifyEvent = (sql: PgClient.PgClient, event: MendPointer) =>
  tryNotifyEvent(sql, event).pipe(Effect.orDie);

/** `notifyEvent` with the query's failure typed, for a transaction whose caller decides on it. */
export const tryNotifyEvent = (sql: PgClient.PgClient, event: MendPointer) =>
  Effect.gen(function* () {
    const payload = yield* encodeEvent(event).pipe(Effect.orDie);
    yield* sql`SELECT pg_notify(${MEND_EVENTS_CHANNEL}, ${payload})`;
  });

/** The client's own pool size when none is set. */
const CLIENT_DEFAULT_POOL = 10;

/** LISTEN connections each pool holds now: every one is pinned for as long as its stream runs. */
const pinned = new WeakMap<PgClient.PgClient, number>();

/** The pool's size: a pooled client's config carries it, though `PgClientConfig` does not say so. */
const poolSize = (sql: PgClient.PgClient) => {
  const config = sql.config;
  return "maxConnections" in config && typeof config.maxConnections === "number"
    ? config.maxConnections
    : CLIENT_DEFAULT_POOL;
};

/** How many LISTEN connections a pool may pin: all but one, which is left for queries. */
export const listenBudget = (sql: PgClient.PgClient) => poolSize(sql) - 1;

export const listenRefusal = (sql: PgClient.PgClient, channel: string) =>
  `a LISTEN on ${channel} would pin connection ${(pinned.get(sql) ?? 0) + 1} of a pool of ${poolSize(sql)}, and a pool whose every connection listens answers no query · subscribe to the events bus (packages/db/src/events-bus.ts) instead of calling listenEvents`;

const guarded = new WeakSet<PgClient.PgClient>();

/**
 * Counts every LISTEN the client takes, however its caller reached it (`listenEvents`, a direct
 * `sql.listen`, an alias of the service tag), and refuses, as a defect, the one that would leave
 * its pool no connection for queries. `PgLayer` installs it on Mend's pool.
 */
export const guardListens = (sql: PgClient.PgClient): void => {
  if (guarded.has(sql)) return;
  guarded.add(sql);
  const listen = sql.listen;
  const counted: PgClient.PgClient["listen"] = (channel) =>
    Effect.gen(function* () {
      if ((pinned.get(sql) ?? 0) >= listenBudget(sql)) {
        return yield* Effect.die(new Error(listenRefusal(sql, channel)));
      }
      yield* Effect.acquireRelease(
        Effect.sync(() => pinned.set(sql, (pinned.get(sql) ?? 0) + 1)),
        () => Effect.sync(() => pinned.set(sql, (pinned.get(sql) ?? 1) - 1)),
      );
      return yield* listen(channel);
    });
  Reflect.set(sql, "listen", counted);
};

/**
 * LISTEN on the channel: succeeds once PostgreSQL confirms it, with the payloads from then on. The
 * stream holds the scope's connection and fails with its `SqlError` when it drops.
 */
export const openEvents = (
  sql: PgClient.PgClient,
): Effect.Effect<Stream.Stream<string, SqlError>, SqlError, Scope.Scope> =>
  Effect.map(sql.listen(MEND_EVENTS_CHANNEL), (notifications) =>
    Stream.map(Stream.fromQueue(notifications), (notification) => notification.payload),
  );

/** The channel's payloads, from the moment PostgreSQL confirms the LISTEN (`openEvents`). */
export const listenEvents = (sql: PgClient.PgClient): Stream.Stream<string, SqlError> =>
  Stream.unwrap(openEvents(sql));
