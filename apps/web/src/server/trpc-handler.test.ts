import { once } from "node:events";
import { createServer, type IncomingHttpHeaders } from "node:http";

import { makePublicNetwork, PublicOrigin, sessionCookieName } from "@mend/network";
import { Effect, Tracer } from "effect";
import { FetchHttpClient } from "effect/http";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { apiClientFor } from "./api/run.ts";
import { pageRequestContext } from "./embed-ingress.ts";
import { EMBED_PROCEDURES } from "./embed-procedures.ts";
import { appRouter } from "./routers/index.ts";
import { createTrpcHandler } from "./trpc-handler.ts";

const network = makePublicNetwork(PublicOrigin.make("http://localhost:3105"), [
  PublicOrigin.make("http://mac-mini.local:3105"),
]);
const MEND_COOKIE = sessionCookieName(network.appUrl);

const startApi = async () => {
  const requests: Array<{
    readonly method: string | undefined;
    readonly path: string | undefined;
    readonly headers: IncomingHttpHeaders;
  }> = [];
  let exists = false;
  const server = createServer((request, response) => {
    requests.push({ method: request.method, path: request.url, headers: request.headers });
    if (request.method === "POST") exists = true;
    response.writeHead(200, { "content-type": "application/json" });
    response.end(
      JSON.stringify({
        exists,
        publicKey: exists ? "test-public-key" : null,
        fingerprint: exists ? "test-fingerprint" : null,
      }),
    );
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("No API address");
  return {
    apiUrl: `http://127.0.0.1:${address.port}`,
    requests,
    exists: () => exists,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => {
          if (error !== undefined) {
            reject(error);
            return;
          }
          resolve();
        });
        server.closeAllConnections();
      }),
  };
};

const request = (headers: Record<string, string>, path = "git.initKey", method = "POST") =>
  new Request(`http://internal-web.invalid/trpc/${path}`, {
    method,
    headers: { "content-type": "application/json", ...headers },
    ...(method === "POST" ? { body: JSON.stringify({ json: null }) } : {}),
  });

/** A `sessions.detail` call, one of the embed page's own (docs/adr/0031). */
const detail = (headers: Record<string, string>) =>
  new Request("http://internal-web.invalid/trpc/sessions.detail", {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify({ json: { id: "session-1" } }),
  });

describe("tRPC source-request trust and API forwarding", () => {
  let api: Awaited<ReturnType<typeof startApi>>;
  beforeEach(async () => {
    api = await startApi();
  });
  afterEach(async () => {
    await api.close();
  });

  it.each([
    "http://evil.invalid",
    "http://mac-mini.local:3106",
    "https://mac-mini.local:3105",
    "null",
    "",
    "http://localhost:3105, http://evil.invalid",
  ])("rejects %s at the source boundary without issuing an API request", async (origin) => {
    const handle = createTrpcHandler({ network, apiUrl: api.apiUrl });
    for (const [path, method] of [
      ["git.initKey", "POST"],
      ["git.initKey,git.initKey?batch=1", "POST"],
      ["git.key", "GET"],
    ]) {
      const response = await handle(
        request(
          {
            origin,
            cookie: "test-cookie=credential",
            authorization: "Bearer test-native-token",
            host: "localhost:3105",
            "x-forwarded-host": "localhost:3105",
            "x-forwarded-proto": "http",
          },
          path,
          method,
        ),
      );
      expect(response.status).toBe(403);
    }
    expect(api.requests).toHaveLength(0);
    expect(api.exists()).toBe(false);
  });
  it("requires Origin for cookie-bearing POSTs rather than inferring it from the internal URL or Host", async () => {
    const handle = createTrpcHandler({ network, apiUrl: api.apiUrl });
    const response = await handle(
      request({ cookie: "test-cookie=credential", host: "localhost:3105" }),
    );
    expect(response.status).toBe(403);
    expect(api.requests).toHaveLength(0);
  });
  it.each(network.allowedOrigins)(
    "forwards a mutation's credentials and Origin together from %s",
    async (origin) => {
      const handle = createTrpcHandler({ network, apiUrl: api.apiUrl });
      const response = await handle(
        request({ origin, cookie: "test-cookie=credential", "x-forwarded-host": "evil.invalid" }),
      );
      expect(response.status).toBe(200);
      expect(api.exists()).toBe(true);
      expect(api.requests).toHaveLength(1);
      expect(api.requests[0]).toMatchObject({
        method: "POST",
        path: "/api/keys/git",
        headers: { origin, cookie: "test-cookie=credential" },
      });
      expect(api.requests[0]?.headers["x-forwarded-host"]).toBeUndefined();
    },
  );
  it("continues the caller's trace to the API as a child, with Sentry's baggage only", async () => {
    const traceId = "0af7651916cd43dd8448eb211c80319c";
    const callerSpan = "b7ad6b7169203331";
    const headers = new Headers({
      origin: "http://localhost:3105",
      cookie: "test-cookie=credential",
      tracestate: "vendor=opaque",
      baggage: `sentry-trace_id=${traceId},sentry-environment=test,user.email=person@example.test`,
    });
    // A web tier that traces: the procedure's span hangs off the caller's (`routers/trpc.ts`).
    await Effect.runPromise(
      Effect.flatMap(apiClientFor({ headers, apiUrl: api.apiUrl }), (client) =>
        client.gitKeys.init(),
      ).pipe(
        Effect.withSpan("mend.web.git.init_key", {
          parent: Tracer.externalSpan({ traceId, spanId: callerSpan, sampled: true }),
        }),
        Effect.provide(FetchHttpClient.layer),
      ),
    );
    const sent = api.requests[0]?.headers;
    // The same trace, from a span of the web tier's own: never the caller's span id passed through.
    expect(sent?.["traceparent"]).toMatch(new RegExp(`^00-${traceId}-[0-9a-f]{16}-01$`));
    expect(sent?.["traceparent"]).not.toContain(callerSpan);
    expect(sent?.["tracestate"]).toBe("vendor=opaque");
    expect(sent?.["baggage"]).toBe(`sentry-trace_id=${traceId},sentry-environment=test`);
  });
  it("sends the API no trace header of any kind when its telemetry is off (SLNT-1404)", async () => {
    const handle = createTrpcHandler({ network, apiUrl: api.apiUrl });
    const traceId = "0af7651916cd43dd8448eb211c80319c";
    const response = await handle(
      request({
        origin: "http://localhost:3105",
        cookie: "test-cookie=credential",
        traceparent: `00-${traceId}-b7ad6b7169203331-01`,
        tracestate: "vendor=opaque",
        baggage: `sentry-trace_id=${traceId},sentry-environment=test`,
      }),
    );
    expect(response.status).toBe(200);
    const sent = api.requests[0]?.headers;
    for (const name of ["traceparent", "tracestate", "baggage", "b3", "sentry-trace"])
      expect(sent?.[name]).toBeUndefined();
  });
  it("preserves no-Origin bearer clients without manufacturing a trusted Origin", async () => {
    const handle = createTrpcHandler({ network, apiUrl: api.apiUrl });
    const response = await handle(request({ authorization: "Bearer test-native-token" }));
    expect(response.status).toBe(200);
    expect(api.exists()).toBe(true);
    expect(api.requests[0]?.headers["authorization"]).toBe("Bearer test-native-token");
    expect(api.requests[0]?.headers["origin"]).toBeUndefined();
    expect(api.requests[0]?.headers["cookie"]).toBeUndefined();
  });
  // docs/adr/0031: Mend and the tool can share a site (127.0.0.1 at two ports), and then the
  // person's own cookie rides along with the frame's requests. It must never stand in for the grant.
  describe("a request made with an embed grant", () => {
    const grant = `Bearer meg_${"A".repeat(43)}`;

    it("reaches the API with the grant alone, the cookie dropped", async () => {
      const handle = createTrpcHandler({ network, apiUrl: api.apiUrl });
      await handle(
        detail({
          origin: "http://localhost:3105",
          cookie: `${MEND_COOKIE}=signed-in`,
          authorization: grant,
        }),
      );
      expect(api.requests).toHaveLength(1);
      expect(api.requests[0]?.path).toBe("/api/sessions/session-1?resources=omit");
      expect(api.requests[0]?.headers["authorization"]).toBe(grant);
      expect(api.requests[0]?.headers["cookie"]).toBeUndefined();
    });

    it("is refused before any procedure outside the embed page's runs, cookie or not", async () => {
      const handle = createTrpcHandler({ network, apiUrl: api.apiUrl });
      for (const path of ["git.initKey", "git.key", "sessions.sendMessage"]) {
        const response = await handle(
          request(
            {
              origin: "http://localhost:3105",
              cookie: `${MEND_COOKIE}=signed-in`,
              authorization: grant,
            },
            path,
          ),
        );
        expect(response.status).toBe(401);
      }
      expect(api.requests).toHaveLength(0);
      // The same call with the cookie alone still runs: the refusal is the grant's, not the page's.
      const signedIn = await handle(
        request({ origin: "http://localhost:3105", cookie: `${MEND_COOKIE}=signed-in` }),
      );
      expect(signedIn.status).toBe(200);
    });
  });

  describe("every procedure, with a cookie that works alone beside an embed bearer", () => {
    const procedures: ReadonlyArray<string> = Object.keys(
      Reflect.get(Reflect.get(appRouter, "_def"), "procedures"),
    );
    const grant = `meg_${"A".repeat(43)}`;
    const bearers = [
      `Bearer ${grant}`,
      `bearer ${grant}`,
      `Bearer\t${grant}`,
      `Bearer  ${grant}`,
      `Bearer${grant}`,
      "Bearer meg_expired",
    ];

    it("walks the whole router", () => {
      expect(procedures.length).toBeGreaterThan(200);
    });

    it.each(procedures)(
      "%s never forwards the cookie, and runs only if the page's own",
      async (path) => {
        const handle = createTrpcHandler({ network, apiUrl: api.apiUrl });
        for (const authorization of bearers) {
          const before = api.requests.length;
          const response = await handle(
            request(
              {
                origin: "http://localhost:3105",
                cookie: `${MEND_COOKIE}=signed-in`,
                authorization,
              },
              path,
            ),
          );
          const sent = api.requests.slice(before);
          expect(sent.map((each) => each.headers["cookie"])).toEqual(sent.map(() => undefined));
          expect(sent.map((each) => each.headers["authorization"])).toEqual(
            sent.map(() => authorization),
          );
          if (!EMBED_PROCEDURES.has(path)) {
            expect({ authorization, status: response.status }).toEqual({
              authorization,
              status: 401,
            });
            expect(sent).toEqual([]);
          }
        }
      },
    );
  });

  it("gives a page's own procedures, rendered on the server, the same door", () => {
    for (const authorization of [`Bearer\tmeg_${"A".repeat(43)}`, "Bearer meg_expired"]) {
      const context = pageRequestContext(
        new Request("http://internal-web.invalid/embed/x", {
          headers: { cookie: `${MEND_COOKIE}=signed-in`, authorization },
        }),
      );
      expect(context.embed).toBe(true);
      expect(context.headers.get("cookie")).toBeNull();
    }
    const page = pageRequestContext(
      new Request("http://internal-web.invalid/", {
        headers: { cookie: `${MEND_COOKIE}=signed-in` },
      }),
    );
    expect(page.embed).toBe(false);
    expect(page.headers.get("cookie")).toBe(`${MEND_COOKIE}=signed-in`);
  });

  it("answers a query sent as a POST from an allowed Origin, so its input can travel in the body", async () => {
    const handle = createTrpcHandler({ network, apiUrl: api.apiUrl });
    const response = await handle(
      request({ origin: "http://localhost:3105", cookie: "test-cookie=credential" }, "git.key"),
    );
    expect(response.status).toBe(200);
    expect(api.requests[0]).toMatchObject({ method: "GET" });
    expect(api.exists()).toBe(false);
  });

  it("gzips the answer for a browser that takes it, and only then", async () => {
    const handle = createTrpcHandler({ network, apiUrl: api.apiUrl });
    const asked = { origin: "http://localhost:3105", cookie: "test-cookie=credential" };
    const plain = await handle(request(asked, "git.key"));
    expect(plain.headers.get("content-encoding")).toBeNull();
    const zipped = await handle(request({ ...asked, "accept-encoding": "gzip, br" }, "git.key"));
    expect(zipped.headers.get("content-encoding")).toBe("gzip");
    const body = await new Response(
      zipped.body?.pipeThrough(new DecompressionStream("gzip")) ?? null,
    ).json();
    expect(body).toEqual(await plain.json());
  });

  it("refuses a query sent as a cookie-bearing POST with no Origin", async () => {
    const handle = createTrpcHandler({ network, apiUrl: api.apiUrl });
    const response = await handle(request({ cookie: "test-cookie=credential" }, "git.key"));
    expect(response.status).toBe(403);
    expect(api.requests).toHaveLength(0);
  });

  it("preserves cookie-authenticated GET queries with no Origin", async () => {
    const handle = createTrpcHandler({ network, apiUrl: api.apiUrl });
    const response = await handle(request({ cookie: "test-cookie=credential" }, "git.key", "GET"));
    expect(response.status).toBe(200);
    expect(api.requests[0]).toMatchObject({
      method: "GET",
      headers: { cookie: "test-cookie=credential" },
    });
    expect(api.exists()).toBe(false);
  });
  it.each<[string, Record<string, string>, string]>([
    [
      "a fetch",
      { "sec-fetch-site": "same-site", "sec-fetch-mode": "cors", "sec-fetch-dest": "empty" },
      "GET",
    ],
    [
      "a no-cors image",
      { "sec-fetch-site": "same-site", "sec-fetch-mode": "no-cors", "sec-fetch-dest": "image" },
      "GET",
    ],
    [
      "a cross-site iframe",
      { "sec-fetch-site": "cross-site", "sec-fetch-mode": "navigate", "sec-fetch-dest": "iframe" },
      "GET",
    ],
  ])(
    "refuses %s from a sibling site that carries Mend's cookie, before any API request",
    async (_, fetchMetadata, method) => {
      const handle = createTrpcHandler({ network, apiUrl: api.apiUrl });
      const response = await handle(
        request({ cookie: `${MEND_COOKIE}=credential`, ...fetchMetadata }, "git.key", method),
      );
      expect(response.status).toBe(403);
      expect(await response.text()).toBe("Cross-site request refused");
      expect(api.requests).toHaveLength(0);
    },
  );
  it("keeps a sibling site's request that names an allowed Origin, one with no cookie, and one with only a look-alike a sibling planted", async () => {
    const handle = createTrpcHandler({ network, apiUrl: api.apiUrl });
    const sibling = { "sec-fetch-site": "same-site", "sec-fetch-mode": "cors" };
    const planted = await handle(
      request({ cookie: `x${MEND_COOKIE}=planted; other=1`, ...sibling }, "git.key", "GET"),
    );
    expect(planted.status).toBe(200);
    const allowed = await handle(
      request(
        { origin: "http://mac-mini.local:3105", cookie: `${MEND_COOKIE}=credential`, ...sibling },
        "git.key",
        "GET",
      ),
    );
    expect(allowed.status).toBe(200);
    const cookieless = await handle(request(sibling, "git.key", "GET"));
    expect(cookieless.status).toBe(200);
  });
  it("the derived client itself never drops or replaces an unlisted Origin", async () => {
    const headers = new Headers({
      cookie: "test-cookie=credential",
      authorization: "Bearer test-native-token",
      origin: "http://evil.invalid",
      host: "localhost:3105",
      forwarded: "host=localhost:3105;proto=http",
      "x-forwarded-host": "localhost:3105",
      "x-forwarded-proto": "http",
    });
    await Effect.runPromise(
      Effect.flatMap(apiClientFor({ headers, apiUrl: api.apiUrl }), (client) =>
        client.gitKeys.init(),
      ).pipe(Effect.provide(FetchHttpClient.layer)),
    );
    expect(api.requests[0]?.headers).toMatchObject({
      cookie: "test-cookie=credential",
      authorization: "Bearer test-native-token",
      origin: "http://evil.invalid",
    });
    for (const name of ["forwarded", "x-forwarded-host", "x-forwarded-proto"])
      expect(api.requests[0]?.headers[name]).toBeUndefined();
    expect(api.requests[0]?.headers["host"]).toBe(new URL(api.apiUrl).host);
  });
});
