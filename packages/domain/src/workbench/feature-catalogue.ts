import { Schema } from "effect";

import {
  CharterApi,
  type FeatureDbQuery,
  type FeatureMap,
  type MapFeature,
  ReadAt,
} from "./feature-map.ts";

/**
 * The APIs and queries a Feature Map generation catalogues beside the map (ADR 0033): what the
 * agent sends, what is stored, and what the APIs and Queries views read.
 */

const label = Schema.Trimmed.check(Schema.isMinLength(1), Schema.isMaxLength(240));
const line = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1));

/** The most queries one project's catalogue keeps. */
export const CATALOGUE_QUERY_LIMIT = 3000;

/** A tracked file, with its repository in front when the project has several, and the line in it. */
export const SourceRef = Schema.Struct({ file: label, line: Schema.optionalKey(line) });
export type SourceRef = typeof SourceRef.Type;

/**
 * A feature as it was named when the row was saved. A rebuilt or restored map gives its features
 * new ids, so a link follows the id first and then the name.
 */
export const FeatureRef = Schema.Struct({ id: Schema.String, name: label });
export type FeatureRef = typeof FeatureRef.Type;

/** `apps/api/src/refunds.ts:42` as its file and line. */
export const parseSource = (value: string): SourceRef | null => {
  const match = /^(.+?)(?::(\d+)(?:[-:]\d+)?)?$/.exec(value.trim());
  const file = match?.[1]?.replace(/^\.\//, "");
  if (file === undefined || file === "" || file.length > 240) return null;
  const at = match?.[2] === undefined ? 0 : Number(match[2]);
  return { file, ...(at >= 1 && Number.isSafeInteger(at) ? { line: at } : {}) };
};

export const sourceWords = (source: SourceRef) =>
  source.line === undefined ? source.file : `${source.file}:${source.line}`;

// --- APIs

export const ApiSurfaceInput = Schema.Struct({
  name: label,
  kind: CharterApi.fields.kind,
  source: CharterApi.fields.source,
  mode: CharterApi.fields.mode,
});
export type ApiSurfaceInput = typeof ApiSurfaceInput.Type;

/** Input schema for the `feature_map_set_api` Mend MCP tool. */
export const FeatureMapApiInput = Schema.Struct({
  surface: ApiSurfaceInput,
  /** `replace` (the default) replaces the whole surface; `update` adds operations to it. */
  mode: Schema.optionalKey(Schema.Literals(["replace", "update", "remove"])),
  /** The document, as an object or as JSON or YAML text. Left out, Mend reads a linked file. */
  openapi: Schema.optionalKey(Schema.Unknown),
  /** Which feature and handler each operation of a linked spec belongs to. */
  operations: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        operation: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1000)),
        feature: Schema.optionalKey(label),
        source: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(400))),
      }),
    ).check(Schema.isMaxLength(2000)),
  ),
});
export type FeatureMapApiInput = typeof FeatureMapApiInput.Type;

/** One operation as the APIs view lists it. */
export const ApiOperation = Schema.Struct({
  /** Unique in the project and stable across runs: the surface, then its operation id. */
  id: Schema.String,
  /** As it stands in the document: `post`. */
  method: Schema.String,
  /** Its key in the document's `paths`. */
  path: Schema.String,
  /** What it is called: the path of an HTTP operation, the procedure of an RPC one. */
  name: Schema.String,
  rpc: Schema.Boolean,
  tag: Schema.String,
  summary: Schema.NullOr(Schema.String),
  deprecated: Schema.Boolean,
  feature: Schema.NullOr(FeatureRef),
  source: Schema.NullOr(SourceRef),
});
export type ApiOperation = typeof ApiOperation.Type;

/** One API surface, without its document. */
export const ApiSurface = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  kind: CharterApi.fields.kind,
  source: Schema.String,
  mode: CharterApi.fields.mode,
  ...ReadAt.fields,
  operations: Schema.Array(ApiOperation),
});
export type ApiSurface = typeof ApiSurface.Type;

/** One row of a request or response: a parameter or a field, nested ones under their parent. */
export const ApiField = Schema.Struct({
  name: Schema.String,
  type: Schema.String,
  required: Schema.Boolean,
  description: Schema.NullOr(Schema.String),
  values: Schema.Array(Schema.String),
  depth: Schema.Int,
});
export type ApiField = typeof ApiField.Type;

const ApiExample = Schema.Struct({
  text: Schema.String,
  /** The document gives no example, so Mend made one from the schema. */
  made: Schema.Boolean,
});

export const ApiBody = Schema.Struct({
  contentType: Schema.String,
  fields: Schema.Array(ApiField),
  example: Schema.NullOr(ApiExample),
});
export type ApiBody = typeof ApiBody.Type;

export const ApiParameter = Schema.Struct({
  ...ApiField.fields,
  in: Schema.Literals(["path", "query", "header", "cookie"]),
});
export type ApiParameter = typeof ApiParameter.Type;

export const ApiAuth = Schema.Struct({
  scheme: Schema.String,
  /** "API key", "Bearer token". */
  words: Schema.String,
  scopes: Schema.Array(Schema.String),
});
export type ApiAuth = typeof ApiAuth.Type;

/** What the document says about one operation, with its references followed. */
export const ApiOperationDetail = Schema.Struct({
  description: Schema.NullOr(Schema.String),
  /** Any one of these signs a request in, each a set used together. Null when not stated. */
  auth: Schema.NullOr(Schema.Array(Schema.Array(ApiAuth))),
  parameters: Schema.Array(ApiParameter),
  request: Schema.NullOr(ApiBody),
  requestRequired: Schema.Boolean,
  responses: Schema.Array(
    Schema.Struct({
      status: Schema.String,
      description: Schema.String,
      body: Schema.NullOr(ApiBody),
    }),
  ),
  /** Null for an operation curl cannot call (gRPC). */
  curl: Schema.NullOr(Schema.String),
  /** The operation with the components it uses, as an OpenAPI document of its own. */
  schema: Schema.String,
});
export type ApiOperationDetail = typeof ApiOperationDetail.Type;

// --- Queries

export const QUERY_OPERATIONS = [
  "SELECT",
  "INSERT",
  "UPDATE",
  "DELETE",
  "UPSERT",
  "RPC",
  "DDL",
] as const;
export const QueryOperation = Schema.Literals(QUERY_OPERATIONS);
export type QueryOperation = typeof QueryOperation.Type;

/** What Mend read about a query, with the call site it saw or a check that would show it. */
export const QueryNote = Schema.Struct({
  text: Schema.Trimmed.check(Schema.isMinLength(1), Schema.isMaxLength(600)),
  source: Schema.optionalKey(SourceRef),
  check: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(2000))),
});
export type QueryNote = typeof QueryNote.Type;

const statement = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(8000));
const tables = Schema.Array(label).check(Schema.isMaxLength(20));

const QueryEntry = Schema.Struct({
  name: label,
  engine: label,
  layer: label,
  operation: QueryOperation,
  tables,
  statement,
  file: label,
  line,
  /** Feature names or ids. */
  features: Schema.optionalKey(Schema.Array(label).check(Schema.isMaxLength(20))),
  /** API operations it runs under: operation ids, or `GET /v1/orders`. */
  operations: Schema.optionalKey(
    Schema.Array(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1000))).check(
      Schema.isMaxLength(40),
    ),
  ),
  notes: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        text: QueryNote.fields.text,
        source: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(400))),
        check: QueryNote.fields.check,
      }),
    ).check(Schema.isMaxLength(6)),
  ),
});
export type QueryEntry = typeof QueryEntry.Type;

/** Input schema for the `feature_map_set_queries` Mend MCP tool. */
export const FeatureMapQueriesInput = Schema.Struct({
  /** `replace` starts the catalogue again; `update` adds and replaces the ones named. */
  mode: Schema.Literals(["replace", "update"]),
  queries: Schema.Array(QueryEntry).check(Schema.isMaxLength(200)),
  /** Queries the code no longer has, by name and file. */
  removed: Schema.optionalKey(
    Schema.Array(Schema.Struct({ name: label, file: label })).check(Schema.isMaxLength(200)),
  ),
});
export type FeatureMapQueriesInput = typeof FeatureMapQueriesInput.Type;

/** One query of the project's catalogue. */
export const CatalogueQuery = Schema.Struct({
  /** Stable across runs: made from its name and file. */
  id: Schema.String,
  ...ReadAt.fields,
  name: label,
  engine: label,
  layer: label,
  operation: QueryOperation,
  tables,
  statement,
  file: label,
  line,
  features: Schema.Array(FeatureRef),
  operations: Schema.Array(Schema.String),
  notes: Schema.Array(QueryNote),
});
export type CatalogueQuery = typeof CatalogueQuery.Type;

/** A query as a list shows it: the start of its statement on one line, and no notes. */
export const CatalogueQueryRow = Schema.Struct({
  id: CatalogueQuery.fields.id,
  name: CatalogueQuery.fields.name,
  engine: CatalogueQuery.fields.engine,
  layer: CatalogueQuery.fields.layer,
  operation: CatalogueQuery.fields.operation,
  tables: CatalogueQuery.fields.tables,
  file: CatalogueQuery.fields.file,
  line: CatalogueQuery.fields.line,
  features: CatalogueQuery.fields.features,
  preview: Schema.String,
});
export type CatalogueQueryRow = typeof CatalogueQueryRow.Type;

export const queryRow = (query: CatalogueQuery): CatalogueQueryRow => ({
  id: query.id,
  name: query.name,
  engine: query.engine,
  layer: query.layer,
  operation: query.operation,
  tables: query.tables,
  file: query.file,
  line: query.line,
  features: query.features,
  preview: query.statement
    // A chained call reads as one: `db.select().from(refunds)`.
    .replace(/\s+\./g, ".")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 160),
});

export interface QueryFilter {
  readonly text?: string | undefined;
  readonly engine?: string | undefined;
  readonly layer?: string | undefined;
  readonly operation?: string | undefined;
  readonly table?: string | undefined;
  /** A feature's id. */
  readonly feature?: string | undefined;
}

/** The queries a filter keeps. Text matches a query's name, file or tables. */
export const filterQueries = <
  Q extends Pick<
    CatalogueQueryRow,
    "name" | "engine" | "layer" | "operation" | "tables" | "file" | "features"
  >,
>(
  queries: ReadonlyArray<Q>,
  filter: QueryFilter,
): ReadonlyArray<Q> => {
  const needle = filter.text?.trim().toLowerCase() ?? "";
  return queries.filter(
    (query) =>
      (filter.engine === undefined || query.engine === filter.engine) &&
      (filter.layer === undefined || query.layer === filter.layer) &&
      (filter.operation === undefined || query.operation === filter.operation) &&
      (filter.table === undefined || query.tables.includes(filter.table)) &&
      (filter.feature === undefined ||
        query.features.some((feature) => feature.id === filter.feature)) &&
      (needle === "" ||
        [query.name, query.file, ...query.tables].some((value) =>
          value.toLowerCase().includes(needle),
        )),
  );
};

// --- Links to the map

const featureRef = (feature: MapFeature | undefined): FeatureRef | null =>
  feature === undefined ? null : { id: feature.id, name: feature.name };

/** The map's features as catalogue rows name them, by id and by name. */
export const featureLinks = (map: Pick<FeatureMap, "features">) => {
  const active = map.features.filter((feature) => !feature.archived);
  const byId = new Map(active.map((feature) => [feature.id, feature] as const));
  const byName = new Map(
    active.map((feature) => [feature.name.trim().toLowerCase(), feature] as const),
  );
  return {
    /** A name or an id as an agent writes it. */
    find: (value: string) =>
      featureRef(byId.get(value.trim()) ?? byName.get(value.trim().toLowerCase())),
    /** A saved link as the map has it now; null when the feature is gone. */
    current: (saved: FeatureRef) =>
      featureRef(byId.get(saved.id) ?? byName.get(saved.name.trim().toLowerCase())),
  };
};
export type FeatureLinks = ReturnType<typeof featureLinks>;

/** A surface with its operations' features as the map has them now. */
export const linkedSurface = (surface: ApiSurface, links: FeatureLinks): ApiSurface => ({
  ...surface,
  operations: surface.operations.map((operation) => ({
    ...operation,
    feature: operation.feature === null ? null : links.current(operation.feature),
  })),
});

/** A query with its features as the map has them now. */
export const linkedQuery = <Q extends { readonly features: ReadonlyArray<FeatureRef> }>(
  query: Q,
  links: FeatureLinks,
): Q => ({
  ...query,
  features: query.features.flatMap((feature) => links.current(feature) ?? []),
});

const ACCESS: Record<QueryOperation, string> = {
  SELECT: "Reads",
  INSERT: "Writes",
  UPDATE: "Writes",
  DELETE: "Deletes",
  UPSERT: "Writes",
  RPC: "Calls",
  DDL: "Changes the schema",
};

/**
 * The map with each feature's Database schema tab listing the catalogue's queries. The index an
 * architecture pass proved for a query stays; a feature the catalogue has no query of keeps what
 * its architecture says.
 */
export const withCatalogueQueries = (
  map: FeatureMap,
  queries: ReadonlyArray<CatalogueQuery>,
): FeatureMap => {
  if (queries.length === 0) return map;
  const links = featureLinks(map);
  const byFeature = new Map<string, CatalogueQuery[]>();
  for (const query of queries) {
    for (const { id } of linkedQuery(query, links).features)
      byFeature.set(id, [...(byFeature.get(id) ?? []), query]);
  }
  return {
    ...map,
    features: map.features.map((feature) => {
      const schema = feature.architecture?.schema;
      const own = (byFeature.get(feature.id) ?? []).filter((query) => query.tables.length > 0);
      if (feature.architecture === undefined || schema === undefined || own.length === 0)
        return feature;
      return {
        ...feature,
        architecture: {
          ...feature.architecture,
          schema: {
            ...schema,
            queries: own.slice(0, 24).map((query): FeatureDbQuery => {
              const known = schema.queries.find(
                (each) => each.name === query.name && each.file === query.file,
              );
              return {
                name: query.name,
                file: query.file,
                line: query.line,
                tables: query.tables.slice(0, 8),
                access: ACCESS[query.operation],
                ...(known?.indexUsed === undefined ? {} : { indexUsed: known.indexUsed }),
                ...(known?.ownerFeatureId === undefined
                  ? {}
                  : { ownerFeatureId: known.ownerFeatureId }),
              };
            }),
          },
        },
      };
    }),
  };
};

/**
 * The map with the counts of everything the catalogue holds. An empty catalogue has none: its
 * views then say nothing was catalogued, rather than zero of each.
 */
export const withCatalogueCounts = (
  map: FeatureMap,
  readAt: ReadAt,
  surfaces: ReadonlyArray<Pick<ApiSurface, "operations">>,
  queries: ReadonlyArray<Pick<CatalogueQuery, "tables">>,
): FeatureMap => {
  const { catalogue: _before, ...rest } = map;
  if (surfaces.length === 0 && queries.length === 0) return rest;
  return {
    ...rest,
    catalogue: {
      commit: readAt.commit,
      ...(readAt.commits === undefined ? {} : { commits: readAt.commits }),
      operations: surfaces.reduce((total, surface) => total + surface.operations.length, 0),
      queries: queries.length,
      tables: new Set(queries.flatMap((query) => query.tables)).size,
    },
  };
};
