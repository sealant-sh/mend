import { ConversationStorageError, isTransientStorageFailure } from "@mend/db";
import { Cause, Effect, Schedule } from "effect";

import { failureName } from "./protocol-steer.ts";

/**
 * Whether an attempt failed only because storage was away (a lost connection, a deadlock, a
 * timeout, a server restarting), so the same attempt can land later. A repo method that turns
 * its SQL errors into defects still carries the SQL error, so this reads defects too. Anything
 * else, a TypeError or a broken invariant, fails the same way every time.
 */
export const failedForStorage = (cause: Cause.Cause<unknown>): boolean =>
  cause.reasons.length > 0 &&
  cause.reasons.every((reason) =>
    Cause.isFailReason(reason)
      ? reason.error instanceof ConversationStorageError || isTransientStorageFailure(reason.error)
      : Cause.isDieReason(reason)
        ? isTransientStorageFailure(reason.defect)
        : true,
  ) &&
  !Cause.hasInterruptsOnly(cause);

/**
 * Runs `attempt` again, a second apart, while it fails only because storage is away, so it
 * lands once storage answers. Any other failure would fail the same way on every pass: it is
 * logged as an error and returned at once, never retried.
 */
export const retried = <A, E = never>(
  attempt: Effect.Effect<A, E>,
  warning: string,
  about: Readonly<Record<string, string>>,
): Effect.Effect<A, E> =>
  attempt.pipe(
    Effect.sandbox,
    Effect.tapError((cause) =>
      Cause.hasInterruptsOnly(cause)
        ? Effect.void
        : failedForStorage(cause)
          ? Effect.logWarning(warning).pipe(
              Effect.annotateLogs({ ...about, failure: failureName(cause) }),
            )
          : Effect.logError(`${warning} · not retried: it is not a storage failure`).pipe(
              Effect.annotateLogs({
                ...about,
                failure: failureName(cause),
                cause: Cause.pretty(cause),
              }),
            ),
    ),
    Effect.retry({ schedule: Schedule.spaced("1 second"), while: failedForStorage }),
    Effect.catch(Effect.failCause),
  );
