import { createHash } from "node:crypto";

import {
  FeatureCatalogueRepo,
  ProjectSettingsRepo,
  ProjectsRepo,
  SessionsRepo,
  WorktreesRepo,
} from "@mend/db";
import type { ProjectId } from "@mend/domain";
import {
  type ApiSurface,
  CATALOGUE_QUERY_LIMIT,
  type CatalogueQuery,
  type FeatureMapApiInput,
  type FeatureMapQueriesInput,
  type FeatureRef,
  featureLinks,
  parseSource,
  type QueryNote,
  type SourceRef,
  sourceWords,
  withCatalogueCounts,
  withCatalogueQueries,
} from "@mend/domain/feature-catalogue";
import { inInterview } from "@mend/domain/feature-interview";
import {
  FEATURE_EXTENSION,
  indexOperations,
  operationNames,
  operationsIn,
  slug,
  SOURCE_EXTENSION,
} from "@mend/domain/openapi";
import {
  FEATURE_MAP_OUTLINE_TOOL,
  FEATURE_MAP_QUERIES_TOOL,
  FEATURE_MAP_SAVE_TOOL,
} from "@mend/domain/workbench";
import { StoreReads } from "@mend/store";
import { Context, Effect, Layer, Result } from "effect";
import type { McpSchema } from "effect/ai";

import type { Caller } from "./caller.ts";
import { textResult } from "./feature-map-wire.ts";
import { callerCommit, writeFeatureMap } from "./feature-map-writes.ts";
import { addToDocument, mapOperations, readOpenApi, withFeature } from "./openapi-input.ts";

/** The largest spec Mend keeps, as JSON text. */
const MAX_DOCUMENT_BYTES = 8 * 1024 * 1024;
/** How many of a kind of problem one answer lists. */
const MAX_LISTED = 25;

const listed = (heading: string, problems: ReadonlyArray<string>): ReadonlyArray<string> =>
  problems.length === 0
    ? []
    : [
        `${heading}\n${problems
          .slice(0, MAX_LISTED)
          .map((problem) => `- ${problem}`)
          .join(
            "\n",
          )}${problems.length > MAX_LISTED ? `\n- and ${problems.length - MAX_LISTED} more` : ""}`,
      ];

const counted = (count: number, one: string, many: string) =>
  `${count} ${count === 1 ? one : many}`;

/** A query's id: readable, and the same in every run that finds it under its name and file. */
const queryId = (name: string, file: string) =>
  `${slug(name).slice(0, 60) || "query"}-${createHash("sha256").update(`${name}\0${file}`).digest("hex").slice(0, 8)}`;

export interface FeatureCataloguesShape {
  /** Save one API surface as an OpenAPI 3.1 document. */
  readonly setApi: (
    caller: Caller,
    input: FeatureMapApiInput,
  ) => Effect.Effect<McpSchema.CallToolResult>;
  /** Save database queries. */
  readonly setQueries: (
    caller: Caller,
    input: FeatureMapQueriesInput,
  ) => Effect.Effect<McpSchema.CallToolResult>;
}

/**
 * What a Feature Map generation catalogues beside the map: its APIs and its queries (ADR 0033).
 * Everything saved names a file the mapped commit holds; what does not is refused by name, and the
 * rest of the call is kept, so an agent sends only the refused ones again.
 */
export class FeatureCatalogues extends Context.Service<FeatureCatalogues, FeatureCataloguesShape>()(
  "@mend/sessions/mend-mcp/FeatureCatalogues",
) {
  static readonly make: Effect.Effect<
    FeatureCataloguesShape,
    never,
    | FeatureCatalogueRepo
    | ProjectSettingsRepo
    | ProjectsRepo
    | SessionsRepo
    | StoreReads
    | WorktreesRepo
  > = Effect.gen(function* () {
    const catalogue = yield* FeatureCatalogueRepo;
    const settings = yield* ProjectSettingsRepo;
    const projects = yield* ProjectsRepo;
    const reads = yield* StoreReads;
    const sessions = yield* SessionsRepo;
    const worktrees = yield* WorktreesRepo;

    /** The generation the calling session runs, once a person accepted its outline. */
    const generation = Effect.fnUntraced(function* (caller: Caller) {
      const at = yield* callerCommit(caller).pipe(
        Effect.provideService(SessionsRepo, sessions),
        Effect.provideService(WorktreesRepo, worktrees),
      );
      if (at.error !== undefined) return { error: at.error };
      const { map } = yield* settings.featureMap(at.projectId);
      if (map.discovery?.session !== at.sessionId) {
        return {
          error: "This session is not the active Feature Map generation session for this project.",
        };
      }
      if (inInterview(map.discovery)) {
        return {
          error: `Nothing is catalogued before a person accepts the outline. Propose it with ${FEATURE_MAP_OUTLINE_TOOL} and wait for the answer.`,
        };
      }
      const project = yield* projects
        .byId(at.projectId)
        .pipe(Effect.catch(() => Effect.succeed(null)));
      if (project === null) return { error: "Project not found." };
      const tracked = yield* reads
        .listTreeFiles(project.storePath, at.commit, Number.MAX_SAFE_INTEGER)
        .pipe(
          Effect.map((listing) => new Set(listing.files)),
          Effect.catch((error) =>
            Effect.logWarning("feature map: the mapped commit could not be listed").pipe(
              Effect.annotateLogs({ projectId: at.projectId, reason: error.message }),
              Effect.as(null),
            ),
          ),
        );
      if (tracked === null) return { error: "Mend could not read this commit's files. Try again." };
      return { ...at, map, storePath: project.storePath, tracked };
    });

    /** Bring the map in line with what the catalogue holds now. */
    const count = Effect.fnUntraced(function* (at: {
      readonly projectId: ProjectId;
      readonly commit: string;
    }) {
      const surfaces = yield* catalogue.surfaces(at.projectId);
      const queries = yield* catalogue.queries(at.projectId);
      return yield* writeFeatureMap(at.projectId, (map) => ({
        map: withCatalogueQueries(withCatalogueCounts(map, at.commit, surfaces, queries), queries),
        output: null,
      })).pipe(Effect.provideService(ProjectSettingsRepo, settings));
    });

    const setApi = Effect.fnUntraced(function* (caller: Caller, input: FeatureMapApiInput) {
      const at = yield* generation(caller);
      if (at.error !== undefined) return textResult(at.error, true);
      const { surface } = input;
      const id = slug(surface.name);
      if (id === "") return textResult("Give the surface a name with letters or digits.", true);

      if (input.mode === "remove") {
        const removed = yield* catalogue.removeSurface(at.projectId, id);
        if (!removed) return textResult(`No API surface is named "${surface.name}".`, true);
        yield* count(at);
        return textResult(`Removed "${surface.name}" from the APIs.`);
      }

      let sent = input.openapi;
      if (sent === undefined) {
        if (surface.mode !== "link") {
          return textResult("A generated surface needs its document in `openapi`.", true);
        }
        const file = at.tracked.has(surface.source)
          ? yield* reads
              .readBlob(at.storePath, at.commit, surface.source, MAX_DOCUMENT_BYTES)
              .pipe(Effect.catch(() => Effect.succeed(null)))
          : null;
        if (file === null || file.truncated) {
          return textResult(
            file === null
              ? `${surface.source} is not a file of this commit. Give the spec's tracked path as the surface's \`source\`.`
              : `${surface.source} is larger than ${MAX_DOCUMENT_BYTES / 1024 / 1024} MB, the most Mend reads.`,
            true,
          );
        }
        sent = new TextDecoder().decode(file.bytes);
      }
      const read = readOpenApi(sent);
      if (Result.isFailure(read)) return textResult(read.failure, true);

      const links = featureLinks(at.map);
      const given = new Map(
        (input.operations ?? []).map(
          (each) => [each.operation.trim().toLowerCase(), each] as const,
        ),
      );
      const used = new Set<string>();
      const refused: string[] = [];
      const handlers: string[] = [];
      const features: string[] = [];
      const kept = mapOperations(read.success, (found) => {
        const words = `${found.method.toUpperCase()} ${found.path}`;
        const names = operationNames(found).filter((name) => given.has(name));
        names.forEach((name) => used.add(name));
        const beside = names[0] === undefined ? undefined : given.get(names[0]);
        const own = (key: string) => {
          const value = found.operation[key];
          return typeof value === "string" && value.trim() !== "" ? value.trim() : null;
        };

        const handler = beside?.source ?? own(SOURCE_EXTENSION);
        const source = handler === null ? null : parseSource(handler);
        const known = source !== null && at.tracked.has(source.file) ? source : null;
        if (known === null && surface.mode === "generate") {
          refused.push(
            handler === null
              ? `${words}: no ${SOURCE_EXTENSION}`
              : `${words}: ${handler} is not a tracked file`,
          );
          return null;
        }
        // An operation the project's own spec has stays; only the wrong handler is left out.
        if (known === null && handler !== null) handlers.push(`${words}: ${handler}`);

        const named = beside?.feature ?? own(FEATURE_EXTENSION);
        const feature = named === null ? null : links.find(named);
        if (named !== null && feature === null) features.push(`${words}: "${named}"`);

        const { [SOURCE_EXTENSION]: _source, ...rest } = found.operation;
        return withFeature(
          known === null ? rest : { ...rest, [SOURCE_EXTENSION]: sourceWords(known) },
          feature?.id ?? null,
        );
      });
      if (operationsIn(kept).length === 0) {
        return textResult(
          ["Nothing was saved.", ...listed("Refused operations:", refused)].join("\n"),
          true,
        );
      }

      const before = input.mode === "update" ? yield* catalogue.document(at.projectId, id) : null;
      const document = before === null ? kept : addToDocument(before.document, kept);
      if (JSON.stringify(document).length > MAX_DOCUMENT_BYTES) {
        return textResult(
          `The document is larger than ${MAX_DOCUMENT_BYTES / 1024 / 1024} MB. Split it into more than one surface.`,
          true,
        );
      }
      // Operations saved in an earlier run may name a feature by an id this map no longer has.
      const earlier = new Map<string, FeatureRef>(
        before === null
          ? []
          : (yield* catalogue.surfaces(at.projectId)).flatMap((each) =>
              each.operations.flatMap(({ feature }) =>
                feature === null ? [] : [[feature.id, feature] as const],
              ),
            ),
      );
      const operations = indexOperations(
        { id, kind: surface.kind },
        document,
        (feature) => links.find(feature) ?? earlier.get(feature) ?? null,
      );
      const saved: ApiSurface = { id, ...surface, commit: at.commit, operations };
      yield* catalogue.saveSurface(at.projectId, at.sessionId, saved, document);
      yield* count(at);
      const unlinked = operations.filter((operation) => operation.feature === null).length;
      const unmatched = [...given.keys()].filter((name) => !used.has(name));
      return textResult(
        [
          `Saved "${surface.name}" with ${counted(operations.length, "operation", "operations")}.`,
          ...listed(
            'Refused, because the handler is not a tracked file. Correct these and send only them, with mode "update":',
            refused,
          ),
          ...listed("Saved without a handler, because the file is not tracked:", handlers),
          ...listed(
            `Saved without a feature, because the map has none by that name or id. Use the names given to ${FEATURE_MAP_SAVE_TOOL}:`,
            features,
          ),
          ...listed("In `operations`, but not in the document:", unmatched),
          ...(unlinked > 0 && features.length === 0
            ? [`${counted(unlinked, "operation has", "operations have")} no feature.`]
            : []),
          `Save the queries with ${FEATURE_MAP_QUERIES_TOOL} once every API surface is saved.`,
        ].join("\n"),
      );
    });

    const setQueries = Effect.fnUntraced(function* (caller: Caller, input: FeatureMapQueriesInput) {
      const at = yield* generation(caller);
      if (at.error !== undefined) return textResult(at.error, true);
      const links = featureLinks(at.map);
      const operationIds = new Map<string, string>();
      for (const surface of yield* catalogue.surfaces(at.projectId)) {
        for (const operation of surface.operations) {
          const own = operation.id.slice(surface.id.length + 1);
          for (const name of [
            operation.id,
            own,
            operation.name,
            `${operation.method} ${operation.path}`,
          ]) {
            const key = name.toLowerCase();
            if (!operationIds.has(key)) operationIds.set(key, operation.id);
          }
        }
      }
      const trackedSource = (value: string): SourceRef | null => {
        const source = parseSource(value);
        return source !== null && at.tracked.has(source.file) ? source : null;
      };

      const refused: string[] = [];
      const dropped: string[] = [];
      const queries = new Map<string, CatalogueQuery>();
      for (const entry of input.queries) {
        const words = `${entry.name} (${entry.file}:${entry.line})`;
        const id = queryId(entry.name, entry.file);
        if (!at.tracked.has(entry.file)) {
          refused.push(`${words}: not a tracked file`);
          continue;
        }
        if (queries.has(id)) {
          refused.push(`${words}: another query in this file has the same name`);
          continue;
        }
        const features = (entry.features ?? []).flatMap((name) => {
          const feature = links.find(name);
          if (feature === null) dropped.push(`${words}: no feature "${name}"`);
          return feature ?? [];
        });
        const operations = (entry.operations ?? []).flatMap((name) => {
          const operation = operationIds.get(name.trim().toLowerCase());
          if (operation === undefined) dropped.push(`${words}: no API operation "${name}"`);
          return operation ?? [];
        });
        const notes = (entry.notes ?? []).flatMap((note): ReadonlyArray<QueryNote> => {
          const source = note.source === undefined ? null : trackedSource(note.source);
          if (source === null && note.check === undefined) {
            dropped.push(`${words}: a note with neither a tracked call site nor a check to run`);
            return [];
          }
          return [
            {
              text: note.text,
              ...(source === null ? {} : { source }),
              ...(note.check === undefined ? {} : { check: note.check }),
            },
          ];
        });
        queries.set(id, {
          id,
          commit: at.commit,
          name: entry.name,
          engine: entry.engine,
          layer: entry.layer,
          operation: entry.operation,
          tables: [...new Set(entry.tables)],
          // Postgres keeps no NUL in text.
          statement: entry.statement.replaceAll("\0", ""),
          file: entry.file,
          line: entry.line,
          features: [...new Map(features.map((feature) => [feature.id, feature])).values()],
          operations: [...new Set(operations)],
          notes,
        });
      }
      const removed = (input.removed ?? []).map((query) => queryId(query.name, query.file));
      if (queries.size === 0 && removed.length === 0 && input.queries.length > 0) {
        return textResult(
          ["Nothing was saved.", ...listed("Refused queries:", refused)].join("\n"),
          true,
        );
      }
      const before = input.mode === "replace" ? [] : yield* catalogue.queries(at.projectId);
      const total = new Set([...before.map((query) => query.id), ...queries.keys()]).size;
      if (total > CATALOGUE_QUERY_LIMIT) {
        return textResult(
          `The catalogue keeps at most ${CATALOGUE_QUERY_LIMIT} queries. Leave out generated and test code.`,
          true,
        );
      }
      yield* catalogue.saveQueries(at.projectId, at.sessionId, {
        replace: input.mode === "replace",
        queries: [...queries.values()],
        removed,
      });
      yield* count(at);
      return textResult(
        [
          `Saved ${counted(queries.size, "query", "queries")}${removed.length === 0 ? "" : ` and removed ${removed.length}`}. The catalogue holds ${total - removed.filter((id) => before.some((query) => query.id === id) && !queries.has(id)).length}.`,
          ...listed('Refused. Correct these and send only them, with mode "update":', refused),
          ...listed("Left out of the queries saved:", dropped),
        ].join("\n"),
      );
    });

    return FeatureCatalogues.of({ setApi, setQueries });
  });

  static readonly layer: Layer.Layer<
    FeatureCatalogues,
    never,
    | FeatureCatalogueRepo
    | ProjectSettingsRepo
    | ProjectsRepo
    | SessionsRepo
    | StoreReads
    | WorktreesRepo
  > = Layer.effect(this, this.make);
}
