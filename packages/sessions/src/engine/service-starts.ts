import { type SessionId } from "@mend/domain";
import {
  type ServiceBrowserScheme,
  type ServiceDeclarationSource,
  ServiceStartProgress,
  ServiceStartStep,
  ServiceStartSetup,
  type ServiceStopCause,
} from "@mend/domain/workbench";
import { Effect, Stream } from "effect";

import { type ReadyVerdict, type DependencyAddress, type LaunchSpec } from "../service-launch.ts";
import { ServiceStartError } from "./errors.ts";
import {
  type ServicePlan,
  progressTo,
  type StartOutcome,
  type PlanRefusal,
} from "./workspace-services.ts";

/**
 * A dead command's last words — the PTY record replays after settle. Bounded to three seconds
 * and the last 4000 characters, best-effort: what arrived by then is what it said.
 */
export const ptyOutputTail = <E>(
  output: Stream.Stream<{ readonly data: Uint8Array }, E>,
): Effect.Effect<string> => {
  const decoder = new TextDecoder();
  return output.pipe(
    Stream.interruptWhen(Effect.sleep("3 seconds")),
    Stream.runFold(
      () => "",
      (text, chunk) => (text + decoder.decode(chunk.data, { stream: true })).slice(-4000),
    ),
    Effect.map((text) => text.slice(-1500).trim()),
    Effect.orElseSucceed(() => ""),
  );
};

/**
 * How long a recipe start's request waits on its plan (ADR 0017, delivery 9): inside an edge's cut
 * and the CLI's five-minute wait for an answer. The plan runs on after the answer.
 */
export const SERVICE_START_HOLD_MS = 60_000;

export const SERVICE_PLAN_KEPT_MS = 10 * 60_000;

export interface ServiceStart {
  readonly name: string | null;
  readonly port: number;
  readonly protocol: "tcp" | "udp";
  readonly browserScheme: ServiceBrowserScheme;
  readonly declarationSource: ServiceDeclarationSource;
  readonly launch: LaunchSpec;
  /** The file's `[preview]` when it was read for this start, for `MEND_PREVIEW_URL`. */
  readonly filePreview: string | null;
  readonly dependencies: ReadonlyArray<DependencyAddress>;
  readonly beforeAttempt?: Effect.Effect<void, ServiceStartError>;
}

export const outcomeOf = (verdict: ReadyVerdict): StartOutcome =>
  verdict._tag === "Ready" ? { _tag: "Ready" } : { _tag: "NotReady", reason: verdict.reason };

export const PLAN_REFUSAL_WORDS: Record<PlanRefusal, string> = {
  stopped: "a person stopped the preview, so it was not started",
  taken: "another start of the preview began first, so this one started nothing more",
  "claim-lost": "the preparation lost its claim, so this start started nothing more",
};

export const planKey = (sessionId: SessionId, startId: string) => `${sessionId} ${startId}`;

export const admissionOf = (plan: ServicePlan): Effect.Effect<void, ServiceStartError> =>
  Effect.suspend(() =>
    plan.follower === null
      ? Effect.void
      : Effect.flatMap(plan.follower.admit, (refused) => {
          if (refused === null) return Effect.void;
          plan.refused = refused;
          return Effect.fail(new ServiceStartError({ message: PLAN_REFUSAL_WORDS[refused] }));
        }),
  );

export const stepTo = (
  plan: ServicePlan,
  name: string,
  state: ServiceStartStep["state"],
  reason: string | null = null,
) =>
  Effect.suspend(() =>
    progressTo(
      plan,
      new ServiceStartProgress({
        ...plan.progress,
        steps: plan.progress.steps.map((step) =>
          step.name === name ? new ServiceStartStep({ ...step, state, reason }) : step,
        ),
      }),
    ),
  );

export const setupTo = (
  plan: ServicePlan,
  state: ServiceStartSetup["state"],
  step: string | null = null,
  reason: string | null = null,
) =>
  Effect.suspend(() =>
    progressTo(
      plan,
      new ServiceStartProgress({
        ...plan.progress,
        setup: new ServiceStartSetup({ state, step, reason }),
      }),
    ),
  );

export const WORKSPACE_STOP: ServiceStopCause = { kind: "workspace" };
