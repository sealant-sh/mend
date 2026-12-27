import { codePlace, githubFileUrl, type MapRepository, type ReadAt } from "@mend/domain/workbench";
import { cn } from "@mend/ui/lib/utils";
import { useQuery } from "@tanstack/react-query";

import type { ProjectDto } from "#/lib/api";
import { useTRPC } from "#/lib/trpc";

/**
 * The project's repositories as the map links to them, in order; none while they are read. When
 * they can't be, the project's own address still opens the files of its first.
 */
export const useMapRepositories = (
  project: Pick<ProjectDto, "id" | "name" | "originUrl" | "defaultBranch">,
): ReadonlyArray<MapRepository> => {
  const trpc = useTRPC();
  const read = useQuery(
    trpc.projects.repositories.queryOptions({ id: project.id }, { staleTime: 30_000 }),
  );
  if (read.isPending) return [];
  return read.isError ? [project] : read.data;
};

/** A file of the map, on GitHub at the commit it was read at when its repository is there. */
export function CodeLink({
  repositories,
  at,
  file,
  line,
  className,
}: {
  readonly repositories: ReadonlyArray<MapRepository>;
  readonly at: ReadAt;
  readonly file: string;
  readonly line?: number | undefined;
  readonly className?: string | undefined;
}) {
  const place = codePlace(repositories, at, file);
  const url = githubFileUrl(place.repository?.originUrl ?? null, place.ref, place.path);
  const words = line ? `${place.words}:${line}` : place.words;
  if (url === null) return <span className={className}>{words}</span>;
  return (
    <a
      href={line ? `${url}#L${line}` : url}
      target="_blank"
      rel="noopener noreferrer"
      className={cn(className, "text-info hover:underline")}
    >
      {words}
    </a>
  );
}
