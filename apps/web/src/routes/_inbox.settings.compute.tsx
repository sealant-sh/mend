import { createFileRoute } from "@tanstack/react-router";

import { ComputePage } from "#/components/settings/compute-page";
import { guardSettingsPage } from "#/lib/settings-guards";

/**
 * Settings -> Account -> Compute: paired personal computers (`mend node`) and default compute
 * placement for your account and this browser (ADR 0030).
 */
export const Route = createFileRoute("/_inbox/settings/compute")({
  beforeLoad: guardSettingsPage("a-compute"),
  component: ComputePage,
});
