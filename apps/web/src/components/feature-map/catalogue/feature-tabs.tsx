import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";

import { useTRPC } from "#/lib/trpc";

import { counted, LoadFailed, Loading, OperationRow, QueryLine } from "./parts.tsx";

/** A feature's operations and queries: its APIs and Queries tabs, and their counts. */
export const useFeatureCatalogue = (projectId: string, featureId: string | undefined) => {
  const trpc = useTRPC();
  return useQuery(
    trpc.projects.featureCatalogue.queryOptions(
      { id: projectId, feature: featureId ?? "" },
      { enabled: featureId !== undefined },
    ),
  );
};

/** A feature's APIs or Queries tab: its rows, each opening in the catalogue it is from. */
export function FeatureCatalogueTab({
  projectId,
  featureId,
  show,
}: {
  readonly projectId: string;
  readonly featureId: string;
  readonly show: "apis" | "queries";
}) {
  const catalogue = useFeatureCatalogue(projectId, featureId);
  if (catalogue.isPending) return <Loading words={`Loading the feature's ${show}`} />;
  if (catalogue.isError)
    return (
      <LoadFailed
        error={catalogue.error}
        words="Couldn't load this feature's APIs and queries."
        retry={() => void catalogue.refetch()}
      />
    );
  const { operations, queries } = catalogue.data;
  return show === "apis" ? (
    <section>
      <div className="flex items-baseline justify-between gap-3 border-b pb-2.5">
        <h3 className="text-row font-semibold">APIs</h3>
        <span className="text-meta text-muted-foreground">
          {counted(operations.length, "operation", "operations")}
        </span>
      </div>
      <ul className="divide-y border-b">
        {operations.map((operation) => (
          <OperationRow key={operation.id} projectId={projectId} operation={operation} />
        ))}
      </ul>
    </section>
  ) : (
    <section>
      <div className="flex items-baseline justify-between gap-3 border-b pb-2.5">
        <h3 className="text-row font-semibold">Queries</h3>
        <Link
          to="/projects/$projectId/features/queries/{-$queryId}"
          params={{ projectId }}
          search={{ feature: featureId }}
          className="text-meta text-info hover:underline"
        >
          Open {counted(queries.length, "query", "queries")} in the catalogue
        </Link>
      </div>
      <ul className="divide-y border-b">
        {queries.map((query) => (
          <QueryLine key={query.id} projectId={projectId} query={query} />
        ))}
      </ul>
    </section>
  );
}
