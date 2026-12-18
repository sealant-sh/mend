import { useSuspenseQuery } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";

import type { Destination } from "#/components/feature-map/editor";
import { FeatureMapPage } from "#/components/feature-map/page";
import { useTRPC } from "#/lib/trpc";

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
  const location = Route.useSearch();
  const navigate = Route.useNavigate();
  const trpc = useTRPC();
  const detail = useSuspenseQuery(
    trpc.projects.detail.queryOptions({ id: projectId }, { refetchInterval: 5000 }),
  ).data;
  const snapshot = useSuspenseQuery(
    trpc.projects.featureMap.queryOptions(
      { id: projectId },
      { refetchInterval: (q) => (q.state.data?.map.changes.some((c) => c.run) ? 2500 : 15000) },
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
