import { NodeRuntime } from "@effect/platform-node";
import { reportCause, telemetryLayer } from "@mend/telemetry";
import { Config, Effect, Layer } from "effect";

import { MainLayer, MendModeConfig } from "./app-layer.ts";
import { RedactingConsoleLayer } from "./redacting-console.ts";
import { recordStopSignal, signalTeardown } from "./shutdown.ts";

/** The Mend API server's entrypoint: the root (`app-layer.ts`) under telemetry, launched. */

/**
 * Traces, logs and errors to Sentry when the process has a `SENTRY_DSN`, and nothing otherwise
 * (`@mend/telemetry`; SLNT-1355). Beneath everything, so every layer builds with its tracer, and a
 * server that fails to start reports why. It is the last layer to close, and drains what it holds
 * as it closes, within a bound.
 */
const TelemetryLayer = Layer.unwrap(
  Effect.gen(function* () {
    const mode = yield* MendModeConfig;
    const version = yield* Config.String("MEND_VERSION").pipe(Config.withDefault("dev"));
    return telemetryLayer({
      name: `mend-${mode}`,
      release: version === "dev" ? undefined : `mend-server@${version}`,
    });
  }),
);

const ReportedMainLayer = MainLayer.pipe(
  Layer.tapCause((cause) => reportCause(cause, { operation: "mend.server.start" })),
);

// SIGTERM or SIGINT interrupts the server: every finalizer runs, telemetry's last, and the process
// exits 143 or 130 (`shutdown.ts`). An unwind that never ends is the supervisor's to end: Docker
// sends SIGKILL once its stop grace runs out.
const stopSignal = recordStopSignal();

// Every log line goes through a console that strips URL credentials.
NodeRuntime.runMain(
  Layer.launch(
    ReportedMainLayer.pipe(Layer.provide(TelemetryLayer), Layer.provide(RedactingConsoleLayer)),
  ),
  { teardown: signalTeardown(stopSignal) },
);
