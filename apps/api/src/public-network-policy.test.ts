import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Duplex } from "node:stream";

import { NodeHttpServer } from "@effect/platform-node";
import { gitKeysGroup } from "@mend/api-contracts";
import { Auth, createAuthHandler } from "@mend/auth";
import {
  OrganizationMembersRepo,
  ProjectsRepo,
  ServiceForwardsRepo,
  ServicesRepo,
  SessionProcessesRepo,
  SessionsRepo,
  SessionControlEventsRepo,
  UpgradeTicketsRepo,
  UserDotfilesRepo,
  UserEvents,
  UserGitAccessRepo,
  UserGitAuthorRepo,
  SessionLifecycleRepo,
  ConversationAdmissionsRepo,
  ConversationDispatchRepo,
  ConversationSteersRepo,
  ConversationTurnsRepo,
  ConversationItemsRepo,
  ConversationRequestsRepo,
  ConversationTerminalTurnsRepo,
  ConversationProtocolStateRepo,
  SessionEmbedsRepo,
} from "@mend/db";
import { makePublicNetwork, PublicOrigin } from "@mend/network";
import { SealantEnv } from "@mend/sealant";
import { sealantPlatformMock } from "@mend/sealant/test-client";
import {
  ForwardAdapter,
  Screens,
  ServiceHost,
  WorkspaceCaller,
  LaunchActions,
  SessionCreateActions,
  ConversationActions,
  ChangeActions,
  TerminalActions,
  ServiceActions,
  MaintenanceActions,
} from "@mend/sessions";
import { AgentBridge, MendKeys, MendKeysConfig } from "@mend/store";
import { eventually, it } from "@mend/test-ci/effect-vitest";
import { Effect, Layer, Option, Schema } from "effect";
import { HttpRouter } from "effect/http";
import { HttpApi, HttpApiBuilder } from "effect/http-api";
import { describe, expect } from "vitest";

import { ProjectAccess } from "./access.ts";
import { Budgets, DEFAULT_BUDGET_LIMITS, makeBudgets } from "./budgets.ts";
import { ConnectionRegistry, makeConnectionRegistry } from "./connections.ts";
import { publicNetworkPolicy } from "./public-network-policy.ts";
import { RemovalFenceLayer } from "./removal-refusal.ts";
import { AuthMiddlewareLayer } from "./routes/api-live.ts";
import { UrlBearers } from "./routes/upgrade-tickets.ts";
import { WebSocketRoutes } from "./routes/websocket.ts";
import { GitKeysHandlers } from "./routes/workbench.ts";
import { ScreenWatch } from "./screen-watch.ts";
import { SessionSteering } from "./session-steering.ts";

const network = makePublicNetwork(PublicOrigin.make("http://localhost:3105"), [
  PublicOrigin.make("http://mac-mini.local:3105"),
]);
const SessionResponse = Schema.NullOr(
  Schema.Struct({
    user: Schema.Struct({ id: Schema.String, email: Schema.String, name: Schema.String }),
    session: Schema.Struct({ expiresAt: Schema.DateFromString }),
  }),
);
const decodeSession = Schema.decodeUnknownSync(SessionResponse);

const startServer = Effect.fn(function* () {
  const root = yield* Effect.promise(() => mkdtemp(join(tmpdir(), "mend-origin-")));
  const authHandler = createAuthHandler({
    network,
    secret: "test-secret-with-at-least-thirty-two-bytes",
  });
  const signedUp = yield* Effect.promise(() =>
    authHandler(
      new Request(`${network.appUrl}/api/auth/sign-up/email`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: network.appUrl },
        body: JSON.stringify({
          name: "Origin test",
          email: "origin@example.invalid",
          password: "disposable-network-password",
        }),
      }),
    ),
  );
  expect(signedUp.status).toBe(200);
  const cookie = signedUp.headers
    .getSetCookie()
    .map((value) => value.split(";")[0])
    .join("; ");
  const token = signedUp.headers.get("set-auth-token");
  if (!cookie || token === null) throw new Error("Better Auth did not issue test credentials");
  const session = decodeSession(
    yield* Effect.promise(() =>
      authHandler(
        new Request(`${network.appUrl}/api/auth/get-session`, { headers: { cookie } }),
      ).then((response) => response.json()),
    ),
  );
  if (session === null) throw new Error("Better Auth did not authenticate its cookie");
  const authLayer = Layer.succeed(Auth, {
    handler: (request) => Effect.promise(() => authHandler(request)),
    issuePasswordReset: () => Effect.die("unused"),
    getSession: (headers) =>
      Effect.promise(async () => {
        const response = await authHandler(
          new Request(`${network.appUrl}/api/auth/get-session`, { headers }),
        );
        const found = decodeSession(await response.json());
        return found === null
          ? Option.none()
          : Option.some({ user: found.user, expiresAt: found.session.expiresAt });
      }),
  });
  const keysLayer = Layer.mergeAll(MendKeys.layer, AgentBridge.layer).pipe(
    Layer.provide(Layer.succeed(MendKeysConfig, { root })),
  );
  // These capabilities must never run in rejected upgrade requests. Unimplemented
  // methods fail loudly; the successful bridge/key paths use real implementations.
  const unused = Layer.mergeAll(
    // Creating a key announces it on the event channel; with no database here the
    // announcement passes silently while every other database access stays a defect.
    Layer.mock(UserEvents, { changed: () => Effect.void }),
    Layer.mock(UserGitAccessRepo, {}),
    Layer.mock(UserGitAuthorRepo, {}),
    Layer.mock(ConversationAdmissionsRepo, {}),
    Layer.mock(ConversationDispatchRepo, {}),
    Layer.mock(ConversationSteersRepo, {}),
    Layer.mock(ConversationTurnsRepo, {}),
    Layer.mock(ConversationItemsRepo, {}),
    Layer.mock(ConversationRequestsRepo, {}),
    Layer.mock(ConversationTerminalTurnsRepo, {}),
    Layer.mock(ConversationProtocolStateRepo, {}),
    sealantPlatformMock({}),
    Layer.mock(ForwardAdapter, {}),
    Layer.mock(ServiceHost, {}),
    Layer.mock(Screens, {}),
    Layer.mock(ScreenWatch, {}),
    Layer.mock(WorkspaceCaller, {
      observe: () => (self) => self,
      act: () => (self) => self,
      observeRun: () => (self) => self,
      observeRunStream: () => (self) => self,
      observeStream: () => (self) => self,
    }),
    Layer.mock(SessionsRepo, {}),
    Layer.mock(SessionLifecycleRepo, {}),
    Layer.mock(SessionProcessesRepo, {}),
    Layer.mock(LaunchActions, {
      launchUnderWay: () => false,
    }),
    Layer.mock(SessionCreateActions, {}),
    Layer.mock(ConversationActions, {}),
    Layer.mock(ChangeActions, {}),
    Layer.mock(TerminalActions, {}),
    Layer.mock(ServiceActions, {}),
    Layer.mock(MaintenanceActions, {}),
    Layer.mock(ServicesRepo, {}),
    Layer.mock(ServiceForwardsRepo, {}),
    Layer.mock(UserDotfilesRepo, {}),
    // A rejected upgrade never attaches, so it never records a terminal attach.
    Layer.mock(SessionControlEventsRepo, { record: () => Effect.void }),
  );
  const api = HttpApiBuilder.layer(HttpApi.make("mend").add(gitKeysGroup).prefix("/api")).pipe(
    Layer.provide(GitKeysHandlers),
    Layer.provide(AuthMiddlewareLayer.pipe(Layer.provide(SessionEmbedsRepo.layerMemory))),
    Layer.provide(RemovalFenceLayer),
  );
  const connections = Layer.effect(
    ConnectionRegistry,
    Effect.map(makeConnectionRegistry, (registry) => ({
      register: registry.register,
      reserve: registry.reserve,
      closeForUser: registry.closeForUser,
      closeForMembership: registry.closeForMembership,
      closeForCredential: registry.closeForCredential,
      closeForSession: registry.closeForSession,
      countFor: registry.countFor,
      countOnSession: registry.countOnSession,
    })),
  );
  const websocketRoutes = WebSocketRoutes.pipe(
    Layer.provide(connections),
    Layer.provide(Layer.succeed(Budgets, makeBudgets(DEFAULT_BUDGET_LIMITS))),
    Layer.provide(Layer.succeed(UrlBearers, { mode: "accept" as const })),
    Layer.provide(Layer.mock(UpgradeTicketsRepo, {})),
    Layer.provide(SessionSteering.layer),
    // One stand-in each, below steering: they serve it and the routes above it.
    Layer.provide(
      Layer.mock(OrganizationMembersRepo, {
        activeMembership: () => Effect.succeed(null),
      }),
    ),
    Layer.provide(Layer.mock(ProjectsRepo, {})),
    Layer.provide(Layer.mock(ProjectAccess, {})),
    Layer.provide(
      Layer.succeed(SealantEnv, { baseUrl: "http://127.0.0.1:0", serviceKey: Option.none() }),
    ),
  );
  const server = createServer();
  const serving = HttpRouter.serve(
    Layer.mergeAll(api, websocketRoutes, publicNetworkPolicy(network)),
    {
      disableLogger: true,
      disableListenLog: true,
    },
  ).pipe(
    Layer.provide(unused),
    Layer.provide(authLayer),
    Layer.provideMerge(keysLayer),
    Layer.provide(NodeHttpServer.layer(() => server, { port: 0, host: "127.0.0.1" })),
  );
  const served = yield* Layer.build(serving);
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("No HTTP address");
  const baseUrl = `http://127.0.0.1:${address.port}`;
  const sockets = new Set<Duplex>();
  const upgrade = (path: string, headers: Record<string, string>): Promise<number> =>
    new Promise((resolve, reject) => {
      const request = httpRequest(`${baseUrl}${path}`, {
        agent: false,
        headers: {
          connection: "Upgrade",
          upgrade: "websocket",
          "sec-websocket-version": "13",
          "sec-websocket-key": randomBytes(16).toString("base64"),
          ...headers,
        },
      });
      request.on("upgrade", (response, socket) => {
        sockets.add(socket);
        resolve(response.statusCode ?? 0);
      });
      request.on("response", (response) => {
        response.resume();
        resolve(response.statusCode ?? 0);
      });
      request.on("error", reject);
      request.end();
    });
  /** Node's fetch writes its own Fetch Metadata; a raw request sends exactly these headers. */
  const get = (path: string, headers: Record<string, string>) =>
    new Promise<{ readonly status: number; readonly body: string }>((resolve, reject) => {
      const request = httpRequest(`${baseUrl}${path}`, { agent: false, headers }, (response) => {
        let body = "";
        response.setEncoding("utf8");
        response.on("data", (chunk: string) => {
          body += chunk;
        });
        response.on("end", () => resolve({ status: response.statusCode ?? 0, body }));
      });
      request.on("error", reject);
      request.end();
    });
  const harness = {
    cookie,
    token,
    baseUrl,
    get,
    upgrade,
    key: () =>
      Effect.flatMap(MendKeys, (keys) => keys.read(session.user.id)).pipe(
        Effect.provideContext(served),
      ),
    bridge: () =>
      Effect.flatMap(AgentBridge, (bridge) => bridge.status(session.user.id)).pipe(
        Effect.provideContext(served),
      ),
    close: async () => {
      for (const socket of sockets) socket.destroy();
      await rm(root, { recursive: true, force: true });
    },
  };
  yield* Effect.addFinalizer(() => Effect.promise(() => harness.close()));
  return harness;
});

describe("the API request-origin boundary over real HTTP and WebSocket handshakes", () => {
  it.live.each([
    "http://evil.invalid",
    "http://mac-mini.local:3106",
    "https://mac-mini.local:3105",
    "null",
    "",
    "http://localhost:3105, http://evil.invalid",
  ])("rejects a no-body cookie mutation from %s without creating a key", (origin) =>
    Effect.gen(function* () {
      const server = yield* startServer();
      const response = yield* Effect.promise(() =>
        fetch(`${server.baseUrl}/api/keys/git`, {
          method: "POST",
          headers: {
            cookie: server.cookie,
            origin,
            host: "localhost:3105",
            "x-forwarded-host": "localhost:3105",
            "x-forwarded-proto": "http",
          },
        }),
      );
      expect(response.status).toBe(403);
      expect(yield* Effect.promise(() => response.text())).toBe("Origin not allowed");
      expect(yield* server.key()).toBeNull();
    }),
  );
  it.live.each(network.allowedOrigins)(
    "creates the real key with a no-body POST from %s",
    (origin) =>
      Effect.gen(function* () {
        const server = yield* startServer();
        const response = yield* Effect.promise(() =>
          fetch(`${server.baseUrl}/api/keys/git`, {
            method: "POST",
            headers: { cookie: server.cookie, origin },
          }),
        );
        expect(response.status).toBe(200);
        expect(response.headers.get("access-control-allow-origin")).toBe(origin);
        expect(response.headers.get("access-control-allow-credentials")).toBe("true");
        expect(yield* Effect.promise(() => response.json())).toMatchObject({ exists: true });
        expect(yield* server.key()).not.toBeNull();
      }),
  );
  it.live("rejects cookies without Origin, even alongside a bearer token", () =>
    Effect.gen(function* () {
      const server = yield* startServer();
      const response = yield* Effect.promise(() =>
        fetch(`${server.baseUrl}/api/keys/git`, {
          method: "POST",
          headers: { cookie: server.cookie, authorization: `Bearer ${server.token}` },
        }),
      );
      expect(response.status).toBe(403);
      expect(yield* server.key()).toBeNull();
    }),
  );
  it.live("preserves a no-Origin bearer mutation but denies an explicit unlisted Origin", () =>
    Effect.gen(function* () {
      const server = yield* startServer();
      const headers = { authorization: `Bearer ${server.token}` };
      const denied = yield* Effect.promise(() =>
        fetch(`${server.baseUrl}/api/keys/git`, {
          method: "POST",
          headers: { ...headers, origin: "http://evil.invalid" },
        }),
      );
      expect(denied.status).toBe(403);
      expect(yield* server.key()).toBeNull();
      const allowed = yield* Effect.promise(() =>
        fetch(`${server.baseUrl}/api/keys/git`, { method: "POST", headers }),
      );
      expect(allowed.status).toBe(200);
      expect(yield* server.key()).not.toBeNull();
    }),
  );
  it.live(
    "answers preflight before routing and still allows cookie-authenticated reads without Origin",
    () =>
      Effect.gen(function* () {
        const server = yield* startServer();
        const preflight = yield* Effect.promise(() =>
          fetch(`${server.baseUrl}/api/keys/git`, {
            method: "OPTIONS",
            headers: {
              origin: network.appUrl,
              "access-control-request-method": "POST",
              "access-control-request-headers": "content-type",
            },
          }),
        );
        expect(preflight.status).toBe(204);
        expect(preflight.headers.get("access-control-allow-origin")).toBe(network.appUrl);
        const read = yield* Effect.promise(() =>
          fetch(`${server.baseUrl}/api/keys/git`, {
            headers: { cookie: server.cookie },
          }),
        );
        expect(read.status).toBe(200);
        expect(yield* Effect.promise(() => read.json())).toMatchObject({ exists: false });
      }),
  );
  it.live.each<[string, Record<string, string>]>([
    ["a fetch", { "sec-fetch-site": "same-site", "sec-fetch-mode": "cors" }],
    [
      "a no-cors image",
      { "sec-fetch-site": "same-site", "sec-fetch-mode": "no-cors", "sec-fetch-dest": "image" },
    ],
    [
      "an iframe",
      { "sec-fetch-site": "same-site", "sec-fetch-mode": "navigate", "sec-fetch-dest": "iframe" },
    ],
    [
      "a cross-site script",
      { "sec-fetch-site": "cross-site", "sec-fetch-mode": "no-cors", "sec-fetch-dest": "script" },
    ],
  ] as const)("refuses %s from a sibling site that carries Mend's cookie", ([_, fetchMetadata]) =>
    Effect.gen(function* () {
      const server = yield* startServer();
      const response = yield* Effect.promise(() =>
        server.get("/api/keys/git", {
          cookie: server.cookie,
          ...fetchMetadata,
        }),
      );
      expect(response.status).toBe(403);
      expect(response.body).toBe("Cross-site request refused");
    }),
  );
  it.live(
    "keeps a sibling site's request that carries only cookies other than Mend's session cookie",
    () =>
      Effect.gen(function* () {
        const server = yield* startServer();
        const planted = yield* Effect.promise(() =>
          server.get("/api/keys/git", {
            cookie: "xbetter-auth.session_token=planted; other=1",
            "sec-fetch-site": "same-site",
            "sec-fetch-mode": "cors",
          }),
        );
        expect(planted.body).not.toBe("Cross-site request refused");
      }),
  );
  it.live(
    "keeps a sibling site's top-level navigation, a request naming an allowed Origin, and one from Mend's own origin",
    () =>
      Effect.gen(function* () {
        const server = yield* startServer();
        const navigation = yield* Effect.promise(() =>
          server.get("/api/keys/git", {
            cookie: server.cookie,
            "sec-fetch-site": "same-site",
            "sec-fetch-mode": "navigate",
            "sec-fetch-dest": "document",
          }),
        );
        expect(navigation.status).toBe(200);
        const named = yield* Effect.promise(() =>
          server.get("/api/keys/git", {
            cookie: server.cookie,
            origin: network.appUrl,
            "sec-fetch-site": "same-site",
            "sec-fetch-mode": "cors",
          }),
        );
        expect(named.status).toBe(200);
        const own = yield* Effect.promise(() =>
          server.get("/api/keys/git", {
            cookie: server.cookie,
            "sec-fetch-site": "same-origin",
            "sec-fetch-mode": "cors",
          }),
        );
        expect(own.status).toBe(200);
      }),
  );
  it.live("refuses a sibling site's WebSocket upgrade that carries Mend's cookie", () =>
    Effect.gen(function* () {
      const server = yield* startServer();
      expect(
        yield* Effect.promise(() =>
          server.upgrade("/api/keys/bridge/ws?host=browser", {
            cookie: server.cookie,
            origin: network.appUrl,
            "sec-fetch-site": "same-site",
          }),
        ),
      ).toBe(101);
      expect(
        yield* Effect.promise(() =>
          server.upgrade("/api/keys/bridge/ws?host=browser", {
            cookie: server.cookie,
            "sec-fetch-site": "same-site",
          }),
        ),
      ).toBe(403);
    }),
  );
  it.live.each(["/api/keys/bridge/ws", "/api/tty", "/api/service-tunnel"])(
    "denies actual upgrade attempts to %s before any data-plane work",
    (path) =>
      Effect.gen(function* () {
        const server = yield* startServer();
        expect(
          yield* Effect.promise(() =>
            server.upgrade(path, { cookie: server.cookie, origin: "http://evil.invalid" }),
          ),
        ).toBe(403);
        expect(yield* Effect.promise(() => server.upgrade(path, { cookie: server.cookie }))).toBe(
          403,
        );
        expect(
          yield* Effect.promise(() =>
            server.upgrade(`${path}?token=${encodeURIComponent(server.token)}`, {
              origin: "null",
            }),
          ),
        ).toBe(403);
        expect((yield* server.bridge()).connected).toBe(false);
      }),
  );
  it.live.each(["/api/keys/bridge/ws", "/api/tty", "/api/service-tunnel"])(
    "refuses ordinary GETs to %s before data-plane work",
    (path) =>
      Effect.gen(function* () {
        const server = yield* startServer();
        const response = yield* Effect.promise(() =>
          fetch(`${server.baseUrl}${path}`, {
            headers: { cookie: server.cookie },
          }),
        );
        expect(response.status).toBe(426);
        expect((yield* server.bridge()).connected).toBe(false);
      }),
  );
  it.live.each(network.allowedOrigins)(
    "upgrades the real cookie-authenticated keys bridge from %s",
    (origin) =>
      Effect.gen(function* () {
        const server = yield* startServer();
        expect(
          yield* Effect.promise(() =>
            server.upgrade("/api/keys/bridge/ws?host=browser", { cookie: server.cookie, origin }),
          ),
        ).toBe(101);
        yield* eventually(
          Effect.map(server.bridge(), (status) => expect(status.clientName).toBe("browser")),
        );
      }),
  );
  it.live(
    "upgrades the real no-Origin query-token keys bridge and still rejects missing credentials",
    () =>
      Effect.gen(function* () {
        const server = yield* startServer();
        expect(yield* Effect.promise(() => server.upgrade("/api/keys/bridge/ws", {}))).toBe(401);
        expect(
          yield* Effect.promise(() =>
            server.upgrade(
              `/api/keys/bridge/ws?host=native&token=${encodeURIComponent(server.token)}`,
              {},
            ),
          ),
        ).toBe(101);
        yield* eventually(
          Effect.map(server.bridge(), (status) => expect(status.clientName).toBe("native")),
        );
      }),
  );
});
