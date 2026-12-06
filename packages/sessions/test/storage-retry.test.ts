import { StorageUnavailable } from "@mend/db";
import { it, TestClock } from "@mend/test-ci/effect-vitest";
import { Cause, Duration, Effect, Exit, Fiber, Schema } from "effect";
import { describe, expect } from "vitest";

import { retried } from "../src/storage-retry.ts";

const storageAway = new StorageUnavailable({
  operation: "ConversationTurnsRepo.listTurns",
  message: "connection lost",
  cause: new Error("connection lost"),
});

class TurnGone extends Schema.TaggedError<TurnGone>()("TurnGone", {}) {}

/** An attempt that answers `answers` in order, one per run, and counts its runs. */
const attemptsOf = <A, E>(answers: ReadonlyArray<Effect.Effect<A, E>>) => {
  let runs = 0;
  const attempt = Effect.suspend(() => {
    const answer = answers[Math.min(runs, answers.length - 1)];
    runs += 1;
    return answer ?? Effect.die("no answer");
  });
  return { attempt, runs: () => runs };
};

describe("retried", () => {
  it.effect("waits a storage outage out and answers what the attempt landed", () =>
    Effect.gen(function* () {
      const { attempt, runs } = attemptsOf([
        Effect.fail(storageAway),
        Effect.fail(storageAway),
        Effect.succeed("landed"),
      ]);
      const fiber = yield* retried(attempt, "a read was not answered", {}).pipe(Effect.forkChild);
      yield* TestClock.adjust(Duration.seconds(2));
      expect(yield* Fiber.join(fiber)).toBe("landed");
      expect(runs()).toBe(3);
    }),
  );

  it.effect("never retries a defect: it fails the caller after one attempt", () =>
    Effect.gen(function* () {
      const broken = new TypeError("Cannot read properties of undefined");
      const { attempt, runs } = attemptsOf([Effect.die(broken), Effect.succeed("landed")]);
      const exit = yield* retried(attempt, "a read was not answered", {}).pipe(Effect.exit);
      expect(Exit.isFailure(exit) && Cause.squash(exit.cause)).toBe(broken);
      expect(runs()).toBe(1);
    }),
  );

  it.effect("answers any other typed failure at once", () =>
    Effect.gen(function* () {
      const { attempt, runs } = attemptsOf<string, TurnGone | StorageUnavailable>([
        Effect.fail(new TurnGone()),
        Effect.succeed("landed"),
      ]);
      const exit = yield* retried(attempt, "a read was not answered", {}).pipe(Effect.exit);
      expect(exit).toStrictEqual(Exit.fail(new TurnGone()));
      expect(runs()).toBe(1);
    }),
  );
});
