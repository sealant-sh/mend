import { Effect } from "effect";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { createTenancyApi, type TenancyApi } from "../../test/support/tenancy-api.ts";
import {
  ids,
  CAROL_SESSION_IN_SHARED_A,
  CAROL_SHELL_IN_SHARED_A,
  NULL_OWNER_SESSION,
  PROTOCOL_PROCESS,
  UDP_SERVICE,
} from "../../test/support/tenancy-harness.ts";

/**
 * Session steering beyond the HTTP API table (docs/adr/0003, "Sessions and shared control"): the
 * raw terminal and Service tunnel routes, and pre-organizations sessions with no owner.
 */

let api: TenancyApi;

beforeAll(async () => {
  api = await createTenancyApi();
});
afterAll(async () => {
  await api.dispose();
});
beforeEach(() => {
  api.world.calls.splice(0, api.world.calls.length);
});

describe("legacy sessions without an owner", () => {
  const turns = `/api/sessions/${NULL_OWNER_SESSION}/turns`;

  it.each(["alice", "carol"] as const)(
    "%s is refused before any effect: no account stands in for a missing owner",
    async (user) => {
      const response = await api.request(user, "POST", turns, { input: "Continue" });
      expect({ status: response.status, calls: api.world.calls }).toEqual({
        status: 403,
        calls: [],
      });
    },
  );

  it("an organization owner can still stop them", async () => {
    const stopped: Array<string> = [];
    const stopping = await createTenancyApi(
      {},
      {
        implement: {
          engine: {
            launchUnderWay: () => false,
            stopSession: (sessionId) =>
              Effect.sync(() => {
                stopped.push(sessionId);
                return { workspace: "none", runningSessions: [], services: [] } as const;
              }),
          },
        },
      },
    );
    try {
      const response = await stopping.request(
        "alice",
        "POST",
        `/api/sessions/${NULL_OWNER_SESSION}/stop`,
      );
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ id: NULL_OWNER_SESSION });
      expect(stopped).toEqual([NULL_OWNER_SESSION]);
    } finally {
      await stopping.dispose();
    }
  });
});

describe("raw steering routes", () => {
  const sharedA = ids("shared-a");
  const sharedB = ids("shared-b");

  it.each([
    {
      name: "a terminal by process",
      path: `/api/tty?process=${PROTOCOL_PROCESS}`,
      conflict: "protocol agents use the structured conversation API",
    },
    {
      name: "a Service tunnel",
      path: `/api/service-tunnel?service=${UDP_SERVICE}`,
      conflict: "UDP Services have no connection to tunnel",
    },
  ])(
    "$name: a visible non-owner is refused before the state conflict is disclosed",
    async (testCase) => {
      const refused = await api.rawRequest("carol", testCase.path);
      expect({
        status: refused.status,
        text: await refused.text(),
        calls: api.world.calls,
      }).toEqual({ status: 403, text: "forbidden", calls: [] });
      const owner = await api.rawRequest("alice", testCase.path);
      expect({ status: owner.status, text: await owner.text() }).toEqual({
        status: 409,
        text: testCase.conflict,
      });
    },
  );

  it.each([
    {
      name: "terminal by process",
      hidden: `/api/tty?process=${sharedA.process}`,
      missing: "/api/tty?process=missing",
    },
    {
      name: "terminal by session",
      hidden: `/api/tty?session=${sharedA.session}`,
      missing: "/api/tty?session=missing",
    },
    {
      name: "Service tunnel",
      hidden: `/api/service-tunnel?service=${sharedA.service}`,
      missing: "/api/service-tunnel?service=missing",
    },
  ])(
    "$name: another organization's resource answers exactly like a missing one",
    async (testCase) => {
      const hidden = await api.rawRequest("bob", testCase.hidden);
      const hiddenText = await hidden.text();
      const missing = await api.rawRequest("bob", testCase.missing);
      expect({ status: hidden.status, text: hiddenText, calls: api.world.calls }).toEqual({
        status: 404,
        text: await missing.text(),
        calls: [],
      });
    },
  );

  it("an owner who lost project visibility watches their own shell and never types in it", async () => {
    const watching = await createTenancyApi();
    try {
      // Steering first, as anyone who may type is: the typing check asks the workspace rule.
      await watching.rawRequest("carol", `/api/tty?process=${CAROL_SHELL_IN_SHARED_A}`);
      expect(watching.world.calls).toContain("workspaceCaller.mayAct");
      watching.world.calls.length = 0;
      // The project goes private: Carol, a member who cannot see it, still reaches her shell
      // (the platform is asked for it, read-only), and typing is never even considered.
      watching.world.setVisibility("shared-a", "private");
      await watching.rawRequest("carol", `/api/tty?process=${CAROL_SHELL_IN_SHARED_A}`);
      expect(watching.world.calls).toContain("sealant.attachSession");
      expect(watching.world.calls).not.toContain("workspaceCaller.mayAct");
      // Someone else's terminal in that project stays hidden.
      watching.world.calls.length = 0;
      const other = await watching.rawRequest("carol", `/api/tty?session=${sharedA.session}`);
      expect(other.status).toBe(404);
      expect(watching.world.calls).toEqual([]);
    } finally {
      await watching.dispose();
    }
  });

  it("an owner who lost project visibility may still Stop their own session, and only their own", async () => {
    const stopping = await createTenancyApi(
      {},
      {
        implement: {
          engine: {
            launchUnderWay: () => false,
            stopSession: () =>
              Effect.succeed({ workspace: "none", runningSessions: [], services: [] } as const),
          },
        },
      },
    );
    try {
      stopping.world.setVisibility("shared-a", "private");
      const own = await stopping.request(
        "carol",
        "POST",
        `/api/sessions/${CAROL_SESSION_IN_SHARED_A}/stop`,
      );
      expect(own.status).toBeLessThan(300);
      expect(stopping.world.calls).toContain("engine.stopSession");
      stopping.world.calls.length = 0;
      const other = await stopping.request(
        "carol",
        "POST",
        `/api/sessions/${sharedA.session}/stop`,
      );
      expect(other.status).toBe(404);
      expect(stopping.world.calls).not.toContain("engine.stopSession");
    } finally {
      await stopping.dispose();
    }
  });

  it("the owner of a visible session gets past authorization to the platform", async () => {
    await api.rawRequest("bob", `/api/tty?session=${sharedB.session}`);
    expect(api.world.calls).toContain("sealant.attachSession");
  });
});
