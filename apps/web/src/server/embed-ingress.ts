import { embedAttempted } from "@mend/network/embed-credential";

import type { TrpcContext } from "./api/run.ts";

/**
 * The web tier's one door for a request's credentials (docs/adr/0031): the HTTP tRPC handler, the
 * context a page renders its procedures in, and the proxy to the API all pass through here. A
 * request whose `Authorization` attempts an embed grant, valid or not, is an embed's, and its
 * `Cookie` is removed before anything reads or forwards it.
 */
export const embedIngress = (
  headers: Headers,
): { readonly embed: boolean; readonly headers: Headers } => {
  const embed = embedAttempted(headers);
  if (!embed || !headers.has("cookie")) return { embed, headers };
  const kept = new Headers(headers);
  kept.delete("cookie");
  return { embed, headers: kept };
};

/**
 * A procedure called while a page renders on the server speaks for that page's request: its
 * cookie and client chain, with the app's own Origin, which the API's source check requires of a
 * cookie-bearing call and a page navigation does not carry.
 */
export const pageRequestContext = (request: Request): TrpcContext => {
  // The same door as the HTTP handler's (docs/adr/0031): an embed's request carries no cookie on.
  const { embed, headers: admitted } = embedIngress(request.headers);
  const headers = new Headers(admitted);
  headers.set("origin", new URL(process.env["APP_URL"] ?? "http://localhost:3105").origin);
  return {
    headers,
    apiUrl: new URL(process.env["MEND_API_URL"] ?? "http://localhost:3101").origin,
    embed,
  };
};
