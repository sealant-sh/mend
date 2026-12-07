/**
 * What the Mend tab decides before and while it frames the session's page.
 *
 * The page is framed with a one-use link (SLNT-1596), so the tab decides whether a frame can work
 * before it asks for one: a link spent on a frame the client refuses is gone.
 */

/** Why the page opens outside bb instead of in the tab. */
export type OutsideReason =
  /** bb's phone app refuses frames from other sites, and sends a refused frame's URL to the browser. */
  | "mobile"
  /** bb is served over https and Mend over http: the browser blocks the frame as mixed content. */
  | "mixed-content"
  /** The frame never said it was showing. */
  | "silent"
  /**
   * Mend's link pointed at another address than the one the `mend` CLI is signed in to (the web
   * app served at another address than the CLI's login, SLNT-1620): never framed.
   */
  | "other-server";

/**
 * bb's phone app, by the bridge object it puts on the page. bb gives plugins no documented way to
 * tell, so this is a hint that can vanish with a bb release; the ready timeout still catches a
 * frame that never shows.
 */
export const inBbPhoneApp = (scope: object = globalThis): boolean => {
  try {
    const bridge: unknown = Reflect.get(scope, "bb");
    if (typeof bridge !== "object" || bridge === null) return false;
    const native: unknown = Reflect.get(bridge, "native");
    return typeof native === "object" && native !== null;
  } catch {
    return false;
  }
};

const protocolOf = (url: string): string | null => {
  try {
    return new URL(url).protocol;
  } catch {
    return null;
  }
};

/** Null when Mend's page can be framed here; otherwise why it opens outside. */
export const outsideReason = (input: {
  /** bb's own page: `location.protocol`. */
  readonly pageProtocol: string;
  /** Any URL on the Mend server: the session's page or the link. */
  readonly mendUrl: string;
  readonly phoneApp: boolean;
}): OutsideReason | null => {
  if (input.phoneApp) return "mobile";
  if (input.pageProtocol === "https:" && protocolOf(input.mendUrl) !== "https:")
    return "mixed-content";
  return null;
};

/** The messages Mend's framed page posts to the tab (SLNT-1596). */
export type FrameSignal = "ready" | "expired";

const SIGNALS: ReadonlyMap<string, FrameSignal> = new Map([
  ["mend:embed-ready", "ready"],
  ["mend:embed-expired", "expired"],
]);

/**
 * A message the tab acts on, or null. Only from the frame it made, only from the origin of the
 * link it loaded, and only one of the two words the page sends: anything else in bb's page could
 * post the same text.
 */
export const frameSignalOf = (
  event: { readonly source: unknown; readonly origin: string; readonly data: unknown },
  frame: { readonly window: unknown; readonly origin: string },
): FrameSignal | null => {
  if (frame.window === null || event.source !== frame.window) return null;
  if (event.origin !== frame.origin) return null;
  if (typeof event.data !== "string") return null;
  return SIGNALS.get(event.data) ?? null;
};

/** The origin of a link the tab frames; null for anything that is not http(s). */
export const frameOriginOf = (url: string): string | null => {
  try {
    const parsed = new URL(url);
    return parsed.protocol === "http:" || parsed.protocol === "https:" ? parsed.origin : null;
  } catch {
    return null;
  }
};
