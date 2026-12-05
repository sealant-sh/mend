import { Layer } from "effect";

/**
 * A service's `layer` that other services provide, built once per layer graph.
 *
 * effect 4.0.5 memoizes `Layer.effect` but not `Layer.provide` or `Layer.mergeAll`: every reference
 * to a `layer` built with them builds its provide tree again (a scope and a context merge per
 * node), though the service inside is made once. The engine's services provide each other's
 * `layer`, so that work grew exponentially with the graph's depth (SLNT-1533). `Layer.suspend` is
 * memoized, so the tree behind it is built on the first reference and shared after that.
 */
export const memoizedLayer = <ROut, E, RIn>(
  build: () => Layer.Layer<ROut, E, RIn>,
): Layer.Layer<ROut, E, RIn> => Layer.suspend(build);
