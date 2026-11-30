import { it } from "@mend/test-ci/effect-vitest";
import { Cause, Deferred, Effect, Exit, Fiber } from "effect";
import { describe, expect } from "vitest";

import { failureWords, onAnyFailure, onFailureOrDefect, untilRecorded } from "./unrecorded.ts";

class Refused {
  readonly _tag = "Refused";
  readonly message = "refused";
}

/** Something opened: `released` holds the cause words of each release. */
const opened = () => {
  const released: Array<string> = [];
  const release = (cause: Cause.Cause<unknown>) =>
    Effect.sync(() => {
      released.push(failureWords(cause));
    });
  return { released, release };
};

describe("untilRecorded", () => {
  it.effect(
    "releases what was opened when the step before its record fails, dies or is interrupted",
    () =>
      Effect.gen(function* () {
        const failed = opened();
        yield* Effect.exit(untilRecorded(failed.release, () => Effect.fail(new Refused())));
        expect(failed.released).toEqual(["refused"]);

        const died = opened();
        yield* Effect.exit(
          untilRecorded(died.release, () => Effect.die(new Error("the store went away"))),
        );
        expect(died.released).toEqual(["the store went away"]);

        // Interrupted from outside while it waits on its record, as a shutdown does.
        const interrupted = opened();
        const waiting = yield* Deferred.make<void>();
        const fiber = yield* untilRecorded(interrupted.release, () =>
          Deferred.succeed(waiting, undefined).pipe(Effect.andThen(Effect.never)),
        ).pipe(Effect.forkChild);
        yield* Deferred.await(waiting);
        yield* Fiber.interrupt(fiber);
        expect(interrupted.released).toEqual(["interrupted"]);
      }),
  );

  it.effect("leaves it alone once recorded, whatever fails after the record", () =>
    Effect.gen(function* () {
      const recorded = opened();
      const exit = yield* Effect.exit(
        untilRecorded(recorded.release, (unrecorded) =>
          unrecorded
            .record(Effect.succeed("row"))
            .pipe(Effect.andThen(Effect.die(new Error("after the record")))),
        ),
      );
      expect(Exit.isFailure(exit)).toBe(true);
      expect(recorded.released).toEqual([]);

      // A record that fails names nothing: what was opened is still released.
      const refused = opened();
      yield* Effect.exit(
        untilRecorded(refused.release, (unrecorded) =>
          unrecorded.record(Effect.fail(new Refused())),
        ),
      );
      expect(refused.released).toEqual(["refused"]);
    }),
  );
});

describe("cleanup on a step's end", () => {
  it.effect("onFailureOrDefect runs on a failure or a defect, never on an interruption", () =>
    Effect.gen(function* () {
      const seen: Array<string> = [];
      const note = onFailureOrDefect((cause: Cause.Cause<Refused>) =>
        Effect.sync(() => seen.push(failureWords(cause))),
      );
      yield* Effect.exit(note(Effect.fail(new Refused())));
      yield* Effect.exit(note(Effect.die(new Error("boom"))));
      yield* Effect.exit(note(Effect.interrupt));
      expect(seen).toEqual(["refused", "boom"]);
    }),
  );

  it.effect("onAnyFailure runs on an interruption too, and never on success", () =>
    Effect.gen(function* () {
      const seen: Array<string> = [];
      const note = onAnyFailure((cause: Cause.Cause<Refused>) =>
        Effect.sync(() => seen.push(failureWords(cause))),
      );
      yield* Effect.exit(note(Effect.succeed(1)));
      yield* Effect.exit(note(Effect.die(new Error("boom"))));
      yield* Effect.exit(note(Effect.interrupt));
      expect(seen).toEqual(["boom", "interrupted"]);
    }),
  );
});
