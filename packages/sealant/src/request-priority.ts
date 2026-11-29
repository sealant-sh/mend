import { AsyncLocalStorage } from "node:async_hooks";

import { detachTrace } from "@mend/telemetry";
import { RequestPriority, type RequestPriorityLevel } from "@sealant/sdk/effect";
import { Effect, Fiber, Scope } from "effect";
import { dual } from "effect/Function";

/** The allowance a workflow asks sealant to spend, independent of its resource principal. */
export type SealantRequestPriority = RequestPriorityLevel;

type PrioritySource = SealantRequestPriority | (() => SealantRequestPriority);

/**
 * The priority the SDK's Promise facade reads at HTTP dispatch. The facade runs every call on a
 * runtime of its own, where no fiber reference of the caller's reaches, so the facade's handles
 * (workspaces, runs, sessions) still need the async context. Calls on `@sealant/sdk/effect` read
 * the SDK's `RequestPriority` reference instead, which `withSealantRequestPriority` sets as well.
 * The async context goes with the last facade handle Mend holds.
 */
const priority = new AsyncLocalStorage<PrioritySource>();

const resolve = (source: PrioritySource | undefined): SealantRequestPriority =>
  typeof source === "function" ? source() : (source ?? "normal");

/** Read at HTTP dispatch, including through SDK handles and their separate Promise runtime. */
export const sealantRequestPriority = (): SealantRequestPriority => resolve(priority.getStore());

/**
 * Scope a workflow and its retries without changing concurrent work. Starting the fiber inside
 * the async context carries priority through the SDK's Promise runtime; the SDK's
 * `RequestPriority` reference carries it to its Effect services, read once when the scope opens
 * (a provider's later answers reach facade calls only). The caller's services, scope and
 * interruptibility are preserved; interruption waits for the workflow's finalizers.
 */
export const withSealantRequestPriority =
  (value: PrioritySource) =>
  <A, E, R>(self: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
    Effect.uninterruptibleMask((restore) =>
      Effect.flatMap(Effect.context<R>(), (context) =>
        restore(
          Effect.callback<A, E>((resume) => {
            const fiber = priority.run(value, () =>
              Effect.runForkWith(context)(
                restore(
                  Effect.provideServiceEffect(
                    self,
                    RequestPriority,
                    Effect.sync(() => resolve(value)),
                  ),
                ),
                { uninterruptible: true },
              ),
            );
            fiber.addObserver(resume);
            return Fiber.interrupt(fiber);
          }),
        ),
      ),
    );

/** A person-facing entrypoint defaults to interactive; an explicit background scope stays normal. */
export const withInteractiveSealant = <A, E, R>(
  self: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> =>
  Effect.suspend(() => self.pipe(withSealantRequestPriority(priority.getStore() ?? "interactive")));

/**
 * Fork maintenance in its owner's scope without inheriting a person's interactive allowance, or
 * the trace it was forked in (SLNT-1404): maintenance outlives the request or the launch that
 * forked it, often by the session's whole life, and would hold that trace open for as long. Each
 * trace it starts is linked to the span it was forked from instead (`detachTrace`).
 */
export const forkSealantBackground: typeof Effect.forkIn = dual(
  (args) => Effect.isEffect(args[0]),
  <A, E, R>(
    self: Effect.Effect<A, E, R>,
    scope: Scope.Scope,
    options?: Parameters<typeof Effect.forkIn>[2],
  ) => Effect.forkIn(self.pipe(withSealantRequestPriority("normal"), detachTrace), scope, options),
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
