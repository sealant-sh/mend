import type { ProjectId, SessionId } from "@mend/domain";
import { ApiSurface, CatalogueQuery } from "@mend/domain/feature-catalogue";
import type { OpenApiDocument } from "@mend/domain/openapi";
import { and, asc, eq, inArray, ne } from "drizzle-orm";
import { Effect, Layer, Schema } from "effect";
import * as Context from "effect/Context";

import { MendDB } from "../client.ts";
import { featureMapApiSurfaces, featureMapQueries } from "../schema/workbench.ts";

const OpenApiDocumentRow = Schema.Record(Schema.String, Schema.Unknown);
const DocumentRow = Schema.Struct({
  id: Schema.String,
  kind: ApiSurface.fields.kind,
  document: OpenApiDocumentRow,
});

/** A row as the domain reads it: a project of one repository keeps no commit of each. */
const readRow = <R extends { readonly commits: unknown }>({ commits, ...row }: R) =>
  commits === null ? row : { ...row, commits };

export interface SurfaceDocument {
  readonly id: string;
  readonly kind: ApiSurface["kind"];
  readonly document: OpenApiDocument;
}

export interface FeatureCatalogueRepoShape {
  /** A project's API surfaces with their operations, without the documents. */
  readonly surfaces: (projectId: ProjectId) => Effect.Effect<ReadonlyArray<ApiSurface>>;
  readonly documents: (projectId: ProjectId) => Effect.Effect<ReadonlyArray<SurfaceDocument>>;
  readonly document: (
    projectId: ProjectId,
    surface: string,
  ) => Effect.Effect<SurfaceDocument | null>;
  /** Save a surface as a whole, over the one before it. */
  readonly saveSurface: (
    projectId: ProjectId,
    sessionId: SessionId,
    surface: ApiSurface,
    document: OpenApiDocument,
  ) => Effect.Effect<void>;
  readonly removeSurface: (projectId: ProjectId, surface: string) => Effect.Effect<boolean>;
  readonly queries: (projectId: ProjectId) => Effect.Effect<ReadonlyArray<CatalogueQuery>>;
  readonly query: (projectId: ProjectId, id: string) => Effect.Effect<CatalogueQuery | null>;
  /** Save queries over the ones with their ids; `replace` drops every other one first. */
  readonly saveQueries: (
    projectId: ProjectId,
    sessionId: SessionId,
    input: {
      readonly replace: boolean;
      readonly queries: ReadonlyArray<CatalogueQuery>;
      readonly removed: ReadonlyArray<string>;
    },
  ) => Effect.Effect<void>;
  /** Drop what another run saved: a rebuilt map starts from what this one read. */
  readonly keepOnly: (projectId: ProjectId, sessionId: SessionId) => Effect.Effect<void>;
}

/** The APIs and queries catalogued beside a project's feature map (ADR 0033). */
export class FeatureCatalogueRepo extends Context.Service<
  FeatureCatalogueRepo,
  FeatureCatalogueRepoShape
>()("@mend/db/repos/FeatureCatalogueRepo") {
  static readonly make: Effect.Effect<FeatureCatalogueRepoShape, never, MendDB> = Effect.gen(
    function* () {
      const db = yield* MendDB;
      const surfaceColumns = {
        id: featureMapApiSurfaces.id,
        commit: featureMapApiSurfaces.commit,
        commits: featureMapApiSurfaces.commits,
        name: featureMapApiSurfaces.name,
        kind: featureMapApiSurfaces.kind,
        source: featureMapApiSurfaces.source,
        mode: featureMapApiSurfaces.mode,
        operations: featureMapApiSurfaces.operations,
      };
      const documentColumns = {
        id: featureMapApiSurfaces.id,
        kind: featureMapApiSurfaces.kind,
        document: featureMapApiSurfaces.document,
      };
      return FeatureCatalogueRepo.of({
        surfaces: Effect.fnUntraced(function* (projectId) {
          const rows = yield* db
            .select(surfaceColumns)
            .from(featureMapApiSurfaces)
            .where(eq(featureMapApiSurfaces.projectId, projectId))
            .orderBy(asc(featureMapApiSurfaces.name))
            .pipe(Effect.orDie);
          return yield* Schema.decodeUnknownEffect(Schema.Array(ApiSurface))(
            rows.map(readRow),
          ).pipe(Effect.orDie);
        }),
        documents: Effect.fnUntraced(function* (projectId) {
          const rows = yield* db
            .select(documentColumns)
            .from(featureMapApiSurfaces)
            .where(eq(featureMapApiSurfaces.projectId, projectId))
            .orderBy(asc(featureMapApiSurfaces.name))
            .pipe(Effect.orDie);
          return yield* Schema.decodeUnknownEffect(Schema.Array(DocumentRow))(rows).pipe(
            Effect.orDie,
          );
        }),
        document: Effect.fnUntraced(function* (projectId, surface) {
          const [row] = yield* db
            .select(documentColumns)
            .from(featureMapApiSurfaces)
            .where(
              and(
                eq(featureMapApiSurfaces.projectId, projectId),
                eq(featureMapApiSurfaces.id, surface),
              ),
            )
            .pipe(Effect.orDie);
          return row === undefined
            ? null
            : yield* Schema.decodeUnknownEffect(DocumentRow)(row).pipe(Effect.orDie);
        }),
        saveSurface: Effect.fnUntraced(function* (projectId, sessionId, surface, document) {
          const values = {
            commit: surface.commit,
            commits: surface.commits ?? null,
            sessionId,
            name: surface.name,
            kind: surface.kind,
            source: surface.source,
            mode: surface.mode,
            operations: surface.operations,
            document,
            updatedAt: new Date(),
          };
          yield* db
            .insert(featureMapApiSurfaces)
            .values({ projectId, id: surface.id, ...values })
            .onConflictDoUpdate({
              target: [featureMapApiSurfaces.projectId, featureMapApiSurfaces.id],
              set: values,
            })
            .pipe(Effect.orDie);
        }),
        removeSurface: Effect.fnUntraced(function* (projectId, surface) {
          const rows = yield* db
            .delete(featureMapApiSurfaces)
            .where(
              and(
                eq(featureMapApiSurfaces.projectId, projectId),
                eq(featureMapApiSurfaces.id, surface),
              ),
            )
            .returning({ id: featureMapApiSurfaces.id })
            .pipe(Effect.orDie);
          return rows.length > 0;
        }),
        queries: Effect.fnUntraced(function* (projectId) {
          const rows = yield* db
            .select()
            .from(featureMapQueries)
            .where(eq(featureMapQueries.projectId, projectId))
            .orderBy(asc(featureMapQueries.name), asc(featureMapQueries.id))
            .pipe(Effect.orDie);
          return yield* Schema.decodeUnknownEffect(Schema.Array(CatalogueQuery))(
            rows.map(readRow),
          ).pipe(Effect.orDie);
        }),
        query: Effect.fnUntraced(function* (projectId, id) {
          const [row] = yield* db
            .select()
            .from(featureMapQueries)
            .where(and(eq(featureMapQueries.projectId, projectId), eq(featureMapQueries.id, id)))
            .pipe(Effect.orDie);
          return row === undefined
            ? null
            : yield* Schema.decodeUnknownEffect(CatalogueQuery)(readRow(row)).pipe(Effect.orDie);
        }),
        saveQueries: Effect.fnUntraced(function* (projectId, sessionId, input) {
          const over = [...input.removed, ...input.queries.map((query) => query.id)];
          yield* db
            .transaction((tx) =>
              Effect.gen(function* () {
                if (input.replace || over.length > 0) {
                  yield* tx
                    .delete(featureMapQueries)
                    .where(
                      and(
                        eq(featureMapQueries.projectId, projectId),
                        input.replace ? undefined : inArray(featureMapQueries.id, over),
                      ),
                    );
                }
                if (input.queries.length > 0) {
                  yield* tx
                    .insert(featureMapQueries)
                    .values(input.queries.map((query) => ({ projectId, sessionId, ...query })));
                }
              }),
            )
            .pipe(Effect.orDie);
        }),
        keepOnly: Effect.fnUntraced(function* (projectId, sessionId) {
          yield* db
            .delete(featureMapApiSurfaces)
            .where(
              and(
                eq(featureMapApiSurfaces.projectId, projectId),
                ne(featureMapApiSurfaces.sessionId, sessionId),
              ),
            )
            .pipe(Effect.orDie);
          yield* db
            .delete(featureMapQueries)
            .where(
              and(
                eq(featureMapQueries.projectId, projectId),
                ne(featureMapQueries.sessionId, sessionId),
              ),
            )
            .pipe(Effect.orDie);
        }),
      });
    },
  );

  static readonly layer: Layer.Layer<FeatureCatalogueRepo, never, MendDB> = Layer.effect(
    this,
    this.make,
  );
}
