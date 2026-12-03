import type { ConversationEvent } from "@mend/api-contracts/conversation-events";
import { SessionNotFoundError } from "@mend/db";
import type { SessionId } from "@mend/domain";
import type { ConversationLiveEvent } from "@mend/sessions";
import { it, TestClock } from "@mend/test-ci/effect-vitest";
import { Clock, Effect } from "effect";
import { SqlError } from "effect/sql";
import { describe, expect } from "vitest";

import { createTenancyApi, type TenancyApi } from "../../test/support/tenancy-api.ts";
import { ids } from "../../test/support/tenancy-harness.ts";

/**
 * `GET /api/sessions/:id/stream` while storage does not answer the check of who may watch: no
 * refusal, so no 404. A 404 tells a client the stream is not theirs, and the t3 gateway stops
 * following a session it is told that about until the session goes quiet and live again.
 */
const sharedA = ids("shared-a");

/** What a storage blip looks like to the access check: the repo's SQL error, as a defect. */
const storageAway = Effect.die(
  new SqlError.SqlError({
    reason: new SqlError.ConnectionError({
      cause: new Error("connection terminated unexpectedly"),
      message: "connection terminated unexpectedly",
    }),
  }),
);

/** A world whose sessions read fails on storage while `storage.down` holds. */
const worldWithStorage = (clock?: Clock.Clock) => {
  const storage = { down: false };
  let api: TenancyApi | null = null;
  const created = Effect.acquireRelease(
    Effect.promise(async () => {
      api = await createTenancyApi(
        {},
        {
          ...(clock === undefined ? {} : { effectClock: clock }),
          implement: {
            sessions: {
              byId: (id: SessionId) =>
                Effect.suspend(() => {
                  if (storage.down) return storageAway;
                  const row = api?.world.sessions.get(id);
                  return row === undefined
                    ? Effect.fail(new SessionNotFoundError({ sessionId: id }))
                    : Effect.succeed(row);
                }),
            },
          },
        },
      );
      return api;
    }),
    (fixture) => Effect.promise(() => fixture.dispose()),
  );
  return { storage, created };
};

const delta: ConversationLiveEvent = {
  type: "item.delta",
  processId: sharedA.process,
  providerTurnId: "turn-1",
  providerItemId: "item-1",
  offset: 0,
  delta: "still here",
};

const frame = (event: ConversationEvent) => `data: ${JSON.stringify(event)}`;

describe("the conversation stream while storage is away", () => {
  it.live("answers 500 when the access check cannot read, and 404 only for what is missing", () =>
    Effect.gen(function* () {
      const { storage, created } = worldWithStorage();
      const api = yield* created;
      const missing = yield* Effect.promise(() => api.conversation("alice", "no-such-session"));
      expect(missing.status).toBe(404);

      storage.down = true;
      const blip = yield* Effect.promise(() => api.conversation("alice", sharedA.session));
      expect(blip.status).toBe(500);
      yield* Effect.promise(() => blip.close());

      storage.down = false;
      const back = yield* Effect.promise(() => api.conversation("alice", sharedA.session));
      expect(back.status).toBe(200);
      yield* Effect.promise(() => back.close());
    }).pipe(Effect.scoped),
  );

  it.effect("keeps a stream open through a keepalive check storage did not answer", () =>
    Effect.gen(function* () {
      const clock = yield* Clock.clockWith(Effect.succeed);
      const { storage, created } = worldWithStorage(clock);
      const api = yield* created;
      const feed = yield* Effect.promise(() => api.conversationFeed(sharedA.session));
      const alice = yield* Effect.promise(() => api.conversation("alice", sharedA.session));
      expect(alice.status).toBe(200);
      expect(yield* Effect.promise(() => alice.next(5_000))).toBe(
        frame({ type: "resync", reason: "subscribed" }),
      );

      storage.down = true;
      yield* TestClock.adjust("20 seconds");
      // The tick still says the stream is there; the check is asked again on the next one.
      expect(yield* Effect.promise(() => alice.next(5_000))).toBe(": keepalive");

      storage.down = false;
      yield* feed.publish(delta);
      expect(yield* Effect.promise(() => alice.next(5_000))).toBe(frame(delta));
      yield* Effect.promise(() => alice.close());
    }).pipe(Effect.scoped),
  );
});
