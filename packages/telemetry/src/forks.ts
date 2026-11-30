import { Cause, Effect } from "effect";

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
