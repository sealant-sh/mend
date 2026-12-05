import { Effect, Deferred } from "effect";

/** Lets go everyone waiting on a hot-pool reconcile pass. */
export const settleWaiters = (waiters: ReadonlyArray<Deferred.Deferred<void>>) =>
  Effect.forEach(waiters, (waiter) => Deferred.succeed(waiter, undefined), { discard: true });

/** A Boat account a key change keeps standbys out of, and the standbys seen to end there. */
export interface LeavingBoatAccount {
  readonly drained: Set<string>;
}

/**
 * Coalesced per-project scheduling: at most one reconcile runs per project, and a trigger
 * landing mid-run re-runs it once more instead of stacking fibers.
 */
export interface HotReconcileState {
  again: boolean;
  /** Settled once a pass that started after they asked has ended. */
  readonly waiting: Array<Deferred.Deferred<void>>;
}
