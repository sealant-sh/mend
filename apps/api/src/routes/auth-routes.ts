import { Auth } from "@mend/auth";
import { EventPublisher } from "@mend/db";
import { Effect, type Layer, Option } from "effect";
import { HttpRouter, HttpServerResponse } from "effect/http";

import { boundedWebRequest } from "../request-budgets.ts";

/** Better Auth's endpoints that can end a sign-in: the caller's own, or their others. */
const SIGN_IN_REMOVALS: ReadonlySet<string> = new Set([
  "sign-out",
  "change-password",
  "revoke-session",
  "revoke-sessions",
  "revoke-other-sessions",
  "delete-user",
]);

/**
 * Better Auth's password change that signs the others out deletes every sign-in of the account,
 * the caller's own among them, and gives the caller's browser a new one.
 */
const RENEWS_SIGN_IN = "change-password";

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
          // A committed request that can end sign-ins (signing out, a password change that signs
          // the others out, revoking one) asks every stream of the account to check its own sign-in
          // at once, an embed grant's among them (docs/adr/0031), instead of leaving them to the
          // next sweep. Only the streams whose sign-in is gone end: the account's `access` event
          // would end them all, and send every page to "you were removed" (SLNT-1644).
          const endpoint = new URL(webRequest.url).pathname.slice("/api/auth/".length);
          const endsSignIns = webRequest.method === "POST" && SIGN_IN_REMOVALS.has(endpoint);
          const signedIn = endsSignIns ? yield* auth.getSession(webRequest.headers) : Option.none();
          const response = yield* auth.handler(webRequest);
          if (response.ok && Option.isSome(signedIn)) {
            const renewed = endpoint === RENEWS_SIGN_IN ? signedIn.value.credential : undefined;
            yield* publisher.publish({
              type: "user",
              userId: signedIn.value.user.id,
              facet: "sign-ins",
              ...(renewed === undefined ? {} : { renewed }),
            });
          }
          return HttpServerResponse.fromWeb(response);
        }),
      );
    }),
  );
