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

import { AssetUrls } from "./assets.ts";
import { AttachmentUploads } from "./attachment-uploads.ts";
import { GatewayAuth } from "./auth.ts";
import { GatewayConfig } from "./config.ts";
import { GatewayEnvironment } from "./environment.ts";
import { FindParser } from "./find-parser.ts";
import { GatewayRoutesLayer } from "./http.ts";
import { Projections } from "./hub.ts";
import { MAX_IMAGE_BYTES_PER_MESSAGE } from "./images.ts";
import { type MendClients, MendClientsLayer } from "./mend-clients.ts";
import { type GatewayStateServices, GatewayStateLayer } from "./state-layer.ts";
import type { GatewayStateError } from "./state.ts";
import { WebSocketTickets } from "./tickets.ts";
import { GatewayWorkers } from "./workers.ts";

/** Mend over fetch. Its own client, so nothing else's `HttpClient` can redirect Mend calls. */
export const MendClientFetchLayer: Layer.Layer<MendClients, never, GatewayConfig> =
  MendClientsLayer.pipe(Layer.provide(FetchHttpClient.layer));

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
> = GatewayRoutesLayer.pipe(
  Layer.provide(Layer.mergeAll(AttachmentUploads.layer, AssetUrls.layer)),
  Layer.provide(GatewayAuth.layer),
  Layer.provide(Projections.layer),
);

/**
 * The routes with every service they need, given a config and find's parser. Each tier serves
 * every tier above it, so state, tickets and the Mend client are built once and shared by every
 * route; nothing above reads a service of the root's own.
 */
export const GatewayAppLayer: Layer.Layer<never, GatewayStateError, GatewayServerServices> =
  GatewayRoutesNoDeps.pipe(
    Layer.provide(Layer.mergeAll(WebSocketTickets.layer, GatewayEnvironment.layer)),
    Layer.provide(MendClientFetchLayer),
    Layer.provide(GatewayStateLayer),
    Layer.provide(GatewayPlatformLayer),
  );

/**
 * What the listener and the process give the routes: the router and the HTTP platform the asset
 * routes serve files with, find's parser, the process's worker cap, and the config.
 */
type GatewayServerServices =
  | HttpRouter.HttpRouter
  | HttpPlatform.HttpPlatform
  | Etag.Generator
  | FileSystem.FileSystem
  | Path.Path
  | FindParser
  | GatewayWorkers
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
export const GatewayServerLayer: Layer.Layer<never, GatewayStateError | ServeError, GatewayConfig> =
  Layer.unwrap(
    Effect.gen(function* () {
      const config = yield* GatewayConfig;
      return serveObserved(GatewayAppLayer).pipe(
        Layer.provide(FindParser.layer),
        // One cap on worker isolates for the whole process: find's and highlighting's alike.
        Layer.provide(GatewayWorkers.layer),
        Layer.provide(gatewayHttpServerLayer(config.host, config.port)),
      );
    }),
  );
