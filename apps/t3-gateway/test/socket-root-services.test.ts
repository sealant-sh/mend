import { EnvironmentId } from "@mend/t3-contracts";
import { assert, describe, it } from "@mend/test-ci/effect-vitest";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as References from "effect/References";
import * as Scope from "effect/Scope";

import { AssetUrls } from "../src/assets.ts";
import { AttachmentUploads } from "../src/attachment-uploads.ts";
import { GatewayEnvironment, makeGatewayEnvironment } from "../src/environment.ts";
import { GatewayWorkers } from "../src/workers.ts";
import { captureSocketRootServices } from "../src/ws.ts";

const rootServices = Layer.mergeAll(
  Layer.succeed(
    GatewayEnvironment,
    makeGatewayEnvironment({
      environmentId: EnvironmentId.make("socket-test"),
      host: "127.0.0.1",
      label: "socket",
      statePath: ":memory:",
    }),
  ),
  Layer.mock(AssetUrls)({}),
  Layer.mock(AttachmentUploads)({}),
  Layer.mock(GatewayWorkers)({}),
);

/** A service the route's graph holds that no socket handler reads. */
class Unrelated extends Context.Service<Unrelated, { readonly name: string }>()(
  "@mend/t3-gateway/test/socket-root-services/Unrelated",
) {}

describe("the services every socket shares", () => {
  it.effect(
    "carry the four root services and none of the route build's other services, scope or log context",
    () =>
      Effect.gen(function* () {
        // The route's build: its own scope and log annotations, as `Layer.unwrap` runs it.
        const build = yield* Scope.make();
        const captured = yield* captureSocketRootServices.pipe(
          Scope.provide(build),
          Effect.annotateLogs({ owner: "route build" }),
          Effect.provide(rootServices),
          Effect.provideService(Unrelated, { name: "route build only" }),
        );
        assert.isTrue(Context.getOption(captured, GatewayEnvironment)._tag === "Some");
        assert.isTrue(Context.getOption(captured, AssetUrls)._tag === "Some");
        assert.isTrue(Context.getOption(captured, AttachmentUploads)._tag === "Some");
        assert.isTrue(Context.getOption(captured, GatewayWorkers)._tag === "Some");
        assert.isTrue(Context.getOption(captured, Scope.Scope)._tag === "None");
        assert.isTrue(Context.getOption(captured, Unrelated)._tag === "None");

        // A socket: what its RPC server acquires is released when the socket's scope closes,
        // while the build's scope is still open, and its logs keep the socket's annotations.
        const released: Array<string> = [];
        const seen = yield* Effect.scoped(
          Effect.gen(function* () {
            const socket = yield* Scope.Scope;
            yield* Effect.acquireRelease(Effect.void, () =>
              Effect.sync(() => released.push("socket")),
            );
            return {
              buildScope: socket === build,
              annotations: yield* References.CurrentLogAnnotations,
            };
          }).pipe(Effect.provide(captured), Effect.annotateLogs({ owner: "socket" })),
        );
        assert.deepStrictEqual(seen, { buildScope: false, annotations: { owner: "socket" } });
        assert.deepStrictEqual(released, ["socket"]);
        yield* Scope.close(build, Exit.void);
      }),
  );
});
