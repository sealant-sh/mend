import { Cause, Effect, Exit, Fiber, Logger, Option } from "effect";
import { describe, expect, it } from "vitest";

import { exitUnlessInterrupted, logFailure, logFailureByName, survivePass } from "./forks.ts";

/** Runs `self`, answering its exit and each line it logged as `level message`. */
const run = <A, E>(self: Effect.Effect<A, E>) => {
  const lines: Array<string> = [];
  const logger = Logger.make((options) => {
    const [message] = Array.isArray(options.message) ? options.message : [options.message];
    lines.push(`${options.logLevel} ${String(message)}`);
  });
  return Effect.runPromise(Effect.exit(self).pipe(Effect.provide(Logger.layer([logger])))).then(
    (exit) => ({ exit, lines }),
  );
};

describe("a forked effect's failure", () => {
  it("is logged as a warning when it fails and an error when it dies, and still fails", async () => {
    const failed = await run(Effect.fail("refused").pipe(logFailure("the read failed")));
    expect(Exit.isFailure(failed.exit)).toBe(true);
    expect(failed.lines).toEqual(["Warn the read failed"]);
    const died = await run(Effect.die(new Error("boom")).pipe(logFailure("the read failed")));
    expect(Exit.isFailure(died.exit)).toBe(true);
    expect(died.lines).toEqual(["Error the read failed"]);
  });

  it("is not logged when the fiber was only interrupted", async () => {
    const { exit, lines } = await run(Effect.interrupt.pipe(logFailure("the read failed")));
    expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true);
    expect(lines).toEqual([]);
  });
});

describe("a forked effect's failure, by name", () => {
  it("names the failure and never quotes its message, which may carry a person's words", async () => {
    const quoted: Array<string> = [];
    const logger = Logger.make((options) => {
      quoted.push(JSON.stringify(options.message));
    });
    const exit = await Effect.runPromise(
      Effect.exit(
        Effect.die(new TypeError("query failed · params: my private words")).pipe(
          logFailureByName("the write failed"),
        ),
      ).pipe(Effect.provide(Logger.layer([logger]))),
    );
    expect(Exit.isFailure(exit)).toBe(true);
    expect(quoted).toHaveLength(1);
    expect(quoted[0]).toContain("the write failed");
    expect(quoted[0]).toContain("TypeError");
    expect(quoted[0]).not.toContain("my private words");
  });
});

describe("a loop's pass", () => {
  it("that dies is logged and ends there, so the loop goes on", async () => {
    let passes = 0;
    const pass = Effect.suspend(() => {
      passes += 1;
      return passes === 1 ? Effect.die(new Error("boom")) : Effect.void;
    }).pipe(survivePass("the sweep failed"));
    const { exit, lines } = await run(Effect.repeat(pass, { times: 2 }));
    expect(Exit.isSuccess(exit)).toBe(true);
    expect(passes).toBe(3);
    expect(lines).toEqual(["Error the sweep failed"]);
  });

  it("that is interrupted still stops the loop", async () => {
    const { exit, lines } = await run(Effect.interrupt.pipe(survivePass("the sweep failed")));
    expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true);
    expect(lines).toEqual([]);
  });
});

/**
 * A loop that recovers every failure with a bare `Effect.catchCause` still stops when its fiber is
 * interrupted: once a fiber is interrupted, Effect skips every recovery handler on its way out
 * (effect 4.0.5, `internal/core.ts`, `exitFailCause`). Mend's background loops and the server's
 * shutdown rely on it, so an Effect upgrade that changed it fails here.
 */
describe("a loop that recovers every failure", () => {
  it("stops at once when its fiber is interrupted, without running its handler", async () => {
    let handled = 0;
    const loop = Effect.sleep("5 millis").pipe(
      Effect.catchCause(() =>
        Effect.sync(() => {
          handled += 1;
        }),
      ),
      Effect.forever,
    );
    const stopped = await Effect.runPromise(
      Effect.gen(function* () {
        const fiber = yield* Effect.forkChild(loop);
        yield* Effect.sleep("20 millis");
        return yield* Fiber.interrupt(fiber).pipe(Effect.timeoutOption("1 second"));
      }),
    );
    expect(Option.isSome(stopped)).toBe(true);
    expect(handled).toBe(0);
  });
});

describe("how an attempt ended, unless it was interrupted", () => {
  it("answers a failure and a defect alike, as Effect.exit does", async () => {
    const failed = await Effect.runPromise(exitUnlessInterrupted(Effect.fail("refused")));
    expect(Exit.isFailure(failed) && Cause.hasFails(failed.cause)).toBe(true);
    const died = await Effect.runPromise(exitUnlessInterrupted(Effect.die(new Error("boom"))));
    expect(Exit.isFailure(died) && Cause.hasDies(died.cause)).toBe(true);
    const done = await Effect.runPromise(exitUnlessInterrupted(Effect.succeed(1)));
    expect(Exit.isSuccess(done) && done.value).toBe(1);
  });

  it("passes an interrupt through instead of answering it", async () => {
    let after = false;
    const exit = await Effect.runPromise(
      Effect.exit(
        exitUnlessInterrupted(Effect.interrupt).pipe(
          Effect.tap(() =>
            Effect.sync(() => {
              after = true;
            }),
          ),
        ),
      ),
    );
    expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true);
    expect(after).toBe(false);
  });
});
