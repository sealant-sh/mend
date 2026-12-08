import { CurrentAccessKey, type NewAuditEvent } from "@mend/db";
import { Effect } from "effect";
import { afterEach, describe, expect, it } from "vitest";

import { createTenancyApi, type TenancyApi } from "../../test/support/tenancy-api.ts";
import {
  accessKeyBearerOf,
  CAROL_SESSION_IN_SHARED_A,
  CAROL_WORKTREE_IN_SHARED_A,
  ids,
  phoneBearerOf,
} from "../../test/support/tenancy-harness.ts";

/**
 * A session page another tool frames (docs/adr/0031), through the real routes: the mint, the
 * one-use trade, and what a grant may reach afterwards. Each case names the threat it holds off.
 */
const sharedA = ids("shared-a");
const FRAME = "http://127.0.0.1:38886";

let api: TenancyApi | null = null;
const world = async (options: Parameters<typeof createTenancyApi>[1] = {}) => {
  api = await createTenancyApi({}, options);
  return api;
};
afterEach(async () => {
  await api?.dispose();
  api = null;
});

const mint = (
  on: TenancyApi,
  bearer: string,
  sessionId: string = sharedA.session,
  frameOrigin = FRAME,
) =>
  on.request(
    null,
    "POST",
    `/api/sessions/${sessionId}/embed-links`,
    { frameOrigin, client: "bb" },
    {
      authorization: `Bearer ${bearer}`,
    },
  );

/** The link's id and secret, read from its URL as the page reads them. */
const linkOf = async (response: Response) => {
  expect(response.status).toBe(200);
  const body: { readonly url: string } = await response.json();
  const url = new URL(body.url);
  const embedId = url.pathname.slice("/embed/".length);
  return { url, embedId, link: url.hash.slice(1) };
};

const redeem = (on: TenancyApi, embedId: string, link: string) =>
  on.request(null, "POST", "/api/embed-links/redeem", { embedId, link });

/** A grant for `sessionId`, minted by `bearer` and traded once. */
const grantFor = async (on: TenancyApi, bearer: string, sessionId: string = sharedA.session) => {
  const { embedId, link } = await linkOf(await mint(on, bearer, sessionId));
  const traded = await redeem(on, embedId, link);
  expect(traded.status).toBe(200);
  const body: { readonly grant: string } = await traded.json();
  return { embedId, grant: body.grant };
};

const asGrant = (on: TenancyApi, grant: string, method: string, path: string, body?: unknown) =>
  on.request(null, method, path, body, { authorization: `Bearer ${grant}` });

describe("minting an embed link", () => {
  it("answers a link whose secret rides the fragment and whose path names only the row", async () => {
    const on = await world();
    const { url, embedId, link } = await linkOf(await mint(on, "alice"));
    expect(url.pathname).toMatch(/^\/embed\/[0-9a-f-]{36}$/);
    expect(url.search).toBe("");
    expect(link).toMatch(/^mel_[A-Za-z0-9_-]{43}$/);
    const frame = await on.request(null, "GET", `/api/embed-links/${embedId}`);
    expect(await frame.json()).toEqual({ frameOrigin: FRAME });
  });

  // Threat: a link that lets any page decide who may frame Mend.
  it.each([
    ["a path", "http://a.example/x"],
    ["a second source", "http://a.example https://evil.example"],
    ["another directive", "http://a.example; script-src *"],
    ["a line break", "http://a.example\r\nX: y"],
    ["userinfo", "http://user@a.example"],
    ["null", "null"],
    ["a wildcard subdomain", "https://*.example.com"],
    ["a wildcard port", "https://a.example:*"],
    ["a bare scheme", "https:"],
    ["Mend's own origin", "http://api.internal"],
  ])("refuses a frame origin with %s", async (_name, frameOrigin) => {
    const on = await world();
    const response = await mint(on, "alice", sharedA.session, frameOrigin);
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ _tag: "EmbedFrameOriginRefused" });
  });

  it("answers a session the caller cannot see as a missing one", async () => {
    const on = await world();
    expect((await mint(on, "bob")).status).toBe(404);
    expect((await mint(on, "carol", ids("private-alice").session)).status).toBe(404);
  });

  it("counts mints per account, and the grants an account holds", async () => {
    api = await createTenancyApi({ accountEmbedLinksPerMinute: 2, accountEmbedGrants: 1 }, {});
    const on = api;
    const first = await linkOf(await mint(on, "alice"));
    expect((await redeem(on, first.embedId, first.link)).status).toBe(200);
    const held = await mint(on, "alice");
    expect(held.status).toBe(429);
    expect(await held.json()).toMatchObject({ budget: "accountEmbedGrants" });
    // Carol is another account: her own windows.
    expect((await mint(on, "carol", CAROL_SESSION_IN_SHARED_A)).status).toBe(200);
    expect((await mint(on, "carol", CAROL_SESSION_IN_SHARED_A)).status).toBe(200);
    const flooded = await mint(on, "carol", CAROL_SESSION_IN_SHARED_A);
    expect(flooded.status).toBe(429);
    expect(await flooded.json()).toMatchObject({ budget: "accountEmbedLinksPerMinute" });
  });

  // Threat: a frame that extends or widens itself.
  it("is never open to a grant", async () => {
    const on = await world();
    const { grant } = await grantFor(on, "alice");
    const response = await asGrant(
      on,
      grant,
      "POST",
      `/api/sessions/${sharedA.session}/embed-links`,
      { frameOrigin: FRAME },
    );
    expect(response.status).toBe(401);
  });
});

describe("redeeming an embed link", () => {
  // Threat: a stolen link replayed after the frame used it.
  it("works once", async () => {
    const on = await world();
    const { embedId, link } = await linkOf(await mint(on, "alice"));
    expect((await redeem(on, embedId, link)).status).toBe(200);
    expect((await redeem(on, embedId, link)).status).toBe(401);
  });

  // Threat: a guessed secret, or a link moved onto another row.
  it("spends nothing on a wrong secret or another row's id", async () => {
    const on = await world();
    const first = await linkOf(await mint(on, "alice"));
    const second = await linkOf(await mint(on, "alice"));
    expect((await redeem(on, first.embedId, `mel_${"A".repeat(43)}`)).status).toBe(401);
    expect((await redeem(on, second.embedId, first.link)).status).toBe(401);
    expect((await redeem(on, first.embedId, first.link)).status).toBe(200);
  });

  it("refuses a link after its minute", async () => {
    let now = Date.now();
    const on = await world({ clock: () => now });
    const { embedId, link } = await linkOf(await mint(on, "alice"));
    now += 61_000;
    expect((await redeem(on, embedId, link)).status).toBe(401);
    expect((await on.request(null, "GET", `/api/embed-links/${embedId}`)).status).toBe(404);
  });

  it("answers the grant, the session and the project's name, once", async () => {
    const on = await world();
    const { embedId, link } = await linkOf(await mint(on, "alice"));
    const traded = await redeem(on, embedId, link);
    expect(await traded.json()).toMatchObject({
      grant: expect.stringMatching(/^meg_[A-Za-z0-9_-]{43}$/),
      sessionId: sharedA.session,
      frameOrigin: FRAME,
      projectName: expect.any(String),
    });
  });
});

describe("the audit of an opened frame", () => {
  it("records each redemption once, with the tool, the frame and the key that minted it", async () => {
    const recorded: Array<{ readonly event: NewAuditEvent; readonly key: string | null }> = [];
    const on = await world({
      implement: {
        audit: {
          record: (event) =>
            Effect.gen(function* () {
              recorded.push({ event, key: yield* CurrentAccessKey });
            }),
        },
      },
    });
    const { embedId, link } = await linkOf(await mint(on, accessKeyBearerOf("alice")));
    expect(recorded).toEqual([]);
    await redeem(on, embedId, link);
    await redeem(on, embedId, link);
    expect(recorded).toEqual([
      {
        event: {
          organizationId: "org-A",
          actorUserId: "alice",
          action: "session.embed_opened",
          subjectType: "session",
          subjectId: sharedA.session,
          data: { client: "bb", frameOrigin: FRAME, credential: "key" },
        },
        key: accessKeyBearerOf("alice"),
      },
    ]);
  });
});

describe("what a grant reaches", () => {
  const own = `/api/sessions/${sharedA.session}/recipes`;

  it("reads its own session through an endpoint marked for it", async () => {
    const on = await world();
    const { grant } = await grantFor(on, "alice");
    expect((await asGrant(on, grant, "GET", own)).status).not.toBe(401);
    expect((await asGrant(on, grant, "GET", own)).status).not.toBe(404);
  });

  // Threat: a link for session A used to reach session B.
  it("answers every other session, worktree and project as missing", async () => {
    const on = await world();
    const { grant } = await grantFor(on, "alice");
    const otherSessionInProject = `/api/sessions/${CAROL_SESSION_IN_SHARED_A}/recipes`;
    const otherProject = `/api/sessions/${ids("private-alice").session}/recipes`;
    const otherWorktree = `/api/worktrees/${CAROL_WORKTREE_IN_SHARED_A}/previews`;
    expect((await asGrant(on, grant, "GET", otherSessionInProject)).status).toBe(404);
    expect((await asGrant(on, grant, "GET", otherProject)).status).toBe(404);
    expect((await asGrant(on, grant, "GET", otherWorktree)).status).toBe(404);
    // The same reads with alice's own sign-in reach them: the scope is the grant's, not hers.
    expect((await on.request("alice", "GET", otherProject)).status).not.toBe(404);
  });

  it("answers 401 on an endpoint not marked for it, before anything runs", async () => {
    const on = await world();
    const { grant } = await grantFor(on, "alice");
    expect((await asGrant(on, grant, "GET", "/api/projects")).status).toBe(401);
    expect(
      (
        await asGrant(on, grant, "POST", "/api/upgrade-tickets", {
          target: "screen",
          session: sharedA.session,
        })
      ).status,
    ).toBe(401);
  });

  // Change B: a grant never does more than the credential that minted it.
  it("ends with the sign-in, device or key that minted it", async () => {
    const revoked = new Set<string>();
    const on = await world({ revokedCredentials: revoked });
    const bearers: ReadonlyArray<readonly [string, string]> = [
      ["alice", "session:alice"],
      [phoneBearerOf("alice"), `device:${phoneBearerOf("alice")}`],
      [accessKeyBearerOf("alice"), `key:${accessKeyBearerOf("alice")}`],
    ];
    for (const [bearer, credential] of bearers) {
      const { grant } = await grantFor(on, bearer);
      expect((await asGrant(on, grant, "GET", own)).status).not.toBe(401);
      revoked.add(credential);
      expect((await asGrant(on, grant, "GET", own)).status).toBe(401);
    }
  });

  it("ends at its deadline, twelve hours from the mint", async () => {
    let now = Date.now();
    const on = await world({ clock: () => now });
    const { grant } = await grantFor(on, "alice");
    now += 12 * 60 * 60 * 1000 - 1_000;
    expect((await asGrant(on, grant, "GET", own)).status).not.toBe(401);
    now += 2_000;
    expect((await asGrant(on, grant, "GET", own)).status).toBe(401);
  });

  // Threat: the person's own cookie riding along when Mend and the tool share a site.
  it("is read as the grant when a session cookie or a sign-in bearer would allow more", async () => {
    const on = await world();
    const { grant } = await grantFor(on, "alice");
    const withCookie = await on.request(null, "GET", "/api/projects", undefined, {
      authorization: `Bearer ${grant}`,
      cookie: "better-auth.session_token=alice",
    });
    expect(withCookie.status).toBe(401);
  });
});

/** A grant's event stream, opened as the embed page opens it. */
const openStream = (on: TenancyApi, grant: string) =>
  on.events(null, { headers: { authorization: `Bearer ${grant}` } });

describe("a grant's event stream", () => {
  const sessionEvent = {
    type: "session",
    sessionId: sharedA.session,
    projectId: sharedA.project,
  } as const;
  const otherSession = {
    type: "session",
    sessionId: CAROL_SESSION_IN_SHARED_A,
    projectId: sharedA.project,
  } as const;
  const organizationEvent = { type: "organization", organizationId: "org-A" } as const;
  const userEvent = { type: "user", userId: "alice", facet: "accounts" } as const;

  it("carries its own session's pointers and nothing of the organization or the person", async () => {
    const on = await world();
    const { grant } = await grantFor(on, "alice");
    const stream = await openStream(on, grant);
    expect(stream.status).toBe(200);
    for (const event of [organizationEvent, userEvent, otherSession]) await on.notify(event);
    await on.notify(sessionEvent);
    const frames: Array<string> = [];
    for (let frame = await stream.next(1_000); frame !== null; frame = await stream.next(300)) {
      if (frame.startsWith("data: ")) frames.push(frame);
    }
    await stream.close();
    expect(frames).toEqual([`data: ${JSON.stringify(sessionEvent)}`]);
  });

  it("closes when the person is removed", { timeout: 20_000 }, async () => {
    const on = await world();
    const { grant } = await grantFor(on, "alice");
    const stream = await openStream(on, grant);
    expect(await on.closeConnectionsOf("alice")).toBeGreaterThan(0);
    await eventually("the stream ended", async () => {
      await stream.next(50);
      return stream.ended();
    });
    await stream.close();
  });

  it.each([
    ["signing out", "alice", "session:alice"],
    ["revoking the device", phoneBearerOf("alice"), `device:${phoneBearerOf("alice")}`],
    ["revoking the key", accessKeyBearerOf("alice"), `key:${accessKeyBearerOf("alice")}`],
  ] as const)(
    "closes an open stream on %s",
    { timeout: 20_000 },
    async (_name, bearer, credential) => {
      const revoked = new Set<string>();
      const on = await world({ revokedCredentials: revoked, embedRecheckSweep: "50 millis" });
      const { grant } = await grantFor(on, bearer);
      const stream = await openStream(on, grant);
      expect(stream.status).toBe(200);
      revoked.add(credential);
      await eventually("the stream ended", async () => {
        await stream.next(50);
        return stream.ended();
      });
      await stream.close();
    },
  );

  // Finding 9: no sweep runs in either case below (an hour apart); the stream ends anyway.
  it(
    "closes at the grant's deadline itself, with no sweep to wait for",
    { timeout: 20_000 },
    async () => {
      // Minted 12 hours less 2 seconds ago: its grant ends 2 seconds from now, on the real clock.
      const minted = Date.now() - 12 * 60 * 60 * 1000 + 2_000;
      const on = await world({ clock: () => minted, embedRecheckSweep: "1 hour" });
      const { grant } = await grantFor(on, "alice");
      const stream = await openStream(on, grant);
      expect(stream.status).toBe(200);
      await stream.next(500);
      expect(stream.ended()).toBe(false);
      await eventually("the stream ended", async () => {
        await stream.next(50);
        return stream.ended();
      });
      await stream.close();
    },
  );

  // Round 3, finding 6: the session's own pointer (its removal publishes one) rechecks at once.
  it(
    "closes on its session's pointer, with no sweep to wait for",
    { timeout: 20_000 },
    async () => {
      const revoked = new Set<string>();
      const on = await world({ revokedCredentials: revoked, embedRecheckSweep: "1 hour" });
      const { grant } = await grantFor(on, "alice");
      const stream = await openStream(on, grant);
      expect(stream.status).toBe(200);
      // Past any pass the opening runs: from here only an event can recheck the stream.
      await stream.next(1_500);
      revoked.add("session:alice");
      await stream.next(1_500);
      expect(stream.ended()).toBe(false);
      await on.notify({ type: "session", sessionId: sharedA.session, projectId: sharedA.project });
      await eventually("the stream ended", async () => {
        await stream.next(50);
        return stream.ended();
      });
      await stream.close();
    },
  );

  it(
    "closes on the sign-in removal a sign-out publishes, with no sweep to wait for",
    { timeout: 20_000 },
    async () => {
      const revoked = new Set<string>();
      const on = await world({ revokedCredentials: revoked, embedRecheckSweep: "1 hour" });
      const { grant } = await grantFor(on, "alice");
      const stream = await openStream(on, grant);
      expect(stream.status).toBe(200);
      revoked.add("session:alice");
      await on.notify({ type: "user", userId: "alice", facet: "sign-ins" });
      await eventually("the stream ended", async () => {
        await stream.next(50);
        return stream.ended();
      });
      await stream.close();
    },
  );
});

const eventually = async (what: string, holds: () => Promise<boolean>) => {
  const deadline = Date.now() + 5_000;
  while (!(await holds())) {
    if (Date.now() > deadline) throw new Error(`never observed: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
};
