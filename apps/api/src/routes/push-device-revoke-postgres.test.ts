import { PgClient } from "@effect/sql-pg";
import {
  devicesGroup,
  PairClaimResult,
  PairingView,
  pairGroup,
  userDevicesGroup,
} from "@mend/api-contracts";
import { Auth, RegistrationPolicy } from "@mend/auth";
import {
  DevicesRepo,
  migrations,
  NotificationSettingsRepo,
  PushDevicesRepo,
  MendDB,
  SessionEmbedsRepo,
} from "@mend/db";
import { postgresTestConfig } from "@mend/db/testing";
import { pushTargets } from "@mend/jobs";
import { makePublicNetwork, NetworkConfig, PublicOrigin } from "@mend/network";
import { layer } from "@mend/test-ci/effect-vitest";
import { ConfigProvider, Effect, Layer, Redacted, Schema, String as Str } from "effect";
import { HttpRouter, HttpServer } from "effect/http";
import { HttpApi, HttpApiBuilder } from "effect/http-api";
import { SqlClient } from "effect/sql";
import type { SqlError } from "effect/sql/SqlError";
import { afterAll, beforeAll, describe, expect } from "vitest";

import { ExposureConfig } from "../exposure.ts";
import { RemovalFenceLayer } from "../removal-refusal.ts";
import { AuthMiddlewareLayer, DevicesHandlers } from "./api-live.ts";
import { DevicePairingHandlers } from "./devices.ts";

const postgres = postgresTestConfig();
const database = `mend_push_revoke_${process.pid}_${Date.now()}`;
const databaseUrl = new URL(postgres.adminUrl);
databaseUrl.pathname = `/${database}`;
const origin = "http://localhost:3105";
const STATIC_TOKEN = "disposable-push-revoke-static-token";
const network = makePublicNetwork(Schema.decodeUnknownSync(PublicOrigin)(origin), []);
const config = ConfigProvider.layer(
  ConfigProvider.fromUnknown({
    DATABASE_URL: databaseUrl.toString(),
    BETTER_AUTH_SECRET: "disposable-push-revoke-test-secret-32-bytes",
    MEND_STATIC_TOKEN: STATIC_TOKEN,
  }),
);
const databaseLayer = MendDB.layer.pipe(
  Layer.provideMerge(
    PgClient.layer({
      url: Redacted.make(databaseUrl.toString()),
      transformResultNames: Str.snakeToCamel,
      maxConnections: 4,
    }),
  ),
);
const services = Layer.mergeAll(
  Auth.layer,
  DevicesRepo.layer,
  PushDevicesRepo.layer,
  NotificationSettingsRepo.layer,
).pipe(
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
const query = <A>(statement: (sql: SqlClient.SqlClient) => Effect.Effect<A, SqlError>) =>
  Effect.flatMap(SqlClient.SqlClient, statement);
const api = HttpApiBuilder.layer(
  HttpApi.make("mend").add(userDevicesGroup).add(pairGroup).add(devicesGroup).prefix("/api"),
).pipe(
  Layer.provide(DevicePairingHandlers.pipe(Layer.provide(ExposureConfig.layerTest))),
  Layer.provide(DevicesHandlers),
  Layer.provide(AuthMiddlewareLayer.pipe(Layer.provide(SessionEmbedsRepo.layerMemory))),
  Layer.provide(HttpServer.layerServices),
  Layer.provide(config),
  Layer.provide(RemovalFenceLayer),
);
let databaseCreated = false;
let send: (bearer: string, method: string, path: string, body?: unknown) => Promise<Response>;

const storedOf = (...tokens: ReadonlyArray<string>) =>
  query(
    (sql) => sql<{ readonly token: string }>`SELECT token FROM push_devices ORDER BY token`,
  ).pipe(
    Effect.map((rows) => rows.map((row) => row.token).filter((token) => tokens.includes(token))),
  );

const notifiedTokens = (ownerUserId: string) =>
  Effect.gen(function* () {
    const targets = yield* pushTargets(
      yield* PushDevicesRepo,
      yield* NotificationSettingsRepo,
      { ownerUserId, sharedControlEnabledAt: null, sharedControlUserIds: [] },
      null,
      { kind: "finished", slackThread: null },
    );
    return targets.map((device) => device.token).toSorted();
  });

interface Account {
  readonly id: string;
  readonly browser: string;
}

const signUp = Effect.fn(function* (name: string) {
  const response = yield* Effect.gen(function* () {
    const auth = yield* Auth;
    return yield* auth.handler(
      new Request(`${origin}/api/auth/sign-up/email`, {
        method: "POST",
        headers: { origin, "content-type": "application/json" },
        body: JSON.stringify({
          email: `${name}@example.invalid`,
          name,
          password: "disposable-push-revoke-password",
        }),
      }),
    );
  });
  expect(response.status).toBe(200);
  const id = Schema.decodeUnknownSync(
    Schema.Struct({ user: Schema.Struct({ id: Schema.String }) }),
  )(yield* Effect.promise(() => response.json())).user.id;
  const browser = response.headers.get("set-auth-token");
  if (browser === null) throw new Error("signup did not issue a browser bearer");
  return { id, browser };
});

const pair = async (account: Account, name: string) => {
  const opened = await send(account.browser, "POST", "/me/devices/pairings");
  expect(opened.status).toBe(200);
  const pairing = Schema.decodeUnknownSync(PairingView)(await opened.json());
  const claimed = await send("", "POST", "/pair", { code: pairing.code, name, platform: "ios" });
  expect(claimed.status).toBe(200);
  return Schema.decodeUnknownSync(PairClaimResult)(await claimed.json());
};

const registerPush = (bearer: string, push: string) =>
  send(bearer, "POST", "/devices", { token: push, platform: "ios" });

const revoke = (account: Account, phone: PairClaimResult) =>
  send(account.browser, "DELETE", `/me/devices/${phone.device.id}`);

const holdTransaction = async (
  statement: (sql: SqlClient.SqlClient) => Effect.Effect<unknown, SqlError>,
) => {
  const opened = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const committed = Effect.runPromise(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql.withTransaction(
        Effect.gen(function* () {
          yield* statement(sql);
          opened.resolve();
          yield* Effect.promise(() => release.promise);
        }),
      );
    }).pipe(
      Effect.provide(
        PgClient.layer({ url: Redacted.make(databaseUrl.toString()), maxConnections: 1 }),
      ),
      Effect.scoped,
    ),
  );
  await Promise.race([opened.promise, committed]);
  return () => {
    release.resolve();
    return committed;
  };
};

const lockWaiters = Effect.fn(function* (count: number, settled: Promise<unknown>) {
  let finished = false;
  const finish = () => {
    finished = true;
  };
  void settled.then(finish, finish);
  const deadline = performance.now() + 5_000;
  for (;;) {
    const [row] = yield* query(
      (sql) => sql<{ readonly waiting: number }>`
        SELECT count(*)::int AS waiting FROM pg_stat_activity
        WHERE datname = ${database} AND wait_event_type = 'Lock'`,
    );
    if (finished || (row?.waiting ?? 0) >= count) return;
    if (performance.now() >= deadline) throw new Error(`${count} lock waiters never appeared`);
    yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 10)));
  }
});

const withoutTriggers = (
  statement: (sql: SqlClient.SqlClient) => Effect.Effect<unknown, SqlError>,
) =>
  query((sql) =>
    sql.withTransaction(
      Effect.gen(function* () {
        yield* sql`SET LOCAL session_replication_role = replica`;
        yield* statement(sql);
      }),
    ),
  );

describe.skipIf(postgres.skip)(
  "a revoked device's push token, through real Auth and PostgreSQL",
  () => {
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
      const context = yield* Effect.context<
        Auth | DevicesRepo | NetworkConfig | PushDevicesRepo | NotificationSettingsRepo
      >();
      const { handler, dispose } = HttpRouter.toWebHandler(
        api.pipe(Layer.provide(Layer.succeedContext(context))),
        { disableLogger: true },
      );
      yield* Effect.addFinalizer(() => Effect.promise(dispose));
      send = (bearer, method, path, body) =>
        handler(
          new Request(`${origin}/api${path}`, {
            method,
            headers: {
              ...(bearer === "" ? {} : { authorization: `Bearer ${bearer}` }),
              "content-type": "application/json",
            },
            ...(body === undefined ? {} : { body: JSON.stringify(body) }),
          }),
          context,
        );
    });

    afterAll(async () => {
      {
        if (databaseCreated)
          await admin(
            Effect.gen(function* () {
              const sql = yield* SqlClient.SqlClient;
              const deadline = performance.now() + 5_000;
              for (;;) {
                const rows =
                  yield* sql`SELECT pid FROM pg_stat_activity WHERE datname = ${database}`;
                if (rows.length === 0) break;
                if (performance.now() >= deadline)
                  return yield* Effect.die("push revoke fixture connections did not close");
                yield* Effect.sleep("10 millis");
              }
              yield* sql.unsafe(`DROP DATABASE ${database}`);
            }),
          );
      }
    });

    const world = Layer.effectDiscard(seedWorld()).pipe(Layer.provideMerge(services));
    // Real PostgreSQL and Auth on the live clock: sessions and pairings expire in real time.
    layer(world, { excludeTestServices: true })("with migrated storage", (it) => {
      it.effect(
        "drops the token a paired phone registered once that phone is revoked, and stops ringing it",
        () =>
          Effect.gen(function* () {
            const owner = yield* signUp("push-owner");
            const revoked = yield* Effect.promise(() => pair(owner, "Revoked phone"));
            const kept = yield* Effect.promise(() => pair(owner, "Kept phone"));
            const revokedPush = "ExponentPushToken[revoked-phone-push]";
            const keptPush = "ExponentPushToken[kept-phone-push]";
            expect(
              (yield* Effect.promise(() => registerPush(revoked.token, revokedPush))).status,
            ).toBe(200);
            expect((yield* Effect.promise(() => registerPush(kept.token, keptPush))).status).toBe(
              200,
            );
            expect(yield* notifiedTokens(owner.id)).toEqual([keptPush, revokedPush].toSorted());

            expect((yield* Effect.promise(() => revoke(owner, revoked))).status).toBe(200);
            expect(
              (yield* Effect.promise(() => send(revoked.token, "GET", "/me/devices"))).status,
            ).toBe(401);

            expect.soft(yield* storedOf(revokedPush, keptPush)).toEqual([keptPush]);
            expect.soft(yield* notifiedTokens(owner.id)).toEqual([keptPush]);
          }),
      );

      it.effect("forgets the phone an older app unpairs by naming its push token in the URL", () =>
        Effect.gen(function* () {
          const owner = yield* signUp("push-older-app");
          const phone = yield* Effect.promise(() => pair(owner, "Older app"));
          const push = "ExponentPushToken[older-app-push]";
          expect((yield* Effect.promise(() => registerPush(phone.token, push))).status).toBe(200);

          const unpaired = yield* Effect.promise(() =>
            send(phone.token, "DELETE", `/devices/${encodeURIComponent(push)}`),
          );

          expect(unpaired.status).toBe(204);
          expect(yield* storedOf(push)).toEqual([]);
          expect(yield* notifiedTokens(owner.id)).toEqual([]);
        }),
      );

      it.effect(
        "takes a push token only from a paired phone, never a browser sign-in or the machine token",
        () =>
          Effect.gen(function* () {
            const operator = yield* signUp("push-operator");
            yield* query(
              (sql) =>
                sql`INSERT INTO instance_roles (user_id, role) VALUES (${operator.id}, 'operator')`,
            );
            const browserPush = "ExponentPushToken[browser-push]";
            const machinePush = "ExponentPushToken[machine-push]";

            expect(
              (yield* Effect.promise(() => registerPush(operator.browser, browserPush))).status,
            ).toBe(403);
            expect(
              (yield* Effect.promise(() => registerPush(STATIC_TOKEN, machinePush))).status,
            ).toBe(403);
            expect(yield* storedOf(browserPush, machinePush)).toEqual([]);
          }),
      );

      it.effect("drops a token registered while the revoke waited on it", () =>
        Effect.gen(function* () {
          const owner = yield* signUp("push-race-register-first");
          const phone = yield* Effect.promise(() => pair(owner, "Racing phone"));
          const push = "ExponentPushToken[register-first]";

          const commit = yield* Effect.promise(() =>
            holdTransaction((sql) => sql`LOCK TABLE push_devices IN SHARE MODE`),
          );
          const registering = registerPush(phone.token, push);
          yield* lockWaiters(1, registering);
          const revoking = revoke(owner, phone);
          yield* lockWaiters(2, revoking);
          yield* Effect.promise(() => commit());

          expect((yield* Effect.promise(() => registering)).status).toBe(200);
          expect((yield* Effect.promise(() => revoking)).status).toBe(200);
          expect(yield* storedOf(push)).toEqual([]);
          expect(yield* notifiedTokens(owner.id)).toEqual([]);
        }),
      );

      it.effect("refuses a token whose phone is revoked while it registers, and keeps none", () =>
        Effect.gen(function* () {
          const owner = yield* signUp("push-race-revoke-first");
          const phone = yield* Effect.promise(() => pair(owner, "Racing phone"));
          const first = "ExponentPushToken[revoke-first-a]";
          const second = "ExponentPushToken[revoke-first-b]";
          expect((yield* Effect.promise(() => registerPush(phone.token, first))).status).toBe(200);

          const commit = yield* Effect.promise(() =>
            holdTransaction(
              (sql) =>
                sql`UPDATE device_tokens SET revoked_at = now() WHERE id = ${phone.device.id}`,
            ),
          );
          const registering = registerPush(phone.token, second);
          yield* lockWaiters(1, registering);
          yield* Effect.promise(() => commit());

          expect((yield* Effect.promise(() => registering)).status).toBe(401);
          expect(yield* storedOf(first, second)).toEqual([]);
          expect(yield* notifiedTokens(owner.id)).toEqual([]);
        }),
      );

      it.effect(
        "refuses a token whose account is deactivated while it registers, and keeps none",
        () =>
          Effect.gen(function* () {
            const leaving = yield* signUp("push-race-deactivate-first");
            const phone = yield* Effect.promise(() => pair(leaving, "Racing phone"));
            const first = "ExponentPushToken[deactivate-first-a]";
            const second = "ExponentPushToken[deactivate-first-b]";
            expect((yield* Effect.promise(() => registerPush(phone.token, first))).status).toBe(
              200,
            );

            const commit = yield* Effect.promise(() =>
              holdTransaction(
                (sql) => sql`UPDATE "user" SET "deactivatedAt" = now() WHERE id = ${leaving.id}`,
              ),
            );
            const registering = registerPush(phone.token, second);
            yield* lockWaiters(1, registering);
            yield* Effect.promise(() => commit());

            expect((yield* Effect.promise(() => registering)).status).toBe(401);
            expect(yield* storedOf(first, second)).toEqual([]);
          }),
      );

      it.effect(
        "moves a token to the phone that registers it last, where the old phone's revoke cannot reach it",
        () =>
          Effect.gen(function* () {
            const first = yield* signUp("push-first-owner");
            const second = yield* signUp("push-second-owner");
            const firstPhone = yield* Effect.promise(() => pair(first, "First phone"));
            const secondPhone = yield* Effect.promise(() => pair(second, "Second phone"));
            const push = "ExponentPushToken[moving-push]";
            expect((yield* Effect.promise(() => registerPush(firstPhone.token, push))).status).toBe(
              200,
            );
            expect(
              (yield* Effect.promise(() => registerPush(secondPhone.token, push))).status,
            ).toBe(200);
            expect(yield* notifiedTokens(first.id)).toEqual([]);
            expect(yield* notifiedTokens(second.id)).toEqual([push]);

            expect((yield* Effect.promise(() => revoke(first, firstPhone))).status).toBe(200);
            expect(yield* notifiedTokens(second.id)).toEqual([push]);

            expect((yield* Effect.promise(() => revoke(second, secondPhone))).status).toBe(200);
            expect(yield* storedOf(push)).toEqual([]);
          }),
      );

      it.effect(
        "drops the tokens of an account whose devices are all revoked, and of an account deactivated",
        () =>
          Effect.gen(function* () {
            const bulk = yield* signUp("push-bulk-revoked");
            const pushes = ["ExponentPushToken[bulk-a]", "ExponentPushToken[bulk-b]"];
            for (const push of pushes) {
              expect(
                (yield* Effect.promise(() =>
                  pair(bulk, push).then((phone) => registerPush(phone.token, push)),
                )).status,
              ).toBe(200);
            }
            yield* Effect.flatMap(DevicesRepo, (devices) => devices.revokeAllForUser(bulk.id));
            expect(yield* storedOf(...pushes)).toEqual([]);

            const leaving = yield* signUp("push-deactivated");
            const leavingPush = "ExponentPushToken[deactivated]";
            expect(
              (yield* Effect.promise(() =>
                pair(leaving, "Phone").then((phone) => registerPush(phone.token, leavingPush)),
              )).status,
            ).toBe(200);
            yield* query(
              (sql) => sql`UPDATE "user" SET "deactivatedAt" = now() WHERE id = ${leaving.id}`,
            );
            expect(yield* storedOf(leavingPush)).toEqual([]);
          }),
      );

      it.effect(
        "never rings a token left behind by a revoke or a deactivation that skipped the drop",
        () =>
          Effect.gen(function* () {
            const owner = yield* signUp("push-stale-revoked");
            const stale = yield* Effect.promise(() => pair(owner, "Stale phone"));
            const kept = yield* Effect.promise(() => pair(owner, "Kept phone"));
            const stalePush = "ExponentPushToken[stale-revoked]";
            const keptPush = "ExponentPushToken[stale-kept]";
            expect((yield* Effect.promise(() => registerPush(stale.token, stalePush))).status).toBe(
              200,
            );
            expect((yield* Effect.promise(() => registerPush(kept.token, keptPush))).status).toBe(
              200,
            );
            yield* withoutTriggers(
              (sql) =>
                sql`UPDATE device_tokens SET revoked_at = now() WHERE id = ${stale.device.id}`,
            );
            expect(yield* storedOf(stalePush)).toEqual([stalePush]);
            expect(yield* notifiedTokens(owner.id)).toEqual([keptPush]);

            const leaving = yield* signUp("push-stale-deactivated");
            const leavingPush = "ExponentPushToken[stale-deactivated]";
            expect(
              (yield* Effect.promise(() =>
                pair(leaving, "Phone").then((phone) => registerPush(phone.token, leavingPush)),
              )).status,
            ).toBe(200);
            yield* withoutTriggers(
              (sql) => sql`UPDATE "user" SET "deactivatedAt" = now() WHERE id = ${leaving.id}`,
            );
            expect(yield* storedOf(leavingPush)).toEqual([leavingPush]);
            expect(yield* notifiedTokens(leaving.id)).toEqual([]);
          }),
      );
    });
  },
);
