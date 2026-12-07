import { Auth } from "@mend/auth";
import { EventPublisher } from "@mend/db";
import { Effect, type Layer, Option } from "effect";
import { HttpRouter, HttpServerResponse } from "effect/http";

import { boundedWebRequest } from "../request-budgets.ts";

/** better-auth, mounted under `/api/auth`. */
export const AuthRoutes: Layer.Layer<never, never, HttpRouter.HttpRouter | Auth | EventPublisher> =
  HttpRouter.use((router) =>
    Effect.gen(function* () {
      const auth = yield* Auth;
      const publisher = yield* EventPublisher;
      yield* router.add("*", "/api/auth/*", (request) =>
        Effect.gen(function* () {
          // Read under the body budget: better-auth would otherwise buffer an undeclared body whole.
          const webRequest = yield* boundedWebRequest(request);
          if (webRequest === null) return HttpServerResponse.empty({ status: 413 });
          // A sign-out that commits tells the streams held on that sign-in at once (an embed
          // grant's among them, docs/adr/0031), instead of leaving them to the next sweep.
          const signingOut =
            webRequest.method === "POST" &&
            new URL(webRequest.url).pathname === "/api/auth/sign-out";
          const signedIn = signingOut ? yield* auth.getSession(webRequest.headers) : Option.none();
          const response = yield* auth.handler(webRequest);
          if (response.ok && Option.isSome(signedIn)) {
            yield* publisher.publish({
              type: "user",
              userId: signedIn.value.user.id,
              facet: "access",
            });
          }
          return HttpServerResponse.fromWeb(response);
        }),
      );
    }),
  );
