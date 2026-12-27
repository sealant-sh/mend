import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { PgClient } from "@effect/sql-pg";
import { McpServersRepo, migrations, MendDB, SentryRepo } from "@mend/db";
import { postgresTestConfig } from "@mend/db/testing";
import { MendKeysConfig, SecretCipher } from "@mend/store";
import { layer } from "@mend/test-ci/effect-vitest";
import { Effect, Layer, Redacted } from "effect";
import { SqlClient } from "effect/sql";
import { afterAll, beforeAll, describe, expect } from "vitest";

import { createTenancyApi, type TenancyApi } from "../../test/support/tenancy-api.ts";
import { ids, organizationIdOf } from "../../test/support/tenancy-harness.ts";

const postgres = postgresTestConfig();
const database = `mend_sentry_pg_${process.pid}_${Date.now()}`;
const url = new URL(postgres.adminUrl);
url.pathname = `/${database}`;
const admin = PgClient.layer({ url: Redacted.make(postgres.adminUrl) });
const pg = PgClient.layer({ url: Redacted.make(url.toString()) });
const keys = fs.mkdtempSync(path.join(os.tmpdir(), "mend-sentry-keys-"));
const dependencies = Layer.mergeAll(
  SentryRepo.layer.pipe(Layer.provide(MendDB.layer)),
  McpServersRepo.layer.pipe(Layer.provide(MendDB.layer)),
  SecretCipher.layer.pipe(Layer.provide(MendKeysConfig.layerFor(keys))),
).pipe(Layer.provideMerge(pg));

const runAdmin = <A, E>(effect: Effect.Effect<A, E, SqlClient.SqlClient>) =>
  Effect.runPromise(effect.pipe(Effect.provide(admin), Effect.scoped));

describe.skipIf(postgres.skip)("Sentry integration against Postgres", () => {
  let api: TenancyApi;
  const orgId = organizationIdOf("A");

  beforeAll(async () => {
    await runAdmin(
      Effect.gen(function* () {
        yield* (yield* SqlClient.SqlClient).unsafe(`CREATE DATABASE ${database}`);
      }),
    );
  });

  const seedWorld = Effect.fn(function* () {
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      for (const [, migration] of Object.entries(migrations).toSorted(([a], [b]) =>
        a.localeCompare(b),
      )) {
        yield* migration;
      }
      yield* sql`INSERT INTO organizations (id, name, created_at) VALUES (${orgId}, 'Org A', now()) ON CONFLICT (id) DO NOTHING`;
      yield* sql`INSERT INTO "user" (id, name, email, "createdAt") VALUES ('alice', 'Alice', 'alice@sentry.invalid', now())`;
      yield* sql`INSERT INTO projects (id, name, store_path, default_branch, organization_id) VALUES (${ids("shared-a").project}, 'shared-a', '/store/sentry', 'main', ${orgId})`;
    });
    const repo = yield* SentryRepo;
    const cipher = yield* SecretCipher;
    api = yield* Effect.promise(() =>
      createTenancyApi(undefined, {
        implement: {
          sentry: repo,
          cipher,
          sentryApi: {
            organization: (creds) =>
              Effect.succeed({
                slug: creds.organizationSlug,
                name: "Acme",
                scopes: ["org:read", "project:read", "event:write"],
              }),
          },
        },
      }),
    );
  });

  afterAll(async () => {
    await api?.dispose();
    await runAdmin(
      Effect.gen(function* () {
        yield* (yield* SqlClient.SqlClient).unsafe(
          `DROP DATABASE IF EXISTS ${database} WITH (FORCE)`,
        );
      }),
    );
    fs.rmSync(keys, { recursive: true, force: true });
  });

  const world = Layer.effectDiscard(seedWorld()).pipe(Layer.provideMerge(dependencies));

  layer(world, { excludeTestServices: true })("with migrated storage", (it) => {
    it.effect(
      "seals the token, hands a session its connection and projects, and forgets both on disconnect",
      () =>
        Effect.gen(function* () {
          const token = "sntryu_pg_roundtrip_canary_987654321";
          const projectId = ids("shared-a").project;
          const forSession = McpServersRepo.use((repo) =>
            repo.organizationSentryForProject(projectId),
          );
          const request = (method: string, at: string, body?: unknown) =>
            Effect.promise(() => api.request("alice", method, at, body));
          const connect = (organizationSlug: string) =>
            request("PUT", "/api/organization/sentry", {
              url: "https://sentry.io",
              organizationSlug,
              token,
            });

          expect(yield* forSession).toBeNull();
          expect((yield* connect("acme")).status).toBe(200);
          const sql = yield* SqlClient.SqlClient;
          const rows = yield* sql`SELECT * FROM organization_sentry_connections`;
          expect(JSON.stringify(rows)).not.toContain(token);

          // Connected, and the project has chosen nothing yet.
          const before = yield* forSession;
          expect(before).toMatchObject({
            url: "https://sentry.io",
            organizationSlug: "acme",
            scopes: ["org:read", "project:read", "event:write"],
            allowAgentWrites: false,
            projectSlugs: [],
            environment: null,
          });
          expect(yield* (yield* SecretCipher).decrypt(before?.sealedToken ?? "")).toBe(token);

          yield* request("PUT", "/api/organization/sentry/agent-writes", { allowed: true });
          const mapping = {
            sentryProjectSlugs: ["checkout-api", "checkout-web"],
            environment: "production",
            runtimeHealthEnabled: false,
          };
          expect((yield* request("PUT", `/api/projects/${projectId}/sentry`, mapping)).status).toBe(
            200,
          );
          expect(yield* forSession).toMatchObject({
            allowAgentWrites: true,
            projectSlugs: ["checkout-api", "checkout-web"],
            environment: "production",
          });
          expect(yield* (yield* SentryRepo).projectMapping(projectId)).toMatchObject(mapping);

          expect((yield* connect("other")).status).toBe(200);
          expect(yield* forSession).toMatchObject({
            organizationSlug: "other",
            allowAgentWrites: false,
            projectSlugs: [],
          });

          yield* request("DELETE", "/api/organization/sentry");
          expect(yield* forSession).toBeNull();
          expect(yield* sql`SELECT * FROM project_sentry_mappings`).toEqual([]);
        }),
    );
  });
});
