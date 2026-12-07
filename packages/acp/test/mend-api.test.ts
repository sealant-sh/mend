import { describe, expect, it } from "@effect/vitest";
import { SessionId } from "@mend/domain";
import { Effect, Layer, Redacted, Ref } from "effect";
import { HttpClient, HttpClientError, HttpClientResponse } from "effect/http";

import { MendApi } from "../src/mend-api.ts";
import { AcpLogin, LoginUnreadable } from "../src/settings.ts";

/** Whether the person is signed in, for a login that changes under a running agent. */
const signedIn = Ref.makeUnsafe(true);

/** What a stubbed Mend answers each path with: a status and a JSON body, or no answer at all. */
type Answer = { readonly status: number; readonly body: unknown } | "unreachable";

const recorded = Ref.makeUnsafe<
  ReadonlyArray<{ readonly url: string; readonly authorization: string | undefined }>
>([]);

/** An `HttpClient` that answers as a Mend server would, and records what it was asked. */
const stubbedMend = (answer: (path: string) => Answer): Layer.Layer<HttpClient.HttpClient> =>
  Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request, url) =>
      Effect.gen(function* () {
        yield* Ref.update(recorded, (all) => [
          ...all,
          { url: url.href, authorization: request.headers["authorization"] },
        ]);
        const answered = answer(url.pathname);
        if (answered === "unreachable")
          return yield* new HttpClientError.HttpClientError({
            reason: new HttpClientError.TransportError({
              request,
              cause: new Error("ECONNREFUSED"),
            }),
          });
        return HttpClientResponse.fromWeb(
          request,
          new Response(JSON.stringify(answered.body), {
            status: answered.status,
            headers: { "content-type": "application/json" },
          }),
        );
      }),
    ),
  );

const login = Layer.succeed(
  AcpLogin,
  AcpLogin.of({
    read: Effect.succeed({ url: "http://mend.test/", token: Redacted.make("secret-token") }),
  }),
);

const project = {
  id: "project-1",
  name: "app",
  originUrl: "https://github.com/acme/app",
  storePath: "/srv/app",
  defaultBranch: "main",
};

describe("MendApi", () => {
  it.effect("signs every call in with the login's token, on the contract's paths", () =>
    Effect.gen(function* () {
      yield* Ref.set(recorded, []);
      const mend = yield* MendApi;
      const failed = yield* mend.projects.pipe(Effect.flip);
      // The stub's project lacks fields the contract requires: Mend answered in a shape this
      // mend cannot read, which is not "unreachable".
      expect(failed).toMatchObject({ _tag: "MendUnreachable" });
      expect(failed.message).toContain("cannot read");
      expect(yield* Ref.get(recorded)).toEqual([
        { url: "http://mend.test/api/projects", authorization: "Bearer secret-token" },
      ]);
    }).pipe(
      Effect.provide(
        MendApi.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              login,
              stubbedMend(() => ({ status: 200, body: [project] })),
            ),
          ),
        ),
      ),
    ),
  );

  it.effect("reads a 401 as signed out, and no answer as unreachable", () =>
    Effect.gen(function* () {
      const mend = yield* MendApi;
      expect(yield* mend.projects.pipe(Effect.flip)).toMatchObject({ _tag: "MendAuthRequired" });
      const silent = yield* mend.models.pipe(Effect.flip);
      expect(silent).toMatchObject({ _tag: "MendUnreachable" });
      expect(silent.message).toContain("http://mend.test did not answer");
    }).pipe(
      Effect.provide(
        MendApi.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              login,
              stubbedMend((path) =>
                path === "/api/projects"
                  ? { status: 401, body: { _tag: "Unauthorized", message: "Sign in" } }
                  : "unreachable",
              ),
            ),
          ),
        ),
      ),
    ),
  );

  it.effect("never names the login URL's user name or password, in an error or a link", () =>
    Effect.gen(function* () {
      const mend = yield* MendApi;
      const silent = yield* mend.models.pipe(Effect.flip);
      expect(silent).toMatchObject({ _tag: "MendUnreachable" });
      expect(silent.message).toContain("http://mend.test did not answer");
      const refused = yield* mend.projects.pipe(Effect.flip);
      expect(refused.message).not.toContain("hunter2");
      expect(yield* mend.sessionUrl(SessionId.make("s-1"))).toBe("http://mend.test/sessions/s-1");
      for (const failure of [silent, refused]) {
        expect(failure.message).not.toContain("hunter2");
        expect(failure.message).not.toContain("ops:");
      }
    }).pipe(
      Effect.provide(
        MendApi.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.succeed(
                AcpLogin,
                AcpLogin.of({
                  read: Effect.succeed({
                    url: "http://ops:hunter2@mend.test/",
                    token: Redacted.make("secret-token"),
                  }),
                }),
              ),
              stubbedMend((path) =>
                path === "/api/projects"
                  ? {
                      status: 400,
                      body: {
                        _tag: "BadRequest",
                        message: "see http://ops:hunter2@mend.test/help",
                      },
                    }
                  : "unreachable",
              ),
            ),
          ),
        ),
      ),
    ),
  );

  it.effect("reads no token as signed out, without asking a server that may not be there", () =>
    Effect.gen(function* () {
      yield* Ref.set(recorded, []);
      const mend = yield* MendApi;
      expect(yield* mend.projects.pipe(Effect.flip)).toMatchObject({ _tag: "MendAuthRequired" });
      expect(yield* mend.reloadLogin.pipe(Effect.flip)).toMatchObject({ _tag: "MendAuthRequired" });
      expect(yield* Ref.get(recorded)).toEqual([]);
    }).pipe(
      Effect.provide(
        MendApi.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.succeed(
                AcpLogin,
                AcpLogin.of({
                  read: Effect.succeed({ url: "http://localhost:3105", token: null }),
                }),
              ),
              stubbedMend(() => "unreachable"),
            ),
          ),
        ),
      ),
    ),
  );

  it.effect("drops the old credential when signing in again fails", () =>
    Effect.gen(function* () {
      yield* Ref.set(recorded, []);
      const mend = yield* MendApi;
      yield* mend.projects.pipe(Effect.ignore);
      expect(yield* Ref.get(recorded)).toHaveLength(1);
      // The person signs out; the tool asks to authenticate again, and it fails.
      yield* Ref.set(signedIn, false);
      expect(yield* mend.reloadLogin.pipe(Effect.flip)).toMatchObject({ _tag: "MendAuthRequired" });
      expect(yield* mend.projects.pipe(Effect.flip)).toMatchObject({ _tag: "MendAuthRequired" });
      // Nothing went out with the old token after the failed sign-in.
      expect(yield* Ref.get(recorded)).toHaveLength(1);
    }).pipe(
      Effect.provide(
        MendApi.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.succeed(
                AcpLogin,
                AcpLogin.of({
                  read: Effect.flatMap(Ref.get(signedIn), (yes) =>
                    yes
                      ? Effect.succeed({
                          url: "http://mend.test",
                          token: Redacted.make("old-token"),
                        })
                      : Effect.fail(new LoginUnreadable({ message: "signed out" })),
                  ),
                }),
              ),
              stubbedMend(() => ({ status: 200, body: [project] })),
            ),
          ),
        ),
      ),
    ),
  );

  it.effect("reads an empty token as signed out", () =>
    Effect.gen(function* () {
      yield* Ref.set(recorded, []);
      const mend = yield* MendApi;
      expect(yield* mend.projects.pipe(Effect.flip)).toMatchObject({ _tag: "MendAuthRequired" });
      expect(yield* Ref.get(recorded)).toEqual([]);
    }).pipe(
      Effect.provide(
        MendApi.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.succeed(
                AcpLogin,
                AcpLogin.of({
                  read: Effect.succeed({ url: "http://mend.test", token: Redacted.make("  ") }),
                }),
              ),
              stubbedMend(() => ({ status: 200, body: [project] })),
            ),
          ),
        ),
      ),
    ),
  );
});
