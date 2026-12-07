import * as os from "node:os";

import { describe, expect, it } from "@effect/vitest";
import { type Config, ConfigProvider, Effect, Layer } from "effect";
import { HttpClient, HttpClientResponse } from "effect/http";

import { CheckoutCapture } from "../../src/capture.ts";
import { LiveCopyLayer } from "../../src/mirror/live-copy.ts";
import { AcpLogin, AcpSettings } from "../../src/settings.ts";
import { layerTestClient } from "../support/client.ts";
import { NodeFiles } from "./folder.ts";

/** What the CLI supplies, as tests have it: a login, settings, stdio, HTTP that refuses, files. */
const TestInfra = Layer.mergeAll(
  Layer.succeed(
    AcpLogin,
    AcpLogin.of({ read: Effect.succeed({ url: "http://mend.test", token: null }) }),
  ),
  Layer.succeed(
    AcpSettings,
    AcpSettings.of({
      harness: "codex",
      project: null,
      client: "test",
      mirror: true,
      threadId: null,
      bb: false,
      stateDirectory: os.tmpdir(),
      version: "0.0.0-test",
    }),
  ),
  layerTestClient,
  Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request) =>
      Effect.succeed(HttpClientResponse.fromWeb(request, new Response("", { status: 503 }))),
    ),
  ),
  NodeFiles,
  CheckoutCapture.layerInProcess,
);

describe("the live copy's layer", () => {
  it.live("builds from what the CLI supplies, and lets go of everything when its scope ends", () =>
    Effect.gen(function* () {
      const built: Layer.Layer<never, Config.ConfigError> = LiveCopyLayer.pipe(
        Layer.provide(TestInfra),
      );
      yield* Layer.build(built);
    }).pipe(Effect.scoped),
  );

  it.live("refuses to start on a MEND_ACP_FILE_BYTES that is not a number, and says so", () =>
    Effect.gen(function* () {
      const exit = yield* Layer.build(
        LiveCopyLayer.pipe(
          Layer.provide(TestInfra),
          Layer.provide(
            ConfigProvider.layer(ConfigProvider.fromUnknown({ MEND_ACP_FILE_BYTES: "lots" })),
          ),
        ),
      ).pipe(Effect.scoped, Effect.exit);
      expect(exit._tag).toBe("Failure");
      expect(String(exit._tag === "Failure" ? exit.cause : "")).toContain("MEND_ACP_FILE_BYTES");
    }),
  );
});
