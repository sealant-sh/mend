import {
  cookieValues,
  isAllowedOrigin,
  type PublicNetwork,
  sessionCookieName,
  SIBLING_SITE_REFUSAL,
  siblingSiteRefused,
} from "@mend/network";
import { fetchRequestHandler } from "@trpc/server/adapters/fetch";

import { embedIngress } from "./embed-ingress.ts";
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
    // An embed's request loses its cookie here, before the checks below read it (docs/adr/0031).
    const { embed, headers } = embedIngress(request.headers);
    const origin = headers.get("origin");
    // The app sends its queries as POSTs. A cookie-bearing GET with no Origin still passes, for a
    // tab that loaded the app before 0.37 and sends a query's input in `?input=`; 0.38 refuses it.
    if (
      origin === null
        ? request.method !== "GET" && headers.has("cookie")
        : !isAllowedOrigin(options.network, origin)
    ) {
      return new Response("Origin not allowed", { status: 403 });
    }
    if (
      siblingSiteRefused(options.network, {
        method: request.method,
        upgrade: headers.has("upgrade"),
        origin: origin ?? undefined,
        sessionCookie:
          cookieValues(
            headers.get("cookie") ?? undefined,
            sessionCookieName(options.network.appUrl),
          ).length > 0,
        fetchSite: headers.get("sec-fetch-site") ?? undefined,
        fetchMode: headers.get("sec-fetch-mode") ?? undefined,
        fetchDest: headers.get("sec-fetch-dest") ?? undefined,
      })
    ) {
      return new Response(SIBLING_SITE_REFUSAL, { status: 403 });
    }
    return gzipped(
      request,
      await fetchRequestHandler({
        endpoint: "/trpc",
        req: request,
        router: appRouter,
        allowMethodOverride: true,
        // A grant's request is the grant's alone (docs/adr/0031): the person's own cookie, which
        // rides along when Mend and the tool share a site, never reaches a procedure.
        createContext: () => ({ headers, apiUrl: options.apiUrl, embed }),
      }),
    );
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
