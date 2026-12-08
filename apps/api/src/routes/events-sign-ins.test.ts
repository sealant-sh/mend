import { afterEach, describe, expect, it } from "vitest";

import { createTenancyApi, type TenancyApi } from "../../test/support/tenancy-api.ts";
import { ids, otherSignInOf } from "../../test/support/tenancy-harness.ts";

/**
 * A sign-in removal (SLNT-1644): signing out, a password change, revoking a sign-in. Every stream
 * of the account checks its own sign-in at once, an embed grant's among them (docs/adr/0031), and
 * only those whose sign-in is gone end. No sweep runs here (an hour apart): what ends, ends on the
 * event. Alice's own browser holds `session:alice`; her second browser holds another sign-in.
 */
const sharedA = ids("shared-a");
const FRAME = "http://127.0.0.1:38886";
const CALLER = "session:alice";
const SECOND_BROWSER = otherSignInOf("alice");
const SECOND = `session:${SECOND_BROWSER}`;

/** What the second browser's page hears when its sign-in ended: never `access`. */
const SIGNED_OUT = `data: ${JSON.stringify({ type: "user", userId: "alice", facet: "sign-ins" })}`;

let api: TenancyApi | null = null;
afterEach(async () => {
  await api?.dispose();
  api = null;
});

type Stream = Awaited<ReturnType<TenancyApi["events"]>>;

const bearer = (token: string) => ({ headers: { authorization: `Bearer ${token}` } });

/** An embed grant minted by `token`'s sign-in, traded once, and its open event stream. */
const embedStream = async (on: TenancyApi, token: string) => {
  const minted = await on.request(
    null,
    "POST",
    `/api/sessions/${sharedA.session}/embed-links`,
    { frameOrigin: FRAME, client: "bb" },
    { authorization: `Bearer ${token}` },
  );
  expect(minted.status).toBe(200);
  const link: { readonly url: string } = await minted.json();
  const url = new URL(link.url);
  const traded = await on.request(null, "POST", "/api/embed-links/redeem", {
    embedId: url.pathname.slice("/embed/".length),
    link: url.hash.slice(1),
  });
  expect(traded.status).toBe(200);
  const { grant }: { readonly grant: string } = await traded.json();
  const stream = await on.events(null, bearer(grant));
  expect(stream.status).toBe(200);
  return stream;
};

/** Alice's two browsers, each with its page's stream and a frame it minted, all open. */
const twoBrowsers = async () => {
  const revoked = new Set<string>();
  api = await createTenancyApi({}, { revokedCredentials: revoked, embedRecheckSweep: "1 hour" });
  const on = api;
  const caller = await on.events("alice");
  const second = await on.events(null, bearer(SECOND_BROWSER));
  expect([caller.status, second.status]).toEqual([200, 200]);
  const callerFrame = await embedStream(on, "alice");
  const secondFrame = await embedStream(on, SECOND_BROWSER);
  // Past any pass the openings ran: from here only an event can recheck a frame.
  await quietFor([caller, second, callerFrame, secondFrame], 1_500);
  return { on, revoked, caller, second, callerFrame, secondFrame };
};

/** The frames each stream sends over `ms`, heartbeats left out. */
const quietFor = (streams: ReadonlyArray<Stream>, ms: number) =>
  Promise.all(
    streams.map(async (stream) => {
      const heard: Array<string> = [];
      const until = Date.now() + ms;
      while (Date.now() < until && !stream.ended()) {
        const frame = await stream.next(Math.max(1, until - Date.now()));
        if (frame !== null && !frame.startsWith(":")) heard.push(frame);
      }
      return heard;
    }),
  );

/** The frames a stream sends until the server ends it, within five seconds. */
const untilEnded = async (stream: Stream) => {
  const heard: Array<string> = [];
  const deadline = Date.now() + 5_000;
  while (!stream.ended()) {
    if (Date.now() > deadline) {
      throw new Error(`the stream never ended; it said ${JSON.stringify(heard)}`);
    }
    const frame = await stream.next(50);
    if (frame !== null && !frame.startsWith(":")) heard.push(frame);
  }
  return heard;
};

describe("a sign-in removal", () => {
  // Revoking the other sign-ins (`revoke-other-sessions`), or one other (`revoke-session`).
  it(
    "ends the other sign-in's page and frame at once, and leaves the caller's as they were",
    { timeout: 20_000 },
    async () => {
      const { on, revoked, caller, second, callerFrame, secondFrame } = await twoBrowsers();
      revoked.add(SECOND);
      await on.notify({ type: "user", userId: "alice", facet: "sign-ins" });

      expect(await untilEnded(second)).toEqual([SIGNED_OUT]);
      expect(await untilEnded(secondFrame)).toEqual([]);
      expect(await quietFor([caller, callerFrame], 1_000)).toEqual([[], []]);
      expect([caller.ended(), callerFrame.ended()]).toEqual([false, false]);
      // Still live, and nothing it was not sent reads as a gap: the next pointer comes alone.
      const pointer = {
        type: "session",
        sessionId: sharedA.session,
        projectId: sharedA.project,
      } as const;
      await on.notify(pointer);
      expect(await caller.next(1_000)).toBe(`data: ${JSON.stringify(pointer)}`);
    },
  );

  // Better Auth's password change that signs the others out replaces the caller's sign-in too.
  it(
    "after a password change, ends the caller's page without a word, so it opens again on its new sign-in",
    { timeout: 20_000 },
    async () => {
      const { on, revoked, caller, second, callerFrame, secondFrame } = await twoBrowsers();
      revoked.add(CALLER);
      revoked.add(SECOND);
      await on.notify({ type: "user", userId: "alice", facet: "sign-ins", renewed: CALLER });

      expect(await untilEnded(caller)).toEqual([]);
      expect(await untilEnded(second)).toEqual([SIGNED_OUT]);
      expect(await untilEnded(secondFrame)).toEqual([]);
      // A frame stands only while the sign-in that minted it does (docs/adr/0031, §4).
      expect(await untilEnded(callerFrame)).toEqual([]);
      const reopened = await on.events(null, bearer(otherSignInOf("alice", "renewed")));
      expect(reopened.status).toBe(200);
      await reopened.close();
    },
  );

  // A password change that keeps the others (`revokeOtherSessions` unset) ends no sign-in.
  it("ends nothing when every sign-in still stands", { timeout: 20_000 }, async () => {
    const { on, caller, second, callerFrame, secondFrame } = await twoBrowsers();
    await on.notify({ type: "user", userId: "alice", facet: "sign-ins", renewed: CALLER });
    expect(await quietFor([caller, second, callerFrame, secondFrame], 1_000)).toEqual([
      [],
      [],
      [],
      [],
    ]);
    expect([caller, second, callerFrame, secondFrame].map((stream) => stream.ended())).toEqual([
      false,
      false,
      false,
      false,
    ]);
  });

  it(
    "ends the caller's own page and frame when it signs out, and no other browser's",
    { timeout: 20_000 },
    async () => {
      const { on, revoked, caller, second, callerFrame, secondFrame } = await twoBrowsers();
      revoked.add(CALLER);
      await on.notify({ type: "user", userId: "alice", facet: "sign-ins" });

      expect(await untilEnded(caller)).toEqual([SIGNED_OUT]);
      expect(await untilEnded(callerFrame)).toEqual([]);
      expect(await quietFor([second, secondFrame], 1_000)).toEqual([[], []]);
      expect([second.ended(), secondFrame.ended()]).toEqual([false, false]);
    },
  );

  it("is never heard by another account's stream", { timeout: 20_000 }, async () => {
    const revoked = new Set<string>();
    api = await createTenancyApi({}, { revokedCredentials: revoked, embedRecheckSweep: "1 hour" });
    const carol = await api.events("carol");
    revoked.add(CALLER);
    await api.notify({ type: "user", userId: "alice", facet: "sign-ins" });
    expect(await quietFor([carol], 500)).toEqual([[]]);
    expect(carol.ended()).toBe(false);
  });
});
