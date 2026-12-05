import { describe, expect, it } from "@mend/test-ci/effect-vitest";
import { Context, Effect, Exit, Scope } from "effect";

import { capturedServices } from "./captured-services.ts";

class Greeting extends Context.Service<Greeting, { readonly text: string }>()(
  "@mend/domain/captured-services/test/Greeting",
) {}

describe("capturedServices", () => {
  it.effect("keeps the services, and work given them releases on the scope it runs in", () =>
    Effect.gen(function* () {
      const capturing = yield* Scope.make();
      const captured = yield* capturedServices<Greeting>().pipe(
        Scope.provide(capturing),
        Effect.provideService(Greeting, { text: "hello" }),
      );
      const released: Array<string> = [];
      const text = yield* Effect.scoped(
        Effect.gen(function* () {
          yield* Effect.acquireRelease(Effect.void, () => Effect.sync(() => released.push("work")));
          return (yield* Greeting).text;
        }).pipe(Effect.provideContext(captured)),
      );
      expect(text).toBe("hello");
      // `Effect.context` would carry `capturing` in, and the release would wait for it to close.
      expect(released).toEqual(["work"]);
      yield* Scope.close(capturing, Exit.void);
    }),
  );
});
