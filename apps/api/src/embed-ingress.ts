import { embedAttempted, repeatsAuthorization } from "@mend/network/embed-credential";
import { Effect, type Layer } from "effect";
import { Headers, HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";

/** The raw header list of a request Node received; null for one that did not come through Node. */
const rawHeadersOf = (source: object): ReadonlyArray<string> | null => {
  const raw: unknown = Reflect.get(source, "rawHeaders");
  if (!Array.isArray(raw)) return null;
  const names = raw.filter((each): each is string => typeof each === "string");
  return names.length === raw.length ? names : null;
};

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
      // Node keeps the first `Authorization` and drops the rest: a repeated one is refused before
      // anything reads a credential, upgrades included (they come through this router too).
      const raw = rawHeadersOf(request.source);
      if (raw !== null && repeatsAuthorization(raw)) {
        return HttpServerResponse.text("One Authorization header at most.", { status: 400 });
      }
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
