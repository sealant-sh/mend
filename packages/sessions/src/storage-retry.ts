import { StorageUnavailable } from "@mend/db";
import { Cause, Effect } from "effect";

import { failureName } from "./protocol-steer.ts";

/**
 * Whether `error` says storage was away (a lost connection, a deadlock, a timeout, a server
 * restarting), so the same attempt can land later. Repo methods whose callers wait storage out
 * fail with `StorageUnavailable` for exactly that (`failTransientStorage`); every other failure,
 * a defect above all, fails the same way every time and is never retried.
 */
export const isStorageUnavailable = (error: unknown): error is StorageUnavailable =>
  error instanceof StorageUnavailable;

/** How long a retry waits before the next attempt while storage is away. */
const STORAGE_RETRY_DELAY = "1 second";

/** `E` without `StorageUnavailable`: what is left once storage failures are waited out. */
export type WithoutStorageFailure<E> = Exclude<E, Extract<E, StorageUnavailable>>;

/**
 * Runs `attempt` again, a second apart, while it fails with `StorageUnavailable`, so it lands
 * once storage answers. Any other failure, typed or a defect, would fail the same way on every
 * pass: it is logged as an error and returned at once, never retried. An interrupt passes
 * through untouched.
 */
export const retried = <A, E>(
  attempt: Effect.Effect<A, E>,
  warning: string,
  about: Readonly<Record<string, string>>,
): Effect.Effect<A, WithoutStorageFailure<E>> => {
  const storageFailure = (error: E): error is Extract<E, StorageUnavailable> =>
    isStorageUnavailable(error);
  const reported = attempt.pipe(
    Effect.tapCause((cause) =>
      Cause.hasInterruptsOnly(cause) || cause.reasons.some(isStorageReason)
        ? Effect.void
        : Effect.logError(`${warning} · not retried: it is not a storage failure`).pipe(
            Effect.annotateLogs({
              ...about,
              failure: failureName(cause),
              cause: Cause.pretty(cause),
            }),
          ),
    ),
  );
  const loop: Effect.Effect<A, WithoutStorageFailure<E>> = Effect.catchIf(
    reported,
    storageFailure,
    (error) =>
      Effect.logWarning(warning).pipe(
        Effect.annotateLogs({ ...about, failure: error._tag, operation: error.operation }),
        Effect.andThen(Effect.sleep(STORAGE_RETRY_DELAY)),
        Effect.andThen(Effect.suspend(() => loop)),
      ),
    (error) => Effect.fail(error),
  );
  return loop;
};

const isStorageReason = (reason: Cause.Reason<unknown>): boolean =>
  Cause.isFailReason(reason) && isStorageUnavailable(reason.error);
