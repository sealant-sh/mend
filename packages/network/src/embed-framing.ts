/**
 * The session page another tool frames (docs/adr/0031). One definition of the page's path and of
 * the frame origin, shared by the API that mints a link, the web front that writes the page's
 * `frame-ancestors`, and the page itself.
 */

/** The embed page: `/embed/<embedId>`, with the link's secret in the fragment. */
export const EMBED_PAGE_PREFIX = "/embed/";

/** The embed id a request path names, or null when it is not exactly `/embed/<uuid>`. */
export const embedIdOfPath = (pathname: string): string | null => {
  if (!pathname.startsWith(EMBED_PAGE_PREFIX)) return null;
  const id = pathname.slice(EMBED_PAGE_PREFIX.length);
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(id) ? id : null;
};

const LABEL = "[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?";
const HOST = new RegExp(`^(?:${LABEL}(?:\\.${LABEL})*|\\[[0-9a-f:.]+\\])$`);

/**
 * `value` when it is exactly a serialized `http:` or `https:` origin (a scheme, a host and an
 * optional port, nothing else); null otherwise. A value that `URL` would normalize (a path, a
 * trailing slash, userinfo, upper case, a default port, spaces, a semicolon, a line break) is not
 * equal to its own origin and is refused, so whatever passes can be written into a header as is.
 * Mend's own origins are refused by the caller, which knows them.
 */
export const embedFrameOrigin = (value: string): string | null => {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  if (url.origin !== value) return null;
  // CSP gives `*` in a host a meaning (`https://*.example.com` is every subdomain), so a host is
  // only DNS labels or a bracketed IPv6 literal; `URL` keeps a `*` it was given.
  if (!HOST.test(url.hostname)) return null;
  // `URL` already refuses these in a host; kept so the header can never be split, whatever a
  // future URL parser accepts.
  return /^[!-~]+$/.test(value) && !/[;,\s'"]/.test(value) ? value : null;
};

/** The page's `frame-ancestors`: the row's origin while it is live, else nothing at all. */
export const embedFrameAncestors = (frameOrigin: string | null): string => {
  const origin = frameOrigin === null ? null : embedFrameOrigin(frameOrigin);
  // Exactly one source, and one that names one origin: never a list, a wildcard or a scheme.
  return origin === null || /[\s*]/.test(origin)
    ? "frame-ancestors 'none'"
    : `frame-ancestors ${origin}`;
};

/** What the page posts to its parent when its view ends; the tool mints a new link. */
export const EMBED_EXPIRED_MESSAGE = "mend:embed-expired";
