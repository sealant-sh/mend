import { Context, Effect, Layer, References, Scope, Tracer } from "effect";

/**
 * The services `R` from the running fiber's context, to provide later to work that runs somewhere
 * else (a method called after `make`, a forked fiber, a callback a host runs). `R` never names a
 * fiber's own entries: the work takes the scope, memo map, span and log context it runs in.
 *
 * `Effect.context<R>()` narrows only the type: at runtime it returns the fiber's whole context.
 * Provided later, that context is merged over the one already there, so without this:
 *
 * - its `Scope` replaces the scope of an `Effect.scoped` region or `RcMap` entry around the work,
 *   and what the work acquires stays open until the capturing scope closes (for a layer's `make`,
 *   process shutdown);
 * - its parent span, log annotations, log spans and stack frame replace the caller's, so the
 *   work's spans hang off the capturing fiber's trace and its logs lose the caller's annotations;
 * - its layer memo map replaces the caller's.
 *
 * This drops all six, as sealant's `servicesOf` does.
 */
export const capturedServices = <R>(): Effect.Effect<Context.Context<R>, never, R> =>
  Effect.map(Effect.context<R>(), (context) =>
    Context.makeUnsafe<R>(
      Context.omit(
        Scope.Scope,
        Layer.CurrentMemoMap,
        Tracer.ParentSpan,
        References.CurrentLogAnnotations,
        References.CurrentLogSpans,
        References.CurrentStackFrame,
      )(context).mapUnsafe,
    ),
  );
