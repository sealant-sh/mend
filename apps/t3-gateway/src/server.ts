import { createServer } from "node:http";

import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import { serveObserved } from "@mend/network/http-observation";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import type * as Etag from "effect/http/Etag";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import type * as HttpPlatform from "effect/http/HttpPlatform";
import type * as HttpRouter from "effect/http/HttpRouter";
import type { ServeError } from "effect/http/HttpServerError";
import * as Layer from "effect/Layer";
import type * as Path from "effect/Path";
import * as RpcSerialization from "effect/rpc/RpcSerialization";
import * as Socket from "effect/socket/Socket";

import { AssetUrlsLive } from "./assets.ts";
import { AttachmentUploadsLive } from "./attachment-uploads.ts";
import { GatewayAuthLive } from "./auth.ts";
import { GatewayConfig } from "./config.ts";
import { GatewayEnvironment, GatewayEnvironmentLive } from "./environment.ts";
import { type FindParser, FindParserLive } from "./find-parser.ts";
import { GatewayRoutesLive } from "./http.ts";
import { ProjectionsLive } from "./hub.ts";
import { MAX_IMAGE_BYTES_PER_MESSAGE } from "./images.ts";
import { type MendClients, MendClientsLive } from "./mend-clients.ts";
import { type GatewayStateServices, GatewayStateLive } from "./state-layer.ts";
import type { GatewayStateError } from "./state.ts";
import { WebSocketTickets, WebSocketTicketsLive } from "./tickets.ts";

/** Mend over fetch. Its own client, so nothing else's `HttpClient` can redirect Mend calls. */
export const MendClientFetchLive: Layer.Layer<MendClients, never, GatewayConfig> =
  MendClientsLive.pipe(Layer.provide(FetchHttpClient.layer));

/**
 * The platform services every socket shares, provided once at the root: RPC's JSON framing, and
 * the WebSocket client a terminal opens to Mend with.
 */
export const GatewayPlatformLayer: Layer.Layer<
  RpcSerialization.RpcSerialization | Socket.WebSocketConstructor
> = Layer.mergeAll(RpcSerialization.layerJson, Socket.layerWebSocketConstructorGlobal);

/**
 * The routes over the services only they read: attachment uploads, asset URLs, the gateway's auth
 * and each person's projections. The services those share with the rest of the gateway (state, its
 * environment, the Mend client, the WebSocket tickets) stay open, for the root below and for the
 * test assembly, which yields them.
 */
export const GatewayRoutesNoDeps: Layer.Layer<
  never,
  never,
  GatewayServerServices | GatewayRootServices
> = GatewayRoutesLive.pipe(
  Layer.provide(Layer.mergeAll(AttachmentUploadsLive, AssetUrlsLive)),
  Layer.provide(GatewayAuthLive),
  Layer.provide(ProjectionsLive),
);

/**
 * The routes with every service they need, given a config and find's parser. Each tier serves
 * every tier above it, so state, tickets and the Mend client are built once and shared by every
 * route; nothing above reads a service of the root's own.
 */
export const GatewayAppLive: Layer.Layer<never, GatewayStateError, GatewayServerServices> =
  GatewayRoutesNoDeps.pipe(
    Layer.provide(Layer.mergeAll(WebSocketTicketsLive, GatewayEnvironmentLive)),
    Layer.provide(MendClientFetchLive),
    Layer.provide(GatewayStateLive),
    Layer.provide(GatewayPlatformLayer),
  );

/**
 * What the listener and the process give the routes: the router and the HTTP platform the asset
 * routes serve files with, find's parser, and the config.
 */
type GatewayServerServices =
  | HttpRouter.HttpRouter
  | HttpPlatform.HttpPlatform
  | Etag.Generator
  | FileSystem.FileSystem
  | Path.Path
  | FindParser
  | GatewayConfig;

/** What the root's own tiers give the routes. */
type GatewayRootServices =
  | WebSocketTickets
  | GatewayEnvironment
  | MendClients
  | GatewayStateServices
  | RpcSerialization.RpcSerialization
  | Socket.WebSocketConstructor;

/** The full 80 MiB image batch expands in base64; leave 1 MiB for RPC and attachment metadata. */
export const gatewayHttpServerLayer = (
  host: string,
  port: number,
): Layer.Layer<Layer.Success<ReturnType<typeof NodeHttpServer.layer>>, ServeError> =>
  NodeHttpServer.layer(createServer, {
    host,
    port,
    websocket: { maxPayload: Math.ceil(MAX_IMAGE_BYTES_PER_MESSAGE / 3) * 4 + 1024 * 1024 },
  });

/** The gateway listening on the configured host and port. */
export const GatewayServerLive = Layer.unwrap(
  Effect.gen(function* () {
    const config = yield* GatewayConfig;
    return serveObserved(GatewayAppLive).pipe(
      Layer.provide(FindParserLive),
      Layer.provide(gatewayHttpServerLayer(config.host, config.port)),
    );
  }),
);
