import type { IncomingMessage, ServerResponse } from "node:http";

import type { Plugin } from "vite";

import { EMBED_DEV_WORDS, embedRefusal, isEmbedTarget } from "./embed-front.ts";

/**
 * The development server serves the app through Vite, without the front (`main.ts`) that decides
 * who may frame `/embed/…` and refuses a load that is not a frame's (docs/adr/0031). So it opens
 * no embedded view at all: every request for the embed page gets the static refusal, with
 * `frame-ancestors 'none'` and no script bundle, before the app is reached.
 */
export const refuseEmbedInDev = (
  request: IncomingMessage,
  response: ServerResponse,
  next: () => void,
): void => {
  if (!isEmbedTarget(request.url ?? "/")) {
    next();
    return;
  }
  const refusal = embedRefusal({}, EMBED_DEV_WORDS);
  response.writeHead(refusal.status, refusal.headers);
  response.end(request.method === "HEAD" ? undefined : refusal.body);
};

/** First among the dev server's plugins, so its middleware runs before the app's. */
export const embedDevRefusal = (): Plugin => ({
  name: "mend:embed-dev-refusal",
  apply: "serve",
  configureServer: (server) => {
    server.middlewares.use(refuseEmbedInDev);
  },
});
