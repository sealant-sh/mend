import * as http from "node:http";

import { Effect, Redacted } from "effect";
import { afterEach, describe, expect, it } from "vitest";

import { SentryApi } from "./sentry.ts";

const TOKEN = "sntryu_client_canary_0123456789";

type Answer = {
  readonly status?: number;
  readonly headers?: Record<string, string>;
  readonly body: unknown;
};

const servers: Array<http.Server> = [];
afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});

/** A Sentry that answers each path from `routes`, 404 for the rest, and keeps what it was asked. */
const sentryAnswering = async (routes: Readonly<Record<string, Answer>>) => {
  const asked: Array<{ readonly path: string; readonly authorization: string | undefined }> = [];
  const server = http.createServer((request, response) => {
    asked.push({ path: request.url ?? "", authorization: request.headers.authorization });
    const answer = routes[request.url ?? ""] ?? { status: 404, body: { detail: "not found" } };
    response.writeHead(answer.status ?? 200, {
      "content-type": "application/json",
      ...answer.headers,
    });
    response.end(JSON.stringify(answer.body));
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("no port to ask on");
  const creds = {
    url: `http://127.0.0.1:${address.port}`,
    organizationSlug: "acme",
    token: Redacted.make(TOKEN),
  };
  return { asked, creds };
};

const ask = <A, E>(use: (api: SentryApi["Service"]) => Effect.Effect<A, E>) =>
  Effect.runPromise(
    Effect.gen(function* () {
      return yield* use(yield* SentryApi).pipe(Effect.result);
    }).pipe(Effect.provide(SentryApi.layer)),
  );

const ORGANIZATION = "/api/0/organizations/acme/";

/** Sentry's `Link` header: the page before, and the one after. */
const link = (cursor: string, results: boolean) =>
  `<https://sentry/prev>; rel="previous"; results="false"; cursor="0:0:1", ` +
  `<https://sentry/next>; rel="next"; results="${results}"; cursor="${cursor}"`;

describe("SentryApi", () => {
  it("reads the organization and what the token may do in it", async () => {
    const { asked, creds } = await sentryAnswering({
      [ORGANIZATION]: { body: { slug: "acme", name: "Acme", access: ["org:read", "event:read"] } },
    });
    expect(await ask((api) => api.organization(creds))).toMatchObject({
      _tag: "Success",
      success: { slug: "acme", name: "Acme", scopes: ["org:read", "event:read"] },
    });
    expect(asked).toEqual([{ path: ORGANIZATION, authorization: `Bearer ${TOKEN}` }]);
  });

  it("asks the API root for the scopes when the organization does not list them", async () => {
    const { creds } = await sentryAnswering({
      [ORGANIZATION]: { body: { slug: "acme", name: "Acme" } },
      "/api/0/": { body: { version: "0", auth: { scopes: ["org:ci"] }, user: null } },
    });
    expect(await ask((api) => api.organization(creds))).toMatchObject({
      success: { scopes: ["org:ci"] },
    });
  });

  it("tells a refused token from a missing organization from a server that did not answer", async () => {
    for (const [status, tag] of [
      [401, "SentryRejected"],
      [403, "SentryRejected"],
      [404, "SentryRejected"],
      [500, "SentryUnavailable"],
    ] as const) {
      const { creds } = await sentryAnswering({ [ORGANIZATION]: { status, body: {} } });
      const answer = await ask((api) => api.organization(creds));
      expect(answer).toMatchObject({ _tag: "Failure", failure: { _tag: tag } });
      expect(JSON.stringify(answer)).not.toContain(TOKEN);
    }
  });

  it("does not follow a redirect to an address nobody checked", async () => {
    const elsewhere = await sentryAnswering({
      [ORGANIZATION]: { body: { slug: "acme", name: "Acme", access: ["org:read"] } },
    });
    const { creds } = await sentryAnswering({
      [ORGANIZATION]: {
        status: 302,
        headers: { location: `${elsewhere.creds.url}${ORGANIZATION}` },
        body: {},
      },
    });
    expect(await ask((api) => api.organization(creds))).toMatchObject({
      failure: { _tag: "SentryUnavailable" },
    });
    expect(elsewhere.asked).toEqual([]);
  });

  it("lists every page of projects by slug", async () => {
    const page = "/api/0/organizations/acme/projects/?per_page=100";
    const { creds } = await sentryAnswering({
      [page]: {
        headers: { link: link("0:100:0", true) },
        body: [{ id: "2", slug: "web", name: "Web", platform: "javascript-react" }],
      },
      [`${page}&cursor=0%3A100%3A0`]: {
        headers: { link: link("0:200:0", false) },
        body: [{ id: "1", slug: "api", name: "API", platform: null }],
      },
    });
    expect(await ask((api) => api.projects(creds))).toMatchObject({
      success: {
        projects: [
          { id: "1", slug: "api", name: "API", platform: null },
          { id: "2", slug: "web", name: "Web", platform: "javascript-react" },
        ],
        truncated: false,
      },
    });
  });

  it("lists each named environment once", async () => {
    const { creds } = await sentryAnswering({
      "/api/0/organizations/acme/environments/": {
        body: [
          { id: "1", name: "staging" },
          { id: "2", name: "" },
          { id: "3", name: "production" },
        ],
      },
    });
    expect(await ask((api) => api.environments(creds))).toMatchObject({
      success: ["production", "staging"],
    });
  });
});
