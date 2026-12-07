import { devicesGroup } from "@mend/api-contracts";
import { Auth } from "@mend/auth";
import { NotificationSettingsRepo, PushDevicesRepo, SessionEmbedsRepo } from "@mend/db";
import { DEFAULT_NOTIFICATION_SETTINGS, NotificationSettings } from "@mend/domain/workbench";
import { it } from "@mend/test-ci/effect-vitest";
import { Effect, Layer, Option } from "effect";
import { HttpRouter, HttpServer } from "effect/http";
import { HttpApi, HttpApiBuilder } from "effect/http-api";
import { describe, expect } from "vitest";

import { RemovalFenceLayer } from "../removal-refusal.ts";
import { AuthMiddlewareLayer, DevicesHandlers } from "./api-live.ts";

/** What the signed-in account hears about on its phones, over `/api/me/notifications`. */

const TOKENS: Readonly<Record<string, string>> = {
  "Bearer anna": "anna",
  "Bearer ben": "ben",
};
const DevicesApi = HttpApi.make("mend").add(devicesGroup).prefix("/api");

const authLayer: Layer.Layer<Auth> = Layer.succeed(Auth, {
  handler: () => Effect.succeed(new Response(null, { status: 404 })),
  issuePasswordReset: () => Effect.die("unused"),
  getSession: (headers) => {
    const userId = TOKENS[headers.get("authorization") ?? ""];
    return Effect.succeed(
      userId === undefined
        ? Option.none()
        : Option.some({
            user: { id: userId, email: `${userId}@example.com`, name: userId },
            expiresAt: new Date("2030-01-01T00:00:00.000Z"),
          }),
    );
  },
});

/** A world whose saved settings live in `saved`, and a caller that sends as `as`. */
const world = () => {
  const saved = new Map<string, NotificationSettings>();
  const dependencies = Layer.mergeAll(
    Layer.mock(PushDevicesRepo, {}),
    Layer.succeed(NotificationSettingsRepo, {
      forUser: (userId) => Effect.sync(() => saved.get(userId) ?? DEFAULT_NOTIFICATION_SETTINGS),
      forUsers: () => Effect.die("unused"),
      set: (userId, settings) =>
        Effect.sync(() => {
          saved.set(userId, settings);
          return settings;
        }),
    }),
  );
  const call = Effect.fn(function* (as: string, method: "GET" | "PUT", body?: unknown) {
    const apiLayer = HttpApiBuilder.layer(DevicesApi).pipe(
      Layer.provide(DevicesHandlers),
      Layer.provide(
        AuthMiddlewareLayer.pipe(
          Layer.provide(authLayer),
          Layer.provide(SessionEmbedsRepo.layerMemory),
        ),
      ),
      Layer.provide(HttpServer.layerServices),
      Layer.provide(RemovalFenceLayer),
    );
    const context = yield* Layer.build(dependencies);
    const { handler, dispose } = HttpRouter.toWebHandler(apiLayer, { disableLogger: true });
    yield* Effect.addFinalizer(() => Effect.promise(dispose));
    const response = yield* Effect.promise(() =>
      handler(
        new Request("http://api.internal/api/me/notifications", {
          method,
          headers: { authorization: `Bearer ${as}`, "content-type": "application/json" },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        }),
        context,
      ),
    );
    const text = yield* Effect.promise(() => response.text());
    return { status: response.status, body: text === "" ? null : JSON.parse(text) };
  });
  return { saved, call };
};

describe("/api/me/notifications", () => {
  it.effect(
    "answers the defaults before anything is saved: Slack sessions off, every kind on",
    () =>
      Effect.gen(function* () {
        const { call } = world();
        const read = yield* call("anna", "GET");
        expect(read.status).toBe(200);
        expect(read.body).toEqual({
          slackSessions: false,
          turnFinished: true,
          needsInput: true,
          failed: true,
        });
      }),
  );

  it.effect("saves the whole setting for the signed-in account only", () =>
    Effect.gen(function* () {
      const { saved, call } = world();
      const quiet = { slackSessions: true, turnFinished: false, needsInput: true, failed: true };
      const written = yield* call("anna", "PUT", quiet);
      expect(written.status).toBe(200);
      expect(written.body).toEqual(quiet);
      expect([...saved.keys()]).toEqual(["anna"]);
      expect((yield* call("anna", "GET")).body).toEqual(quiet);
      expect((yield* call("ben", "GET")).body).toMatchObject({ turnFinished: true });
    }),
  );

  it.effect("refuses a partial setting and a caller who is not signed in, and saves nothing", () =>
    Effect.gen(function* () {
      const { saved, call } = world();
      const partial = yield* call("anna", "PUT", { turnFinished: false });
      expect(partial.status).toBe(400);
      const stranger = yield* call("nobody", "PUT", {
        slackSessions: true,
        turnFinished: true,
        needsInput: true,
        failed: true,
      });
      expect(stranger.status).toBe(401);
      expect(saved.size).toBe(0);
    }),
  );
});
