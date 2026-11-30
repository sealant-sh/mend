import { Cause, Effect, Exit, Logger } from "effect";
import { describe, expect, it } from "vitest";

import { logFailure, survivePass } from "./forks.ts";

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
