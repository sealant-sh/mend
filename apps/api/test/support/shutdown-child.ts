import { NodeRuntime } from "@effect/platform-node";
import { Effect, Layer } from "effect";

import { recordStopSignal, signalTeardown } from "../../src/shutdown.ts";

/**
 * A server launched as `main.ts` launches Mend's (`shutdown.test.ts`): it prints `ready` once its
 * layer is built, and `finalized` when its scope closes.
 */
const stopSignal = recordStopSignal();

NodeRuntime.runMain(
  Layer.launch(
    Layer.effectDiscard(
      Effect.acquireRelease(
        Effect.sync(() => process.stdout.write("ready\n")),
        () => Effect.sync(() => process.stdout.write("finalized\n")),
      ),
    ),
  ),
  { teardown: signalTeardown(stopSignal) },
);
