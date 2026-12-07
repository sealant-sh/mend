import { AuthMiddleware, EmbedAllowed, MendApi } from "@mend/api-contracts";
import * as Context from "effect/Context";
import { HttpApi } from "effect/http-api";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createTenancyApi, type TenancyApi } from "../../test/support/tenancy-api.ts";
import { ids } from "../../test/support/tenancy-harness.ts";

/**
 * Which endpoints an embed grant may call (docs/adr/0031, "What a grant can do"). The contract
 * marks them `EmbedAllowed`; the authentication middleware refuses a grant on every other one.
 * This walks the whole API: adding an endpoint, or marking one, changes the pinned list below,
 * so the decision is made in review and never by default.
 */
interface Walked {
  readonly key: string;
  readonly method: string;
  readonly path: string;
  readonly authenticated: boolean;
  readonly embedAllowed: boolean;
}

const walk = (): ReadonlyArray<Walked> => {
  const walked: Array<Walked> = [];
  HttpApi.reflect(MendApi, {
    onGroup: () => undefined,
    onEndpoint: ({ group, endpoint, middleware }) => {
      walked.push({
        key: `${group.identifier}.${endpoint.identifier}`,
        method: endpoint.method,
        path: endpoint.path.startsWith("/api/") ? endpoint.path : `/api${endpoint.path}`,
        authenticated: [...middleware].some((each) => each.key === AuthMiddleware.key),
        embedAllowed: Context.get(endpoint.annotations, EmbedAllowed),
      });
    },
  });
  return walked;
};

const ALLOWED = [
  "landings.forChange",
  "landings.forSession",
  "proofArtifacts.listForChange",
  "sessionChanges.commentState",
  "sessionChanges.comments",
  "sessionChanges.openReview",
  "sessionChanges.passes",
  "sessionChanges.reply",
  "sessionChanges.reviewDiff",
  "sessionChanges.sliceComment",
  "sessionChanges.stats",
  "sessionChanges.tour",
  "sessions.detail",
  "sessions.followUpDeliver",
  "sessions.followUpPending",
  "sessions.listRecipes",
  "sessions.listServices",
  "sessions.restartService",
  "sessions.runServiceRecipe",
  "sessions.stopService",
  "worktrees.previews",
];

describe("the endpoints an embed grant may call", () => {
  it("are exactly the marked ones, and every one of them authenticates", () => {
    const marked = walk().filter((endpoint) => endpoint.embedAllowed);
    expect(marked.map((endpoint) => endpoint.key).toSorted()).toEqual(ALLOWED);
    expect(marked.every((endpoint) => endpoint.authenticated)).toBe(true);
  });

  describe("every other authenticated endpoint", () => {
    let api: TenancyApi;
    let grant: string;
    beforeAll(async () => {
      api = await createTenancyApi({}, {});
      const minted = await api.request(
        "alice",
        "POST",
        `/api/sessions/${ids("shared-a").session}/embed-links`,
        { frameOrigin: "http://127.0.0.1:38886" },
      );
      const url = new URL((await minted.json()).url);
      const traded = await api.request(null, "POST", "/api/embed-links/redeem", {
        embedId: url.pathname.slice("/embed/".length),
        link: url.hash.slice(1),
      });
      grant = (await traded.json()).grant;
    });
    afterAll(() => api.dispose());

    const refused = walk().filter((endpoint) => endpoint.authenticated && !endpoint.embedAllowed);

    it("is many, so the walk saw the API", () => {
      expect(refused.length).toBeGreaterThan(200);
    });

    it.each(refused.map((endpoint) => [endpoint.key, endpoint] as const))(
      "%s answers a grant 401 before its handler runs",
      async (_key, endpoint) => {
        const path = endpoint.path.replace(/:(\w+)/g, (_all, name: string) => `x-${name}`);
        const before = api.world.calls.length;
        const response = await api.request(
          null,
          endpoint.method,
          path,
          endpoint.method === "GET" || endpoint.method === "HEAD" ? undefined : {},
          { authorization: `Bearer ${grant}` },
        );
        expect(response.status).toBe(401);
        expect(api.world.calls.slice(before)).toEqual([]);
      },
    );
  });
});
