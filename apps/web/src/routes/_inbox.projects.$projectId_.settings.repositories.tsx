import { createFileRoute } from "@tanstack/react-router";

import { ProjectRepositoriesPage } from "#/components/settings/project-repositories-page";
import { guardSettingsPage } from "#/lib/settings-guards";

/**
 * Settings → a project → Repositories: the Git repositories the project owns (docs/adr/0032), each
 * one's default branch, Git access and install command, and adding and removing them.
 */
export const Route = createFileRoute("/_inbox/projects/$projectId_/settings/repositories")({
  beforeLoad: guardSettingsPage("p-repositories"),
  loader: async ({ context: { queryClient, trpc }, params: { projectId } }) => {
    await queryClient.ensureQueryData(trpc.projects.repositories.queryOptions({ id: projectId }));
  },
  component: RepositoriesRoute,
});

function RepositoriesRoute() {
  const { projectId } = Route.useParams();
  return <ProjectRepositoriesPage projectId={projectId} />;
}
