import { it } from "@mend/test-ci/effect-vitest";
import { RequestPriority } from "@sealant/sdk/effect";
import { Context, Deferred, Effect, Exit, Fiber, Logger, Scope, Stream } from "effect";
import { describe, expect } from "vitest";

import {
  currentSealantRequestPriority,
  facadeRequestPriority,
  forkSealantBackground,
  withInteractiveSealant,
  withSealantRequestPriority,
} from "./request-priority.ts";

/** The SDK's own reference, as an effect. */
const sdkPriority = Effect.gen(function* () {
  return yield* RequestPriority;
});

/** Reads the priority again after each scheduler yield: what a fiber's later requests go at. */
const check = (expected: "normal" | "interactive") =>
  Effect.gen(function* () {
    for (let i = 0; i < 64; i++) {
      yield* Effect.yieldNow;
      yield* Effect.promise(() => Promise.resolve());
      expect(yield* currentSealantRequestPriority).toBe(expected);
    }
  });

describe("Sealant workflow allowance", () => {
  it.effect(
    "is the SDK's own RequestPriority, unset (the operation decides) until a scope sets it",
    () =>
      Effect.gen(function* () {
        expect(yield* RequestPriority).toBeUndefined();
        expect(yield* currentSealantRequestPriority).toBe("normal");
        expect(yield* sdkPriority.pipe(withSealantRequestPriority("interactive"))).toBe(
          "interactive",
        );
      }),
  );

  it.effect("interleaved scheduler yields keep each fiber's workflow priority", () =>
    Effect.gen(function* () {
      const waiting = yield* Deferred.make<void>();
      const resumed = yield* Deferred.make<void>();
      const interactive = yield* Effect.gen(function* () {
        yield* Deferred.succeed(waiting, undefined);
        yield* Deferred.await(resumed);
        yield* check("interactive");
      }).pipe(withInteractiveSealant, Effect.forkChild);
      yield* Deferred.await(waiting);
      const background = yield* Effect.gen(function* () {
        yield* Deferred.succeed(resumed, undefined);
        yield* check("normal");
      }).pipe(withSealantRequestPriority("normal"), Effect.forkChild);
      yield* Fiber.join(interactive);
      yield* Fiber.join(background);
    }),
  );

  it.effect(
    "work forked as background from a person's request stays normal, streams included",
    () =>
      Effect.gen(function* () {
        const opened = yield* Deferred.make<void>();
        const reconnect = yield* Deferred.make<void>();
        const readings: Array<string> = [];
        const read = Effect.flatMap(currentSealantRequestPriority, (level) =>
          Effect.sync(() => readings.push(level)),
        );
        const background = yield* Effect.gen(function* () {
          const stream = Stream.concat(
            Stream.fromEffect(Effect.as(read, "opened")),
            Stream.fromEffect(
              Deferred.await(reconnect).pipe(Effect.andThen(read), Effect.as("reconnected")),
            ),
          );
          const fiber = yield* stream.pipe(
            Stream.tap(() => Deferred.succeed(opened, undefined)),
            Stream.runCollect,
            forkSealantBackground(yield* Effect.scope, { startImmediately: true }),
          );
          yield* Deferred.await(opened);
          expect(yield* currentSealantRequestPriority).toBe("interactive");
          return fiber;
        }).pipe(withInteractiveSealant);
        yield* Deferred.succeed(reconnect, undefined);
        expect(yield* Fiber.join(background)).toEqual(["opened", "reconnected"]);
        expect(readings).toEqual(["normal", "normal"]);
      }),
  );

  it.effect("explicit maintenance remains normal when it calls a person-facing entrypoint", () =>
    Effect.gen(function* () {
      const reading = currentSealantRequestPriority.pipe(withInteractiveSealant);
      expect(yield* reading).toBe("interactive");
      expect(yield* reading.pipe(withSealantRequestPriority("normal"))).toBe("normal");
    }),
  );

  it.effect("a provider is read once for the Effect services and handed whole to a facade", () =>
    Effect.gen(function* () {
      let level: "normal" | "interactive" = "interactive";
      const provider = () => level;
      const [atOpen, forFacade] = yield* Effect.all([sdkPriority, facadeRequestPriority]).pipe(
        withSealantRequestPriority(provider),
      );
      expect(atOpen).toBe("interactive");
      // The facade asks the provider at each request: a turn that ended reads normal again.
      expect(forFacade).toBe(provider);
      level = "normal";
      expect(typeof forFacade === "function" ? forFacade() : forFacade).toBe("normal");
      // A constant set inside it replaces the provider for the facade too.
      expect(
        yield* facadeRequestPriority.pipe(
          withSealantRequestPriority("interactive"),
          withSealantRequestPriority(provider),
        ),
      ).toBe("interactive");
      expect(yield* facadeRequestPriority).toBeUndefined();
    }),
  );

  it.effect("preserves services and joins cancellation finalizers before returning", () =>
    Effect.gen(function* () {
      const Value = Context.Service<string>("@mend/sealant/request-priority.test/Value");
      const entered = yield* Deferred.make<void>();
      const finalizing = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      let finished = false;
      const working = yield* Effect.gen(function* () {
        expect(yield* Value).toBe("caller");
        yield* Effect.acquireRelease(Deferred.succeed(entered, undefined), () =>
          Deferred.succeed(finalizing, undefined).pipe(
            Effect.andThen(Deferred.await(release)),
            Effect.andThen(
              Effect.sync(() => {
                finished = true;
              }),
            ),
          ),
        );
        yield* Effect.never;
      }).pipe(
        Effect.scoped,
        Effect.provideService(Value, "caller"),
        withInteractiveSealant,
        Effect.forkChild,
      );
      yield* Deferred.await(entered);
      const interrupting = yield* Fiber.interrupt(working).pipe(Effect.forkChild);
      yield* Deferred.await(finalizing);
      expect(finished).toBe(false);
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(interrupting);
      expect(finished).toBe(true);
    }),
  );

  it.effect("a background fiber that dies or fails is logged, and one interrupted is not", () =>
    Effect.gen(function* () {
      const lines: Array<string> = [];
      const logger = Logger.make((options) => {
        const [message] = Array.isArray(options.message) ? options.message : [options.message];
        lines.push(`${options.logLevel} ${String(message)}`);
      });
      const scope = yield* Scope.make();
      const forked = (work: Effect.Effect<void, string>) =>
        forkSealantBackground(work, scope).pipe(
          Effect.flatMap(Fiber.await),
          Effect.provide(Logger.layer([logger])),
        );
      yield* forked(Effect.die(new Error("boom")));
      yield* forked(Effect.fail("refused"));
      yield* forked(Effect.interrupt);
      yield* Scope.close(scope, Exit.void);
      expect(lines).toEqual(["Error background work failed", "Warn background work failed"]);
    }),
  );
});
