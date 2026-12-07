import { createFileRoute } from "@tanstack/react-router";
import { Suspense } from "react";

import { lazyBody } from "#/components/workspace/lazy-body";

/**
 * A session's page inside another tool's frame (docs/adr/0031). Its address carries the link's
 * secret in the fragment, which the head script took before this route ran; it is one of the
 * signed-out pages (`lib/sign-in.ts`), drawn only in the browser, and its body loads apart, so no
 * other page pays for it.
 */
const page = lazyBody("embed", () =>
  import("#/components/embed/embed-page").then((module) => module.EmbedPage),
);

export const Route = createFileRoute("/embed/$embedId")({
  ssr: false,
  component: Embed,
});

function Embed() {
  const { embedId } = Route.useParams();
  return (
    <Suspense fallback={null}>
      <page.Body embedId={embedId} />
    </Suspense>
  );
}
