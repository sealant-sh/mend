# A session's page in another tool's frame

`mend embed` prints a one-use link to one session's page for one frame origin
([ADR 0031](../../../../docs/adr/0031-a-session-page-in-another-tools-frame.md)). A tool such as bb
sets it as an iframe's `src`; the page trades the link's secret for a grant it holds in memory and
shows the change with its review, and the session's previews and Services. Landing, the preview
itself and the session's own controls open Mend in the browser. Outside a frame, or framed by any
other origin, the page shows nothing of the session.

## Sub-features

- `embed-mint`: `mend embed <session> --frame-origin <origin> [--client <name>] [--json]` prints
  `<APP_URL>/embed/<uuid>#mel_<43 chars>`; `--json` answers
  `{"v":1,"status":"done","data":{"url", "expiresAt"}}`. A frame origin that is not exactly
  `http(s)://host[:port]` (a wildcard host included), or is Mend's own, answers `refused`.
  `--thread <id>` with no Mend session for that thread answers `no-session`, exit 4. With no login
  it answers `signed-out` first, before the thread or the server is asked.
- `embed-frame`: framed by the origin named at mint, the page shows a header (project `/` branch in
  mono, **Open in Mend**), and the tabs **Change** (with its `+N −M`) and **Preview**. It posts
  `mend:embed-ready` to the parent once it shows the session.
- `embed-change`: the Change tab is the app's Change view: files, diffs, comments, Your review and
  Send, the tour. **Land in Mend** replaces Land…; no Go back, no Read this change.
- `embed-preview`: the Preview tab lists the session's Services with their state word, the preview's
  status lines (`preview · web · answered HTTP 200 · …`), **Open preview** (a plain link to
  `/preview-auth?…`), Restart and Stop for a live one, Start for a recipe not started. One line says
  a preview opens in the browser.
- `embed-refused`: in a tab (any document load whose `Sec-Fetch-Dest` is not `iframe`) the page is
  static: "This view opens inside a tool, from a link the tool asks Mend for." and **Open Mend**,
  with `frame-ancestors 'none'` and no script bundle; the link stays unspent.
- `embed-used`: the same link opened a second time reads "This link was already used or has expired.
  Your tool can ask Mend for another."; a reload of the frame that already traded its link reads the
  same and posts `mend:embed-expired` to the parent. A link past its minute, never traded, is no
  longer live: the page answers `frame-ancestors 'none'` and the browser refuses the frame, so the
  tool hears no `mend:embed-ready`.
- `embed-ended`: when the grant ends (12 hours, signing out, revoking the device or key, losing
  sight of the project) the page reads "This view ended. Your tool can open it again." and posts
  `mend:embed-expired`. The end is terminal: focus, reconnect or a visibility change sends nothing
  from the frame, and the session never shows again in it.
- `embed-siblings`: a session sharing its worktree with another shows only its own previews and
  Services in the Preview tab, and none of the other session's agent answers or record links on
  comments.
- `embed-dev`: `pnpm dev` (Vite) refuses every `/embed/…` load with the static refusal ("This
  development server does not open views for other tools.").
- `embed-other-origin`: a link minted for one origin, framed by another, does not render (the
  browser refuses the frame: `frame-ancestors <the minted origin>`), and nothing is spent.
- `embed-audit`: each redemption writes `session.embed_opened` to the organization's audit log
  ("Opened `<session>` in bb at http://127.0.0.1:38886").

## How to get to it (user POV)

- A tool's plugin: bb's Mend tab (SLNT-1597) runs
  `mend embed --thread $BB_THREAD_ID --client bb --frame-origin <the tab's location.origin> --json`
  and frames the URL.
- By hand: a page on another origin with `<iframe src="<url>">`.

## Driving it with verify

- `.agents/skills/verify/recipes/embed-frame.mjs` serves a throwaway parent page on another site
  than Mend (`127.0.0.1` when Mend is `localhost`), mints a link with the CLI under test for that
  origin, frames it at 420 and 900 px, and checks every state above with `captureFrame` screenshots
  (the driver keeps the frame's own pixels; a page holding a frame is otherwise withheld).
- In a real tool: the box run's flow `bb-plugin.real-bb` frames the page in real bb's Mend tab
  (`.agents/skills/verify/features/bb-plugin.md`, "Driving it with verify"); on a check VM copy, bb
  on `127.0.0.1` and the copy on `127.0.1.<n>` are different sites, so that run proves the frame
  with no cookie at all.
- Unit and route tests hold the boundary: `apps/api/src/routes/session-embeds.test.ts`,
  `apps/api/src/routes/embed-allowlist.test.ts`, `apps/web/src/entry/embed-front.test.ts`,
  `apps/web/src/server/trpc-handler.test.ts`, `packages/db/test/session-embeds.test.ts`.

## Gotchas

- `localhost` and `127.0.0.1` are different sites; two ports of one host are the same site. A parent
  on the same site as Mend sends the person's Mend cookie with the frame's requests; the page and
  both tiers ignore it, so a same-site run proves that, and a cross-site run proves the frame works
  with no cookie at all.
- bb over https (its tunnel) cannot frame a Mend served over plain http: mixed content.
- The live app itself never shows inside the frame: its sign-in cookie is not sent two frames deep
  under another site. That is by design (ADR 0031), not a failure.
- The link's origin is the web address the CLI's request came through, else `APP_URL`. bb's plugin
  refuses a link whose origin is not the address the CLI signed in through (SLNT-1620). On a local
  stack both are the tunnel; a server signed in through loopback with the web app published
  elsewhere shows bb's Open in Mend instead of the frame.
- Same site: once a document is the embed page, its head script makes every `fetch` omit cookies and
  refuses WebSocket, EventSource and XHR; the web tier and the API drop `Cookie` from any request
  whose `Authorization` attempts `meg_` (any casing or spacing).
- A frame reload loses the grant (it lives in memory); the page then asks the tool for a new link.
