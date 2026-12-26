import { createFileRoute, redirect } from "@tanstack/react-router";

/** `/skills`, from before Skills moved into Settings: links and bookmarks land on its new page. */
export const Route = createFileRoute("/_inbox/skills/")({
  beforeLoad: () => {
    throw redirect({ to: "/settings/skills", replace: true });
  },
});
