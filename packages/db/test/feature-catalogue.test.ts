import { PgClient } from "@effect/sql-pg";
import { ProjectId, SessionId } from "@mend/domain";
import type { ApiSurface, CatalogueQuery } from "@mend/domain/feature-catalogue";
import { Effect, Layer, Redacted } from "effect";
import { SqlClient } from "effect/sql";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { MendDB } from "../src/client.ts";
import { migrations } from "../src/migrations.ts";
import { FeatureCatalogueRepo } from "../src/repos/feature-catalogue.ts";
import { postgresTestConfig } from "./postgres.ts";

const postgres = postgresTestConfig();
const SCRATCH_DB = `mend_feature_catalogue_test_${process.pid}_${Date.now()}`;
const scratchUrl = new URL(postgres.adminUrl);
scratchUrl.pathname = `/${SCRATCH_DB}`;
const adminLayer = PgClient.layer({ url: Redacted.make(postgres.adminUrl) });
const repoLayer = FeatureCatalogueRepo.layer.pipe(
  Layer.provideMerge(
    MendDB.layer.pipe(
      Layer.provideMerge(PgClient.layer({ url: Redacted.make(scratchUrl.toString()) })),
    ),
  ),
);
const withAdmin = <A, E>(effect: Effect.Effect<A, E, SqlClient.SqlClient>) =>
  Effect.runPromise(effect.pipe(Effect.provide(adminLayer), Effect.scoped));
const run = <A, E>(effect: Effect.Effect<A, E, FeatureCatalogueRepo | SqlClient.SqlClient>) =>
  Effect.runPromise(effect.pipe(Effect.provide(repoLayer), Effect.scoped));

const FIRST = SessionId.make("s-first");
const SECOND = SessionId.make("s-second");
const commit = "d".repeat(40);

const surface = (id: string): ApiSurface => ({
  id,
  name: id,
  kind: "openapi",
  source: `${id}.yaml`,
  mode: "link",
  commit,
  operations: [
    {
      id: `${id}.one`,
      method: "get",
      path: "/one",
      name: "/one",
      rpc: false,
      tag: "Other",
      summary: null,
      deprecated: false,
      feature: { id: "f1", name: "Refunds" },
      source: { file: "src/one.ts", line: 3 },
    },
  ],
});
const query = (id: string, statement = "select 1"): CatalogueQuery => ({
  id,
  commit,
  name: id,
  engine: "postgres",
  layer: "raw sql",
  operation: "SELECT",
  tables: ["refunds"],
  statement,
  file: "src/db.ts",
  line: 1,
  features: [],
  operations: [],
  notes: [{ text: "Runs once per order.", source: { file: "src/one.ts", line: 9 } }],
});

/** A project of its own for each test. */
const project = Effect.fnUntraced(function* (id: string) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`INSERT INTO projects (id, name, store_path, default_branch, organization_id)
    VALUES (${id}, ${id}, ${`/store/${id}`}, 'main', (SELECT id FROM organizations LIMIT 1))`;
  return ProjectId.make(id);
});

describe.skipIf(postgres.skip)("a feature map's catalogue in Postgres", () => {
  beforeAll(async () => {
    await withAdmin(
      Effect.gen(function* () {
        yield* (yield* SqlClient.SqlClient).unsafe(`CREATE DATABASE ${SCRATCH_DB}`);
      }),
    );
    await run(
      Effect.forEach(
        Object.entries(migrations).toSorted(([a], [b]) => a.localeCompare(b)),
        ([, migration]) => migration,
        { discard: true },
      ),
    );
  });

  afterAll(() =>
    withAdmin(
      Effect.gen(function* () {
        yield* (yield* SqlClient.SqlClient).unsafe(`DROP DATABASE ${SCRATCH_DB} WITH (FORCE)`);
      }),
    ),
  );

  it("replaces a surface whole, and keeps the order its spec was written in", async () =>
    run(
      Effect.gen(function* () {
        const repo = yield* FeatureCatalogueRepo;
        const id = yield* project("p-surface");
        yield* repo.saveSurface(id, FIRST, surface("checkout"), { openapi: "3.1.0", old: true });
        const document = {
          openapi: "3.1.0",
          properties: { zebra: 1, id: 2, amount_total: 3, a: 4 },
        };
        yield* repo.saveSurface(id, SECOND, surface("checkout"), document);
        expect(yield* repo.surfaces(id)).toEqual([surface("checkout")]);
        const saved = yield* repo.document(id, "checkout");
        expect(JSON.stringify(saved?.document)).toBe(JSON.stringify(document));
      }),
    ));

  it("keeps the commit of each repository it was read in", async () =>
    run(
      Effect.gen(function* () {
        const repo = yield* FeatureCatalogueRepo;
        const id = yield* project("p-commits");
        const commits = [
          { repository: id, name: "web", commit },
          { repository: "r-api", name: "api", commit: "e".repeat(40) },
        ];
        yield* repo.saveSurface(id, FIRST, { ...surface("checkout"), commits }, {});
        yield* repo.saveQueries(id, FIRST, {
          replace: false,
          queries: [{ ...query("a"), commits }],
          removed: [],
        });
        expect((yield* repo.surfaces(id))[0]?.commits).toEqual(commits);
        expect(yield* repo.query(id, "a")).toEqual({ ...query("a"), commits });
      }),
    ));

  it("adds, replaces and removes queries, or starts again", async () =>
    run(
      Effect.gen(function* () {
        const repo = yield* FeatureCatalogueRepo;
        const id = yield* project("p-queries");
        const save = (input: Partial<Parameters<typeof repo.saveQueries>[2]>) =>
          repo.saveQueries(id, FIRST, { replace: false, queries: [], removed: [], ...input });
        yield* save({ queries: [query("a"), query("b"), query("c")] });
        yield* save({ queries: [query("b", "select 2")], removed: ["c"] });
        expect(yield* repo.queries(id)).toEqual([query("a"), query("b", "select 2")]);
        yield* save({ replace: true, queries: [query("d")] });
        expect((yield* repo.queries(id)).map((each) => each.id)).toEqual(["d"]);
        yield* save({ replace: true });
        expect(yield* repo.queries(id)).toEqual([]);
      }),
    ));

  it("keeps only one run's rows, and leaves another project's alone", async () =>
    run(
      Effect.gen(function* () {
        const repo = yield* FeatureCatalogueRepo;
        const id = yield* project("p-kept");
        const other = yield* project("p-other");
        for (const each of [id, other]) {
          yield* repo.saveSurface(each, FIRST, surface("old"), {});
          yield* repo.saveQueries(each, FIRST, {
            replace: false,
            queries: [query("old")],
            removed: [],
          });
        }
        yield* repo.saveSurface(id, SECOND, surface("new"), {});
        yield* repo.saveQueries(id, SECOND, {
          replace: false,
          queries: [query("new")],
          removed: [],
        });
        yield* repo.keepOnly(id, SECOND);
        expect((yield* repo.surfaces(id)).map((each) => each.id)).toEqual(["new"]);
        expect((yield* repo.queries(id)).map((each) => each.id)).toEqual(["new"]);
        expect(yield* repo.surfaces(other)).toHaveLength(1);
        expect(yield* repo.query(other, "old")).toEqual(query("old"));
        expect(yield* repo.query(id, "old")).toBeNull();
      }),
    ));
});
