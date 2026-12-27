import { ProjectRepositories } from "@mend/db";
import { StoreRepositories } from "@mend/store";
import { describe, expect, it } from "@mend/test-ci/effect-vitest";
import { Cause, Deferred, Effect, Exit, Fiber, Layer } from "effect";

import { removeAdoptedCloneUnlessRecorded } from "./adopted-clone.ts";

const CLONE = "/store/p-adopted";

/** A store that records each removal, and repositories whose rows claim the paths in `claimed`. */
const world = (claimed: ReadonlySet<string>) => {
  const removed: Array<string> = [];
  const layer = Layer.mergeAll(
    Layer.mock(ProjectRepositories)({
      storeClaimed: (storePath) => Effect.succeed(claimed.has(storePath)),
    }),
    Layer.mock(StoreRepositories)({
      removeProjectStore: (storePath) =>
        Effect.sync(() => {
          removed.push(storePath);
          return { leftover: null };
        }),
    }),
  );
  return { removed, layer };
};

describe("an adopted clone whose project was not recorded", () => {
  it.effect("is removed when the create fails or dies", () =>
    Effect.gen(function* () {
      for (const failing of [Effect.fail("name taken"), Effect.die(new Error("db down"))]) {
        const { removed, layer } = world(new Set());
        const exit = yield* failing.pipe(
          removeAdoptedCloneUnlessRecorded(CLONE),
          Effect.provide(layer),
          Effect.exit,
        );
        expect(Exit.isFailure(exit)).toBe(true);
        expect(removed).toEqual([CLONE]);
      }
    }),
  );

  it.effect("is removed when the create is interrupted, and the interruption stands", () =>
    Effect.gen(function* () {
      const { removed, layer } = world(new Set());
      const started = yield* Deferred.make<void>();
      const fiber = yield* Deferred.succeed(started, undefined).pipe(
        Effect.andThen(Effect.never),
        removeAdoptedCloneUnlessRecorded(CLONE),
        Effect.provide(layer),
        Effect.forkChild,
      );
      yield* Deferred.await(started);
      yield* Fiber.interrupt(fiber);
      const exit = yield* Fiber.await(fiber);
      expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true);
      expect(removed).toEqual([CLONE]);
    }),
  );

  it.effect("is kept when a row already claims it, as after a failure past the insert", () =>
    Effect.gen(function* () {
      const { removed, layer } = world(new Set([CLONE]));
      const exit = yield* Effect.fail("notification failed").pipe(
        removeAdoptedCloneUnlessRecorded(CLONE),
        Effect.provide(layer),
        Effect.exit,
      );
      expect(Exit.isFailure(exit)).toBe(true);
      expect(removed).toEqual([]);
    }),
  );

  it.effect("is kept when a create succeeds", () =>
    Effect.gen(function* () {
      const { removed, layer } = world(new Set());
      const created = yield* Effect.succeed("project").pipe(
        removeAdoptedCloneUnlessRecorded(CLONE),
        Effect.provide(layer),
      );
      expect(created).toBe("project");
      expect(removed).toEqual([]);
    }),
  );
});
