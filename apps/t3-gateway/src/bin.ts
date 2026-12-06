#!/usr/bin/env node
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import { reportCause, telemetryLayer } from "@mend/telemetry";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { GatewayConfig } from "./config.ts";
import { GatewayServerLayer } from "./server.ts";
import { recordStopSignal, signalTeardown } from "./shutdown.ts";

/** Traces, logs and errors to Sentry when given a `SENTRY_DSN`; nothing otherwise (SLNT-1355). */
const TelemetryLayer = Layer.unwrap(
  Effect.gen(function* () {
    const version = yield* Config.String("MEND_VERSION").pipe(Config.withDefault("dev"));
    return telemetryLayer({
      name: "mend-t3-gateway",
      release: version === "dev" ? undefined : `mend-server@${version}`,
    });
  }),
);

// SIGTERM or SIGINT interrupts the gateway: every finalizer runs, telemetry's last (it drains what
// it holds as it closes, within a bound), and the process exits 143 or 130 (`shutdown.ts`).
const stopSignal = recordStopSignal();

// Off unless run: nothing in Mend starts the gateway (ADR 0012, "Access").
NodeRuntime.runMain(
  Layer.launch(
    GatewayServerLayer.pipe(
      Layer.provide(GatewayConfig.layer),
      Layer.tapCause((cause) => reportCause(cause, { operation: "mend.gateway.start" })),
      Layer.provide(TelemetryLayer),
    ),
  ),
  { teardown: signalTeardown(stopSignal) },
);
