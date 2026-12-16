import { createFileRoute } from "@tanstack/react-router";

import { AppearancePage } from "#/components/settings/appearance-page";
import { guardSettingsPage } from "#/lib/settings-guards";

/** Settings → Account → Appearance, including this device’s text and terminal sizes. */
export const Route = createFileRoute("/_inbox/settings/appearance")({
  beforeLoad: guardSettingsPage("a-appearance"),
  component: AppearancePage,
});
