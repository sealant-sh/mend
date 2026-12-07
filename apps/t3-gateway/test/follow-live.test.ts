import { assert, describe, it } from "@mend/test-ci/effect-vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Scope from "effect/Scope";

import { followHeld } from "../src/hub/follow-live.ts";

describe("a watch's follow of a live conversation", () => {
  it.live("is let go when the follow dies, so the thread can be followed again", () =>
    Effect.gen(function* () {
      const scope = yield* Scope.make();
      const holder: { following: Fiber.Fiber<void> | null } = { following: null };
      const go = yield* Deferred.make<void>();
      yield* followHeld(
        holder,
        Deferred.await(go).pipe(Effect.andThen(Effect.die("a streamed item broke"))),
        scope,
      );
      const following = holder.following;
      assert.isNotNull(following);
      yield* Deferred.succeed(go, undefined);
      if (following !== null) yield* Fiber.await(following);
      assert.isNull(holder.following);
      yield* Scope.close(scope, Exit.void);
    }),
  );

  it.live("is let go when the follow is interrupted from outside", () =>
    Effect.gen(function* () {
      const scope = yield* Scope.make();
      const holder: { following: Fiber.Fiber<void> | null } = { following: null };
      yield* followHeld(holder, Effect.never, scope);
      const following = holder.following;
      assert.isNotNull(following);
      if (following !== null) yield* Fiber.interrupt(following);
      assert.isNull(holder.following);
      yield* Scope.close(scope, Exit.void);
    }),
  );

  it.live("leaves a newer follow held when an older one ends", () =>
    Effect.gen(function* () {
      const scope = yield* Scope.make();
      const holder: { following: Fiber.Fiber<void> | null } = { following: null };
      const end = yield* Deferred.make<void>();
      yield* followHeld(holder, Deferred.await(end), scope);
      const older = holder.following;
      yield* followHeld(holder, Effect.never, scope);
      const newer = holder.following;
      assert.notStrictEqual(older, newer);
      yield* Deferred.succeed(end, undefined);
      if (older !== null) yield* Fiber.await(older);
      assert.strictEqual(holder.following, newer);
      yield* Scope.close(scope, Exit.void);
    }),
  );
});
