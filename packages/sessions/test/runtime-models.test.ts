import { HarnessModel } from "@mend/domain/workbench";
import { it, TestClock } from "@mend/test-ci/effect-vitest";
import { Duration, Effect, Exit, Scope } from "effect";
import { expect } from "vitest";

import { RuntimeModels } from "../src/runtime-models.ts";

it("shares reads only for the same person, provider and placed login, retaining the last good list on stop", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      const runtime = yield* RuntimeModels;
      const scope = yield* Scope.make();
      const row = new HarnessModel({
        id: "private",
        label: "Private",
        isDefault: false,
        efforts: null,
      });
      let reads = 0;
      const fetch = Effect.suspend(() =>
        ++reads === 1 ? Effect.succeed([row]) : Effect.fail("offline"),
      );
      yield* runtime.attach("owner", "codex", "chosen", fetch, scope);
      const get = (refresh = false) => runtime.read("owner", "codex", "chosen", refresh);
      expect(yield* Effect.all([get(), get()], { concurrency: "unbounded" })).toEqual([
        { models: [row], source: "workspace" },
        { models: [row], source: "workspace" },
      ]);
      expect(reads).toBe(1);
      expect(yield* runtime.read("owner", "codex", "other", false)).toBeNull();
      expect(yield* runtime.read("another", "codex", "chosen", false)).toBeNull();
      expect(yield* runtime.read("owner", "antigravity", "chosen", false)).toBeNull();
      expect(yield* get(true)).toEqual({ models: [row], source: "cached" });
      expect(reads).toBe(2);
      yield* Scope.close(scope, Exit.void);
      expect(yield* get(true)).toEqual({ models: [row], source: "cached" });
      expect(reads).toBe(2);
    }).pipe(Effect.provide(RuntimeModels.layer)),
  );
});

it.effect("refreshes a live list after five minutes and drops a stopped list after one day", () =>
  Effect.gen(function* () {
    const runtime = yield* RuntimeModels;
    const scope = yield* Scope.make();
    let version = 0;
    yield* runtime.attach(
      "owner",
      "codex",
      "work",
      Effect.sync(() => [
        new HarnessModel({
          id: String(++version),
          label: "Model",
          isDefault: false,
          efforts: null,
        }),
      ]),
      scope,
    );
    const read = runtime.read("owner", "codex", "work", false);
    expect((yield* read)?.models[0]?.id).toBe("1");
    yield* TestClock.adjust(Duration.minutes(4));
    expect((yield* read)?.models[0]?.id).toBe("1");
    yield* TestClock.adjust(Duration.minutes(2));
    expect((yield* read)?.models[0]?.id).toBe("2");
    yield* Scope.close(scope, Exit.void);
    expect((yield* read)?.source).toBe("cached");
    yield* TestClock.adjust(Duration.days(1));
    expect(yield* read).toBeNull();
  }).pipe(Effect.provide(RuntimeModels.layer)),
);
