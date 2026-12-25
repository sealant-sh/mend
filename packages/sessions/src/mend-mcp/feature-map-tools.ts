import { randomUUID } from "node:crypto";

import { ProjectSettingsRepo, SessionsRepo, WorktreesRepo } from "@mend/db";
import {
  applyFeatureMapArchitecture,
  applyFeatureMapFinish,
  applyFeatureMapSave,
  FEATURE_MAP_ARCHITECTURE_TOOL,
  FEATURE_MAP_FINISH_TOOL,
  FEATURE_MAP_SAVE_TOOL,
  FeatureMap,
  FeatureMapArchitectureInput,
  FeatureMapFinishInput,
  FeatureMapSaveInput,
} from "@mend/domain/workbench";
import { Context, Effect, Layer, Schema } from "effect";
import { McpSchema, McpServer } from "effect/ai";

import { asCaller, type Caller } from "./caller.ts";

const toolJson = (schema: Schema.Top) => {
  const document = Schema.toJsonSchemaDocument(schema);
  return Schema.decodeUnknownSync(McpSchema.ToolJson)(
    Object.keys(document.definitions).length === 0
      ? document.schema
      : { ...document.schema, $defs: document.definitions },
  );
};

// Flat, regex-free, anyOf-free MCP wire schemas so Codex and Claude register all three tools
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

const normalizePayload = (value: unknown, parentKey?: string): unknown => {
  if (typeof value === "string") return value.trim();
  if (Array.isArray(value)) return value.map((item) => normalizePayload(item, parentKey));
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      if (v === undefined) continue;
      if (v === null && k !== "area") continue;
      out[k] = normalizePayload(v, k);
    }
    return out;
  }
  return value;
};

const textResult = (text: string, isError = false): McpSchema.CallToolResult =>
  new McpSchema.CallToolResult({
    content: [{ type: "text", text }],
    ...(isError ? { isError: true } : {}),
  });

const MAX_SAVE_ATTEMPTS = 6;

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
    SessionsRepo | WorktreesRepo | ProjectSettingsRepo
  > = Layer.effect(
    FeatureMapMcp,
    Effect.gen(function* () {
      const sessions = yield* SessionsRepo;
      const worktrees = yield* WorktreesRepo;
      const projectSettings = yield* ProjectSettingsRepo;

      const sessionContext = (caller: Caller) =>
        Effect.gen(function* () {
          const session = yield* sessions
            .byId(caller.sessionId)
            .pipe(Effect.catch(() => Effect.succeed(null)));
          if (session === null) {
            return { error: "Session not found." } as const;
          }
          const worktree = yield* worktrees
            .byId(session.worktreeId)
            .pipe(Effect.catch(() => Effect.succeed(null)));
          if (worktree === null || !worktree.baseSha) {
            return { error: "Could not resolve this session's base commit." } as const;
          }
          return {
            projectId: session.projectId,
            commit: worktree.baseSha,
            sessionId: session.id,
          } as const;
        });

      const mutateMap = <A>(
        caller: Caller,
        transform: (
          map: FeatureMap,
          ctx: { readonly sessionId: string; readonly commit: string },
        ) => { readonly map: FeatureMap; readonly output: A } | { readonly error: string },
      ): Effect.Effect<
        { readonly ok: true; readonly output: A } | { readonly ok: false; readonly error: string }
      > =>
        Effect.gen(function* () {
          const resolved = yield* sessionContext(caller);
          if ("error" in resolved) return { ok: false as const, error: resolved.error };
          for (let attempt = 0; attempt < MAX_SAVE_ATTEMPTS; attempt++) {
            const snapshot = yield* projectSettings.featureMap(resolved.projectId);
            const result = transform(snapshot.map, {
              sessionId: resolved.sessionId,
              commit: resolved.commit,
            });
            if ("error" in result) return { ok: false as const, error: result.error };
            if (!Schema.is(FeatureMap)(result.map)) {
              return {
                ok: false as const,
                error:
                  "The resulting feature map failed validation. Check IDs, links, and field limits.",
              };
            }
            const nextRev = yield* projectSettings.saveFeatureMap(resolved.projectId, {
              revision: snapshot.revision,
              map: result.map,
            });
            if (nextRev !== null) {
              return { ok: true as const, output: result.output };
            }
          }
          return {
            ok: false as const,
            error: "Feature map changed concurrently; retry this tool call.",
          };
        });

      const save = (caller: Caller, input: FeatureMapSaveInput) =>
        mutateMap(caller, (map, ctx) => {
          if (map.discovery?.session !== ctx.sessionId) {
            return {
              error:
                "This session is not the active Feature Map generation session for this project.",
            };
          }
          const applied = applyFeatureMapSave(map, input, {
            sessionId: ctx.sessionId,
            commit: ctx.commit,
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
                  `Saved ${res.output.mappedCount} active feature(s) to the Feature Map: ${res.output.featureNames.join(", ")}. Next, call ${FEATURE_MAP_ARCHITECTURE_TOOL} for each feature that has user flows, state machines, or database tables, then call ${FEATURE_MAP_FINISH_TOOL}.`,
                )
              : textResult(res.error, true),
          ),
        );

      const setArchitecture = (caller: Caller, input: FeatureMapArchitectureInput) =>
        mutateMap(caller, (map, ctx) => {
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
          try {
            const applied = applyFeatureMapArchitecture(map, input, {
              sessionId: ctx.sessionId,
              commit: ctx.commit,
              now: Date.now(),
            });
            return {
              map: applied.map,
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
        }).pipe(
          Effect.map((res) =>
            res.ok
              ? textResult(
                  `Saved architecture for "${res.output.featureName}" (${res.output.flows} flow(s), ${res.output.stateMachines} state machine(s), ${res.output.tables} table(s)).`,
                )
              : textResult(res.error, true),
          ),
        );

      const finish = (caller: Caller, input: FeatureMapFinishInput) =>
        mutateMap(caller, (map, ctx) => {
          if (map.discovery?.session !== ctx.sessionId) {
            return {
              error:
                "This session is not the active Feature Map generation session for this project.",
            };
          }
          return {
            map: applyFeatureMapFinish(map),
            output: { summary: input.summary ?? "" },
          };
        }).pipe(
          Effect.map((res) =>
            res.ok
              ? textResult(
                  "Feature Map generation marked complete. Reply with a short 3-5 line plain-English summary (no raw JSON).",
                )
              : textResult(res.error, true),
          ),
        );

      return FeatureMapMcp.of({ save, setArchitecture, finish });
    }),
  );
}

export const FeatureMapToolsLayer: Layer.Layer<never, never, FeatureMapMcp> = Layer.effectDiscard(
  Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const featureMap = yield* FeatureMapMcp;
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
        name: FEATURE_MAP_SAVE_TOOL,
        title: "Save project Feature Map",
        description:
          "Save product features, product areas, code references, verification recipes, prerequisite links, and Linear issue links directly onto the project's Feature Map. Use mode 'replace' for the first batch of a clean rebuild, or 'update' for incremental updates or additional area batches.",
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
          "Attach verified User flows, State machines, and Database schema (tables, columns, indexes, queries) to one active feature on the project's Feature Map.",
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
