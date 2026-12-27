import { createFileRoute } from "@tanstack/react-router";

import { ApisPage } from "#/components/feature-map/catalogue/apis-view";

/** A project's APIs, inside its Feature map, with one operation open. */
export const Route = createFileRoute("/_inbox/projects/$projectId/features/apis/{-$operationId}")({
  component: ProjectApis,
});

function ProjectApis() {
  const { projectId, operationId } = Route.useParams();
  return <ApisPage projectId={projectId} operationId={operationId} />;
}
