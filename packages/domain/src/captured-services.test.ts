import { describe, expect, it } from "@mend/test-ci/effect-vitest";
import { Context, Effect, Exit, References, Scope } from "effect";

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

  it.effect("leaves the caller's parent span and log annotations in place", () =>
    Effect.gen(function* () {
      const captured = yield* capturedServices<Greeting>().pipe(
        Effect.provideService(Greeting, { text: "hello" }),
        Effect.annotateLogs({ owner: "capturer" }),
        Effect.withSpan("capturer"),
      );
      const seen = yield* Effect.gen(function* () {
        const span = yield* Effect.currentSpan;
        const annotations = yield* References.CurrentLogAnnotations;
        return { span: span.name, annotations, text: (yield* Greeting).text };
      }).pipe(
        Effect.provideContext(captured),
        Effect.annotateLogs({ owner: "caller" }),
        Effect.withSpan("caller"),
      );
      expect(seen).toEqual({ span: "caller", annotations: { owner: "caller" }, text: "hello" });
    }),
  );
});
