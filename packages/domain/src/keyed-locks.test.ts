import { describe, expect, it } from "@mend/test-ci/effect-vitest";
import { Deferred, Effect, Exit, Fiber, Ref, Scope } from "effect";
import { TestClock } from "effect/testing";

import { KEYED_LOCK_IDLE, makeKeyedLocks } from "./keyed-locks.ts";

/** Lets every forked fiber run as far as it can before the test looks. */
const settle = Effect.yieldNow.pipe(Effect.repeat({ times: 20 }));

describe("keyed locks", () => {
  it.effect("run work on one key one at a time, and work on another key beside it", () =>
    Effect.gen(function* () {
      const locks = yield* makeKeyedLocks<string>();
      const running = yield* Ref.make<ReadonlyArray<string>>([]);
      const release = yield* Deferred.make<void>();
      const holding = (name: string) =>
        Ref.update(running, (names) => [...names, name]).pipe(
          Effect.andThen(Deferred.await(release)),
        );

      const first = yield* Effect.forkChild(locks.withLock("worktree-a")(holding("a1")));
      const second = yield* Effect.forkChild(locks.withLock("worktree-a")(holding("a2")));
      const other = yield* Effect.forkChild(locks.withLock("worktree-b")(holding("b1")));
      yield* settle;
      expect(yield* Ref.get(running)).toEqual(["a1", "b1"]);

      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(first);
      yield* Fiber.join(second);
      yield* Fiber.join(other);
      expect(yield* Ref.get(running)).toEqual(["a1", "b1", "a2"]);
    }),
  );

  it.effect("make a key's permit again after it sat idle past the idle time", () =>
    Effect.gen(function* () {
      const locks = yield* makeKeyedLocks<string>();
      yield* locks.withLock("screen-1")(Effect.void);
      yield* TestClock.adjust(KEYED_LOCK_IDLE);
      yield* TestClock.adjust("1 second");
      const again = yield* Effect.forkChild(locks.withLock("screen-1")(Effect.succeed("ran")));
      yield* settle;
      expect(yield* Fiber.join(again)).toBe("ran");
    }),
  );

  it.effect("hold a key until the holder's scope closes", () =>
    Effect.gen(function* () {
      const locks = yield* makeKeyedLocks<string>();
      const held = yield* Scope.make();
      yield* locks.hold("screen-1").pipe(Effect.provideService(Scope.Scope, held));

      const waiting = yield* Effect.forkChild(locks.withLock("screen-1")(Effect.succeed("ran")));
      yield* settle;
      expect(waiting.pollUnsafe()).toBeUndefined();

      yield* Scope.close(held, Exit.void);
      expect(yield* Fiber.join(waiting)).toBe("ran");
    }),
  );

  it.effect("leave nothing held when a wait for the key is interrupted", () =>
    Effect.gen(function* () {
      const locks = yield* makeKeyedLocks<string>();
      const first = yield* Scope.make();
      yield* locks.hold("screen-1").pipe(Effect.provideService(Scope.Scope, first));

      const second = yield* Scope.make();
      const waiting = yield* Effect.forkChild(
        locks.hold("screen-1").pipe(Effect.provideService(Scope.Scope, second)),
      );
      yield* settle;
      yield* Fiber.interrupt(waiting);
      yield* Scope.close(second, Exit.void);
      yield* Scope.close(first, Exit.void);

      expect(yield* locks.withLock("screen-1")(Effect.succeed("ran"))).toBe("ran");
    }),
  );
});
