import { RemovalFence, RemovalInProgress } from "@mend/api-contracts";
import {
  isRemovalFenced,
  isRemovalStopped,
  isRemovedProject,
  type RetainedProject,
} from "@mend/db";
import {
  PURGING_PROJECT_WORK_REFUSED,
  REMOVED_PROJECT_START_REFUSED,
  REMOVED_PROJECT_WORK_REFUSED,
  REMOVAL_START_REFUSED,
  REMOVAL_START_REFUSED_STOPPED,
} from "@mend/domain/workbench";
import { Cause, Effect, Layer } from "effect";

/**
 * A request that would change a removed project the caller can still see, refused by
 * `ProjectAccess` before it reads anything more: the access check's twin of the database's fence,
 * in the same words a person reads there, saying to restore the project first.
 */
export const removedProjectWorkRefused = (state: RetainedProject["state"]): RemovalInProgress =>
  new RemovalInProgress({
    message: state === "purging" ? PURGING_PROJECT_WORK_REFUSED : REMOVED_PROJECT_WORK_REFUSED,
  });

/**
 * New work a removal's mark refused in the database (migration 0166's triggers, or
 * `refuseStartWhileRemoving`), as the person reads it; null for any other failure. The fence is
 * a failed query, and a failed query is a defect, so it is read from the cause: the API's error
 * boundary answers every route with it, and `refusedWhileRemoving` types it for `SessionStart`,
 * whose Slack caller has no boundary.
 */
export const removalInProgressOf = (cause: Cause.Cause<unknown>): RemovalInProgress | null =>
  isRemovalFenced(cause)
    ? new RemovalInProgress({
        message: isRemovedProject(cause)
          ? REMOVED_PROJECT_START_REFUSED
          : isRemovalStopped(cause)
            ? REMOVAL_START_REFUSED_STOPPED
            : REMOVAL_START_REFUSED,
      })
    : null;

/** A start whose refusal by a removal's mark its caller reads as `RemovalInProgress`. */
export const refusedWhileRemoving = <A, E, R>(
  start: Effect.Effect<A, E, R>,
): Effect.Effect<A, E | RemovalInProgress, R> =>
  start.pipe(
    Effect.catchCause((cause): Effect.Effect<never, E | RemovalInProgress> => {
      if (Cause.hasInterruptsOnly(cause)) return Effect.failCause(cause);
      const refusal = removalInProgressOf(cause);
      return refusal === null ? Effect.failCause(cause) : Effect.fail(refusal);
    }),
  );

/**
 * The contract's `RemovalFence`: it only declares `RemovalInProgress` on every endpoint, so it runs
 * each request as it is. The refusal is raised where the removal is met (`ProjectAccess`, or the
 * database's fence the error boundary reads).
 */
export const RemovalFenceLayer: Layer.Layer<RemovalFence> = Layer.succeed(RemovalFence)(
  (httpEffect) => httpEffect,
);
