import { Button, buttonVariants } from "@mend/ui/components/ui/button";
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@mend/ui/components/ui/empty";
import { useSuspenseQuery } from "@tanstack/react-query";
import { createFileRoute, Link } from "@tanstack/react-router";
import { MapIcon } from "lucide-react";

import { SidebarToggle } from "#/components/app-sidebar";
import type { Destination } from "#/components/feature-map/editor";
import { FeatureMapPage } from "#/components/feature-map/page";
import { useTRPC } from "#/lib/trpc";
import { showFeatureMap } from "#/lib/ui-prefs";

export const Route = createFileRoute("/_inbox/projects/$projectId/features")({
  validateSearch: (raw: Record<string, unknown>): Destination => ({
    ...(typeof raw["feature"] === "string" ? { feature: raw["feature"] } : {}),
    ...(raw["tab"] === "overview" ||
    raw["tab"] === "flows" ||
    raw["tab"] === "state" ||
    raw["tab"] === "schema" ||
    raw["tab"] === "code"
      ? { tab: raw["tab"] }
      : {}),
    ...(typeof raw["change"] === "string" ? { change: raw["change"] } : {}),
    ...(raw["view"] === "sessions" ? { view: "sessions" as const } : {}),
    ...(typeof raw["bug"] === "string" ? { bug: raw["bug"] } : {}),
    ...(raw["review"] === true ? { review: true } : {}),
    ...(raw["full"] === true ? { full: true } : {}),
    ...(raw["history"] === true ? { history: true } : {}),
  }),
  component: ProjectFeatures,
});

function ProjectFeatures() {
  const { projectId } = Route.useParams();
  const featureMapEnabled = showFeatureMap.use();
  if (!featureMapEnabled) {
    return (
      <div className="flex min-h-0 flex-1 flex-col bg-background">
        <header className="flex h-header shrink-0 items-center gap-2 border-b px-3 max-lg:hidden">
          <SidebarToggle />
          <span aria-hidden className="h-4 w-px shrink-0 bg-border" />
          <h1 className="text-prose font-semibold">Feature map</h1>
        </header>
        <Empty className="mx-auto max-w-md flex-1">
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <MapIcon />
            </EmptyMedia>
            <EmptyTitle>Feature map is off</EmptyTitle>
            <EmptyDescription>
              The session inbox is Mend’s normal mode. Turn on Feature map on this browser to view
              this project’s map and changes.
            </EmptyDescription>
          </EmptyHeader>
          <EmptyContent className="flex-row flex-wrap justify-center">
            <Button onClick={() => showFeatureMap.set(true)}>Turn on Feature map</Button>
            <Link
              to="/projects/$projectId"
              params={{ projectId }}
              className={buttonVariants({ variant: "outline" })}
            >
              Back to project
            </Link>
          </EmptyContent>
        </Empty>
      </div>
    );
  }
  return <EnabledProjectFeatures projectId={projectId} />;
}

function EnabledProjectFeatures({ projectId }: { readonly projectId: string }) {
  const location = Route.useSearch();
  const navigate = Route.useNavigate();
  const trpc = useTRPC();
  const detail = useSuspenseQuery(
    trpc.projects.detail.queryOptions({ id: projectId }, { refetchInterval: 5000 }),
  ).data;
  const snapshot = useSuspenseQuery(
    trpc.projects.featureMap.queryOptions(
      { id: projectId },
      {
        refetchInterval: (q) => {
          const m = q.state.data?.map;
          if (!m) return 15000;
          if (
            m.discovery ||
            m.features.some((f) => f.architectureScan) ||
            m.changes.some((c) => c.run)
          ) {
            return 2500;
          }
          return 15000;
        },
      },
    ),
  ).data;
  return (
    <FeatureMapPage
      key={projectId}
      detail={detail}
      snapshot={snapshot}
      location={location}
      navigate={(search, replace) => void navigate({ search, replace })}
    />
  );
}
