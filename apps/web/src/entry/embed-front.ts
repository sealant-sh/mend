import { createHash } from "node:crypto";

import {
  EMBED_PAGE_PREFIX,
  embedFrameAncestors,
  embedFrameOrigin,
  embedIdOfPath,
  requestPathOf,
  routedPath,
} from "@mend/network";

/**
 * The front's half of the session page another tool frames (docs/adr/0031, "Who may frame it").
 * Who may frame `/embed/<id>` is a fact the API holds about that row, never something the request
 * says: the front asks the API for a live row's frame origin and writes exactly that into
 * `frame-ancestors`. A document load that is not a frame load gets a page with no script bundle,
 * so nothing reads or spends the link in its fragment.
 */

/** The embed id a request names, for a `GET` or `HEAD` of `/embed/<id>`; null otherwise. */
export const embedRequestId = (method: string | undefined, target: string): string | null =>
  method === "GET" || method === "HEAD" ? embedIdOfPath(routedPath(requestPathOf(target))) : null;

/** The embed page's one spelling: lower case, one slash, a lower-case uuid, nothing after it. */
const CANONICAL_EMBED_PATH =
  /^\/embed\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * Whether a target the front or a router could read as the embed page is spelled any other way
 * (`/Embed/…`, `/embed//…`, a trailing slash, an escape, a path parameter). The head script and
 * the app read the address exactly as sent, so the front refuses every other spelling and the
 * three never disagree about which document is the embed page (docs/adr/0031).
 */
export const embedLookalike = (target: string): boolean => {
  const asSent = target.replace(/^[a-z][a-z0-9+.-]*:\/\/[^/]*/i, "").split(/[?#]/, 1)[0] ?? "";
  const routed = routedPath(requestPathOf(target));
  const readsAsEmbed = routed === "/embed" || routed.startsWith(EMBED_PAGE_PREFIX);
  return readsAsEmbed && !CANONICAL_EMBED_PATH.test(asSent);
};

/** Whether a request target is the embed page, whatever its id. */
export const isEmbedTarget = (target: string): boolean =>
  routedPath(requestPathOf(target)).startsWith(EMBED_PAGE_PREFIX);

/**
 * Only a frame load may run the page. `Sec-Fetch-Dest` absent counts as not a frame: a browser
 * too old to send Fetch Metadata cannot show the embed, and a tool's shell that hands the link to
 * the system browser gets the refusal (docs/adr/0031).
 */
export const isFrameLoad = (fetchDest: string | ReadonlyArray<string> | undefined): boolean =>
  fetchDest === "iframe";

/** The app's policy for the embed page: framed only by `frameOrigin`, and framing nothing. */
export const embedPolicy = (policy: string, frameOrigin: string | null): string =>
  policy
    .split("; ")
    .map((directive) =>
      directive.startsWith("frame-ancestors ")
        ? embedFrameAncestors(frameOrigin)
        : directive.startsWith("frame-src ")
          ? "frame-src 'none'"
          : directive,
    )
    .join("; ");

/**
 * The live row's frame origin from the API's answer to `GET /api/embed-links/:id`, held to the
 * origin rule again before it can reach a header; null for anything else.
 */
export const frameOriginOfAnswer = (status: number | undefined, body: string): string | null => {
  if (status !== 200) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null || !("frameOrigin" in parsed)) return null;
  const { frameOrigin } = parsed;
  return typeof frameOrigin === "string" ? embedFrameOrigin(frameOrigin) : null;
};

/**
 * The refusal page is static HTML outside the app, so it carries Sheet's surface tokens
 * (`packages/ui/src/styles/globals.css`: canvas, background, sheet-border, foreground, info) as
 * literal values.
 */
/** The one script the refusal page runs: it drops the fragment from the address, nothing else. */
const DROP_FRAGMENT = `history.replaceState(null,"",location.pathname)`;
const DROP_FRAGMENT_HASH = createHash("sha256").update(DROP_FRAGMENT).digest("base64");

const refusalBody = (sentence: string) => `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<title>Mend</title>
<script>${DROP_FRAGMENT}</script>
<style>
:root{color-scheme:light dark;--canvas:#eceef1;--background:#ffffff;--foreground:#111827;--sheet-border:#d9dce2;--info:#2f5bea}
@media (prefers-color-scheme:dark){:root{--canvas:#0e1013;--background:#181b20;--foreground:#e8eaee;--sheet-border:#2a2e35;--info:#7c98ff}}
*{box-sizing:border-box}
body{margin:0;min-height:100vh;display:grid;place-items:center;padding:16px;background:var(--canvas);color:var(--foreground);font:15px/1.5 "Instrument Sans",system-ui,-apple-system,"Segoe UI",sans-serif}
main{max-width:420px;width:100%;background:var(--background);border:1px solid var(--sheet-border);border-radius:10px;padding:20px 22px}
p{margin:0 0 12px}
a{color:var(--info);text-decoration:none}
a:hover{text-decoration:underline}
</style>
</head>
<body>
<main>
<p>${sentence}</p>
<a href="/">Open Mend</a>
</main>
</body>
</html>
`;

/** The page a non-frame load of `/embed/<id>` gets: no bundle, no framing, no caching. */
/** What the page says in a tab: the link is a tool's, for its frame. */
export const EMBED_OUTSIDE_WORDS =
  "This view opens inside a tool, from a link the tool asks Mend for.";

/**
 * What the development server says: it serves the app through Vite, without the front that
 * decides who may frame `/embed/…`, so it opens no embedded view at all (docs/adr/0031).
 */
export const EMBED_DEV_WORDS =
  "This development server does not open views for other tools. Run Mend's built server to try one.";

export const embedRefusal = (
  base: Readonly<Record<string, string>>,
  sentence: string = EMBED_OUTSIDE_WORDS,
): {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
} => ({
  status: 403,
  headers: {
    ...base,
    "content-type": "text/html; charset=utf-8",
    "content-security-policy": [
      "default-src 'none'",
      `script-src 'sha256-${DROP_FRAGMENT_HASH}'`,
      "style-src 'unsafe-inline'",
      "base-uri 'none'",
      "form-action 'none'",
      "frame-ancestors 'none'",
    ].join("; "),
    "x-frame-options": "DENY",
    "referrer-policy": "no-referrer",
    "cache-control": "no-store",
  },
  body: refusalBody(sentence),
});
