import { requestOpened } from "@mend/network/http-observation";
import {
  type EnvironmentAuthInvalidError,
  type EnvironmentInternalError,
  ORCHESTRATION_PROTOCOL_QUERY_PARAM,
  ORCHESTRATION_PROTOCOL_VERSION,
  WsRpcGroup,
} from "@mend/t3-contracts";
import { detachTrace, logFailure } from "@mend/telemetry";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerRespondable from "effect/http/HttpServerRespondable";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as RpcSerialization from "effect/rpc/RpcSerialization";
import * as RpcServer from "effect/rpc/RpcServer";
import * as Schedule from "effect/Schedule";

import { AssetUrls } from "./assets.ts";
import { AttachmentUploads } from "./attachment-uploads.ts";
import { GatewayAuth, type AuthenticatedBearer } from "./auth.ts";
import { GatewayEnvironment } from "./environment.ts";
import { authInvalid, internal } from "./http-errors.ts";
import { Projections } from "./hub.ts";
import { RpcScopeAuthorizationLayer } from "./rpc-scopes.ts";
import { GatewayRpcHandlers } from "./rpc.ts";
import { SocketBearer } from "./socket-bearer.ts";
import { WebSocketTickets } from "./tickets.ts";
import { GatewayWorkers } from "./workers.ts";

/**
 * `GET /ws`: t3code's RPC socket (ADR 0012, handshake step 3). The client spends a WebSocket
 * ticket from `POST /api/auth/websocket-ticket` in `?wsTicket=` and names the orchestration
 * protocol it speaks; then every frame is Effect RPC in JSON against t3code's `WsRpcGroup`.
 */

/** The query parameter t3code's client puts the ticket in (`t3:apps/server/src/auth/EnvironmentAuth.ts`). */
export const WEBSOCKET_TICKET_QUERY_PARAM = "wsTicket";
/** What t3code's clients say they are on the socket URL (`t3:packages/client-runtime/src/authorization/remote.ts`). */
export const CLIENT_APP_VERSION_QUERY_PARAM = "clientAppVersion";

/**
 * How long, at most, a socket whose device was revoked or whose bearer expired stays open for the calls in flight to be
 * answered: their typed refusals reach the client before the socket closes. A subscription that is
 * not refused stays open until then.
 */
const REFUSED_SOCKET_GRACE = "2 seconds";
/** How often a refused socket looks whether its calls in flight were answered. */
const REFUSED_SOCKET_POLL = "10 millis";

/** One call of one client of the socket. */
const keyOf = (clientId: number, requestId: string | number) => `${clientId}:${requestId}`;

/**
 * The socket's protocol, counting the calls in flight: a request is in flight from the moment it
 * arrives until its exit was written to the socket.
 */
const trackInFlight = (protocol: RpcServer.Protocol["Service"]) => {
  const inFlight = new Set<string>();
  const tracked: RpcServer.Protocol["Service"] = {
    ...protocol,
    run: (f) =>
      protocol.run((clientId, data) => {
        if (data._tag === "Request") inFlight.add(keyOf(clientId, data.id));
        return f(clientId, data);
      }),
    send: (clientId, response, transferables) =>
      protocol.send(clientId, response, transferables).pipe(
        Effect.tap(() =>
          Effect.sync(() => {
            if (response._tag === "Exit") inFlight.delete(keyOf(clientId, response.requestId));
          }),
        ),
      ),
  };
  /** Waits until every call in flight now has been answered. */
  const answered = Effect.suspend(() => {
    const pending = Array.from(inFlight);
    const done = () => pending.every((key) => !inFlight.has(key));
    return Effect.void.pipe(
      Effect.repeat({ until: done, schedule: Schedule.spaced(REFUSED_SOCKET_POLL) }),
    );
  });
  return { tracked, answered };
};

/** t3code's own check (`hasCompatibleOrchestrationProtocol` in t3:apps/server/src/ws.ts). */
export const hasCompatibleOrchestrationProtocol = (url: URL): boolean =>
  url.searchParams.get(ORCHESTRATION_PROTOCOL_QUERY_PARAM) ===
  String(ORCHESTRATION_PROTOCOL_VERSION);

/** What a socket's handlers read that is the same for every socket: closed over once at the root. */
export type SocketRootServices =
  | GatewayEnvironment
  | AssetUrls
  | AttachmentUploads
  | GatewayWorkers;

/**
 * The services every socket's handlers share, taken once when the route is built and given to
 * each socket's layer as they are (`SocketRpcLayer`). Exactly those four, picked by tag: the
 * route's build fiber also holds its scope, layer memo map, span, log annotations and whatever
 * else its graph provides, and each socket's RPC server runs in the socket's own.
 */
export const captureSocketRootServices: Effect.Effect<
  Context.Context<SocketRootServices>,
  never,
  SocketRootServices
> = Effect.map(
  Effect.context<SocketRootServices>(),
  Context.pick(GatewayEnvironment, AssetUrls, AttachmentUploads, GatewayWorkers),
);

/**
 * One socket's RPC services: its person's handlers, and the scope check every call passes first.
 * Built once per socket, over the `SocketBearer` the route provides. It cannot be built once for
 * the process: `RpcGroup.toLayer` (effect 4.0.5, `rpc/RpcGroup.d.ts`) makes every service a
 * handler yields a requirement of the layer and captures it when the layer is built
 * (`Rpc.Handler.context`), and only middleware on the group's methods could provide one per call.
 * `WsRpcGroup` is t3code's contract, copied verbatim, so the bearer comes in at build.
 */
const SocketRpcLayer: Layer.Layer<
  Layer.Success<typeof GatewayRpcHandlers> | Layer.Success<typeof RpcScopeAuthorizationLayer>,
  never,
  SocketRootServices | SocketBearer
> = Layer.merge(GatewayRpcHandlers, RpcScopeAuthorizationLayer);

/** t3code's answer to a client without the protocol parameter: 426 and what it needs. */
const protocolIncompatible = () =>
  HttpServerResponse.jsonUnsafe(
    {
      code: "orchestration_protocol_incompatible",
      message: `Update this client to one that supports orchestration protocol ${ORCHESTRATION_PROTOCOL_VERSION}.`,
      orchestrationProtocolVersion: ORCHESTRATION_PROTOCOL_VERSION,
    },
    { status: 426 },
  );

export const WebSocketRouteLayer: Layer.Layer<
  never,
  never,
  | HttpRouter.HttpRouter
  | GatewayAuth
  | WebSocketTickets
  | GatewayEnvironment
  | Projections
  | AssetUrls
  | AttachmentUploads
  | GatewayWorkers
  | RpcSerialization.RpcSerialization
> = Layer.unwrap(
  Effect.gen(function* () {
    const serialization = yield* RpcSerialization.RpcSerialization;
    const rootServices = yield* captureSocketRootServices;
    const auth = yield* GatewayAuth;
    const tickets = yield* WebSocketTickets;
    const projections = yield* Projections;

    /**
     * As t3code reads an upgrade: a ticket when the URL carries one, else the request's own
     * bearer. Either way the session must still be live, and Mend must still pair its device: a
     * warm hub would otherwise answer a revoked device from memory until the next periodic check.
     */
    const authenticateUpgrade = (
      request: HttpServerRequest.HttpServerRequest,
      url: URL,
    ): Effect.Effect<AuthenticatedBearer, EnvironmentAuthInvalidError | EnvironmentInternalError> =>
      Effect.gen(function* () {
        const ticket = url.searchParams.get(WEBSOCKET_TICKET_QUERY_PARAM)?.trim() ?? "";
        let bearer: AuthenticatedBearer;
        if (ticket.length === 0) {
          bearer = yield* auth.authenticate(request.headers["authorization"]);
        } else {
          const sessionId = yield* tickets.consume(ticket);
          if (Option.isNone(sessionId)) return yield* authInvalid("invalid_credential");
          bearer = yield* auth.authenticateSession(sessionId.value);
        }
        // A ticket's issue asked Mend a moment ago, so this is answered from that; a header's
        // bearer is asked here (review 0.36, T1).
        yield* auth.confirmDevice(bearer);
        return bearer;
      }).pipe(
        Effect.catchTags({
          GatewayCredentialMissing: () => authInvalid("missing_credential"),
          GatewayCredentialInvalid: (error) =>
            authInvalid("invalid_credential", error.dpopFailureReason),
          GatewayDeviceUnconfirmed: (error) => internal("internal_error", error),
          GatewayStateError: (error) => internal("internal_error", error),
        }),
      );

    return HttpRouter.add(
      "GET",
      "/ws",
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const url = HttpServerRequest.toURL(request);
        if (Option.isNone(url) || !hasCompatibleOrchestrationProtocol(url.value)) {
          return protocolIncompatible();
        }
        const bearer = yield* authenticateUpgrade(request, url.value);

        // One RPC server per socket, holding this person's handlers, as t3code builds one per
        // connection. It lives in the request's scope, which lasts as long as the socket.
        // The person's hub, held while the socket is open (ADR 0012, "Projection").
        const hub = yield* projections.hub(bearer.session);
        // Authenticated, with its hub: the request is open, and its span ends here. The socket
        // lives on for hours; nothing it carries joins this request's trace (SLNT-1404).
        yield* requestOpened(101);
        const { protocol, httpEffect } = yield* RpcServer.makeProtocolWithHttpEffectWebsocket;
        const { tracked, answered } = trackInFlight(protocol);
        // Each call is a span of its own, parented on the trace the client sent with it (SLNT-1355),
        // never on the socket's handshake: the socket outlives every call made over it. A call
        // that came with no trace starts its own.
        yield* RpcServer.make(WsRpcGroup, { spanPrefix: "mend.gateway.rpc" }).pipe(
          Effect.provideService(RpcServer.Protocol, tracked),
          // This person's handlers, and every call's scope checked against this bearer's before
          // its handler runs.
          Effect.provide(SocketRpcLayer),
          Effect.provideService(SocketBearer, {
            session: bearer.session,
            hub,
            clientAppVersion:
              url.value.searchParams.get(CLIENT_APP_VERSION_QUERY_PARAM)?.trim() || undefined,
          }),
          Effect.provideContext(rootServices),
          // It runs for the socket's life; one that fails or dies leaves every call unanswered,
          // so how is logged, with its whole cause. The socket closing interrupts it: silent.
          logFailure("t3 gateway's RPC server for a socket stopped", {
            bearerSessionId: bearer.session.sessionId,
          }),
          detachTrace,
          Effect.forkScoped,
        );
        // The socket ends where its bearer does: when Mend refuses the bearer's device token
        // (revoked), whichever token the person's hub reads with, or when the bearer expires.
        // Either way the calls in flight are answered first: a typed refusal is written before
        // the socket closes, never lost to the close.
        const closing = answered.pipe(
          Effect.timeoutOption(REFUSED_SOCKET_GRACE),
          Effect.as(HttpServerResponse.empty({ status: 401 })),
        );
        const now = yield* Clock.currentTimeMillis;
        return yield* Effect.raceAllFirst([
          detachTrace(httpEffect),
          hub.refusal(bearer.session.deviceToken).pipe(Effect.andThen(closing)),
          Effect.sleep(Math.max(0, DateTime.toEpochMillis(bearer.expiresAt) - now)).pipe(
            Effect.andThen(
              Effect.logInfo("t3 gateway closed a socket whose bearer expired", {
                bearerSessionId: bearer.session.sessionId,
              }),
            ),
            Effect.andThen(closing),
          ),
        ]);
      }).pipe(
        Effect.provideService(RpcSerialization.RpcSerialization, serialization),
        Effect.catchTags({
          EnvironmentAuthInvalidError: HttpServerRespondable.toResponse,
          EnvironmentInternalError: HttpServerRespondable.toResponse,
        }),
      ),
    );
  }),
);
