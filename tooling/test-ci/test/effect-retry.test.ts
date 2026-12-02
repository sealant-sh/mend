// CI's retry of an Effect test that timed out (SLNT-1460). Vitest gives every try one test context,
// and @effect/vitest runs the effect with that context's signal, which the first timeout aborted.

import assert from "node:assert/strict";
import { test } from "node:test";

import { isRecord, runFixture } from "./fixture.ts";

// Each "once" test outlives its 200 ms timeout on the first try. Its second try waits on a timer, as a
// test waiting on I/O does (an effect that finishes synchronously never meets the signal), and passes
// if the first try's finalizer has run by then. "twice" times out on both tries; "after twice"
// checks that both of its tries were finalized before the next test began.
const source = `
import { it as directIt } from "@effect/vitest";
import { it, layer } from "@mend/test-ci/effect-vitest";
import { Effect, Layer } from "effect";

const finalized = [];
const attempts = new Map();
const tryOf = (name) => Effect.gen(function* () {
  const attempt = (attempts.get(name) ?? 0) + 1;
  attempts.set(name, attempt);
  yield* Effect.addFinalizer(() => Effect.sync(() => { finalized.push(name + " #" + attempt); }));
  return attempt;
});
const slowOnce = (name) => Effect.gen(function* () {
  if ((yield* tryOf(name)) === 1) return yield* Effect.never;
  yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 10)));
  if (!finalized.includes(name + " #1")) {
    return yield* Effect.die(new Error(name + ": the first try was not finalized before its retry"));
  }
});

it.effect("wrapped once", () => slowOnce("wrapped once"), 200);
directIt.effect("direct once", () => slowOnce("direct once"), 200);
layer(Layer.empty)((it) => {
  it.effect("layer once", () => slowOnce("layer once"), 200);
});
it.effect("twice", () => tryOf("twice").pipe(Effect.andThen(Effect.never)), 200);
it.effect("after twice", () => Effect.sync(() => {
  if (!finalized.includes("twice #1") || !finalized.includes("twice #2")) {
    throw new Error("twice was not finalized: " + finalized.join(", "));
  }
}));
`;

const runner = "vitest";
void test(`${runner}: a timed-out Effect test runs again on its retry, on a signal of its own`, async () => {
  const result = await runFixture({
    runner,
    json: true,
    report: { workspace: true },
    modules: ["effect", "@effect/vitest"],
    source,
  });
  const output = result.stdout + result.stderr;
  assert.equal(result.signal, null, output);
  assert.equal(result.code, 1, output);

  assert.ok(Array.isArray(result.retried), output);
  assert.deepEqual(
    result.retried.map((entry: unknown) =>
      isRecord(entry)
        ? [entry["name"], entry["outcome"], String(entry["firstError"]).split(". ")[0]]
        : entry,
    ),
    [
      ["wrapped once", "passed-on-retry", "Test timed out in 200ms"],
      ["direct once", "passed-on-retry", "Test timed out in 200ms"],
      ["layer once", "passed-on-retry", "Test timed out in 200ms"],
      ["twice", "failed-twice", "Test timed out in 200ms"],
    ],
    output,
  );

  // Every try of the test that never finishes ends in its own timeout, never in an interruption.
  const json = result.json;
  assert.ok(isRecord(json) && Array.isArray(json["testResults"]), output);
  const assertions = json["testResults"].flatMap((file: unknown) =>
    isRecord(file) && Array.isArray(file["assertionResults"]) ? file["assertionResults"] : [],
  );
  const statuses = assertions.map((entry: unknown) =>
    isRecord(entry) ? [entry["fullName"], entry["status"]] : entry,
  );
  assert.deepEqual(
    statuses,
    [
      ["wrapped once", "passed"],
      ["direct once", "passed"],
      ["layer once", "passed"],
      ["twice", "failed"],
      ["after twice", "passed"],
    ],
    output,
  );
  const twice = assertions.find(
    (entry: unknown) => isRecord(entry) && entry["fullName"] === "twice",
  );
  assert.ok(isRecord(twice) && Array.isArray(twice["failureMessages"]), output);
  assert.equal(twice["failureMessages"].length, 2, output);
  for (const message of twice["failureMessages"]) {
    assert.match(String(message), /^Error: Test timed out in 200ms\./, output);
  }
});
