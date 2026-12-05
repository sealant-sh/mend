import { Context, Effect, Scope } from "effect";

/**
 * The services `R` from the running fiber's context, to provide later to work that runs somewhere
 * else (a method called after `make`, a forked fiber, a callback a host runs). `R` never names
 * `Scope`: the work takes the scope it runs in.
 *
 * `Effect.context<R>()` narrows only the type: at runtime it returns the fiber's whole context,
 * `Scope` included. Provided later, that context is merged over the one already there, so its
 * `Scope` replaces the scope of an `Effect.scoped` region or `RcMap` entry around the work, and
 * what the work acquires stays open until the capturing scope closes (for a layer's `make`, process
 * shutdown). This drops the `Scope`.
 */
export const capturedServices = <R>(): Effect.Effect<Context.Context<R>, never, R> =>
  Effect.map(Effect.context<R>(), (context) =>
    Context.makeUnsafe<R>(Context.omit(Scope.Scope)(context).mapUnsafe),
  );
