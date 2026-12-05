import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Scope from "effect/Scope";

import {
  GatewayAuthState,
  type GatewayAuthStateShape,
  makeGatewayAuthState,
} from "../../src/state-auth.ts";
import {
  GatewayChoiceState,
  type GatewayChoiceStateShape,
  makeGatewayChoiceState,
} from "../../src/state-choices.ts";
import {
  GatewayImageState,
  type GatewayImageStateShape,
  makeGatewayImageState,
} from "../../src/state-images.ts";
import type { GatewayStateServices } from "../../src/state-layer.ts";
import {
  GatewayQueueState,
  type GatewayQueueStateShape,
  makeGatewayQueueState,
} from "../../src/state-queues.ts";
import {
  GatewayThreadState,
  type GatewayThreadStateShape,
  makeGatewayThreadState,
} from "../../src/state-threads.ts";
import { GatewayDatabase, type GatewayStateError, openGatewayDatabase } from "../../src/state.ts";

/** Every state verb as one object: what a test that reads and writes the state file calls. */
export type GatewayStateShape = GatewayAuthStateShape &
  GatewayThreadStateShape &
  GatewayQueueStateShape &
  GatewayImageStateShape &
  GatewayChoiceStateShape;

/** The state file at `path`, opened and migrated, with every state service over it. */
export const openGatewayState = (
  path: string,
): Effect.Effect<GatewayStateShape, GatewayStateError, Scope.Scope> =>
  Effect.gen(function* () {
    const database = yield* openGatewayDatabase(path);
    return yield* Effect.gen(function* () {
      return {
        ...(yield* makeGatewayAuthState),
        ...(yield* makeGatewayThreadState),
        ...(yield* makeGatewayQueueState),
        ...(yield* makeGatewayImageState),
        ...(yield* makeGatewayChoiceState),
      };
    }).pipe(Effect.provideService(GatewayDatabase, database));
  });

/** The state services in context, read back as one object. */
export const gatewayState: Effect.Effect<GatewayStateShape, never, GatewayStateServices> =
  Effect.gen(function* () {
    return {
      ...(yield* GatewayAuthState),
      ...(yield* GatewayThreadState),
      ...(yield* GatewayQueueState),
      ...(yield* GatewayImageState),
      ...(yield* GatewayChoiceState),
    };
  });

/** Every state service from one test state object. */
export const gatewayStateLayerOf = (state: GatewayStateShape): Layer.Layer<GatewayStateServices> =>
  Layer.mergeAll(
    Layer.succeed(GatewayAuthState, state),
    Layer.succeed(GatewayThreadState, state),
    Layer.succeed(GatewayQueueState, state),
    Layer.succeed(GatewayImageState, state),
    Layer.succeed(GatewayChoiceState, state),
  );

/** A hub's state fields from one test state object (`PersonHubInput`). */
export const hubStateOf = (state: GatewayStateShape) => ({
  authState: state,
  threadState: state,
  queueState: state,
  imageState: state,
  choiceState: state,
});
