import { embedAttempted } from "@mend/network/embed-credential";
import { Effect, type Layer } from "effect";
import { Headers, HttpRouter, HttpServerRequest } from "effect/http";

/**
 * A request that attempts an embed grant (docs/adr/0031) is the grant's alone, from the first
 * middleware on: its `Cookie` is removed here, before the origin policy, the budgets, routing or
 * any handler, so nothing beneath can authenticate it as the person whose browser holds the
 * cookie. Whether the grant is valid is the authentication middleware's question; an attempt it
 * refuses answers 401.
 */
export const embedIngress: Layer.Layer<never, never, HttpRouter.HttpRouter> = HttpRouter.middleware(
  (handler) =>
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      if (!embedAttempted(request.headers) || request.headers["cookie"] === undefined) {
        return yield* handler;
      }
      return yield* handler.pipe(
        Effect.provideService(
          HttpServerRequest.HttpServerRequest,
          request.modify({ headers: Headers.remove(request.headers, "cookie") }),
        ),
      );
    }),
  { global: true },
);
