import { CaptureRuntime } from "@mend/sessions";
import { survivePass } from "@mend/telemetry";
import { Effect, Layer, Schedule } from "effect";

import { CaptureRetention, RETENTION_INTERVAL } from "./capture-retention.ts";

/** The hourly fiber; a no-op outside capture mode. */
export const CaptureRetentionScheduleLayer: Layer.Layer<
  never,
  never,
  CaptureRetention | CaptureRuntime
> = Layer.effectDiscard(
  Effect.gen(function* () {
    const capture = yield* CaptureRuntime;
    if (!capture.enabled) return;
    const retention = yield* CaptureRetention;
    yield* Effect.forkScoped(
      retention
        .run()
        .pipe(
          survivePass("capture retention: pass failed"),
          Effect.repeat(Schedule.spaced(RETENTION_INTERVAL)),
        ),
    );
  }),
);
