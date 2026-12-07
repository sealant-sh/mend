import { createHash } from "node:crypto";

import { PgClient } from "@effect/sql-pg";
import {
  CliAuthApproved,
  CliAuthRequestView,
  CliAuthStartView,
  DeviceView,
  MintedDevice,
  PairClaimResult,
  PairingView,
  cliAuthGroup,
  pairGroup,
  userDevicesGroup,
} from "@mend/api-contracts";
import { Auth, RegistrationPolicy } from "@mend/auth";
import { DevicesRepo, migrations, MendDB, SessionEmbedsRepo } from "@mend/db";
import { postgresTestConfig } from "@mend/db/testing";
import { makePublicNetwork, NetworkConfig, PublicOrigin } from "@mend/network";
import { layer } from "@mend/test-ci/effect-vitest";
import { ConfigProvider, Effect, Layer, Option, Redacted, Schema, String as Str } from "effect";
import { HttpRouter, HttpServer } from "effect/http";
import { HttpApi, HttpApiBuilder } from "effect/http-api";
import { SqlClient } from "effect/sql";
import { afterAll, beforeAll, describe, expect } from "vitest";

import { ExposureConfig } from "../exposure.ts";
import { RemovalFenceLayer } from "../removal-refusal.ts";
import { AuthMiddlewareLayer } from "./api-live.ts";
import { DevicePairingHandlers } from "./devices.ts";

const postgres = postgresTestConfig();
const database = `mend_device_token_${process.pid}_${Date.now()}`;
const databaseUrl = new URL(postgres.adminUrl);
databaseUrl.pathname = `/${database}`;
const origin = "http://localhost:3105";
const network = makePublicNetwork(Schema.decodeUnknownSync(PublicOrigin)(origin), []);
const config = ConfigProvider.layer(
  ConfigProvider.fromUnknown({
    DATABASE_URL: databaseUrl.toString(),
    BETTER_AUTH_SECRET: "disposable-device-token-test-secret-32-bytes",
    MEND_STATIC_TOKEN: "",
  }),
);
const databaseLayer = MendDB.layer.pipe(
  Layer.provideMerge(
    PgClient.layer({
      url: Redacted.make(databaseUrl.toString()),
      transformResultNames: Str.snakeToCamel,
      maxConnections: 2,
    }),
  ),
);
const services = Layer.mergeAll(Auth.layer, DevicesRepo.layer).pipe(
  Layer.provideMerge(databaseLayer),
  Layer.provideMerge(Layer.succeed(NetworkConfig, network)),
  Layer.provide(
    Layer.succeed(RegistrationPolicy, {
      decide: () => Effect.succeed({ kind: "bootstrap" }),
      registered: () => Effect.void,
    }),
  ),
  Layer.provide(config),
);
const admin = <A, E>(effect: Effect.Effect<A, E, SqlClient.SqlClient>) =>
  Effect.runPromise(
    effect.pipe(
      Effect.provide(PgClient.layer({ url: Redacted.make(postgres.adminUrl) })),
      Effect.scoped,
    ),
  );
const api = HttpApiBuilder.layer(
  HttpApi.make("mend").add(userDevicesGroup).add(pairGroup).add(cliAuthGroup).prefix("/api"),
).pipe(
  Layer.provide(DevicePairingHandlers.pipe(Layer.provide(ExposureConfig.layerTest))),
  Layer.provide(AuthMiddlewareLayer.pipe(Layer.provide(SessionEmbedsRepo.layerMemory))),
  Layer.provide(HttpServer.layerServices),
  Layer.provide(config),
  Layer.provide(RemovalFenceLayer),
);
let databaseCreated = false;

const makePairingApi = Effect.fn(function* () {
  const context = yield* Effect.context<Auth | DevicesRepo | NetworkConfig>();
  const { handler, dispose } = HttpRouter.toWebHandler(
    api.pipe(Layer.provide(Layer.succeedContext(context))),
    { disableLogger: true },
  );
  yield* Effect.addFinalizer(() => Effect.promise(dispose));
  const request = (token: string | null, method: string, path: string, body?: unknown) => {
    const headers = new Headers({ "content-type": "application/json" });
    if (token !== null) headers.set("authorization", `Bearer ${token}`);
    return Effect.promise(() =>
      handler(
        new Request(`${origin}/api${path}`, {
          method,
          headers,
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        }),
        context,
      ),
    );
  };
  const signup = Effect.fn(function* (email: string) {
    const response = yield* Effect.gen(function* () {
      const auth = yield* Auth;
      return yield* auth.handler(
        new Request(`${origin}/api/auth/sign-up/email`, {
          method: "POST",
          headers: { origin, "content-type": "application/json" },
          body: JSON.stringify({
            email,
            name: "Lifecycle owner",
            password: "disposable-device-lifecycle-password",
          }),
        }),
      );
    });
    expect(response.status).toBe(200);
    const account = Schema.decodeUnknownSync(
      Schema.Struct({ user: Schema.Struct({ id: Schema.String }) }),
    )(yield* Effect.promise(() => response.json()));
    const token = response.headers.get("set-auth-token");
    if (token === null) return yield* Effect.die("signup did not issue a browser bearer");
    return { userId: account.user.id, token };
  });
  return { request, signup };
});

/** The device routes over one handler, and a sign-up through real Auth. */
interface PairingApi {
  readonly request: (
    token: string | null,
    method: string,
    path: string,
    body?: unknown,
  ) => Effect.Effect<Response>;
  readonly signup: (
    email: string,
  ) => Effect.Effect<{ readonly userId: string; readonly token: string }, never, Auth>;
}

const withPairingApi = <A, E, R>(body: (fixture: PairingApi) => Effect.Effect<A, E, R>) =>
  Effect.flatMap(makePairingApi(), body).pipe(Effect.scoped);

const refusal = Effect.fn(function* (response: Response, status: number, tag: string) {
  expect(response.status).toBe(status);
  expect(yield* Effect.promise(() => response.json())).toEqual({ _tag: tag });
});

const cliRows = (userCode: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    return yield* sql`
        SELECT device_code_hash, approved_by, denied_at, collected_at
        FROM cli_auth_requests WHERE user_code = ${userCode}`;
  });

const devicesOf = (userId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    return yield* sql`
        SELECT id, name, platform, token_hash, revoked_at
        FROM device_tokens WHERE user_id = ${userId} ORDER BY name`;
  });

describe.skipIf(postgres.skip)("API-minted device tokens through real Auth and PostgreSQL", () => {
  beforeAll(async () => {
    await admin(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql.unsafe(`CREATE DATABASE ${database}`);
      }),
    );
    databaseCreated = true;
  });
  const seedWorld = Effect.fn(function* () {
    yield* Effect.forEach(
      Object.entries(migrations).toSorted(([a], [b]) => a.localeCompare(b)),
      ([, migration]) => migration,
    );
  });

  afterAll(async () => {
    {
      if (databaseCreated)
        await admin(
          Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            // Auth's pg pool can report disposal just before its idle sockets disconnect.
            const deadline = performance.now() + 5_000;
            for (;;) {
              const rows = yield* sql`SELECT pid FROM pg_stat_activity WHERE datname = ${database}`;
              if (rows.length === 0) break;
              if (performance.now() >= deadline)
                return yield* Effect.die("device token fixture connections did not close");
              yield* Effect.sleep("10 millis");
            }
            yield* sql.unsafe(`DROP DATABASE ${database}`);
          }),
        );
    }
  });

  const world = Layer.effectDiscard(seedWorld()).pipe(Layer.provideMerge(services));
  // Real PostgreSQL and Auth on the live clock: sessions, tokens and codes expire in real time.
  layer(world, { excludeTestServices: true })("with migrated storage", (it) => {
    it.effect.each(["manual", "pairing"] as const)(
      "authenticates two %s tokens independently and revokes only the selected device",
      (mode) =>
        Effect.gen(function* () {
          const context = yield* Effect.context<Auth | DevicesRepo | NetworkConfig>();
          const { handler, dispose } = HttpRouter.toWebHandler(
            api.pipe(Layer.provide(Layer.succeedContext(context))),
            { disableLogger: true },
          );
          yield* Effect.addFinalizer(() => Effect.promise(dispose));
          const signup = yield* Effect.gen(function* () {
            const auth = yield* Auth;
            return yield* auth.handler(
              new Request(`${origin}/api/auth/sign-up/email`, {
                method: "POST",
                headers: { origin, "content-type": "application/json" },
                body: JSON.stringify({
                  email: `${mode}@example.invalid`,
                  name: "Device owner",
                  password: "disposable-token-parity-password",
                }),
              }),
            );
          });
          expect(signup.status).toBe(200);
          const account = Schema.decodeUnknownSync(
            Schema.Struct({ user: Schema.Struct({ id: Schema.String }) }),
          )(yield* Effect.promise(() => signup.json()));
          const browserToken = signup.headers.get("set-auth-token");
          if (browserToken === null) throw new Error("signup did not issue a browser bearer");
          const send = (token: string, method = "GET", path = "/me/devices", body?: unknown) =>
            handler(
              new Request(`${origin}/api${path}`, {
                method,
                headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
                ...(body === undefined ? {} : { body: JSON.stringify(body) }),
              }),
              context,
            );
          const minted: Array<{ readonly token: string; readonly deviceId: string }> = [];
          for (const name of ["Phone", "Laptop"]) {
            if (mode === "manual") {
              const response = yield* Effect.promise(() =>
                send(browserToken, "POST", "/me/devices", {
                  name,
                  platform: "other",
                }),
              );
              expect(response.status).toBe(200);
              const device = Schema.decodeUnknownSync(MintedDevice)(
                yield* Effect.promise(() => response.json()),
              );
              minted.push({ token: device.token, deviceId: device.device.id });
            } else {
              const opened = yield* Effect.promise(() =>
                send(browserToken, "POST", "/me/devices/pairings"),
              );
              expect(opened.status).toBe(200);
              const pairing = Schema.decodeUnknownSync(PairingView)(
                yield* Effect.promise(() => opened.json()),
              );
              // The pairing code alone authorizes this public request; no browser credential follows it.
              const claimed = yield* Effect.promise(() =>
                handler(
                  new Request(`${origin}/api/pair`, {
                    method: "POST",
                    headers: { "content-type": "application/json" },
                    body: JSON.stringify({ code: pairing.code, name, platform: "android" }),
                  }),
                ),
              );
              expect(claimed.status).toBe(200);
              const device = Schema.decodeUnknownSync(PairClaimResult)(
                yield* Effect.promise(() => claimed.json()),
              );
              expect(device.user.id).toBe(account.user.id);
              minted.push({ token: device.token, deviceId: device.device.id });
            }
          }
          const [phone, laptop] = minted;
          if (phone === undefined || laptop === undefined)
            throw new Error("two devices were not minted");
          expect(phone.token).not.toBe(laptop.token);
          for (const device of minted) {
            const session = yield* Effect.gen(function* () {
              const auth = yield* Auth;
              return yield* auth.getSession(
                new Headers({ authorization: `Bearer ${device.token}` }),
              );
            });
            expect(Option.isSome(session)).toBe(true);
            if (Option.isNone(session)) throw new Error("API token did not authenticate");
            expect(session.value.user.id).toBe(account.user.id);
            expect(session.value.credential).toBe(`device:${device.deviceId}`);
            const rows = yield* Effect.gen(function* () {
              const sql = yield* SqlClient.SqlClient;
              return yield* sql`SELECT user_id, token_hash FROM device_tokens WHERE id = ${device.deviceId}`;
            });
            expect(rows).toEqual([
              {
                userId: account.user.id,
                tokenHash: createHash("sha256").update(device.token).digest("hex"),
              },
            ]);
            const listed = yield* Effect.promise(() => send(device.token));
            expect(listed.status).toBe(200);
            const devices = Schema.decodeUnknownSync(Schema.Array(DeviceView))(
              yield* Effect.promise(() => listed.json()),
            );
            expect(devices.map((entry) => entry.id).toSorted()).toEqual(
              minted.map((entry) => entry.deviceId).toSorted(),
            );
          }
          expect((yield* Effect.promise(() => send(`${phone.token}changed`))).status).toBe(401);
          expect(
            (yield* Effect.promise(() =>
              send(browserToken, "DELETE", `/me/devices/${phone.deviceId}`),
            )).status,
          ).toBe(200);
          expect((yield* Effect.promise(() => send(phone.token))).status).toBe(401);
          const remaining = yield* Effect.promise(() => send(laptop.token));
          expect(remaining.status).toBe(200);
          expect(
            Schema.decodeUnknownSync(Schema.Array(DeviceView))(
              yield* Effect.promise(() => remaining.json()),
            ).map((entry) => entry.id),
          ).toEqual([laptop.deviceId]);
        }),
    );

    it.effect(
      "opens, approves and collects a CLI credential once, authenticates it, and revokes only it",
      () =>
        Effect.gen(function* () {
          yield* withPairingApi(({ request, signup }) =>
            Effect.gen(function* () {
              const owner = yield* signup("cli-lifecycle@example.invalid");
              const other = yield* signup("cli-other@example.invalid");
              const opened = yield* request(null, "POST", "/cli/auth", {
                name: "  Work laptop  ",
                client: "vscode",
              });
              expect(opened.status).toBe(200);
              const start = Schema.decodeUnknownSync(CliAuthStartView)(
                yield* Effect.promise(() => opened.json()),
              );
              expect(start.deviceCode).toMatch(/^mdc_[A-Za-z0-9_-]{43}$/);
              expect(start.code).toMatch(/^[23456789ABCDEFGHJKMNPQRSTVWXYZ]{8}$/);
              expect(start.verifyPath).toBe(
                `/authorize?code=${start.code.slice(0, 4)}-${start.code.slice(4)}`,
              );
              expect(start.intervalSeconds).toBe(2);
              expect(start.expiresIn).toBeGreaterThan(0);
              expect(start.expiresIn).toBeLessThanOrEqual(600);
              expect(yield* cliRows(start.code)).toEqual([
                {
                  deviceCodeHash: createHash("sha256").update(start.deviceCode).digest("hex"),
                  approvedBy: null,
                  deniedAt: null,
                  collectedAt: null,
                },
              ]);
              const pollBody = { deviceCode: start.deviceCode };
              const pending = yield* request(null, "POST", "/cli/auth/token", pollBody);
              expect(pending.status).toBe(200);
              expect(yield* Effect.promise(() => pending.json())).toEqual({ status: "pending" });
              expect(yield* devicesOf(owner.userId)).toEqual([]);
              yield* refusal(
                yield* request(null, "POST", `/me/cli-auth/${start.code}/approve`),
                401,
                "Unauthorized",
              );
              yield* refusal(
                yield* request(null, "POST", `/me/cli-auth/${start.code}/deny`),
                401,
                "Unauthorized",
              );
              yield* refusal(
                yield* request(null, "POST", "/cli/auth/token", {
                  deviceCode: `${start.deviceCode}changed`,
                }),
                404,
                "CliAuthNotFound",
              );
              yield* refusal(
                yield* request(null, "POST", "/cli/auth/token", { deviceCode: start.code }),
                404,
                "CliAuthNotFound",
              );
              const grouped = `${start.code.slice(0, 4)}-${start.code.slice(4)}`.toLowerCase();
              const preview = yield* request(owner.token, "GET", `/me/cli-auth/${grouped}`);
              expect(preview.status).toBe(200);
              const view = Schema.decodeUnknownSync(CliAuthRequestView)(
                yield* Effect.promise(() => preview.json()),
              );
              expect(view).toMatchObject({
                code: start.code,
                name: "Work laptop",
                client: "vscode",
              });
              const approved = yield* request(
                owner.token,
                "POST",
                `/me/cli-auth/${grouped}/approve`,
              );
              expect(approved.status).toBe(200);
              expect(
                Schema.decodeUnknownSync(CliAuthRequestView)(
                  yield* Effect.promise(() => approved.json()),
                ),
              ).toMatchObject({
                code: start.code,
                name: "Work laptop",
                client: "vscode",
              });
              expect(yield* devicesOf(owner.userId)).toEqual([]);
              expect(yield* cliRows(start.code)).toEqual([
                {
                  deviceCodeHash: createHash("sha256").update(start.deviceCode).digest("hex"),
                  approvedBy: owner.userId,
                  deniedAt: null,
                  collectedAt: null,
                },
              ]);
              yield* refusal(
                yield* request(owner.token, "POST", `/me/cli-auth/${start.code}/approve`),
                410,
                "CliAuthSpent",
              );
              const collected = yield* request(null, "POST", "/cli/auth/token", pollBody);
              expect(collected.status).toBe(200);
              const credential = Schema.decodeUnknownSync(CliAuthApproved)(
                yield* Effect.promise(() => collected.json()),
              );
              expect(credential.user).toEqual({
                id: owner.userId,
                name: "Lifecycle owner",
                email: "cli-lifecycle@example.invalid",
              });
              expect(credential.device.name).toBe("Work laptop");
              expect(credential.token).toMatch(/^mdt_[A-Za-z0-9_-]{43}$/);
              const [collectedRow] = yield* cliRows(start.code);
              expect(collectedRow).toMatchObject({ approvedBy: owner.userId, deniedAt: null });
              expect(collectedRow?.collectedAt).toBeInstanceOf(Date);
              const stored = yield* devicesOf(owner.userId);
              expect(stored).toEqual([
                {
                  id: credential.device.id,
                  name: "Work laptop",
                  platform: "cli",
                  tokenHash: createHash("sha256").update(credential.token).digest("hex"),
                  revokedAt: null,
                },
              ]);
              const session = yield* Effect.gen(function* () {
                const auth = yield* Auth;
                return yield* auth.getSession(
                  new Headers({ authorization: `Bearer ${credential.token}` }),
                );
              });
              if (Option.isNone(session)) throw new Error("collected token did not authenticate");
              expect(session.value.user.id).toBe(owner.userId);
              expect(session.value.credential).toBe(`device:${credential.device.id}`);
              const listed = yield* request(credential.token, "GET", "/me/devices");
              expect(listed.status).toBe(200);
              expect(
                Schema.decodeUnknownSync(Schema.Array(DeviceView))(
                  yield* Effect.promise(() => listed.json()),
                ).map((row) => row.id),
              ).toEqual([credential.device.id]);
              yield* refusal(
                yield* request(null, "POST", "/cli/auth/token", pollBody),
                410,
                "CliAuthSpent",
              );
              expect(yield* devicesOf(owner.userId)).toEqual(stored);
              const foreign = yield* request(
                other.token,
                "DELETE",
                `/me/devices/${credential.device.id}`,
              );
              expect(foreign.status).toBe(404);
              expect(yield* Effect.promise(() => foreign.json())).toEqual({
                _tag: "NotFound",
                id: credential.device.id,
              });
              expect((yield* request(credential.token, "GET", "/me/devices")).status).toBe(200);
              const controlResponse = yield* request(owner.token, "POST", "/me/devices", {
                name: "Control phone",
                platform: "android",
              });
              expect(controlResponse.status).toBe(200);
              const control = Schema.decodeUnknownSync(MintedDevice)(
                yield* Effect.promise(() => controlResponse.json()),
              );
              expect(
                (yield* request(owner.token, "DELETE", `/me/devices/${credential.device.id}`))
                  .status,
              ).toBe(200);
              yield* refusal(
                yield* request(credential.token, "GET", "/me/devices"),
                401,
                "Unauthorized",
              );
              const remaining = yield* request(control.token, "GET", "/me/devices");
              expect(remaining.status).toBe(200);
              expect(
                Schema.decodeUnknownSync(Schema.Array(DeviceView))(
                  yield* Effect.promise(() => remaining.json()),
                ).map((row) => row.id),
              ).toEqual([control.device.id]);
            }),
          );
        }),
    );

    it.effect(
      "denies an actual CLI request without issuing a credential and refuses later decisions",
      () =>
        Effect.gen(function* () {
          yield* withPairingApi(({ request, signup }) =>
            Effect.gen(function* () {
              const owner = yield* signup("cli-denied@example.invalid");
              const opened = yield* request(null, "POST", "/cli/auth", {
                name: "Denied machine",
                client: "cli",
              });
              expect(opened.status).toBe(200);
              const start = Schema.decodeUnknownSync(CliAuthStartView)(
                yield* Effect.promise(() => opened.json()),
              );
              const denied = yield* request(owner.token, "POST", `/me/cli-auth/${start.code}/deny`);
              expect(denied.status).toBe(200);
              expect(
                Schema.decodeUnknownSync(CliAuthRequestView)(
                  yield* Effect.promise(() => denied.json()),
                ),
              ).toMatchObject({
                code: start.code,
                name: "Denied machine",
                client: "cli",
              });
              yield* refusal(
                yield* request(null, "POST", "/cli/auth/token", { deviceCode: start.deviceCode }),
                403,
                "CliAuthDenied",
              );
              for (const suffix of ["", "/approve", "/deny"]) {
                yield* refusal(
                  yield* request(
                    owner.token,
                    suffix === "" ? "GET" : "POST",
                    `/me/cli-auth/${start.code}${suffix}`,
                  ),
                  410,
                  "CliAuthSpent",
                );
              }
              const [row] = yield* cliRows(start.code);
              expect(row).toMatchObject({ approvedBy: null, collectedAt: null });
              expect(row?.deniedAt).toBeInstanceOf(Date);
              expect(yield* devicesOf(owner.userId)).toEqual([]);
            }),
          );
        }),
    );

    it.effect.each(["pending", "approved"] as const)(
      "expires a genuinely opened %s CLI request before collection without issuing a credential",
      (state) =>
        Effect.gen(function* () {
          yield* withPairingApi(({ request, signup }) =>
            Effect.gen(function* () {
              const owner = yield* signup(`cli-expired-${state}@example.invalid`);
              const opened = yield* request(null, "POST", "/cli/auth", {
                name: "Expired machine",
                client: "cli",
              });
              expect(opened.status).toBe(200);
              const start = Schema.decodeUnknownSync(CliAuthStartView)(
                yield* Effect.promise(() => opened.json()),
              );
              if (state === "approved") {
                const approval = yield* request(
                  owner.token,
                  "POST",
                  `/me/cli-auth/${start.code}/approve`,
                );
                expect(approval.status).toBe(200);
              }
              // Native Date owns expiry in the real repository. Arrange only this issued row's deadline,
              // not the route transition or a global clock; every decision below uses the actual route.
              const changed = yield* Effect.gen(function* () {
                const sql = yield* SqlClient.SqlClient;
                return yield* sql`UPDATE cli_auth_requests SET expires_at = now() - interval '1 minute' WHERE user_code = ${start.code} RETURNING user_code`;
              });
              expect(changed).toEqual([{ userCode: start.code }]);
              for (const suffix of ["", "/approve", "/deny"]) {
                yield* refusal(
                  yield* request(
                    owner.token,
                    suffix === "" ? "GET" : "POST",
                    `/me/cli-auth/${start.code}${suffix}`,
                  ),
                  410,
                  "CliAuthSpent",
                );
              }
              yield* refusal(
                yield* request(null, "POST", "/cli/auth/token", { deviceCode: start.deviceCode }),
                410,
                "CliAuthSpent",
              );
              expect(yield* cliRows(start.code)).toEqual([
                {
                  deviceCodeHash: createHash("sha256").update(start.deviceCode).digest("hex"),
                  approvedBy: state === "approved" ? owner.userId : null,
                  deniedAt: null,
                  collectedAt: null,
                },
              ]);
              expect(yield* devicesOf(owner.userId)).toEqual([]);
              yield* refusal(
                yield* request(owner.token, "GET", "/me/cli-auth/NOSUCHXX"),
                404,
                "CliAuthNotFound",
              );
            }),
          );
        }),
    );

    it.effect(
      "claims an actual pairing only once and distinguishes expired and unknown codes",
      () =>
        Effect.gen(function* () {
          yield* withPairingApi(({ request, signup }) =>
            Effect.gen(function* () {
              const owner = yield* signup("pair-lifecycle@example.invalid");
              yield* refusal(
                yield* request(null, "POST", "/me/devices/pairings"),
                401,
                "Unauthorized",
              );
              const opened = yield* request(owner.token, "POST", "/me/devices/pairings");
              expect(opened.status).toBe(200);
              const pairing = Schema.decodeUnknownSync(PairingView)(
                yield* Effect.promise(() => opened.json()),
              );
              const claimBody = {
                code: pairing.code.toLowerCase(),
                name: "  Paired phone  ",
                platform: "ios",
              };
              const claimed = yield* request(null, "POST", "/pair", claimBody);
              expect(claimed.status).toBe(200);
              const credential = Schema.decodeUnknownSync(PairClaimResult)(
                yield* Effect.promise(() => claimed.json()),
              );
              expect(credential.user.id).toBe(owner.userId);
              expect(credential.device.name).toBe("Paired phone");
              expect(credential.url).toBe(origin);
              yield* refusal(
                yield* request(null, "POST", "/pair", claimBody),
                410,
                "PairingCodeSpent",
              );
              const next = yield* request(owner.token, "POST", "/me/devices/pairings");
              expect(next.status).toBe(200);
              const expired = Schema.decodeUnknownSync(PairingView)(
                yield* Effect.promise(() => next.json()),
              );
              const changed = yield* Effect.gen(function* () {
                const sql = yield* SqlClient.SqlClient;
                return yield* sql`UPDATE pairing_codes SET expires_at = now() - interval '1 minute' WHERE code = ${expired.code} RETURNING code`;
              });
              expect(changed).toEqual([{ code: expired.code }]);
              yield* refusal(
                yield* request(null, "POST", "/pair", { ...claimBody, code: expired.code }),
                410,
                "PairingCodeSpent",
              );
              yield* refusal(
                yield* request(null, "POST", "/pair", { ...claimBody, code: "NOSUCHXX" }),
                404,
                "PairingCodeNotFound",
              );
              expect((yield* devicesOf(owner.userId)).map((row) => row.id)).toEqual([
                credential.device.id,
              ]);
            }),
          );
        }),
    );
  });
});
