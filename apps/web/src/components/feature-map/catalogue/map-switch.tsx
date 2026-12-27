import type { FeatureCatalogueCounts } from "@mend/domain/workbench";
import { cn } from "@mend/ui/lib/utils";
import { Link, type LinkProps } from "@tanstack/react-router";

export type MapView = "map" | "apis" | "queries";

/**
 * Map, APIs and Queries: three views of one generation, switched in the map's own toolbar (Doop
 * D1, D2). Each is an address, so these are links in the shape of the kit's Segmented.
 */
export function MapSwitch({
  projectId,
  current,
  counts,
}: {
  readonly projectId: string;
  readonly current: MapView;
  readonly counts: FeatureCatalogueCounts | undefined;
}) {
  const views: ReadonlyArray<{
    readonly view: MapView;
    readonly label: string;
    readonly count?: number | undefined;
    readonly link: LinkProps;
  }> = [
    {
      view: "map",
      label: "Map",
      link: { to: "/projects/$projectId/features", params: { projectId } },
    },
    {
      view: "apis",
      label: "APIs",
      count: counts?.operations,
      link: { to: "/projects/$projectId/features/apis/{-$operationId}", params: { projectId } },
    },
    {
      view: "queries",
      label: "Queries",
      count: counts?.queries,
      link: { to: "/projects/$projectId/features/queries/{-$queryId}", params: { projectId } },
    },
  ];
  return (
    <nav
      aria-label="Feature map views"
      className="inline-flex h-8 w-fit shrink-0 items-center rounded-lg bg-muted p-[3px] text-muted-foreground max-lg:h-11 max-lg:w-full"
    >
      {views.map(({ view, label, count, link }) => (
        <Link
          key={view}
          {...link}
          aria-current={view === current ? "page" : undefined}
          className={cn(
            "inline-flex h-full items-center justify-center gap-1.5 rounded-md border border-transparent px-3 text-sm font-medium whitespace-nowrap outline-none focus-visible:ring-3 focus-visible:ring-ring/50 max-lg:flex-1",
            view === current
              ? "bg-background text-foreground shadow-sm dark:border-input dark:bg-input/30"
              : "hover:text-foreground",
          )}
        >
          {label}
          {count === undefined ? null : (
            <span className="text-2xs font-normal text-muted-foreground tabular-nums">{count}</span>
          )}
        </Link>
      ))}
    </nav>
  );
}
