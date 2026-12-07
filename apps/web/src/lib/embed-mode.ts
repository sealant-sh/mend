/**
 * What every page carries of the session page another tool frames (docs/adr/0031): the head script,
 * whether this document is that page, and the grant the tRPC client sends from it. No React, so
 * it stays a few hundred bytes; the page's messages and views are in `embed-grant.ts`.
 */

/** Where the inline head script leaves the link's secret for the page to take. */
export const LINK_GLOBAL = "__mendEmbedLink";

/**
 * Where an ended view says so to the head script's `fetch`, so the document-wide wrapper refuses
 * every request after the end, not only the app's own client (docs/adr/0031).
 */
export const ENDED_GLOBAL = "__mendEmbedEnded";

/**
 * Runs in `<head>`, before the router, React or error reporting, and only on `/embed/…`. It takes
 * the secret from the fragment and removes the fragment from the address, so nothing that starts
 * after it (a navigation breadcrumb, the router's location, history) ever holds it. And it puts
 * the whole document in embed mode for its life (docs/adr/0031): every `fetch` omits cookies,
 * whatever its caller asked, and none leaves once the view ended; WebSocket, EventSource,
 * XMLHttpRequest and `sendBeacon`, which would carry the person's own cookie on a same-site
 * install, refuse to start.
 */
export const EMBED_LINK_SCRIPT = `(function(){try{var w=window,p=location.pathname;if(p.indexOf("/embed/")!==0)return;if(location.hash.length>1){Object.defineProperty(w,${JSON.stringify(LINK_GLOBAL)},{value:location.hash.slice(1),configurable:true});history.replaceState(null,"",p+location.search)}var f=w.fetch;w.fetch=function(i,o){if(w[${JSON.stringify(ENDED_GLOBAL)}])return Promise.reject(new Error("This view ended."));return f.call(w,i,Object.assign({},o,{credentials:"omit"}))};var no=function(){throw new Error("Not in this view.")};w.WebSocket=no;w.EventSource=no;w.XMLHttpRequest=no;if(w.navigator&&w.navigator.sendBeacon)w.navigator.sendBeacon=function(){return false}}catch(e){}})();`;

/** Whether the page at `pathname` is the embed page: a 401 there never walks to sign-in. */
export const isEmbedPath = (pathname: string): boolean => pathname.startsWith("/embed/");

let embedded = false;

/** Whether this document is the embed page; once it is, it stays so. */
export const inEmbedMode = (): boolean => {
  if (!embedded && typeof window !== "undefined" && isEmbedPath(window.location.pathname))
    embedded = true;
  return embedded;
};

/**
 * The embed page's credentials, for the document's whole life. A document that is the embed page
 * (by its route, `/embed/…`, never by whether it holds a grant) is in embed mode from its first
 * request on, and stays in it: every request it makes omits cookies, so the person's own Mend
 * cookie never goes along even when Mend and the tool share a site. The grant the page traded its
 * link for lives here, in memory, and only here: no cookie, no storage, no URL. A reload loses it.
 * Once the view ends, the end is terminal: no grant is held again and no request leaves.
 */
let grant: string | null = null;
let ended = false;
const endListeners = new Set<() => void>();

export const holdEmbedGrant = (value: string): void => {
  if (!ended) grant = value;
};

export const embedGrantHeld = (): boolean => grant !== null;

/** The view ended: the grant is dropped, for good, and every later request is refused here. */
export const endEmbedGrant = (): void => {
  if (ended) return;
  grant = null;
  ended = true;
  if (typeof window !== "undefined") Reflect.set(window, ENDED_GLOBAL, true);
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
