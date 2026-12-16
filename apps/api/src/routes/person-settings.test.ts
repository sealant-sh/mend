import { personSettingsGroup } from "@mend/api-contracts";
import { Auth } from "@mend/auth";
import { PersonSettingsRepo, SessionDefaultsRepo, UserEvents, SessionEmbedsRepo } from "@mend/db";
import { defaultPersonSettings, PersonSettings } from "@mend/domain";
import {
  type AccountAppearance,
  NO_SESSION_DEFAULTS,
  SessionDefaults,
} from "@mend/domain/workbench";
import { it } from "@mend/test-ci/effect-vitest";
import { Effect, Layer, Option } from "effect";
import { HttpRouter, HttpServer } from "effect/http";
import { HttpApi, HttpApiBuilder } from "effect/http-api";
import { describe, expect } from "vitest";

import { RemovalFenceLayer } from "../removal-refusal.ts";
import { AuthMiddlewareLayer } from "./api-live.ts";
import { PersonSettingsHandlers } from "./person-settings.ts";

const TOKENS: Readonly<Record<string, string>> = {
  "Bearer anna": "anna",
  "Bearer ben": "ben",
};
const PersonApi = HttpApi.make("mend").add(personSettingsGroup).prefix("/api");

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

/** Anna and Ben, each with their own switches and nothing else. */
const world = () => {
  const appearance = new Map<string, AccountAppearance>();
  const own = new Map<string, PersonSettings>();
  const defaults = new Map<string, SessionDefaults>();
  const changed: Array<string> = [];
  const dependencies = Layer.mergeAll(
    Layer.succeed(UserEvents, {
      changed: (userId, facet) => Effect.sync(() => changed.push(`${userId}:${facet}`)),
      leftOrganization: () => Effect.void,
    }),
    Layer.succeed(PersonSettingsRepo, {
      appearance: (userId) => Effect.sync(() => appearance.get(userId) ?? null),
      setAppearance: (userId, value) =>
        Effect.sync(() => {
          appearance.set(userId, value);
          return value;
        }),
      forUser: (userId) => Effect.sync(() => own.get(userId) ?? defaultPersonSettings),
      set: (userId, settings) =>
        Effect.sync(() => {
          own.set(userId, settings);
          return settings;
        }),
    }),
    Layer.succeed(SessionDefaultsRepo, {
      forUser: (userId) => Effect.sync(() => defaults.get(userId) ?? NO_SESSION_DEFAULTS),
      set: (userId, value) =>
        Effect.sync(() => {
          defaults.set(userId, value);
          return value;
        }),
      adopt: (userId, value) =>
        Effect.sync(() => {
          const adopted = !defaults.has(userId);
          if (adopted) defaults.set(userId, value);
          return { saved: defaults.get(userId) ?? value, adopted };
        }),
    }),
  );
  const call = Effect.fn(function* (
    as: string,
    method: "GET" | "PUT" | "POST",
    path: string,
    body?: unknown,
  ) {
    const apiLayer = HttpApiBuilder.layer(PersonApi).pipe(
      Layer.provide(PersonSettingsHandlers),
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
        new Request(`http://api.internal/api${path}`, {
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
  return { own, defaults, changed, call };
};

const DEFAULTS = {
  autoTour: true,
  autoSuggest: true,
  autoName: true,
  autoLand: false,
  backgroundSessions: true,
};

describe("/api/me/appearance", () => {
  it.effect("shares colors only with the caller's devices and rejects unknown choices", () =>
    Effect.gen(function* () {
      const { call, changed } = world();
      const colors = { theme: "dark", palette: "t3" };
      expect((yield* call("nobody", "GET", "/me/appearance")).status).toBe(401);
      expect((yield* call("anna", "PUT", "/me/appearance", colors)).body).toEqual(colors);
      expect(
        (yield* call("anna", "PUT", "/me/appearance", { ...colors, palette: "missing" })).status,
      ).toBe(400);
      expect((yield* call("anna", "GET", "/me/appearance")).body).toEqual(colors);
      expect(yield* call("ben", "GET", "/me/appearance")).toEqual({ status: 200, body: null });
      expect(changed).toEqual(["anna:accounts"]);
    }),
  );
});

describe("/api/me/automation", () => {
  it.effect(
    "answers the caller's own switches, with effective the same for CLIs that read it",
    () =>
      Effect.gen(function* () {
        const { call } = world();
        const anna = yield* call("anna", "GET", "/me/automation");
        expect(anna.status).toBe(200);
        expect(anna.body).toEqual({ own: DEFAULTS, effective: DEFAULTS });
      }),
  );

  it.effect("saves the caller's own switches only, answers them, and tells their screens", () =>
    Effect.gen(function* () {
      const { own, changed, call } = world();
      const chosen = { ...DEFAULTS, autoSuggest: false, autoLand: true };
      const written = yield* call("anna", "PUT", "/me/automation", chosen);
      expect(written.status).toBe(200);
      expect(written.body).toEqual({ own: chosen, effective: chosen });
      expect([...own.keys()]).toEqual(["anna"]);
      expect(changed).toEqual(["anna:accounts"]);
      expect((yield* call("ben", "GET", "/me/automation")).body).toEqual({
        own: DEFAULTS,
        effective: DEFAULTS,
      });
    }),
  );

  it.effect(
    "refuses an old client's Inherit with the reason, anything but true or false, and a caller who is not signed in",
    () =>
      Effect.gen(function* () {
        const { own, call } = world();
        const inherit = yield* call("anna", "PUT", "/me/automation", {
          ...DEFAULTS,
          autoLand: null,
        });
        expect(inherit.status).toBe(400);
        expect(inherit.body).toMatchObject({
          _tag: "AutomationInheritRemoved",
          switches: ["autoLand"],
          message: expect.stringContaining("Inherit is gone"),
        });
        expect(
          (yield* call("anna", "PUT", "/me/automation", { ...DEFAULTS, autoLand: "yes" })).status,
        ).toBe(400);
        expect((yield* call("nobody", "GET", "/me/automation")).status).toBe(401);
        expect(own.size).toBe(0);
      }),
  );
});

describe("/api/me/session-defaults", () => {
  const LAPTOP = {
    harness: "codex",
    byHarness: { codex: { model: "gpt-6.1-sol", effort: "high" } },
  };

  it.effect(
    "keeps a browser's own defaults once, and saves Settings' changes for the caller only",
    () =>
      Effect.gen(function* () {
        const { defaults, changed, call } = world();
        expect((yield* call("anna", "GET", "/me/session-defaults")).body).toEqual({
          harness: null,
          byHarness: {},
        });
        expect((yield* call("anna", "POST", "/me/session-defaults/adopt", LAPTOP)).body).toEqual(
          LAPTOP,
        );
        // Kept: the person's other open devices hear it. A second hand-over changes nothing.
        expect(changed).toEqual(["anna:accounts"]);
        expect(
          (yield* call("anna", "POST", "/me/session-defaults/adopt", {
            harness: "pi",
            byHarness: {},
          })).body,
        ).toEqual(LAPTOP);
        expect(changed).toEqual(["anna:accounts"]);
        const chosen = { harness: "claude", byHarness: {} };
        expect((yield* call("anna", "PUT", "/me/session-defaults", chosen)).body).toEqual(chosen);
        expect([...defaults.keys()]).toEqual(["anna"]);
        expect((yield* call("ben", "GET", "/me/session-defaults")).body).toEqual({
          harness: null,
          byHarness: {},
        });
      }),
  );

  it.effect("refuses an agent or effort Mend does not know", () =>
    Effect.gen(function* () {
      const { defaults, call } = world();
      expect(
        (yield* call("anna", "PUT", "/me/session-defaults", { harness: "vim", byHarness: {} }))
          .status,
      ).toBe(400);
      expect(
        (yield* call("anna", "PUT", "/me/session-defaults", {
          harness: "codex",
          byHarness: { codex: { model: null, effort: "extreme" } },
        })).status,
      ).toBe(400);
      expect(defaults.size).toBe(0);
    }),
  );
});
