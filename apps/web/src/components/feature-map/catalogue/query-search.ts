/**
 * The Queries view's filters as its address holds them. A file of its own: a route's search parser
 * is part of every page's first load, and the view must not be.
 */

/** What the address narrows the queries to. `feature` is a feature's id. */
export interface QuerySearch {
  readonly engine?: string;
  readonly layer?: string;
  readonly operation?: string;
  readonly table?: string;
  readonly feature?: string;
}

export const QUERY_FILTERS = ["engine", "layer", "operation", "table", "feature"] as const;

export const querySearch = (raw: Record<string, unknown>): QuerySearch =>
  Object.fromEntries(
    QUERY_FILTERS.flatMap((key) => {
      const value = raw[key];
      return typeof value === "string" && value !== "" ? [[key, value] as const] : [];
    }),
  );
