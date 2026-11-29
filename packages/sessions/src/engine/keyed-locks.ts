import { Duration, Effect, RcMap, Scope, Semaphore } from "effect";

/** One permit per key, for work on one thing (a worktree, an executor) that must not overlap. */
export interface KeyedLocks<K> {
  readonly withLock: (
    key: K,
  ) => <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
}

/**
 * How long a key's permit outlives its last holder. A permit is dropped only when nobody holds or
 * waits for it, so dropping it never lets two holders overlap.
 */
export const KEYED_LOCK_IDLE = Duration.minutes(1);

/**
 * `KeyedLocks` over an `RcMap`: a key's permit is made on first use and dropped once idle, so a
 * long-running server keeps permits only for the keys in use. The permits live in the caller's
 * scope.
 */
export const makeKeyedLocks = <K>(): Effect.Effect<KeyedLocks<K>, never, Scope.Scope> =>
  Effect.map(
    RcMap.make({
      lookup: (_key: K) => Semaphore.make(1),
      idleTimeToLive: KEYED_LOCK_IDLE,
    }),
    (locks): KeyedLocks<K> => ({
      withLock: (key) => (effect) =>
        Effect.scopedWith((holding) =>
          RcMap.get(locks, key).pipe(
            Effect.provideService(Scope.Scope, holding),
            Effect.flatMap((lock) => lock.withPermit(effect)),
          ),
        ),
    }),
  );
