import { FeatureCatalogueRepo } from "@mend/db";
import type { ApiSurface, CatalogueQuery } from "@mend/domain/feature-catalogue";
import type { OpenApiDocument } from "@mend/domain/openapi";
import { Effect, Layer } from "effect";

/** A catalogue held in memory, for one project. */
export const memoryCatalogue = () => {
  const surfaces = new Map<
    string,
    { readonly by: string; readonly surface: ApiSurface; readonly document: OpenApiDocument }
  >();
  const queries = new Map<string, { readonly by: string; readonly query: CatalogueQuery }>();
  const documentOf = (id: string) => {
    const row = surfaces.get(id);
    return row === undefined ? null : { id, kind: row.surface.kind, document: row.document };
  };
  const layer: Layer.Layer<FeatureCatalogueRepo> = Layer.succeed(
    FeatureCatalogueRepo,
    FeatureCatalogueRepo.of({
      surfaces: () => Effect.sync(() => [...surfaces.values()].map((row) => row.surface)),
      documents: () =>
        Effect.sync(() => [...surfaces.keys()].flatMap((id) => documentOf(id) ?? [])),
      document: (_project, id) => Effect.sync(() => documentOf(id)),
      saveSurface: (_project, by, surface, document) =>
        Effect.sync(() => void surfaces.set(surface.id, { by, surface, document })),
      removeSurface: (_project, id) => Effect.sync(() => surfaces.delete(id)),
      queries: () => Effect.sync(() => [...queries.values()].map((row) => row.query)),
      query: (_project, id) => Effect.sync(() => queries.get(id)?.query ?? null),
      saveQueries: (_project, by, input) =>
        Effect.sync(() => {
          if (input.replace) queries.clear();
          for (const id of input.removed) queries.delete(id);
          for (const query of input.queries) queries.set(query.id, { by, query });
        }),
      keepOnly: (_project, by) =>
        Effect.sync(() => {
          for (const [id, row] of surfaces) if (row.by !== by) surfaces.delete(id);
          for (const [id, row] of queries) if (row.by !== by) queries.delete(id);
        }),
    }),
  );
  return { layer, surfaces, queries };
};
