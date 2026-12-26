import { createFileRoute } from "@tanstack/react-router";

import { SkillsPage } from "#/components/skills/skills-page";
import { guardSettingsPage } from "#/lib/settings-guards";

/**
 * Settings → Account → Skills: the person's own skills (`/settings/skills`), with the open one
 * beside the list (`/settings/skills/<id>`). A project's skills are on the project's Skills tab.
 * The old `/skills` addresses redirect here.
 */
export const Route = createFileRoute("/_inbox/settings/skills")({
  beforeLoad: guardSettingsPage("a-skills"),
  // The list is read here and drawn by the page with its loading and failed states. On the server
  // the page waits for it, so it arrives drawn; in the browser nothing holds the navigation back.
  loader: async ({ context: { queryClient, trpc } }) => {
    const read = queryClient.prefetchQuery(trpc.skills.list.queryOptions());
    if (typeof window === "undefined") await read;
  },
  component: SkillsPage,
});
