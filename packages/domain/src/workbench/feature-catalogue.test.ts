import { describe, expect, it } from "vitest";

import {
  type CatalogueQuery,
  featureLinks,
  filterQueries,
  linkedQuery,
  parseSource,
  withCatalogueQueries,
} from "./feature-catalogue.ts";
import { emptyFeatureMap, type FeatureMap, type MapFeature } from "./feature-map.ts";

const commit = "c".repeat(40);
const feature = (id: string, name: string, over: Partial<MapFeature> = {}): MapFeature => ({
  id,
  name,
  description: "",
  area: null,
  requires: [],
  release: "",
  source: null,
  updatedAt: 1,
  preset: "Single session",
  ...over,
});
const query = (name: string, over: Partial<CatalogueQuery> = {}): CatalogueQuery => ({
  id: name,
  commit,
  name,
  engine: "postgres",
  layer: "drizzle",
  operation: "SELECT",
  tables: ["refunds"],
  statement: "select 1",
  file: "src/db.ts",
  line: 1,
  features: [],
  operations: [],
  notes: [],
  ...over,
});
const map = (features: ReadonlyArray<MapFeature>): FeatureMap => ({ ...emptyFeatureMap, features });

describe("a handler's place", () => {
  it.each([
    ["src/refunds.ts:42", { file: "src/refunds.ts", line: 42 }],
    ["./src/refunds.ts:42-60", { file: "src/refunds.ts", line: 42 }],
    ["src/refunds.ts", { file: "src/refunds.ts" }],
    ["routes/v-2", { file: "routes/v-2" }],
    ["src/a.ts:0", { file: "src/a.ts" }],
    ["  ", null],
  ])("reads %j", (value, expected) => expect(parseSource(value)).toEqual(expected));
});

describe("a catalogue's links to the map", () => {
  it("follow a feature to the map a rebuild gave new ids, and drop one that is gone", () => {
    const links = featureLinks(
      map([feature("new", "Partial refunds"), feature("x", "Exports", { archived: true })]),
    );
    const saved = query("q", {
      features: [
        { id: "old", name: "partial refunds" },
        { id: "x", name: "Exports" },
      ],
    });
    expect(linkedQuery(saved, links).features).toEqual([{ id: "new", name: "Partial refunds" }]);
  });
});

describe("filtering queries", () => {
  it("keeps the ones every filter matches", () => {
    const queries = [
      query("refundsByOrder", { features: [{ id: "f1", name: "Refunds" }] }),
      query("auditTrail", { tables: ["audit_log"], engine: "bigquery" }),
      query("settle", { operation: "UPDATE", layer: "raw sql" }),
    ];
    const names = (filter: Parameters<typeof filterQueries>[1]) =>
      filterQueries(queries, filter).map((each) => each.name);
    expect(names({ text: "AUDIT_" })).toEqual(["auditTrail"]);
    expect(names({ table: "refunds", operation: "SELECT" })).toEqual(["refundsByOrder"]);
    expect(names({ layer: "raw sql" })).toEqual(["settle"]);
    expect(names({ feature: "f1", engine: "bigquery" })).toEqual([]);
  });
});

describe("a feature's Database schema tab", () => {
  const schema = {
    schemaFile: "src/schema.ts",
    tables: [{ name: "refunds", columns: [{ name: "id", type: "uuid" }] }],
    queries: [
      {
        name: "refundsByOrder",
        file: "src/db.ts",
        tables: ["refunds"],
        access: "Reads",
        indexUsed: "by_order",
      },
      { name: "gone", file: "src/db.ts", tables: ["refunds"], access: "Reads" },
    ],
  };
  const architecture = { commit, session: "s", updatedAt: 1, schema };

  it("lists the catalogue's queries and keeps the index proved for one", () => {
    const next = withCatalogueQueries(
      map([feature("f1", "Refunds", { architecture }), feature("f2", "Carts", { architecture })]),
      [
        query("refundsByOrder", { line: 88, features: [{ id: "f1", name: "Refunds" }] }),
        query("createRefund", { operation: "INSERT", features: [{ id: "f1", name: "Refunds" }] }),
      ],
    );
    expect(next.features[0]?.architecture?.schema?.queries).toEqual([
      {
        name: "refundsByOrder",
        file: "src/db.ts",
        line: 88,
        tables: ["refunds"],
        access: "Reads",
        indexUsed: "by_order",
      },
      { name: "createRefund", file: "src/db.ts", line: 1, tables: ["refunds"], access: "Writes" },
    ]);
    expect(next.features[1]?.architecture?.schema?.queries).toEqual(schema.queries);
  });
});
