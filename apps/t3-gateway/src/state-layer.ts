import * as Layer from "effect/Layer";

import type { GatewayConfig } from "./config.ts";
import { GatewayAuthState } from "./state-auth.ts";
import { GatewayChoiceState } from "./state-choices.ts";
import { GatewayImageState } from "./state-images.ts";
import { GatewayQueueState } from "./state-queues.ts";
import { GatewayThreadState } from "./state-threads.ts";
import { GatewayDatabase, type GatewayStateError } from "./state.ts";

/** Every state service: what the gateway keeps in its state file. */
export type GatewayStateServices =
  | GatewayAuthState
  | GatewayThreadState
  | GatewayQueueState
  | GatewayImageState
  | GatewayChoiceState;

/** Every state service over one state file at the configured path. */
export const GatewayStateLayer: Layer.Layer<
  GatewayStateServices,
  GatewayStateError,
  GatewayConfig
> = Layer.mergeAll(
  GatewayAuthState.layer,
  GatewayThreadState.layer,
  GatewayQueueState.layer,
  GatewayImageState.layer,
  GatewayChoiceState.layer,
).pipe(Layer.provide(GatewayDatabase.layer));
