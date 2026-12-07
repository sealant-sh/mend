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
 * Runs in `<head>`, before the router, React or error reporting, and only on `/embed/…`. It takes
 * the secret from the fragment and removes the fragment from the address, so nothing that starts
 * after it (a navigation breadcrumb, the router's location, history) ever holds it. And it puts
 * the whole document in embed mode for its life (docs/adr/0031): every `fetch` omits cookies,
 * whatever its caller asked, and WebSocket, EventSource, XMLHttpRequest and `sendBeacon`, which
 * would carry the person's own cookie on a same-site install, refuse to start.
 */
export const EMBED_LINK_SCRIPT = `(function(){try{var w=window,p=location.pathname;if(p.indexOf("/embed/")!==0)return;if(location.hash.length>1){Object.defineProperty(w,${JSON.stringify(LINK_GLOBAL)},{value:location.hash.slice(1),configurable:true});history.replaceState(null,"",p+location.search)}var f=w.fetch;w.fetch=function(i,o){return f.call(w,i,Object.assign({},o,{credentials:"omit"}))};var no=function(){throw new Error("Not in this view.")};w.WebSocket=no;w.EventSource=no;w.XMLHttpRequest=no;if(w.navigator&&w.navigator.sendBeacon)w.navigator.sendBeacon=function(){return false}}catch(e){}})();`;

/** The link's secret, once: the head script's copy is gone after the first call. */
export const takeEmbedLink = (scope: object = window): string | null => {
  const value: unknown = Reflect.get(scope, LINK_GLOBAL);
  Reflect.deleteProperty(scope, LINK_GLOBAL);
  return typeof value === "string" && value !== "" ? value : null;
};

/**
 * The embed page's credentials, for the document's whole life. A document that is the embed page
 * (by its route, `/embed/…`, never by whether it holds a grant) is in embed mode from its first
 * request on, and stays in it: every request it makes omits cookies, so the person's own Mend
 * cookie never goes along even when Mend and the tool share a site. The grant the page traded its
 * link for lives here, in memory, and only here: no cookie, no storage, no URL. A reload loses it.
 * Once the view ends, the end is terminal: no grant is held again and no request leaves.
 */
let embedded = false;
let grant: string | null = null;
let ended = false;
const endListeners = new Set<() => void>();

/** Whether this document is the embed page; once it is, it stays so. */
export const inEmbedMode = (): boolean => {
  if (!embedded && typeof window !== "undefined" && isEmbedPath(window.location.pathname))
    embedded = true;
  return embedded;
};

export const holdEmbedGrant = (value: string): void => {
  if (!ended) grant = value;
};

export const embedGrantHeld = (): boolean => grant !== null;

/** The view ended: the grant is dropped, for good, and every later request is refused here. */
export const endEmbedGrant = (): void => {
  if (ended) return;
  grant = null;
  ended = true;
  for (const listener of endListeners) listener();
};

export const embedEnded = (): boolean => ended;

export const subscribeEmbedEnd = (listener: () => void): (() => void) => {
  endListeners.add(listener);
  return () => endListeners.delete(listener);
};

/** What an ended view's request rejects with, before it leaves the page. */
export class EmbedEndedError extends Error {
  constructor() {
    super("This view ended.");
    this.name = "EmbedEndedError";
  }
}

/**
 * A request's options in embed mode: never a cookie, and the grant as its bearer while one is
 * held. Outside embed mode, the options as they were.
 */
export const withEmbedGrant = <I extends { readonly headers?: HeadersInit | undefined }>(
  init: I | undefined,
): I | { readonly headers: Headers; readonly credentials: "omit" } | undefined => {
  if (!inEmbedMode()) return init;
  const headers = new Headers(init?.headers);
  if (grant === null) headers.delete("authorization");
  else headers.set("authorization", `Bearer ${grant}`);
  return init === undefined
    ? { headers, credentials: "omit" }
    : { ...init, headers, credentials: "omit" };
};

/** `fetch` for every request the app makes: in an ended view, nothing leaves. */
export const embedFetch =
  (send: typeof fetch): typeof fetch =>
  (input, init) => {
    if (inEmbedMode() && ended) return Promise.reject(new EmbedEndedError());
    return send(input, withEmbedGrant(init));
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
