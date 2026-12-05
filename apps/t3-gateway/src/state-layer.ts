import * as Layer from "effect/Layer";

import type { GatewayConfig } from "./config.ts";
import { type GatewayAuthState, GatewayAuthStateLive } from "./state-auth.ts";
import { type GatewayChoiceState, GatewayChoiceStateLive } from "./state-choices.ts";
import { type GatewayImageState, GatewayImageStateLive } from "./state-images.ts";
import { type GatewayQueueState, GatewayQueueStateLive } from "./state-queues.ts";
import { type GatewayThreadState, GatewayThreadStateLive } from "./state-threads.ts";
import { GatewayDatabaseLive, type GatewayStateError } from "./state.ts";

/** Every state service: what the gateway keeps in its state file. */
export type GatewayStateServices =
  | GatewayAuthState
  | GatewayThreadState
  | GatewayQueueState
  | GatewayImageState
  | GatewayChoiceState;

/** Every state service over one state file at the configured path. */
export const GatewayStateLive: Layer.Layer<GatewayStateServices, GatewayStateError, GatewayConfig> =
  Layer.mergeAll(
    GatewayAuthStateLive,
    GatewayThreadStateLive,
    GatewayQueueStateLive,
    GatewayImageStateLive,
    GatewayChoiceStateLive,
  ).pipe(Layer.provide(GatewayDatabaseLive));
