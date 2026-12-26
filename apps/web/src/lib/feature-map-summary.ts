import type { FeatureMapSummaryDto } from "./api.ts";

/**
 * Each project's feature map at a glance, as the Projects page's Feature map column, the project
 * picker on a map and ⌘K describe it. A project with no map yet has no summary.
 */
export type FeatureMapSummary = FeatureMapSummaryDto;

/** "1 feature", "24 features". */
export const featureCountWords = (count: number): string =>
  count === 1 ? "1 feature" : `${count} features`;

/** "1 open bug", "3 open bugs"; none says nothing. */
export const openBugWords = (count: number): string | null =>
  count === 0 ? null : count === 1 ? "1 open bug" : `${count} open bugs`;

/**
 * One line about a project's map: "24 features · 1 open bug", "Generating · 9 features so far",
 * "Generating", or "No feature map yet" when the project has none.
 */
export const featureMapWords = (summary: FeatureMapSummary | undefined): string => {
  if (summary === undefined) return "No feature map yet";
  if (summary.generating)
    return summary.featureCount === 0
      ? "Generating"
      : `Generating · ${featureCountWords(summary.featureCount)} so far`;
  const bugs = openBugWords(summary.openBugs);
  return bugs === null
    ? featureCountWords(summary.featureCount)
    : `${featureCountWords(summary.featureCount)} · ${bugs}`;
};

/** Summaries by project, for the lists that read one per row. */
export const summariesByProject = (
  summaries: ReadonlyArray<FeatureMapSummary> | undefined,
): ReadonlyMap<string, FeatureMapSummary> =>
  new Map((summaries ?? []).map((summary) => [summary.projectId, summary] as const));
