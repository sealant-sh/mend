import { detachTrace, logFailureByName } from "@mend/telemetry";
import { RequestPriority, type RequestPriorityLevel } from "@sealant/sdk/effect";
import { Effect, Fiber, Scope } from "effect";
import * as Context from "effect/Context";
import { dual } from "effect/Function";

/** The allowance a workflow asks sealant to spend, independent of its resource principal. */
export type SealantRequestPriority = RequestPriorityLevel;

type PrioritySource = SealantRequestPriority | (() => SealantRequestPriority);

/**
 * A priority that is asked again at each request rather than read once: what a long-lived record
 * stream polls with while the turn it follows starts and ends (`withSealantRequestPriority` with a
 * function). Only the SDK's Promise facade can ask a provider at dispatch, so only the per-call
 * facades `SealantClient` builds read this; every call on `@sealant/sdk/effect` reads
 * `RequestPriority`, which is set from the provider's answer when the scope opens.
 */
export const SealantPriorityProvider: Context.Reference<
  (() => SealantRequestPriority) | undefined
> = Context.Reference<(() => SealantRequestPriority) | undefined>(
  "@mend/sealant/request-priority/SealantPriorityProvider",
  { defaultValue: () => undefined },
);

/** The priority the current fiber's Sealant calls go at: `normal` when nothing set one. */
export const currentSealantRequestPriority: Effect.Effect<SealantRequestPriority> = Effect.gen(
  function* () {
    return (yield* RequestPriority) ?? "normal";
  },
);

/**
 * The priority of the fiber running now, read without running an effect: for a plain callback a
 * fiber calls synchronously (a socket's connect) to keep its caller's priority. Undefined outside
 * any fiber, or where nothing set one.
 */
export const callerSealantRequestPriority = (): SealantRequestPriority | undefined =>
  Fiber.getCurrent()?.getRef(RequestPriority);

/**
 * What a per-call facade is configured with (`SealantConfig.requestPriority`): the provider in
 * context when there is one, else the level in context, else nothing (the operation decides).
 */
export const facadeRequestPriority: Effect.Effect<
  SealantRequestPriority | (() => SealantRequestPriority) | undefined
> = Effect.gen(function* () {
  const provider = yield* SealantPriorityProvider;
  if (provider !== undefined) return provider;
  return yield* RequestPriority;
});

/**
 * Scope a workflow and its retries without changing concurrent work: the SDK's `RequestPriority`
 * reference for its Effect services, and, for a provider, `SealantPriorityProvider` for the facade
 * calls that ask it at each request. Both are fiber references, so forked work inherits them and
 * nothing outside the scope sees them.
 */
export const withSealantRequestPriority =
  (value: PrioritySource) =>
  <A, E, R>(self: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
    typeof value === "function"
      ? self.pipe(
          Effect.provideServiceEffect(
            RequestPriority,
            Effect.sync(() => value()),
          ),
          Effect.provideService(SealantPriorityProvider, value),
        )
      : self.pipe(
          Effect.provideService(RequestPriority, value),
          Effect.provideService(SealantPriorityProvider, undefined),
        );

/** A person-facing entrypoint defaults to interactive; an explicit background scope stays normal. */
export const withInteractiveSealant = <A, E, R>(
  self: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> =>
  Effect.gen(function* () {
    const level = yield* RequestPriority;
    return yield* level === undefined ? self.pipe(withSealantRequestPriority("interactive")) : self;
  });

/**
 * Fork maintenance in its owner's scope without inheriting a person's interactive allowance, or
 * the trace it was forked in (SLNT-1404): maintenance outlives the request or the launch that
 * forked it, often by the session's whole life, and would hold that trace open for as long. Each
 * trace it starts is linked to the span it was forked from instead (`detachTrace`).
 *
 * Nobody joins most of these fibers, so a failure or defect is logged here (audit A24): a
 * maintenance fiber that died would otherwise look like one with nothing to do. It is named and
 * placed, never quoted: a query error's message carries its parameters, a person's words among
 * them. Interruption is how its scope stops it, never logged. A fiber whose work handles its own
 * failure logs nothing more.
 */
export const forkSealantBackground: typeof Effect.forkIn = dual(
  (args) => Effect.isEffect(args[0]),
  <A, E, R>(
    self: Effect.Effect<A, E, R>,
    scope: Scope.Scope,
    options?: Parameters<typeof Effect.forkIn>[2],
  ) =>
    Effect.forkIn(
      self.pipe(
        logFailureByName("background work failed"),
        withSealantRequestPriority("normal"),
        detachTrace,
      ),
      scope,
      options,
    ),
);

/**
 * `forkSealantBackground` for work its caller waits on (with a deadline): it stays in the caller's
 * trace, where it is the caller's own work, and keeps the caller's other references.
 */
export const forkSealantAwaited: typeof Effect.forkIn = dual(
  (args) => Effect.isEffect(args[0]),
  <A, E, R>(
    self: Effect.Effect<A, E, R>,
    scope: Scope.Scope,
    options?: Parameters<typeof Effect.forkIn>[2],
  ) => Effect.forkIn(self.pipe(withSealantRequestPriority("normal")), scope, options),
);
