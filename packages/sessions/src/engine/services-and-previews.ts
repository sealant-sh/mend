import { type SessionProcessId, type ServiceId } from "@mend/domain";
import {
  type PreviewPhase,
  type SessionProcess,
  type PreviewStartRefusal,
} from "@mend/domain/workbench";
import { Effect, Deferred } from "effect";

import { type PlanSetup } from "../recipe-plan.ts";
import { type DependencyAddress } from "../service-launch.ts";
import { PreviewStartRefused, ServiceStartError } from "./errors.ts";
import { type ServicePlan, type PlanFollower } from "./workspace-services.ts";

export const firstPhaseOf = (gated: {
  readonly steps: ReadonlyArray<unknown>;
  readonly setup: PlanSetup;
}): PreviewPhase =>
  gated.setup._tag === "Declared" ? "setup" : gated.steps.length > 1 ? "depends" : "service";

/**
 * Its follower gave up (the preparation lost its claim): the plan starts nothing more and ends the
 * setup step it runs. What already runs, a dependency included, keeps running. A plan another
 * caller follows by now, or one that ended, is left as it is.
 */
export const abandonPlan = (plan: ServicePlan, follower: PlanFollower) =>
  Effect.sync(() => {
    if (plan.follower !== follower || Deferred.isDoneUnsafe(plan.done)) return;
    plan.refused = "claim-lost";
    plan.stopped = true;
    Deferred.doneUnsafe(plan.stopping, Effect.void);
  });

/** An attempt's recorded dependencies at their addresses, looked up for a replay of it. */
export interface AttemptDependencies {
  readonly attemptId: SessionProcessId;
  readonly addresses: ReadonlyArray<DependencyAddress>;
}

const PREVIEW_REFUSAL_DETAIL_CHARS = 500;

export const previewRefused = (reason: PreviewStartRefusal, detail?: string) =>
  new PreviewStartRefused({
    reason,
    ...(detail === undefined ? {} : { detail: detail.slice(0, PREVIEW_REFUSAL_DETAIL_CHARS) }),
  });

export const PREVIEW_JOIN_POLL_MS = 250;

export type PreviewStartStep =
  | { readonly _tag: "Preparation" }
  | { readonly _tag: "Join"; readonly attemptId: SessionProcessId }
  | {
      readonly _tag: "Start";
      readonly serviceId: ServiceId;
      readonly source: SessionProcess;
      readonly correlation: string;
    };

export const joinStep = (attemptId: SessionProcessId): PreviewStartStep => ({
  _tag: "Join",
  attemptId,
});

export const awaitPreviewRecipe = (plan: ServicePlan) =>
  Effect.gen(function* () {
    const ended = yield* Deferred.await(plan.done).pipe(
      Effect.mapError(
        (error) =>
          new PreviewStartRefused({
            reason: "command-failed",
            detail: error.message,
            ...(error instanceof ServiceStartError && error.resourceStopped !== undefined
              ? { resourceStopped: error.resourceStopped }
              : {}),
          }),
      ),
    );
    if (ended.outcome._tag !== "Ready" || ended.view.service.currentAttemptId === null)
      return yield* previewRefused("command-failed");
    return ended.view.service.currentAttemptId;
  });
