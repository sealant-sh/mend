import { createContext, useContext } from "react";

/**
 * The session page another tool frames (docs/adr/0031): what the rest of the app needs to know
 * about it, kept small, because the tRPC client and the root document import it on every page.
 */

/** The only two messages the page sends its parent, each to the frame origin alone. */
export const EMBED_READY_MESSAGE = "mend:embed-ready";
export const EMBED_EXPIRED_MESSAGE = "mend:embed-expired";
export type EmbedMessage = typeof EMBED_READY_MESSAGE | typeof EMBED_EXPIRED_MESSAGE;

/** Where the inline head script leaves the link's secret for the page to take. */
const LINK_GLOBAL = "__mendEmbedLink";

/**
 * Runs in `<head>`, before the router, React or error reporting: on `/embed/…` it takes the
 * secret from the fragment and removes the fragment from the address, so nothing that starts after
 * it (a navigation breadcrumb, the router's location, history) ever holds it.
 */
export const EMBED_LINK_SCRIPT = `(function(){try{var p=location.pathname;if(p.indexOf("/embed/")===0&&location.hash.length>1){Object.defineProperty(window,${JSON.stringify(LINK_GLOBAL)},{value:location.hash.slice(1),configurable:true});history.replaceState(null,"",p+location.search)}}catch(e){}})();`;

/** The link's secret, once: the head script's copy is gone after the first call. */
export const takeEmbedLink = (scope: object = window): string | null => {
  const value: unknown = Reflect.get(scope, LINK_GLOBAL);
  Reflect.deleteProperty(scope, LINK_GLOBAL);
  return typeof value === "string" && value !== "" ? value : null;
};

/**
 * The grant the page traded its link for. It lives here, in memory, and only here: no cookie, no
 * storage, no URL. A reload loses it, and the tool mints a new link.
 */
let grant: string | null = null;

export const holdEmbedGrant = (value: string | null): void => {
  grant = value;
};

export const embedGrantHeld = (): boolean => grant !== null;

/**
 * A request's options while the page holds a grant: the grant as its bearer and no cookie, ever,
 * even when Mend and the tool share a site and the person's own cookie would go along.
 */
export const withEmbedGrant = <I extends { readonly headers?: HeadersInit | undefined }>(
  init: I | undefined,
): I | { readonly headers: Headers; readonly credentials: "omit" } | undefined => {
  if (grant === null) return init;
  const headers = new Headers(init?.headers);
  headers.set("authorization", `Bearer ${grant}`);
  return init === undefined
    ? { headers, credentials: "omit" }
    : { ...init, headers, credentials: "omit" };
};

/** The grant as request headers, for the event stream. */
export const embedAuthorization = (): Readonly<Record<string, string>> =>
  grant === null ? {} : { authorization: `Bearer ${grant}` };

/** Whether the page at `pathname` is the embed page: a 401 there never walks to sign-in. */
export const isEmbedPath = (pathname: string): boolean => pathname.startsWith("/embed/");

/** What the embed page's views need to behave as a guest in another tool's frame. */
export interface EmbedView {
  /** Mend's own origin: where "Open in Mend" and the actions that stay in Mend go. */
  readonly appOrigin: string;
  readonly sessionId: string;
}

export const EmbedContext = createContext<EmbedView | null>(null);

/** The embed page's facts inside it; null everywhere else in the app. */
export const useEmbed = (): EmbedView | null => useContext(EmbedContext);
