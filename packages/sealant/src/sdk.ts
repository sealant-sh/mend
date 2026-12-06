import {
  type SealantConfig,
  SealantConfigLayer,
  SealantLayerNoInfra,
  type SealantServices,
  WebSocketConstructorLayer,
} from "@sealant/sdk/effect";
import { Effect, Layer, Option } from "effect";
import { FetchHttpClient } from "effect/http";

import { SealantEnv } from "./config.ts";

/**
 * Where the shared SDK finds the control plane: `SealantEnv`'s base URL and service key, the key
 * kept `Redacted` all the way to the request's `Authorization` header.
 */
const configLayer: Layer.Layer<SealantConfig, never, SealantEnv> = Layer.unwrap(
  Effect.map(SealantEnv, (env) =>
    SealantConfigLayer.layer({
      baseUrl: env.baseUrl,
      apiKey: Option.getOrUndefined(env.serviceKey),
    }),
  ),
);

/**
 * The SDK's Effect services (`SealantApiClient`, `Workspaces`, `Runs`, `Sessions`,
 * `SealantEvents`), built once for the process: one HTTP client and one events channel, whoever a
 * call is for. A call names its owner with the SDK's `ActingOwner` reference and its urgency with
 * `RequestPriority`, both per fiber, so no client is built per user. Fetch and Node's global
 * `WebSocket` (which sends the attach socket's key as a header, never in the URL) are the
 * transports.
 */
export const SealantSdkLayer: Layer.Layer<SealantServices, never, SealantEnv> =
  SealantLayerNoInfra.pipe(
    Layer.provide([configLayer, FetchHttpClient.layer, WebSocketConstructorLayer]),
  );
