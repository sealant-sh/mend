import { quietWhenIdle, survivePass } from "@mend/telemetry";
import { Effect, Layer, Schedule } from "effect";

import { PROTOCOL_IDLE_SWEEP_INTERVAL } from "./protocol-idle-stop.ts";
import { TerminalIdleStop } from "./terminal-idle-stop.ts";

/** The minute's pass, in every worker; the claim keeps each stop to one of them. */
export const TerminalIdleStopScheduleLayer: Layer.Layer<never, never, TerminalIdleStop> =
  Layer.effectDiscard(
    Effect.gen(function* () {
      const idle = yield* TerminalIdleStop;
      yield* Effect.forkScoped(
        idle.sweep().pipe(
          survivePass("terminal idle stop: pass failed"),
          Effect.repeat(Schedule.spaced(PROTOCOL_IDLE_SWEEP_INTERVAL)),
          // A pass that stopped nothing leaves no trace (SLNT-1404).
          quietWhenIdle,
        ),
      );
    }),
  );
