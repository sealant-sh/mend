import { PgClient } from "@effect/sql-pg";
import { Effect, Redacted } from "effect";
import { SqlClient } from "effect/sql";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { migrations } from "../src/migrations.ts";
import { postgresTestConfig } from "./postgres.ts";

/**
 * 0264 gives `Feature.repositories` its new meaning, the project's own repositories. What it held
 * before, other projects a person linked, has to survive as `relatedProjects`.
 */
const config = postgresTestConfig();
const MIGRATION = "0264_feature_map_repositories";
const database = `mend_map_repositories_${process.pid}_${Date.now()}`;
const url = new URL(config.adminUrl);
url.pathname = `/${database}`;

const on = <A, E>(address: string, work: Effect.Effect<A, E, SqlClient.SqlClient>) =>
  Effect.runPromise(
    work.pipe(Effect.provide(PgClient.layer({ url: Redacted.make(address) })), Effect.scoped),
  );
const admin = (query: string) =>
  on(
    config.adminUrl,
    Effect.flatMap(SqlClient.SqlClient, (sql) => sql.unsafe(query)),
  );

const linked = {
  areas: [],
  features: [
    { id: "f1", name: "Sync", repositories: ["p-sdk", "p-api"] },
    { id: "f2", name: "Billing", repositories: [] },
    { id: "f3", name: "Search" },
  ],
  previousMap: { at: 1, areas: [], features: [{ id: "f0", name: "Old", repositories: ["p-sdk"] }] },
};
const moved = {
  areas: [],
  features: [
    { id: "f1", name: "Sync", relatedProjects: ["p-sdk", "p-api"] },
    { id: "f2", name: "Billing" },
    { id: "f3", name: "Search" },
  ],
  previousMap: {
    at: 1,
    areas: [],
    features: [{ id: "f0", name: "Old", relatedProjects: ["p-sdk"] }],
  },
};
const plain = { areas: [], features: [{ id: "f4", name: "Alone" }], previousMap: null };

describe.skipIf(config.skip)(MIGRATION, () => {
  const maps = new Map<string, { readonly revision: number; readonly document: unknown }>();

  beforeAll(async () => {
    await admin(`CREATE DATABASE ${database}`);
    const rows = await on(
      url.toString(),
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const ordered = Object.entries(migrations).toSorted(([a], [b]) => a.localeCompare(b));
        for (const [name, migration] of ordered) if (name < MIGRATION) yield* migration;
        for (const [id, document] of [
          ["p-linked", linked],
          ["p-removed", linked],
          ["p-plain", plain],
        ] as const) {
          yield* sql`INSERT INTO projects (id, name, store_path, default_branch, organization_id)
            VALUES (${id}, ${id}, ${`/store/${id}`}, 'main', (SELECT id FROM organizations LIMIT 1))`;
          yield* sql`INSERT INTO project_feature_maps (project_id, revision, document)
            VALUES (${id}, 3, ${JSON.stringify(document)}::jsonb)`;
        }
        yield* sql`UPDATE projects SET removal_phase = 'removed', removal_id = 'r',
          removal_since = now(), removed_at = now()
          WHERE id = 'p-removed'`;
        yield* migrations[MIGRATION];
        return yield* sql<{
          readonly id: string;
          readonly revision: number;
          readonly document: unknown;
        }>`SELECT project_id AS id, revision, document FROM project_feature_maps`;
      }),
    );
    for (const { id, ...row } of rows) maps.set(id, row);
  }, 120_000);

  afterAll(() => admin(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`));

  it("moves linked projects to relatedProjects, in the map and the one before it", () => {
    expect(maps.get("p-linked")?.document).toEqual(moved);
    // A page open since before the upgrade holds the old revision, so its save is refused.
    expect(maps.get("p-linked")?.revision).toBeGreaterThan(3);
  });

  it("moves them in a removed project too, which can be restored", () => {
    expect(maps.get("p-removed")?.document).toEqual(moved);
  });

  it("leaves a map without links as it is", () => {
    expect(maps.get("p-plain")).toEqual({ revision: 3, document: plain });
  });
});
