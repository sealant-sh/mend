import { NodeRuntime } from "@effect/platform-node";
import { flushTelemetry, reportCause, telemetryLayer } from "@mend/telemetry";
import { Config, Effect, Layer } from "effect";

import { MainLayer, MendModeConfig } from "./app-layer.ts";
import { RedactingConsoleLive } from "./redacting-console.ts";

/** The Mend API server's entrypoint: the root (`app-layer.ts`) under telemetry, launched. */

// Graceful shutdown gets a deadline. runMain interrupts the main fiber on
// SIGTERM/SIGINT and unwinds finalizers — but an uninterruptible pending
// platform promise inside a watch fiber can wedge that unwind forever,
// leaving a half-dead server: HTTP gone, Service ports and
// session sockets still held, the watch runner waiting on a child that will
// never exit. The timer is unref'd: a clean unwind exits on its own first;
// the deadline only fires for a wedge, and the OS reclaims every fd.
// Telemetry drains at the signal too, within the deadline: a wedged unwind never reaches its
// finalizer, and the spans and errors that explain the wedge would go with the process.
for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.once(signal, () => {
    setTimeout(() => process.exit(0), 5000).unref();
    void flushTelemetry(2000);
  });
}

/**
 * Traces, logs and errors to Sentry when the process has a `SENTRY_DSN`, and nothing otherwise
 * (`@mend/telemetry`; SLNT-1355). Beneath everything, so every layer builds with its tracer, and a
 * server that fails to start reports why.
 */
const TelemetryLive = Layer.unwrap(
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

// Every log line goes through a console that strips URL credentials.
NodeRuntime.runMain(
  Layer.launch(
    ReportedMainLayer.pipe(Layer.provide(TelemetryLive), Layer.provide(RedactingConsoleLive)),
  ),
);
