import type * as NodeServices from "@effect/platform-node/NodeServices";
import { serveObserved } from "@mend/network/http-observation";
import { EnvironmentHttpApi } from "@mend/t3-contracts";
import type * as Config from "effect/Config";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import type * as Fiber from "effect/Fiber";
import * as HttpApiClient from "effect/http-api/HttpApiClient";
import type * as Etag from "effect/http/Etag";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import type * as HttpClient from "effect/http/HttpClient";
import type * as HttpPlatform from "effect/http/HttpPlatform";
import * as HttpServer from "effect/http/HttpServer";
import type { ServeError } from "effect/http/HttpServerError";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Stream from "effect/Stream";
import * as Tracer from "effect/Tracer";

import { GatewayConfig } from "../../src/config.ts";
import { GatewayEnvironment } from "../../src/environment.ts";
import { FindParser } from "../../src/find-parser.ts";
import { type MendCommand } from "../../src/mend-client.ts";
import { type MendClients } from "../../src/mend-clients.ts";
import type { MendEventPointer } from "../../src/mend-workbench.ts";
import type { QueueTimings } from "../../src/queue.ts";
import {
  GatewayPlatformLayer,
  GatewayRoutesNoDeps,
  MendClientFetchLayer,
  gatewayHttpServerLayer,
} from "../../src/server.ts";
import { type GatewayStateServices, GatewayStateLayer } from "../../src/state-layer.ts";
import type { GatewayStateError } from "../../src/state.ts";
import { WebSocketTickets } from "../../src/tickets.ts";
import { GatewayWorkers } from "../../src/workers.ts";
import { mendClient, mendClientFrom } from "./mend-clients.ts";

/** Observes the real launch caller fiber and the refusal its live HTTP client decoded. */
export interface LaunchObserver {
  /** Captures the calling fiber before the real HTTP launch begins. */
  readonly started: (
    sessionId: string,
    fiber: Fiber.Fiber<unknown, unknown>,
  ) => Effect.Effect<void>;
  /** Reports the typed HTTP refusal while allowing the caller to process it normally. */
  readonly failed: (
    sessionId: string,
    error: Effect.Error<MendCommand<unknown>>,
  ) => Effect.Effect<void>;
}

type ClientObservers = {
  readonly launchObserver?: LaunchObserver;
  /** Called on the next pull, after the live SSE consumer handled the previous pointer. */
  readonly eventConsumed?: (pointer: MendEventPointer) => Effect.Effect<void>;
  /** Captures a completion effect when the live HTTP device check starts. */
  readonly deviceCheckObserver?: () => Effect.Effect<void>;
};

// These observers wrap the live client without replacing its requests or decoded responses.
const gatewayWithClientObservers = (observers: ClientObservers) => {
  const { launchObserver, eventConsumed, deviceCheckObserver } = observers;
  const client = mendClientFrom(
    Effect.map(mendClient, (live) => ({
      ...live,
      launchProtocol: (...args: Parameters<typeof live.launchProtocol>) =>
        launchObserver === undefined
          ? live.launchProtocol(...args)
          : Effect.gen(function* () {
              const fiber = yield* Effect.fiber;
              yield* launchObserver.started(args[1], fiber);
              return yield* live
                .launchProtocol(...args)
                .pipe(Effect.tapError((error) => launchObserver.failed(args[1], error)));
            }),
      checkDevice: (token: string) =>
        deviceCheckObserver === undefined
          ? live.checkDevice(token)
          : Effect.suspend(() => {
              const completed = deviceCheckObserver();
              return live.checkDevice(token).pipe(Effect.tap(() => completed));
            }),
      events: (token: string) =>
        eventConsumed === undefined
          ? live.events(token)
          : live.events(token).pipe(Stream.rechunk(1), (stream) =>
              Stream.transformPull(stream, (pull) =>
                Effect.sync(() => {
                  let previous: MendEventPointer | null = null;
                  return Effect.gen(function* () {
                    if (previous !== null) yield* eventConsumed(previous);
                    const chunk = yield* pull;
                    previous = chunk[0];
                    return chunk;
                  });
                }),
              ),
            ),
    })),
  ).pipe(Layer.provide(MendClientFetchLayer));
  return gatewayAssembly(client);
};

/**
 * The gateway's routes over its shared services, as `GatewayAppLayer` builds them, with those
 * services merged in: tests yield the tickets, the environment, the Mend client and the state.
 */
const gatewayAssembly = (client: Layer.Layer<MendClients, never, GatewayConfig>) =>
  GatewayRoutesNoDeps.pipe(
    Layer.provideMerge(Layer.mergeAll(WebSocketTickets.layer, GatewayEnvironment.layer)),
    Layer.provideMerge(client),
    Layer.provideMerge(GatewayStateLayer),
    Layer.provide(GatewayPlatformLayer),
  );

/**
 * The gateway on an ephemeral loopback port, in front of `mendUrl`, with its state in memory
 * unless a path is given. The layer's `HttpClient` points at the gateway, so `t3Client` is what a
 * t3code client builds: `HttpApiClient` over the vendored `EnvironmentHttpApi`.
 */
export const gatewayTestLayer = (
  mendUrl: URL,
  statePath = ":memory:",
  options: ClientObservers & {
    readonly hubIdleTimeToLive?: Duration.Input;
    readonly queueTimings?: Partial<QueueTimings>;
    readonly logs?: Array<string>;
    readonly spans?: Array<Tracer.Span>;
    /** The gateway's tracing, as `telemetryLayer` gives it (`tracingOff` with no DSN). */
    readonly tracing?: Layer.Layer<never, Config.ConfigError>;
    /**
     * Find's parser, to share one worker pool across gateways. Without it the gateway starts its
     * own, as production does.
     */
    readonly parser?: FindParser["Service"];
  } = {},
): Layer.Layer<
  | MendClients
  | GatewayConfig
  | HttpPlatform.HttpPlatform
  | Etag.Generator
  | WebSocketTickets
  | GatewayEnvironment
  | GatewayStateServices
  | HttpServer.HttpServer
  | HttpClient.HttpClient
  | NodeServices.NodeServices,
  Config.ConfigError | GatewayStateError | ServeError
> =>
  serveObserved(
    options.launchObserver === undefined &&
      options.eventConsumed === undefined &&
      options.deviceCheckObserver === undefined
      ? gatewayAssembly(MendClientFetchLayer)
      : gatewayWithClientObservers(options),
    { disableListenLog: true },
  ).pipe(
    Layer.provide(
      options.parser === undefined ? FindParser.layer : Layer.succeed(FindParser, options.parser),
    ),
    Layer.provide(GatewayWorkers.layer),
    Layer.provideMerge(
      HttpServer.layerTestClient.pipe(
        Layer.provide(
          // Fresh: the test's client gets its own fetch client, keepalive off, apart from the one
          // the gateway calls Mend with.
          Layer.fresh(FetchHttpClient.layer).pipe(
            Layer.provide(Layer.succeed(FetchHttpClient.RequestInit)({ keepalive: false })),
          ),
        ),
        Layer.provideMerge(gatewayHttpServerLayer("127.0.0.1", 0)),
      ),
    ),
    Layer.provide(Logger.layer(options.logs === undefined ? [] : [collectingLogger(options.logs)])),
    Layer.provide(options.spans === undefined ? Layer.empty : recordingTracer(options.spans)),
    Layer.provide(options.tracing ?? Layer.empty),
    Layer.provideMerge(
      Layer.succeed(GatewayConfig, {
        mendUrl,
        host: "127.0.0.1",
        port: 0,
        statePath,
        label: "Mend under test",
        ...(options.hubIdleTimeToLive === undefined
          ? {}
          : { hubIdleTimeToLive: options.hubIdleTimeToLive }),
        ...(options.queueTimings === undefined ? {} : { queueTimings: options.queueTimings }),
      }),
    ),
  );

export const t3Client = HttpApiClient.make(EnvironmentHttpApi);

const recordingTracer = (spans: Array<Tracer.Span>) =>
  Layer.succeed(
    Tracer.Tracer,
    Tracer.make({
      span(options) {
        const span = Tracer.nativeTracer.span(options);
        spans.push(span);
        return span;
      },
    }),
  );

/** A logger that keeps each line as `Logger.formatJson` writes it. */
const collectingLogger = (lines: Array<string>) =>
  Logger.make((options) => {
    lines.push(Logger.formatJson.log(options));
  });

/** The token request a t3code client sends when it pairs (`bootstrapRemoteBearerSession`). */
export const tokenRequest = (
  credential: string,
  extra: {
    readonly scope?: string;
    readonly client_label?: string;
    readonly client_device_type?: "desktop" | "mobile" | "tablet" | "bot" | "unknown";
    readonly client_os?: string;
  } = {},
) =>
  ({
    headers: {},
    payload: {
      grant_type: "urn:ietf:params:oauth:grant-type:token-exchange",
      subject_token: credential,
      subject_token_type: "urn:t3:params:oauth:token-type:environment-bootstrap",
      requested_token_type: "urn:ietf:params:oauth:token-type:access_token",
      ...extra,
    },
  }) as const;

export const bearer = (token: string) => ({ authorization: `Bearer ${token}` });

export const PERSON = { id: "user-1", name: "Ada", email: "ada@example.com" } as const;

export const pairedClient = (code: string) =>
  Effect.gen(function* () {
    const client = yield* t3Client;
    const access = yield* client.auth.token(tokenRequest(code, { client_device_type: "desktop" }));
    return { client, access };
  });
