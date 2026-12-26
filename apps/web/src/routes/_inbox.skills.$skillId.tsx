import { createFileRoute, redirect } from "@tanstack/react-router";

import { skillSearch } from "#/lib/skill-search";

/** `/skills/<id>`, from before Skills moved into Settings: the same skill, file and editor there. */
export const Route = createFileRoute("/_inbox/skills/$skillId")({
  validateSearch: skillSearch,
  beforeLoad: ({ params, search }) => {
    throw redirect({
      to: "/settings/skills/$skillId",
      params: { skillId: params.skillId },
      search,
      replace: true,
    });
  },
});
