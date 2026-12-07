import {
  cookieValues,
  isAllowedOrigin,
  type PublicNetwork,
  sessionCookieName,
  SIBLING_SITE_REFUSAL,
  siblingSiteRefused,
} from "@mend/network";
import { fetchRequestHandler } from "@trpc/server/adapters/fetch";

import { EMBED_GRANT_PREFIX } from "./embed-procedures.ts";

import { appRouter } from "./routers/index.ts";

/**
 * Validate the browser's source request before any procedure runs. The API also
 * receives Origin unchanged, so server transport cannot launder cookie authority.
 * It does not receive Fetch Metadata, so the sibling-site check runs here too.
 * Native callers without cookies or Origin still use the usual authentication.
 */
export const createTrpcHandler =
  (options: {
    readonly network: PublicNetwork;
    readonly apiUrl: string;
  }): ((request: Request) => Promise<Response>) =>
  async (request) => {
    const origin = request.headers.get("origin");
    // The app sends its queries as POSTs. A cookie-bearing GET with no Origin still passes, for a
    // tab that loaded the app before 0.37 and sends a query's input in `?input=`; 0.38 refuses it.
    if (
      origin === null
        ? request.method !== "GET" && request.headers.has("cookie")
        : !isAllowedOrigin(options.network, origin)
    ) {
      return new Response("Origin not allowed", { status: 403 });
    }
    if (
      siblingSiteRefused(options.network, {
        method: request.method,
        upgrade: request.headers.has("upgrade"),
        origin: origin ?? undefined,
        sessionCookie:
          cookieValues(
            request.headers.get("cookie") ?? undefined,
            sessionCookieName(options.network.appUrl),
          ).length > 0,
        fetchSite: request.headers.get("sec-fetch-site") ?? undefined,
        fetchMode: request.headers.get("sec-fetch-mode") ?? undefined,
        fetchDest: request.headers.get("sec-fetch-dest") ?? undefined,
      })
    ) {
      return new Response(SIBLING_SITE_REFUSAL, { status: 403 });
    }
    const embed = bearsEmbedGrant(request.headers);
    return gzipped(
      request,
      await fetchRequestHandler({
        endpoint: "/trpc",
        req: request,
        router: appRouter,
        allowMethodOverride: true,
        createContext: () => ({
          // A grant's request is the grant's alone (docs/adr/0031): the person's own cookie, which
          // rides along when Mend and the tool share a site, is dropped before anything reads it.
          headers: embed ? withoutCookie(request.headers) : request.headers,
          apiUrl: options.apiUrl,
          embed,
        }),
      }),
    );
  };

/** Whether a request's bearer is an embed grant (docs/adr/0031). */
export const bearsEmbedGrant = (headers: Headers): boolean => {
  const authorization = headers.get("authorization");
  return (
    authorization !== null &&
    authorization.slice(0, 7).toLowerCase() === "bearer " &&
    authorization.slice(7).trim().startsWith(EMBED_GRANT_PREFIX)
  );
};

const withoutCookie = (headers: Headers): Headers => {
  const kept = new Headers(headers);
  kept.delete("cookie");
  return kept;
};

/**
 * The answer gzipped when the browser takes it. A list's JSON compresses to a twentieth or less
 * (the inbox's 336 rows: 219 KB, 12 KB gzipped), and on a phone's network the bytes are the wait.
 */
export const gzipped = (request: Request, response: Response): Response => {
  const accepts = /\bgzip\b/.test(request.headers.get("accept-encoding") ?? "");
  if (!accepts || response.body === null || response.headers.has("content-encoding"))
    return response;
  const headers = new Headers(response.headers);
  headers.set("content-encoding", "gzip");
  headers.append("vary", "accept-encoding");
  headers.delete("content-length");
  return new Response(response.body.pipeThrough(new CompressionStream("gzip")), {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
};
