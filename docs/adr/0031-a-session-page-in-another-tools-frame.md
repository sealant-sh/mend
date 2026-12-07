# A session page in another tool's frame

Status: accepted 2026-12-07 (SLNT-1596; the track is SLNT-1591). Replaces the paragraph "The page in
a frame" of [ADR 0029](0029-mend-acp-and-editor-integrations.md). Amends
[ADR 0004](0004-access-without-a-private-network.md) (decision 9, the header policy) and
[ADR 0023](0023-access-keys.md) (the credentials a grant can be bound to). Read against Mend
`d77b2e16f` and bb at `77e45fab`.

## Context

bb shows a web page in a thread tab, and the Mend tab is meant to be Mend's own session page: the
change, its review, the previews and the Services. A bb plugin's tab is ordinary React in bb's own
page, with no sandbox and no content security policy. bb's desktop app loads that page from
`http://127.0.0.1:38886`; bb in a browser, or over its tunnel at `https://<name>.next.getbb.app`,
has whatever origin the person opened. Electron sends `window.open` and `target="_blank"` to the
system browser. bb's mobile shell refuses frames from other sites.

What Mend has today:

- Every Mend page answers `frame-ancestors 'none'` and `X-Frame-Options: DENY`, except
  `/preview-auth`, which Mend's own pages may frame (ADR 0004, "Previews in Mend's own frame").
  Decision 9 of ADR 0004 says a framed embed, if one is ever supported, "gets an exact-origin
  allowlist, never a wildcard".
- Mend's sign-in is a `SameSite=Lax` cookie. A frame on another site neither sends nor sets it. bb's
  desktop app is on `127.0.0.1`, so a Mend served on `127.0.0.1` at another port is the same site,
  and there the cookie _is_ sent.
- The browser reaches the API through the web tier's tRPC route, which forwards `Cookie` and
  `Authorization`, and through fetch-based event streams that take headers.
- `/tty-embed` already trades a one-use ticket for a credential held in the page's memory, and tells
  the app that embeds it to mint a new URL when that credential ends (`mend:embed-expired`).

## Decision

### 1. An embed link and an embed grant

A person's CLI asks for a link to one session, for one frame origin:

```
POST /api/sessions/:id/embed-links    { frameOrigin, client? }
  → { url: "<APP_URL>/embed/<embedId>#<secret>", expiresAt }
```

- **Who may ask:** any credential that can see the session: a sign-in, a paired device or an access
  key. Not an embed grant: a frame never mints, so it cannot outlive or widen itself.
- **The frame origin** is the exact origin of the page that will hold the frame. It is accepted only
  when `new URL(x).origin === x` and its scheme is `http:` or `https:`, so it is a scheme, a host
  and an optional port and nothing else: no path, userinfo, space, semicolon or line break can reach
  a header. `null`, `*`, other schemes and Mend's own origins are refused. The front checks the
  stored value the same way again before it writes it into a header. bb's tab knows it: the tab runs
  in bb's page, so `location.origin` is the frame's parent.
- **The link** carries a row id, which is not secret, in its path, and a secret, `mel_` and 32
  random bytes, in its fragment. Mend stores only the secret's SHA-256. The link works once, within
  60 seconds.
- **Redeeming.** The page reads the fragment before anything else on the page runs, removes it from
  the address with `history.replaceState`, and posts `{ embedId, link }` to
  `POST /api/embed-links/redeem`. One statement marks the row redeemed only when the secret matches,
  it is unspent, unexpired, and the credential that minted it still stands. Of racing requests
  exactly one wins. The answer is the **grant**: `meg_` and 32 random bytes, stored hashed, living
  12 hours from the mint and never renewed.
- **Where the grant lives:** in the page's memory, sent as `Authorization: Bearer` on every request
  the page makes, never in a cookie, storage or a URL. The page's own requests omit cookies. A
  reload of the frame loses it: the page then says the view ended and posts `mend:embed-expired` to
  its parent, which mints a new link.

Rejected: a partitioned cookie (`SameSite=None; Secure; Partitioned`). `Secure` needs https, and ADR
0004 allows plain http on loopback and on private networks, where such a cookie is dropped.
Rejected: `sessionStorage`, which would outlive the page that redeemed the grant.

### 2. Who may frame it

The embed page alone may be framed, and only by the origin its row names:

- The web front looks the row up by the id in the path and answers `frame-ancestors <that origin>`,
  with no `X-Frame-Options`, while the row is live: unspent and unexpired, or redeemed with a grant
  that still stands. An unknown, expired or ended id answers `frame-ancestors 'none'`. Nothing in
  the request decides the origin.
- Before it redeems, the page reads the row's frame origin (`GET /api/embed-links/:embedId`, which
  names the origin of a live row and nothing else) and checks it against `location.ancestorOrigins`
  (Chromium, Safari). It refuses to run when it is not in a frame.
- A document request to the page whose `Sec-Fetch-Dest` is not `iframe` gets a static refusal page
  from the front with `frame-ancestors 'none'`: the link opened in a tab, or handed to the system
  browser by a tool's shell (bb's mobile shell does that with a frame it refuses). **A request with
  no `Sec-Fetch-Dest` at all is refused the same way**, so a browser too old to send Fetch Metadata
  cannot show the frame; every browser bb runs in sends it. The page loads no script bundle, so
  nothing on it reads or redeems the fragment, and the link stays unspent; one inline statement
  removes the fragment from the address.
- "Live" means: unredeemed and unexpired, or redeemed with a grant that is unexpired, unrevoked and
  whose minting credential still stands. A reload of the frame after the grant was traded therefore
  still renders, says the view ended and posts `mend:embed-expired` to that origin, instead of a
  browser's blocked-frame error.
- Every other Mend page keeps `frame-ancestors 'none'` and `X-Frame-Options: DENY`; `/preview-auth`
  keeps `'self'`.
- The page answers `Referrer-Policy: no-referrer` and `Cache-Control: no-store`, and frames nothing
  itself (`frame-src 'none'`).

### 3. What a grant can do

A grant acts as **the credential that minted it**, narrowed to one session. The API enforces both,
and refuses by default:

- **Which endpoints.** The contract marks the endpoints a grant may call. The authentication
  middleware answers 401 to a grant on every other endpoint before its handler runs. A test
  enumerates the API and pins the marked set.
- **Which rows.** Every project-scoped lookup (`ProjectAccess`) refuses, as a missing row, a session
  other than the grant's, a worktree other than its worktree, and a change, Service, process or
  preview outside them.
- **As whom.** The request runs as the minting credential, a sign-in, device or access key, with
  every rule that credential carries: its organization, its person's visibility of the project, and
  what an access key may not do (ADR 0023). A grant never does more than its minting credential.

What the page may do:

| Act                                                                  | In the frame | Rule                                      |
| -------------------------------------------------------------------- | ------------ | ----------------------------------------- |
| Read the session, its change, review comments, previews and Services | Yes          | Anyone who can see the session.           |
| Draft, reply to, edit or delete review comments                      | Yes          | As today: anyone who can see the project. |
| Send review comments to the session                                  | Yes          | As today: only someone who may steer it.  |
| Start, restart or stop the session's Services and previews           | Yes          | As today.                                 |
| Send a turn, answer an approval, interrupt                           | No           | The tool does this through `mend acp`.    |
| Land, push, open a pull request                                      | No           | **Land in Mend** opens the browser.       |
| Stop, remove, rename, share or mark the session                      | No           | Session controls stay in Mend.            |
| Mint anything: links, tickets, keys, devices                         | No           |                                           |

The live preview is not shown inside the frame. The preview would be a frame inside the frame, and
none of its three gates opens there: `/preview-auth` mints from Mend's cookie, the preview grant is
a `SameSite=Lax` cookie a frame under another top-level site neither sets nor sends, and the
gateway's `frame-ancestors` is checked against every ancestor, the tool's included. The Preview view
shows each preview's status and **Open preview**, a plain link, as it does today wherever Mend
cannot frame a preview (ADR 0017, decision log 15).

### 4. How a grant ends

At the first of: 12 hours after the mint; the minting sign-in ending, the device or key being
revoked or expiring, or the account being deactivated (each request checks the credential's
standing); the person leaving the organization (their devices and keys are revoked and their streams
closed); the person losing sight of the project (each request checks it, and the open event stream
is checked again on every access change and every 60 seconds); the session or project being removed.
An open event stream of a grant is checked again on every access change and every 60 seconds against
all of these, the credential's standing and the grant's own deadline included, so signing out or
revoking the device or key closes a stream that is already open, and no stream outlives its grant. A
grant's event stream carries only pointers of its session, its worktree and its project, never the
organization's or the person's own. The page then says the view ended and posts `mend:embed-expired`
to the frame origin, never to `*`.

The page posts exactly two messages to its parent, each only to the frame origin and each carrying
its type and nothing else: `mend:embed-ready` once it has redeemed and shows the session, and
`mend:embed-expired` when its view ends. The tool tells a slow frame from a refused one by the
first. The page listens to no messages.

### 5. Budgets and audit

Mints count per account (20 a minute) and live grants per account (50). Redeems count per client
address (30 a minute) before any lookup. Requests with a grant count under the request budget of
that grant, and its event stream under its person's event streams. Each redemption writes
`session.embed_opened` to the organization's audit log, naming the session, the tool, the frame
origin and the access key when a key minted it. A mint that nobody redeems is not audited: it dies
within a minute.

### 6. The web tier ignores the cookie of a grant's request

A grant's request may also carry the person's own Mend cookie, when Mend and the tool are on one
site (`127.0.0.1` at two ports). The web tier removes `Cookie` from every request whose
`Authorization` is a `meg_` bearer before any procedure or helper reads it, and the API resolves a
`meg_` bearer before it looks at a cookie. So nothing on either tier can act through the cookie
instead of the grant.

### 7. Secrets in logs

The secret rides the fragment, which no server, `Referer` or log sees, and the page removes it
before the router or error reporting start. The grant rides only an `Authorization` header, which
the edge already redacts. Mend's own redaction names `mel_` and `meg_`.

### 8. The CLI

```
mend embed <session> --frame-origin <origin> [--client <name>] [--json]
mend embed --thread <id> --client bb --frame-origin <origin> [--json]
```

It prints the link. With `--json` it answers in the CLI's command envelope, `{ "url", "expiresAt" }`
on success, and a failure carries one of four stable codes a plugin switches on, never words it must
match: `signed-out` (no login, or the server refused it), `no-session` (the thread has no Mend
session yet; exit 4), `refused` (the session cannot be seen, a budget, a bad frame origin; Mend's
words in the message) and `unreachable`. `--thread` finds the session through the `mend acp`
registry. A plugin must not keep the link.

The link is for an address the web app is served at: the configured web origin the CLI's request
came through, else `APP_URL`. A tool's plugin checks the link's origin against one from the person's
own configuration, which is the address the CLI signed in through (bb's plugin does, SLNT-1597). The
two differ when the CLI signs in through loopback or a private name while the web app is published
elsewhere; there the plugin refuses the link and offers Open in Mend. The fix, the server stating
its web origin at sign-in and `mend embed` reporting it in a field of its own, is SLNT-1620.

## Threats

| Threat                                                           | Answer                                                                                                                                           |
| ---------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| A link replayed after use                                        | It works once.                                                                                                                                   |
| A link taken before use                                          | It lives 60 seconds and never reaches a log. Whoever can read the CLI's output on that machine can already run `mend` as the person.             |
| A link opened outside a frame, by a person or a tool's shell     | A static refusal unless `Sec-Fetch-Dest` is `iframe` (absent counts as not): no bundle, the link unspent. The page also refuses to run unframed. |
| A link for one session used on another                           | The row names one session; the grant's scope refuses every other row.                                                                            |
| A site framing the page, with no link or a guessed one           | `frame-ancestors` comes from a live row only; a guess spends nothing and redeems are budgeted.                                                   |
| A site framing a link someone else minted                        | Only the row's own origin may frame it.                                                                                                          |
| Clickjacking                                                     | Only the tool the person named may frame a live grant, and that tool already holds their CLI login.                                              |
| The secret in logs, `Referer`, history or error reports          | It rides the fragment and is removed at once; the grant rides a redacted header.                                                                 |
| Script injected through session content                          | The page renders as the app does, under the same policy; `connect-src 'self'` keeps the grant from being sent elsewhere by `fetch`.              |
| Removal from the project while a frame is open                   | Each request checks; the open stream is checked again.                                                                                           |
| The person's own cookie riding along (same site)                 | The page omits cookies, the web tier drops `Cookie` from a grant's request, and the API resolves a grant before any cookie.                      |
| A grant's open stream after sign-out, revocation or its deadline | The stream's recheck checks the credential and the deadline.                                                                                     |

## Consequences

- One more kind of credential, `embed:`, resolved beside sign-ins, devices and access keys and bound
  to one of them.
- One Mend page may be framed by an origin that is not Mend's, one origin per link.
- bb's tab works over http and https alike. bb on https cannot frame a Mend served over plain http
  (mixed content); the tab then opens Mend in the browser.
- The preview opens in the browser from the frame. A preview inside the frame is a later design.

## Considered

- **Reflecting the frame origin from the URL into `frame-ancestors`.** Any site could then make Mend
  serve a page framable by that site. The origin is a fact of the row instead.
- **A credential that acts as the person** rather than as the credential that minted it. A narrower
  key would mint a wider grant.
- **A message channel between the tool and the frame** (theme, links). Not needed: links are plain
  links the tool routes, and the page follows the system theme.
