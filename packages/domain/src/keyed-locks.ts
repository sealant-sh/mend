import { Duration, Effect, RcMap, Scope, Semaphore } from "effect";

/** One permit per key, for work on one thing (a worktree, an executor) that must not overlap. */
export interface KeyedLocks<K> {
  /** `effect`, run while it holds `key`'s permit. */
  readonly withLock: (
    key: K,
  ) => <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
  /**
   * Takes `key`'s permit and holds it until the scope closes: for a hold that outlives the effect
   * that took it (work forked off while the key stays held). Waiting for it can be interrupted.
   */
  readonly hold: (key: K) => Effect.Effect<void, never, Scope.Scope>;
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
      // The permit is released before the map lets go of the key (finalizers run in reverse).
      hold: (key) =>
        RcMap.get(locks, key).pipe(
          Effect.flatMap((lock) =>
            Effect.acquireRelease(lock.take(1), () => lock.release(1), { interruptible: true }),
          ),
          Effect.asVoid,
        ),
    }),
  );
