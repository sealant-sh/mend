import { randomUUID } from "node:crypto";

import { FeatureCatalogueRepo, ProjectSettingsRepo, SessionsRepo, WorktreesRepo } from "@mend/db";
import { withCatalogueCounts, withCatalogueQueries } from "@mend/domain/feature-catalogue";
import {
  FeatureMapAskInput,
  FeatureMapOutlineInput,
  FeatureMapReadingInput,
  inInterview,
} from "@mend/domain/feature-interview";
import {
  applyFeatureMapArchitecture,
  applyFeatureMapFinish,
  applyFeatureMapSave,
  architectureFiles,
  FEATURE_MAP_API_TOOL,
  FEATURE_MAP_ARCHITECTURE_TOOL,
  FEATURE_MAP_ASK_TOOL,
  FEATURE_MAP_FINISH_TOOL,
  FEATURE_MAP_OUTLINE_TOOL,
  FEATURE_MAP_QUERIES_TOOL,
  FEATURE_MAP_READING_TOOL,
  FEATURE_MAP_SAVE_TOOL,
  type FeatureMap,
  FeatureMapArchitectureInput,
  FeatureMapFinishInput,
  FeatureMapSaveInput,
  type ReadAt,
  unplacedFiles,
} from "@mend/domain/workbench";
import { Context, Effect, Layer, Schema } from "effect";
import { McpSchema, McpServer } from "effect/ai";

import { asCaller, type Caller } from "./caller.ts";
import { addCatalogueTools } from "./feature-catalogue-tools.ts";
import type { FeatureCatalogues } from "./feature-catalogues.ts";
import { FeatureInterviews } from "./feature-interviews.ts";
import { normalizePayload, textResult, toolJson } from "./feature-map-wire.ts";
import { callerReading, writeFeatureMap } from "./feature-map-writes.ts";

// Flat, regex-free, anyOf-free MCP wire schemas so Codex and Claude register every tool
// cleanly; strict domain decoding (`FeatureMapSaveInput`, etc.) runs inside each handler after
// trimming strings and stripping null optional keys.
const WireExternalIssue = Schema.Struct({
  source: Schema.Literals(["linear", "jira", "github", "manual"]),
  key: Schema.String,
  title: Schema.optionalKey(Schema.String),
  url: Schema.optionalKey(Schema.String),
  state: Schema.optionalKey(Schema.String),
});

const WireEvidence = Schema.Struct({
  files: Schema.Array(Schema.String),
  routes: Schema.Array(Schema.String),
  services: Schema.Array(Schema.String),
  verify: Schema.String,
  specs: Schema.optionalKey(
    Schema.Array(Schema.Struct({ title: Schema.String, path: Schema.String })),
  ),
  kind: Schema.optionalKey(Schema.Literals(["ui", "api", "worker", "cli", "library"])),
  runtimeNote: Schema.optionalKey(Schema.String),
});

const WireFeatureMapSaveSchema = Schema.Struct({
  mode: Schema.Literals(["replace", "update"]),
  features: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        name: Schema.String,
        area: Schema.optionalKey(Schema.String),
        description: Schema.String,
        evidence: WireEvidence,
        externalIssues: Schema.optionalKey(Schema.Array(WireExternalIssue)),
        requires: Schema.optionalKey(Schema.Array(Schema.String)),
        repositories: Schema.optionalKey(Schema.Array(Schema.String)),
      }),
    ),
  ),
  updates: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        id: Schema.String,
        area: Schema.optionalKey(Schema.String),
        description: Schema.String,
        evidence: WireEvidence,
        externalIssues: Schema.optionalKey(Schema.Array(WireExternalIssue)),
        requires: Schema.optionalKey(Schema.Array(Schema.String)),
        repositories: Schema.optionalKey(Schema.Array(Schema.String)),
      }),
    ),
  ),
  archiveIds: Schema.optionalKey(Schema.Array(Schema.String)),
  links: Schema.optionalKey(
    Schema.Array(Schema.Struct({ from: Schema.String, requires: Schema.String })),
  ),
});

const WireFeatureMapArchitectureSchema = Schema.Struct({
  feature: Schema.String,
  flows: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        id: Schema.String,
        title: Schema.String,
        entry: Schema.optionalKey(Schema.String),
        steps: Schema.Array(
          Schema.Struct({
            id: Schema.String,
            order: Schema.Int,
            title: Schema.String,
            subtitle: Schema.optionalKey(Schema.String),
            file: Schema.optionalKey(Schema.String),
            line: Schema.optionalKey(Schema.Int),
            symbol: Schema.optionalKey(Schema.String),
            test: Schema.optionalKey(Schema.String),
          }),
        ),
        branches: Schema.optionalKey(
          Schema.Array(
            Schema.Struct({
              fromStepId: Schema.String,
              condition: Schema.String,
              title: Schema.String,
              subtitle: Schema.optionalKey(Schema.String),
            }),
          ),
        ),
      }),
    ),
  ),
  stateMachines: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        id: Schema.String,
        title: Schema.String,
        resourceField: Schema.optionalKey(Schema.String),
        sourceFile: Schema.String,
        states: Schema.Array(
          Schema.Struct({
            id: Schema.String,
            label: Schema.String,
            note: Schema.optionalKey(Schema.String),
            terminal: Schema.optionalKey(Schema.Boolean),
          }),
        ),
        transitions: Schema.Array(
          Schema.Struct({
            from: Schema.String,
            to: Schema.String,
            trigger: Schema.String,
            guard: Schema.optionalKey(Schema.String),
            file: Schema.optionalKey(Schema.String),
            line: Schema.optionalKey(Schema.Int),
            symbol: Schema.optionalKey(Schema.String),
          }),
        ),
      }),
    ),
  ),
  schema: Schema.optionalKey(
    Schema.Struct({
      engine: Schema.optionalKey(Schema.String),
      schemaFile: Schema.String,
      tables: Schema.Array(
        Schema.Struct({
          name: Schema.String,
          columns: Schema.Array(
            Schema.Struct({
              name: Schema.String,
              type: Schema.String,
              pk: Schema.optionalKey(Schema.Boolean),
              fk: Schema.optionalKey(Schema.Boolean),
              fkTarget: Schema.optionalKey(Schema.String),
            }),
          ),
          indexes: Schema.optionalKey(Schema.Array(Schema.String)),
        }),
      ),
      queries: Schema.Array(
        Schema.Struct({
          name: Schema.String,
          file: Schema.String,
          line: Schema.optionalKey(Schema.Int),
          tables: Schema.Array(Schema.String),
          access: Schema.String,
          indexUsed: Schema.optionalKey(Schema.String),
        }),
      ),
    }),
  ),
});

const WireFeatureMapFinishSchema = Schema.Struct({
  summary: Schema.optionalKey(Schema.String),
});

const WireSettles = Schema.Struct({
  include: Schema.optionalKey(Schema.Array(Schema.String)),
  exclude: Schema.optionalKey(Schema.Array(Schema.String)),
  apis: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        kind: Schema.Literals(["openapi", "trpc", "graphql", "grpc", "routes"]),
        source: Schema.String,
        mode: Schema.Literals(["link", "generate"]),
      }),
    ),
  ),
  engines: Schema.optionalKey(Schema.Array(Schema.String)),
  excludeQueries: Schema.optionalKey(Schema.Array(Schema.String)),
  sentry: Schema.optionalKey(
    Schema.Struct({ projects: Schema.Array(Schema.String), environment: Schema.String }),
  ),
});

const WireFeatureMapReadingSchema = Schema.Struct({
  sources: Schema.Array(
    Schema.Struct({
      name: Schema.String,
      status: Schema.Literals(["next", "reading", "done"]),
      summary: Schema.optionalKey(Schema.String),
    }),
  ),
  found: Schema.optionalKey(
    Schema.Array(Schema.Struct({ path: Schema.String, kind: Schema.optionalKey(Schema.String) })),
  ),
});

const WireFeatureMapAskSchema = Schema.Struct({
  topic: Schema.String,
  question: Schema.String,
  facts: Schema.Array(Schema.String),
  options: Schema.Array(
    Schema.Struct({
      label: Schema.String,
      description: Schema.optionalKey(Schema.String),
      recommended: Schema.optionalKey(Schema.Boolean),
      outline: Schema.optionalKey(
        Schema.Array(Schema.Struct({ name: Schema.String, features: Schema.Array(Schema.String) })),
      ),
      settles: Schema.optionalKey(WireSettles),
    }),
  ),
});

const WireFeatureMapOutlineSchema = Schema.Struct({
  areas: Schema.Array(
    Schema.Struct({
      name: Schema.String,
      features: Schema.Array(
        Schema.Struct({ name: Schema.String, summary: Schema.optionalKey(Schema.String) }),
      ),
    }),
  ),
  settled: Schema.optionalKey(WireSettles),
});

/** Why files that name no repository are refused; null when each says which one it is in. */
const unplacedRefusal = (
  files: ReadonlyArray<string>,
  repositories: ReadonlyArray<string>,
  { commits }: ReadAt,
): string | null => {
  if (commits === undefined) return null;
  const names = commits.map(({ name }) => name);
  const unplaced = [...new Set(unplacedFiles(files, commits))];
  const unknown = repositories.filter((name) => !names.includes(name));
  if (unplaced.length === 0 && unknown.length === 0) return null;
  return [
    `Nothing was saved. This project has several repositories: ${names.join(", ")}.`,
    ...(unplaced.length === 0
      ? []
      : [
          `Write each file as \`<repository>:<path>\`, such as \`${names[0]}:src/routes/x.ts\`. These name no repository of the project:`,
          ...unplaced.slice(0, 25).map((file) => `- ${file}`),
          ...(unplaced.length > 25 ? [`- and ${unplaced.length - 25} more`] : []),
        ]),
    ...(unknown.length === 0 ? [] : [`No repository is named ${unknown.join(", ")}.`]),
  ].join("\n");
};

export interface FeatureMapMcpShape {
  readonly save: (
    caller: Caller,
    input: FeatureMapSaveInput,
  ) => Effect.Effect<McpSchema.CallToolResult>;
  readonly setArchitecture: (
    caller: Caller,
    input: FeatureMapArchitectureInput,
  ) => Effect.Effect<McpSchema.CallToolResult>;
  readonly finish: (
    caller: Caller,
    input: FeatureMapFinishInput,
  ) => Effect.Effect<McpSchema.CallToolResult>;
}

/**
 * Structured MCP tools that let an authorized Feature Map generation (or per-feature architecture
 * scan) session stream features, user flows, state machines, database schemas, and Linear issue
 * links directly onto the project's Feature Map without dumping raw JSON into chat.
 */
export class FeatureMapMcp extends Context.Service<FeatureMapMcp, FeatureMapMcpShape>()(
  "@mend/sessions/mend-mcp/FeatureMapMcp",
) {
  static readonly layer: Layer.Layer<
    FeatureMapMcp,
    never,
    SessionsRepo | WorktreesRepo | ProjectSettingsRepo | FeatureCatalogueRepo
  > = Layer.effect(
    FeatureMapMcp,
    Effect.gen(function* () {
      const sessions = yield* SessionsRepo;
      const worktrees = yield* WorktreesRepo;
      const projectSettings = yield* ProjectSettingsRepo;
      const catalogue = yield* FeatureCatalogueRepo;

      const sessionContext = (caller: Caller) =>
        callerReading(caller).pipe(
          Effect.provideService(SessionsRepo, sessions),
          Effect.provideService(WorktreesRepo, worktrees),
        );

      const mutateMap = <A>(
        caller: Caller,
        transform: (
          map: FeatureMap,
          ctx: ReadAt & { readonly sessionId: string },
        ) => { readonly map: FeatureMap; readonly output: A } | { readonly error: string },
      ): Effect.Effect<
        { readonly ok: true; readonly output: A } | { readonly ok: false; readonly error: string }
      > =>
        Effect.gen(function* () {
          const resolved = yield* sessionContext(caller);
          if ("error" in resolved) return { ok: false as const, error: resolved.error };
          return yield* writeFeatureMap(resolved.projectId, (map) => transform(map, resolved)).pipe(
            Effect.provideService(ProjectSettingsRepo, projectSettings),
          );
        });

      const save = (caller: Caller, input: FeatureMapSaveInput) =>
        mutateMap(caller, (map, ctx) => {
          if (map.discovery?.session !== ctx.sessionId) {
            return {
              error:
                "This session is not the active Feature Map generation session for this project.",
            };
          }
          if (inInterview(map.discovery)) {
            return {
              error: `Nothing is mapped before a person accepts the outline. Propose it with ${FEATURE_MAP_OUTLINE_TOOL} and wait for the answer.`,
            };
          }
          const entries = [...(input.features ?? []), ...(input.updates ?? [])];
          const refusal = unplacedRefusal(
            entries.flatMap(({ evidence }) => evidence.files),
            entries.flatMap(({ repositories }) => repositories ?? []),
            ctx,
          );
          if (refusal !== null) return { error: refusal };
          const applied = applyFeatureMapSave(map, input, {
            ...ctx,
            uid: () => randomUUID(),
            now: Date.now(),
          });
          return {
            map: applied.map,
            output: {
              mappedCount: applied.mappedCount,
              featureNames: applied.featureNames,
            },
          };
        }).pipe(
          Effect.map((res) =>
            res.ok
              ? textResult(
                  `Saved ${res.output.mappedCount} active feature(s) to the Feature Map: ${res.output.featureNames.join(", ")}. Next, save the project's APIs with ${FEATURE_MAP_API_TOOL} and its queries with ${FEATURE_MAP_QUERIES_TOOL}, call ${FEATURE_MAP_ARCHITECTURE_TOOL} for each feature that has user flows, state machines, or database tables, then call ${FEATURE_MAP_FINISH_TOOL}.`,
                )
              : textResult(res.error, true),
          ),
        );

      const setArchitecture = Effect.fnUntraced(function* (
        caller: Caller,
        input: FeatureMapArchitectureInput,
      ) {
        const resolved = yield* sessionContext(caller);
        // The Database schema tab lists the catalogue's queries, whichever of the two came first.
        const queries =
          "error" in resolved || input.schema === undefined
            ? []
            : yield* catalogue.queries(resolved.projectId);
        const res = yield* mutateMap(caller, (map, ctx) => {
          const needle = input.feature.trim();
          const target = map.features.find(
            (f) =>
              !f.archived &&
              (f.id === needle || f.name.trim().toLowerCase() === needle.toLowerCase()),
          );
          if (!target) {
            return {
              error: `No active feature matches "${needle}". Active features: ${map.features
                .filter((f) => !f.archived)
                .map((f) => f.name)
                .join(", ")}`,
            };
          }
          const authorized =
            map.discovery?.session === ctx.sessionId ||
            target.architectureScan?.session === ctx.sessionId;
          if (!authorized) {
            return {
              error: "This session is not authorized to update architecture for this feature.",
            };
          }
          const refusal = unplacedRefusal(architectureFiles(input), [], ctx);
          if (refusal !== null) return { error: refusal };
          try {
            const applied = applyFeatureMapArchitecture(map, input, {
              ...ctx,
              now: Date.now(),
            });
            return {
              map: withCatalogueQueries(applied.map, queries),
              output: {
                featureName: applied.featureName,
                flows: input.flows?.length ?? 0,
                stateMachines: input.stateMachines?.length ?? 0,
                tables: input.schema?.tables.length ?? 0,
              },
            };
          } catch (err) {
            return { error: err instanceof Error ? err.message : "Could not apply architecture." };
          }
        });
        return res.ok
          ? textResult(
              `Saved architecture for "${res.output.featureName}" (${res.output.flows} flow(s), ${res.output.stateMachines} state machine(s), ${res.output.tables} table(s)).`,
            )
          : textResult(res.error, true);
      });

      const finish = Effect.fnUntraced(function* (caller: Caller, input: FeatureMapFinishInput) {
        const resolved = yield* sessionContext(caller);
        if ("error" in resolved) return textResult(resolved.error, true);
        const { discovery } = (yield* projectSettings.featureMap(resolved.projectId)).map;
        // A rebuild starts its catalogue again: a surface it did not save is no longer catalogued.
        if (discovery?.session === resolved.sessionId && discovery.mode === "replace") {
          yield* catalogue.keepOnly(resolved.projectId, resolved.sessionId);
        }
        const surfaces = yield* catalogue.surfaces(resolved.projectId);
        const queries = yield* catalogue.queries(resolved.projectId);
        const res = yield* mutateMap(caller, (map, ctx) => {
          if (map.discovery?.session !== ctx.sessionId) {
            return {
              error:
                "This session is not the active Feature Map generation session for this project.",
            };
          }
          return {
            map: withCatalogueCounts(applyFeatureMapFinish(map), ctx, surfaces, queries),
            output: { summary: input.summary ?? "" },
          };
        });
        return res.ok
          ? textResult(
              "Feature Map generation marked complete. Reply with a short 3-5 line plain-English summary (no raw JSON).",
            )
          : textResult(res.error, true);
      });

      return FeatureMapMcp.of({ save, setArchitecture, finish });
    }),
  );
}

export const FeatureMapToolsLayer: Layer.Layer<
  never,
  never,
  FeatureMapMcp | FeatureInterviews | FeatureCatalogues
> = Layer.effectDiscard(
  Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const featureMap = yield* FeatureMapMcp;
    const interviews = yield* FeatureInterviews;
    // Read-only on the workspace repo (writes only to Mend's Feature Map UI state), matching
    // `html_render` and `proof_*` so Codex never pauses for tool approval.
    const annotations = {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    };

    yield* server.addTool({
      tool: new McpSchema.Tool({
        name: FEATURE_MAP_READING_TOOL,
        title: "Show what has been read",
        description:
          "Show the person what you are reading before you ask anything: every source with its status ('next', 'reading' or 'done') and a one-line summary, and the apps, packages and services found so far. Send the whole list each time.",
        inputSchema: toolJson(WireFeatureMapReadingSchema),
        annotations,
      }),
      annotations: Context.empty(),
      handle: asCaller((payload: unknown, caller) =>
        Schema.decodeUnknownEffect(FeatureMapReadingInput)(normalizePayload(payload)).pipe(
          Effect.mapError((error) => new McpSchema.InvalidParams({ message: error.message })),
          Effect.flatMap((params) => interviews.reading(caller, params)),
        ),
      ),
    });

    yield* server.addTool({
      tool: new McpSchema.Tool({
        name: FEATURE_MAP_ASK_TOOL,
        title: "Ask how to organise the map",
        description:
          "Ask a person one question about how the Feature Map is organised, and wait for the answer, which can take a long time. Give the facts you read and mark one option as recommended. For slicing, give each option the outline it would produce. Mend saves the answer in the map charter. If the call ends before it is answered, call it again with the same input.",
        inputSchema: toolJson(WireFeatureMapAskSchema),
        annotations,
      }),
      annotations: Context.empty(),
      handle: asCaller((payload: unknown, caller) =>
        Schema.decodeUnknownEffect(FeatureMapAskInput)(normalizePayload(payload)).pipe(
          Effect.mapError((error) => new McpSchema.InvalidParams({ message: error.message })),
          Effect.flatMap((params) => interviews.ask(caller, params)),
        ),
      ),
    });

    yield* server.addTool({
      tool: new McpSchema.Tool({
        name: FEATURE_MAP_OUTLINE_TOOL,
        title: "Propose the map's outline",
        description:
          "Propose the areas and features to map, and wait until a person accepts them, which can take a long time. They may move, rename, merge and split first: map exactly the outline this returns. If the call ends before it is answered, call it again with the same input.",
        inputSchema: toolJson(WireFeatureMapOutlineSchema),
        annotations,
      }),
      annotations: Context.empty(),
      handle: asCaller((payload: unknown, caller) =>
        Schema.decodeUnknownEffect(FeatureMapOutlineInput)(normalizePayload(payload)).pipe(
          Effect.mapError((error) => new McpSchema.InvalidParams({ message: error.message })),
          Effect.flatMap((params) => interviews.proposeOutline(caller, params)),
        ),
      ),
    });

    yield* server.addTool({
      tool: new McpSchema.Tool({
        name: FEATURE_MAP_SAVE_TOOL,
        title: "Save project Feature Map",
        description:
          "Save product features, product areas, code references, verification recipes, prerequisite links, and Linear issue links directly onto the project's Feature Map. Use mode 'replace' for the first batch of a clean rebuild, or 'update' for incremental updates or additional area batches. In a project with several repositories, every file is written `<repository>:<path>`, and `repositories` names any other repository a feature is in.",
        inputSchema: toolJson(WireFeatureMapSaveSchema),
        annotations,
      }),
      annotations: Context.empty(),
      handle: asCaller((payload: unknown, caller) =>
        Schema.decodeUnknownEffect(FeatureMapSaveInput)(normalizePayload(payload)).pipe(
          Effect.mapError((error) => new McpSchema.InvalidParams({ message: error.message })),
          Effect.flatMap((params) => featureMap.save(caller, params)),
        ),
      ),
    });

    yield* server.addTool({
      tool: new McpSchema.Tool({
        name: FEATURE_MAP_ARCHITECTURE_TOOL,
        title: "Save feature architecture",
        description:
          "Attach verified User flows, State machines, and Database schema (tables, columns, indexes, queries) to one active feature on the project's Feature Map. In a project with several repositories, every file is written `<repository>:<path>`.",
        inputSchema: toolJson(WireFeatureMapArchitectureSchema),
        annotations,
      }),
      annotations: Context.empty(),
      handle: asCaller((payload: unknown, caller) =>
        Schema.decodeUnknownEffect(FeatureMapArchitectureInput)(normalizePayload(payload)).pipe(
          Effect.mapError((error) => new McpSchema.InvalidParams({ message: error.message })),
          Effect.flatMap((params) => featureMap.setArchitecture(caller, params)),
        ),
      ),
    });

    yield* addCatalogueTools(annotations);

    yield* server.addTool({
      tool: new McpSchema.Tool({
        name: FEATURE_MAP_FINISH_TOOL,
        title: "Finish Feature Map generation",
        description:
          "Mark the active Feature Map generation complete once features and their code architecture have been saved.",
        inputSchema: toolJson(WireFeatureMapFinishSchema),
        annotations,
      }),
      annotations: Context.empty(),
      handle: asCaller((payload: unknown, caller) =>
        Schema.decodeUnknownEffect(FeatureMapFinishInput)(normalizePayload(payload ?? {})).pipe(
          Effect.mapError((error) => new McpSchema.InvalidParams({ message: error.message })),
          Effect.flatMap((params) => featureMap.finish(caller, params)),
        ),
      ),
    });
  }),
).pipe(Layer.provide(McpServer.McpServer.layer));
