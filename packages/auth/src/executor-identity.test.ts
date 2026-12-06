import { createHash, createPublicKey, randomBytes, verify } from "node:crypto";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { MigratorLayer, PgLayer } from "@mend/db";
import { postgresTestConfig } from "@mend/db/testing";
import { MendKeysConfig, SecretCipher } from "@mend/store";
import { it, layer } from "@mend/test-ci/effect-vitest";
import { type Config, ConfigProvider, Context, Effect, Layer, Redacted, Schema } from "effect";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, vi } from "vitest";

import { ExecutorIdentity } from "./executor-identity.ts";

const postgres = postgresTestConfig();
const database = `mend_executor_identity_${process.pid}_${Date.now()}`;
const databaseURL = new URL(postgres.adminUrl);
databaseURL.pathname = `/${database}`;
const admin = new Pool({ connectionString: postgres.adminUrl, connectionTimeoutMillis: 2000 });
const pool = new Pool({ connectionString: databaseURL.href });
const root = await mkdtemp(join(tmpdir(), "exrun-identity-test-"));
const config = ConfigProvider.layer(
  ConfigProvider.fromUnknown({
    DATABASE_URL: databaseURL.href,
    MEND_EXECUTOR_CALLBACK_HOST: "mend.test",
  }),
);
const live = () =>
  ExecutorIdentity.layer.pipe(
    Layer.provide(SecretCipher.layer.pipe(Layer.provide(MendKeysConfig.layerFor(root)))),
    Layer.provide(config),
  );
/**
 * Two Mend servers' identity providers: independent service instances and pools, each built with
 * a memo map of its own, sharing only the persisted state, as separate servers do.
 */
class Servers extends Context.Service<
  Servers,
  {
    readonly first: Context.Context<ExecutorIdentity>;
    readonly second: Context.Context<ExecutorIdentity>;
  }
>()("@mend/auth/test/executor-identity/Servers") {}
const server = Effect.gen(function* () {
  const scope = yield* Effect.scope;
  return yield* Layer.buildWithMemoMap(live(), yield* Layer.makeMemoMap, scope);
});
const servers: Layer.Layer<Servers, Config.ConfigError> = Layer.effect(
  Servers,
  Effect.all({ first: server, second: server }),
);
const org = "identity-fixture";
const account = "person-fixture";
const secret = Redacted.make(randomBytes(32).toString("base64url"));
/** `effect` on the first server, or on the second. */
const onServer = <A, E>(effect: Effect.Effect<A, E, ExecutorIdentity>, other = false) =>
  Effect.flatMap(Servers, (both) =>
    effect.pipe(Effect.provideContext(other ? both.second : both.first)),
  );
const run = <A, E>(effect: Effect.Effect<A, E, ExecutorIdentity>) => onServer(effect);
const call = (request: Request, other = false) =>
  onServer(
    Effect.flatMap(ExecutorIdentity, (service) => service.handle(request)),
    other,
  );
let created = false;
let issuer: string;
let clientId: string;
const authorization = () => {
  const url = new URL(`${issuer}/oauth2/authorize`);
  url.search = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: "http://executor.localhost:4400/api/auth/callback/sso",
    scope: "openid email profile",
    state: randomBytes(20).toString("hex"),
    nonce: randomBytes(20).toString("hex"),
  }).toString();
  return url.href;
};
const request = (url: string, ticket?: string, cookie?: string) =>
  new Request(url, {
    headers: {
      Accept: "text/html",
      ...(ticket === undefined ? {} : { "x-mend-link-ticket": ticket }),
      ...(cookie === undefined ? {} : { Cookie: cookie }),
    },
  });
const ticket = async (url: string, expired = false) => {
  const value = randomBytes(32).toString("base64url");
  await pool.query(
    "INSERT INTO executor_identity.link_tickets(digest,organization_id,user_id,authorize_url,expires_at) VALUES($1,$2,$3,$4,now()+($5::int * interval '1 second'))",
    [createHash("sha256").update(value).digest("hex"), org, account, url, expired ? -1 : 30],
  );
  return value;
};

describe.skipIf(postgres.skip)("private Executor provider through migrated PostgreSQL", () => {
  beforeAll(async () => {
    await admin.query(`CREATE DATABASE ${database}`);
    created = true;
    await Effect.runPromise(
      Layer.build(MigratorLayer.pipe(Layer.provide(PgLayer), Layer.provide(config))).pipe(
        Effect.scoped,
      ),
    );
    await pool.query(
      'INSERT INTO public."user"(id,name,email,"emailVerified","createdAt","updatedAt") VALUES($1,\'Mend person\',\'real@example.invalid\',true,now(),now())',
      [account],
    );
    await pool.query("INSERT INTO public.organizations(id,name) VALUES($1,'Identity fixture')", [
      org,
    ]);
    await pool.query(
      "INSERT INTO public.organization_members(organization_id,user_id,role) VALUES($1,$2,'member')",
      [org, account],
    );
  });
  const seedWorld = Effect.fn(function* () {
    const settings = yield* run(
      Effect.flatMap(ExecutorIdentity, (service) => service.prepare(org, secret)),
    );
    clientId = settings.clientId;
    issuer = settings.discovery.replace("/.well-known/openid-configuration", "");
  });
  afterAll(async () => {
    await pool.end();
    try {
      if (created) {
        // Pool.end() can resolve before its clients finish disconnecting from PostgreSQL.
        await vi.waitFor(
          async () => {
            const connections = await admin.query(
              "SELECT pid,application_name,state FROM pg_stat_activity WHERE datname=$1",
              [database],
            );
            expect(connections.rows).toEqual([]);
          },
          { timeout: 5000 },
        );
        await admin.query(`DROP DATABASE ${database}`);
      }
    } finally {
      await admin.end();
      await readdir(root);
      await rm(root, { recursive: true });
    }
  });

  const world = Layer.effectDiscard(seedWorld()).pipe(Layer.provideMerge(servers));
  // Real PostgreSQL on the live clock: tickets and sessions expire in real time.
  layer(world, { excludeTestServices: true })("on two servers", (it) => {
    it.effect("uses synthetic verified identities, real stored sessions and signed tokens", () =>
      Effect.gen(function* () {
        const url = authorization();
        const returned = new URL(
          yield* run(
            Effect.flatMap(ExecutorIdentity, (service) => service.authorize(org, account, url)),
          ),
        );
        const form = new URLSearchParams({
          grant_type: "authorization_code",
          client_id: clientId,
          client_secret: Redacted.value(secret),
          redirect_uri: "http://executor.localhost:4400/api/auth/callback/sso",
          code: returned.searchParams.get("code") ?? "",
        });
        const response = yield* call(
          new Request(`${issuer}/oauth2/token`, {
            method: "POST",
            headers: { "content-type": "application/x-www-form-urlencoded" },
            body: form,
          }),
        );
        expect(response.status).toBe(200);
        const answer = Schema.decodeUnknownSync(Schema.Struct({ id_token: Schema.String }))(
          yield* Effect.promise(() => response.json()),
        );
        const encoded = answer.id_token.split(".")[1];
        expect(encoded).toBeDefined();
        const claims = Schema.decodeUnknownSync(
          Schema.Struct({
            sub: Schema.String,
            email: Schema.String,
            email_verified: Schema.Boolean,
          }),
        )(JSON.parse(Buffer.from(encoded ?? "", "base64url").toString("utf8")));
        expect(claims).toEqual({
          sub: account,
          email: `${account}@${org}.people.mend.invalid`,
          email_verified: true,
        });
        expect(
          (yield* Effect.promise(() =>
            pool.query('SELECT email FROM public."user" WHERE id=$1', [account]),
          )).rows[0]?.email,
        ).toBe("real@example.invalid");
        expect(
          (yield* Effect.promise(() =>
            pool.query(
              'SELECT count(*)::int AS n FROM executor_identity.session WHERE "userId"=$1',
              [account],
            ),
          )).rows[0]?.n,
        ).toBeGreaterThan(0);
        const keysResponse = yield* call(new Request(`${issuer}/jwks`));
        expect(keysResponse.status).toBe(200);
        const keys = Schema.decodeUnknownSync(
          Schema.Struct({
            keys: Schema.Array(
              Schema.Struct({ kty: Schema.Literal("RSA"), n: Schema.String, e: Schema.String }),
            ),
          }),
        )(yield* Effect.promise(() => keysResponse.json()));
        const key = keys.keys[0];
        if (key === undefined) throw new Error("Provider did not publish its signing key");
        const parts = answer.id_token.split(".");
        expect(
          verify(
            "RSA-SHA256",
            Buffer.from(`${parts[0]}.${parts[1]}`),
            createPublicKey({ key, format: "jwk" }),
            Buffer.from(parts[2] ?? "", "base64url"),
          ),
        ).toBe(true);
      }),
    );
    it.effect(
      "consumes a ticket once across independent servers, and rejects cookie fallback",
      () =>
        Effect.gen(function* () {
          const url = authorization();
          const value = yield* Effect.promise(() => ticket(url));
          const responses = yield* Effect.all(
            [call(request(url, value)), call(request(url, value), true)],
            { concurrency: "unbounded" },
          );
          expect(responses.map((r) => r.status).toSorted((a, b) => a - b)).toEqual([302, 401]);
          const cookie = responses.find((r) => r.status === 302)?.headers.get("set-cookie") ?? "";
          expect((yield* call(request(authorization(), undefined, cookie))).status).toBe(401);
          expect((yield* call(request(url, value))).status).toBe(401);
        }),
    );
    it.effect(
      "spends mismatched and expired tickets, rechecks membership and bounds private routes",
      () =>
        Effect.gen(function* () {
          const url = authorization();
          const mismatch = yield* Effect.promise(() => ticket(url));
          expect((yield* call(request(url + "&prompt=login", mismatch))).status).toBe(401);
          expect((yield* call(request(url, mismatch))).status).toBe(401);
          expect(
            (yield* call(request(url, yield* Effect.promise(() => ticket(url, true))))).status,
          ).toBe(401);
          const value = yield* Effect.promise(() => ticket(url));
          yield* Effect.promise(() =>
            pool.query(
              "DELETE FROM public.organization_members WHERE organization_id=$1 AND user_id=$2",
              [org, account],
            ),
          );
          expect((yield* call(request(url, value))).status).toBe(401);
          yield* Effect.promise(() =>
            pool.query(
              "INSERT INTO public.organization_members(organization_id,user_id,role) VALUES($1,$2,'member')",
              [org, account],
            ),
          );
          expect(
            (yield* call(new Request(`${issuer}/sign-up/email`, { method: "POST" }))).status,
          ).toBe(404);
          expect(
            (yield* call(new Request(`${issuer}/oauth2/register`, { method: "POST" }))).status,
          ).toBe(404);
        }),
    );
    it.effect(
      "retains its sealed CA across servers and removes organization identities and tickets",
      () =>
        Effect.gen(function* () {
          const settings = yield* run(
            Effect.flatMap(ExecutorIdentity, (service) => service.prepare(org, secret)),
          );
          const other = yield* onServer(
            Effect.flatMap(ExecutorIdentity, (service) => service.prepare(org, secret)),
            true,
          );
          expect(settings.ca).toBe(other.ca);
          const persisted = yield* Effect.promise(() =>
            pool.query("SELECT sealed_state FROM executor_identity.authority"),
          );
          expect(persisted.rows[0]?.sealed_state).not.toContain("PRIVATE KEY");
          yield* Effect.promise(() => ticket(authorization()));
          yield* run(Effect.flatMap(ExecutorIdentity, (service) => service.remove(org)));
          expect((yield* call(new Request(settings.discovery))).status).toBe(404);
          expect(
            (yield* Effect.promise(() =>
              pool.query("SELECT count(*)::int AS n FROM executor_identity.link_tickets"),
            )).rows[0]?.n,
          ).toBe(0);
          expect(
            (yield* Effect.promise(() =>
              pool.query('SELECT count(*)::int AS n FROM executor_identity."user"'),
            )).rows[0]?.n,
          ).toBe(0);
          expect(
            (yield* Effect.promise(() =>
              pool.query("SELECT count(*)::int AS n FROM executor_identity.authority"),
            )).rows[0]?.n,
          ).toBe(1);
        }),
    );
  });
});
