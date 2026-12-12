import type { MendPointer } from "@mend/db";
import { makeEventBus } from "@mend/db";
import { TestClock } from "@mend/test-ci/effect-vitest";
import { Deferred, Effect, Exit, PubSub, Queue, Scope, Stream } from "effect";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createTenancyApi, type TenancyApi } from "../../test/support/tenancy-api.ts";
import { ids, phoneBearerOf } from "../../test/support/tenancy-harness.ts";
import { admits, audienceOf, type EventView } from "./events.ts";

const event = (value: MendPointer) => ({ value, payload: JSON.stringify(value) });

describe("the event bus", () => {
  it("keeps delivering to other subscribers after one stream ends", async () => {
    const received = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const source = yield* Queue.unbounded<string>();
          const bus = yield* makeEventBus(Effect.succeed(Stream.fromQueue(source)));

          const leaving = yield* Scope.make();
          const staying = yield* Scope.make();
          yield* bus.subscribe.pipe(Scope.provide(leaving));
          const subscription = yield* bus.subscribe.pipe(Scope.provide(staying));
          yield* Scope.close(leaving, Exit.void);

          const project = event({ type: "project", projectId: "project-1" });
          yield* Queue.offer(source, project.payload);
          yield* Queue.offer(source, "not an event");
          const session = event({
            type: "session",
            sessionId: "session-1",
            projectId: "project-1",
          });
          yield* Queue.offer(source, session.payload);

          const first = yield* PubSub.take(subscription);
          const second = yield* PubSub.take(subscription);
          yield* Scope.close(staying, Exit.void);
          return [first, second];
        }),
      ),
    );
    expect(
      received.map((signal) => (signal.kind === "event" ? signal.event.type : "resync")),
    ).toEqual(["project", "session"]);
  });

  it("tells subscribers to re-read when the listen connection ends, and once it listens again", async () => {
    const project = event({ type: "project", projectId: "project-1" });
    const session = event({ type: "session", sessionId: "session-1", projectId: "project-1" });
    const heard = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const go = yield* Deferred.make<void>();
          const lost = yield* Deferred.make<void>();
          const source = yield* Queue.unbounded<string>();
          let opens = 0;
          const open = Effect.suspend(() => {
            opens += 1;
            if (opens === 1) {
              return Effect.succeed(
                Stream.fromEffect(Effect.as(Deferred.await(go), project.payload)).pipe(
                  Stream.concat(
                    Stream.fromEffect(Deferred.await(lost)).pipe(
                      Stream.flatMap(() => Stream.fail("connection lost")),
                    ),
                  ),
                ),
              );
            }
            return opens < 4
              ? Effect.fail("connection refused")
              : Effect.succeed(Stream.fromQueue(source));
          });
          const bus = yield* makeEventBus(open);
          const subscription = yield* bus.subscribe;
          yield* Deferred.succeed(go, undefined);
          const signals = [yield* PubSub.take(subscription)];
          yield* Deferred.succeed(lost, undefined);
          signals.push(yield* PubSub.take(subscription));
          for (const wait of ["1 second", "2 seconds", "4 seconds"] as const) {
            yield* TestClock.adjust(wait);
          }
          signals.push(yield* PubSub.take(subscription));
          yield* Queue.offer(source, session.payload);
          signals.push(yield* PubSub.take(subscription));
          return { signals, opens };
        }),
      ).pipe(Effect.provide(TestClock.layer()), Effect.timeout("3 seconds")),
    );
    expect(heard.opens).toBe(4);
    expect(
      heard.signals.map((signal) => (signal.kind === "event" ? signal.event.type : signal.reason)),
    ).toEqual(["project", "listen-lost", "listen-resumed", "session"]);
    expect(heard.signals.map((signal) => signal.seq)).toEqual([1, 2, 3, 4]);
  });

  it("numbers its signals, so a subscriber too slow to take them sees what it lost", async () => {
    const first = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const source = yield* Queue.unbounded<string>();
          const bus = yield* makeEventBus(Effect.succeed(Stream.fromQueue(source)));
          const slow = yield* bus.subscribe;
          const payload = event({ type: "project", projectId: "project-1" }).payload;
          // More than the sliding buffer holds, none of them taken.
          for (let i = 0; i < 1_100; i += 1) yield* Queue.offer(source, payload);
          while ((yield* Queue.size(source)) > 0) yield* Effect.yieldNow;
          yield* Effect.yieldNow;
          return yield* PubSub.take(slow);
        }),
      ),
    );
    expect(first.seq).toBeGreaterThan(1);
  });
});

describe("what one stream may deliver (docs/adr/0003)", () => {
  const carol: EventView = {
    userId: "carol",
    organizationId: "org-a",
    projectIds: new Set(["project-shared-a", "project-private-carol"]),
    operator: false,
  };

  it("project-scoped events follow project visibility", () => {
    for (const type of ["session", "session-process", "agent-conversation"] as const) {
      expect(
        admits(carol, audienceOf({ type, sessionId: "s", projectId: "project-shared-a" })),
      ).toBe(true);
      expect(
        admits(carol, audienceOf({ type, sessionId: "s", projectId: "project-private-alice" })),
      ).toBe(false);
    }
    expect(
      admits(
        carol,
        audienceOf({
          type: "review-comment",
          commentId: "c",
          changeId: "ch",
          worktreeId: "w",
          projectId: "project-shared-b",
        }),
      ),
    ).toBe(false);
  });

  it("a session's screen, Executor calls and waiting line, and a project's ready workspaces, follow project visibility", () => {
    for (const type of ["screen", "executor-call", "conversation-wait"] as const) {
      expect(
        admits(carol, audienceOf({ type, sessionId: "s", projectId: "project-shared-a" })),
      ).toBe(true);
      expect(
        admits(carol, audienceOf({ type, sessionId: "s", projectId: "project-private-alice" })),
      ).toBe(false);
    }
    expect(
      admits(carol, audienceOf({ type: "hot-workspaces", projectId: "project-private-carol" })),
    ).toBe(true);
    expect(
      admits(carol, audienceOf({ type: "hot-workspaces", projectId: "project-private-alice" })),
    ).toBe(false);
  });

  it("a clone and the sessions queued behind it reach only their owner; a Boat key's check its organization", () => {
    for (const userId of ["carol", "alice"]) {
      const own = userId === "carol";
      expect(admits(carol, audienceOf({ type: "adoption", adoptionId: "a", userId }))).toBe(own);
      expect(
        admits(carol, audienceOf({ type: "queued-session", queuedSessionId: "q", userId })),
      ).toBe(own);
    }
    expect(admits(carol, audienceOf({ type: "boat-key", organizationId: "org-a" }))).toBe(true);
    expect(admits(carol, audienceOf({ type: "boat-key", organizationId: "org-b" }))).toBe(false);
    // An account in no organization yet is not told of one's key.
    expect(
      admits(
        { ...carol, organizationId: null },
        audienceOf({ type: "boat-key", organizationId: "org-a" }),
      ),
    ).toBe(false);
  });

  it("organization events reach members, user events their user, queue events the operator", () => {
    expect(admits(carol, audienceOf({ type: "organization", organizationId: "org-a" }))).toBe(true);
    expect(admits(carol, audienceOf({ type: "organization", organizationId: "org-b" }))).toBe(
      false,
    );
    expect(admits(carol, audienceOf({ type: "user", userId: "carol", facet: "devices" }))).toBe(
      true,
    );
    expect(admits(carol, audienceOf({ type: "user", userId: "alice", facet: "devices" }))).toBe(
      false,
    );
    expect(admits(carol, audienceOf({ type: "issue", issueId: "i" }))).toBe(false);
    expect(admits({ ...carol, operator: true }, audienceOf({ type: "issue", issueId: "i" }))).toBe(
      true,
    );
  });
});

describe("GET /api/events over the two-organization world", () => {
  let api: TenancyApi;
  beforeAll(async () => {
    api = await createTenancyApi();
  });
  afterAll(async () => {
    await api.dispose();
  });

  const sharedA = ids("shared-a");
  const privateAlice = ids("private-alice");

  it("delivers both organizations to a paired device and withholds private projects", async () => {
    const device = await api.events(null, {
      headers: {
        authorization: `Bearer ${phoneBearerOf("erin")}`,
        "x-mend-project-scope": "account",
      },
    });
    const sharedB = ids("shared-b");
    for (const row of [sharedA, sharedB]) {
      await api.notify({ type: "session", sessionId: row.session, projectId: row.project });
      expect(await device.next()).toContain(row.session);
    }
    await api.notify({
      type: "session",
      sessionId: privateAlice.session,
      projectId: privateAlice.project,
    });
    expect(await device.next()).toBeNull();
    await device.close();
  });

  it("delivers a teammate's shared-project events and withholds everything else", async () => {
    const carol = await api.events("carol");
    const bob = await api.events("bob");
    await api.notify({ type: "session", sessionId: sharedA.session, projectId: sharedA.project });
    await api.notify({
      type: "session",
      sessionId: privateAlice.session,
      projectId: privateAlice.project,
    });
    expect(await carol.next()).toContain(sharedA.session);
    expect(await carol.next()).toBeNull();
    expect(await bob.next()).toBeNull();
    await carol.close();
    await bob.close();
  });

  it("an account in no organization receives nothing, not even another member's events", async () => {
    const dave = await api.events("dave");
    await api.notify({ type: "session", sessionId: sharedA.session, projectId: sharedA.project });
    await api.notify({ type: "organization", organizationId: "org-A" });
    expect(await dave.next()).toBeNull();
    await dave.close();
  });

  it("a project made private stops reaching the member who can no longer see it", async () => {
    const carol = await api.events("carol");
    api.world.setVisibility("shared-a", "private");
    await api.notify({ type: "project", projectId: sharedA.project });
    expect(await carol.next()).toContain(sharedA.project);
    await api.notify({ type: "session", sessionId: sharedA.session, projectId: sharedA.project });
    expect(await carol.next()).toBeNull();
    api.world.setVisibility("shared-a", "shared");
    await carol.close();
  });

  it("a project event for another organization neither reaches nor refreshes a stream", async () => {
    const carol = await api.events("carol");
    api.world.calls.splice(0, api.world.calls.length);
    await api.notify({ type: "project", projectId: ids("shared-b").project });
    expect(await carol.next()).toBeNull();
    expect(api.world.calls).toEqual([]);
    await carol.close();
  });

  it("a Boat key's check reaches its organization's members, and refreshes no stream", async () => {
    const carol = await api.events("carol");
    const dave = await api.events("dave");
    api.world.calls.splice(0, api.world.calls.length);
    await api.notify({ type: "boat-key", organizationId: "org-B" });
    await api.notify({ type: "boat-key", organizationId: "org-A" });
    expect(await carol.next()).toContain('"boat-key"');
    expect(await carol.next()).toBeNull();
    expect(await dave.next()).toBeNull();
    // Unlike `organization`, it never moves who sees what, so no stream reads its view again.
    expect(api.world.calls).toEqual([]);
    await carol.close();
    await dave.close();
  });
});
