import { Cause, Effect, Exit, Option } from "effect";

/**
 * Cleanup that must run however a step ends (audit A23). `Effect.tapError` sees typed failures
 * only: a defect (an `orDie`'d query, a call that throws) or an interruption (a shutdown) skips
 * it, and what it would have closed runs on until the platform's TTL.
 *
 * A cleanup here that fails adds its failure to the step's cause (`Effect.onExit`).
 */

/** A launch step's failure in words: its error's message, a defect's, or that it was interrupted. */
export const failureWords = (cause: Cause.Cause<unknown>): string => {
  const error = Cause.findErrorOption(cause);
  if (Option.isNone(error) && Cause.hasInterruptsOnly(cause)) return "interrupted";
  const failure = Option.isSome(error) ? error.value : Cause.squash(cause);
  if (failure instanceof Error) return failure.message;
  if (typeof failure === "object" && failure !== null && "message" in failure) {
    return String(failure.message);
  }
  return String(failure);
};

/**
 * Runs `cleanup` when `self` fails or dies, never when it is only interrupted: for state an
 * interruption leaves for the next start to read (a session row left `starting` for recovery).
 */
export const onFailureOrDefect =
  <E, E2, R2>(cleanup: (cause: Cause.Cause<E>) => Effect.Effect<unknown, E2, R2>) =>
  <A, R>(self: Effect.Effect<A, E, R>): Effect.Effect<A, E | E2, R | R2> =>
    Effect.onExit(self, (exit) =>
      Exit.isSuccess(exit) || Cause.hasInterruptsOnly(exit.cause)
        ? Effect.void
        : Effect.asVoid(cleanup(exit.cause)),
    );

/**
 * Runs `cleanup` on every end of `self` but success: a failure, a defect or an interruption. For
 * what nothing would ever undo otherwise (a take, a reservation, a scratch directory).
 */
export const onAnyFailure =
  <E, E2, R2>(cleanup: (cause: Cause.Cause<E>) => Effect.Effect<unknown, E2, R2>) =>
  <A, R>(self: Effect.Effect<A, E, R>): Effect.Effect<A, E | E2, R | R2> =>
    Effect.onExit(self, (exit) =>
      Exit.isSuccess(exit) ? Effect.void : Effect.asVoid(cleanup(exit.cause)),
    );

/** The handoff `untilRecorded` gives its body. */
export interface Unrecorded {
  /**
   * Runs the write that names the opened thing durably. Once it succeeds the thing is its
   * record's: no later exit of the guard releases it, an interruption right after the write
   * included. The write itself stays interruptible, so a store that does not answer never holds
   * a shutdown; one interrupted mid-write releases the thing, and a row it may have left names
   * one that is gone, which recovery reads as ended.
   */
  readonly record: <A, E, R>(write: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
}

/**
 * Owns something already opened (a process, an executor) that nothing durable names yet. Until
 * `body` records it through `record`, any exit of `body` but success (a typed failure, a defect or
 * an interruption) runs `release` with the cause. After the record, ending it is the record's
 * business: a failure further on leaves it alone.
 */
export const untilRecorded = <A, E, R, E2, R2>(
  release: (cause: Cause.Cause<unknown>) => Effect.Effect<unknown, E2, R2>,
  body: (unrecorded: Unrecorded) => Effect.Effect<A, E, R>,
): Effect.Effect<A, E | E2, R | R2> =>
  Effect.suspend(() => {
    let recorded = false;
    const unrecorded: Unrecorded = {
      record: (write) =>
        Effect.onExit(write, (exit) =>
          Effect.sync(() => {
            if (Exit.isSuccess(exit)) recorded = true;
          }),
        ),
    };
    return Effect.onExit(body(unrecorded), (exit) =>
      recorded || Exit.isSuccess(exit) ? Effect.void : Effect.asVoid(release(exit.cause)),
    );
  });

/**
 * A best-effort launch step: a typed failure (the platform refusing an exec, storage briefly
 * unreachable) is logged and answered with `fallback`, never the launch's to fail on. A defect is
 * a bug, not a reason to carry on, and an interruption is the launch's own (a shutdown, a scope
 * closing): both pass on, so the launch's exit handler sees them as they are.
 */
export const warnOnFailure =
  <B>(message: string, sessionId: string, fallback: B) =>
  <A, E, R>(self: Effect.Effect<A, E, R>): Effect.Effect<A | B, never, R> =>
    self.pipe(
      Effect.catch((error) =>
        Effect.logWarning(message).pipe(
          Effect.annotateLogs({ sessionId, cause: Cause.pretty(Cause.fail(error)) }),
          Effect.as(fallback),
        ),
      ),
    );
