import { NotFound, type OpenApiFormat } from "@mend/api-contracts";
import { FeatureCatalogueRepo, ProjectSettingsRepo } from "@mend/db";
import type { ProjectId } from "@mend/domain";
import {
  type ApiOperation,
  type CatalogueQuery,
  featureLinks,
  filterQueries,
  linkedQuery,
  linkedSurface,
  type QueryFilter,
  queryRow,
} from "@mend/domain/feature-catalogue";
import { describeOperation } from "@mend/domain/openapi";
import { exportOpenApi } from "@mend/sessions";
import { Effect } from "effect";

import { ProjectAccess } from "../../access.ts";

// The APIs and queries catalogued beside a project's feature map. Each read names features as the
// map has them now: a rebuild gives them new ids, and a row keeps the one it was saved with.

const linksOf = Effect.fnUntraced(function* (projectId: ProjectId) {
  return featureLinks((yield* (yield* ProjectSettingsRepo).featureMap(projectId)).map);
});

const surfacesOf = Effect.fnUntraced(function* (projectId: ProjectId) {
  const surfaces = yield* (yield* FeatureCatalogueRepo).surfaces(projectId);
  if (surfaces.length === 0) return [];
  const links = yield* linksOf(projectId);
  return surfaces.map((surface) => linkedSurface(surface, links));
});

const queriesOf = Effect.fnUntraced(function* (projectId: ProjectId) {
  const queries = yield* (yield* FeatureCatalogueRepo).queries(projectId);
  if (queries.length === 0) return [];
  const links = yield* linksOf(projectId);
  return queries.map((query): CatalogueQuery => linkedQuery(query, links));
});

export const featureMapApis = Effect.fnUntraced(function* (projectId: ProjectId) {
  yield* (yield* ProjectAccess).project(projectId);
  return yield* surfacesOf(projectId);
});

export const featureMapOperation = Effect.fnUntraced(function* (
  projectId: ProjectId,
  operationId: string,
) {
  yield* (yield* ProjectAccess).project(projectId);
  for (const { operations, ...surface } of yield* surfacesOf(projectId)) {
    const operation = operations.find((each) => each.id === operationId);
    if (operation === undefined) continue;
    const row = yield* (yield* FeatureCatalogueRepo).document(projectId, surface.id);
    const detail = row === null ? null : describeOperation(row.document, surface.kind, operation);
    if (detail === null) break;
    const queries = yield* queriesOf(projectId);
    return {
      surface,
      operation,
      detail,
      queries: queries.filter((query) => query.operations.includes(operation.id)).map(queryRow),
    };
  }
  return yield* new NotFound({ id: operationId });
});

export const exportFeatureMapApis = Effect.fnUntraced(function* (
  projectId: ProjectId,
  format: OpenApiFormat,
) {
  const project = yield* (yield* ProjectAccess).project(projectId);
  const catalogue = yield* FeatureCatalogueRepo;
  const surfaces = yield* catalogue.documents(projectId);
  if (surfaces.length === 0) return yield* new NotFound({ id: projectId });
  const { map } = yield* (yield* ProjectSettingsRepo).featureMap(projectId);
  return exportOpenApi({
    title: project.name,
    version: map.catalogue?.commit.slice(0, 12) ?? "1",
    format,
    surfaces,
  });
});

export const featureMapQueries = Effect.fnUntraced(function* (
  projectId: ProjectId,
  filter: QueryFilter,
) {
  yield* (yield* ProjectAccess).project(projectId);
  return filterQueries(yield* queriesOf(projectId), filter).map(queryRow);
});

export const featureMapQuery = Effect.fnUntraced(function* (projectId: ProjectId, id: string) {
  yield* (yield* ProjectAccess).project(projectId);
  const query = yield* (yield* FeatureCatalogueRepo).query(projectId, id);
  if (query === null) return yield* new NotFound({ id });
  const linked: CatalogueQuery = linkedQuery(query, yield* linksOf(projectId));
  const operations = (yield* surfacesOf(projectId)).flatMap((surface) =>
    surface.operations.filter((operation) => query.operations.includes(operation.id)),
  );
  return { query: linked, operations };
});

export const featureCatalogue = Effect.fnUntraced(function* (
  projectId: ProjectId,
  feature: string,
) {
  yield* (yield* ProjectAccess).project(projectId);
  const operations: ReadonlyArray<ApiOperation> = (yield* surfacesOf(projectId)).flatMap(
    (surface) => surface.operations.filter((operation) => operation.feature?.id === feature),
  );
  return {
    operations,
    queries: filterQueries(yield* queriesOf(projectId), { feature }).map(queryRow),
  };
});
