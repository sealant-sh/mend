import {
  AuthAccessReadScope,
  AuthAccessWriteScope,
  AuthOrchestrationReadScope,
  EnvironmentAuthenticatedAuth,
  EnvironmentAuthenticatedPrincipal,
  EnvironmentHttpApi,
  ORCHESTRATION_PROTOCOL_HEADER,
  PROVIDER_SEND_TURN_MAX_FILE_BYTES,
} from "@mend/t3-contracts";
import { threadTranscriptHeader } from "@mend/t3-contracts/thread-transcript";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import type * as HttpApiGroup from "effect/http-api/HttpApiGroup";
import type * as Etag from "effect/http/Etag";
import * as HttpEffect from "effect/http/HttpEffect";
import type * as HttpPlatform from "effect/http/HttpPlatform";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import type * as Path from "effect/Path";
import type * as RpcSerialization from "effect/rpc/RpcSerialization";

import { AssetRouteLayer } from "./asset-route.ts";
import type { AssetUrls } from "./assets.ts";
import { AttachmentUploadRouteLayer } from "./attachment-upload-route.ts";
import type { AttachmentUploads } from "./attachment-uploads.ts";
import {
  GatewayAuth,
  type GatewayCredentialInvalid,
  type GatewayDeviceUnconfirmed,
  type GatewayPairingRateLimited,
} from "./auth.ts";
import { GatewayEnvironment } from "./environment.ts";
import { authInvalid, internal, notFound, requestInvalid, scopeRequired } from "./http-errors.ts";
import { Projections } from "./hub.ts";
import { peerRoutes } from "./peer-routes.ts";
import { latestLocalTurnOrdinalOf, snapshotItems } from "./thread-projection.ts";
import { WebSocketTickets } from "./tickets.ts";
import type { GatewayWorkers } from "./workers.ts";
import { WebSocketRouteLayer } from "./ws.ts";

/**
 * The HTTP half of a t3code environment, on t3code's own contract (`EnvironmentHttpApi` in the
 * vendored `environmentHttp.ts`), so paths, payloads, status codes and error bodies are t3code's.
 *
 * Phase 0 serves the `metadata` and `auth` groups and the empty orchestration shell (ADR 0012,
 * "The surface"). `projects` and `pullRequests` arrive with phase 1, and `connect` (T3 Connect's
 * relay, which the gateway never offers) with them, as refusals. The `/ws` RPC socket is beside
 * these routes, in `ws.ts`.
 */
export const GatewayHttpApi = HttpApi.make("environment")
  .add(EnvironmentHttpApi.groups.metadata)
  .add(EnvironmentHttpApi.groups.auth)
  .add(EnvironmentHttpApi.groups.orchestration);

/** t3code challenges a refused DPoP request with `www-authenticate: DPoP`. */
const dpopChallenge = HttpEffect.appendPreResponseHandler((_request, response) =>
  Effect.succeed(HttpServerResponse.setHeader(response, "www-authenticate", "DPoP")),
);

const invalidCredential = (error: GatewayCredentialInvalid) =>
  Effect.andThen(
    error.dpopFailureReason === undefined ? Effect.void : dpopChallenge,
    authInvalid("invalid_credential", error.dpopFailureReason),
  );

/**
 * A claim Mend refused for its rate limit. t3code's token contract declares no rate-limit error, so
 * this is a plain `429 Too Many Requests` with `retry-after` and an RFC 6749-shaped body. t3code's
 * clients report an undeclared status as transient ("returned undeclared status 429"), never as a
 * wrong code to discard, and the code is not spent.
 */
export const pairingRateLimited = (error: GatewayPairingRateLimited) =>
  Effect.succeed(
    HttpServerResponse.jsonUnsafe(
      {
        error: "rate_limited",
        error_description:
          error.retryAfterSeconds === null
            ? "Too many failed pairing codes from this client's address. The code was not spent; try again shortly."
            : `Too many failed pairing codes from this client's address. The code was not spent; try again in ${error.retryAfterSeconds} s.`,
      },
      {
        status: 429,
        headers:
          error.retryAfterSeconds === null
            ? {}
            : { "retry-after": String(error.retryAfterSeconds) },
      },
    ),
  );

/** How soon a client is told to ask again when Mend could not confirm its device. */
const DEVICE_RETRY_AFTER_SECONDS = 5;

/**
 * Mend did not answer whether the bearer's device is still paired, so nothing is served on the
 * gateway's word alone. t3code's contracts declare no unavailable error here, so this is a plain
 * `503 Service Unavailable` with `retry-after`: t3code's clients report an undeclared status as
 * transient and retry, and fall back from an HTTP snapshot to the socket, whose ticket asks again.
 */
export const deviceUnconfirmed = (error: GatewayDeviceUnconfirmed) =>
  Effect.succeed(
    HttpServerResponse.jsonUnsafe(
      { error: "temporarily_unavailable", error_description: error.message },
      { status: 503, headers: { "retry-after": String(DEVICE_RETRY_AFTER_SECONDS) } },
    ),
  );

/**
 * The `x-forwarded-for` a pairing claim carries to Mend: the client's own chain, then the address
 * the gateway saw, the way every proxy in front of Mend appends its hop. Without the second there
 * is nothing to append to, so the client's chain is not passed on alone: Mend would believe it.
 */
export const forwardedChain = (
  forwardedFor: string | undefined,
  remoteAddress: string | undefined,
): string | undefined => {
  if (remoteAddress === undefined || remoteAddress === "") return undefined;
  const chain = forwardedFor?.trim() ?? "";
  return chain === "" ? remoteAddress : `${chain}, ${remoteAddress}`;
};

/** Credentials never sit in a cache (t3code's `CREDENTIAL_RESPONSE_HEADERS`). */
const noStore = HttpEffect.appendPreResponseHandler((_request, response) =>
  Effect.succeed(
    HttpServerResponse.setHeaders(response, { "cache-control": "no-store", pragma: "no-cache" }),
  ),
);

// ─── Authentication middleware ───────────────────────────────────────────────

export const EnvironmentAuthenticatedAuthLayer: Layer.Layer<
  EnvironmentAuthenticatedAuth,
  never,
  GatewayAuth
> = Layer.effect(
  EnvironmentAuthenticatedAuth,
  Effect.gen(function* () {
    const auth = yield* GatewayAuth;
    return (httpEffect) =>
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const bearer = yield* auth.authenticate(request.headers["authorization"]).pipe(
          Effect.catchTags({
            GatewayCredentialMissing: () => authInvalid("missing_credential"),
            GatewayCredentialInvalid: invalidCredential,
            GatewayStateError: (error) => internal("internal_error", error),
          }),
        );
        return yield* httpEffect.pipe(
          Effect.provideService(EnvironmentAuthenticatedPrincipal, {
            sessionId: bearer.session.sessionId,
            subject: bearer.session.mendUser.id,
            method: "bearer-access-token",
            scopes: new Set(bearer.session.scopes),
            expiresAt: bearer.expiresAt,
          }),
        );
      });
  }),
);

// ─── Groups ──────────────────────────────────────────────────────────────────

export const MetadataHandlers = HttpApiBuilder.group(GatewayHttpApi, "metadata", (handlers) =>
  Effect.gen(function* () {
    const environment = yield* GatewayEnvironment;
    // The peer flags postdate the vendored client. Its encoder omits fields it doesn't know.
    return handlers.handle("descriptor", () =>
      Effect.succeed(
        HttpServerResponse.jsonUnsafe({
          ...environment.descriptor,
          capabilities: {
            ...environment.descriptor.capabilities,
            mcpModeLimitHeader: true,
            linkFence: true,
          },
        }),
      ),
    );
  }),
).pipe(
  Layer.satisfiesSuccessType<HttpApiGroup.Service<"environment", "metadata">>(),
  Layer.satisfiesErrorType<never>(),
);

export const AuthHandlers = HttpApiBuilder.group(GatewayHttpApi, "auth", (handlers) =>
  Effect.gen(function* () {
    const auth = yield* GatewayAuth;
    const tickets = yield* WebSocketTickets;

    return (
      handlers
        .handle("session", (args) =>
          auth.sessionState(args.headers.authorization).pipe(
            Effect.catchTags({
              GatewayStateError: (error) => internal("internal_error", error),
              MendUnavailable: (error) => internal("internal_error", error),
            }),
          ),
        )
        // Cookie sessions are the primary environment's web app; the gateway offers bearer tokens
        // only (`sessionMethods`), so no credential is good for one.
        .handle("browserSession", () => authInvalid("invalid_credential"))
        .handle("token", (args) =>
          Effect.gen(function* () {
            yield* noStore;
            const request = yield* HttpServerRequest.HttpServerRequest;
            return yield* auth.exchange({
              credential: args.payload.subject_token,
              scope: args.payload.scope,
              forwardedFor: forwardedChain(
                request.headers["x-forwarded-for"],
                Option.getOrUndefined(request.remoteAddress),
              ),
              dpop: args.headers.dpop !== undefined,
              client: {
                label: args.payload.client_label,
                deviceType: args.payload.client_device_type,
                os: args.payload.client_os,
              },
            });
          }).pipe(
            Effect.catchTags({
              GatewayRequestInvalid: (error) => requestInvalid(error.reason),
              GatewayCredentialInvalid: invalidCredential,
              GatewayPairingRateLimited: pairingRateLimited,
              GatewayStateError: (error) => internal("access_token_issuance_failed", error),
              MendUnavailable: (error) => internal("access_token_issuance_failed", error),
            }),
          ),
        )
        .handle("webSocketTicket", () =>
          Effect.gen(function* () {
            const principal = yield* EnvironmentAuthenticatedPrincipal;
            yield* noStore;
            // A ticket per connect: the moment to ask Mend whether the device is still paired.
            const bearer = yield* auth.authenticateSession(principal.sessionId);
            yield* auth.confirmDevice(bearer);
            return yield* tickets.issue(principal.sessionId);
          }).pipe(
            Effect.catchTags({
              GatewayCredentialInvalid: invalidCredential,
              GatewayDeviceUnconfirmed: deviceUnconfirmed,
              GatewayStateError: (error) => internal("internal_error", error),
            }),
          ),
        )
        // Pairing links and client sessions are administered in Mend (its devices), never here. A
        // paired client never holds the access scopes, so these answer as t3code answers a client
        // with the standard scopes.
        .handle("pairingCredential", () => scopeRequired(AuthAccessWriteScope))
        .handle("pairingLinks", () => scopeRequired(AuthAccessReadScope))
        .handle("revokePairingLink", () => scopeRequired(AuthAccessWriteScope))
        .handle("clients", () => scopeRequired(AuthAccessReadScope))
        .handle("revokeClient", () => scopeRequired(AuthAccessWriteScope))
        .handle("revokeOtherClients", () => scopeRequired(AuthAccessWriteScope))
    );
  }),
).pipe(
  Layer.satisfiesSuccessType<HttpApiGroup.Service<"environment", "auth">>(),
  Layer.satisfiesErrorType<never>(),
);

/**
 * The shell over HTTP, as a client loads it before it subscribes: the person's projection hub,
 * the same one their sockets read (ADR 0012, "Projection").
 */
export const OrchestrationHandlers = HttpApiBuilder.group(
  GatewayHttpApi,
  "orchestration",
  (handlers) =>
    Effect.gen(function* () {
      const auth = yield* GatewayAuth;
      const projections = yield* Projections;
      const { environmentId } = (yield* GatewayEnvironment).descriptor;

      /**
       * The caller's hub, held for the request's scope, once they may read orchestration. The
       * middleware authenticated the bearer; its session is read again for the device token.
       */
      const callerHub = Effect.gen(function* () {
        const principal = yield* EnvironmentAuthenticatedPrincipal;
        if (!principal.scopes.has(AuthOrchestrationReadScope)) {
          return yield* scopeRequired(AuthOrchestrationReadScope);
        }
        const bearer = yield* auth
          .authenticateSession(principal.sessionId)
          .pipe(Effect.catchTag("GatewayStateError", (error) => internal("internal_error", error)));
        // Mend still pairs the device: a warm hub would otherwise answer from memory.
        yield* auth.confirmDevice(bearer);
        return yield* projections.hub(bearer.session);
      });

      return (
        handlers
          .handle("shellSnapshot", () =>
            Effect.scoped(
              Effect.gen(function* () {
                const hub = yield* callerHub;
                // Mend unreachable, or every device of the person refused: t3code retries either.
                return yield* hub.shellSnapshot.pipe(
                  Effect.catch((error) => internal("orchestration_snapshot_failed", error)),
                );
              }),
            ).pipe(
              // A device Mend refused is told its credential is invalid; one it could not
              // confirm is told to retry.
              Effect.catchTags({
                GatewayCredentialInvalid: invalidCredential,
                GatewayDeviceUnconfirmed: deviceUnconfirmed,
              }),
            ),
          )
          .handle("threadSnapshot", ({ params }) =>
            Effect.scoped(
              Effect.gen(function* () {
                const hub = yield* callerHub;
                const snapshot = yield* hub
                  .threadSnapshot(params.threadId)
                  .pipe(
                    Effect.catch((error) =>
                      internal("orchestration_thread_snapshot_failed", error),
                    ),
                  );
                if (snapshot === null) return yield* notFound("thread_not_found");
                return snapshot;
              }),
            ).pipe(
              Effect.catchTags({
                GatewayCredentialInvalid: invalidCredential,
                GatewayDeviceUnconfirmed: deviceUnconfirmed,
              }),
            ),
          )
          // The whole thread, as one window with nothing older: Mend's threads are read in full.
          .handle("threadBoundedSnapshot", ({ params, query }) =>
            Effect.scoped(
              Effect.gen(function* () {
                const hub = yield* callerHub;
                const snapshot = yield* hub
                  .threadSnapshot(params.threadId)
                  .pipe(
                    Effect.catch((error) =>
                      internal("orchestration_thread_bounded_snapshot_failed", error),
                    ),
                  );
                if (snapshot === null) return yield* notFound("thread_not_found");
                return {
                  snapshotSequence: snapshot.snapshotSequence,
                  ...snapshotItems(snapshot.projection, query.compactTurnItems === "1"),
                  historyCursor: null,
                  hasMoreHistory: false,
                  latestLocalTurnOrdinal: latestLocalTurnOrdinalOf(snapshot.projection),
                };
              }),
            ).pipe(
              Effect.catchTags({
                GatewayCredentialInvalid: invalidCredential,
                GatewayDeviceUnconfirmed: deviceUnconfirmed,
              }),
            ),
          )
          // No cursor is ever handed out, so there is never an older page.
          .handle("threadHistoryPage", ({ params }) =>
            Effect.scoped(
              Effect.gen(function* () {
                const hub = yield* callerHub;
                const snapshot = yield* hub
                  .threadSnapshot(params.threadId)
                  .pipe(
                    Effect.catch((error) => internal("orchestration_thread_history_failed", error)),
                  );
                if (snapshot === null) return yield* notFound("thread_not_found");
                return {
                  snapshotSequence: snapshot.snapshotSequence,
                  items: [],
                  nextCursor: null,
                  hasMoreHistory: false,
                };
              }),
            ).pipe(
              Effect.catchTags({
                GatewayCredentialInvalid: invalidCredential,
                GatewayDeviceUnconfirmed: deviceUnconfirmed,
              }),
            ),
          )
          .handle("threadTranscript", ({ params }) =>
            Effect.scoped(
              Effect.gen(function* () {
                const hub = yield* callerHub;
                const snapshot = yield* hub
                  .threadSnapshot(params.threadId)
                  .pipe(
                    Effect.catch((error) =>
                      internal("orchestration_thread_snapshot_failed", error),
                    ),
                  );
                if (snapshot === null) return yield* notFound("thread_not_found");
                const { projection } = snapshot;
                const transcript = {
                  threadId: projection.thread.id,
                  title: projection.thread.title,
                  updatedAt: projection.updatedAt,
                  items: projection.visibleTurnItems,
                };
                // The size of the JSONL file the client attaches
                // (`t3:apps/web/src/lib/threadContextAttachment.ts`), as t3code's server measures
                // it: the header, then each row's `JSON.stringify` and a newline
                // (`t3:apps/server/src/orchestration-v2/ThreadManagementService.ts:627-650`,
                // `projectedRowEncodedBytes` in `threadHistoryPaging.ts:82`).
                const bytes = transcript.items.reduce(
                  (total, row) => total + Buffer.byteLength(JSON.stringify(row), "utf8") + 1,
                  Buffer.byteLength(threadTranscriptHeader(environmentId, transcript), "utf8"),
                );
                if (bytes > PROVIDER_SEND_TURN_MAX_FILE_BYTES) {
                  return yield* requestInvalid("thread_transcript_too_large");
                }
                return transcript;
              }),
            ).pipe(
              Effect.catchTags({
                GatewayCredentialInvalid: invalidCredential,
                GatewayDeviceUnconfirmed: deviceUnconfirmed,
              }),
            ),
          )
      );
    }),
).pipe(
  Layer.satisfiesSuccessType<HttpApiGroup.Service<"environment", "orchestration">>(),
  Layer.satisfiesErrorType<never>(),
);

// ─── Router ──────────────────────────────────────────────────────────────────

/**
 * t3code's browser CORS (`t3:apps/server/src/http.ts`, `browserApiCorsLayer`, packaged mode):
 * any origin, no credentials, its methods and headers. The desktop renderer and the hosted app
 * call the environment cross-origin. A browser's trace headers too (SLNT-1349): W3C's, the
 * `sentry-*` baggage Sentry forwards beside them, and Sentry's own.
 */
export const GatewayCorsLayer: Layer.Layer<never, never, HttpRouter.HttpRouter> = HttpRouter.cors({
  allowedMethods: ["GET", "HEAD", "POST", "OPTIONS"],
  allowedHeaders: [
    "authorization",
    "b3",
    "traceparent",
    "tracestate",
    "baggage",
    "sentry-trace",
    "content-type",
    "dpop",
    "range",
    "if-range",
    ORCHESTRATION_PROTOCOL_HEADER,
  ],
  exposedHeaders: ["content-length", "content-range", "accept-ranges"],
  maxAge: 600,
});

/** Every route the gateway serves, over the services they read; the root provides each. */
export const GatewayRoutesLayer: Layer.Layer<
  never,
  never,
  | HttpRouter.HttpRouter
  | HttpPlatform.HttpPlatform
  | Etag.Generator
  | FileSystem.FileSystem
  | Path.Path
  | RpcSerialization.RpcSerialization
  | GatewayEnvironment
  | GatewayAuth
  | WebSocketTickets
  | Projections
  | AssetUrls
  | AttachmentUploads
  | GatewayWorkers
> = Layer.mergeAll(
  HttpApiBuilder.layer(GatewayHttpApi).pipe(
    Layer.provide(MetadataHandlers),
    Layer.provide(AuthHandlers),
    Layer.provide(OrchestrationHandlers),
    Layer.provide(EnvironmentAuthenticatedAuthLayer),
  ),
  peerRoutes(forwardedChain),
  WebSocketRouteLayer,
  AssetRouteLayer,
  AttachmentUploadRouteLayer,
  GatewayCorsLayer,
);
