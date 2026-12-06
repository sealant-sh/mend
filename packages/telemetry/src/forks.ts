import { Cause, Effect, Exit } from "effect";

/**
 * In Effect 4 a forked fiber that fails logs nothing, so a dead poller looks like a quiet one
 * (audit A24). These two go on a forked effect, before the fork. An interruption alone is how a
 * fiber is stopped, not a failure: neither logs one, and neither keeps a loop going past one.
 */

type Context = Readonly<Record<string, unknown>>;

/** A failure the code expected logs as a warning; a defect logs as an error. */
const logCause = (message: string, context: Context, cause: Cause.Cause<unknown>) =>
  (Cause.hasDies(cause) ? Effect.logError : Effect.logWarning)(message, {
    ...context,
    cause: Cause.pretty(cause),
  });

/** `self`, logging `message` with the cause when it fails or dies. */
export const logFailure =
  (message: string, context: Context = {}) =>
  <A, E, R>(self: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
    Effect.tapCause(self, (cause) =>
      Cause.hasInterruptsOnly(cause) ? Effect.void : logCause(message, context, cause),
    );

/** A failure named for a log: its tag, or its class's name, never its message. */
const failureNameOf = (cause: Cause.Cause<unknown>): string => {
  const failure = Cause.squash(cause);
  if (typeof failure !== "object" || failure === null) return typeof failure;
  if ("_tag" in failure && typeof failure._tag === "string") return failure._tag;
  if ("name" in failure && typeof failure.name === "string") return failure.name;
  return "unknown";
};

/** Where it failed: the first frames of its stack, which hold no message. */
const framesOf = (cause: Cause.Cause<unknown>): string => {
  const failure = Cause.squash(cause);
  if (!(failure instanceof Error) || failure.stack === undefined) return "";
  return failure.stack
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.startsWith("at "))
    .slice(0, 5)
    .join(" < ");
};

/** A failure named and placed for a log, never quoted: its tag or class, and its first frames. */
export const failureByName = (
  cause: Cause.Cause<unknown>,
): { readonly failure: string; readonly at: string } => ({
  failure: failureNameOf(cause),
  at: framesOf(cause),
});

/**
 * `logFailure` for work whose failure may carry a person's words (a query error quotes its
 * parameters, a refusal its input): the failure is named and placed, never quoted.
 */
export const logFailureByName =
  (message: string, context: Context = {}) =>
  <A, E, R>(self: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
    Effect.tapCause(self, (cause) =>
      Cause.hasInterruptsOnly(cause)
        ? Effect.void
        : (Cause.hasDies(cause) ? Effect.logError : Effect.logWarning)(message, {
            ...context,
            ...failureByName(cause),
          }),
    );

/**
 * One pass of a loop that runs again on its schedule: a pass that fails or dies is logged as
 * `logFailure` logs it and ends there, so the next pass still runs.
 */
export const survivePass =
  (message: string, context: Context = {}) =>
  <A, E, R>(self: Effect.Effect<A, E, R>): Effect.Effect<void, never, R> =>
    Effect.catchCause(Effect.asVoid(self), (cause) =>
      Cause.hasInterruptsOnly(cause) ? Effect.interrupt : logCause(message, context, cause),
    );

/**
 * `self`, recovered with `f` from every failure but an interrupt: for a boundary that must outlive
 * a bug as well as an expected failure (a detached loop, a subscription, a best-effort cleanup).
 * An interrupt is how work is stopped, never a failure to recover from: it passes through.
 * Where `self` fails only with typed errors a caller expects, use `Effect.catch` instead, so a
 * defect still fails the caller.
 */
export const catchUnlessInterrupted =
  <E, B, E2, R2>(f: (cause: Cause.Cause<E>) => Effect.Effect<B, E2, R2>) =>
  <A, R>(self: Effect.Effect<A, E, R>): Effect.Effect<A | B, E2, R | R2> =>
    Effect.catchCause(self, (cause) =>
      Cause.hasInterruptsOnly(cause) ? Effect.interrupt : f(cause),
    );

/**
 * `Effect.exit`, except that an interrupt passes through: for code that reads how an attempt
 * ended (a failure or a defect alike) and goes on, but must still stop when it is stopped. Where
 * only typed errors are an answer and a defect should fail the caller, use `Effect.result`. A
 * caller that goes on after a defect logs it, with `Cause.pretty`, so the bug is still seen.
 */
export const exitUnlessInterrupted = <A, E, R>(
  self: Effect.Effect<A, E, R>,
): Effect.Effect<Exit.Exit<A, E>, never, R> =>
  Effect.flatMap(Effect.exit(self), (exit) =>
    Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)
      ? Effect.interrupt
      : Effect.succeed(exit),
  );
