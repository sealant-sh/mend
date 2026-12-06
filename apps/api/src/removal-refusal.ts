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
import { type Cause, Layer } from "effect";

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
 * New work a removal's mark refused in the database (migration 0166's triggers, or an admission
 * `whileAdmitted` refused), as the person reads it; null for any other failure. The triggers
 * guard every write, so their refusal is a failed query, and a failed query is a defect: only the
 * API's error boundary reads it, at the process edge, to answer 409 in place of a 500. A route
 * that checks first (`refuseStartWhileRemoving`) refuses typed and never gets here.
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

/**
 * The contract's `RemovalFence`: it only declares `RemovalInProgress` on every endpoint, so it runs
 * each request as it is. The refusal is raised where the removal is met (`ProjectAccess`, or the
 * database's fence the error boundary reads).
 */
export const RemovalFenceLayer: Layer.Layer<RemovalFence> = Layer.succeed(RemovalFence)(
  (httpEffect) => httpEffect,
);
