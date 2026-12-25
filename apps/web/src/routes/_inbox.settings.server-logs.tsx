import { createFileRoute } from "@tanstack/react-router";

import { launchesOptions, ServerLogsPage } from "#/components/settings/server-logs-page";
import { guardSettingsPage } from "#/lib/settings-guards";

/**
 * Settings → Server → Logs: what the server's processes print, for its operators. Anyone else is
 * sent to Profile before the page reads anything (the API answers them 404). The launches are
 * started and not awaited; the lines stream in once the page is drawn.
 */
export const Route = createFileRoute("/_inbox/settings/server-logs")({
  beforeLoad: guardSettingsPage("s-logs"),
  loader: ({ context: { queryClient, trpc } }) => {
    void queryClient.prefetchQuery(launchesOptions(trpc));
  },
  component: ServerLogsPage,
});
