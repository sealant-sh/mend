import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { PgClient } from "@effect/sql-pg";
import { LinearRepo, migrations, MendDB } from "@mend/db";
import { postgresTestConfig } from "@mend/db/testing";
import { MendKeysConfig, SecretCipher } from "@mend/store";
import { layer } from "@mend/test-ci/effect-vitest";
import { Effect, Layer, Redacted } from "effect";
import { SqlClient } from "effect/sql";
import { afterAll, beforeAll, describe, expect } from "vitest";

import { createTenancyApi, type TenancyApi } from "../../test/support/tenancy-api.ts";
import { ids, organizationIdOf } from "../../test/support/tenancy-harness.ts";

const postgres = postgresTestConfig();
const database = `mend_linear_pg_${process.pid}_${Date.now()}`;
const url = new URL(postgres.adminUrl);
url.pathname = `/${database}`;
const admin = PgClient.layer({ url: Redacted.make(postgres.adminUrl) });
const pg = PgClient.layer({ url: Redacted.make(url.toString()) });
const keys = fs.mkdtempSync(path.join(os.tmpdir(), "mend-linear-keys-"));
const dependencies = Layer.mergeAll(
  LinearRepo.layer.pipe(Layer.provide(MendDB.layer)),
  SecretCipher.layer.pipe(Layer.provide(MendKeysConfig.layerFor(keys))),
).pipe(Layer.provideMerge(pg));

const runAdmin = <A, E>(effect: Effect.Effect<A, E, SqlClient.SqlClient>) =>
  Effect.runPromise(effect.pipe(Effect.provide(admin), Effect.scoped));

describe.skipIf(postgres.skip)("Linear integration against Postgres", () => {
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
      yield* sql`INSERT INTO "user" (id, name, email, "createdAt") VALUES ('alice', 'Alice', 'alice@linear.invalid', now())`;
      yield* sql`INSERT INTO projects (id, name, store_path, default_branch, organization_id) VALUES (${ids("shared-a").project}, 'shared-a', '/store/linear', 'main', ${orgId})`;
    });
    const repo = yield* LinearRepo;
    const cipher = yield* SecretCipher;
    api = yield* Effect.promise(() =>
      createTenancyApi(undefined, {
        implement: {
          linear: repo,
          cipher,
          linearApi: {
            identity: () => Effect.succeed({ id: "lin-org-1", name: "UP Workspace", urlKey: "up" }),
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
      "seals the API key in Postgres, persists project mapping, and cascades on disconnect",
      () =>
        Effect.gen(function* () {
          const token = "lin_api_pg_roundtrip_canary_987654321";
          const projectId = ids("shared-a").project;

          const saved = yield* Effect.promise(() =>
            api.request("alice", "PUT", "/api/organization/linear", { token }),
          );
          expect(saved.status).toBe(200);

          const sql = yield* SqlClient.SqlClient;
          const rows = yield* sql<{
            readonly sealed_token: string;
            readonly workspace_name: string | null;
          }>`SELECT sealed_token, workspace_name FROM organization_linear_connections WHERE organization_id = ${orgId}`;
          expect(JSON.stringify(rows)).not.toContain(token);
          expect(rows[0]?.sealed_token).toMatch(/^v1\./);
          expect(rows[0]?.workspace_name).toBe("UP Workspace");

          const connection = yield* (yield* LinearRepo).connection(orgId);
          expect(connection).not.toBeNull();
          expect(yield* (yield* SecretCipher).decrypt(connection!.sealedToken)).toBe(token);

          const mapped = yield* Effect.promise(() =>
            api.request("alice", "PUT", `/api/projects/${projectId}/linear`, {
              teamId: "team-up",
              teamKey: "UP",
              teamName: "UP Engineering",
              linearProjectId: null,
              linearProjectName: null,
            }),
          );
          expect(mapped.status).toBe(200);
          expect((yield* (yield* LinearRepo).projectMapping(projectId))?.teamKey).toBe("UP");

          yield* Effect.promise(() => api.request("alice", "DELETE", "/api/organization/linear"));
          expect(yield* (yield* LinearRepo).connection(orgId)).toBeNull();
          expect(yield* (yield* LinearRepo).projectMapping(projectId)).toBeNull();
        }),
    );
  });
});
