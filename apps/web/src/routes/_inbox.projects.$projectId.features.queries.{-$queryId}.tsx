import { createFileRoute } from "@tanstack/react-router";

import { QueriesPage } from "#/components/feature-map/catalogue/queries-view";
import { querySearch } from "#/components/feature-map/catalogue/query-search";

/** A project's database queries, inside its Feature map, with one open. */
export const Route = createFileRoute("/_inbox/projects/$projectId/features/queries/{-$queryId}")({
  validateSearch: querySearch,
  component: ProjectQueries,
});

function ProjectQueries() {
  const { projectId, queryId } = Route.useParams();
  const search = Route.useSearch();
  const navigate = Route.useNavigate();
  return (
    <QueriesPage
      projectId={projectId}
      queryId={queryId}
      search={querySearch({ ...search })}
      onSearch={(next) => void navigate({ search: next, replace: true })}
    />
  );
}
