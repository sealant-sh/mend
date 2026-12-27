import { FeatureMapApiInput, FeatureMapQueriesInput } from "@mend/domain/feature-catalogue";
import { isObject } from "@mend/domain/openapi";
import { FEATURE_MAP_API_TOOL, FEATURE_MAP_QUERIES_TOOL } from "@mend/domain/workbench";
import { Context, Effect, Schema } from "effect";
import { McpSchema, McpServer } from "effect/ai";

import { asCaller } from "./caller.ts";
import { FeatureCatalogues } from "./feature-catalogues.ts";
import { normalizePayload, toolJson } from "./feature-map-wire.ts";

const WireFeatureMapApiSchema = Schema.Struct({
  surface: Schema.Struct({
    name: Schema.String,
    kind: Schema.Literals(["openapi", "trpc", "graphql", "grpc", "routes"]),
    source: Schema.String,
    mode: Schema.Literals(["link", "generate"]),
  }),
  mode: Schema.optionalKey(Schema.Literals(["replace", "update", "remove"])),
  openapi: Schema.optionalKey(Schema.String),
  operations: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        operation: Schema.String,
        feature: Schema.optionalKey(Schema.String),
        source: Schema.optionalKey(Schema.String),
      }),
    ),
  ),
});

const WireFeatureMapQueriesSchema = Schema.Struct({
  mode: Schema.Literals(["replace", "update"]),
  queries: Schema.Array(
    Schema.Struct({
      name: Schema.String,
      engine: Schema.String,
      layer: Schema.String,
      operation: Schema.Literals(["SELECT", "INSERT", "UPDATE", "DELETE", "UPSERT", "RPC", "DDL"]),
      tables: Schema.Array(Schema.String),
      statement: Schema.String,
      file: Schema.String,
      line: Schema.Int,
      features: Schema.optionalKey(Schema.Array(Schema.String)),
      operations: Schema.optionalKey(Schema.Array(Schema.String)),
      notes: Schema.optionalKey(
        Schema.Array(
          Schema.Struct({
            text: Schema.String,
            source: Schema.optionalKey(Schema.String),
            check: Schema.optionalKey(Schema.String),
          }),
        ),
      ),
    }),
  ),
  removed: Schema.optionalKey(
    Schema.Array(Schema.Struct({ name: Schema.String, file: Schema.String })),
  ),
});

/** The document is kept as it was sent: a null or a space in a spec can mean something. */
const apiPayload = (payload: unknown): unknown => {
  if (!isObject(payload)) return payload;
  const { openapi, ...rest } = payload;
  const normalized = normalizePayload(rest);
  return openapi === undefined || openapi === null || !isObject(normalized)
    ? normalized
    : { ...normalized, openapi };
};

/** The tools that save the map's APIs and queries, beside the ones that save its features. */
export const addCatalogueTools = (annotations: McpSchema.ToolAnnotations) =>
  Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const catalogues = yield* FeatureCatalogues;

    yield* server.addTool({
      tool: new McpSchema.Tool({
        name: FEATURE_MAP_API_TOOL,
        title: "Save an API surface",
        description:
          "Save one API surface of the project as an OpenAPI 3.1 document. For a spec the repository keeps, use surface mode 'link' with its path as `source` and leave `openapi` out: Mend reads the file itself and never changes it. For routers and procedures, use 'generate' and send the document as JSON or YAML text in `openapi`. Every operation names its feature (`x-mend-feature`, a feature's exact name or id) and its handler (`x-mend-source`, `file:line`); for a linked spec give both in `operations`. A call replaces the surface; mode 'update' adds operations to it, and 'remove' takes the surface out. In a project with several repositories, every file is written `<repository>:<path>`.",
        inputSchema: toolJson(WireFeatureMapApiSchema),
        annotations,
      }),
      annotations: Context.empty(),
      handle: asCaller((payload: unknown, caller) =>
        Schema.decodeUnknownEffect(FeatureMapApiInput)(apiPayload(payload)).pipe(
          Effect.mapError((error) => new McpSchema.InvalidParams({ message: error.message })),
          Effect.flatMap((params) => catalogues.setApi(caller, params)),
        ),
      ),
    });

    yield* server.addTool({
      tool: new McpSchema.Tool({
        name: FEATURE_MAP_QUERIES_TOOL,
        title: "Save database queries",
        description:
          "Save the project's database queries, up to 200 in a call: each with its engine, layer, operation, tables, the normalised statement or ORM snippet, the file and line it is written at, the features that use it and the API operations it runs under. Use mode 'replace' for the first call of a rebuild and 'update' for the rest. `notes` say what you read about a query, each with the call site (`source`, `file:line`) or a command that would show it (`check`), never a verdict. In a project with several repositories, every file is written `<repository>:<path>`.",
        inputSchema: toolJson(WireFeatureMapQueriesSchema),
        annotations,
      }),
      annotations: Context.empty(),
      handle: asCaller((payload: unknown, caller) =>
        Schema.decodeUnknownEffect(FeatureMapQueriesInput)(normalizePayload(payload)).pipe(
          Effect.mapError((error) => new McpSchema.InvalidParams({ message: error.message })),
          Effect.flatMap((params) => catalogues.setQueries(caller, params)),
        ),
      ),
    });
  });
