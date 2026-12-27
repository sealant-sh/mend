import type { FeatureCatalogueCounts } from "@mend/domain/workbench";
import { useSuspenseQuery } from "@tanstack/react-query";
import type { ReactNode } from "react";

import { useTRPC } from "#/lib/trpc";

import { MapSwitch, type MapView } from "./map-switch.tsx";

/** The project a catalogue view is of, how much it holds, and whether more is on its way. */
export const useCatalogueProject = (projectId: string) => {
  const trpc = useTRPC();
  const detail = useSuspenseQuery(trpc.projects.detail.queryOptions({ id: projectId })).data;
  const { map } = useSuspenseQuery(
    trpc.projects.featureMap.queryOptions(
      { id: projectId },
      { refetchInterval: (query) => (query.state.data?.map.discovery ? 2500 : 15_000) },
    ),
  ).data;
  return { detail, counts: map.catalogue, generating: Boolean(map.discovery) };
};

/** The APIs or Queries view: the map's toolbar with this view's own actions, and the view. */
export function CataloguePage({
  projectId,
  view,
  counts,
  actions,
  children,
}: {
  readonly projectId: string;
  readonly view: Exclude<MapView, "map">;
  readonly counts: FeatureCatalogueCounts | undefined;
  readonly actions: ReactNode;
  readonly children: ReactNode;
}) {
  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col text-row max-lg:[&_button]:min-h-11">
      <header className="flex shrink-0 flex-wrap items-center gap-2 border-b px-4 max-lg:py-2 lg:h-header lg:flex-nowrap">
        <MapSwitch projectId={projectId} current={view} counts={counts} />
        <div className="ml-auto flex items-center gap-2">{actions}</div>
      </header>
      {children}
    </div>
  );
}
