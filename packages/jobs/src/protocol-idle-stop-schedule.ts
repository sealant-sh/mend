import { quietWhenIdle, survivePass } from "@mend/telemetry";
import { Effect, Layer, Schedule } from "effect";

import { PROTOCOL_IDLE_SWEEP_INTERVAL, ProtocolIdleStop } from "./protocol-idle-stop.ts";

/** The minute's pass, in every worker; the claim keeps each stop to one of them. */
export const ProtocolIdleStopScheduleLayer: Layer.Layer<never, never, ProtocolIdleStop> =
  Layer.effectDiscard(
    Effect.gen(function* () {
      const idle = yield* ProtocolIdleStop;
      yield* Effect.forkScoped(
        idle.sweep().pipe(
          survivePass("protocol idle stop: pass failed"),
          Effect.repeat(Schedule.spaced(PROTOCOL_IDLE_SWEEP_INTERVAL)),
          // A pass that stopped nothing leaves no trace (SLNT-1404).
          quietWhenIdle,
        ),
      );
    }),
  );
