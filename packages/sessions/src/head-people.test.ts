import { Effect, Logger } from "effect";
import { describe, expect, it } from "vitest";

import { makeHeadPeopleCheck } from "./head-people.ts";

/**
 * The check a launch of a worktree with no layout makes under `MEND_HARNESS_LAYOUT=person`
 * (review of mend#582, finding 6): a worktree that falls back to shared reads its head's manifest
 * and the dir packs under `harness/people/` once per head, not once per launch.
 */
/** A store that counts reads of a manifest and two dir packs. */
const storeOf = (people: boolean) => {
  const reads = { db: 0, blobs: 0 };
  let head = { key: "manifests/1", n: 1 };
  const check = makeHeadPeopleCheck({
    head: (_worktreeId: string) => Effect.sync(() => (reads.db++, head)),
    holdsPeople: () =>
      Effect.sync(() => {
        reads.blobs += 3;
        return people;
      }),
  });
  return {
    reads,
    check,
    advance: () => (head = { key: `manifests/${head.n + 1}`, n: head.n + 1 }),
  };
};

describe("whether a worktree's head holds people", () => {
  it("reads a fallback worktree's head once, then no blob at all at that head", async () => {
    const store = storeOf(false);
    for (let launch = 0; launch < 5; launch++) {
      expect(await Effect.runPromise(store.check("wt-1"))).toBe(false);
    }
    expect(store.reads).toEqual({ db: 5, blobs: 3 });
    // A new capture is read again.
    store.advance();
    expect(await Effect.runPromise(store.check("wt-1"))).toBe(false);
    expect(store.reads).toEqual({ db: 6, blobs: 6 });
  });

  it("never remembers a yes", async () => {
    const store = storeOf(true);
    expect(await Effect.runPromise(store.check("wt-1"))).toBe(true);
    expect(await Effect.runPromise(store.check("wt-1"))).toBe(true);
    expect(store.reads.blobs).toBe(6);
  });

  it("reads nothing at capture 0, and an unreadable head is a no it does not keep", async () => {
    let reads = 0;
    const base = makeHeadPeopleCheck({
      head: (_worktreeId: string) => Effect.succeed({ key: "m/0", n: 0 }),
      holdsPeople: () => Effect.sync(() => (reads++, true)),
    });
    expect(await Effect.runPromise(base("wt-1"))).toBe(false);
    expect(reads).toBe(0);
    const failing = makeHeadPeopleCheck({
      head: (_worktreeId: string) => Effect.succeed({ key: "m/1", n: 1 }),
      holdsPeople: () => Effect.sync(() => reads++).pipe(Effect.andThen(Effect.fail("503"))),
    });
    expect(await Effect.runPromise(failing("wt-1"))).toBe(false);
    expect(await Effect.runPromise(failing("wt-1"))).toBe(false);
    expect(reads).toBe(2);
  });

  it("says a defect while reading, and answers the same no it does not keep", async () => {
    let reads = 0;
    const logs: Array<{ level: string; message: string }> = [];
    const captureLogs = Logger.layer([
      Logger.make(({ logLevel, message }) => {
        logs.push({
          level: logLevel,
          message: Array.isArray(message) ? message.join(" ") : String(message),
        });
      }),
    ]);
    const broken = makeHeadPeopleCheck({
      head: (_worktreeId: string) => Effect.succeed({ key: "m/1", n: 1 }),
      holdsPeople: () =>
        Effect.sync(() => {
          reads++;
          throw new Error("manifest parser bug");
        }),
    });
    const look = broken("wt-1").pipe(Effect.provide(captureLogs));
    expect(await Effect.runPromise(look)).toBe(false);
    expect(await Effect.runPromise(look)).toBe(false);
    expect(reads).toBe(2);
    expect(logs).toEqual([
      { level: "Warn", message: "session engine: whether a head holds people could not be read" },
      { level: "Warn", message: "session engine: whether a head holds people could not be read" },
    ]);
  });
});
