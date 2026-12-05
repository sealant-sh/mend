import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { makeMcpAppsClient, type MendMcpApps } from "./mcp-app-client.ts";
import { MendHttp } from "./mend-client.ts";

/** A session's MCP apps in Mend: listed, read, called and kept in context. */
export class MendMcpAppsClient extends Context.Service<MendMcpAppsClient, MendMcpApps>()(
  "@mend/t3-gateway/MendMcpAppsClient",
) {}

export const makeMendMcpAppsClient: Effect.Effect<MendMcpApps, never, MendHttp> = Effect.map(
  MendHttp,
  (mend) => MendMcpAppsClient.of(makeMcpAppsClient(mend.http, mend.mendUrl)),
);

export const MendMcpAppsClientLive: Layer.Layer<MendMcpAppsClient, never, MendHttp> = Layer.effect(
  MendMcpAppsClient,
  makeMendMcpAppsClient,
);
