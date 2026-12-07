import { quietWhenIdle, survivePass } from "@mend/telemetry";
import { Effect, Layer, Schedule } from "effect";

import { NODE_REVOCATION_SWEEP_INTERVAL, NodeRevoker } from "./node-revocation.ts";

/** The minute's pass, in every worker; `FOR UPDATE SKIP LOCKED` keeps each row to one worker. */
export const NodeRevocationScheduleLayer: Layer.Layer<never, never, NodeRevoker> =
  Layer.effectDiscard(
    Effect.gen(function* () {
      const revoker = yield* NodeRevoker;
      yield* Effect.forkScoped(
        revoker.sweep().pipe(
          survivePass("node revocation: pass failed"),
          Effect.repeat(Schedule.spaced(NODE_REVOCATION_SWEEP_INTERVAL)),
          // A pass that revoked nothing leaves no trace (SLNT-1404).
          quietWhenIdle,
        ),
      );
    }),
  );
