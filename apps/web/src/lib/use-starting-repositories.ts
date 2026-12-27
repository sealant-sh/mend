import { useQueries, useQuery } from "@tanstack/react-query";

import type { ProjectRepository } from "./starts-from.ts";
import { useTRPC } from "./trpc.ts";

/**
 * The repositories a new worktree starts in, when the project has several. Null for a project with
 * one, while they are read, and when they couldn't be. Only the branch pickers ask which repository
 * has which branch, so one that can't be read costs its branches there and nothing else.
 */
export const useStartingRepositories = (
  projectId: string | undefined,
): ReadonlyArray<ProjectRepository> | null => {
  const trpc = useTRPC();
  const read = useQuery({
    ...trpc.projects.repositories.queryOptions({ id: projectId ?? "" }),
    enabled: projectId !== undefined,
  });
  const listed = projectId === undefined || read.isPending || read.isError ? [] : read.data;
  const several = listed.length > 1 ? listed : [];
  const branchesRead = useQueries({
    queries: several.map((repository) =>
      trpc.projects.repositoryBranches.queryOptions(
        { id: repository.projectId, repositoryId: repository.id },
        { staleTime: 30_000, retry: false },
      ),
    ),
  });
  if (several.length === 0) return null;
  return several.map(({ id, name, defaultBranch }, at) => {
    const branches = branchesRead[at];
    const heads =
      branches === undefined || branches.isPending || branches.isError ? null : branches.data;
    return {
      id,
      name,
      defaultBranch,
      branches: heads?.map((branch) => branch.name) ?? null,
      heads: heads ?? [],
    };
  });
};
