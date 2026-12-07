import { AuthMiddleware, MendApi } from "@mend/api-contracts";
import { HttpApi } from "effect/http-api";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createTenancyApi, type TenancyApi } from "../../test/support/tenancy-api.ts";
import { CAROL_SESSION_IN_SHARED_A, ids } from "../../test/support/tenancy-harness.ts";

/**
 * The class behind ADR 0031's same-site rule: a request that attempts an embed grant is never
 * served as the person whose cookie rides beside it. For every authenticated endpoint the API
 * exposes, and the event stream, a cookie that succeeds alone is sent beside an embed bearer that
 * is valid, expired, malformed (a tab, two spaces, a lowercase scheme) or for another session. The
 * cookie must change nothing: each answer is the answer the bearer alone gets, and a bearer that
 * does not resolve answers 401.
 */
const FRAME = "http://127.0.0.1:38886";
const COOKIE = "mend-test-session=alice";
const sharedA = ids("shared-a");

interface Walked {
  readonly key: string;
  readonly method: string;
  readonly path: string;
}

const authenticated = (): ReadonlyArray<Walked> => {
  const walked: Array<Walked> = [];
  HttpApi.reflect(MendApi, {
    onGroup: () => undefined,
    onEndpoint: ({ group, endpoint, middleware }) => {
      if (![...middleware].some((each) => each.key === AuthMiddleware.key)) return;
      walked.push({
        key: `${group.identifier}.${endpoint.identifier}`,
        method: endpoint.method,
        path: (endpoint.path.startsWith("/api/") ? endpoint.path : `/api${endpoint.path}`).replace(
          /:(\w+)/g,
          (_all, name: string) => (name === "id" ? sharedA.session : `x-${name}`),
        ),
      });
    },
  });
  return walked;
};

const grantOf = async (
  on: TenancyApi,
  account: "alice" | "carol",
  sessionId: string,
): Promise<string> => {
  const minted = await on.request(account, "POST", `/api/sessions/${sessionId}/embed-links`, {
    frameOrigin: FRAME,
  });
  expect(minted.status).toBe(200);
  const url = new URL((await minted.json()).url);
  const traded = await on.request(null, "POST", "/api/embed-links/redeem", {
    embedId: url.pathname.slice("/embed/".length),
    link: url.hash.slice(1),
  });
  expect(traded.status).toBe(200);
  return (await traded.json()).grant;
};

const send = (on: TenancyApi, endpoint: Walked, authorization: string, cookie: string | null) =>
  on.request(
    null,
    endpoint.method,
    endpoint.path,
    endpoint.method === "GET" || endpoint.method === "HEAD" ? undefined : {},
    {
      authorization,
      origin: "http://localhost:3000",
      ...(cookie === null ? {} : { cookie }),
    },
  );

describe("an embed bearer beside a cookie that would succeed alone", () => {
  let api: TenancyApi;
  let expiredApi: TenancyApi;
  let now = Date.now();
  const bearers: Array<readonly [string, string, boolean]> = [];
  let expired = "";
  const endpoints = authenticated();

  beforeAll(async () => {
    api = await createTenancyApi({}, {});
    const own = await grantOf(api, "alice", sharedA.session);
    const other = await grantOf(api, "carol", CAROL_SESSION_IN_SHARED_A);
    // [name, Authorization, whether it resolves as a grant]
    bearers.push(
      ["a valid grant", `Bearer ${own}`, true],
      ["a lowercase scheme", `bearer ${own}`, true],
      ["a grant for another session", `Bearer ${other}`, true],
      ["a tab after the scheme", `Bearer\t${own}`, false],
      ["two spaces", `Bearer  ${own}`, false],
      ["an unknown grant", `Bearer meg_${"Z".repeat(43)}`, false],
    );
    expiredApi = await createTenancyApi({}, { clock: () => now });
    expired = await grantOf(expiredApi, "alice", sharedA.session);
    now += 13 * 60 * 60 * 1000;
  });
  afterAll(async () => {
    await api.dispose();
    await expiredApi.dispose();
  });

  it("succeeds alone, so the cookie is one the API would honour", async () => {
    const projects = await api.request(null, "GET", "/api/projects", undefined, {
      cookie: COOKIE,
    });
    expect(projects.status).toBe(200);
  });

  it("walks the whole API", () => {
    expect(endpoints.length).toBeGreaterThan(200);
  });

  it.each(endpoints.map((endpoint) => [endpoint.key, endpoint] as const))(
    "%s answers as the bearer alone would",
    async (_key, endpoint) => {
      for (const [name, authorization, resolves] of bearers) {
        const before = api.world.calls.length;
        const withCookie = await send(api, endpoint, authorization, COOKIE);
        const cookieCalls = api.world.calls.slice(before);
        const middle = api.world.calls.length;
        const alone = await send(api, endpoint, authorization, null);
        expect({ name, status: withCookie.status }).toEqual({ name, status: alone.status });
        expect(cookieCalls).toEqual(api.world.calls.slice(middle));
        if (!resolves) expect({ name, status: withCookie.status }).toEqual({ name, status: 401 });
      }
      const late = await send(expiredApi, endpoint, `Bearer ${expired}`, COOKIE);
      expect({ name: "an expired grant", status: late.status }).toEqual({
        name: "an expired grant",
        status: 401,
      });
    },
  );

  it("opens no event stream as the cookie's person", async () => {
    for (const [name, authorization, resolves] of bearers) {
      if (resolves) continue;
      const stream = await api.events(null, { headers: { authorization, cookie: COOKIE } });
      expect({ name, status: stream.status }).toEqual({ name, status: 401 });
      await stream.close();
    }
    const late = await expiredApi.events(null, {
      headers: { authorization: `Bearer ${expired}`, cookie: COOKIE },
    });
    expect(late.status).toBe(401);
    await late.close();
  });
});
