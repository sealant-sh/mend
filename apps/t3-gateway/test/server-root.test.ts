import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { assert, describe, it } from "@mend/test-ci/effect-vitest";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";

import { GatewayConfig } from "../src/config.ts";
import { GatewayServerLayer } from "../src/server.ts";

/**
 * The composition root `bin.ts` launches builds and closes: the very `GatewayServerLayer`, with a
 * config on an ephemeral port and a scratch state file, so every layer under it (state, find's
 * worker pool, the platform layer, the listener) is acquired and every finalizer runs. Nothing is
 * asked of Mend while it builds, so its URL answers nothing.
 */
describe("the gateway's root layer", () => {
  it.live("builds and closes", () =>
    Effect.gen(function* () {
      const home = fs.mkdtempSync(path.join(os.tmpdir(), "mend-gateway-root-"));
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => fs.rmSync(home, { recursive: true, force: true })),
      );
      const statePath = path.join(home, "state.sqlite");
      const root = GatewayServerLayer.pipe(
        Layer.provide(
          Layer.succeed(GatewayConfig, {
            mendUrl: new URL("http://127.0.0.1:9"),
            host: "127.0.0.1",
            port: 0,
            statePath,
            label: "Mend root build test",
          }),
        ),
      );

      const scope = yield* Scope.make();
      const built = yield* Layer.buildWithScope(root, scope).pipe(Effect.exit);
      const closed = yield* Scope.close(scope, Exit.void).pipe(
        Effect.timeout("10 seconds"),
        Effect.exit,
      );

      assert.isTrue(
        Exit.isSuccess(built),
        Exit.isFailure(built) ? `did not build: ${Cause.pretty(built.cause)}` : "",
      );
      assert.isTrue(
        Exit.isSuccess(closed),
        Exit.isFailure(closed) ? `did not close: ${Cause.pretty(closed.cause)}` : "",
      );
      assert.isTrue(fs.existsSync(statePath), "the gateway opened its state file");
    }),
  );
});
