import type { InvalidateQueryFilters, QueryClient } from "@tanstack/react-query";

/**
 * `invalidateQueries` that lets a read already under way finish (`cancelRefetch: false`), then
 * reads each such query once more: that read may have been answered before the change this
 * invalidation announces, and finishing it would mark the query fresh with what is no longer so.
 */
export const invalidateLettingReadsFinish = async (
  client: QueryClient,
  filters: InvalidateQueryFilters,
): Promise<void> => {
  const underWay = client
    .getQueryCache()
    .findAll(filters)
    .filter((query) => query.state.fetchStatus === "fetching");
  await client.invalidateQueries(filters, { cancelRefetch: false });
  await Promise.all(
    underWay.map((query) =>
      client.invalidateQueries({ queryKey: query.queryKey, exact: true }, { cancelRefetch: false }),
    ),
  );
};
