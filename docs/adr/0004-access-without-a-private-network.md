# Access without a private network: Mend as its own authenticated front door

Status: accepted 2026-09-18 (#285); built in #286 to #291. It still does not authorize public
exposure: gate G7 waits on an independent reassessment. Commits Mend to the work that makes a
private network layer a choice and not a prerequisite. It closes the Mend findings the organizations
stack left open in public exposure findings
(`0dd4b4bf:docs/archive/reviews/public-exposure-findings.md`) (MEND-05, MEND-08, MEND-11, the
event-stream lifecycle, and the edge), names the platform halves (CORE-01, -03, -04, -05, -08 and
the executor channel's transport), and defines the **public exposure gate**.

**This ADR does not authorize public exposure.** Public Mend is gate **G7** of the access plan
(`0dd4b4bf:docs/operations/aws-access-plan.md`), and G7 needs an independent reassessment of the
exact release. Nothing here, and no green test, stands in for that.

## Context

Plan §7.5 (`0dd4b4bf:MEND-AGENT-WORKBENCH-PLAN.md`) was written with a tailnet assumed: bind to
loopback and private interfaces, show the machine's tailnet address, require no public inbound port.
The network was the perimeter, and the application was allowed to lean on it.

The organizations stack ([ADR 0003](0003-organizations-and-tenancy.md), #263 to #280, #282) removed
most of that leaning: registration is closed and by invitation, an operator role exists, every route
authorizes against the project before any effect, signers, devices, notifications and GitHub
identity belong to one account, folders replaced host mounts, Mend's own git follows a source policy
with pinned addresses, uploads are signed for their length, and raw service ports stay on loopback.
ADR 0003 deliberately deferred budgets: "an invited beta tenant is unlikely to exhaust resources on
purpose". An unauthenticated stranger on the Internet is not an invited tenant, so a public front
door is what makes them required.

What still leans on the network, as observed on `main` at `2c05944ce`:

- **No budgets (MEND-05).** No body-size limit exists anywhere in `apps/api`; `pasteImage`,
  `skills.sync`, `folders.upload` and the dotfiles push decode a whole base64 body into memory
  before any check. WebSocket frames have no `maxPayload`. Nothing bounds the launches, streams or
  sockets one account holds. Only pairing is rate limited.
- **Bearers in URLs (MEND-08).** `/api/tty`, `/api/service-tunnel` and `/api/keys/bridge/ws` fold
  `?token=` into `Authorization`. The CLI, desktop, the mobile socket and the mobile `/tty-embed`
  WebView all put a long-lived device or session bearer in that query string. No request log exists
  in Mend today, so Mend itself writes none of them down. Every proxy in front of it may.
- **Errors and headers (MEND-11).** No security header is set by web or API. Upstream detail crosses
  to clients: a Sealant dial error is a 502 body on the service tunnel, platform messages ride
  `AccountRejected` and `SealantUnavailable`, and there is no defect handler.
- **The edge.** Cookies carry no explicit attributes, so `Secure` follows the scheme of `APP_URL`
  silently. `MEND_TRUSTED_PROXIES` feeds only the pairing limiter. API and web listen on every
  interface of their container; the Docker publish address is the only bind control. The chart has
  no Ingress. `mend server setup` validates an `https://` URL and stops there.
- **How reachability is described.** `apps/api/src/routes/machine.ts` infers "tailnet" from an
  interface in `100.64.0.0/10`. The shell says `tailnet · reachable` or `tailnet · not detected`,
  and `mend doctor` has a `tailnet` check. For a LAN or public install the second is a false alarm,
  and the first was never a statement about who can reach the instance.
- **The event stream.** The per-stream `LISTEN` that let one closing browser silence the others is
  already gone: #267 moved every stream onto one application-owned fan-out (`events-bus.ts`) with
  cross-user filtering (`events.ts`). What remains is a lifecycle test through the real route, and a
  bound on how many streams one account may hold.

The platform halves, observed at sealant `97c741c` and sealantd `aeb9b60`:

- sealant serves every `/v1` route without a credential when `SEALANT_SERVICE_KEYS` is unset
  (CORE-01), reads "no owner named" as "unscoped" and updates runs and renames workspaces by id
  alone (CORE-03), has no budgets (CORE-04), sends an installation token to whatever URL a spec
  names and a session token to whatever endpoint it names (CORE-05), and interpolates registry names
  into URLs with no deadline or size bound (CORE-08).
- sealantd's `HttpRegistrar` and `PresignedHttp` dial any URL, `http://` included, follow ten
  redirects, verify against the bundled public roots only, and honour `HTTP_PROXY`. The recorded AWS
  deployment runs the executor channel over private-VPC HTTP.

## Decision

### The access model

**Mend web is the one front door.** A person reaches Mend at one HTTPS origin. Web serves the app
and proxies `/api/*`, the event stream and every WebSocket to the API on that origin. The CLI, the
desktop app, the phone and the editor extension use the same origin. There is no second API hostname
and no separate terminal listener.

**Mend authenticates and authorizes every request itself.** A network that admits a connection says
nothing about who is on it. A tailnet, a LAN, a VPN or an identity-aware proxy in front of Mend is
an extra gate an operator may add. Mend never reads its headers as identity and never trusts a
request more because of where it came from.

**TLS ends at an edge the operator runs; Mend is told the truth about it.** Mend does not terminate
public TLS in its own process. The edge is a reverse proxy, an ingress controller or a load balancer
that holds the certificate and forwards to web over a private hop. The chart can render an Ingress
and the packaged install can run a Caddy edge; both are opt-in deployment shapes of the same
contract:

- `APP_URL` is the exact browser origin and must be `https:` when the instance is exposed beyond the
  machine. Alternate origins stay an exact list (`MEND_ALLOWED_ORIGINS`). No wildcard, no discovery
  from `Host` or forwarded headers.
- `MEND_TRUSTED_PROXIES` names the hops whose `X-Forwarded-For` entries Mend believes. One resolver
  (`@mend/network`) derives the client address for everything that keys on it (pairing, budgets,
  audit). It takes the rightmost entry that is not a trusted hop, so a client cannot choose its own
  address. Web keeps deleting inbound `Forwarded`, `X-Forwarded-Host` and `X-Forwarded-Proto`.
- Cookies are `Secure`, `HttpOnly` and `SameSite=Lax` whenever `APP_URL` is `https:`, set explicitly
  and tested, not inferred. Over `https:` their names carry `__Host-` (ADR 0017 delivery step 8b).
- A cookie-bearing request whose `Sec-Fetch-Site` is `same-site` or `cross-site` is refused unless
  its `Origin` is allowed or it is a top-level document `GET` or `HEAD`, in the API and in web's
  tRPC handler, which the API reaches without Fetch Metadata (ADR 0017 delivery step 8b).

**Everything behind Mend stays private.** sealant, its registry, Postgres, the bucket's admin
surface, raw service ports and the Kubernetes API get no new exposure. sealant stays a trusted
control plane called with a service key. It is never an authorization server for Mend's users, and a
service key never reaches a browser, a phone or a workspace.

**The executor channel does not assume a private network either.** A workspace reaches Mend's
session channel over HTTPS with a verified certificate, or the daemon refuses to boot. Plain HTTP is
dialled only when the launcher states that the network between executor and channel is private. Mend
states that from its own configuration and never by default for a public instance.

### Exposure is declared, and reported as observed

`MEND_EXPOSURE=loopback|private|public`, default `private`.

- `loopback`: reached from this machine only.
- `private` (the default): reached over a network the operator controls admission to (a tailnet, a
  LAN, a VPN).
- `public`: reachable from the Internet.

The declaration is the operator's statement of intent. Mend cannot observe who can reach it: a
container does not know what is published in front of it. So the product reports what it can observe
beside what was declared, and never a verdict:

```
exposure · declared public · https origin · 1 trusted proxy hop · gate 2 open
```

`machine.ts`, the shell and `mend doctor` stop saying "tailnet · reachable". They report the
declared exposure, the origin's scheme, whether the request that asked arrived through a trusted
hop, the interface families the host holds (a CGNAT address is reported as "an address in
100.64.0.0/10", which is what was observed, not "tailnet"), and the open gate items. A missing
tailnet is not a failed check. It is not a check.

### Public exposure gate

Starting with `MEND_EXPOSURE=public` is refused until the items this build can observe are closed
(and `workspace-ssh`, below, which it cannot observe and which still waits for the operator's
statement), in the style of the multi mode gate (`apps/api/src/exposure.ts`). Start-up names each
open item with its fix; `/health` reports the declaration and how many items are open, never which
(it needs no sign-in, and on a public instance the ids would be a list of what to try);
`GET /operator/exposure` (`mend operator exposure`) gives the operator the ids and the detail. Each
item carries how it was established: `observed` (this process read it, in effect, on this instance),
`carried` (this build contains it and this process cannot see it in effect; the item says what would
observe it), `declared` (the operator stated it and this process cannot check it), or `open`.

Required to start `public`, and `observed` unless marked:

1. **https-origin**: `APP_URL` and every alternate origin are `https:`.
2. **secure-cookies**: session cookies are `Secure`, `HttpOnly`, `SameSite=Lax`.
3. **trusted-proxies**: `MEND_TRUSTED_PROXIES` is set, and does not trust every address.
4. **enrollment-closed** (`carried`): registration is by invitation (in the build since #265). It is
   behaviour, not configuration, so the API reports that the build carries it and what would observe
   it: a sign-up without an invitation, from outside, answering a refusal.
5. **tenancy-gate**: every multi mode gate item this build observes is closed, in either tenancy
   mode. An Internet-facing single-organization install needs the same source policy, upload binding
   and loopback service ports as a multi-tenant one.
6. **budgets**: every budget below is set; none is `0`.
7. **no-bearers-in-urls**: `MEND_URL_BEARERS=refuse` (the default once every first-party client
   sends tickets; see "Upgrade tickets").
8. **browser-headers** (`carried`): the header policy has no off switch, and it is set by the web
   tier, which the API cannot see: a skewed web image, or a client reaching the API's port directly,
   would make an "observed" here untrue. What would observe it: `mend doctor` against the public
   origin, reading the headers a browser receives.
9. **error-redaction**: public error detail is off (`MEND_ERROR_DETAIL` unset).
10. **executor-channel-transport**: the session channel's advertised URL is `https:`, or the
    operator declared the executor network private (`MEND_EXECUTOR_NETWORK=private`), which is
    reported as `declared`.

Required to start `public`, and `declared` when it applies:

- **workspace-ssh**: the workspace SSH gateway published apart from the web port
  (`mend server setup --ssh-bind`, which sets `MEND_SSH_PUBLISHED`). An edge carries HTTPS only, so
  a published SSH port is a second way in beside it, outside the private-backend contract the edge
  gives the web tier. Not published apart, or published on loopback, reads `observed`. Published
  anywhere else it is `open` until the operator, having tried the port from each network that should
  not reach it, names `workspace-ssh` in `MEND_EXPOSURE_DECLARED`; it then reads `declared`, "this
  process cannot check it". The gateway admits registered keys only, and a workspace only for its
  launcher; that is behaviour, and who can reach the port is not visible from inside.
  `mend server setup` refuses `--exposure public` with SSH published beyond loopback until
  `--declare workspace-ssh`, and says what it observed from its own machine (each address tried, and
  whether an SSH banner answered), never more. Added 2026-10-10 with `--ssh-bind` (mend#620).

Not observable by this build. Reported, never inferred, and they do not block start:

11. **core-private**: sealant, its registry and the database are not reachable from the Internet.
    What would verify it: a connection attempt to each from outside the deployment's network.
12. **edge-tls**: the certificate chains to a public root, renews, and the edge redirects port 80.
    What would verify it: `mend doctor` run against the origin from another network.
13. **reassessment**: an independent security reassessment of this exact release. The operator
    records one with `MEND_EXPOSURE_REASSESSED=<version>`. The item reads `declared` only when that
    value equals the running version, and `open` otherwise, so an upgrade reopens it. A build with
    no version of its own (`dev`) has nothing a reassessment could name, and stays `open`.

14. **t3code-gateway**, listed while the t3code gateway is enabled (`MEND_T3_GATEWAY_ENABLED`,
    `mend server setup --t3-gateway`; docs/adr/0012): who reaches the gateway's own port. Setup
    publishes it where Mend's web port is and says where (`MEND_T3_GATEWAY_PUBLISHED`). On loopback
    it reads `observed`. On a private address it is `open` until declared, and like `workspace-ssh`
    an open one refuses a `public` start; setup never publishes it beyond loopback on a public
    install. Served by the edge on an origin of its own (`--t3-gateway-origin`), it is `open` until
    the operator checked that origin's certificate from another network and declared it. Unsaid
    where it is published, it is `open` until declared. Added 2026-10-10 with the gateway's phase 4;
    reworked 2026-10-11 (decision 21).

15. **preview-gateway**, listed while the preview gateway is on (`MEND_PREVIEW_PORT`; docs/adr/0017,
    "Exposure"). Observed: previews sit apart from `APP_URL`'s host, their scheme (`https:`, or
    plain HTTP on `<label>.localhost` only under `MEND_EXPOSURE=loopback` with a loopback listener),
    and where the gateway listens against where setup published its port (`MEND_PREVIEW_PUBLISHED`).
    Carried: the bounded forward of the pinned SDK. With a preview domain, the wildcard DNS, its
    certificate and who reaches the listener are `open` until declared; on the tailnet default, the
    Tailscale steps are, and the item observes that every Mend cookie's name carries `__Host-`,
    which needs an `https:` `APP_URL` (ADR 0017 delivery step 8b). A fact observed open is never
    closed by a statement. An open item refuses a `public` start, as item 14 does. Added 2026-10-28
    with ADR 0017 step 8a.

Items 11 and 12, 14 where it is not observed, and 15 where it needs a look from outside, stay `open`
until the operator, having verified them from outside, names them in `MEND_EXPOSURE_DECLARED` (the
chart's `exposure.declared`, setup's `--declare`); they then read `declared`, with the words "this
process cannot check it". Besides them only `workspace-ssh` can be declared, as above. Nothing else
can be declared: an item this process can read is read, never taken on someone's word, and naming
one there refuses to start.

"Nothing open" means every item was observed, is carried by the build, or was declared by the
operator. It is a report of what was observed and stated. It is not a statement that the instance is
safe, and the product never words it as one: no check mark, no colour of success.

Rejected: refusing `public` until item 13 is recorded (a build cannot tell a real reassessment from
a typed version string, so it would be theatre that also blocks the honest operator); and treating
`private` as ungated (it gets the same report, it just does not refuse to start).

### Budgets (MEND-05)

Hitting a budget refuses new work with a stated reason and a `Retry-After`. It never stops a running
session, never closes a socket that is already open, and never drops a capture. Every refusal
happens before the effect it guards.

- **Bodies, before decode.** A global middleware refuses a declared `Content-Length` over the
  route's limit with 413 before a byte is read, and sets `HttpIncomingMessage.MaxBodySize` so a
  chunked body is cut at the same point. Default 1 MiB; the upload routes (`pasteImage`,
  `skills.sync`, `folders.upload`, dotfiles, workspace image) get named larger limits.
- **Frames.** A terminal, a tunnel or the key bridge refuses to forward a client frame over the
  budget and closes the socket with 1009 (decision 12 says why this is not `maxPayload`).
- **Requests.** Per account and, before authentication, per client address: one sliding-window
  limiter generalized from the pairing limiter, keyed by the single client-address resolver. Sign-in
  and invitation acceptance get a tighter window than the rest. No request is exempt because its
  whole chain is trusted: it is counted under the socket's address (only a bare loopback socket with
  no `X-Forwarded-For` is this machine's own, and sign-in attempts are counted even then). A
  credential is the bearer or the value of the cookie named exactly as Mend's session cookie, never
  the client-writable rest of `Cookie`, and never a look-alike name another host on Mend's site
  could plant (ADR 0017 delivery step 8b).
- **Concurrent work.** Per account: live sessions, launches in flight, and open long-lived
  connections by kind (event streams, terminals, tunnels, key bridges). `ConnectionRegistry` already
  holds every long-lived connection per account, so it is where the connection budget is counted and
  refused. Per organization: live sessions.
- **One fan-out.** Already in place (#267). This ADR adds the per-account stream bound and a bound
  on the per-stream work a slow consumer can queue (the bus is a sliding buffer; the refresh work a
  stream does per event is bounded too).

Defaults are sized for a small team and are all configuration. sealant enforces its own budgets
(CORE-04) behind Mend's; Mend maps a sealant 429 to the same refusal shape and does not retry into
it.

### T3 asset URLs, amendment 2026-10-24

URL token rule, decision A (Yiannis, 2026-10-24): amend ADR 0004 for the T3 gateway's asset URLs
only: each token random and not reused across files; lasts at most 1 hour; bound to one device and
one worktree file, or the file's directory for PDF and HTML; the device confirmed on every fetch
with the same 5-second check the bearer routes use (`apps/t3-gateway/src/auth.ts:447`); the path
never logged; the existing `ast_` chat-image tokens move to the same rule. ONE module owns this
policy (`apps/t3-gateway/src/assets.ts`).

These are reusable bearer capabilities. A fetch checks the originating device even though the
browser sends no authorization header. A fresh mint creates a new random token; its lifetime also
ends with the bearer session. The gateway stores only the token hash, keeps paths redacted, and
disables access logging and tracing for asset requests, including preflights and failures. The edge
Caddy logs no uri on the gateway's origin and no query on Mend's origin, in its access log and its
own lines, and every line it does not name for Mend's site holds no uri. It strips the raw route's
`X-Mend-File-*` headers, which only the gateway reads, over loopback. Mend raw reads still authorize
the account against the worktree on every request. This amendment does not change upgrade tickets or
permit a device bearer in an asset URL.

Observed scope of a directory grant: t3code serves an HTML preview in a sandbox that runs its
scripts with no `connect-src` limit, as the gateway does for parity. Such a page can read its own
URL and send it anywhere, and for that hour the URL opens every previewable file below the page's
directory: scripts, styles, fonts, images, PDF and HTML outside dot-directories. A page at the
worktree root covers that much of the whole worktree. Image, audio and video URLs, and any
`media-file` URL, name one file.

### Handed-over links, amendment 2026-10-30

The T3 asset amendment above keeps a path in the edge's log on Mend's origin, which holds only while
no URL on that origin carries a secret in its path. Three did: the invitation link `/join/<token>`,
the password reset link `/reset/<token>`, and the Slack link `/slack/link/<code>`. A person copies
them into chats and terminals, and Mend posts the Slack one into Slack, so every hop in front of the
web tier, the operator's own included, could log them.

- **The secret rides the fragment.** New links are `/join#<token>`, `/reset#<token>` and
  `/slack/link#<code>`. A browser never sends a fragment to a server or in a `Referer`. One
  definition in `@mend/network` (`handed-links.ts`) builds and reads them, and the API and Slack
  issue links only through it. `OneTimeLink.path` stays a string.
- **Old links keep working until 0.39.** The path forms open a page that replaces its history entry
  with the fragment form before it fetches anything. Such a link's path reaches the first server
  once, when it is opened. Expiry and single use are unchanged. 0.39 removes the three routes, and
  ships no sooner than thirty days after 0.37: the longest-lived link, an invitation, lasts thirty
  days, so every link issued in the path form has expired by then.
- **Nothing puts the secret back into a URL.** The web app's tRPC reads are POSTs, with their input
  in the body, and the walk to sign-in carries its return path in the fragment (`/login#next=…`,
  through `/welcome`). A `?next=` the API sends still works.
- **The pages answer `Referrer-Policy: no-referrer` and `Cache-Control: no-store`**, in both forms.
- **The edge drops `X-Mend-Invitation` from its logs.** A sign-up from an invitation carries the
  token in that header, and Caddy logs request headers.
- **Better Auth's `GET /api/auth/reset-password/<token>` answers 404** before Better Auth reads it,
  and its token stays out of the request log and traces. No Mend client sends it; the reset form
  posts the token. Better Auth's `disabledPaths` cannot do this, because it compares the concrete
  path.
- **Rollout.** The web tier ships before the issuers, because an older web tier has no page at a
  fragment link's path.

The next amendment covers the two left: a CLI sign-in's user code in `/api/me/cli-auth/<code>`, and
an old path link at the edge.

### What a log line and a span hold, amendment 2026-10-30

A rule that names the URLs carrying a secret protects only the URLs it names, and every new route is
one more to remember. So the API and the t3code gateway record no concrete URL at all, and the edge,
which an operator debugs from, keeps its paths and redacts the few that carry a secret.

- **A request is observed by its route's template.** Each request the API or the gateway serves
  leaves one log line and one server span: the method, the template the router registered
  (`/api/me/cli-auth/:code`), its status or `aborted`, and its duration. A request no route
  answered, unmatched or refused by a middleware first, reads `unrouted`. The template comes from
  the router, never from cleaning the request string. One adapter, `@mend/network/http-observation`
  (`serveObserved`, `observedWebHandler`), serves both, and replaces Effect's request logger and
  server tracer, which record the path a client sent.
- **A span records no URL, header or cause.** It keeps its parent from `traceparent` and parents the
  handler's spans. It fails only for a 5xx or an abort, with a bounded reason (`status 500`,
  `aborted`): an `HttpServerError`'s message names the URL. The gateway's `?wsTicket=` no longer
  reaches a span.
- **Every request is observed**, a page view, a device's unpairing, a raw file read and a gateway
  asset included: their templates hold no token and no file name.
- **A 5xx's line is written at error level with its cause**, and the API's error boundary writes its
  diagnostic the same way: the request's URL, in every spelling Effect writes it, reads as the
  route's template. A body that could not be read, and a URL a Web `Request` cannot hold, name the
  URL in their message.
- **The request's line is written inside its span**, so it carries the request's trace and span ids,
  and every line a handler writes names `http.route`.
- **A request is `aborted` when its client went away before the response.** The observation ends
  when the response starts: a client that leaves while a body streams is logged with the status it
  was sent, and the duration does not count the body.
- **Mend's credential names stay redacted inside a handler.** Effect redacts `token`, `ticket`,
  `code`, `wsTicket` and `view` in a URL, and `X-Mend-Invitation` in headers, in what a handler logs
  and in the spans of the calls it makes.
- **Two lines that wrote a URL now write less.** A bearer in a socket's URL, from a client that
  predates upgrade tickets, is logged by its target alone. Better Auth's own console lines keep the
  words before the first colon and an error's name: it writes a rejected `callbackURL` whole.
- **The web tier logs a failed API call by operation, failure and status**
  (`userDevices.cliAuthRequest StatusCodeError 404`), never `HttpClientError.message`, which names
  the API URL it called.
- **The edge keeps paths, and redacts the segment after a path whose next segment is a secret.**
  `SECRET_SEGMENT_PREFIXES` in `@mend/network` names them: `/join`, `/reset` and `/slack/link` for a
  link issued in the path form (read from the handed-link definitions), `/api/me/cli-auth`,
  `/api/devices` and `/api/auth/reset-password`. Mend's log writes `/join/REDACTED` in any case and
  with any number of slashes, in the uri and in a `Location`. A path the edge cannot classify, one
  with a dot segment, a `;`, a backslash or a leading `//`, keeps only its first `/`
  (`/a/../join/<token>` is logged as `/REDACTED`), or its `//` for a leading `//`. A test holds the
  Caddyfile to that list in every spelling, and the contract test allows a secret-named path
  parameter only as the segment right after one of the `/api/` paths, each with its reason.
- **The CLI approval contract is unchanged.** Its routes keep their paths; their log lines show the
  template.

The cost: a log line names `/api/sessions/:id`, not the session. A handler that needs an id in the
log writes it on purpose. A percent-encoded spelling of a prefix (`/j%6Fin/<token>`) passes the edge
unredacted; no Mend client sends one.

### Upgrade tickets (MEND-08)

A browser cannot set headers on a WebSocket, and a WebView cannot set them on a page load. These
connections use a credential that becomes worthless anywhere else. The T3 asset exception is
recorded above in the amendment of 2026-10-24:

- `POST /api/upgrade-tickets` (authenticated by cookie or `Authorization`) mints a **ticket**: 32
  random bytes, stored hashed, single use, 30 seconds to live, bound to the account, to one target
  (`tty`, `service-tunnel`, `keys-bridge`, `tty-embed`, and since ADR 0020 `screen` and
  `screen-embed`), to that target's exact parameters (the session or process id, the service id, the
  bridge host), and to the credential that minted it: the sign-in (`session:<id>`) or the paired
  device (`device:<id>`). A screen ticket is minted only for a session the caller can see, and
  another answers as a missing one.
- The three WebSocket routes accept `?ticket=`, and since ADR 0020 the screen socket
  (`/api/screen-socket`) does too. A ticket is spent by one statement that deletes it only when it
  is unexpired, for exactly this target and these parameters, and its credential still stands (the
  sign-in row exists and has not expired; the device is not revoked). Of many requests racing one
  ticket exactly one wins, a wrong guess spends nothing, and signing out, a password change that
  ends other sign-ins, revoking a device or removing a member ends every ticket that credential
  minted. A repeated addressing parameter is refused with 400, so the scope the ticket is checked
  against is always the parameter the route goes on to read. Authorization still runs as the
  ticket's account, exactly as for a header.
- `/tty-embed` takes a ticket and trades it, in the page, for the socket's ticket and a **renewal
  ticket**. The renewal ticket lives in the page's memory, travels only in a request body and is
  bound to the same terminal and the same credential, so a dropped socket reconnects without the app
  minting a new URL. It is the one ticket that is shown rather than spent: rotating it would strand
  the page whenever a reply was lost on the way back. It ends twelve hours after the app minted the
  URL, however often it was used, or with its credential, whichever is first. When the exchange
  refuses it, the page posts `mend:embed-expired` to the app that embedded it, which mints a fresh
  URL. No bearer reaches the WebView's URL, history or referrer.
- First-party clients all mint a ticket per connection, native ones included: the CLI (terminal,
  service tunnel, key bridge), the desktop main process on the renderer's behalf, the phone's socket
  and its WebView. One path is simpler to keep correct than a header on some clients and a ticket on
  others, and the saved bearer then travels only in a header on an HTTPS API call. An
  `Authorization` header on the upgrade still works for a client that can set one.
- A client newer than its server gets 404 from the mint. It falls back to `?token=`, which is what
  that server always received, only when `/health` does not say `upgradeTickets: true`. When it
  does, the 404 came from a hop in between, and the client refuses to connect with that reason
  instead of putting its bearer in URLs every hop logs.
- `?token=` is refused with 400 when `MEND_URL_BEARERS=refuse`, and accepted with a logged
  deprecation (the URL redacted) when `accept`. `accept` is the default for one release, so a newer
  server still serves an older CLI or phone build. It is an open gate item.
- **Redaction through the chain.** `redactUrl` (`@mend/network`) replaces the value of `token`,
  `ticket` and `code` in anything Mend writes down, and the embed answers
  `Referrer-Policy: no-referrer`. The chart's Ingress annotations and the Caddy edge's log format
  drop query strings. The docs say what an operator's own proxy must do. Mend's error bodies, audit
  rows and Sealant records never contain a request URL's query.

### Errors and browser headers (MEND-11)

- **Errors.** One boundary, on the router, maps what leaves the API. A declared contract error
  crosses with its tag and its message, and the message is scrubbed of what arrived from below:
  server paths (the leaf is kept), internal hosts, URL credentials and queries, bearers, JWTs,
  `Authorization` values, `name=value` pairs that name a credential, and anything long enough to be
  a secret, of which a short head is kept so a commit, a digest or a long branch name still says
  which one it is (`redactDetail`, `@mend/network`). Mend's own words pass through unchanged. The
  socket routes' plain-text 502s are scrubbed the same way. A defect, or a 5xx body nobody declared,
  crosses as `InternalError` and a reference; its detail goes to the log under that reference.
  `MEND_ERROR_DETAIL=verbose` turns the scrubbing off for an operator debugging a private instance,
  and is an open gate item.
- **Headers.** The web front sets the browser policy on every response it relays, the app's and the
  API's alike: `Content-Security-Policy` (this origin only for scripts, connections, workers, form
  targets and the base URI; `wasm-unsafe-eval` for the terminal, and `data:` in `connect-src`
  because the terminal library fetches its inlined WebAssembly from a `data:` URL, which reaches no
  server; `object-src 'none'`; `frame-ancestors 'none'`), `X-Content-Type-Options: nosniff`,
  `X-Frame-Options: DENY`, `Referrer-Policy: strict-origin-when-cross-origin` (`no-referrer` on
  `/tty-embed`, `/pair` and `/authorize`, whose URLs carry a credential), a `Permissions-Policy`
  that turns off what Mend does not use, `Cross-Origin-Opener-Policy` and
  `Cross-Origin-Resource-Policy: same-origin`, and `Strict-Transport-Security` for this host (no
  `includeSubDomains`: sibling hosts are not Mend's to pin) when the origin is `https:`. The API
  sets `nosniff`, `DENY`, `no-referrer` and `default-src 'none'` on every answer, for whatever
  reaches it without the front: its header middleware is outermost, so the budgets' and the origin
  policy's refusals, a defect's answer and a route that does not exist all carry them. The order of
  the API's global middleware is stated in one module and held by a test against what a client
  observes.
- **The terminal embed stays supported.** The one supported embedder of `/tty-embed` is the mobile
  app's WebView, which loads it as a top-level document, not a frame. `frame-ancestors 'none'` does
  not apply to it, and tests pin both halves: the policy allows the way the installed terminal
  library loads, and forbids framing the page. The WebAssembly load under the policy was observed in
  headless Chromium (refused without `data:`, loaded with it); no browser runs in CI, so that
  observation is not repeated on every change.

### Agent pages (added 2026-10-25)

An agent in a session can publish an HTML page with Mend's `html_render` tool, and every client
shows it inline in the conversation. The page is the agent's own markup and script. Mend serves it
from its API origin, on one route, so that a frame or a phone's WebView can load it by URL:

- **The route.** `GET /api/page-view?view=<token>`. The token is the only credential. It is an HMAC,
  under a key derived from `BETTER_AUTH_SECRET`, that names one page, one account and one
  appearance, and it expires thirty minutes after `GET /api/pages/:id/frame` minted it. That route
  needs the caller's sign-in and project read access to the page's session. Every load of the page
  checks again that the named account may read the session, so removing a member, or making the
  project private, refuses their next load. The token travels in the query, which neither the API's
  log nor the edge's records. The API records no trace span for the route, and any other span
  records the `view` parameter as redacted.
- **The headers.** The answer carries `Content-Security-Policy: sandbox allow-scripts allow-forms`,
  `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer` and
  `Cache-Control: private, no-store`, and no `X-Frame-Options` and no `frame-ancestors`. This is the
  one exception to the header policy above. The API's header middleware and the web front give it to
  this exact path, read from the request target as the client sent it, with no dot segment resolved,
  and to no other. Tests hold every other path to the policy as it was.
- **Why it is not executor-served HTML.** The CSP `sandbox` directive without `allow-same-origin`
  makes the browser run the document in an opaque origin, whether a frame loads it or a WebView
  loads it top-level. The page cannot read Mend's cookies or storage, and Mend's origin does not
  trust its requests: they carry `Origin: null`, which the origin policy refuses for writes. That is
  the property the rule against executor-served HTML under the authenticated origin protects. The
  rule stands for everything else an executor serves.
- **What a leaked URL gives.** The page can read its own URL, token included. The token loads only
  that page, for that account and appearance, until it expires, and only while the account may still
  read the session. It grants nothing the page did not already hold.

### Previews in Mend's own frame, amendment 2026-11-03

Yiannis decided on 2026-11-03 that a session's Preview tab shows the running app inside the tab, as
the design's Preview screen does, rather than only linking out. Nothing may frame Mend still holds.
What changes is that Mend's own pages may frame a preview, and the page that signs a frame in:

- **`frame-src`.** While Mend frames previews (below), the policy adds `/preview-auth` on each of
  Mend's origins and one source for the preview hosts: `https://*.<preview domain>` (with its port
  when it is not 443), or `https://<tailnet hostname>:*` on a tailnet. Every other directive is
  unchanged, and tests hold it word for word.
- **`/preview-auth`.** That path alone answers with `frame-ancestors 'self'` and no
  `X-Frame-Options`, so only a page of the same origin can frame it. It answers only with a redirect
  or a short refusal. The front drops the API's `X-Frame-Options: DENY` on what it relays, so the
  exception is the front's to make. Every other route keeps `frame-ancestors 'none'` and `DENY`.
- **When Mend frames previews.** Only when the preview hosts are on the same site as `APP_URL`, over
  https (ADR 0017, decision log 15). A frame from another site cannot keep the preview's sign-in, so
  there the policy adds nothing and the tab offers "Open in a new tab".
- **What stays forbidden.** No page outside Mend's origins may frame Mend, and no preview may frame
  Mend: a preview host is not one of Mend's origins, so `'self'` on `/preview-auth` does not cover
  it. The frame gets no `allow-top-navigation`, so a preview cannot take Mend's tab away.

### A session page in another tool's frame, amendment 2026-12-07

[ADR 0031](0031-a-session-page-in-another-tools-frame.md) adds one more framed page and one more
credential. `/embed/<id>` answers `frame-ancestors <origin>` with no `X-Frame-Options`, where the
origin is the one the embed link's row names, looked up by the web front from the id in the path,
never taken from the request; an unknown or ended id answers `frame-ancestors 'none'`. A document
request to it that is not a frame load gets a static refusal page that loads no script bundle.
The page answers `no-referrer` and `no-store`. Every other route keeps the policy above. The link's
secret rides the fragment, as the handed links do, and the grant it is traded for rides only an
`Authorization` header; it is neither an upgrade ticket nor a cookie.

### Event stream lifecycle

A test through the real `/api/events` route: streams open, one is torn down with an event published
and unread, the others keep receiving and the one listen behind the bus is neither restarted nor
ended; a stream closed the way member removal closes it (the registry's `closeForUser`) releases its
registration; a refused stream over the account's budget leaves no subscription behind. The test
waits on what it can observe (a subscription taken, a registration released) and never on a fixed
sleep. Whether the server was part-way through writing a frame when the client left cannot be told
from outside the process, so the test does not claim it.

### The platform halves

- **sealantd**: one transport policy for the channel and for presigned object URLs. HTTPS with
  verified certificates or refuse; plain HTTP to loopback or under the launcher's explicit
  exception; a CA bundle for each path; no redirects; no ambient proxy.
- **sealant**: fail closed without service keys (CORE-01); an owner named and checked on every
  operation, with the SSH gateway as its own narrower authority (CORE-03); per-credential and
  per-owner budgets (CORE-04); an installation token only to the repository it was issued for and a
  session token only to an approved channel (CORE-05); registry names held to the OCI grammar with
  bounded answers (CORE-08). sealant stays private throughout.

Each bakes the one below, so the release order is sealantd, then sealant, then Mend. No PR in one
repository depends on an unmerged PR in another. The top of this stack is that pin bump: Sealant
0.34.0 (which bakes sealantd 0.17.0), and `source.transport` on every capture launch, built from
`MEND_EXECUTOR_NETWORK` (the same value the exposure gate reports), `MEND_SESSION_ENDPOINT_CA_FILE`
and `MEND_BLOB_STORE_CA_FILE`, all read once in `DeploymentConfig`. Mend sends only what the
operator stated: no statement, no transport, and the daemon then requires verified HTTPS. The
packaged bundle states `private` itself, because the Compose network is a fact of the bundle; the
chart refuses to render a plain-http channel without the statement, so the failure is a sentence at
`helm upgrade` and not a workspace that never boots. The owner was already sent on every call: Mend
builds one Sealant client per user (#105), so sealant's `SEALANT_REQUIRE_OWNER_SCOPE` can be on.

## Consequences

- The product language gains `exposure` (`loopback`, `private`, `public`), the
  `public exposure gate`, `upgrade ticket`, `budget` and `edge`. "Tailnet" leaves the product's own
  words and stays in the docs as one way to run `private`.
- Plan §7.5 is rewritten: Mend is its own front door; a private network is one deployment shape.
- A `public` instance that loses an observed item at restart (an `http:` origin after a bad config
  push) refuses to start, which is a worse failure for the operator than a warning and the only one
  that cannot be missed.
- Older first-party clients that still send `?token=` keep working for one release under
  `MEND_URL_BEARERS=accept`, then stop.
- Raw service forwards stay loopback-only on a `public` instance and are reached through the
  authenticated tunnel. Executor-served HTML is never served under the authenticated origin. An
  agent's page, served sandboxed into an opaque origin on `/api/page-view`, is not executor-served
  HTML ("Agent pages").

## Delivery

Built in #286 to #291 after this ADR (#285), one pull request per step; the platform halves followed
with Sealant 0.34.0 and the transport statement on every capture launch (#293).

## Decision log

Choices a reviewer may overturn without touching the rest. Each names what was taken and why.

1. **TLS ends at an operator-run edge, not in Mend's process.** Taken: edge. Certificates, renewal,
   HTTP/2 and port 80 redirects are a solved problem in Caddy, ingress controllers and load
   balancers, and every serious deployment already has one. Rejected: an ACME client inside the web
   process (a second thing holding a private key, for no gain).
2. **Exposure is declared, not detected.** Taken: `MEND_EXPOSURE`. A process cannot observe what is
   published in front of its container, and a guess that reads "reachable" or "not reachable" is a
   verdict Mend cannot back. Rejected: inferring from interfaces, which is what `machine.ts` does
   today.
3. **`public` refuses to start on observed items only.** Taken. Items a build cannot observe are
   reported as `declared` or `open`. Rejected: blocking on the reassessment record, see above. One
   exception, added 2026-10-10 (mend#620): `workspace-ssh`, a port the operator chose to publish
   beside the edge, refuses a public start until it is declared, though no build can observe who
   reaches it. The summaries therefore count what refuses a start apart from what is observable.
4. **Tickets, not signed URLs or a cookie-only rule.** Taken: opaque, hashed, single-use rows, the
   same storage pattern as pairing codes and session channel tokens. Rejected: a signed stateless
   token (cannot be single use without state anyway) and cookie-only browser sockets (the WebView
   and cross-origin dev setups have no cookie).
5. **Ticket lifetime 30 seconds.** Long enough for a phone on a bad network to open the socket it
   just asked for; short enough that a logged ticket is dead before anyone reads the log.
6. **`MEND_URL_BEARERS=accept` for one release.** Taken, so the server and the phone build do not
   have to ship on the same day. It is an open gate item for that release.
7. **Budgets refuse, they never kill.** Carried from ADR 0003. A budget that stops a running session
   destroys work to protect capacity, which is the wrong trade for this product.
8. **In-memory request windows.** Taken for v1: per API process, so N replicas admit N times the
   rate. The API runs as a singleton today. Concurrency ceilings are counted from Postgres and
   `ConnectionRegistry`. A shared limiter is later work if the API ever scales out.
9. **`frame-ancestors 'none'`, with the embed as a top-level document.** Taken, because the only
   supported embedder is a WebView. If a framed embed is ever supported it gets an exact-origin
   allowlist, never a wildcard. Amended 2026-11-03: `/preview-auth` may be framed by Mend's own
   pages, for previews in the Preview tab ("Previews in Mend's own frame"). Amended 2026-12-07:
   `/embed/<id>` may be framed by the one origin its embed link names, while that link or its
   grant is live, and by nothing else ([ADR 0031](0031-a-session-page-in-another-tools-frame.md)).
10. **The chart renders an Ingress; it does not install a controller or an issuer.** Those are
    cluster decisions. The packaged install does run an edge (Caddy) when asked, because a single
    Docker host has no cluster to delegate to.
11. **sealant budgets sit behind Mend's, not instead of them.** Mend refuses earlier and with better
    words; sealant's are the backstop for a caller that is not Mend.

12. **WebSocket frames are bounded in Mend's handlers, not in the `ws` server.** Effect's Node HTTP
    server builds its WebSocket server without options and does not expose it, so `maxPayload`
    cannot be set. Taken: refuse to forward an oversized frame and close the socket with 1009, and
    bound connections per account, so the total is bounded. Rejected: patching the `ws` prototype
    (reaches into a transitive dependency's internals from application code) and copying
    `NodeHttpServer.make` to own the upgrade path (sixty lines of a moving library). The residual is
    one frame of up to `ws`'s own 100 MiB default buffered per connection before Mend can refuse it.

13. **`script-src` allows inline scripts for now.** The document carries two kinds: the no-flash
    theme bootstrap and the framework's hydration payload. A nonce on both is the fix and touches
    the SSR entry. Taken: `'self' 'unsafe-inline' 'wasm-unsafe-eval'`, which still refuses every
    other origin as a script source, plus `object-src 'none'`, `base-uri 'self'` and
    `form-action 'self'`. What it does not give: protection from an injected inline script. Mend
    renders no HTML from a repository or an agent as HTML, which is what would make that reachable.
14. **Upstream error text is scrubbed, not hidden.** Git's stderr is the user's own repository
    talking, and "remote branch not found" is what they need to read. Taken: keep the sentence,
    remove paths, internal hosts, credentials and secrets, at one boundary that sees every error
    response. Rejected: replacing every upstream message with a reference id (safe, and useless to
    the person who has to fix their base ref), and editing the eighty-odd call sites one by one (the
    next one written would be missed).

15. **The packaged install's edge is a Compose overlay, not a `mend server setup` flag, for now.**
    The bundle is a versioned release contract with its own packaged acceptance run, and a release
    was in flight while this was written. Taken: `deploy/docker/compose.edge.yaml` and a
    `Caddyfile`, opt-in, validated with the real Caddy binary and rendered in CI. The edge publishes
    80 and 443, Mend's own port stays on loopback, the edge shares a network with Mend alone, and
    Mend trusts exactly that network as a proxy hop. A `--edge` flag that writes the same overlay
    belongs with the next bundle contract revision. Until then a `mend server setup` install cannot
    take the overlay: setup refuses a loopback bind with a non-local `--url`, `server.env` is
    checked against the server config, and the lifecycle commands run `compose.yaml` alone. The
    overlay applies to a Compose project run by hand, and it has not been run end to end with an
    issued certificate. That is the largest gap between this stack and a packaged public install.
    Revisited 2026-10-03: `mend server setup --edge <host>` writes the same two files into the
    install's generation beside `compose.yaml` (the CLI carries a copy, held to the repository's by
    test), with `MEND_EDGE_HOST` in `server.env`; `--exposure` and `--tenancy` write a
    `compose.posture.yaml` the same way. Every lifecycle command runs the generation's overlays with
    its `compose.yaml`, so no bundle contract revision was needed and an upgrade keeps the edge. The
    by-hand path stays. Still not run end to end with an issued certificate.
16. **A `public` instance needs an operator before it starts.** `operator-present` is part of the
    tenancy gate, and the exposure gate includes every tenancy item. Until the first account exists,
    registration is open to whoever arrives first; on the Internet that is not the owner. Create the
    first account over a private path, then declare `public`.

17. **`carried` is its own word.** An independent review found two items reporting `observed` from a
    hardcoded `true`. Taken: a fourth status for what the build contains and the process cannot see
    in effect, with what would observe it. Rejected: dropping the items (the operator should still
    see them) and leaving them `observed` (it is not what happened).
18. **The unobservable items can be closed only by the operator's statement.** Without one the gate
    could never read "nothing open", which made that branch dead code and the report less useful to
    an operator who had done the outside checks. Taken: `MEND_EXPOSURE_DECLARED`, limited to
    `core-private` and `edge-tls`. It never affects whether `public` starts. Amended 2026-10-10
    (mend#620): `workspace-ssh` is declarable too, and for it the statement is what lets `public`
    start (decision 3's exception).
19. **`/health` counts open items and does not name them.** It is unauthenticated. The ids are one
    sign-in away, for the operator.
20. **The default is `private`, not `loopback`.** Owner's call. An unset variable is far more often
    a tailnet, LAN or cluster install than one reached from its own machine (the packaged bundle
    cannot set the variable at all yet, and a tailnet install made with `--bind 0.0.0.0` would have
    reported `declared loopback`). The two modes differ only in the report: neither refuses to
    start. So the doctor's line keys its "serve it over https" and its gate count on the origin
    being reachable beyond the machine (a non-loopback host), not on the declaration alone, and a
    laptop install on `http://localhost` stays quiet.
21. **The t3code gateway follows the web port's exposure.** Owner's call, 2026-10-11: a gateway on
    loopback only made every T3 Code client keep an SSH tunnel open. It is published where Mend's
    web port is: loopback stays loopback, a tailnet or LAN address publishes it there too, and
    behind the edge its port stays on loopback while the edge may serve it on a host of its own. A
    t3code client always uses a server's root path (ADR 0012), so a path under Mend's origin is not
    an option. Every device still pairs through Mend, so who may use it is unchanged; who can reach
    its port is the operator's statement, as for workspace SSH.

## Open questions

Decisions that are the owner's. Work proceeds on the default stated with each.

1. **Does `private` also refuse to start on open items, or only report?** Default: only report, so
   existing tailnet and LAN installs upgrade without a new start-up failure.
2. **Budget defaults.** The budgets' numbers (#286) are sized from the author's own use. Default:
   ship them, all configurable.
3. **Who may record a reassessment?** Default: an environment variable, so it is an operator act
   that leaves a trace in deployment configuration. An audit-logged `mend operator` command is the
   alternative.
4. **The release that flips `MEND_URL_BEARERS` to `refuse` by default.** Default: the release after
   the mobile build that sends tickets is on the owner's phone.
5. **`/health` still names the open multi mode gate items** (`tenancyGate.failing`, from #263–#280,
   read by released clients). The same reasoning as decision 19 applies to it on a public instance.
   Default: left as released; changing it is a contract change for `mend doctor`.
6. **A private object store behind a private CA.** sealantd takes a second CA bundle for object
   URLs; whether Mend's chart should carry one is undecided. Default: not in this stack.
7. **Route templates in Mend's logs and spans, prefix redaction at the edge** (amendment
   2026-10-30). The alternatives were a registry of secret-bearing URL shapes everywhere, or no URI
   in any edge log. Decided overnight by recommendation; Yiannis to confirm. Default: as built.
