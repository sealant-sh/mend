import { IncomingMessage } from "node:http";

import * as NodeHttpServerRequest from "@effect/platform-node/NodeHttpServerRequest";
import { logFailure } from "@mend/telemetry";
import { Cause, Clock, Duration, Effect, Layer, Redacted, Stream } from "effect";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";

import { ASSET_CACHE_CONTROL, ASSET_ROUTE_PREFIX, AssetLimits, AssetUrls } from "./assets.ts";

const notFound = () =>
  HttpServerResponse.text("Not Found", {
    status: 404,
    headers: { "cache-control": ASSET_CACHE_CONTROL },
  });

/** Asset failures before headers are indistinguishable; a failure after them resets the socket. */
export const AssetRouteLayer: Layer.Layer<never, never, HttpRouter.HttpRouter | AssetUrls> =
  Layer.unwrap(
    Effect.gen(function* () {
      const urls = yield* AssetUrls;
      const stall = Duration.toMillis((yield* AssetLimits).stall);
      const handler = Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const asset = yield* urls.open({
          target: Redacted.make(request.url),
          method: request.method === "HEAD" ? "HEAD" : "GET",
          range: request.headers.range,
          ifRange: request.headers["if-range"],
        });
        if (request.method === "HEAD" || asset.status === 416)
          return HttpServerResponse.empty({ status: asset.status, headers: asset.headers });
        // The one way to end a body whose headers went out: Node's adapter would end it short,
        // and a keep-alive client would wait for the rest.
        const reset = () => {
          if (request.source instanceof IncomingMessage)
            NodeHttpServerRequest.toServerResponse(request).destroy();
        };
        let taken = yield* Clock.currentTimeMillis;
        yield* Effect.gen(function* () {
          while ((yield* Clock.currentTimeMillis) - taken < stall) yield* Effect.sleep(stall / 4);
          reset();
        }).pipe(logFailure("t3 gateway: an asset's stall watch failed"), Effect.forkScoped);
        return HttpServerResponse.stream(
          asset.body.pipe(
            Stream.tap(() =>
              Effect.map(Clock.currentTimeMillis, (now) => {
                taken = now;
              }),
            ),
            Stream.onError(() => Effect.sync(reset)),
          ),
          { status: asset.status, headers: asset.headers },
        );
      }).pipe(
        // Outside, every failure reads as the same opaque 404; a defect is a bug, so it is logged
        // first. A typed failure (no such asset, upstream refused) is the 404 it reads as.
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.interrupt
            : Cause.hasDies(cause)
              ? Effect.logError("t3 gateway: an asset request died", cause).pipe(
                  Effect.as(notFound()),
                )
              : Effect.succeed(notFound()),
        ),
      );
      return HttpRouter.add("GET", `${ASSET_ROUTE_PREFIX}/*`, handler);
    }),
  );
