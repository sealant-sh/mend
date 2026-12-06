import type { Worker } from "node:worker_threads";

import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";

/** Four workers left over 850 MiB of data headroom at a 256 MiB parent load with 64 MiB code ranges. */
export const GATEWAY_WORKER_LIMIT = 4;

/** A live isolate owns its permit until stop finishes, including while pooled and idle. */
export interface GatewayWorker {
  readonly worker: Worker;
  readonly stop: Effect.Effect<void>;
}

export interface GatewayWorkersShape {
  /**
   * Wait interruptibly for one of the gateway's `GATEWAY_WORKER_LIMIT` permits, then start a
   * worker whose idempotent `stop` terminates it and gives the permit back.
   */
  readonly start: (create: () => Worker) => Effect.Effect<GatewayWorker>;
}

/**
 * The gateway's worker isolates (find's parser pool, regex highlighting), capped together at
 * `GATEWAY_WORKER_LIMIT` so they fit the process's memory whoever starts them. One instance per
 * process: provide `layer` once at the composition root. Closing its scope terminates every worker
 * still live.
 */
export class GatewayWorkers extends Context.Service<GatewayWorkers, GatewayWorkersShape>()(
  "@mend/t3-gateway/workers/GatewayWorkers",
) {
  static readonly make: Effect.Effect<GatewayWorkersShape, never, Scope.Scope> = Effect.gen(
    function* () {
      const permits = yield* Semaphore.make(GATEWAY_WORKER_LIMIT);
      const live = yield* Effect.acquireRelease(
        Effect.sync(() => new Set<Effect.Effect<void>>()),
        (stops) =>
          Effect.forEach(stops, (stop) => stop, { concurrency: "unbounded", discard: true }),
      );

      // Only waiting is interruptible: canceling a raw take after its increment would lose a permit.
      const takePermit: Effect.Effect<void> = Effect.suspend(() =>
        permits
          .takeIfAvailable(1)
          .pipe(
            Effect.flatMap((taken) =>
              taken
                ? Effect.void
                : permits
                    .withPermits(1)(Effect.void)
                    .pipe(Effect.interruptible, Effect.andThen(takePermit)),
            ),
          ),
      );

      const start = (create: () => Worker): Effect.Effect<GatewayWorker> =>
        Effect.uninterruptible(
          Effect.gen(function* () {
            yield* takePermit;
            const worker = yield* Effect.sync(create).pipe(
              Effect.onError(() => permits.release(1)),
            );
            const stop: Effect.Effect<void> = yield* Effect.cached(
              Effect.promise(() => worker.terminate()).pipe(
                Effect.andThen(permits.release(1)),
                Effect.andThen(Effect.sync(() => live.delete(stop))),
                Effect.asVoid,
              ),
            );
            live.add(stop);
            return { worker, stop: Effect.uninterruptible(stop) };
          }),
        );

      return GatewayWorkers.of({ start });
    },
  );

  static readonly layer: Layer.Layer<GatewayWorkers> = Layer.effect(this, this.make);
}
