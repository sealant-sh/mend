# T3 gateway

The T3 gateway (`apps/t3-gateway`, ADR 0012) puts a t3code environment in front of Mend, so t3code's
desktop, mobile and web clients can add Mend as a remote environment. A person pairs a t3code client
with a Mend pairing code; the gateway claims the code, keeps the Mend device token, and gives the
client a bearer of its own. To the client it is a t3code server; to Mend it is an ordinary client of
`/api` acting as the person who paired, so Mend's access rules apply unchanged. A person sees their
projects and their claude and codex protocol sessions as threads, launches a new thread in a new or
an existing worktree (from origin when asked, running the setup action the person saved), watches
turns live, sends follow-ups with images, queues, edits and reorders them, interrupts, answers
approvals and questions, renames, stops, deletes, archives, pins, settles and snoozes a thread,
switches its model, effort or runtime mode from the agent's next start, finds text in a thread,
reads each turn's diff and the change's whole files, browses and searches the worktree, reads the
branch status, pushes the change and opens its pull request through Mend's landing, and opens Mend's
own shell as a terminal. Pins, thread order, automatic settlement, model favorites, hidden models
and model order are kept per person. It is off unless someone turns it on:
`mend server setup --t3-gateway` runs it in the Mend server image, or someone starts it by hand from
a checkout beside a Mend server.

## Sub-features

- `t3-run` starts the gateway by hand from a checkout beside a Mend server, on loopback by default,
  with its own state file.
- `t3-setup` turns it on in a packaged server: `mend server setup --t3-gateway`
  (`--t3-gateway-port <n>`, `--no-t3-gateway`) writes `compose.t3.yaml`, and the image's supervisor
  starts it confined once Mend answers (`scripts/bundle-supervisor.mjs:374`).
- `t3-status` adds the gateway's lines to `mend server status`.
- `t3-exposure` lists `t3code-gateway` in the public exposure gate while the gateway is enabled.
- `t3-descriptor` answers `GET /.well-known/t3/environment` with a persisted environment id and
  orchestration protocol 2.
- `t3-pair` exchanges a Mend pairing code for a gateway bearer at `POST /oauth/token`; the device
  shows in Mend as `t3code · <client label>`.
- `t3-peer` links another T3 Code environment with a fresh Mend code and a PKCE exchange at
  `/oauth/mcp/`. From that peer, list projects and threads, read a conversation, settle it and check
  the paired client's sidebar. Repeat with read-only access and in plan mode, then revoke the link.
  Neither restricted call changes the sidebar and the revoked link gets HTTP 401.
- `t3-session` answers `GET /api/auth/session` as authenticated only while the bearer lives and Mend
  still accepts its device token.
- `t3-ws-ticket` mints a single-use, thirty-second ticket for `/ws?wsTicket=…` at
  `POST /api/auth/websocket-ticket`, after Mend confirms the device.
- `t3-ws` upgrades `/ws?…&orchestrationProtocol=2` to t3code's RPC, each call checked against the
  bearer's scopes; without the protocol parameter answers 426.
- `t3-antigravity` lists Antigravity (driver `antigravity`, effort option `thought_level`) beside
  Codex and Claude; its threads run as Antigravity conversations and take no steer, so a message
  sent during a turn waits for the next one.
- `t3-refusals` refuses browser sessions, pairing links and client sessions with t3code's own error
  bodies.
- `t3-config` answers `server.getConfig` and `subscribeServerConfig` with one provider per Mend
  harness t3code has a driver for (`codex`, `claude`), its login as Mend holds it for the person
  (`GET /api/me/sealant`), and Mend's skills for the composer (`apps/t3-gateway/src/skills.ts`).
  `threadFind` and `threadFindProgressive` are true only when the `/ws` URL carries a
  `clientAppVersion` of 0.1.0 or later (`apps/t3-gateway/src/server-config.ts`, `findsInThread`).
- `t3-settings` keeps each person's model favorites, hidden models and model order
  (`server.updateSettings` with `setModelFavorites`, `setModelsHidden`, `setProviderModelOrder`,
  read back by `server.getSettings`), and their saved project actions; any other settings patch is
  refused (`apps/t3-gateway/src/model-preferences.ts`, `apps/t3-gateway/src/rpc.ts`).
- `t3-shell` projects projects and protocol-mode claude and codex sessions as t3code projects and
  threads (`GET /api/orchestration/shell`, `orchestration.subscribeShell`), with replay after a
  sequence.
- `t3-thread` serves one thread in full and keeps it live from Mend's event stream.
- `t3-launch` takes `orchestration.launchThread`: a new session in a new worktree from a base
  branch, or in an existing worktree, under the client's own thread id. With start from origin it
  refreshes the project first (`POST /api/projects/:id/refresh`). It then runs the first
  `runOnWorktreeCreate` action the person saved for the project in a Mend shell, and reports the
  stages (`fetch`, `checkout`, `setup-script`, `agent`) over `subscribeWorktreeSetup`
  (`worktreeSetup.cancel` stops it). A `t3.json` in the worktree never runs by itself
  (`apps/t3-gateway/src/worktree-setup.ts`).
- `t3-commands` takes `message.dispatch` (queued, relaunching a stopped agent), `run.interrupt`,
  `queued-run.cancel`, `queue.resume`, `queued-run.start`, `queued-run.edit`, `queued-run.reorder`,
  `prepared-run.retry`, `runtime-request.respond`, `thread.user-input.dismiss`,
  `thread.metadata.update` (title only), `provider-session.detach`, `thread.delete`,
  `thread.archive`, `thread.unarchive`, `thread.settle`, `thread.unsettle`, `thread.snooze`,
  `thread.unsnooze`, `thread.pin`, `thread.unpin`, `thread.pin.reorder`, `thread.active.reorder`,
  `thread.auto-settle.set`, `thread.visit`, `thread.mark-unread`, `thread.runtime-mode.set` and
  `thread.model-selection.set` (same provider only) (`apps/t3-gateway/src/commands.ts`). Pins,
  order, settlement and visits are the person's own, in the gateway's state file; automatic
  settlement uses t3code's default days (`apps/t3-gateway/src/lifecycle.ts`).
- `t3-queue` keeps each person's queue in the state file across a gateway restart.
- `t3-images` takes a message's images (`assets.persistChatAttachments`) and places them in the
  session's workspace when the message is sent: up to 100 a message, 8 MiB each and 80 MiB together
  (`apps/t3-gateway/src/images.ts`).
- `t3-files` answers `projects.searchEntries`, `projects.listEntries`, `projects.readFile` and
  `projects.searchContents` from the thread's worktree, and `filesystem.getMetadata` (kind and
  `byteLength`, the composer's file chip sizes) for paths under a project or worktree.
- `t3-assets` answers `assets.createUrl` for a worktree's files (`workspace-file`, `media-file`) and
  a message's images (`attachment`) with a device-bound URL, `/api/assets/<token>/<file name>`, for
  at most an hour; every fetch confirms the device and reads the file through Mend's
  `GET|HEAD /api/worktrees/:id/raw`: a co-located server's current files, or in the default captured
  store a capture's raw bytes (before eol and clean filters) or a checkpoint's, unpacked into a
  per-process disk cache while the URL is minted (at most 2 GiB a file, 8 GiB a process;
  `apps/t3-gateway/src/assets.ts`, `apps/api/src/routes/worktrees.ts`,
  `packages/store/src/raw-blob-cache.ts`). A project favicon answers
  `/api/assets/project-favicon-missing`.
- `t3-find` answers `orchestration.searchThread` and its streaming form over the hub's projection of
  the thread (`apps/t3-gateway/src/thread-find.ts`).
- `t3-vcs` answers `subscribeVcsStatus`, `vcs.refreshStatus` and `vcs.listRefs` from the session's
  branch, change and landings: `hasWorkingTreeChanges` is true while the change has work not yet
  landed, and the remote half (`hasUpstream`, ahead count, pull request) comes from the change's
  last landing (`apps/t3-gateway/src/vcs.ts`, `apps/t3-gateway/src/landing.ts`). Reads are ordered:
  a status never goes back to an older one.
- `t3-landing` takes the git panel's `git.runStackedAction`: Push lands the change (push to
  `mend/<name>` on origin), Create PR lands it with its pull request, as `mend land` does. Commit
  alone, a feature branch, chosen files, a commit message and the project's root are refused in
  Mend's words (`apps/t3-gateway/src/landing.ts`).
- `t3-review` serves the thread's change as `review.getDiffPreview` and
  `review.getDiffFileContents`, whole files included.
- `t3-turn-diffs` answers `orchestration.getTurnDiff` and `orchestration.getFullThreadDiff` from the
  worktree's checkpoint chain.
- `t3-archive` keeps the person's archived threads (`orchestration.getArchivedShellSnapshot`,
  `subscribeArchivedShell`).
- `t3-terminal` opens Mend's shell beside the agent over `/api/tty`, with a `tty` upgrade ticket.
- `t3-revoke` signs the client out when the device is revoked in Mend.

## How to get to it (user POV)

- Packaged server: `mend server setup --t3-gateway` (help in `apps/cli/src/help.ts`). The gateway is
  published where Mend's web port is (`t3GatewayPlacement` in `apps/cli/src/server-edge.ts`):
  `127.0.0.1:3120` on a loopback install, the tailnet or LAN address on a private one, and
  `127.0.0.1` behind the edge, where `--t3-gateway-origin <host>` has Caddy serve it on a host of
  its own (`Caddyfile.t3`, imported from `/etc/caddy/sites/`). `--t3-gateway-port <n>` picks another
  port and implies `--t3-gateway`; `--no-t3-gateway` turns it off and keeps its volume,
  `mend_mend-t3-gateway`. `server.env` carries `MEND_T3_GATEWAY_BIND_HOST`,
  `MEND_T3_GATEWAY_PUBLISHED`, `MEND_T3_GATEWAY_URL` (and `MEND_T3_GATEWAY_EDGE_HOST` when the edge
  serves it). Setup prints
  `The t3code gateway answered at <address>:<port>, observed from this machine. …` with the Remote
  link address, or `The t3code gateway did not answer at
  <address>:<port> from this machine within about a minute. …`.
- `mend server status` prints the placement (`t3code gateway · on · published on …`), then
  `t3code gateway · observed answering at <address>:<port> from this machine · T3 Code's Remote link takes <url>`
  or `t3code gateway · not observed at <address>:<port> from this machine · …`.
- `mend pair` prints `t3 code <url>` and the one-paste link `<url>/pair#token=<code>` beside the
  code, read from `GET /api/machine`'s `t3Gateway`; `mend doctor` has a `t3code gateway` line from
  the same field.
- From a checkout: `MEND_T3_GATEWAY_MEND_URL=<api> pnpm --filter @mend/t3-gateway start` (the bin
  `mend-t3-gateway`, `node src/bin.ts`). Variables: `MEND_T3_GATEWAY_MEND_URL` (default
  `http://127.0.0.1:3101`, Mend's API), `MEND_T3_GATEWAY_HOST` (`127.0.0.1`), `MEND_T3_GATEWAY_PORT`
  (`3120`), `MEND_T3_GATEWAY_STATE_PATH` (`$XDG_STATE_HOME/mend/t3-gateway/state.sqlite`),
  `MEND_T3_GATEWAY_LABEL` (`Mend`) (`apps/t3-gateway/src/config.ts`).
- t3code clients (desktop, mobile, web): a client of the pinned tag `v0.1.2`
  (`packages/t3-contracts/t3code.pin.json`). Add a remote environment with the gateway's host and a
  Mend pairing code, or paste `http://<gateway>/pair#token=<code>` into t3code's pairing input. The
  URL is pairing input for t3code; the gateway serves no `/pair` page.
- Web: Settings → Devices mints the pairing code, and lists the paired client as
  `t3code · <client label>` with its revoke (see [Pairing devices](./pairing-devices.md)).
- CLI: `mend pair` mints a pairing code (`✓ pairing code <code>`); the gateway takes that code as
  its credential. `mend operator exposure` lists the `t3code-gateway` item while the gateway is
  enabled (see [Exposure](./exposure.md)).
- HTTP: the descriptor, authentication and orchestration snapshot routes answer `curl`. The
  `/pair#token=…` URL is not an HTTP route; `/ws` is the socket endpoint.
- Docs: the docs site page `apps/docs/src/content/docs/integrations/t3code.md` (t3code),
  `apps/t3-gateway/README.md` and `docs/adr/0012-t3code-gateway.md`.

## Driving it with verify

The verify stack runs Mend from source, not the server image, so the recipe starts the gateway by
hand from the checkout and drives it over HTTP with `curl`, and its t3code RPC over `/ws` with
`scripts/drive-t3.mjs` (one call per run, as a t3code client makes it; see the skill's Drive
section). The shipped entry point, `mend server setup --t3-gateway`, is driven only on a disposable
host, as [server.md](./server.md) drives `mend server`; never against the owner's machine or
Launch's stack. The live pass on 2026-10-10 started the gateway by hand from a checkout and drove
the HTTP steps below; its shell read `threads 0`, so it drove no thread, and nothing past the HTTP
routes was observed then. On 2026-10-18 the RPC steps below were driven with `drive-t3.mjs` on a
local verify stack with a fake Claude login, two threads launched through the gateway. On 2026-10-24
a real t3code client (the hosted web build of `v0.1.2`) was driven against the gateway with
`recipes/t3-client.mjs`: **Driving the t3code client**, below.

Preconditions:

- Mend is healthy at `<web>`, its API answers at `<api>` (the gateway's default
  `http://127.0.0.1:3101`), and the CLI is signed in. On the verify stack `<api>` is `<web>`: the
  web answers `/api`, and the gateway runs on this machine against the tunnel with
  `MEND_T3_GATEWAY_PORT` set to a free port.
- The repository's dependencies are installed. Nothing listens on `127.0.0.1:3120`.
- A scratch path for the gateway's state, `<scratch>/t3/state.sqlite`, in a directory of its own.
- Start the gateway and record its PID:
  `MEND_T3_GATEWAY_MEND_URL=<api> MEND_T3_GATEWAY_STATE_PATH=<scratch>/t3/state.sqlite pnpm --filter @mend/t3-gateway start`.
  Wait until `curl -s http://127.0.0.1:3120/.well-known/t3/environment` answers. The gateway is
  written `<gw>` below.
- For the shell and thread steps, at least one claude or codex session runs as a conversation. The
  RPC steps below launch one through the gateway; with only a fake Claude login connected
  (`mend connect claude --from-stdin` with `FAKES.claude`) the session and its thread are made, and
  each turn starts and ends at once with Claude's refusal of the login. The t3code client is driven
  under **Driving the t3code client**, below.
- For the RPC steps, the gateway bearer from **Pair** is in a private file, `<bearer-file>`
  (`jq -r .access_token` of the token response, written under the run's private directory), and
  `<t3>` is `node <skill>/scripts/drive-t3.mjs --gw <gw> --bearer-file <bearer-file>`. Each `<t3>`
  call prints `{"chunk":…}` lines for a stream and one `{"exit":…}` line; exit `0` on success, `1`
  on a typed failure.
- For the exposure step, the run may restart the instance with changed server variables through the
  stack Launch made, as [exposure.md](./exposure.md) does, and restores them at the end. The CLI is
  signed in as the operator.

- **Descriptor.** Run `curl -s <gw>/.well-known/t3/environment`. The JSON holds an `environmentId`,
  `"label":"Mend"`, a `platform`, `serverVersion` `<t3code tag>+mend.<n>`,
  `"orchestrationProtocolVersion":2` and `"capabilities":{"repositoryIdentity":false}`. Stop and
  start the gateway; the `environmentId` is the same.
- **Unauthenticated session.** Run `curl -s <gw>/api/auth/session`. The JSON reads
  `"authenticated":false`.
- **A wrong code.** Run
  `curl -s -i -X POST <gw>/oauth/token --data-urlencode grant_type=urn:ietf:params:oauth:grant-type:token-exchange --data-urlencode subject_token=AAAA-AAAA --data-urlencode subject_token_type=urn:t3:params:oauth:token-type:environment-bootstrap --data-urlencode requested_token_type=urn:ietf:params:oauth:token-type:access_token`.
  Status `401`; the body carries `"code":"auth_invalid"` and `"reason":"invalid_credential"`.
- **Pair.** Run `mend pair --url <web>` and take the code from `✓ pairing code <code>`. Run the same
  `curl` with `subject_token=<code>` and `--data-urlencode client_label=verify`. Status `200`; the
  JSON holds `access_token`, `"token_type":"Bearer"`, `expires_in` (thirty days) and `scope`. The
  code is spent: the same request again answers `401`.
- **Second view of the pairing.** On the web, Settings → Devices lists `t3code · verify`. The state
  file exists with mode `600` (`stat -c %a <scratch>/t3/state.sqlite`).
- **Authenticated session.** Run
  `curl -s <gw>/api/auth/session -H "authorization: Bearer <access_token>"`. The JSON reads
  `"authenticated":true` with `"sessionMethod":"bearer-access-token"`, the scopes and `expiresAt`.
- **Socket ticket.** Run
  `curl -s -X POST <gw>/api/auth/websocket-ticket -H "authorization: Bearer <access_token>"`. The
  JSON holds `ticket` and `expiresAt`, thirty seconds out.
- **Socket without the protocol.** Run `curl -s -i "<gw>/ws?wsTicket=<ticket>"`. Status `426`; the
  body reads `"code":"orchestration_protocol_incompatible"`,
  `"message":"Update this client to one that supports orchestration protocol 2."`. The protocol is
  checked before the ticket, so the ticket is not spent by this request.
- **Refusals.** Run
  `curl -s -i <gw>/api/auth/pairing-links -H "authorization: Bearer <access_token>"`. Status `403`
  with `"code":"insufficient_scope"`. Run
  `curl -s -i -X POST <gw>/api/auth/browser-session -H "Content-Type: application/json" -d '{"credential":"not-a-browser-credential"}'`.
  Status `401` with `"code":"auth_invalid"`; the gateway offers bearer tokens only. The request
  needs a non-empty JSON `credential` to reach that refusal.
- **Shell.** Run
  `curl -s <gw>/api/orchestration/shell -H "authorization: Bearer <access_token>" -H "x-t3-orchestration-protocol: 2"`.
  The JSON holds `projects` (one per project the person sees, `workspaceRoot` the store path) and
  `threads` (one per claude or codex protocol session; PTY sessions, shell sessions, `mend run`
  sessions and other harnesses are absent).
- **Thread snapshots (HTTP).** Take `<threadId>` from the shell's `threads` list. Run
  `curl -s -i <gw>/api/orchestration/threads/<threadId> -H "authorization: Bearer <access_token>" -H "x-t3-orchestration-protocol: 2"`.
  Status `200`; the JSON holds the thread's projection with its turns and items. Run
  `curl -s -i <gw>/api/orchestration/threads/<threadId>/bounded -H "authorization: Bearer <access_token>" -H "x-t3-orchestration-protocol: 2"`.
  Status `200`; it holds the full thread with `"historyCursor":null` and `"hasMoreHistory":false`.
  The history route requires a non-empty cursor, though this gateway never hands one out. Run
  `curl -s -i --get <gw>/api/orchestration/threads/<threadId>/history --data-urlencode cursor=verify -H "authorization: Bearer <access_token>" -H "x-t3-orchestration-protocol: 2"`.
  Status `200`; it holds `"items":[]`, `"nextCursor":null` and `"hasMoreHistory":false`.
- **Find is offered by client version.** Run `<t3> server.getConfig`: the exit value holds
  `"threadFind":true` and `"threadFindProgressive":true`, and `providers` lists `claudeAgent` and
  `codex`. Run `<t3> --client-app-version none server.getConfig`: both read `false`.
- **Model preferences per person.** Run
  `<t3> server.updateSettings '{"patch":{"setModelFavorites":[{"provider":"claude","model":"claude-opus-4-1","favorite":true}]}}'`:
  `Success`, its `favorites` list holding that model. `<t3> server.getSettings` returns the same
  `favorites`; stop and start the gateway, and it still does. Run
  `<t3> server.updateSettings '{"patch":{"worktreesDirectory":"/tmp"}}'`: `Failure` with
  `EnvironmentAuthorizationError`,
  `The authenticated token is missing required scope: settings:write.`
- **The project's root.** Take `<root>` (`workspaceRoot`) and `<projectId>` (`id`) from the shell's
  first project. Run
  `<t3> git.runStackedAction '{"actionId":"v1","cwd":"<root>","action":"push","projectId":"<projectId>"}'`:
  `Failure` with `Mend lands a thread's change. The project's root has none.`
- **Launch from origin.** Run `<t3> orchestration.launchThread '<input>'` with `<input>` holding a
  `commandId`, a new `threadId`, `"projectId":"<projectId>"`, a `title`,
  `"modelSelection":{"instanceId":"claudeAgent","model":"mend:claude-default"}`,
  `"runtimeMode":"full-access"`, `"interactionMode":"default"`,
  `"workspaceStrategy":{"type":"worktree","baseRef":"main","branch":"t3code/<name>","startFromOrigin":true}`
  and an `initialMessage` (`messageId`, `text`, `"attachments":[]`). `Success`: the projection's
  thread has a `worktreePath` under the project's `worktrees/` and a `branch`
  `mend/<name>-<suffix>`. Run `<t3> subscribeWorktreeSetup '{"threadId":"<threadId>"}'`: one chunk,
  `"phase":"done"`, with stages `fetch` `done`, `checkout` `done`, `setup-script` `skipped`
  (`None of your actions runs on a new worktree.`) and `agent` `done`. Subscribe within 30 seconds
  of the setup's end: the gateway then drops the snapshot, and the chunk reads `null`.
- **A saved setup action.** Run
  `<t3> server.updateSettings '{"patch":{"projectScriptOverrides":{"<projectId>":[{"id":"proof","name":"Proof","command":"echo verify-setup-ran > setup-proof.txt","icon":"configure","runOnWorktreeCreate":true}]}}}'`.
  Launch a second thread the same way, with `"startFromOrigin":false`. Its setup chunk names the
  `setupScript` `Proof`, with `fetch` `skipped` and `setup-script` `done` (`exited with 0`). Run
  `<t3> filesystem.getMetadata '{"paths":["<worktreePath>/setup-proof.txt"]}'`:
  `{"kind":"file","byteLength":17}`.
- **Pin, model, find.** On the first thread, run
  `<t3> orchestration.dispatchCommand '{"type":"thread.pin","commandId":"v2","threadId":"<threadId>"}'`
  (`Success`); `<t3> orchestration.getThreadProjection '{"threadId":"<threadId>"}'` then shows a
  `pinnedAt`. Dispatch `thread.model-selection.set` with
  `"modelSelection":{"instanceId":"codex","model":"gpt-5"}`: `Failure`,
  `Mend keeps a thread on the agent it started with and cannot hand it to another provider. Start a new thread.`
  With `{"instanceId":"claudeAgent","model":"opus"}`: `Success`, and the projection holds
  `From your next message after the agent stops: opus · it runs as it started until then`. Run
  `<t3> orchestration.searchThread '{"threadId":"<threadId>","query":"<a word of the opening message>"}'`:
  `"totalMatches":1`, the match naming the opening message's `messageId`.
- **Status and the git panel.** On the second thread (the setup action made a change), run
  `<t3> vcs.refreshStatus '{"cwd":"<worktreePath>"}'`: `"hasWorkingTreeChanges":true`,
  `"hasUpstream":false`, `"aheadCount":1`. Run `<t3> git.runStackedAction` with `"action":"commit"`
  and `"threadId":"<threadId>"`: `Failure`,
  `Mend commits a thread's work only when it lands it, and never on the thread's branch. Push commits what is uncommitted and pushes it.`
  With `"action":"push"` and `--chunks 20`: chunks `action_started` (phases `commit`, `push`) and
  `phase_started` `Landing with Mend...`, then the landing's own result. On the verify stack the
  fixture origin refuses pushes:
  `push refused · mend/<name> · fatal: unable to access 'http://verify-stack-fixture:9080/repo.git/': The requested URL returned error: 403`.
  With a pushable origin (as [land-change.md](./land-change.md) sets up), the push lands and
  `vcs.refreshStatus` then reads `"hasWorkingTreeChanges":false` and `"hasUpstream":true` (from
  source, `apps/t3-gateway/src/landing.ts`; not yet observed on a verify stack).
- **Exposure item.** Restart the instance with `MEND_T3_GATEWAY_ENABLED=1`. The API reads it as a
  configuration fact and starts nothing (`apps/api/src/exposure.ts:436`). Run
  `mend operator exposure`: fifteen item lines instead of fourteen. Between `edge-tls` and
  `reassessment` a line starts `·`, names `t3code-gateway` and `open`, and reads
  `the t3code gateway is enabled (MEND_T3_GATEWAY_ENABLED), on a port of its own; this process cannot observe who reaches that port, nor whether the gateway is listening there. …`
  (`apps/api/src/exposure.ts:359`). The last line counts `<k> of 15 items open`
  (`apps/cli/src/organization.ts:395`). The item does not refuse a public start
  (`blocksStart: false`, `apps/api/src/exposure.ts:159`), so it counts among the `do not`. Restart
  with `MEND_T3_GATEWAY_ENABLED=1` and `MEND_EXPOSURE_DECLARED=t3code-gateway`: the line starts `○`
  and reads `declared`. Restart without either: no `t3code-gateway` line, fourteen items.
- **Approvals, rename, archive, runtime mode, skills in the composer, find highlighting, drag
  order.** Through a t3code client: not driven yet. **Driving the t3code client**, below, drives
  pairing, launch, turns, the queue, settle and snooze, the terminal, files and the diff, the Files
  tab's previews, a pasted chat image, and revoking the client's device. Approvals and an agent's
  own output need a real provider login. End state when driven from t3code (from source): an
  approval answered in t3code reads as answered on the web; a rename shows as the session's label in
  Mend; an archived thread is still listed in Mend.
- **Revoke.** On the web, revoke `t3code · verify` in Settings → Devices. Wait more than five
  seconds (one confirmation of the device serves its requests for five seconds,
  `DEVICE_CONFIRMED_FOR_MS` in `apps/t3-gateway/src/auth.ts`). Run the authenticated session `curl`
  again: it reads `"authenticated":false`. Run the socket ticket `curl` again: status `401` with
  `"code":"auth_invalid"` and `"reason":"invalid_credential"`.
- **Proof.** Keep every `curl` with its status line and body, the `mend pair` transcript, the `stat`
  line, the `mend operator exposure` output of each restart, a screenshot of Settings → Devices
  listing `t3code · verify`, every `<t3>` output cut with `jq` to the fields the step reads (a whole
  `server.getConfig` answer fails the evidence scan; the skill's Drive section says why), and the
  gateway's stdout and stderr. Stop the gateway by its PID, restore the server variables, delete
  `<scratch>/t3`, remove the fake Claude login (`mend connect claude --remove`), and stop the
  threads' sessions.

## Driving the t3code client

`recipes/t3-client.mjs` drives a real t3code client: the hosted web build of the pinned tag, served
on this machine by `scripts/serve-t3-client.mjs` and driven in Chromium by `drive-web.mjs`, paired
with the gateway as a remote environment. Driven on 2026-10-24 on a local verify stack
(`local-outer.sh`, Mend at d27323a82), gateway started by hand from the same checkout, fake Claude
login (evidence `st-verify-1024-t3pv-41b9/t3-client/`). Every step below is an `ok ·` line of the
recipe's `steps.log`; `observed ·` lines record what was seen where the outcome is not fixed in
advance, and `rpc ·` lines the client's own calls, read from its WebSocket frames (the gateway logs
HTTP only). The previews, the pasted chat image and the revoke were driven on 2026-10-25 on a local
verify stack in Mend's default captured store, with no restart (Mend at `eee24ae1c`, served as
`6d7f63e9e`; `sessionStore: 'captured'` in the inner Mend's start line; evidence
`st-verify-1025-1537-raw1b-1e7c/t3-client/`, the whole recipe in `web-3/`, and `web-variant-3/`
without the snooze and settle). `net ·` lines are the asset requests the browser made, `curl ·`
lines the minted URLs fetched with `curl` (each token read from its frames into the registry, its
config on stdin), `raw ·` lines Mend's raw route read as the stack's account, and `window ·` lines
bracket the opens and seeks that must reach Mend's disk cache only.

Build the client once, outside this repository. The tag is `packages/t3-contracts/t3code.pin.json`'s
`tag` (`v0.1.2`, commit `044f07257c96`); use the pnpm version t3code's `packageManager` names
(`pnpm@12.14.0` at `v0.1.2`) and the Node its `engines` names (`26.12.1`):

```sh
git clone https://github.com/pingdotgg/t3code.git <t3code>
git -C <t3code> checkout "$(jq -r .tag packages/t3-contracts/t3code.pin.json)"
(cd <t3code> && pnpm install && VITE_HOSTED_APP_CHANNEL=latest pnpm --filter @t3tools/web build)
```

`VITE_HOSTED_APP_CHANNEL=latest` builds the hosted app (app.t3.codes): no local server, every
environment added by pairing. The build is `<t3code>/apps/web/dist` (its `build` script is
`vp build`). The 2026-10-24 run drove a dist built this way beforehand; these commands were not run
again that day.

Serve it and drive it, after the gateway answers (Preconditions above, with `MEND_T3_GATEWAY_PORT`
set to a free port):

```sh
node $skill/scripts/serve-t3-client.mjs --dist <t3code>/apps/web/dist --port <client port> \
  --gw http://127.0.0.1:<gateway port> &
node $skill/scripts/drive-web.mjs --web http://127.0.0.1:<client port> --out "$E/t3-client/web" \
  --private "$P" --recipe $skill/recipes/t3-client.mjs --timeout 60000
```

`serve-t3-client.mjs` refuses (exit 97) a gateway whose process was not started with
`MEND_T3_GATEWAY_MEND_URL` set to the run's tunnel, records itself in `$P/t3-client.json`, and ends
with the gateway; `drive-web.mjs` drives its page only while that record's process lives. Every path
answers `index.html`, so a reload of a thread's page loads it. The browser starts empty each run:
the client keeps its environments in IndexedDB, which `--state` does not carry, so the recipe pairs
every run and each run adds a `t3code · T3 Code Web` device in Mend. A full run took about 90
seconds before the previews, and about 3 minutes with them; the previews need `ffmpeg` on this
machine's `PATH`, and the run ends by revoking every `t3code · T3 Code Web` device.

- **Pair.** The root reads `No computer connected`. **Add pairing link** opens Settings →
  Connections; **Add environment**; the recipe types `http://<gateway>/pair#token=<code>` (a code it
  mints with `POST /api/me/devices/pairings`) into **Host**, which the client splits into host and
  pairing code. Typed into **Pairing code** instead, it stays there whole and **Add environment**
  answers `Enter a backend host.` Observed: the toast
  `Backend added · The environment is saved and will reconnect on app startup.`, and the row
  `Mend · http://127.0.0.1:<gateway port>/ · Connected`. The client shows a server version only when
  the server is behind it, and showed none; `subscribeServerConfig` gave it `serverVersion`
  `v0.1.2+mend.1` (the descriptor reads the same). Mend lists the device as `t3code · T3 Code Web`.
- **The project, and a thread in a new worktree.** The root opens a new thread in `verify-fixture`
  (`What should we build in verify-fixture?`); the **Mend** menu reads Workspace · **New worktree**,
  checked, from `main (remote)`. Submitting a message adds a sidebar row (`li[data-thread-item]`)
  and opens the thread. Mend has a `claude` session labelled with the message, on branch
  `mend/wt/<worktree id>`: the hosted client names no branch.
- **A turn, an interrupt, a held queue, Send now.** The opening message runs as a turn: the thread
  shows Claude's refusal of the fake login
  (`Failed to authenticate. API Error: 401 OAuth access token is invalid.`) and Mend records the
  turn `completed`. A second message, then two more while its turn runs, then **Stop generation**:
  Mend records the second turn `interrupted`, and the thread shows the region `2 queued messages`,
  each row with **Send now**. Enter while the composer's button reads **Submitting message** is
  dropped (the text stays, or joins the next message), so the recipe waits it out before each Enter.
  After a reload, once the environment reconnects (the button reads **Environment disconnected**
  until then), the composer offers **Resume thread**. **Send now** on the first queued message
  starts its turn, and the queue resumes behind it: both queued messages ran as turns in Mend
  (`completed`, then `completed`).
- **Send now while a turn runs.** The client offers **Send now** only while it sees no run, so the
  recipe opens the thread in a second tab and clicks **Send now** in both tabs in the same instant
  (DOM clicks on buttons resolved first; Playwright's own click waits long enough for the second tab
  to see the turn start). The second is refused: `orchestration.dispatchCommand` fails with
  `A queued user message can only be sent now while the thread is stopped.` The client shows no
  toast for it; the refusal is in the frames only.
- **Snooze, then settle.** On the row, **Snooze thread** → **In 1 hour**: the thread leaves the
  sidebar and the page moves on to another thread; the shell's thread carries `snoozedUntil` and
  `snoozedAt`. On the thread again (its URL), **Thread actions** → **Settle thread**: `settledAt` is
  set and `snoozedUntil` and `snoozedAt` read `null`: the settle ended the snooze.
- **The terminal.** **Toggle terminal drawer** opens Mend's shell in the worktree
  (`root@<workspace>:/workspace/repo#`; the terminal draws on a canvas, so its text is read from the
  `terminal.attach` output frames). The recipe types into `textarea.t3-ghostty-input` a `printf`
  into `verify-terminal.txt`, then `exit`: the gateway reports the terminal `exited`, and the client
  closes it (`terminal.close`). After a reload no terminal of the thread runs. The web client never
  sends `restartIfNotRunning` (in `v0.1.2` only t3code's mobile app does), and sends `resume: true`
  only when it resubscribes after a dropped socket, so the gateway's "a stopped terminal stays
  stopped on `resume`" is not reached from it. Over RPC with `<t3>`: `terminal.open` a new terminal
  id, `terminal.write` `exit\n`, then `terminal.attach` with
  `"restartIfNotRunning":true,"resume":true` answers the snapshot `exited`; the same attach without
  `resume` answers `running` (a new shell). `terminal.close` it after.
- **Files and the diff.** The right panel's **Files** lists `README.md` and the terminal's
  `verify-terminal.txt`; `README.md` opens with `# Verify fixture`, under the line
  `Read-only connection. Unsaved edits are kept until write access returns.` **Add panel surface** →
  **Diff**: `Changes` against `main`, `1 additions, 0 deletions`, `verify-terminal.txt +1`.
- **Captured previews.** Mend's default captured store, no restart. The Files panel lists a file
  once a capture holding it is registered, so the recipe refreshes until it does: the terminal's
  file and the fixtures were listed 2 to 4 s after the wait began, the 300 MiB `big.mp4` 17 s, the 2
  GiB `huge.mp4` 34 to 39 s. A file's first mint prepares its bytes on Mend, bounded at about ten
  seconds; past the bound the client shows it unavailable and the recipe reopens it (Retry video, or
  a reload). Every first mint observed took 43 to 565 ms, so the unavailable-then-reopen path was
  not reached. Each Mend API process keeps its own cache, emptied when it restarts.
- **A process log of the inner Mend.** Beside the recipe, a watcher inside `mend-mend-1` (run with
  `docker exec` through a sibling `mend run`) logs every pid the namespace allocates, each new
  process's argv with paths redacted, and every 5 s the entries of `/var/lib/mend/store/_cache/raw/`
  with their byte totals (`procs.jsonl`). `windows.mjs` reads it against the recipe's `window ·`
  lines (`windows-3.jsonl`, `windows-summary.txt`). A raw preparation shows as
  `git --literal-pathspecs ls-tree` and `git cat-file blob <oid>`; a capture restore as `git fetch`,
  `index-pack` or `pack-objects`. Mend's own polling also runs inside the container every few
  seconds (`docker inspect`, `git diff --numstat`, and a file read's
  `git cat-file blob <rev>:<path>`), so a window is read by these names, not by a zero count.
- **Image and SVG.** **Files** → `preview` → `pixel.png`: the `img` decodes at 64 × 64, from
  `GET /api/assets/<token>/pixel.png` `200` `image/png`, `cache-control: private, no-store`.
  `logo.svg` decodes at 96 × 96, served `image/svg+xml` with
  `content-security-policy: default-src 'none'; style-src 'unsafe-inline'; sandbox`.
- **The fixtures, pasted into the terminal.** The recipe makes a PNG (64 × 64), an SVG, an SVG with
  CRLF line ends and the `preview/.gitattributes` that normalizes it, a one-page PDF, a 10-second
  VP9 MP4 (Playwright's Chromium decodes no H.264), `site/index.html` with a relative
  `site/style.css`, a `secret.css` beside `site/`, 4 KiB of binary and `version.txt`, then pastes
  one script (820 KB of base64) into Mend's shell behind
  `stty -echo; cat > /tmp/preview-fixtures.sh`, 16 KiB a paste event: it took about 5 s. The script
  links `site/escape.css` to `../secret.css` and prints each file's `sha256sum`, which match the
  recipe's. Later scripts, pasted the same way, write version two, the gitignored file, `big.mp4`
  and `huge.mp4` in the workspace.
- **Raw bytes, before the eol filter.** `crlf.svg` has CRLF line ends and `preview/.gitattributes`
  reads `crlf.svg text eol=lf`; in the worktree `git hash-object` gives `5fc0f40080ca` with the
  filter and `b54d6a0b436a` with `--no-filters`. It previews at 96 × 96, and `curl` on its minted
  URL answers `200`, 140 bytes, sha256 `595ca701277d`: the worktree's CRLF bytes, not the
  LF-normalized blob.
- **PDF.** `doc.pdf` previews as an `embed` of type `application/pdf` on a minted URL. Playwright's
  headless Chromium has no PDF viewer (`navigator.pdfViewerEnabled` `false`), so the embed fetches
  nothing; `curl` on the minted URL answers `200` `application/pdf`, the file byte for byte. A
  rendered PDF in the panel is not observed.
- **Video.** `clip.mp4` loads its metadata and plays (`videoWidth` 640, no media error). Every
  request carried a Range and was answered `206` `video/mp4`: `bytes=0-` (`bytes 0-593693/593694`,
  then aborted by Chromium once it had the metadata), and the seek to 9.2 s `bytes=589824-` (the
  bytes past it). On the minted URL `Range: bytes=0-99` answers `206` `bytes 0-99/593694`, and
  `Range: bytes=593694-` answers `416` `content-range: bytes */593694`. `Range: bytes=0-9` on
  `pixel.png`'s URL answers the whole file, `200`: ranges are for audio and video only.
- **HTML and its directory.** `site/index.html` previews in a frame sandboxed
  `allow-scripts allow-forms allow-popups allow-downloads`, served `text/html; charset=utf-8` with
  the same `sandbox …` CSP; the frame fetches `/api/assets/<token>/style.css` (`200` `text/css`) and
  `#styled` computes `rgb(1, 2, 3)`. With the page's token, `<token>/../secret.css` (sent as is),
  `<token>/%2e%2e/secret.css`, `<token>/..%2fsecret.css` and `<token>/escape.css` (the symlink)
  answer `404` `Not Found`; `<token>/style.css` answers `200`. `pixel.png`'s token with `logo.svg`
  in place of its file name answers `404`.
- **Captured and checkpoint reads (via api).** Mend's raw route answers `preview/pixel.png` with
  `x-mend-capture-id` and `x-mend-observation` `observed at capture 7 · seq 6 · partial`, and
  `preview/version.txt` with version one. The recipe marks a checkpoint (`POST` checkpoints,
  `user-mark`, ordinal 6); `at=<checkpoint>` answers version one from capture 8. After the shell
  writes version two, the current read answers version two from capture 9, `at=<checkpoint>` still
  version one from capture 8, and `at=` checkpoint 0 (before the fixtures) answers `404`.
- **Gitignored.** `preview/ignored.png`, a copy of `pixel.png` listed in `.gitignore`
  (`git check-ignore -v` names the rule), is not listed in the Files panel, and the raw route
  answers `404`.
- **A 300 MiB video, from the cache.** `big.mp4` is the clip's chunks spread through 300 MiB of
  random bytes (315,166,494 bytes; it plays as the clip does). Its first mint took 426 ms (565 ms in
  `web-variant-3/`), and the process log shows one `git cat-file blob <oid>` for it; the cache grew
  by 315 MB. Three seeks then answered `206` (`bytes=1310720-`), and a reload reopened it with two
  new mints of 11 and 18 ms and `206` reads. In both windows the process log shows no raw
  preparation and no restore git, only Mend's polling.
- **Over the 2 GiB cap.** `huge.mp4` (the clip and a 2 GiB sparse `free` box, 2,148,077,358 bytes)
  reads `Video unavailable`, and again after **Retry video**: each mint fails
  (`AssetWorkspaceAssetNotFoundError`), and the raw route answers `413`.
- **The cache directory.** While Mend runs, `_cache/raw/` holds one process directory
  (`<boot>-<host>-<id>`) and its `<id>.sock` beacon, in every one of 197 samples. Its largest was
  946,102,252 bytes (three runs' `big.mp4` and the small fixtures, one file per distinct blob),
  under the 8 GiB cap; eviction was not reached (`cache-summary.txt`, `logs-mend-grep.stdout`).
- **Binary.** `data.bin` reads `The file is binary and cannot be displayed as text.`; no asset URL
  is fetched. `projects.readFile` of `pixel.png`, `clip.mp4` and `data.bin` fails (`binary_file`),
  and the client previews the media files anyway.
- **A pasted chat image.** A PNG pasted into the composer (a `paste` event carrying the file) and
  sent shows in the message from `GET /api/assets/<token>/pasted.png` `200` `image/png`,
  `private, no-store`, and again after a reload.
- **Revoke.** In Mend's web (signed in as the stack's account), Settings → Devices lists the
  `t3code · T3 Code Web` devices; every minted URL answers `200`. After **Revoke** → **Confirm
  revoke** on each, they already answered `404` 49 to 124 ms later (observed), and 6 s later all six
  (`pasted.png`, `pixel.png`, `logo.svg`, `doc.pdf`, `clip.mp4`, `index.html`) answer `404`,
  `private, no-store`.
- **No path or token in the logs.** The gateway's log (1,593 lines) and the inner Mend's (142,875
  lines, the whole run) hold no `ast_`, no `/api/assets/`, no `/raw`, no `preview/` and none of the
  fixtures' file names (`logs-gateway-grep.txt`, `logs-mend-grep.stdout`). Mend logged no
  `raw cache` or `capture reads` line. A store path does reach the client: every refused
  `projects.readFile` (`t3.json`, and each binary or media file the client tries as text) names the
  worktree's or repository's directory under `/var/lib/mend/store/`, in the client's frames only.
- **What the client calls that the gateway refuses.** On every connect:
  `server.discoverSourceControl`
  (`Mend's t3code gateway does not offer server.discoverSourceControl.`) and `projects.readFile` of
  `t3.json` (the fixture has none). None shows a toast. Since 1a, `assets.createUrl` for the
  project's favicon succeeds with `/api/assets/project-favicon-missing`.
- **A thread interrupted with messages queued reads Working.** After **Stop generation** with
  messages queued, the live page keeps `Working for <n>s` and **Submitting message** while Mend
  records the turn `interrupted`, and the sidebar row reads `Working`, on later loads too, until a
  queued message is sent. The gateway's shell row reads `"status":"queued"`,
  `"latestRunCompletedAt":null`: its latest run is the held queued one
  (`apps/t3-gateway/src/shell.ts`, `runs.at(-1)`), where t3code's own server takes the latest run
  that is not held (`latestUnheldRun`, `packages/shared/src/orchestrationV2ThreadError.ts`, at both
  the previous pin and `v0.1.2`).
- **Not driven:** a completed turn under a snooze, and the automatic settle of empty old threads (it
  needs a thread older than t3code's default days).
- **Screenshots.** Claude's logo is one long SVG path, which `drive-web.mjs` takes for a QR code, so
  every view that shows it (each thread) keeps its ARIA snapshot only (`<name>.png.withheld`). The
  empty root and Settings → Connections keep their screenshots. Before the image, SVG, binary and
  chat image captures the recipe removes exactly the client's hidden file-icon sprite and Claude's
  logos (`svg[viewBox="0 0 256 257"]`), and says how many: those screenshots are kept. A view with a
  `video`, an `embed` or an `iframe` (the video, PDF and HTML previews) is withheld whole, and
  Mend's Settings → Devices was withheld as a credential field; their ARIA snapshots stay.
- **Flakes seen on 2026-10-24 and 2026-10-25.** On 2026-10-24, of eight full runs with the previews,
  six failed before them: three times `settledAt` did not arrive within 15 s of **Settle thread**
  (the thread still read `Snoozed, 59m left`), three times the opening message was refused with
  `Select a base branch before sending in New worktree mode.` while the combobox read
  `From main (remote)`. On 2026-10-25 the settle failed the same way in the first two of three full
  runs; the third passed whole (`web-3/`). A copy of the recipe without the snooze and settle steps,
  waiting 3 s before the opening message, with the preview steps unchanged, passed
  (`web-variant-3/`).

## Gotchas

- The state file holds every paired person's Mend device token in clear. Keep it in scratch, delete
  it in cleanup, and revoke the `t3code · …` device so the token stops acting. On a packaged server
  it lives in the `mend_mend-t3-gateway` volume, which `--no-t3-gateway` keeps and `mend uninstall`
  removes (`apps/cli/src/uninstall.ts:337`).
- `MEND_T3_GATEWAY_HOST` other than loopback is an exposure (ADR 0004). A verify run keeps the
  default. The gateway needs its own origin: t3code forces a remote environment's base path to `/`.
- `mend server setup --t3-gateway` refuses a Mend image without the `dev.sealant.mend.t3-gateway`
  label (`Mend <version> has no t3code gateway …`, `apps/cli/src/server-setup.ts:2064`), a gateway
  port already in use on the machine (`apps/cli/src/server-setup.ts:2534`), Mend's own `--port` or
  `--ssh-port`, and 80 or 443 with an edge. In the image the gateway listens on 3120 inside the
  container; only the host's published port moves with `--t3-gateway-port`.
- `MEND_T3_GATEWAY_ENABLED` (`1` or `true`) both lists the exposure item and, in the server image,
  makes the supervisor start the gateway (`scripts/bundle-supervisor.mjs:168`). The exposure item
  says the gateway is enabled, never that it listens: `mend server status` is what reports whether
  it answered.
- Mend allows ten failed pairing claims a minute per client address; a burst answers `429` with
  `retry-after` and `"error":"rate_limited"`, and the code is not spent. Several wrong-code steps in
  one minute can trip it.
- When Mend does not say within two seconds whether the bearer's device is still paired, the ticket
  and the snapshot routes answer `503` with `retry-after: 5` and `"error":"temporarily_unavailable"`
  (`apps/t3-gateway/src/http.ts`); a slow tunnel can surface this mid-recipe.
- Only protocol-mode `claude` and `codex` sessions are threads. A run with only PTY sessions sees
  `projects` and an empty `threads`.
- Refused with t3code's typed errors (`apps/t3-gateway/src/launch.ts`,
  `apps/t3-gateway/src/commands.ts`, the docs page): a thread in the project's root, runtime modes
  other than `full-access` and `approval-required`, a `thread.metadata.update` naming a branch,
  worktree or pull request, steering mid-turn and holding a message for later, and every other
  command (`OrchestrationV2DispatchCommandError`). Pull request views, git operations other than the
  panel's Push and Create PR, switching a thread to another provider
  (`Mend keeps a thread on the agent it started with and cannot hand it to another provider. Start a new thread.`),
  plan mode, rollback and forks, other providers, and provider or settings changes other than model
  preferences and project actions have no counterpart in Mend.
- `hasWorkingTreeChanges` means unlanded work, not a dirty index: Mend has no read of HEAD or the
  index. It reads `true` while the change has work its last landing does not cover, and `false` once
  `mend land` (or the panel's Push) has landed it. A binary file, or one past 1 MiB, answers
  `VcsUnsupportedOperationError` for whole contents. Mend lists at most 20,000 files.
- A model, effort or runtime-mode switch applies from the agent's next start; until then the thread
  says `From your next message after the agent stops: <choice> · it runs … until then`
  (`apps/t3-gateway/src/model-options.ts`). Archive is the person's own view in the gateway's state
  file: Mend has no archive, and queued messages are held, not cancelled.
- The git panel's Push and Create PR are landings: only the change's owner lands
  (`only the change's owner lands it`), the push goes to `mend/<name>` on origin and never moves the
  thread's branch, and a pull request needs a GitHub origin and `mend connect github`, as in
  [Land a change](./land-change.md). Commit alone answers
  `Mend commits a thread's work only when it lands it, and never on the thread's branch. …`, and a
  git action at the project's root `Mend lands a thread's change. The project's root has none.`
- The setup card runs only a project action the person saved (t3code's action editor, or its "From
  t3.json" import): a `t3.json` the person has not saved is skipped, with a reason naming the file.
  Mend itself runs no setup when it makes a worktree.
- ADR 0012 names `mend t3 pair`, which prints a t3code-shaped `https://<gateway>/pair#token=<code>`
  and a QR. The CLI has no such command (`apps/cli/src/help.ts` has no `t3`); use `mend pair` or the
  web's devices page for the code. Product gap.

### Scratch projects and projects by name

Observed on **2026-10-30**, real hosted `v0.1.2` web client, Mend at `15fc327cd8` served as
`67c78240327d` with the same tree, gateway from that checkout, pinned Sealant releases and fake
Claude login. Evidence: `/var/tmp/t3s1-scratch-verify-evidence.azP1j5/`, client captures under
`t3-client/`, Mend answers under `api/`, and bare-repository reads under `git/`.

The focused recipe has two fresh-browser passes. Start from a fresh verify stack, with the account
handover and fake Claude login described above. Keep the gateway state and served repository outside
`$P`. Serve the existing hosted client build as above, then run:

```sh
MEND_VERIFY_T3_SCRATCH=owner node $skill/scripts/drive-web.mjs \
  --web http://127.0.0.1:<client port> --out "$E/t3-client/scratch-owner" \
  --private "$P" --recipe $skill/recipes/t3-client.mjs --timeout 60000
MEND_VERIFY_T3_SCRATCH=member MEND_VERIFY_T3_ACCOUNT=scratch-member.json \
  node $skill/scripts/drive-web.mjs \
  --web http://127.0.0.1:<client port> --out "$E/t3-client/scratch-member" \
  --private "$P" --recipe $skill/recipes/t3-client.mjs --timeout 60000
```

The owner pass creates the second account through an organization invitation and email sign-up, then
keeps its credentials in `$P/scratch-member.json` for the member pass. The browser starts empty on
each pass and pairs through Add pairing link → Add environment. `$P/scratch-projects.json` holds the
first person's project ids for the member's direct-read checks. Neither file is evidence.

| Drive                                                                                                                                                             | Observed end state on 2026-10-30                                                                                                                                                     | Evidence from this run                                                                                                                                                                              |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Open the command palette after pairing. Open `New thread in...` from its unfiltered root.                                                                         | `New project` is offered; the project picker offers `No project`.                                                                                                                    | `t3-client/drive-1/scratch-02-palette.aria.yml`, `t3-client/drive-4/scratch-06-no-project-choice.aria.yml`                                                                                          |
| Choose New project, enter `My Notes`, Create.                                                                                                                     | Mend lists private `my-notes`, default branch `main`, `originUrl: null`.                                                                                                             | `t3-client/drive-1/scratch-05-created.aria.yml`, `api/projects.json`                                                                                                                                |
| Read its bare repository through this run's session Docker.                                                                                                       | HEAD is `refs/heads/main`; one commit, `Initial commit`; README is `# my-notes`; author and committer are `Verifier <verifier@verify-stack.invalid>`; no remotes.                    | `git/my-notes.stdout`, `api/git-author.json`                                                                                                                                                        |
| Create `My Notes` again. Open the sidebar's Filter threads by project.                                                                                            | Both `my-notes` and `my-notes-2` appear. Both still exist in Mend's listing.                                                                                                         | `t3-client/drive-4/scratch-08-sidebar-projects.aria.yml`, `api/projects.json`                                                                                                                       |
| Submit a message in the new project's draft.                                                                                                                      | A client thread, Mend session and worktree exist; `baseRef: main`, base SHA equals the project's main.                                                                               | `t3-client/drive-4/scratch-11-named-thread.aria.yml`, `api/my-notes-2-detail.json`, `api/my-notes-2-branches.json`                                                                                  |
| Choose New thread without a project, then use it again. Submit a message in each draft.                                                                           | `No project` uses private `scratch-verifier`; both sessions share that project and use different worktrees based on `main`. The picker omits the underlying `scratch-verifier` name. | `t3-client/drive-6/scratch-1-thread.aria.yml`, `t3-client/drive-6/scratch-2-thread.aria.yml`, `t3-client/drive-6/scratch-picker-excludes-project-name.aria.yml`, `api/scratch-verifier-detail.json` |
| Pair a fresh client as a second member in the same organization. List projects, directly read the first person's new and scratch projects, and choose No project. | The list and sidebar omit the first person's private projects; their detail routes answer 404. The second member gets private `scratch-second-verifier`, retained after reload.      | `t3-client/second-account/steps.log`, `t3-client/second-account/second-sidebar-private-projects-absent.aria.yml`, `t3-client/second-account/second-no-project.aria.yml`                             |
| Create a project named `../../var/tmp/verify-no-open`.                                                                                                            | Its name is `var-tmp-verify-no-open`; its repository is `<store>/<project id>/repo.git`, with a new README commit and no remotes.                                                    | `t3-client/drive-6/path-name-before.aria.yml`, `t3-client/drive-6/path-name-after.aria.yml`, `api/var-tmp-verify-no-open-detail.json`, `git/var-tmp-verify-no-open.stdout`                          |

Read the initial commit through this run's own session, after taking `<store path>` from its API
answer. The same command was driven for each created repository:

```sh
$skill/scripts/capture.sh "$E/git" <project name> -- \
  mend run --project mend --worktree "$wt" -- docker exec mend-mend-1 sh -c \
  'git --git-dir=<store path> symbolic-ref HEAD &&
   git --git-dir=<store path> rev-list --count main &&
   git --git-dir=<store path> log --format=fuller &&
   git --git-dir=<store path> show main:README.md &&
   git --git-dir=<store path> remote -v'
```

In this single-environment client, the scratch thread rows read `No project` and show their worktree
branches (`t3-client/drive-6/scratch-final-sidebar.aria.yml`). The pinned client's machine label is
conditional on project groups spanning environments and the thread having no branch
(`t3code/apps/web/src/components/Sidebar.tsx`, `scratchMachineLabelFor`, and
`components/sidebar/SidebarThreadRow.tsx`, `showsScratchMachine`). The scratch drafts and thread
breadcrumbs read `No project`.

### Worktree and project removal

Observed on **2026-10-30**, hosted `v0.1.2` client from `/var/tmp/t3s1/t3code/apps/web/dist`, built
with `VITE_HOSTED_APP_CHANNEL=latest`. Mend and the gateway used `f80019659802`, served by the local
outer as `dff867c8a21b` with the same tree. The stack used pinned Sealant releases and fake Claude
logins. Evidence: `/var/tmp/t3s1-removal-verify.ouXa5Z/evidence/`.

`MEND_VERIFY_T3_REMOVAL` selects a focused pass after the recipe pairs the real client. Each pass
starts with an empty browser. Use `MEND_VERIFY_T3_ACCOUNT=removal-member.json` for the second
account, whose credentials stay in `$P`. Keep the served repositories and gateway state outside
`$P`. Keep the gateway's PID and stop it and the client server during Cleanup.

Prepare these disposable fixtures through Mend's API and the client's controls. Here `api` means the
recipe's authenticated helper, acting as the named account. Register each invitation, password and
minted token before saving evidence, as `scratchProjects` does.

1. Use `verify-fixture`, the stack's local bare repository with an HTTP origin. Make it shared with
   `PUT /api/projects/:id/visibility`, `{"visibility":"shared"}`. Invite a member with
   `POST /api/organization/invitations`, `{"role":"member"}`, then sign up `Removal Teammate`
   through `/api/auth/sign-up/email` with the invitation header. Keep its account in
   `$P/removal-member.json`. Connect only the skill's `FAKES.claude` to each account.
2. In T3 Code, command palette → New project → `removal-no-origin` → Create. Mend lists
   `originUrl: null`. Set its verify workspace image through `PUT /api/projects/:id/workspace-image`
   with
   `{"workspaceImage":{"mode":"custom","baseImage":"node:26-bookworm","packages":[],"setupCommands":[],"services":{"docker":false}}}`,
   the same configuration `stack.mjs project-image` gives adopted fixtures.
3. In that project's draft, submit a message. After the fake login is refused, open Toggle terminal
   drawer, wait for the terminal to run, and type `printf 'keep this work\n' > discard-proof.txt`.
   Wait for `GET /api/worktrees/:id/contents?path=discard-proof.txt` to return `file.contents` equal
   to `keep this work\n`, then exit the shell. A protocol session created in that worktree with
   `POST /api/worktrees/:id/sessions`,
   `{"harness":"claude","mode":"protocol","label":"removal-no-origin-refusal"}`, and launched
   through `POST /api/sessions/:id/launch`, `{"mode":"protocol","prompt":"Check removal refusal"}`,
   supplies the sole client thread for the focused deletion pass.
4. For live sessions, create a `run` session with `POST /api/projects/:id/sessions`,
   `{"harness":"run","label":"removal-live-owner","name":"removal-live","base":null}`. Add another
   member-owned `run` session through `/api/worktrees/:id/sessions`. Launch both with
   `{"argv":["sleep","86400"]}`. Read DELETE's 409 before stopping either. For the client pass, use
   a separate worktree `removal-live-isolated`, one live `run` session and one launched Claude
   protocol thread labelled `removal-live-isolated`. T3 Code offers worktree deletion only for its
   last linked thread.
5. For ownership, create worktree `removal-owner-isolated` with a first `run` session as Verifier.
   As Removal Teammate, add and launch its sole Claude protocol thread, labelled
   `removal-owner-isolated`. The first session records Verifier as the change owner. Run the `owner`
   pass as the member, then DELETE the retained worktree as Verifier.
6. As the member, create a separate `run` session in worktree `removal-teammate-change`. Launch
   `{"argv":["sh","-c","printf 'teammate work\\n' > teammate-proof.txt"]}` and let it complete. Stop
   the other live sessions and wait for their captures to finish. Read the file and the project's
   DELETE answer again. Run `project-blocked` once while the live sessions exist and again with only
   this saved change. After the member explicitly removes their worktree with
   `DELETE /api/worktrees/:id?force=true`, run `project-remove` as Verifier.

Run each prepared client pass with the same driver:

```sh
MEND_VERIFY_T3_REMOVAL=no-origin \
MEND_VERIFY_T3_REMOVAL_THREAD=removal-no-origin-refusal \
  node $skill/scripts/drive-web.mjs --web http://127.0.0.1:<client port> \
  --out "$E/t3-client/no-origin" --private "$P" \
  --recipe $skill/recipes/t3-client.mjs --timeout 60000
```

For `clean`, start on the fixture's draft; the recipe submits `removal-clean` itself. For `owner`
and `live`, set `MEND_VERIFY_T3_REMOVAL_THREAD` to the corresponding isolated thread above. For
`project-blocked` and `project-remove`, `MEND_VERIFY_T3_REMOVAL_PROJECT` defaults to
`verify-fixture`. The project settings entry is reached by right-clicking its option in Filter
threads by project.

After the no-origin client refusal, drive Mend's explicit CLI force through `steps.mjs`:

```json
[
  {
    "name": "no-origin-force",
    "run": [
      "mend",
      "worktrees",
      "rm",
      "<worktree name>",
      "--project",
      "removal-no-origin",
      "--force"
    ]
  },
  {
    "name": "no-origin-list-after-force",
    "run": ["mend", "worktrees", "--project", "removal-no-origin", "--json"]
  }
]
```

For the race, `MEND_VERIFY_T3_REMOVAL=race MEND_VERIFY_T3_REMOVAL_PROJECT=removal-no-origin` creates
a clean worktree through the API, starts DELETE, yields once, and starts a session in that worktree.
Retain both answers. This run's immediate attempt returned `409 RemovalInProgress` after 11 ms; its
DELETE returned 200. An earlier attempt delayed by 20 ms reached an already removed worktree and
returned 404. A later run records the typed refusal only when it observes it.

Trace outgoing requests by starting the gateway with a Node preload that subscribes to
`node:diagnostics_channel` channel `undici:request:create`. For DELETE only, append
`{at, method: request.method, path: request.path}` as JSON lines. Record no headers or bodies. The
client's `vcs.removeWorktree` and `projects.mutate` payloads carry `force: true`; the trace must
show that it never reaches Mend. Keep the trace outside `$P` and scan it with all evidence.

| Drive                                                                                                        | Observed end state on 2026-10-30                                                                                                                     | Evidence relative to the run directory                                                                                                                    |
| ------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Delete clean thread → Confirm → Delete the worktree too? → Confirm. Read Mend's worktrees.                   | Worktree absent 3,191 ms after confirmation; thread absent from client.                                                                              | `t3-client/clean-3/steps.log`, `clean-worktree-confirm.png`, `clean-removed.png` in that directory                                                        |
| Delete the no-origin thread with its worktree. Read its file again.                                          | Client includes the required sentence; RPC message matches it byte-for-byte. Worktree and `discard-proof.txt` remain, containing `keep this work\n`. | `t3-client/no-origin-final/no-origin-refused.png`, `steps.log`; `api/no-origin-after-delete-refusal.json`                                                 |
| Run Mend CLI worktree removal with `--force`, then list.                                                     | CLI exit 0; the no-origin worktree is absent from the listing.                                                                                       | `cli/no-origin-force.stdout`, `cli/no-origin-list-after-force.stdout`                                                                                     |
| Delete a worktree with two live sessions through the API; delete the isolated live worktree through T3 Code. | API 409 lists both people and session IDs plus Saving. Client names the live-session and saving blockers and keeps the worktree.                     | `api/live-worktree-delete.json`; `t3-client/live-final/live-refused.aria.yml`, `steps.log`                                                                |
| Remove Verifier's worktree as the member through API and T3 Code, then as Verifier.                          | API 403 `RemovalForbidden` names Verifier; client says only Verifier can remove it. Verifier's DELETE returns 200.                                   | `api/member-worktree-delete.json`, `api/owner-can-remove.json`; `t3-client/owner-final/owner-refused.png`, `steps.log`                                    |
| Remove shared project with live sessions, then with only a teammate's saved change.                          | Client and API name worktrees and people. With live sessions gone, 409 still names Removal Teammate's unlanded change.                               | `t3-client/project-live/project-live-refused.aria.yml`, `t3-client/project-change/project-live-refused.aria.yml`; `api/project-only-teammate-change.json` |
| Member removes their change; owner removes project in T3 Code; reload and open project picker.               | Mend detail returns 404. Client picker omits the project before and after reload.                                                                    | `t3-client/project-success/project-absent-after-reload.aria.yml`, `steps.log`; `api/teammate-explicit-force-remove.json`                                  |
| Start a session while removal holds its fence.                                                               | Typed HTTP 409 `RemovalInProgress`; removal returns 200.                                                                                             | `api/race2-session-start.json`, `api/race2-removal.json`                                                                                                  |
| Inspect gateway's outgoing DELETE requests for the client paths.                                             | Session, worktree and project DELETE paths have no query and no force.                                                                               | `gateway-delete.jsonl`                                                                                                                                    |

### Restorable project removal

Observed on **2026-10-30**, hosted `v0.1.2` client from `/var/tmp/t3s1/t3code/apps/web/dist`, built
with `VITE_HOSTED_APP_CHANNEL=latest`. Mend tree `c4769d026780` was served by the local outer as
`9303e81eee70`; the gateway used that checkout. The stack used pinned Sealant releases and the
skill's fake Claude login. Evidence: `/var/tmp/t3s1-retention-verify.3CxTpp/evidence/`.

Prepare a shared project as the organization owner. In this run, `verify-fixture` held the stack
check and three completed `mend run` sessions. `retention-one` wrote `RETENTION.md`; landing it with
`mend land retention-one --project verify-fixture --no-pr` pushed `f4ba646` to this run's local
origin. The disposable Git fixture was configured to serve receive-pack as well as upload-pack. Save
the project's API detail with `?deadEnds=include`, its settings, session record, and its
authoritative store directory's file list and SHA-256 checksums before removing it. Use the API's
`storePath` parent, not `_cache/runner/<id>`.

1. Drive `MEND_VERIFY_T3_REMOVAL=project-remove` as above. Keep its confirmation and Mend's 404
   detail answer. Drive `MEND_VERIFY_T3_RETENTION=absent` in a fresh client to capture the picker.
   Keep another disposable listed project in the environment.
2. Read Mend's Projects page and expand Removed projects. Run `mend projects --json`,
   `mend projects removed --json` and `mend doctor` through `steps.mjs`. Read
   `GET /api/removed-projects/disk` and checksum the same store directory again.
3. Against the removed id, POST a session to `/api/projects/:id/sessions`, POST a preset resource to
   `/api/projects/:id/resources?timeZone=Etc%2FUTC`, and DELETE one retained session at
   `/api/sessions/:id`, as the owner and as a member of another organization. Keep each status and
   body.
4. In Mend's Projects → Removed projects, scope an `article` by its project heading and click
   Restore. Reload Projects. Compare detail, sessions and settings with the saved answers; compare
   `updatedAt` separately from settings. Read the retained session record again. Drive
   `MEND_VERIFY_T3_RETENTION=restored` to capture the client picker.
5. Remove A again, create a new project with A's name through `/api/projects/new`, and POST
   `/api/removed-projects/:id/restore` first with `{}`, then with `{"name":"<new name>"}`.
6. Invite a member through the organization invitation and email sign-up routes. Register the
   invitation, password and returned token before saving evidence. As the member, attempt restore
   and purge of the removed shared project. Create a separate private project as that member, remove
   it, restore it, remove it again and request its purge.
7. Remove the renamed shared project. Through `steps.mjs`, run `mend projects purge <id>` with no
   confirmation, with `--confirm wrong-name`, and with `--confirm <exact name>`. Repeat the exact
   confirmation after any reported upload expiry, then repeat once more. Read the removed list,
   store directory, project/session rows and `/api/organization/audit?limit=100`.
8. Drive `MEND_VERIFY_T3_RETENTION=scratch` to remove the person's No project from the client's
   project settings and request No project again. Drive `scratch-restore` with
   `MEND_VERIFY_T3_RETENTION_PROJECT=scratch-verifier`. It supplies a new name because the new
   scratch reused the old name. The old project is restored through Mend's API, then read in the
   client's picker.

Each client pass uses the existing `drive-web.mjs` command with `recipes/t3-client.mjs`, an empty
browser and this run's private account. The focused retention modes pair the real client first. For
a different project, set `MEND_VERIFY_T3_RETENTION_PROJECT`. Stop the gateway and client server by
their recorded PIDs after the client evidence is saved.

| Drive                                                                          | Observed end state on 2026-10-30                                                                                                                                                                                                                                                                                                                                                                                                                             | Evidence relative to this run                                                                                                                                         |
| ------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Remove the shared project in T3 Code; read all three clients.                  | Mend detail answers 404; T3's fresh picker and web/CLI listed-project views omit it. Removed-project views retain it.                                                                                                                                                                                                                                                                                                                                        | `t3/remove/steps.log`, `t3/absent-fresh/retention-absent-picker.png`, `web/removed/projects-removed.png`, `cli/removed-projects.stdout`, `cli/removed-removed.stdout` |
| Compare the authoritative directory before and after removal.                  | All eight files and their SHA-256 checksums are identical; directory remains.                                                                                                                                                                                                                                                                                                                                                                                | `disk/before2-store.stdout`, `disk/removed2-store.stdout`                                                                                                             |
| Read retained disk usage.                                                      | Disk API reports 104,475 bytes; doctor reports 102.0 kB kept indefinitely. The removed row and removed-list JSON contain no per-project size.                                                                                                                                                                                                                                                                                                                | `api/removed/steps.log`, `cli/removed-doctor.stdout`, `web/removed/projects-removed.aria.yml`, `cli/removed-removed.stdout`                                           |
| Attempt session creation, a resource add and session DELETE while removed.     | Each returns 409 `RemovalInProgress` with `This project was removed. Restore it from Removed projects to work in it.` A person who cannot see the project gets 404 NotFound. On 2026-10-30, before the restore-words fix, all three returned 404 NotFound; the 409 is route-tested (`project-access.test.ts`), not yet re-driven live.                                                                                                                       | `api/removed-all/steps.log`                                                                                                                                           |
| Restore in Mend's web; compare retained data.                                  | Project is listed again. Sessions, worktrees, annotations, capabilities and settings match; only project updatedAt changes. Zero sessions live. T3 lists it again.                                                                                                                                                                                                                                                                                           | `web/restore2/restored.aria.yml`, `api/restored/steps.log`, `web/restore-current/current.aria.yml`, `t3/restored/steps.log`                                           |
| Reuse the name and restore with a new name.                                    | Same-name restore returns 409 ProjectNameConflict; explicit new-name restore returns 200.                                                                                                                                                                                                                                                                                                                                                                    | `api/collision/steps.log`                                                                                                                                             |
| Attempt shared retention actions as a member; restore their private project.   | Shared restore/purge return 403 ProjectRetentionForbidden. Private creator restore and the purge retried after upload expiry return 200.                                                                                                                                                                                                                                                                                                                     | `api/removed-all/steps.log`                                                                                                                                           |
| Confirm purge through the CLI.                                                 | Missing and wrong confirmation are refused. Exact confirmation reports the outstanding upload expiry; an immediate repeat gives the same expiry.                                                                                                                                                                                                                                                                                                             | `cli/purge-missing-confirm.stderr`, `cli/purge-wrong-confirm.stderr`, `cli/purge-confirmed.stderr`, `cli/purge-repeat.stderr`                                         |
| Retry confirmed purge after the upload expiry; read rows, files and audit.     | CLI exits 0; project and session rows and the authoritative store directory are absent. Audit data names verify-fixture-restored. The next purge exits 0 and prints `verify-fixture-restored was already purged on <date>. Nothing is left to delete.` On 2026-10-30, before the repeated-purge fix, it exited 1 with Not found; the repeat is route- and CLI-tested (`project-retention.test.ts`, `project-retention-cli.test.ts`), not yet re-driven live. | `cli/purge-after-expiry.stdout`, `cli/purge-after-expiry-repeat.stderr`, `db/purged-rows.stdout`, `disk/purged-directory.stdout`, `purge-audit.json`                  |
| Remove No project, request it again, restore the predecessor under a new name. | New scratch has a different id; predecessor restores with private visibility and null scratchOwnerUserId, and appears as a normal project in T3.                                                                                                                                                                                                                                                                                                             | `t3/scratch2/steps.log`, `t3/scratch-restored/steps.log`, `t3/scratch-restored/retention-scratch-restored-plain-project.png`                                          |
