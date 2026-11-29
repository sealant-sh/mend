import type { ConversationEvent } from "@mend/api-contracts/conversation-events";
import { CONVERSATION_FEED_REPLAY, type ConversationLiveEvent } from "@mend/sessions";
import { Effect } from "effect";
import { afterEach, describe, expect, it } from "vitest";

import { createTenancyApi, type TenancyApi } from "../../test/support/tenancy-api.ts";
import { ids } from "../../test/support/tenancy-harness.ts";

/**
 * `GET /api/sessions/:id/stream` through the real route, over the harness's tenancy world: who
 * may watch a conversation, and how a client that reconnects carries on.
 */
let api: TenancyApi | null = null;
afterEach(async () => {
  await api?.dispose();
  api = null;
});

const sharedA = ids("shared-a");
const privateAlice = ids("private-alice");

const delta = (offset: number, text: string): ConversationLiveEvent => ({
  type: "item.delta",
  processId: sharedA.process,
  providerTurnId: "turn-1",
  providerItemId: "item-1",
  offset,
  delta: text,
});

const frame = (event: ConversationEvent) => `data: ${JSON.stringify(event)}`;

/** A frame that is coming: it returns the moment the frame arrives. */
const arrives = (stream: { readonly next: (timeoutMs?: number) => Promise<string | null> }) =>
  stream.next(5_000);

describe("the conversation stream", () => {
  it("opens with a resync, then hands over each event as its process publishes it", async () => {
    api = await createTenancyApi();
    const feed = await api.conversationFeed(sharedA.session);
    const alice = await api.conversation("alice", sharedA.session);
    expect(alice.status).toBe(200);
    expect(await arrives(alice)).toBe(frame({ type: "resync", reason: "subscribed" }));
    await Effect.runPromise(feed.publish(delta(0, "Hel")));
    await Effect.runPromise(feed.publish(delta(3, "lo")));
    expect(await arrives(alice)).toBe(frame(delta(0, "Hel")));
    expect(await arrives(alice)).toBe(frame(delta(3, "lo")));
    const [opening, first, second] = alice.ids;
    expect(opening).toMatch(/-0$/);
    expect(first).toBe(opening?.replace(/-0$/, "-1"));
    expect(second).toBe(opening?.replace(/-0$/, "-2"));
    await alice.close();
  });

  it("replays what a reconnect missed from Last-Event-ID, each event once", async () => {
    api = await createTenancyApi();
    const feed = await api.conversationFeed(sharedA.session);
    const first = await api.conversation("alice", sharedA.session);
    await arrives(first);
    await Effect.runPromise(feed.publish(delta(0, "a")));
    expect(await arrives(first)).toBe(frame(delta(0, "a")));
    const seen = first.ids.at(-1);
    await first.close();
    // Missed while the client was away.
    await Effect.runPromise(feed.publish(delta(1, "b")));
    await Effect.runPromise(feed.publish(delta(2, "c")));

    const again = await api.conversation("alice", sharedA.session, {
      headers: { "last-event-id": seen ?? "" },
    });
    expect(await arrives(again)).toBe(frame(delta(1, "b")));
    expect(await arrives(again)).toBe(frame(delta(2, "c")));
    await Effect.runPromise(feed.publish(delta(3, "d")));
    expect(await arrives(again)).toBe(frame(delta(3, "d")));
    expect(await again.next(100)).toBeNull();
    await again.close();
  });

  it("says resync when the cursor is older than the server keeps, or not one of its cursors", async () => {
    api = await createTenancyApi();
    const feed = await api.conversationFeed(sharedA.session);
    const first = await api.conversation("alice", sharedA.session);
    await arrives(first);
    await Effect.runPromise(feed.publish(delta(0, "x")));
    await arrives(first);
    const old = first.ids.at(-1) ?? "";
    await first.close();
    for (let i = 1; i <= CONVERSATION_FEED_REPLAY + 1; i += 1)
      await Effect.runPromise(feed.publish(delta(i, "x")));

    const late = await api.conversation("alice", sharedA.session, { query: `after=${old}` });
    expect(await arrives(late)).toBe(frame({ type: "resync", reason: "expired" }));
    // The resync stands where the feed is now: the next event follows it.
    expect(late.ids.at(-1)).toBe(old.replace(/-1$/, `-${CONVERSATION_FEED_REPLAY + 2}`));
    await late.close();

    const stranger = await api.conversation("alice", sharedA.session, {
      headers: { "last-event-id": "from-another-server-3" },
    });
    expect(await arrives(stranger)).toBe(frame({ type: "resync", reason: "expired" }));
    await stranger.close();
  });

  it("shows nothing of a conversation to someone who cannot see its session", async () => {
    api = await createTenancyApi();
    const feed = await api.conversationFeed(privateAlice.session);
    await Effect.runPromise(feed.publish(delta(0, "secret")));
    // Another organization, a member kept out of a private project, and nobody signed in.
    expect((await api.conversation("bob", sharedA.session)).status).toBe(404);
    expect((await api.conversation("carol", privateAlice.session)).status).toBe(404);
    expect((await api.conversation(null, sharedA.session)).status).toBe(401);
    // A session that does not exist reads the same as one the caller cannot see.
    expect((await api.conversation("alice", "session-nowhere")).status).toBe(404);
    // Carol, who can see the shared project, watches its session.
    const carol = await api.conversation("carol", sharedA.session);
    expect(carol.status).toBe(200);
    await carol.close();
  });
});
