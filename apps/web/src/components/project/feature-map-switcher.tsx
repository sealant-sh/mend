import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@mend/ui/components/ui/dropdown-menu";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { CheckIcon, ChevronDownIcon, FolderIcon } from "lucide-react";

import { featureMapWords, summariesByProject } from "#/lib/feature-map-summary";
import { useTRPC } from "#/lib/trpc";

/**
 * The project's name in its header while its Feature map tab is open (Doop "Feature map ·
 * Navigation", A1): a menu of every project you can open, those with a feature map first, each
 * with what its map holds, that opens the same tab in the project picked.
 */
export function FeatureMapSwitcher({
  projectId,
  projectName,
}: {
  readonly projectId: string;
  readonly projectName: string;
}) {
  const trpc = useTRPC();
  const projects = useQuery(trpc.projects.list.queryOptions());
  const summaries = useQuery(
    trpc.projects.featureMapSummary.queryOptions(undefined, { staleTime: 30_000, retry: false }),
  );
  const byProject =
    summaries.isPending || summaries.isError ? undefined : summariesByProject(summaries.data);
  const list = projects.isPending || projects.isError ? [] : projects.data;
  const mapped = list.filter((project) => byProject?.has(project.id) === true);
  const unmapped = list.filter((project) => byProject?.has(project.id) !== true);
  const item = (project: { readonly id: string; readonly name: string }) => (
    <DropdownMenuItem
      key={project.id}
      render={<Link to="/projects/$projectId/features" params={{ projectId: project.id }} />}
    >
      <span className="grid size-4 shrink-0 place-items-center">
        {project.id === projectId ? <CheckIcon aria-hidden className="text-primary" /> : null}
      </span>
      <span className="grid min-w-0 flex-1">
        <span className="truncate">{project.name}</span>
        {byProject === undefined ? null : (
          <span className="truncate text-meta text-muted-foreground">
            {featureMapWords(byProject.get(project.id))}
          </span>
        )}
      </span>
    </DropdownMenuItem>
  );
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        aria-label={`${projectName}, switch project`}
        className="-mx-1.5 flex min-w-0 items-center gap-1 rounded-md px-1.5 py-0.5 font-medium outline-none hover:bg-muted focus-visible:ring-3 focus-visible:ring-ring/50 data-popup-open:bg-muted"
      >
        <span className="min-w-0 truncate">{projectName}</span>
        <ChevronDownIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
      </DropdownMenuTrigger>
      <DropdownMenuContent width="lg" align="start" sideOffset={6}>
        {projects.isPending ? (
          <DropdownMenuLabel>Reading your projects…</DropdownMenuLabel>
        ) : projects.isError ? (
          <DropdownMenuLabel>Your projects didn't load.</DropdownMenuLabel>
        ) : (
          <>
            {mapped.length > 0 ? (
              <DropdownMenuGroup>
                <DropdownMenuLabel>Projects with a feature map</DropdownMenuLabel>
                {mapped.map(item)}
              </DropdownMenuGroup>
            ) : null}
            {mapped.length > 0 && unmapped.length > 0 ? <DropdownMenuSeparator /> : null}
            {unmapped.length > 0 ? (
              <DropdownMenuGroup>
                <DropdownMenuLabel>
                  {byProject === undefined ? "Projects" : "No feature map yet"}
                </DropdownMenuLabel>
                {unmapped.map(item)}
              </DropdownMenuGroup>
            ) : null}
          </>
        )}
        <DropdownMenuSeparator />
        <DropdownMenuItem render={<Link to="/projects" />}>
          <FolderIcon aria-hidden className="text-muted-foreground" />
          All projects
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
