import { skipToken, useQueries } from "@tanstack/react-query";

import { useTRPC } from "#/lib/trpc";

import { touchedFeatureFiles, type Progress, type TouchedScope } from "./model.ts";

const MAX_SCOPED_CHANGES = 5;

export interface ChangeScopeData {
  readonly paths: readonly string[];
  readonly count: number;
  readonly scope: TouchedScope | null;
}

/**
 * Resolve deterministic changed-file scope for up to 5 active changes with worktrees,
 * intersecting worktree slice files against a feature's evidence files. In a worktree of several
 * repositories every path names its repository, as `evidenceFiles` do (`currentFile`).
 */
export function useChangeScopes(
  changes: readonly Progress[],
  evidenceFiles: readonly string[] | undefined,
): ReadonlyMap<string, ChangeScopeData> {
  const trpc = useTRPC();
  const candidates = changes
    .filter((p): p is Progress & { change: Progress["change"] & { worktree: string } } =>
      Boolean(p.change.worktree),
    )
    .slice(0, MAX_SCOPED_CHANGES);

  const details = useQueries({
    queries: candidates.map((p) =>
      trpc.worktrees.detail.queryOptions({ id: p.change.worktree }, { staleTime: 30_000 }),
    ),
  });

  const slices = useQueries({
    queries: candidates.map((p, index) => {
      const detail = details[index];
      const latest =
        detail && !detail.isPending && !detail.isError ? detail.data.checkpoints.at(-1) : undefined;
      return trpc.worktrees.sliceFiles.queryOptions(
        latest ? { id: p.change.worktree, to: latest.id, across: true } : skipToken,
        { staleTime: Number.POSITIVE_INFINITY },
      );
    }),
  });

  const map = new Map<string, ChangeScopeData>();
  for (const [index, candidate] of candidates.entries()) {
    const slice = slices[index];
    if (!slice || slice.isPending || slice.isError) continue;
    const paths = slice.data.paths.filter(Boolean);
    map.set(candidate.change.id, {
      paths,
      count: slice.data.count,
      scope: touchedFeatureFiles(paths, evidenceFiles),
    });
  }
  return map;
}
