import { accountsGroup } from "@mend/api-contracts";
import { Auth } from "@mend/auth";
import { UserAgentLoginsRepo, SessionEmbedsRepo } from "@mend/db";
import { GithubLoginsRepo, MessageSettingsRepo, SettleSettingsRepo, UserEvents } from "@mend/db";
import { DEFAULT_AGENT_LOGINS } from "@mend/domain/workbench";
import {
  DEFAULT_MESSAGE_SETTINGS,
  DEFAULT_SETTLE_SETTINGS,
  MessageSettings,
  SettleSettings,
} from "@mend/domain/workbench";
import { SealantClients } from "@mend/sealant";
import { SecretCipher } from "@mend/store";
import { it } from "@mend/test-ci/effect-vitest";
import { Effect, Layer, Option } from "effect";
import { HttpRouter, HttpServer } from "effect/http";
import { HttpApi, HttpApiBuilder } from "effect/http-api";
import { describe, expect } from "vitest";

import { RemovalFenceLayer } from "../removal-refusal.ts";
import { AccountsHandlers, AuthMiddlewareLayer } from "./api-live.ts";

const TOKENS: Readonly<Record<string, string>> = {
  "Bearer anna": "anna",
  "Bearer ben": "ben",
};
const AccountsApi = HttpApi.make("mend").add(accountsGroup).prefix("/api");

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

const world = () => {
  const saved = new Map<string, MessageSettings>();
  const settled = new Map<string, SettleSettings>();
  const changed: Array<string> = [];
  const dependencies = Layer.mergeAll(
    Layer.mock(SealantClients, {
      connectedAccounts: () => ({
        list: () => Effect.die("not in this test"),
        connect: () => Effect.die("not in this test"),
        disconnect: () => Effect.die("not in this test"),
      }),
      sshKeys: () => ({
        ensure: () => Effect.die("not in this test"),
        list: () => Effect.die("not in this test"),
        remove: () => Effect.die("not in this test"),
      }),
    }),
    Layer.succeed(UserAgentLoginsRepo, {
      forUser: () => Effect.succeed(DEFAULT_AGENT_LOGINS),
      set: (_, value) => Effect.succeed(value),
    }),
    // A GitHub connect keeps a sealed copy (docs/adr/0028); these tests connect no GitHub login.
    Layer.mock(GithubLoginsRepo, {}),
    Layer.mock(SecretCipher, {}),
    Layer.succeed(UserEvents, {
      changed: (userId, facet) => Effect.sync(() => changed.push(`${userId}:${facet}`)),
      leftOrganization: () => Effect.void,
    }),
    Layer.succeed(SettleSettingsRepo, {
      forUser: (userId) => Effect.sync(() => settled.get(userId) ?? DEFAULT_SETTLE_SETTINGS),
      set: (userId, setting) =>
        Effect.sync(() => {
          settled.set(userId, setting);
          return setting;
        }),
    }),
    Layer.succeed(MessageSettingsRepo, {
      forUser: (userId) => Effect.sync(() => saved.get(userId) ?? DEFAULT_MESSAGE_SETTINGS),
      set: (userId, setting) =>
        Effect.sync(() => {
          saved.set(userId, setting);
          return setting;
        }),
    }),
  );
  const call = Effect.fn(function* (
    as: string,
    method: "GET" | "PUT",
    body?: unknown,
    path = "/api/me/message-settings",
  ) {
    const apiLayer = HttpApiBuilder.layer(AccountsApi).pipe(
      Layer.provide(AccountsHandlers),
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
        new Request(`http://api.internal${path}`, {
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
  return { saved, settled, changed, call };
};

describe("/api/me/message-settings", () => {
  it.effect("answers steering on before anything is saved", () =>
    Effect.gen(function* () {
      const { call } = world();
      const read = yield* call("anna", "GET");
      expect(read.status).toBe(200);
      expect(read.body).toEqual({ sendSteersRunningTurn: true });
    }),
  );

  it.effect("saves the setting for the signed-in account only, and tells its screens", () =>
    Effect.gen(function* () {
      const { saved, changed, call } = world();
      const written = yield* call("anna", "PUT", { sendSteersRunningTurn: false });
      expect(written.status).toBe(200);
      expect(written.body).toEqual({ sendSteersRunningTurn: false });
      expect([...saved.keys()]).toEqual(["anna"]);
      expect(changed).toEqual(["anna:accounts"]);
      expect((yield* call("anna", "GET")).body).toEqual({ sendSteersRunningTurn: false });
      expect((yield* call("ben", "GET")).body).toEqual({ sendSteersRunningTurn: true });
    }),
  );

  it.effect(
    "refuses a setting without its value and a caller who is not signed in, and saves nothing",
    () =>
      Effect.gen(function* () {
        const { saved, call } = world();
        expect((yield* call("anna", "PUT", {})).status).toBe(400);
        expect(
          (yield* call("anna", "PUT", { sendSteersRunningTurn: false, userId: "ben" })).status,
        ).toBe(400);
        expect((yield* call("nobody", "PUT", { sendSteersRunningTurn: false })).status).toBe(401);
        expect(saved.size).toBe(0);
      }),
  );
});

describe("/api/me/settle-settings", () => {
  const PATH = "/api/me/settle-settings";

  it.effect("answers off before anything is saved", () =>
    Effect.gen(function* () {
      const { call } = world();
      const read = yield* call("anna", "GET", undefined, PATH);
      expect(read.status).toBe(200);
      expect(read.body).toEqual({ stopSessionOnSettle: false });
    }),
  );

  it.effect("saves the setting for the signed-in account only, and tells its screens", () =>
    Effect.gen(function* () {
      const { settled, changed, call } = world();
      const written = yield* call("anna", "PUT", { stopSessionOnSettle: true }, PATH);
      expect(written.status).toBe(200);
      expect(written.body).toEqual({ stopSessionOnSettle: true });
      expect([...settled.keys()]).toEqual(["anna"]);
      expect(changed).toEqual(["anna:accounts"]);
      expect((yield* call("anna", "GET", undefined, PATH)).body).toEqual({
        stopSessionOnSettle: true,
      });
      expect((yield* call("ben", "GET", undefined, PATH)).body).toEqual({
        stopSessionOnSettle: false,
      });
    }),
  );

  it.effect("refuses anything but the one boolean", () =>
    Effect.gen(function* () {
      const { settled, call } = world();
      for (const body of [
        {},
        { stopSessionOnSettle: "yes" },
        { stopSessionOnSettle: true, x: 1 },
      ]) {
        const refused = yield* call("anna", "PUT", body, PATH);
        expect(refused.status).toBe(400);
        expect(refused.body).toMatchObject({ _tag: "InvalidSettleSettings" });
      }
      expect(settled.size).toBe(0);
    }),
  );
});
