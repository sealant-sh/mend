import { createServer, request as httpRequest, type IncomingMessage } from "node:http";

import { NodeHttpServer } from "@effect/platform-node";
import {
  cliAuthGroup,
  AuthMiddleware,
  PersonCredentialOnly,
  Unauthorized,
} from "@mend/api-contracts";
import { sessionCookiePolicy } from "@mend/auth";
import { DevicesRepo, CliAuthRequest } from "@mend/db";
import { makePublicNetwork, PublicOrigin, NetworkConfig } from "@mend/network";
import { it } from "@mend/test-ci/effect-vitest";
import { Cause, Effect, Layer } from "effect";
import {
  HttpRouter,
  HttpServerError,
  HttpServer,
  HttpServerRequest,
  HttpServerResponse,
} from "effect/http";
import { HttpApi, HttpApiBuilder } from "effect/http-api";
import { afterEach, describe, expect } from "vitest";

import { DEFAULT_BUDGET_LIMITS, makeBudgets, type BudgetLimits } from "./budgets.ts";
import { ExposureConfig } from "./exposure.ts";
import { apiMiddleware } from "./http-middleware.ts";
import { RemovalFenceLayer } from "./removal-refusal.ts";
import {
  bodyBudgetFor,
  boundedWebRequest,
  isEmbedRedeem,
  isSignInAttempt,
  presentedCredentials,
  requestBudgets,
} from "./request-budgets.ts";
import { DevicePairingHandlers } from "./routes/devices.ts";

/**
 * MEND-05 (docs/adr/0004, "Budgets"): every refusal here happens before the route runs, which the
 * `reached` counter proves. A refused request reaches nothing.
 */
const SESSION_COOKIE = sessionCookiePolicy({
  appUrl: "https://mend.example.com",
}).name;

const disposers: Array<() => Promise<void>> = [];
afterEach(async () => {
  await Promise.all(disposers.splice(0).map((dispose) => dispose()));
});

const read = (request: HttpServerRequest.HttpServerRequest) =>
  request.text.pipe(Effect.map((text) => HttpServerResponse.text(text)));

const serve = (limits: Partial<BudgetLimits>, trustedProxies: ReadonlyArray<string> = []) => {
  const reached: Array<string> = [];
  const bodies: Array<number | string> = [];
  const invitations: Array<string> = [];
  const failures: Array<HttpServerError.HttpServerError> = [];
  let clock = 0;
  const routes = HttpRouter.use((router) =>
    Effect.gen(function* () {
      const echo = (request: HttpServerRequest.HttpServerRequest) =>
        Effect.gen(function* () {
          reached.push(`${request.method} ${request.url}`);
          const body = yield* request.text.pipe(
            Effect.map((text) => text.length),
            Effect.catch((error) =>
              Effect.sync(() => {
                failures.push(error);
                return error._tag;
              }),
            ),
          );
          bodies.push(body);
          return HttpServerResponse.text("ok");
        });
      // The better-auth mount's shape: the handler is given a web Request, not the Effect one.
      yield* router.add("*", "/api/auth/*", (request) =>
        Effect.gen(function* () {
          reached.push(`${request.method} ${request.url}`);
          const web = yield* boundedWebRequest(request);
          if (web === null) return HttpServerResponse.empty({ status: 413 });
          bodies.push((yield* Effect.promise(() => web.text())).length);
          return HttpServerResponse.text("ok");
        }),
      );
      // An exact parameterized route prevents the fallback satisfying normalization checks.
      yield* router.add("POST", "/api/invitations/:id/accept", (request) =>
        Effect.sync(() => {
          invitations.push(request.url);
          return HttpServerResponse.text("invitation handler");
        }),
      );
      yield* router.add("POST", "/api/sessions/stream/images", read);
      yield* router.addAll([
        HttpRouter.prefixRoute(HttpRouter.route("POST", "/read", read), "/api/mounted"),
      ]);
      yield* router.add("*", "/api/*", echo);
    }),
  );
  const budgeted = Layer.mergeAll(
    routes,
    requestBudgets({
      budgets: makeBudgets({ ...DEFAULT_BUDGET_LIMITS, ...limits }),
      trustedProxies,
      sessionCookie: SESSION_COOKIE,
      now: () => clock,
    }),
  );
  const { handler, dispose } = HttpRouter.toWebHandler(
    budgeted.pipe(Layer.provide(HttpServer.layerServices)),
    { disableLogger: true },
  );
  disposers.push(dispose);
  return {
    reached,
    invitations,
    bodies,
    failures,
    budgeted,
    advance: (ms: number) => {
      clock += ms;
    },
    send: (path: string, init: RequestInit = {}) =>
      handler(new Request(`http://api.internal${path}`, init)),
  };
};

/**
 * The same app on a real Node HTTP server. Body limits are enforced by the Node incoming message
 * (`MaxBodySize`), which the in-process web handler does not model, so those tests go over a
 * socket like production does.
 */
const serveOverSocket = Effect.fn(function* (
  limits: Partial<BudgetLimits>,
  trustedProxies: ReadonlyArray<string> = [],
) {
  const api = serve(limits, trustedProxies);
  const server = createServer();
  const serving = HttpRouter.serve(api.budgeted, {
    disableLogger: true,
    disableListenLog: true,
  }).pipe(Layer.provide(NodeHttpServer.layer(() => server, { port: 0, host: "127.0.0.1" })));
  yield* Layer.build(serving);
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("No HTTP address");
  return {
    ...api,
    send: (path: string, init: RequestInit = {}) =>
      fetch(`http://127.0.0.1:${address.port}${path}`, init),
    // `fetch` cannot declare a length it does not send.
    declare: (path: string, length: number) =>
      new Promise<{ readonly status: number; readonly body: unknown }>((resolve, reject) => {
        const outgoing = httpRequest(
          {
            host: "127.0.0.1",
            port: address.port,
            path,
            method: "POST",
            headers: { "content-length": String(length) },
          },
          (incoming: IncomingMessage) => {
            const chunks: Array<Buffer> = [];
            incoming.on("data", (chunk: Buffer) => chunks.push(chunk));
            incoming.on("end", () => {
              resolve({
                status: incoming.statusCode ?? 0,
                body: JSON.parse(Buffer.concat(chunks).toString("utf8")),
              });
              outgoing.destroy();
            });
          },
        );
        outgoing.on("error", reject);
        outgoing.flushHeaders();
      }),
  };
});

const expectCut = (response: Promise<Response>) =>
  expect(response).rejects.toMatchObject({ cause: { code: "UND_ERR_SOCKET" } });

/** A body that does not declare its length. */
const chunked = (body = "x".repeat(64)) =>
  new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(body));
      controller.close();
    },
  });

describe("bodies are bounded before they are decoded", () => {
  it.live("refuses a declared length over the limit with 413, unread", () =>
    Effect.gen(function* () {
      const api = yield* serveOverSocket({ bodyBytes: 16 });
      const response = yield* Effect.promise(() =>
        api.send("/api/projects", {
          method: "POST",
          body: "x".repeat(17),
        }),
      );
      expect(response.status).toBe(413);
      expect(yield* Effect.promise(() => response.json())).toMatchObject({
        _tag: "BudgetExceeded",
        budget: "bodyBytes",
        limit: 16,
        retryAfterSeconds: null,
      });
      expect(api.reached).toEqual([]);
    }),
  );

  it.live(
    "cuts an undeclared oversized body with the body-limit error and reads an exact-limit stream",
    () =>
      Effect.gen(function* () {
        const api = yield* serveOverSocket({ bodyBytes: 16 });
        yield* Effect.promise(() =>
          expectCut(
            api.send("/api/projects", {
              method: "POST",
              body: chunked(),
              // @ts-expect-error -- Node requires duplex for a streamed body; DOM RequestInit omits it.
              duplex: "half",
            }),
          ),
        );
        expect(api.reached).toEqual(["POST /api/projects"]);
        expect(api.bodies).toEqual(["HttpServerError"]);
        expect(api.failures).toMatchObject([
          {
            _tag: "HttpServerError",
            reason: {
              _tag: "RequestParseError",
              cause: new Error("maxBytes exceeded"),
            },
          },
        ]);
        const small = yield* Effect.promise(() =>
          api.send("/api/projects", {
            method: "POST",
            body: chunked("1234567890abcdef"),
            // @ts-expect-error -- Node requires duplex for a streamed body; DOM RequestInit omits it.
            duplex: "half",
          }),
        );
        expect(small.status).toBe(200);
        expect(yield* Effect.promise(() => small.text())).toBe("ok");
        expect(api.bodies).toEqual(["HttpServerError", 16]);
        expect(api.failures).toHaveLength(1);
      }),
  );

  it.live.each([
    { route: "/api/mounted/read", budget: "bodyBytes", limit: 16 },
    {
      route: "/api/sessions/stream/images",
      budget: "uploadBodyBytes",
      limit: 32,
    },
  ])(
    "cuts streamed $route past its $budget and admits its exact byte boundary",
    ({ route, limit }) =>
      Effect.gen(function* () {
        const api = yield* serveOverSocket({ bodyBytes: 16, uploadBodyBytes: 32 });
        const send = (body: string) =>
          api.send(route, {
            method: "POST",
            body: chunked(body),
            // @ts-expect-error -- Node requires duplex for a streamed body; DOM RequestInit omits it.
            duplex: "half",
          });
        yield* Effect.promise(() => expectCut(send("é".repeat(limit / 2) + "x")));
        const exact = "é".repeat(limit / 2);
        const accepted = yield* Effect.promise(() => send(exact));
        expect(accepted.status).toBe(200);
        expect(yield* Effect.promise(() => accepted.text())).toBe(exact);
      }),
  );

  it.live.each([
    { kind: "plain-defect", status: 500 },
    { kind: "other-read-error", status: 400 },
    { kind: "foreign-request", status: 400 },
    { kind: "combined", status: 500 },
    { kind: "combined-interruption", status: 400 },
    { kind: "interruption", status: 503 },
  ])(
    "preserves the complete cause for $kind instead of calling it a size refusal",
    ({ kind, status }) =>
      Effect.gen(function* () {
        let original: Cause.Cause<unknown> | undefined;
        const observed: Array<Cause.Cause<unknown>> = [];
        const routes = HttpRouter.use((router) =>
          router.add("POST", "/api/probe", (request) => {
            const wrapped = new HttpServerError.HttpServerError({
              reason: new HttpServerError.RequestParseError({
                request:
                  kind === "foreign-request"
                    ? HttpServerRequest.fromWeb(new Request("http://elsewhere/api/probe"))
                    : request,
                cause: new Error(
                  kind === "other-read-error"
                    ? "synthetic socket read failure"
                    : "maxBytes exceeded",
                ),
              }),
            });
            original =
              kind === "plain-defect"
                ? Cause.die(new Error("maxBytes exceeded"))
                : kind === "interruption"
                  ? Cause.interrupt()
                  : kind === "combined-interruption"
                    ? Cause.combine(Cause.fail(wrapped), Cause.interrupt())
                    : kind === "combined"
                      ? Cause.combine(Cause.fail(wrapped), Cause.die(new Error("other defect")))
                      : Cause.fail(wrapped);
            return Effect.failCause(original);
          }),
        );
        const observer = HttpRouter.middleware(
          (handler) =>
            handler.pipe(
              Effect.tapCause((cause) =>
                Effect.sync(() => {
                  observed.push(cause);
                }),
              ),
            ),
          { global: true },
        );
        const { handler, dispose } = HttpRouter.toWebHandler(
          Layer.mergeAll(
            routes,
            observer,
            requestBudgets({
              budgets: makeBudgets({ ...DEFAULT_BUDGET_LIMITS, bodyBytes: 16 }),
              trustedProxies: [],
              sessionCookie: SESSION_COOKIE,
            }),
          ).pipe(Layer.provide(HttpServer.layerServices)),
          { disableLogger: true },
        );
        disposers.push(dispose);
        const response = yield* Effect.promise(() =>
          handler(new Request("http://api.internal/api/probe", { method: "POST" })),
        );
        expect(response.status).toBe(status);
        yield* Effect.promise(() => response.text());
        expect(original).toBeDefined();
        expect(observed).toEqual([original]);
      }),
  );

  it.live(
    "bounds an undeclared JSON body before the real CLI authorization handler writes a request",
    () =>
      Effect.gen(function* () {
        const opened: Array<Parameters<DevicesRepo["Service"]["createCliAuth"]>[0]> = [];
        const network = makePublicNetwork(PublicOrigin.make("http://localhost"), []);
        const routes = HttpApiBuilder.layer(
          HttpApi.make("mend").add(cliAuthGroup).prefix("/api"),
        ).pipe(
          Layer.provide(DevicePairingHandlers.pipe(Layer.provide(ExposureConfig.layerTest))),
          // DevicePairingHandlers also assembles protected endpoints; this unauthenticated route never
          // uses their middleware. Any unexpected protected request is refused.
          Layer.provide(Layer.succeed(AuthMiddleware, () => Effect.fail(new Unauthorized()))),
          Layer.provide(Layer.succeed(PersonCredentialOnly, (httpEffect) => httpEffect)),
          Layer.provide(Layer.succeed(NetworkConfig, network)),
          Layer.provide(
            Layer.mock(DevicesRepo, {
              createCliAuth: (input) =>
                Effect.sync(() => {
                  opened.push(input);
                  return new CliAuthRequest({ ...input, createdAt: new Date() });
                }),
            }),
          ),
          Layer.provide(RemovalFenceLayer),
        );
        const server = createServer();
        const serving = HttpRouter.serve(
          Layer.mergeAll(
            routes,
            apiMiddleware({
              network,
              budgets: makeBudgets({ ...DEFAULT_BUDGET_LIMITS, bodyBytes: 64 }),
              trustedProxies: [],
              errorDetail: { mode: "redacted" },
              sessionCookie: SESSION_COOKIE,
            }),
          ),
          { disableLogger: true, disableListenLog: true },
        ).pipe(Layer.provide(NodeHttpServer.layer(() => server, { port: 0, host: "127.0.0.1" })));
        yield* Layer.build(serving);
        const address = server.address();
        if (address === null || typeof address === "string") throw new Error("No HTTP address");
        const send = (body: string) =>
          fetch(`http://127.0.0.1:${address.port}/api/cli/auth`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: chunked(body),
            // @ts-expect-error -- Node requires duplex for a streamed body; DOM RequestInit omits it.
            duplex: "half",
          });
        yield* Effect.promise(() => expectCut(send(JSON.stringify({ name: "x".repeat(80) }))));
        expect(opened).toEqual([]);
        const small = yield* Effect.promise(() =>
          send(JSON.stringify({ name: "streamed-cli", client: "cli" })),
        );
        expect(small.status).toBe(200);
        const result = yield* Effect.promise(() => small.json());
        expect(result).toMatchObject({
          deviceCode: expect.stringMatching(/^mdc_/),
          intervalSeconds: 2,
        });
        expect(opened).toMatchObject([
          { name: "streamed-cli", client: "cli", userCode: result.code },
        ]);
      }),
  );

  it.live("holds a web-Request handler (the sign-in mount) to the same limit", () =>
    Effect.gen(function* () {
      const api = yield* serveOverSocket({
        bodyBytes: 16,
        signInAttemptsPerMinute: 0,
      });
      yield* Effect.promise(() =>
        expectCut(
          api.send("/api/auth/sign-in/email", {
            method: "POST",
            body: chunked(),
            // @ts-expect-error -- `duplex` is required by Node for a streamed body and missing from the DOM type.
            duplex: "half",
          }),
        ),
      );
      expect(api.bodies).toEqual([]);
      const small = yield* Effect.promise(() =>
        api.send("/api/auth/sign-in/email", {
          method: "POST",
          body: "{}",
        }),
      );
      expect(small.status).toBe(200);
      expect(api.bodies).toEqual([2]);
    }),
  );

  it.live("holds each route to its own body budget: plain, upload, bundle", () =>
    Effect.gen(function* () {
      const api = yield* serveOverSocket({
        bodyBytes: 16,
        uploadBodyBytes: 64,
        bundleBytes: 128,
      });
      const body = "x".repeat(40);
      const upload = yield* Effect.promise(() =>
        api.send("/api/sessions/s1/images", {
          method: "POST",
          body,
        }),
      );
      expect(upload.status).toBe(200);
      const plain = yield* Effect.promise(() =>
        api.send("/api/sessions/s1/turns", {
          method: "POST",
          body,
        }),
      );
      expect(plain.status).toBe(413);
      const tooLarge = yield* Effect.promise(() =>
        api.send("/api/sessions/s1/images", {
          method: "POST",
          body: "x".repeat(65),
        }),
      );
      expect(tooLarge.status).toBe(413);
      expect(yield* Effect.promise(() => tooLarge.json())).toMatchObject({
        budget: "uploadBodyBytes",
        limit: 64,
      });
      const bundle = yield* Effect.promise(() =>
        api.send("/api/projects/p1/handoffs", {
          method: "POST",
          body: "x".repeat(100),
        }),
      );
      expect(bundle.status).toBe(200);
      const bundleTooLarge = yield* Effect.promise(() =>
        api.send("/api/projects/p1/handoffs", {
          method: "POST",
          body: "x".repeat(129),
        }),
      );
      expect(bundleTooLarge.status).toBe(413);
      expect(yield* Effect.promise(() => bundleTooLarge.json())).toMatchObject({
        budget: "bundleBytes",
        limit: 128,
      });
    }),
  );

  it.live(
    "holds each route to its shipped body limit: handoff 64 MiB, file 24 MiB, plain 1 MiB",
    () =>
      Effect.gen(function* () {
        const MiB = 1024 * 1024;
        const api = yield* serveOverSocket({});
        const handoff = yield* Effect.promise(() =>
          api.send("/api/projects/p1/handoffs", {
            method: "POST",
            body: new Uint8Array(30 * MiB),
          }),
        );
        expect(handoff.status).toBe(200);
        expect(api.bodies).toEqual([30 * MiB]);
        expect(
          yield* Effect.promise(() => api.declare("/api/projects/p1/handoffs", 64 * MiB + 1)),
        ).toEqual({
          status: 413,
          body: {
            _tag: "BudgetExceeded",
            budget: "bundleBytes",
            limit: 64 * MiB,
            retryAfterSeconds: null,
            message:
              "budget reached · 67108864 bytes in one git bundle · nothing running was stopped",
          },
        });
        expect(
          yield* Effect.promise(() => api.declare("/api/projects/p1/conversations", 64 * MiB + 1)),
        ).toMatchObject({
          status: 413,
          body: { budget: "conversationBytes", limit: 64 * MiB },
        });
        expect(
          yield* Effect.promise(() => api.declare("/api/sessions/s1/images", 24 * MiB + 1)),
        ).toMatchObject({
          status: 413,
          body: { budget: "uploadBodyBytes", limit: 24 * MiB },
        });
        const image = yield* Effect.promise(() =>
          api.send("/api/sessions/s1/images", {
            method: "POST",
            body: new Uint8Array(24 * MiB),
          }),
        );
        expect(image.status).toBe(200);
        expect(
          yield* Effect.promise(() => api.declare("/api/sessions/s1/turns", MiB + 1)),
        ).toMatchObject({
          status: 413,
          body: { budget: "bodyBytes", limit: MiB },
        });
        expect(api.reached).toEqual([
          "POST /api/projects/p1/handoffs",
          "POST /api/sessions/s1/images",
        ]);
        expect(api.bodies).toEqual([30 * MiB, 24 * MiB]);
      }),
  );

  it.live("names the body routes and their budgets exactly", () =>
    Effect.sync(() => {
      expect(bodyBudgetFor("POST", "/api/skills/sync")).toBe("uploadBodyBytes");
      expect(bodyBudgetFor("POST", "/api//Skills/sync")).toBe("uploadBodyBytes");
      expect(bodyBudgetFor("POST", "/api/organization/folders/f1/files")).toBe("uploadBodyBytes");
      expect(bodyBudgetFor("POST", "/api/dotfiles/snapshot")).toBe("uploadBodyBytes");
      expect(bodyBudgetFor("PUT", "/api/projects/p1/workspace-image")).toBe("uploadBodyBytes");
      expect(bodyBudgetFor("POST", "/api/projects/p1/handoffs")).toBe("bundleBytes");
      expect(bodyBudgetFor("POST", "/api/projects/p1/Handoffs/")).toBe("bodyBytes");
      expect(bodyBudgetFor("GET", "/api/projects/p1/handoffs")).toBe("bodyBytes");
      expect(bodyBudgetFor("POST", "/api/projects/p1/conversations")).toBe("conversationBytes");
      expect(bodyBudgetFor("GET", "/api/projects/p1/conversations")).toBe("bodyBytes");
      expect(bodyBudgetFor("GET", "/api/skills/sync")).toBe("bodyBytes");
      expect(bodyBudgetFor("POST", "/api/skills/sync/extra")).toBe("bodyBytes");
      expect(bodyBudgetFor("POST", "/api/sessions/s1/images/../turns")).toBe("bodyBytes");
    }),
  );
});

describe("requests are counted per address and per credential", () => {
  it.live("refuses an address over its window with 429 and Retry-After, then admits it again", () =>
    Effect.gen(function* () {
      const api = serve({ addressRequestsPerMinute: 2 });
      expect((yield* Effect.promise(() => api.send("/api/health"))).status).toBe(200);
      api.advance(1_000);
      expect((yield* Effect.promise(() => api.send("/api/health"))).status).toBe(200);
      const refused = yield* Effect.promise(() => api.send("/api/health"));
      expect(refused.status).toBe(429);
      expect(refused.headers.get("retry-after")).toBe("59");
      expect(yield* Effect.promise(() => refused.json())).toMatchObject({
        budget: "addressRequestsPerMinute",
        retryAfterSeconds: 59,
      });
      expect(api.reached).toHaveLength(2);
      api.advance(59_000);
      expect((yield* Effect.promise(() => api.send("/api/health"))).status).toBe(200);
    }),
  );

  it.live("counts a credential by what was presented, valid or not, and never holds it", () =>
    Effect.gen(function* () {
      const api = serve({
        credentialRequestsPerMinute: 1,
        addressRequestsPerMinute: 100,
      });
      const as = (token: string) =>
        api.send("/api/projects", {
          headers: { authorization: `Bearer ${token}` },
        });
      expect((yield* Effect.promise(() => as("mdt_a"))).status).toBe(200);
      expect((yield* Effect.promise(() => as("mdt_a"))).status).toBe(429);
      expect((yield* Effect.promise(() => as("mdt_b"))).status).toBe(200);
      // No credential at all is only ever counted by address.
      expect((yield* Effect.promise(() => api.send("/api/projects"))).status).toBe(200);
      expect((yield* Effect.promise(() => api.send("/api/projects"))).status).toBe(200);
    }),
  );

  it.live("gives sign-in attempts a tighter window of their own", () =>
    Effect.gen(function* () {
      const api = serve({
        signInAttemptsPerMinute: 1,
        addressRequestsPerMinute: 100,
      });
      const signIn = () => api.send("/api/auth/sign-in/email", { method: "POST", body: "{}" });
      expect((yield* Effect.promise(() => signIn())).status).toBe(200);
      const refused = yield* Effect.promise(() => signIn());
      expect(refused.status).toBe(429);
      expect(yield* Effect.promise(() => refused.json())).toMatchObject({
        budget: "signInAttemptsPerMinute",
      });
      // Page loads from the same address are a different allowance.
      expect((yield* Effect.promise(() => api.send("/api/health"))).status).toBe(200);
      expect(isSignInAttempt("POST", "/api/invitations/preview")).toBe(true);
      expect(isSignInAttempt("POST", "/api/auth/reset-password")).toBe(true);
      expect(isSignInAttempt("GET", "/api/auth/sign-in/email")).toBe(false);
      expect(isSignInAttempt("POST", "/api/auth/get-session")).toBe(false);
    }),
  );

  // docs/adr/0031: trading an embed link is unauthenticated, so it is counted per address before
  // the link is looked up.
  it.live("gives embed link redemptions a window of their own, per address", () =>
    Effect.gen(function* () {
      const api = serve({
        addressEmbedRedeemsPerMinute: 1,
        addressRequestsPerMinute: 100,
      });
      const redeem = () => api.send("/api/embed-links/redeem", { method: "POST", body: "{}" });
      expect((yield* Effect.promise(() => redeem())).status).not.toBe(429);
      const refused = yield* Effect.promise(() => redeem());
      expect(refused.status).toBe(429);
      expect(yield* Effect.promise(() => refused.json())).toMatchObject({
        budget: "addressEmbedRedeemsPerMinute",
      });
      expect((yield* Effect.promise(() => api.send("/api/health"))).status).toBe(200);
      expect(isEmbedRedeem("POST", "/api//embed-links/REDEEM")).toBe(true);
      expect(isEmbedRedeem("GET", "/api/embed-links/redeem")).toBe(false);
    }),
  );

  it.live("counts the session cookie's value, not the header a client can pad", () =>
    Effect.gen(function* () {
      const api = serve({
        credentialRequestsPerMinute: 1,
        addressRequestsPerMinute: 100,
      });
      const withCookie = (cookie: string, authorization?: string) =>
        api.send("/api/projects", {
          headers: {
            cookie,
            ...(authorization === undefined ? {} : { authorization }),
          },
        });
      expect((yield* Effect.promise(() => withCookie(`${SESSION_COOKIE}=abc`))).status).toBe(200);
      expect((yield* Effect.promise(() => withCookie(`${SESSION_COOKIE}=abc; pad=1`))).status).toBe(
        429,
      );
      // A made-up bearer beside the cookie does not start a fresh window for the cookie.
      expect(
        (yield* Effect.promise(() => withCookie(`${SESSION_COOKIE}=abc`, "Bearer junk-1"))).status,
      ).toBe(429);
      expect(presentedCredentials({ cookie: "theme=dark; other=1" }, SESSION_COOKIE)).toEqual([]);
      expect(
        presentedCredentials(
          { authorization: "Bearer t", cookie: `a=1; ${SESSION_COOKIE}=v` },
          SESSION_COOKIE,
        ),
      ).toEqual(["Bearer t", "v"]);
    }),
  );

  it.live("does not pool visitors under a look-alike cookie a sibling page planted", () =>
    Effect.gen(function* () {
      const api = serve({
        credentialRequestsPerMinute: 1,
        addressRequestsPerMinute: 100,
      });
      const visitor = (own: string) =>
        api.send("/api/projects", {
          headers: {
            cookie: `better-auth.session_token=planted; ${SESSION_COOKIE}=${own}`,
          },
        });
      expect((yield* Effect.promise(() => visitor("alice"))).status).toBe(200);
      expect(
        (yield* Effect.promise(() => visitor("bob"))).status,
        "a second visitor has a window of their own",
      ).toBe(200);
      for (const planted of [
        "better-auth.session_token",
        "__Secure-better-auth.session_token",
        "x.session_token",
        `${SESSION_COOKIE}x`,
      ]) {
        expect(presentedCredentials({ cookie: `${planted}=p` }, SESSION_COOKIE), planted).toEqual(
          [],
        );
      }
    }),
  );

  it.live.each([
    "/API/Invitations/abc/accept",
    "/api//invitations/abc/accept",
    "/api/%69nvitations/abc/accept",
  ])("counts %s in the recognized route's sign-in window", (path) =>
    Effect.gen(function* () {
      const api = yield* serveOverSocket({ signInAttemptsPerMinute: 1 });
      const accepted = yield* Effect.promise(() => api.send(path, { method: "POST" }));
      expect(accepted.status).toBe(200);
      expect(yield* Effect.promise(() => accepted.text())).toBe("invitation handler");
      expect(api.invitations).toEqual([path]);
      expect(api.reached).toEqual([]);
      const canonical = yield* Effect.promise(() =>
        api.send("/api/invitations/abc/accept", {
          method: "POST",
        }),
      );
      expect(canonical.status).toBe(429);
      expect(yield* Effect.promise(() => canonical.json())).toMatchObject({
        budget: "signInAttemptsPerMinute",
        limit: 1,
      });
      const refused = yield* Effect.promise(() => api.send(path, { method: "POST" }));
      expect(refused.status).toBe(429);
      expect(refused.headers.get("retry-after")).toBe("60");
      expect(yield* Effect.promise(() => refused.json())).toMatchObject({
        budget: "signInAttemptsPerMinute",
        limit: 1,
      });
      expect(api.invitations).toEqual([path]);
      api.advance(60_000);
      expect((yield* Effect.promise(() => api.send(path, { method: "POST" }))).status).toBe(200);
      expect(api.invitations).toEqual([path, path]);
    }),
  );

  it.live("never exempts a request because its whole chain is trusted", () =>
    Effect.gen(function* () {
      // The socket is loopback (trusted) and so is every forwarded entry: a proxy inside a trusted
      // CIDR that hides its clients. They share the socket's window; they do not escape it.
      const api = yield* serveOverSocket(
        { addressRequestsPerMinute: 2, signInAttemptsPerMinute: 1 },
        ["10.244.0.0/16"],
      );
      const hidden = { "x-forwarded-for": "10.244.1.7" };
      expect(
        (yield* Effect.promise(() => api.send("/api/health", { headers: hidden }))).status,
      ).toBe(200);
      expect(
        (yield* Effect.promise(() => api.send("/api/health", { headers: hidden }))).status,
      ).toBe(200);
      expect(
        (yield* Effect.promise(() => api.send("/api/health", { headers: hidden }))).status,
      ).toBe(429);
      // A bare loopback socket is this machine's own and is not counted as a client...
      for (let i = 0; i < 5; i += 1)
        expect((yield* Effect.promise(() => api.send("/api/health"))).status).toBe(200);
      // ...except when it is proving who it is.
      const signIn = () => api.send("/api/auth/sign-in/email", { method: "POST", body: "{}" });
      expect((yield* Effect.promise(() => signIn())).status).toBe(200);
      expect((yield* Effect.promise(() => signIn())).status).toBe(429);
    }),
  );

  it.live("counts IPv6 by its /64", () =>
    Effect.gen(function* () {
      const api = yield* serveOverSocket({ addressRequestsPerMinute: 1 });
      const from = (address: string) =>
        api.send("/api/health", { headers: { "x-forwarded-for": address } });
      expect((yield* Effect.promise(() => from("2001:db8:1:2::1"))).status).toBe(200);
      expect((yield* Effect.promise(() => from("2001:db8:1:2:ffff::9"))).status).toBe(429);
      expect((yield* Effect.promise(() => from("2001:db8:1:3::1"))).status).toBe(200);
    }),
  );

  it.live("disabled address and body limits leave credential and sign-in limits enforced", () =>
    Effect.gen(function* () {
      const api = yield* serveOverSocket({
        addressRequestsPerMinute: 0,
        bodyBytes: 0,
        credentialRequestsPerMinute: 1,
        signInAttemptsPerMinute: 1,
      });
      const headers = { "x-forwarded-for": "203.0.113.10" };
      for (let i = 0; i < 50; i += 1)
        expect((yield* Effect.promise(() => api.send("/api/health", { headers }))).status).toBe(
          200,
        );
      const large = yield* Effect.promise(() =>
        api.send("/api/projects", {
          method: "POST",
          headers,
          body: "x".repeat(4096),
        }),
      );
      expect(large.status).toBe(200);
      expect(api.bodies.at(-1)).toBe(4096);
      const credential = () =>
        api.send("/api/projects", {
          headers: { ...headers, authorization: "Bearer synthetic-budget-token" },
        });
      expect((yield* Effect.promise(() => credential())).status).toBe(200);
      const refusedCredential = yield* Effect.promise(() => credential());
      expect(refusedCredential.status).toBe(429);
      expect(yield* Effect.promise(() => refusedCredential.json())).toMatchObject({
        budget: "credentialRequestsPerMinute",
        limit: 1,
      });
      const signIn = () => api.send("/api/auth/sign-in/email", { method: "POST", headers });
      expect((yield* Effect.promise(() => signIn())).status).toBe(200);
      const refusedSignIn = yield* Effect.promise(() => signIn());
      expect(refusedSignIn.status).toBe(429);
      expect(yield* Effect.promise(() => refusedSignIn.json())).toMatchObject({
        budget: "signInAttemptsPerMinute",
        limit: 1,
      });
      expect(api.reached).toHaveLength(53);
      expect((yield* Effect.promise(() => api.send("/api/health", { headers }))).status).toBe(200);
    }),
  );
  it.live(
    "streams resource dumps under a separate 20 GiB limit while load JSON stays bounded",
    () =>
      Effect.gen(function* () {
        const api = serve({ bodyBytes: 16, uploadBodyBytes: 32 });
        const path = "/api/projects/p/resource-loads/l/body";
        expect(
          (yield* Effect.promise(() => api.send(path, { method: "PUT", body: "x".repeat(1024) })))
            .status,
        ).toBe(200);
        const refused = yield* Effect.promise(() =>
          api.send(path, {
            method: "PUT",
            headers: { "content-length": String(20 * 1024 ** 3 + 1) },
          }),
        );
        expect(refused.status).toBe(413);
        expect(api.reached).toHaveLength(1);
        expect(
          (yield* Effect.promise(() =>
            api.send("/api/projects/p/resource-loads", {
              method: "POST",
              headers: { "content-length": "1024" },
            }),
          )).status,
        ).toBe(413);
      }),
  );
});
