import { createFileRoute } from "@tanstack/react-router";

/** `/settings/skills` with no skill open: the list alone (`_inbox.settings.skills.tsx`). */
export const Route = createFileRoute("/_inbox/settings/skills/")({
  component: () => null,
});
