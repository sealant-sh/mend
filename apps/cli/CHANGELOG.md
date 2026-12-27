# @sealant/mend

## 0.39.0

### Minor Changes

- dda3b34: A session's "Build and boot log" stays readable after the session starts. Open the
  Details tab: each session in the workspace has its log there, closed until you open it, while it
  runs and after it stops.
- 7f8148a: In a project of several repositories, the web app's Change view reviews all of them
  together: the files are grouped by repository, with each one's branch, base and counts, and a
  repository with nothing changed is one line. Mend takes each checkpoint in every repository at
  once, so a range between two checkpoints shows the same moments in all of them, and going back to
  a checkpoint puts all of their files back. Your comments go to the agent in one message, each
  naming the file's path in the workspace, such as `/workspace/repo/api/src/orders.ts`. Mend's
  description, tour, draft comments and suggested fixes read the repositories together. The inbox
  and the Change tab count what every repository changed. Projects with one repository keep the
  Change view they had.

  Going back to the checkpoint where a change starts works again; it used to say Mend couldn't read
  the checkpoint's files.

- d19b956: `mend connect claude` now runs `claude setup-token`. You sign in to Claude in the
  browser, and Mend sends the token Claude prints without showing it on screen. The token lasts a
  year and is never refreshed, so it can't race the Claude login on your machine, which stays as it
  is. When you sign in on another machine, paste the code the page shows and press Enter.
  `mend connect claude --json` does the same and emits the sign-in link as its `authorize` event.
  `claude setup-token | mend connect claude --from-stdin` sends only the token from what Claude
  printed, and `--use-my-login` still sends this machine's own login.
- 2c5c6e0: pi and opencode each run on a ChatGPT login of their own instead of a copy of your Codex
  login. `mend connect pi` and `mend connect opencode` run the tool's own device-code sign-in in a
  throwaway directory and send only the ChatGPT entry of the `auth.json` it writes, so your own pi
  and opencode logins stay as they are and Codex is never signed out by them. `--use-my-login`,
  `--from-stdin`, `--remove` and `--json` work as for the other providers, and `mend accounts` and
  Settings → Agent logins and Git list both. pi and opencode sessions still start without one, on an
  API key or a sign-in inside the session.

  Your pi setup now goes with `mend connect pi --profile`. `--dir` and `--dry-run` still mean the
  profile, but `mend connect pi --remove` now disconnects pi's login: remove the profile with
  `mend connect pi --profile --remove`.

- bb38ddd: The Feature map now covers every repository of a project. Generate feature map reads them
  all in one session, and each file it cites names its repository, such as
  `api:src/routes/refunds.ts`, and opens there at the commit it was read at. This holds for
  evidence, user flows, state machines, schemas, APIs and queries. Update from recent changes
  compares each repository with its own last commit, says which have new commits, and reads a newly
  added one whole. The branch you pick applies to each repository that has it, and the dialog says
  where the others start. A feature lists the repositories it is in, and a change on the map shows
  the pull request of each.

  Links from a feature to other Mend projects are kept, and are now called Related projects. Maps of
  projects with one repository read as before.

- 959af96: The Feature map now lists a project's APIs and database queries beside its features.
  Switch between Map, APIs and Queries in the map's toolbar. APIs shows every operation by tag with
  its request, responses, auth, feature and handler, copies a curl command, and exports everything
  as one OpenAPI 3.1 document in YAML or JSON. A spec your repository keeps is read as it is and
  never changed; an OpenAPI 3.0 file is shown as 3.1. Routers without a spec, such as tRPC, get a
  document written from their code. Queries lists each query with its statement, tables, features
  and source line, and narrows by engine, layer, operation, table or feature. Each feature has its
  own APIs and Queries tabs. Generate feature map fills both views, and Update from recent changes
  keeps them current.
- dabbd1b: Generate feature map now asks before it maps. The agent reads the project first, then
  asks at most six questions about how to organise the map, each with the facts behind it and a
  recommended answer. You can answer beside the map, in the session, on your phone, in T3 Code or in
  Slack, and skip any of them. The map previews the areas each answer would give. You change the
  proposed outline on the map, and nothing is mapped until you accept it. Your answers are saved as
  the map charter, which Update from recent changes follows. Edit charter changes an answer by hand,
  and Re-grill structure runs the interview again from the current answers.
- a9c279c: Add organization-level Jira Cloud integration (mirroring Linear): connect a Jira site,
  email, and sealed API token in Organization → Integrations to automatically deliver the `jira` MCP
  server (`https://mcp.atlassian.com/v2/mcp`, with `mcp.atlassian.com` egress allowlisted) into
  Claude, Codex, and pi sessions, map each project to a Jira project/space and optional Epic in
  Project settings → General, browse and attach live Jira issues or start changes from them on the
  Feature Map, and deepen Feature Map discovery to interview Linear
  Initiatives/Projects/Cycles/Issues and Jira Spaces/Epics/Components/Issues in Phase 0. Also fixes
  the Agent selector in Generate feature map to use a full-width Sheet Select dropdown.
- 4a53f6d: In a project of several repositories, Land… lands every repository of the worktree that
  has a change, each as its own branch and pull request. One dialog lists them with their branches,
  what each changed and one title for all, which a repository can override. If one push is refused
  the others still land: the dialog and the conversation say which landed, and Land… again offers
  only what didn't. Each pull request names the others, and Mend adds one that opens later without
  touching what people wrote. When the worktree is for a Linear issue, the first pull request says
  "Fixes" and the others "Part of", and you can change that for each repository. `mend land`,
  automatic landing and Slack follow the same rules.

  A session's icon now shows a merge conflict in its pull request, and with several pull requests it
  reads them together: conflict, else open, else merged once all are. Its tab lists them when you
  rest the pointer on it. Projects with one repository land as before.

- dfafecd: Add native organization-level Linear integration: connect a Linear API key in
  Organization → Integrations, map a Linear team and optional Linear project per Mend project in
  Project → General, enrich Feature Map issues with live Linear titles and states, attach Linear
  issues to features, and start new changes pre-filled from Linear tickets.
- 30a612f: Automatically deliver the organization's connected Linear API key as the `linear` MCP
  server (`https://mcp.linear.app/mcp`) in Claude, Codex, and pi sessions (and allow
  `mcp.linear.app` in Restricted workspaces), and add a Linear-aware full Feature Map rebuild flow
  that feeds live Linear projects and issues into discovery, allows area realignment, and attaches
  matching Linear issues directly to discovered and updated features.
- c8862d8: On a server with captured workspaces, a project's linked projects (Settings → the project
  → General → Linked projects) now reach its sessions. When a session starts, Mend adds each linked
  project to it at `/workspace/repos/<name>` on a branch of the session's own, the same way
  `mend repo add` does, and the session lists it under Repositories. Before, links did nothing on
  such a server. The Linked projects section says what happens there and no longer asks for a
  worktree.
- 727dcf3: Add distributed compute ("Your Own Mend Cloud"): explicit Personal vs. Team scope when
  pairing machines (no default), live free-resource telemetry and `mend node drain`/`undrain` in the
  node daemon, free-resource Mend Cloud scheduling with 45-second placement reservations, and strict
  Local (this computer only) vs. Mend cloud selection in Settings and the composer.
- 12c3624: A project can own several Git repositories, and its sessions work in all of them. Add one
  from a Git URL, or copy one from another project without fetching it, in Settings → a project →
  Repositories or with `mend project repo add`. Each repository has its own default branch, Git
  access and install command. `mend project repo list` shows them and `mend project repo remove`
  removes one, refused while a worktree of it has a live session or an unlanded change; `--force`
  drops the changes you started and names each.
- f133d23: Read the server's logs without SSH. Operators get Settings → Server → Logs: what the Mend
  container's processes print, live, with secrets removed, a process, level and search filter,
  Pause, Copy and Download, and the workspaces starting now. `mend server logs` gains `--follow`
  (`-f`) and `--service <all|worker|api|sealant-api|web|ssh|t3|supervisor>` to read one of those
  processes.
- 4f5ca1d: A starting session now says what happens after its workspace image's last build step:
  "preparing the microVM disk" (or "finishing the workspace image" off MicroVMs), "booting the
  microVM" and "installing dependencies", instead of staying on "step 24 of 24" for minutes. Under
  the starting line, a "Build and boot log" lists each step of the session's latest launch with its
  time, also when the start failed.
- 8402bc2: In a project of several repositories, every worktree has a checkout of each one, side by
  side in `/workspace/repo/<repository>`, each on its own branch of the same name. The agent starts
  in the folder that holds them and reads an `AGENTS.md` Mend writes there. A start branch applies
  to each repository that has it. A repository added later joins a worktree when its next session
  starts. Each repository keeps its own `.mend/mend.toml`: its Services are named
  `<repository>/<service>` and can depend on another repository's. Commands without `--project` and
  `mend handoff` find the project from a checkout of any of its repositories. Land… still covers the
  first repository.

  A repository's install command is now set in Settings → a project → Repositories, and no longer on
  the Workspace page.

- 8b78617: Redesign `mend server setup` into a 6-step guided installer with pre-checked extras (T3
  Code, Workspace SSH, and Live previews), outbound public IP detection, a live DNS check loop,
  masked admin password creation with Better Auth `Origin` header support, automatic Caddy on-demand
  HTTPS for live previews gated by `/__mend/tls-ask`, and a TLA+ formal model in
  `docs/formal/server-setup/`.
- c81edb5: Unify Feature Map discovery and code architecture mapping into one **Generate feature
  map** flow backed by structured Mend MCP tools (`feature_map_save`,
  `feature_map_set_architecture`, `feature_map_finish`). Features, user flows, state machines,
  database schemas, and Linear issue links now stream live onto the Feature Map canvas with
  one-click Undo and no raw JSON chat walls or separate per-feature scans.

### Patch Changes

- 562dc0c: Offer Antigravity wherever Mend starts a session for you: Generate feature map, Map
  architecture, a workflow's sessions, live checks (which now run on your first ready login: Codex,
  Claude Code, then Antigravity), setup sessions (`mend setup-session antigravity`, the web, the
  phone, VS Code) and Slack (`with antigravity`). `mend antigravity --detach --conversation` now
  starts a conversation. Antigravity sessions get your own MCP servers and your organization's
  Linear server, merged into `~/.gemini/config/mcp_config.json` and taken out again once removed,
  and read Mend's workspace note from `~/.gemini/GEMINI.md`.
- 9d651c0: Use a connected Antigravity login wherever Mend asks a model a short question: naming a
  session, reading whether a request asked for a change, picking a Slack thread's project, writing a
  commit message from T3 Code, and feature updates on the phone. Claude and Codex still go first
  when they are connected. The walkthrough, `Read this change` and suggested fixes still need
  Claude.
- 24f4a2a: A sub-agent Codex starts now shows as a sub-agent, in Mend's web app and in T3 Code
  through Mend, instead of as a plain tool row. It names the agent and says whether it is running,
  completed or interrupted, and it settles when the agent finishes even if Codex never waits for it.
- bd384dc: Add a Branch selector to Generate feature map, rewrite the discovery prompt to interview
  every app/route/router/worker without an arbitrary 10–30 feature cap (with user-POV verification
  recipes and a coverage self-audit), preserve architecture progress across batched saves, simplify
  `feature_map_*` MCP wire schemas with `readOnlyHint: true`, and fix the `mend mcp` stdio bridge's
  `MCP-Protocol-Version` forwarding on MCP `2026-07-28` `server/discover` probes so Codex 0.177.4+
  registers all Mend MCP tools natively.
- d956951: The sidebar no longer has Feature map or Skills. A project's feature map is the project's
  first tab, and the map keeps the project's header and tabs. Its header names the project in a
  picker that opens another project's map. Projects shows each project's map (features and open
  bugs, Generating, or no map yet), and ⌘K finds `<project> feature map`. Your skills moved to
  Settings → Skills, and old `/skills` links land there. The phone's tab bar is Inbox, Projects and
  Settings.
- 58e3233: Add a "Run sessions on my hardware by default" toggle in Settings → Compute
  (`kind: "local"`), picking your best online paired computer automatically without spilling over to
  the cloud server unless you explicitly enable fallback or choose Server (cloud) in the composer.
- 6093e01: Mend's database can now hold several repositories per project, ahead of multi-repository
  projects. The first start after an upgrade adds the new tables and fills them from the projects,
  worktrees, sessions and checkpoints already there. Every project still has one repository, its
  files stay where they are, and nothing else changes.
- c8037ab: In T3 Code, a turn Claude or Codex starts on its own, such as after a background agent
  finishes, now shows as a notification row with Claude's summary instead of a user message reading
  "Claude started a turn on its own". Sub-agent cards now match T3 Code's own:
  - they show the Claude logo;
  - while an agent runs, the card says what it is doing;
  - once it finishes, the card shows its answer;
  - calls an agent left open settle when it ends.

- 50c6fd8: Let `mend server setup` complete a fresh custom-domain HTTPS install in one pass by
  creating the first operator account on localhost before opening ports 80 and 443 and printing a
  one-time HTTPS password-setup link, show every DNS A record needed for Mend, T3 Code, and live
  previews, and default SSH sessions to remote access with an `ssh -L` hint when loopback is chosen.

## 0.38.0

### Minor Changes

- 62ef365: Discover project features with Codex or Claude from the web or mobile app. Review
  suggestions with their code references and verification steps, then refresh against the last
  reviewed commit.
- 73d36ad: Import Antigravity conversations with `mend import t3`. Open imported Antigravity, Claude
  and Codex threads on your Mend remote in T3 Code and send the first message there.
- c338f2d: Run `mend server setup --tailscale` to give Mend and T3 Code their own private HTTPS
  addresses on your tailnet. Docker runs Tailscale for each one, so the server needs no domain or
  host Tailscale installation. Use `--no-t3-gateway` for Mend alone.
- 56da572: Review feature suggestions from several repositories, edit change links, delete unused
  plans and resolve linked bugs individually. Queue a change when its worktree is busy, configure a
  preview from the map and see when environment changes invalidate a live check.

  Ask your connected agent for a feature update and follow up below the map. Open the records behind
  each answer and refresh it when those records change.

- ce58fd6: Open projects from all your Mend organizations in one T3 Code remote. Choose a default
  organization in Settings → Profile for new projects, clones and your first scratch project. They
  start private.
- 74f7791: Open a project's Feature map to organize its features, report bugs and follow fixes below
  the map. Plan a change with one session or a reusable workflow. Each step can ask for approval,
  continue automatically or wait for a reviewed live check.

  Starting another session in a running workspace now sends its opening message only once.

### Patch Changes

- 1425dc8: In a workspace with per-person logins, `mend repo add` now uses your own Git access to
  clone a sibling project. You can edit and fetch the checkout from your session.
- 4bdca62: On Linux, `mend connect antigravity` keeps its sign-in separate from the desktop keyring.
  Mend can now receive the login after Google accepts the authorization code.
- f523d75: With all agent logins enabled, Codex, Claude and shell workspaces now include your
  connected Antigravity login. A missing Antigravity login does not block those sessions.
- 0daa457: Recycle idle Antigravity processes before dispatching a turn once Sealant refreshes their
  OAuth token, and mark turns that end on an expired-OAuth warning as failed so the next turn
  recovers.
- a91e901: Managed workspaces on Apple Silicon and other ARM64 hosts now start with a screen for the
  agent. Upgrading enables screens on ARM64 images that still use Mend's default packages and shell.
- 5843af0: `mend pair` checks the T3 Code gateway from the machine where you run it and leaves out
  links that fail. If you already serve the gateway over HTTPS, save its address with
  `mend server setup --t3-gateway-url <origin>`.
- 9ac7505: Keep T3 Code connected when reopening a Codex conversation with many large commands and
  tool results. T3 Code marks shortened previews. Mend keeps the full history.
- cb771bd: Resume Codex sessions with large tool outputs without timing out while waiting for the
  saved conversation to reopen.
- f8ed406: When you pair T3 Code with Mend and leave the model on Automatic, your first draft now
  starts with a provider you have connected. Saved model choices and imported conversations keep
  their provider.
- 212f924: Offer GPT-6.3 Astra with Persistent reasoning, GPT-6.2 Sol and Astra, GPT-6.1 Terra, and
  Gemini 4 Carbon on new and upgraded servers. New Codex sessions use GPT-6.3 Astra when the server
  still uses the stock default.

  Keep the saved model ID selected when the picker no longer lists it.

- 7fa5d61: `mend doctor` no longer hangs when `gh` waits on a prompt, such as a locked desktop
  keyring's unlock. It waits 3 seconds for `gh`, marks the `gh cli` line as not answering and
  finishes the other checks.
- 9321c10: Make the session inbox Mend's default mode and hide the experimental Feature map behind a
  toggle in Settings → Appearance.
- 9e63df9: Link a T3 Code environment to Mend with a fresh pairing code. Its agents can list
  projects and threads, read conversations and, with write access, organize your sidebar.
- 970a346: Keep T3 Code connected when you open a long imported conversation or switch between large
  histories. You can reopen the full conversation, including checklists and command output.
- b3f14b0: On a Mac, starting or resuming a workspace could leave the agent reconnecting because
  Docker assigned the workspace networks in a different order. Mend now bundles sealant
  0.40.3-next.1048, which gives the Mac link a fixed name so DNS and HTTPS keep working through the
  workspace proxy.
- 0ac61d9: Update the Mend server runtime and toolchain to Node.js 26.15.1 to address
  CVE-2026-143945 in `JSON.parse()`.
- fec66e9: Opening a T3 Code remote with many imported conversations could exhaust Mend's request
  limit before the first thread opened. Mend now sends the sidebar a summary and reads the selected
  conversation when you open it or send a message. Replies and tool output keep their original
  order, so the last reply appears as the final answer.
- e399a13: Pin the stable Sealant 0.40.3 release for the bundled API, worker, SSH gateway, Boat
  resource gateway, and `@sealant/sdk`.
- 3df541e: On a private Mend server with an existing HTTPS proxy, use
  `mend server setup --preview-domain previews.example.com` to keep preview links on your domain
  across upgrades. Setup and status warn when the preview hostname does not resolve.
- f8953db: You can refresh a project and choose a branch after handing off multiple checkouts with
  unpushed commits. Previously, Mend could report a missing Git object until you opened each
  checkout's files.
- e2ffa11: Import a collection of T3 Code conversations without using a live session slot for each
  unopened thread. Claude histories can now include repeated messages and command output with NUL
  separators.
- 324c4a7: Review feature dependencies with links to the code behind each suggestion. Read full
  names and formatted descriptions on the feature map. Get update can now wait for the agent past
  ten seconds on servers with telemetry enabled.
- c693b44: Mend learns additional models from your signed-in Codex and Antigravity conversations.
  Refresh the list from the model menu or enter a provider model ID directly. Codex models that
  offer Ultrafast on your login now show it in Mend and T3 Code.
- 85225d2: Keep settled T3 Code threads out of the inbox when you import them into Mend. The import
  also keeps pins, snoozes and the archive status of threads you choose to bring over.
- e5f9375: When you reopen a Claude or Codex conversation in T3 Code, the composer keeps the model
  saved with it, even if it is missing from Mend’s usual list. You can find these models under
  Legacy.
- ea9ad23: Steer a running Antigravity turn from Mend or T3 Code. A command in progress can finish
  before the agent acts on your correction.
- 8209cc7: Settling a thread in T3 Code stops its idle session by default and keeps its work. You
  can turn this off in Settings → Your automation. An existing choice stays in place.
- fe206a2: New workspaces include Codex 0.177.4, Claude Code 2.1.346, Antigravity 1.5.30 and
  OpenCode 1.19.6 so they can run newer models.

## 0.37.0

### Minor Changes

- bddeba6: Workspaces no longer join `mend_default`, the network Postgres, Garage and Mend share,
  and nothing of it joins theirs. Each Docker workspace runs on a network of its own (from
  `MEND_WORKSPACE_EGRESS_SUBNETS`, `10.233.0.0/16` by default) behind sealant's private-range guard,
  and reaches Mend and Garage through two Unix sockets Mend serves in its own directory of
  `mend-control`: `capture.sock` for captures and `session.sock` for the session channel. Mend
  serves them again for every running workspace after a restart or upgrade. Private destinations a
  workspace still needs are opened with `MEND_OPERATOR_ALLOWED_PRIVATE_EGRESS`. Docker Engine 25 or
  newer is needed.

  Organizations get Access policies, read and written through the API (the pages follow): the
  built-in Standard and templates Organization Owners make, with Restricted egress, a Git transport
  cap, Executor tools, private destinations within the server's ceiling, a VM requirement and
  whether Brokered secrets may be used. Each project holds its own copy of one (Standard until an
  owner assigns another); each worktree pins the rules it starts with, which the Git signer and
  Executor tools now read, and "Apply updated policy" moves a running worktree to its project's
  current rules. Revocations of a host, a secret or everything are kept and reach running workspaces
  at once. Project secrets can be Brokered: the workspace sees only a `mend_sec_…` placeholder, and
  its egress proxy puts the value in one header for the hosts it is bound to. A launch whose runtime
  cannot hold to its policy is refused, never run with less. `host-vm` (a microVM per workspace on
  this server's KVM) can be listed in `MEND_SESSION_RUNTIMES`; nothing chooses it by default yet.

- 9a0d038: Access policies have pages. Organization → Access policies lists Standard and the
  organization's own policies, with what each allows, what Restricted egress reaches without listing
  it, the private destinations this server lets a policy open, and the revocations. Owners add, edit
  and remove policies, and revoke a host, a project secret or everything. The dialog says a
  revocation lasts before anything is stored, then shows what each running workspace answered.
  Project → Workspace shows the project's copy of its policy, offers Update from template when the
  policy has a newer revision, and says before anyone assigns an elevated policy that it takes an
  Organization Owner. Project → Variables and secrets makes a secret Direct or Brokered when it is
  added (in one write) and from its Delivery… action. A Brokered secret names its header and exact
  hosts. The page warns when the project's policy would keep every session from starting. A
  session's Details shows where its workspace runs (a Docker container shares the server's kernel;
  host-vm is a virtual machine of its own), the worktree's pinned policy and its revocations, and
  Apply updated policy.

  `mend server setup` on a fresh Linux install with `/dev/kvm` runs the vm-runner self-test and
  checks that Docker can make an isolated-gateway network. When both pass it offers host-vm and
  Docker, with new organizations on host-vm, writes `compose.host-vm.yaml`, and warns when the VM
  data volume shares a filesystem with Postgres or Garage. Otherwise it says what it saw and offers
  Docker alone. Setup offers host-vm only with a Mend version that runs it (0.37.0-next.1748 or
  later); with an older `--version` it chooses Docker, and refuses a runtime flag naming host-vm. An
  install that exists keeps its runtimes; `--session-runtime` and `--session-runtimes` now accept
  `host-vm`, which setup checks before it saves it.

- 0663648: Adopting a repository that carries `.agents/skills/<name>/SKILL.md` automatically imports
  those skill bundles into the adopted project's skills library, without touching your personal
  skills library.
- 7a74048: Antigravity runs as a conversation as well as in a terminal. The web composer and the
  phone start it over `agy acp`, and T3 Code lists it as a provider through the gateway. Each turn
  takes its own model, thinking level, Plan and permission. A bypass turn's approvals are answered
  for you; an ask turn shows them. A message sent during a turn waits for the next one, since
  Antigravity takes none mid-turn.
- 4bdc0da: Add Antigravity (`agy`) as a first-class terminal coding-agent harness across Mend:
  connect an Antigravity Google login (`mend connect antigravity`), launch sessions with
  `mend antigravity` (or `mend agy`) and the web composer, pick Antigravity models and thinking
  effort from `mend models`, sync personal skills into `~/.gemini/config/skills/`, and expose the
  Mend MCP server inside Antigravity workspaces. Pins sealant `0.40.0-next.933`.
- 366a7b2: An API key for Claude or Codex can send its requests to a compatible endpoint, such as a
  company gateway: `mend connect claude --api-key --endpoint <url>`, or **Endpoint (optional)** in
  the API key form in Settings. Claude needs an Anthropic-compatible endpoint and Codex an
  OpenAI-compatible one. If the endpoint takes no key, any value is accepted as the key. Every
  session on the login sends its requests there and nowhere else: Claude Code gets the endpoint in
  the settings Mend already passes it, and Codex gets a model provider of Mend's own on its command
  line, never in a file the worktree keeps. The person who added the key sees its host after it
  (`Claude · API key ····a1b2 · billed per token · endpoint gateway.example.com`) in Settings,
  `mend accounts` and `mend doctor`; everyone else sees the login without it, and `--json` carries
  only the host. When a turn cannot connect to the endpoint, the conversation says what Mend
  observed and where from:
  `Could not reach gateway.example.com from this session's workspace (connection refused) · observed 21:40`.
  A Sealant that cannot keep an endpoint yet says so and saves nothing.
- 2e48fc3: Connect an Anthropic or OpenAI API key for Claude or Codex, beside a subscription or
  instead of one. `mend connect claude --api-key` and `mend connect codex --api-key` read the key
  from stdin only and never print it; `--default` makes it the login your sessions spend, and
  `--api-key --remove` disconnects it. Settings → Connected accounts takes one as **API key**, and
  offers to make it your default when you already have a login. One login per provider is the
  default, and Mend never moves your sessions to the other on its own. Wherever a key is involved,
  Mend names it by its last four characters: `Claude · API key ····a1b2 · billed per token` in
  Settings, `mend accounts`, `mend doctor` and T3 Code. A key is billed per token with no plan
  limit, so the forms recommend a spend limit on the Anthropic Console workspace or OpenAI project.
  Disconnecting a key does not revoke it: it stays valid at the provider until you revoke it there.
  When you disconnect your default login and one other login for that provider is left, that one
  becomes your default, so your sessions keep starting. A Sealant that cannot run sessions on a key
  yet says so and saves nothing.
- f419e27: A Boat session that does not start says why, who can fix it and what to do.
  - **One sentence per reason Boat gives.** When Boat refuses to start a session's VM, or does not
    answer, the session ends with `launch failed ·` and what happened (the Boat key expired, it
    lacks a permission, the wallet needs paying, the plan's VM limit is reached, Boat has no machine
    free, and the rest), then who can fix it and how: an owner of the organization when it has its
    own Boat key, the person who runs the server when the session used the server's key, or the
    person themselves when only a retry is needed. Boat's billing link and the time Boat asked to
    wait are included when Boat sent them. The first line stands alone, so the dashboard's one line
    says enough.
  - **Refused before anything ran reads `launch refused`.** Boat not set up on the server, no
    resource gateway, and an environment Boat cannot run now read `launch refused ·`, not
    `launch failed:`.
  - **Boat's own code and request id go to the server log** (`boat refused · …`), never into the
    sentence.
  - **The Boat page and `mend boat connect` word a key Boat refused the same way**, including an
    expired key and a check Boat asked to wait on.
  - **The Boat docs page lists every reason** in the words a session shows.

- 12212ce: An owner can run a full check of the organization's Boat key from the Boat page or with
  `mend boat check --full`.
  - **It proves the key end to end.** Sealant starts the smallest VM in the key's Boat account, runs
    a command, publishes a port and saves a snapshot, then deletes both. The page says what it costs
    first: one VM start, about a minute, one saved snapshot slot for that minute.
  - **Each step is shown** as passed, refused with Boat's reason, no answer, or not reached, with
    when it finished and whether everything it made was confirmed removed. It is the one way to show
    that a Boat organization's key, which cannot read its own permissions, can run sessions.
  - **The result survives a closed tab.** Mend waits for Sealant on the server, and Sealant keeps
    the result on the account; the page reads it back and shows a check still running.
  - **Replacing or removing the key while a check's leftovers are not yet removed** is refused with
    a sentence naming what Boat may still hold.

- 4232454: Organization settings have a Boat page. An owner connects the organization's own Boat key
  there: the page shows the Boat command that creates a key with the permissions Sealant needs, for
  a Boat organization or a personal account, and one key field with Check and connect. The key is
  never shown again. Once connected, the page says who connected it and when, and has Check now,
  Replace key and Remove. Refusals read as sentences that say what to do. Members see only whether
  the organization has its own key. The page lists what Sealant observed about the key (who it is,
  the wallet it bills, whether it can start a VM, saved snapshot slots, permissions and expiry) and
  warns from fourteen days before the key expires, once this server's Sealant reports those facts.
  Until then it says they have not been observed yet. `GET /api/organization/boat-key` gains
  `details.report` for owners, null for now.
- 3f2ffa7: An organization's owner can connect the organization's own Boat key, and its new Boat
  sessions then run in, and are billed to, that Boat account instead of the server's. Sealant holds
  the key sealed; Mend keeps only which Sealant Boat account is the organization's.
  `GET /api/organization/boat-key` says whether there is one (members see only that), and owners
  connect or replace it with `PUT`, ask Sealant what it holds with
  `POST /api/organization/boat-key/check`, and remove it with `DELETE`. Replacing a key with one
  that cannot see the account's VMs, or removing it while the account still has VMs, is refused with
  Sealant's counts and what to do. Connect, replace and remove appear in the organization's audit
  log, never the key. Standby workspaces move to the new account. A session that is running stays in
  the account it started in; its next start uses the key the organization has then.
- af17c82: The Boat page and `mend boat` show what Boat says about the organization's Boat key.
  - **Who the key is, the wallet it bills, and whether it can start a VM.** Settings, Organization,
    Boat lists each fact Sealant observed when it last checked the key: the Boat account, the wallet
    and the key's role in it, running and allowed VMs, saved snapshot slots, permissions and expiry.
    A fact Boat did not show is marked not observed, with Boat's reason. Opening the page reads the
    last report and does not ask Boat; **Check now**, connecting and replacing ask Boat again.
  - **What needs doing, in one sentence each.** A key that expires within fourteen days, a missing
    permission, a wallet that cannot start a VM and full snapshot slots each say what to do.
  - **A Boat organization's key says what it cannot show.** Boat does not show such a key its own
    permissions or expiry; the page says so and where to see them in Boat.
  - **When Boat does not answer a check,** Mend says so and keeps the last report.
  - **`mend boat status` and `mend boat check` print the same facts.**
  - **The personal-account command names `--org personal`,** so the Boat CLI makes a personal key
    even when an organization is its active wallet.

- d255710: Setup turns Boat on without a Boat key.
  - **`mend server setup --session-runtime boat` needs only the two public addresses Boat VMs
    dial.** No key is asked for. An owner of each organization connects the organization's Boat key
    in Settings, Organization, Boat, or with `mend boat connect`, and that Boat account pays for its
    sessions. Setup's last lines say so, and say which sessions run where until a key is connected.
  - **The guided `mend server setup` sets Boat up itself.** Pick Boat where sessions run and it asks
    for the two addresses and whether Boat sessions reach project resources. It never asks for a
    key.
  - **The server's own Boat key is optional.** `--boat-api-key-stdin` still gives the server one, so
    every organization with no key of its own shares its Boat account, which pays for all of them.
    `--boat-organization` names the Boat organization it bills, and `--no-boat-api-key` drops it.
  - **A server set up with its own key keeps working after an upgrade with nothing to do.**
  - **`--no-boat` leaves a server that runs sessions on Docker.** It no longer leaves Boat as where
    sessions run, which had every new session refused as not set up.
  - **A session in an organization on Boat with no Boat key anywhere** is refused with a sentence
    that says an owner connects one, and where.
  - **A server whose default for new organizations is Boat starts on Ubuntu** as its default
    environment, which Boat runs, instead of Arch, until its operator saves another.
  - **The Nix module turns Boat on with `services.mend.boat`**, with no key.

- 1714399: `mend server status`, `mend doctor` and Settings, Instance, Exposure now say where
  sessions run and what was last observed about Boat. Each prints which runtimes the server offers
  and which one new organizations get. On a server that offers Boat they add whether the two public
  addresses Boat VMs dial answered, and when. For the operator they add the server's own Boat key as
  Sealant last checked it: who it is, the wallet it bills, whether it can start a VM and when it
  expires. They also say whether Sealant lists Boat, which it does once a worker reports that it
  launches Boat VMs, and whether that worker has the resource gateway. `mend doctor` also checks the
  organization's Boat key and your own, in the words `mend boat status` uses.

  A line that needs a person says what to do. An expired or refused key, an address that does not
  answer and a server that offers Boat with no worker able to launch it are problems. A key that
  expires within fourteen days is a warning. A refused key is described in the words of the Boat
  failure table. The machine view (`GET /api/machine`) carries the same facts: `sessionRuntimes` for
  everyone, and `boat` for the operator only, signed in rather than through an access key.

- b2c5e35: A Claude session runs on your Claude API key when that key is your default Claude login.
  This works where each person has their own home in the workspace. Claude Code reads the key from
  the file Sealant writes into your home, through an `apiKeyHelper` in the settings Mend passes
  inline. The key never goes into a command line, an environment variable or anything Mend records.
  This holds in a terminal, in a conversation and in a shared conversation's home.

  A session that starts its workspace on your key asks Sealant to put the key into your home once
  the workspace exists, since Sealant never writes a Claude key at create. Where everyone's logins
  share one home, a Claude session on a key is refused with words that say the login is a key and
  how to choose a subscription instead. Before, Claude started signed out.

  When pi or opencode cannot use your Codex login because it is an API key, the session line now
  names that key.

- f3055e9: The CLI can report errors it did not expect to a Sentry project, with stack traces that
  read as its source. It is off unless `MEND_SENTRY_DSN` is set, and no published build sets it. A
  report carries the error's type, its message with URLs, tokens and paths taken out, the CLI's own
  frames, the command's name and the CLI's version. It never carries arguments, environment,
  configuration or anything the server answered. The CLI ignores a `SENTRY_DSN` your shell holds for
  your own app.
- badccb7: The dashboard and review screen now draw in your terminal's own theme instead of Ayu
  Mirage. They send no fixed RGB color: backgrounds and text are the terminal's default background
  and foreground, every hue is one of its sixteen ANSI palette slots, and quiet text is drawn dim.
  Light, dark, transparent and custom-palette terminals (Ghostty, iTerm2, Kitty, Alacritty,
  Solarized, Gruvbox, Catppuccin and the rest) all show the TUI in their own colors. Dialogs still
  hide the panes under them, the selected row shows a blue gutter and a bold name, and diff lines
  read by their green `+` and red `−` signs.

  `mend completions zsh` and `mend completions bash` now complete `acp`, `boat`, `dotfiles`, `node`,
  `move`, `takeover` and `import`.

- 461e17e: Every Mend client now reads the server's live updates the same way, and a reply shows
  word by word. The web app, the desktop app, the phone and the t3 gateway follow a running
  session's conversation stream, so an agent's words appear as it writes them, without reading the
  conversation again. The web, the CLI dashboard, VS Code, the phone and the t3 gateway share one
  event stream client: after a dropped connection or a sleeping laptop they carry on from the last
  event they heard, re-read what they may have missed once, and drop a connection that has gone
  quiet. The phone no longer re-reads its projects, sessions and conversations on a timer: it reads
  them when the server says they moved.
- c844184: A session's conversation now has a live stream of its own,
  `GET /api/sessions/:id/stream`: the words an agent writes reach it the moment the agent sends
  them, from the server's memory, with no database write or read per word. A reply that streams is
  now saved a few times a second instead of once per word, and still in full the moment it finishes,
  a request opens, or the agent stops. A client that reconnects carries on from the last event it
  heard, and is told to read the conversation again when the server no longer has what it missed.
  `GET /api/events` now numbers its frames and says why a client should read everything again: it
  has just reconnected, the server lost or regained its database connection, or the client fell
  behind. Each account may hold 24 conversation streams
  (`MEND_BUDGET_ACCOUNT_CONVERSATION_STREAMS`).
- 57fb6e5: Mend's TLS edge can now serve the two addresses Boat VMs connect back to, each on a name
  of its own on port 443. Give setup `--edge mend.example.com` with
  `--session-endpoint-url https://session.mend.example.com` and
  `--blob-store-public-url https://files.mend.example.com`: the edge gets a certificate for each
  name and sends session traffic to Mend and saved work to its bucket. A public server with Boat
  then needs only ports 80 and 443 open, and no Tailscale or proxy of its own. Addresses with a port
  keep today's behaviour, forwarded by your own proxy.
- 1170c63: The repository list asks GitHub's API itself, with no workspace. When someone connects
  GitHub with `mend connect github`, Mend now keeps its own copy of that login, sealed with the
  server's secrets key, beside the one it gives Sealant, and the list uses the copy of the person's
  default GitHub login: connecting a second login leaves it on the default, `--default` moves it,
  and removing the default moves it to the login left. `GET /api/github/status` answers from it, and
  `GET /api/github/owners` and `GET /api/github/repos` call `https://api.github.com` as that person:
  their account, every organization they belong to, and one owner's repositories, most recently
  pushed first, or a search within that owner. No workspace starts for a list, an owner switch or a
  search.

  Mend uses the copy only for that person's own list and never prints, logs or returns any part of
  it. It removes the copy when the person disconnects GitHub, when their account is removed, and
  when GitHub refuses it. A GitHub login connected before this version has no copy: the list says to
  connect GitHub again with `mend connect github`, and `GET /api/github/status` answers
  `connectAgain: true`. GitHub's rate limit and refusals come back as sentences that name the call.
  `MEND_GITHUB_API_URL` points Mend at GitHub Enterprise Server's API. With no connected login, the
  server's own `gh` still answers for the operator of a single-organization server.

- c8e5980: Mend lists a person's GitHub repositories with their own GitHub login. Once someone has
  run `mend connect github`, `GET /api/github/status` answers with that login, and
  `GET /api/github/repos` runs `gh` in a short-lived workspace of theirs that carries it, the way
  pull request reads already do. Mend never reads the token. Someone with no connected GitHub login
  keeps today's answer: the server's own `gh` for the operator of a single-organization server, and
  nothing for anyone else. The old project pull request list still reads only the server's `gh`.

  `GET /api/github/owners` answers whose repositories the login can list: `{ login, owners }`, the
  login's own account first (`kind: "user"`), then each GitHub organization it belongs to
  (`kind: "organization"`). `GET /api/github/repos` takes `owner`, to list that account's
  repositories, or with `query` to search within it; an owner that isn't a GitHub name is refused
  with `GhFailure`. Before this, the list held only the repositories the login itself owns.

- 1a102d1: A session can go back to a checkpoint.
  - **Go back from the conversation or the review.** A checkpoint line's details offer
    `Go back to this checkpoint…`, and the Change tab's range picker offers
    `Go back to a checkpoint…`. One dialog says what changes before anything does. Only the change's
    owner sees it.
  - **Nothing is lost.** Mend saves the files as they are as a new checkpoint first, then puts the
    worktree's files back to how they were at the one picked, and takes one more checkpoint after.
    Tracked files and untracked files that aren't ignored go back; ignored files, the branch and its
    commits stay as they are.
  - **Undo from the line it leaves.** Every session in the worktree shows
    `Went back to checkpoint N`, whose details offer going back to the saved checkpoint.
  - **Refused while an agent works.** If any session in the worktree has a turn running or queued,
    or a terminal agent at work, the dialog says so and nothing changes.
  - **The agent is told.** Each session's agent reads a note ahead of the next message a person
    sends it, saying which checkpoint the files went back to. The message shows as the person wrote
    it.

- 5c4709b: On an install whose `APP_URL` is `https:`, Mend's session cookie is now
  `__Host-better-auth.session_token`: host-only, `Secure` and `Path=/`, so no other host on Mend's
  site, such as a live preview on a tailnet's `ts.net` name, can set or replace it. Everyone signs
  in to Mend once more after upgrading: the browser's old cookie is no longer read. Nothing is
  deleted; paired devices keep working, and an earlier sign-in expires as it would have. Request
  budgets count only a cookie with that exact name as a credential, so a look-alike cookie another
  host plants cannot pool visitors into one window.
- 2fa97b0: `mend import t3` brings your T3 Code threads into Mend. Run it on the machine that holds
  your T3 Code data: each Claude or Codex thread whose conversation is on that machine becomes a
  Mend session that holds the conversation, its history shown, ready for your next message. It
  prints its plan first, per project: each thread it would import with its harness and size, whether
  it was imported before, which projects it would adopt, which checkouts it would hand off, and each
  thread it leaves behind and why. `--dry-run` stops there. Each checkout is handed off once, the
  way `mend handoff` does it, and is not written to. A thread whose checkout T3 Code removed lands
  in a new worktree from origin, on its branch when origin has it. A conversation over the server's
  limit (64 MiB by default) stays behind and is named. Running it again imports only new threads.
  `--project` and `--thread` choose what to import, and `--archived` includes archived threads.

  `mend message <session> --resume "…"` now also starts a session that never ran an agent, such as
  one `mend import t3` made: the agent starts in conversation mode with your message as its first
  turn.

- 2fa97b0: A session that holds a conversation you imported, and has not started its agent yet, now
  reads "waiting for a first message" instead of "starting": in the web app's inbox, on the project
  page, in the session's own header, in `mend sessions` and in the dashboard. Its composer in the
  web app sends that first message: the agent starts in conversation mode on the imported
  conversation, with your message as its first turn. If the session was started somewhere else
  first, the composer shows the server's reason and keeps your words.
- 332e3d5: Each row of the sessions inbox (`GET /api/session-inbox`, and
  `GET /api/sessions/:id/inbox-row`, which the event stream re-reads) says three more things, so a
  client can place a session by its life and draw its glyph:
  - `turnOpen`: whether the agent is on a turn. True while a terminal agent or a command runs, or a
    conversation has a turn queued or running; false between a conversation's turns (it still reads
    `running`) and whenever the session isn't `running`.
  - `lastNewAt`: when something new last happened in the session: an agent started (a launch or a
    resume), a turn was sent, the agent asked, or someone answered it. A person's done or snooze
    mark made before it no longer holds.
  - `annotation.pullRequestState`: the state of the change's newest pull request (`open`, `merged`,
    `closed`), or null.

  Older clients ignore them.

- b73e355: Keep removed projects indefinitely and Restore them in Projects → Removed projects or
  with `mend projects restore <id>`. Add `mend projects rm`, `removed`, and explicitly confirmed
  `purge`; report retained local disk in `mend doctor`. Restore preserves identity and history and
  starts nothing. A restored project reappears in T3 Code. Work asked of a removed project is
  refused with words saying to restore it. Purge deletes exclusive content while keeping shared
  assets, instance audit and backups, and purging an already purged project succeeds and says so.
- 79b3528: Add server-side paired compute node management, compute placement preferences, and
  transport proxies (pinning Sealant `0.40.0-next.1028`). Sessions can now target a paired personal
  compute node with strict single-owner isolation and optional fallback to server, `dir://` blob
  stores expose signed `/blob/:token` URLs for remote workspaces, and `mend server status` reports
  configured remote endpoints even when Boat is not enabled.
- d8916c2: Terminals, TCP Services and Remote-SSH into a session on your own paired computer now
  connect directly on that computer, and fall back to the Mend server when they can't. Existing SSH
  users should re-run `mend ssh setup` to enable the local fast path.
- 8bd400c: Add native Apple Silicon macOS `host-vm` workspace isolation (`mac-vmd` via Apple
  `Virtualization.framework`). `mend server setup` on Apple Silicon macOS 14+ with local OrbStack or
  Docker Desktop now detects `host-vm` support, installs the per-install `sealant-vmd` LaunchAgent
  (`sh.sealant.vmd.<installId>` with `AbandonProcessGroup: true`), verifies host self-test,
  `host.docker.internal` + `instanceNonce`, and shared APFS bind-mount visibility, and configures
  `compose.host-vm.yaml` with `SEALANT_HOST_VM_BACKEND=mac-vmd` and `mend-vmd-link`
  (`enable_icc=false`). `mend server upgrade`, `mend server status`, and `mend uninstall --server`
  manage the helper lifecycle without interrupting running VMs.
- e1abe10: Mend keeps a person's own MCP servers. `GET /api/me/mcp-servers` lists them, and
  `PUT /api/me/mcp-servers/<name>` adds or replaces one. A server is either a stdio command with
  environment variables or an HTTP or SSE URL with headers. `DELETE /api/me/mcp-servers/<name>`
  removes one. Every variable and header value is sealed with the machine's secrets key, and so is a
  URL. Responses show a URL with the parts that may hold a key as `…`, such as
  `https://mcp.tavily.com/mcp/?tavilyApiKey=…`, and saving that URL again keeps the sealed one.
  Responses name a server's variables and headers but never return their values, and an edit keeps
  or replaces each value by name. The names `mend` and `executor`, and names that start with
  `mend-`, are Mend's own. Each person can keep up to 16 servers. An access key cannot list or
  change them. Settings, the CLI and delivery to sessions come in later releases.
- b3aeae8: Sessions start with your own MCP servers. Every Claude, Codex or pi session you start
  gets the servers you keep in Mend that are on, next to Mend's own server and the repository's
  `.mcp.json`. Claude gets every server; Codex gets stdio and HTTP servers; pi gets them through
  your pi profile's `mcp.json`; opencode gets none yet. Variable and header values reach the agent
  in files only its user can read, never on a command line, a process row or in its environment.
  When you steer someone else's session, your turn runs with your own servers, never theirs. The
  session line says which servers a session got, or why it got none. See "Use your own MCP servers"
  in the docs.
- 2a643df: Settings has an MCP servers tab under You. It lists your own MCP servers with each one's
  transport, its command or URL host and the names of its saved variables or headers, never their
  values. On a phone each server is a card. You can add, edit, turn on or off, and remove a server
  there. An edit keeps, replaces or removes each saved value by name and never shows one. Your
  organization's Executor is a row in the same list: open it to link your account and, as an owner,
  to set up the organization's Executor. The Executor tab under Organization is gone, and its old
  address opens this row. The CLI gains `mend mcp`, `mend mcp add`, `mend mcp remove` and
  `mend mcp on|off`. `mend mcp add` never reads a value from the command line: a terminal asks for
  each one without showing it, and without a terminal stdin carries `NAME=value` lines.
- e305a01: Sign in to an MCP server once. When you sign in to one of your HTTP or SSE MCP servers,
  such as Figma, with `/mcp` in a Claude session, Mend keeps the sign-in, sealed, and puts it back
  in every Claude session you start, so the server is connected without asking again. Settings → MCP
  servers and `mend mcp` show `signed in · observed <time>`. **Forget**, or
  `mend mcp forget <name>`, deletes Mend's copy and removes it from the Claude sessions that start
  after. Changing a server's URL or transport forgets its sign-in too. Codex sign-ins are not kept
  yet.
- fbff2c9: `mend acp --approvals <ask|bypass>` lets the tool's own permission setting decide Ask
  before acting for every turn. With it, the tool is not offered a separate Ask before acting
  option, and a reopened session follows the flag rather than what its last turn ran with. bb's Mend
  plugin starts `--approvals ask` under Accept Edits and `--approvals bypass` under Full Access.
  Without the flag, nothing changes.
- bee0f7f: `mend acp` keeps the tool's folder equal to the session's files. A few seconds after the
  agent writes a file, the copy writes it into the folder bb, Paseo or Zed is showing, so the tool's
  file list and Diff tab show the session's change: adds, edits, deletes, the executable bit and
  symbolic links. It is one way and runs nothing from the folder. A file you changed locally is
  moved to `.git/mend/kept/<time>/<path>` before the session's version lands, and the thread says
  so; files the handoff left behind are never written. A file over 64 MiB (`MEND_ACP_FILE_BYTES`) is
  skipped, and nothing is written while the session has changed more than 20,000 files. A session
  opened from the tool's list is copied only into a folder that already copies it or a clean
  checkout of its base commit. `--no-mirror` turns it off.
- 9849bf9: `mend acp status <acp-session-id>`, or `--client <name> --thread <id>`, says which Mend
  session an ACP session or a tool's thread drives, and what a tool's panel shows of it: the
  session's title, status and what it waits on, the size of its change and the review comments still
  open, its previews and Services with their addresses, and its page in Mend. With `--json` it
  answers the versioned agent result; a thread with no Mend session yet answers `no-session`, and a
  session this login can no longer see answers `gone`. The Paseo and bb plugins read it for their
  Mend panel. `--no-line-counts` leaves out the change's line counts, which the server runs git for,
  for a caller that reads often.

  `mend acp harnesses` lists the agents `mend acp --with` starts: Claude (the default), Codex and
  Antigravity, the harnesses Mend runs as a conversation. `--with pi` and `--with opencode` are now
  refused at once; before, the session they started failed on its first prompt.

- d77b2e1: `mend acp` lets bb, Paseo and Zed drive a Mend session: add it to the tool as a custom
  ACP agent. A thread's first prompt copies the tool's folder into a new session, as `mend handoff`
  does, and starts the agent there; replies, reasoning, commands and edits stream back into the
  thread, approvals show as the tool's own prompts, and Stop interrupts the turn. The agent and its
  commands run in the Mend workspace, and the session keeps running when the tool closes.
  `mend acp sessions` lists the ACP sessions this machine opened.
- cf1ca74: `mend boat` manages the organization's Boat key from the CLI. `mend boat status` says
  whether the organization has its own key, and owners also see who connected it and when.
  `mend boat connect` connects or replaces it, reading the key from a hidden prompt or standard
  input and never from the command line. `mend boat check` asks Sealant what it holds and says when
  that was observed, and `mend boat disconnect` sends new Boat sessions back to the server's key.
  Each takes `--json`.
- f719ada: `mend embed` prints a one-use link that shows a session's page inside another tool's
  frame.
- e37958f: Add `mend node` CLI and daemon (`pair`, `up`, `status`, `revoke`) for running workspaces
  locally on a paired computer's Docker daemon over `sealant.node.v1`, plus the Compute settings
  page (`/settings/compute`), per-session compute placement picker, and session compute badge in the
  web app.
- 11a7b4d: Send steers your running turn by default. A message you send while your own turn runs
  goes into that turn; otherwise, or with the setting off, it starts your next turn.
  `mend message <session> <text>` sends one message that way and prints what Mend observed.
  `mend settings` shows your settings, and `mend settings send-steers on|off` changes the one that
  decides it.
- 36e162f: A new install serves several organizations, and only an operator creates them.
  - `mend server setup` on a fresh install writes `MEND_TENANCY=multi` (with
    `MEND_CAPTURE_REQUIRE_SIZES=true`). `--tenancy single` still declares one organization. An
    install that never declared tenancy stays `single` across reruns and upgrades. The Nix module,
    with `tenancy` unset, picks `multi` on its first start when the install has no data and runs
    this version or later, and `single` otherwise, and keeps that choice in `<stateDir>/tenancy`.
  - Several organizations on one Mend belong to one business. The multi mode gate no longer asks for
    `MEND_SOURCE_POLICY=tenant`, so Mend's own git still reaches a Git server on your LAN or
    tailnet, and `--tenancy multi` no longer writes it. A `public` exposure still needs it, and
    `--exposure public` still writes it.
  - A first start with no account yet is no longer refused in `multi` for having no operator: the
    first account to register becomes the operator.
  - `MEND_ORGANIZATION_CREATION` defaults to `operator`. An operator sees "Create organization…" in
    the web app's organization switcher and owns what they create; everyone else is refused, as
    before. `anyone` lets every signed-in person create one. `GET /api/organization` gains
    `organizationCreation`, and Settings → Server names it.

- d73a9c5: A recipe runs whoever added or changed it. The preview starts after a turn that changed
  the worktree, with no Start first, and runs as the turn's sender, so a steerer's turn runs on the
  steerer's login. A running preview whose command, `cwd`, `env` or `depends` the turn changed
  starts again from the file. A restart replays the attempt it replaces, whoever asks. The lines
  `recipe not approved · the owner's Start runs it` and `recipe changed · the owner's Start runs it`
  are gone, and `mend service restart` no longer says a restart ran an approved version. Migration
  `0170_drop_recipe_approvals` drops the `recipe_approvals` table and each attempt's launch source,
  and records a turn that was refused for want of an approval as skipped, so it starts nothing after
  the upgrade.
- 28ee7dd: Add unplanned offline paired-computer takeover (`POST /api/sessions/:id/takeover`,
  `mend takeover`, `mend move --takeover`, and the web/phone offline banner and confirmation dialog)
  plus wake-up split-brain fencing, non-destructive preservation of unsaved tail edits, and recovery
  UI (`Export as branch` and `Discard`).
- baeaae3: Each organization chooses where its new sessions run. The operator declares where
  sessions may run on the server with `mend server setup --session-runtimes docker,boat`
  (`MEND_SESSION_RUNTIMES`), and `--session-runtime` names what an organization gets until it
  chooses. An organization's owner picks this server's Docker or Boat in Settings · Organization ·
  Defaults; members see the choice, and the audit log records each change. New worktrees use the
  organization's choice; existing worktrees keep the runtime they were created with. A server set up
  before this change offers the one runtime it had and behaves as it did. New projects created in an
  organization on Boat start on Ubuntu, the hot pool warms standbys for the organization's runtime,
  and the host's user-namespace check runs whenever the server offers Docker sessions.
- 106221d: An organization's owners can rename one of its folders
  (`PUT /api/organization/folders/:id/name`), with the same name rules as creating one. The folder's
  files stay where they are, and projects keep the mount name they chose for it. The audit log
  records the rename.
- a51a7a0: An organization's owners can now rename it with `PUT /api/organization/name` and a
  `name`. The name follows the same rules as creating an organization, and each refusal has its own
  tag: `OrganizationNameEmpty` and `OrganizationNameNotAllowed` (422), `OrganizationNameTaken` (409,
  any letter case, across the server). A member is answered 404. The rename is recorded in the
  organization's audit log as `organization.renamed`, the same entry the operator's rename writes.
- 1826a48: Sessions on a paired computer can now reach linked server project resources (such as
  databases) over an encrypted tunnel, using the same resource names as server sessions. Servers
  without a configured resource gateway now refuse paired-computer launches that depend on project
  resources instead of starting without them.
- a8ea15c: Your automation switches (description and tour, suggest fixes, name the session, land
  when a turn completes, background sessions) are now yours alone. Nothing fills them in from your
  organization or the server any more: the organization's and the server's automation defaults are
  no longer read.
  - On upgrade, every switch left on Inherit becomes the value it resolved to then, so your sessions
    keep doing what they did. If you are in several organizations, the one Mend showed you first
    (the one you last switched to) decides.
  - `GET /api/me/automation` answers `{ own, effective }`, both plain `true` or `false` and the
    same. `inherited` and `inheritedFrom` are gone.
  - `PUT /api/me/automation` takes all five as `true` or `false`. A `null` (Inherit, from an older
    client) is refused with 400 `AutomationInheritRemoved`, naming the switches, and nothing is
    saved.
  - In the web app, your own switches are On or Off with no Inherit. The organization's Defaults
    page no longer shows automation switches, and Instance · Defaults, which held only those, is
    gone.
  - A project's own Inherit · On · Off still sits above yours; on Inherit it follows your value.

- 55541dd: On a server running `MEND_TENANCY=multi`, anyone signed in can now create an organization
  with `POST /api/account/organizations` and a `name`. They become its owner and only member, and
  the sign-in that asked switches to it. The organization starts with no projects, and its settings,
  runtime and starting image are the server's until an owner sets its own.
  - A refused name answers with its own tag: `OrganizationNameTaken` (409, any letter case, across
    the server), `OrganizationNameEmpty` or `OrganizationNameNotAllowed` (422, too long or a control
    character).
  - `GET /api/organization` gains `canCreateOrganizations`, so a client offers creating only when
    this sign-in may. An access key never may.
  - An operator who wants to keep creating organizations to themselves sets
    `MEND_ORGANIZATION_CREATION=operator` (default `anyone`). People are then refused, and
    `mend operator org create` works as before.
  - A single-tenant server is unchanged: nobody creates a second organization.

- 412d615: Per-person workspaces run on Kubernetes (the runc runtime) and on nix images. Mend no
  longer rules out a Kubernetes deployment, the `k8s` and `k3s` runtimes or nix images before it
  asks Sealant; Cloudflare sandboxes still take one person. Per-person workspaces need Sealant
  0.40.0 or later. With an older Sealant, on any runtime, every new worktree runs with a shared home
  and the session says why, and a worktree that already ran per person is refused, naming the
  Sealant version it needs, until Sealant is upgraded. The image check finds `sudo` only when it is
  setuid. When Sealant could not check an image, the launch is refused with words to try again, Mend
  records "the image could not be checked" without replacing an answer a per-person workspace
  confirmed, a new worktree's next launch runs with a shared home, and a shared launch checks the
  image again after a day. Migration 0138 takes out of each recorded "no" the reasons only
  Kubernetes caused and the owner-map refusals an older Sealant gave for an image it had not
  checked, and drops a "no" left with none, so the next launch on that image checks again.
- ae9dce8: Add planned session moves between a paired computer and the Mend server
  (`POST /api/sessions/:id/move`, `mend move`, and the web Move session dialog across desktop and
  phone), plus a home-uplink capture policy that caches bulk dependency data locally on paired
  computers while keeping small captures and final flushes unthrottled.
- ebdc7c3:
  `mend server setup --preview-domain <domain> --preview-certificate <file> --preview-key <file>`
  has the edge serve live previews, each at `https://<label>.<domain>`, on a registrable domain
  other than Mend's. The packaged edge cannot issue a wildcard certificate, so you supply one for
  `*.<domain>` and its key, issued elsewhere over DNS-01. Each run checks that the certificate names
  `*.<domain>`, that the key is its own and that the edge's own container loads them, then copies
  both into the install; to serve a renewed certificate, replace the files and run
  `mend server setup --yes`. Setup refuses a domain that is Mend's host, sits above or below it, or
  shares its registrable domain, and says whether the preview gateway answered and where a name
  under the domain resolves. The gateway's port is published on 127.0.0.1 only. The edge logs no
  path, query or `Referer` for preview hosts, because the sign-in exchange carries a ticket in its
  query. `mend operator exposure` lists the new `preview-gateway` item; state what you checked from
  another network with `--declare preview-gateway`, which a public install needs before setup turns
  previews on. `--no-preview-domain` turns previews off.
- 5c4709b: `mend server setup --preview-tailnet` serves live previews on your tailnet, with no edge
  and no domain: each at `https://mend-preview.<tailnet>.ts.net:<port>`, a port each from
  `--preview-tailnet-ports` (default `20001-20016`), given when a preview is first opened, under one
  Tailscale Service, `svc:mend-preview`. Setup reads the name from `tailscale status` on the machine
  that runs Mend, and refuses when Tailscale is not running there, when MagicDNS is off, or when the
  Docker engine is on another machine. Mend's own URL must be https first: serve its web port with
  `tailscale serve --bg --https=443 http://127.0.0.1:3105` and add
  `--url https://<this machine's MagicDNS name>`; setup now accepts that one https `--url` on a
  loopback `--bind`, this machine's own `ts.net` name. The gateway's port is published on 127.0.0.1
  only. A port goes to another preview once its own has had no open connection for 24 hours, and the
  new preview's first open asks the browser to clear what the earlier one stored there. A server
  image from before these previews is refused before anything is activated: upgrade the server
  first. Mend's container cannot reach `tailscaled`, so setup prints the `tailscale serve` command
  for each port and never runs it: on the run that turns previews on, with the Service's endpoints
  and the six things to turn on in Tailscale; on later runs, only the ports to add or take off,
  against what `tailscale serve status` showed when it could be read, else against the ports saved
  last time. Setup says when it observes Funnel on for one of these ports. Refused with
  `--exposure public`. `--preview-tailnet` replaces a preview domain and `--preview-domain` replaces
  the tailnet; `--no-preview-tailnet` turns previews off and prints the commands that take their
  ports off. `mend operator exposure` lists `preview-gateway` as open until you check from a device
  on the tailnet and one outside it, then `--declare preview-gateway`.
- 5fddbc6: A process's output now has a live stream, `GET /api/processes/:id/logs/stream`: each
  chunk arrives as the process prints it, read from the platform's output journal, and a process
  that already ended replays what it printed and then says how it ended. `mend logs --follow` and
  `mend service logs` read it instead of asking the server for a new page four times a second, and a
  Service's log in the web app reads it instead of every two seconds. A dropped stream carries on
  from the last chunk it delivered, so nothing is printed twice. With `--follow`, `--from` and the
  "next sequence" it prints count that journal; a server older than the stream is still followed
  page by page. Each account may hold 24 log streams (`MEND_BUDGET_ACCOUNT_LOG_STREAMS`).

  A terminal that reconnects now carries on where it was: `/api/tty` names the journal sequence of
  each output frame (`{"t":"seq"}`, before the bytes), and the web app, the phone and the VS Code
  extension attach again from the next one, keeping the screen as it is instead of clearing it and
  replaying the whole session.

- 7eb0846: Project secrets refuse the names of provider logins, in any case: `ANTHROPIC_API_KEY`,
  `ANTHROPIC_AUTH_TOKEN` and `CLAUDE_CODE_OAUTH_TOKEN` for Claude, `OPENAI_API_KEY` and
  `CODEX_API_KEY` for Codex. A new secret, a rename to one of these names and a `.env` entry are
  refused with words that point to Settings → Connected accounts, and `mend env load` and the web
  app's Add variables load the rest of the file. A secret stored under one of these names before is
  kept and still reaches sessions as it did. Its row in the web app and in `mend env show` asks you
  to rename or remove it, and it cannot take a new value.
- 897cb1d: Stop previews after 30 minutes without admitted application requests and show why they
  stopped. Opening an idle preview shares one start across visitors, runs recipe setup and
  dependencies as the last starter, and holds the request until ready. Configure the idle duration
  with MEND_PREVIEW_IDLE. A person's Stop stays in force. Co-located workspaces wake without an
  agent. When a capture-backed workspace has ended, the preview page asks you to resume the session
  in Mend.
- 70e9091: A recipe Service gets each of its `depends` as `MEND_SERVICE_<NAME>_HOST` and
  `MEND_SERVICE_<NAME>_PORT`: where that dependency answers inside the workspace, `127.0.0.1` or,
  for an `address = "docker"` one, the host Mend reaches it on. `<NAME>` is the recipe name
  upper-cased, each character outside `A-Z0-9` an `_`; two dependencies that give the same names
  refuse the recipe, and a recipe's `env` cannot set them. The attempt records which dependencies it
  started with, never their addresses: a restart binds the same ones at their addresses then,
  whatever `mend.toml` says.
- 2fecc3b: A recipe now has a digest: a hash of its command, `cwd`, `env`, each dependency's own
  digest and the `[setup]` it runs, never its port, `ready`, `host`, `address` or `browserScheme`.
  `GET /sessions/:id/declarations` shows each recipe's digest. An executor replacement starts each
  recipe again as the person who last started it.
- 279de2c: `mend.toml` recipes take `cwd`, `env`, `ready`, `host`, `address` and `depends`, and the
  file takes a `[preview]` table. Mend 0.37 is the first server that reads them; an older server
  ignores them and runs the `command` at the repository root. A recipe runs in
  `/workspace/repo/<cwd>` with its `env`, then `PORT`, then `MEND_PREVIEW_URL` when its preview has
  an address. `ready = { http = "/", timeout = "2m" }` waits for any HTTP answer, over TLS for an
  `https` Service, and the background probe keeps that rule. `host = "preserve"` keeps the preview's
  host on its requests. `address = "docker"` marks a port Docker publishes, which Mend dials
  port-scoped. `depends` starts the recipes it names first, and waits for one already running to
  answer. A start runs to its end on the server whatever happens to its request;
  `mend service run <name> --wait` follows it dependency by dependency
  (`GET /sessions/:id/services/starts/:startId`). A bad key refuses that recipe alone and names the
  key, and the file's other recipes still run; a key Mend does not read is ignored and listed.
  `GET /sessions/:id/declarations` answers the file read whole. A restart replays the attempt's
  command, directory and environment rather than the file. `mend service init` proposes
  `browserScheme`, `cwd`, `address` and `[preview]`.
- 70e9091: `mend.toml` takes a `[setup]` table: `run`, shell commands a recipe start runs first, in
  order, at the repository root, and `inputs`, files whose contents decide when they run again.
  Setup runs before `depends` and the Service, as the person the Service runs as and with the same
  identity, once per worktree (or per workspace in a captured one) and fingerprint: a done stamp
  skips it, and a changed step, input or workspace image runs it again;
  `mend service run <name> --setup` runs it anyway. One start at a time runs it in one place, and a
  run whose claim lapsed is stopped before another starts there. An input is read only as a regular
  file inside the repository, as the person in a captured workspace, and only its hash is kept. A
  failing step, or one past 30 minutes, stops the start with the step and the end of its output;
  your next start runs it again, a start Mend makes on its own does not. A Stop during setup ends
  it, `mend service stop <name>` included before the Service exists. A bad `[setup]` refuses no
  recipe: a person's start goes on without it and says so, an automatic one is refused. A restored
  workspace runs setup at its first start; nothing is shared across workspaces yet.
  `mend service run --wait` shows setup's steps, and `mend service init` writes a `[setup]` from the
  root's lockfile. Mend 0.37 is the first server that reads `[setup]`.
- 9f1efa9: Removing a worktree or a project follows one rule set, and every client reads one
  refusal. A refusal is a 409 `RemovalRefused` that lists every blocker at once: a session live or
  starting, in the worktree or holding or linking it, a process or Service still running, a Service
  setup that has not ended, a workspace still saving, a change not on origin, repositories nested in
  the worktree, declared resources, or another removal under way. Only the change's owner, the
  person whose session started the worktree, removes it; anyone else, an organization owner
  included, gets a 403 `RemovalForbidden` that names the owner. A worktree from before this release
  whose first owner Mend cannot prove keeps the earlier rule in the web and the CLI, and T3 Code
  refuses it. Force lifts only work that is not on origin, never running or unsaved work. In a
  project with no origin, work past the base is refused as on no remote. A change Mend cannot read
  is one more blocker, never a failure that hides the others.

  Removing a project no longer stops its sessions and Services. It is refused while any worktree,
  whoever started it, has a session live, a workspace saving or a change not on origin, and the
  refusal names each worktree and whose work it is. There is no force for a project. The web app
  shows a refused project removal instead of dropping it.

  The worktree stores its change owner (migration 0166), recorded once by its first session, so
  deleting that session no longer hands the change, and the right to land it, to whoever owns the
  next one. Existing worktrees keep the owner landing has used until now. While a removal checks or
  deletes, nothing new starts there: no session, shell, Service, forward, added repository, standby
  or resource declaration, and every route that can start work answers `RemovalInProgress`. A
  deletion runs to its end even when the request goes away.

  T3 Code can now delete a thread's worktree and remove a project, behind its own confirm dialogs,
  and Mend's refusals apply. The gateway never passes T3 Code's force on.

- 94b8aba: A resource a member adds is the project's, with no proposal or approval.
  `mend resource add` adds a preset or an image and prints the image pinned to the digest its
  registry serves. `mend resource add <name> --from-file --worktree <w>` adds that worktree's
  `[resource.<name>]` table from `mend.toml`. The person who added a definition, the project's
  creator or an organization owner replaces or removes it. `mend resource approve`,
  `mend resource remove --proposal` and the `proposed by`, `waiting for approval` and `approved by`
  status words are gone; a definition reads
  `@db · postgres 17 · project · added by Maria · not started`. Migration
  `0173_drop_resource_approvals` keeps each definition's pinned image on its own row and drops the
  `resource_approvals` and `resource_proposals` tables, open proposals with them. A definition that
  no manager approved, which never ran, is removed; add it again.
- fbd4185: A review can now cover a chosen range of checkpoints, start where you last sent comments,
  and a person can reply to a comment. The agent's answer to comments you sent shows under each of
  them.
  - `POST /api/changes/:id/reviews/open` takes an optional `range: { from, to? }`. `from` is `base`
    (the whole change), `last-review` (the checkpoint where you last sent comments on this change,
    else the base) or a checkpoint of the change's worktree; `to` is a later checkpoint, or left out
    for the change as it stands now. A range Mend can't open answers 422 `ReviewRangeRefused` with a
    `reason`. The answer adds `range.kind` (`whole`, `since-last-review` or `custom`) and
    `lastReview`. With no range, a review opens exactly as before.
  - A review that starts after the base lists the whole change's files it doesn't touch as
    `unchangedInRange`.
  - `POST /api/changes/:id/comments/:commentId/replies` keeps a reply one level under a comment. A
    reply goes to the agent with the next comments you send, like any comment.
  - `GET /api/changes/:id/comments` lists each comment with its `replies`, the agent's `answers`
    (the turn a send started, its last message, and whether the code the comment points at changed,
    at which checkpoint), and `sentInTurn`. Replies are never listed as comments, so older clients
    see only comments, as before. With `?sliceId=`, each comment also says where it now sits on that
    review (`placement`): the same lines, moved lines, the lines that replaced its own, or no longer
    placed.

- c12d825: Mend reads what each runtime supports from Sealant, and adapts to where an organization's
  sessions run (SLNT-795).
  - **The environment pickers show what can run.** In an organization whose sessions run on Boat,
    the organization, project and instance environment pickers show Arch, Fedora and custom images
    as unavailable, with Sealant's reason. Saving one is refused with the same reason, from the web
    app, the CLI or the API. An organization on this server's Docker sees no change.
  - **An environment saved earlier is kept.** An Arch environment in an organization that moved to
    Boat is shown as not runnable there, with what to pick instead. Mend never changes it.
  - **A Service on a port the runtime holds is refused.** Declaring a project Service on port 8080
    in an organization on Boat is refused when it is saved, and so is running or adopting one on
    that port in a Boat session from the web app or the CLI, instead of failing once it starts.
  - **Server folders and hot sessions say what Boat does.** A project's server folders say that its
    Boat sessions start without them, and its ready workspaces setting says that Boat bills an idle
    VM.
  - **New projects follow the report.** A new project starts on the environment its organization
    inherits, or on the first family the runtime runs when that one cannot run there.
  - **`GET /api/organization/runtime`** answers, for the caller's organization, where its new
    sessions run and what Sealant says that runtime supports, or that Sealant could not be read.

- 374094f: Before an owner changes where an organization's new sessions run, Mend lists what the new
  runtime would not run, from Sealant's report: the organization's environment, projects whose
  environment it cannot start, Services on a port it holds, and server folders it cannot bind. Other
  members' private projects are counted, never named. The owner can move the environments to one the
  runtime runs in the same step, or switch without moving anything; the list then stays on Settings
  · Organization · Defaults with the same move. Each move is in the audit log. Clients read the list
  at `GET /api/organization/settings/session-runtime/impact` and move with `moves` on
  `PUT /api/organization/settings/session-runtime`; a request without `moves` works as before.
- 2aade24: Mend's server keeps each person's saved layouts of a workspace's tiles (ADR 0026,
  "Layouts"), for the new web app's layout menu. A saved layout is the account's own and shows in
  every workspace.
  - `GET /api/me/layouts` lists them, oldest first. `POST /api/me/layouts` saves `{ name, layout }`,
    `PATCH /api/me/layouts/:id` renames one and `DELETE /api/me/layouts/:id` removes it.
  - A layout is a versioned value (`version: 1`): tiles and splits with their sizes, and in each
    tile its kinds of tab, a conversation's place or a view by its id, never a particular session. A
    layout the server doesn't know is refused with 400 and nothing is stored.
  - A name is 1 to 48 characters with no spaces at either end, used once per person ignoring case
    (409 `SavedLayoutNameTaken`). A person keeps up to 20 (409 `SavedLayoutLimitReached`).

- e5ad70b: Create private projects without a source using `POST /api/projects/new` and reuse one
  private scratch project per person using `POST /api/projects/scratch`. Both start with a README
  commit on `main` under the creator's Git author, its name written as git stores it (the email's
  local part, then `person`, when git keeps none of it). T3 Code now offers New project and No
  project, publishes created projects before answering (when a window cannot show one within five
  seconds, the error says Mend created it and that it appears when the window refreshes), and starts
  each new scratch thread in a separate worktree. Client paths remain unavailable as repository
  sources.
- 7c0a892: A session's screen now runs for as long as the session does. In a project whose
  Environment has a screen, it starts beside the agent on every launch, so the display is up before
  the agent's first look. It no longer stops after 15 idle minutes, and it stops with the session
  and starts again when the session resumes or Mend restarts. The screen starts no browser: the
  agent opens Chromium when it needs one. A screen that fails to start leaves the agent running, and
  the session's Screen tab offers Retry.
- 3f6af3a: `mend server setup` on a terminal draws its questions: choices picked with the arrow keys
  and the details beside the focused one, a Yes / No toggle, typed answers refused under the answer
  as they are typed, and what is saved, what setup will install and the equivalent command in boxed
  notes, all in the terminal's own colours. Ctrl+C or Esc stops it and changes nothing. Scripts,
  flags, a terminal that is not a TTY and `TERM=dumb` keep the typed questions as they were. The
  guide also offers live previews on the tailnet where they can be turned on: a private install
  whose URL is https, with Tailscale's MagicDNS on.
- 428e3cb: Mend's server can report its errors, traces and logs to a Sentry project its operator
  names, and reports nothing until then. `mend server setup --sentry-dsn` turns it on for Mend's
  API, worker and t3code gateway, `--sealant-sentry-dsn` for the bundled sealant, to a project of
  its own, and `--sentry-browser-dsn` for the web app in the browser; `--sentry-environment` and
  `--sentry-traces-sample-rate` say which environment and how many traces. `mend server status` says
  where reports go. What leaves the server is scrubbed: no request bodies, prompts, agent or
  terminal output, file contents, headers, cookies, tokens or environment.
- ee38163: The Mend server can accept a session in a project that is still cloning. The session
  waits, and starts by itself when the clone finishes, with the prompt, agent, model, effort and
  worktree the person chose, as if they had started it then. If the clone fails, the session says so
  with the clone's reason and can be started again, with nothing retyped, once the project is
  cloned. Its owner can cancel it while it waits. A session that is waiting or failed when the
  server restarts is not lost: its clone stopped with the server, so it says so, unless the clone
  had already finished, in which case it starts once. The API is `POST /api/queued-sessions` with
  the adoption's id, then `GET`, `POST …/start` and `DELETE` on `/api/queued-sessions/:id`. No
  client offers it yet; the new web app's New session screen will. Starting a session in a project
  that is already cloned works as before, from every client.
- ca77d85: `mend server setup` now sets up Boat sessions itself. Give it the Boat deployment with
  `--boat-deployment-id <id>`, pipe the Boat API key with `--boat-api-key-stdin`, and pass the two
  public addresses Boat VMs dial (`--session-endpoint-url`, `--blob-store-public-url`). Setup keeps
  the key in `server.env` only. It derives the IDs Boat needs from the install, preloads the
  resource gateway that lets Boat sessions reach `@db`, and keeps all of it across reruns and
  upgrades. At the end it says whether each public address answered from the server.
  `--no-boat-resources` runs Boat without project resources, and `--no-boat` forgets Boat. Setup
  refuses `--session-runtime boat` without these settings and names what is missing, so a server no
  longer needs a hand-written Compose override to run Boat. A coding agent can follow the new
  [Run sessions on Boat](https://docs.mend.run/operate/boat/) page from start to finish.
- 5a2a942: Shared control can now go to one person. Someone who can see another person's session
  asks for it, and the owner grants or declines the ask. Only the people the owner granted it to can
  send messages and answer the agent; everyone else reads. The owner, or an organization owner, can
  take it back from a person: their waiting messages are not sent, and a turn of theirs already
  running finishes. An ask ends when the session ends.
  - `GET /api/sessions/:id/shared-control` says who holds it (`granted`), who asks (`asked`: every
    ask for the owner, only your own for anyone else), whether shared control with everyone is on
    (`everyoneSince`) and what you may do (`acts`). `POST …/shared-control/ask`, `…/withdraw`, and
    `…/people/:userId/grant`, `…/decline` and `…/take-back` each answer the same read. A step the
    session no longer allows answers 409 `SharedControlRefused` with a `reason`.
  - Sessions carry `sharedControlUserIds`, the people granted it, and the inbox row of your own
    session carries `sharedControlAsks`.
  - A message from someone steering whose own login is missing, expired or not chosen is refused
    with `login: { provider, state }` beside the words, so a client can offer connecting it again.
  - The switch for everyone is unchanged: `mend session share <session> on` lets everyone who can
    see the project steer. `off` now also ends every grant, so only the owner steers afterwards.

- 2b2279c: Add read-only server previews for stopped and paired PC sessions (`Preview on server`,
  automatic and manual capture refresh without taking the worktree write lease, and shared-project
  teammate viewing without workspace lending), and expose `@sealant/sdk` paired-node tunnel client
  APIs.
- 4b7c3f6: Settling a thread in T3 Code can now stop its Mend session too. Turn on **Settings →
  Sessions → T3 Code → Settling a thread stops its session**; it is off by default and kept per
  person. The session stops as Stop does, with its work saved, so an idle session no longer waits
  for the idle stop once you have put its thread away. A settle is still refused while the agent is
  working.
- 5586c79: `mend stop` now stops the workspace and its Services too when no other session is running
  in that workspace, once the session's work is saved. When another session is running there, only
  your session stops, and `mend stop` says which session keeps the workspace running.
- 3eb75ff: Mend's web app is the new one, in the Sheet design. `mend server setup`,
  `mend server upgrade`, the Helm chart's `mend-web` image and every preview now serve it, at the
  same address and port, 3105. Nothing to migrate: your sessions, projects, settings and sign-ins
  carry over, and links from the CLI, Slack, VS Code, pull requests and invitations open the
  matching page.

  What you will see:
  - The sidebar is the inbox. Sessions sit under Waiting on you, To review, Running, Snoozed and
    Done, in place of the Now page's Needs you, Ready to review and Settled.
  - A session is a workspace of tabs and tiles: the conversation, Change, Checks, Record, Details,
    Terminal, Screen and Preview open side by side and keep their layout.
  - Each setting has one home, under your account, this browser, the organization, a project or the
    server, and Settings no longer offers an Inherit choice. Your agent logins and Git are under
    Agent logins and Git; your links to Slack, Executor and Doppler under Connected apps.
  - Slack's `settings` reply links to Settings → Connected apps, where your own default project is.
  - The desktop app shows the same web app.

  The old web app is gone from this release; there is no switch back inside it.

- 9ce2d4e: The web app no longer re-reads what is in motion on a timer: it reads it again when the
  server says it moved. A clone's progress, a session queued behind a clone, a workspace's Services
  and previews, a screen and its log, who holds a screen, a session's Executor calls, the line
  saying what a turn waits for under shared control, a project's ready workspaces, a Boat key's full
  check, and whether your computer's key is connected for Git access all update the moment they
  change, with no request every few seconds while a page is open. `GET /api/events` carries seven
  new pointers for them (`screen`, `executor-call`, `conversation-wait`, `hot-workspaces`,
  `adoption`, `queued-session` and `boat-key`), each reaching only the people who can see what it
  points at; older clients ignore them.
- f8410fb: A project's workspace image is now its own copy. When a project is created it copies its
  organization's starting image, and from then on the image is the project's: changing the
  organization's starting image changes the projects created after it, not the ones that exist. An
  organization's starting image is likewise its own copy of the server's, taken when the
  organization is created.
  - On upgrade, every project and organization that followed a level above keeps what it resolved to
    then, as its own copy: no session's image changes. A Boat server's organizations keep Ubuntu.
  - A project's `workspaceImage` and an organization's `workspaceImage` are never `null` in the API.
  - `PUT /api/projects/:id/workspace-image` with `{ "workspaceImage": null }`, which older clients
    send for "use the default", saves a copy of the organization's starting image as it is now. The
    organization's `PUT /api/organization/settings/workspace-environment` (and
    `/organization/settings`) with a `null` image saves a copy of the server's.
  - Changing an organization's starting image no longer rebuilds any project's ready workspaces.
  - In the web app, a project's image always reads `set for <project>`, and `reset` copies the
    organization's starting image. The organization's environment page has no "Follow the instance".

- a010604: `mend server setup` takes `--workspace-image-keep <n>` and
  `--workspace-image-min-age <hours>`: how many workspace images the bundled worker keeps with no
  workspace on them, and how long it never removes a new one. They stay across reruns and upgrades,
  `default` goes back to sealant's own (10 and a week), and `mend server status` prints the values
  in force. Unset, nothing changes.
- 0686543: A session's workspace now has a memory limit, so one session can no longer use all of the
  server's memory and stop it for everyone. On the Docker install each workspace gets half of the
  machine's memory (at least 2 GiB, at most 16 GiB) and its Docker service a quarter (at least 1
  GiB, at most 8 GiB). When a workspace reaches its limit, the kernel stops a process inside it, and
  the turn it happened in says "The workspace hit its memory limit" and what was stopped: the agent,
  or a process in the workspace, most likely a command the agent ran. When the agent itself was
  stopped, the session's line says so instead of an exit code.
  `mend server setup --workspace-memory` and `--workspace-docker-memory` take `auto`, `none` or a
  size such as `6g`.
- c416f75: An agent in a session knows where Mend's web app is. Every process in a workspace gets
  `MEND_ORIGIN`, set to the server's `APP_URL`, with or without a session channel, and the workspace
  note in `~/.claude/CLAUDE.md` and `~/.codex/AGENTS.md` tells the agent to link people there when
  they need to do something in Mend itself, such as adopting a project. A resource can still be
  named `app`, `origin` or `web`.
- dd93972: Mend says when a worktree's files change, and lists what changed. `GET /api/events` now
  carries a `worktree-capture` pointer, naming the worktree and its project, each time a new capture
  becomes the head of the worktree's capture chain.
  `GET /api/worktrees/<id>/changed-files?from=start` lists every file that differs between what the
  worktree started from (a handoff's files included) and its latest capture; `from=base` compares
  with its base commit instead. Each file has its path, whether it was added, modified or deleted,
  its mode and size, its git blob id before and after, and a symbolic link's target. A rename is a
  delete and an add. Submodules, and paths a raw read would refuse, are listed as skipped. The
  answer names the capture it read, so a file fetched with
  `GET /api/worktrees/<id>/raw?capture=<that capture>` has exactly the blob id listed. A listing
  stops at 20,000 files and says it was cut. Both need only the read access the worktree's other
  reads need.

### Patch Changes

- 4b58b0d: An access key never acts as the operator, even when its account is the operator's. Every
  operator route answers it `403 AccessKeyRefused` ("An access key cannot perform operator
  actions"), and the machine's settings, host-path mounts and other operator-only endpoints answer
  it `404`, as they answer anyone who is not the operator. Before, an operator's key could create
  and rename organizations and grant ownership.
- 211a430: An access key never changes who owns an organization. An owner's key that tries to make a
  member an owner, change an owner's role or remove an owner gets `403 AccessKeyRefused` ("An access
  key cannot change who owns this organization"), and nothing changes. Before, an owner's key could
  promote a member to owner, and the promotion stayed after the key was revoked. Signed in, an owner
  still makes these changes, and a key can still remove a member.
- bed9747: `mend acp` sends the exit code Codex recorded for a command with its tool call, as
  `rawOutput.exitCode`, so a tool can say how the command ended: the pi extension shows
  `Command exited with code 2` under a failed command, as pi's own shell does.
- 2e6867e: A first prompt through `mend acp` (bb, Paseo, pi, or any ACP client) now waits for a slow
  workspace instead of failing. When the handed-off session's workspace took longer than 30 s to
  come up, as it can on Boat, the prompt was refused with
  `This session has no live conversation; resume it first.` and the agent never started. Now the
  prompt shows `Waiting for the session's workspace to come up`, starts the agent once the workspace
  is up, and sends the prompt. Stopping it while it waits stops it there.
- 5e4692f: `mend acp` no longer exits when git stops before reading its input, for example when the
  live copy's ignore check fails. Before, the broken pipe became an uncaught exception that ended
  `mend acp` and the tool's chat with it. Now the ignore check fails with git's own words, and the
  live copy leaves those files alone as it already does when the check fails. An ACP handoff whose
  copy process exits early now reports its exit code instead of taking `mend acp` down.
- a0c5b18: Keep starting and running agent turns moving when background reads exhaust a person's
  normal sealant request allowance. Protocol input, output and live record reads use interactive
  allowance until the turn completes or stops. Idle sessions and background work keep normal
  priority.
- a07fe90: A session survives gaps in its agent's recorded output, long restarts and huge tool
  results:
  - When records of the agent's output are missing (its journal rotated them away), Mend no longer
    joins the half line before the gap to the half line after it and reads the result as something
    the agent said.
  - After a restart whose replay lost the start of the output, a Claude or Antigravity session takes
    its next message instead of answering "already has a turn in progress" for good. When a turn was
    still running and the lost output could have held its words, Mend starts the agent again on the
    same conversation rather than guess whose words they were.
  - A restart of a long session comes back in seconds: replayed items are no longer written to the
    database once per output record.
  - A tool result too large for one live event no longer breaks the conversation's live stream; the
    page reads the stored item instead.
  - An Antigravity session goes back to its own model and effort on a turn with no choice after a
    restart, a Claude model or effort change fails at once when the agent has already exited, and
    the t3 gateway catches up on what it missed when it follows a conversation again after a stop.

- c93f23b: Mend now reads what Codex, Claude Code and Antigravity write, and their own conversation
  files, through declared schemas instead of hand-written checks. It stays as lenient as before: a
  field an agent adds is ignored, a field with an unexpected type reads as absent without hiding the
  fields beside it, and one malformed entry in a list is skipped while the rest are kept. Nothing a
  person sees changes.
- 5c93b75: A connected Antigravity login keeps starting new sessions past its first hour. The server
  bundle now carries the Antigravity CLI that sealant's keep-fresh sweeper runs to refresh the
  login, so new and running Antigravity sessions get a fresh access token instead of the expired
  one. A login Google refuses to refresh reads "reconnect needed" in `mend accounts`.
- a753ea1: An Antigravity session now switches between a terminal and a conversation and keeps its
  conversation, as Claude Code and Codex sessions do: "Continue as a conversation" on the web, the
  phone's pickup, and `mend attach`, `mend resume` or the dashboard's `a` on an Antigravity
  conversation. agy has no hooks, so in a terminal Antigravity session the web composer still says
  to type in the terminal. The turns typed there stay in Antigravity's own conversation but don't
  show on the web, and the session's conversation says so once Antigravity has run in a terminal. In
  a terminal, agy no longer asks whether to trust the repository, and a conversation reopened there
  no longer reads "Invalid Project".
- 8d1a066: Mend now pins sealant 0.40.0-next.975. A conversation's agent now talks to Mend over one
  held socket to its session, input and output both, instead of an HTTP request for every message
  Mend sends it beside a stream of what it says. When that socket is cut, by a deploy or a dropped
  connection, it reopens where it stopped, so nothing the agent said is lost or told twice. If it
  cannot be kept open, the conversation ends with a message saying so and its running turn is
  cancelled, instead of reading "running" until someone presses Stop. A turn sent to an agent whose
  session has already ended fails at once, with the platform's reason. Mend's calls to sealant for
  every person now share one connection, each call still made as the person it is for.
- 9c6b28e: `mend server setup` no longer asks for a Boat deployment ID. Boat has no such thing to
  look up: the value is only the name Mend labels the server's Boat VMs with, so setup now derives
  one from the install. Setting up Boat needs just the API key (`--boat-api-key-stdin`) and the two
  public addresses. `--boat-deployment-id <name>` still picks the name yourself, and a server that
  already has one keeps it.
- b648a32: New projects on Boat start with Docker inside the workspace turned on, as on Docker. A
  Boat session runs `docker run`, `docker build` and `docker compose` in its VM, with images from
  Docker Hub directly. Mend no longer turns a Boat Docker refusal into "Boat does not support it". A
  refusal from Sealant reads `launch refused · Docker · …` on every runtime. Existing projects keep
  their environments. This needs the Sealant release with Docker on Boat (sealant-sh/sealant Boat
  stack).
- 13fe131: The Boat operating guide (docs.mend.run/operate/boat) is one guide again, for the person
  who runs the server and for an organization's owner. It covers turning Boat on, which Boat key a
  session uses (its owner's own, else the organization's, else the server's) and how the session
  says so, a person's own key, creating a key with the permissions Mend needs, what each kind of key
  bills, checking a key and the full check, where each organization's sessions run and what Boat
  cannot run, hot sessions, the idle stop, images and saved snapshot slots, removing or replacing a
  key, and troubleshooting. The server environment reference lists every Boat setting in
  `server.env`, and the CLI reference no longer suggests reading a Boat key from a file. A test
  checks every `mend` command and flag the guide names against the help catalog.
- 5cf7b29: Mend's helper runs in Boat sessions. A Boat workspace is an Ubuntu VM whose `/run` is
  mounted noexec, so the helper Mend wrote to `/run/mend/bin` could not run: Claude reported the
  mend MCP server failing with `EACCES`, and Claude's hooks, Codex's hooks, `mend service`, screens
  and git's transport over Mend failed the same way. A workspace that mounts nothing now gets the
  helper written to `/usr/local/lib/mend/bin`, with `/run/mend/bin` linking to it, so every path
  that names `/run/mend/bin` keeps working.
- 3f2026a: Sessions on Boat start on a host that refuses unprivileged user namespaces (Ubuntu
  24.04's default). Mend checked the host's kernel before every launch and refused with
  `the server's host refuses user namespaces · no workspace can start`, but a Boat session runs in a
  Boat VM whose image carries its own Docker engine; the host's Docker only builds images and runs
  resources, which need no user namespaces. A session whose worktree runs on Boat now skips that
  check, and Docker sessions keep it. `mend server setup` no longer asks "Allow them now?" or says
  sessions cannot start when this install's sessions run on Boat; when Boat is set up and the guide
  can still move sessions to it, the question waits until the answers say where sessions run. The
  machine view, `mend doctor`'s workspaces line and `mend server status --json` say nothing of the
  host's user namespaces while new sessions run on Boat.
- 76e6b01: A person can connect a Boat key of their own, in Settings, Account, or with
  `mend boat connect --mine`. The Boat sessions they start in their active organization then run in,
  and are billed to, their own Boat account. A Boat session uses its owner's own key, else the
  organization's, else the server's, and records which one decided when its workspace was created:
  the session details in the web app ("Runs on") and `mend sessions` show it, and steering by
  someone else never moves it. Only the person reads, checks, replaces or removes their own key
  (`GET|PUT|DELETE /api/me/boat-key`, `POST /api/me/boat-key/check`; an access key cannot connect or
  remove one). Owners see which members have their own key on the organization's Boat page and in
  `mend boat status` (`peopleWithOwnKeys`), never its details. Mend keeps no standby workspace on a
  person's own key. Removing it drains any standby there first and is refused with a count while a
  session's VM holds the account, as removing the organization's key is. The create-key command for
  a personal account now names `--org personal`, so Boat makes a personal key even when the Boat
  CLI's active wallet is an organization.
- 289b75a: Removing an organization's Boat key no longer waits on the standby workspaces Mend keeps
  for hot sessions. `mend boat disconnect` and `DELETE /api/organization/boat-key` first stop the
  standbys Mend started in that Boat account, keep new ones out of it, and then ask Sealant to
  remove it. The answer says how many standbys were stopped (`removal.standbysDrained`, also in the
  audit log entry), and the standbys warm again where the organization's sessions run now. A removal
  is refused only while a session's VM or an image build still holds the account, with that count;
  nothing changes then, and the standbys warm again in the account. Two removals at once are done
  once: the second reports no removal of its own.
- fa09307: A Boat session in one shared home starts when its owner has dotfiles turned on. Mend sent
  the dotfiles with the workspace create as archives, which Boat refuses, so the session failed to
  start. Mend now sends none on Boat when the session shares one home: it starts without them, and
  the session reads `dotfiles · repo not applied` or `dotfiles · snapshot not applied` with the
  reason. Sessions that run each person as their own user, the default, still apply them on Boat,
  and Docker sessions are unchanged.
- 289b75a: A standby workspace on Boat now ends when Mend stops it. Mend used to stop a standby the
  way it stops a session, asking Sealant to save its last changes first, but a standby holds no
  worktree, so Mend never accepts anything from it, and Sealant kept its VM running and billed with
  no end. This happened whenever the pool shrank: hot sessions set lower, a project's environment
  changed, or the organization's Boat key removed. Mend now tells Sealant there is nothing to keep,
  but only for a standby still in the pool: once a launch has claimed it, it is stopped as a session
  is and its work is kept. A standby left in this state by an older Mend is ended on the next
  hot-session check. A standby whose end Sealant has not confirmed now counts toward the project's
  hot-session count, so no new one starts beside it.
- 5218dc3: On Boat, terminal sessions stop after 15 idle minutes, as agent sessions already do. Each
  Boat session is a paid VM, and a shell left open kept its VM running. A terminal session is idle
  when no client is attached to it, nobody typed into it and it printed nothing new for
  `MEND_PROTOCOL_IDLE_STOP_MINUTES` (15 by default; 0 turns it off). Containers and background
  processes in the workspace do not count. It stops the way Stop does and saves its work first. It
  reads `idle · stopped after 15 min · resume to continue` for an agent, and names `mend resume` for
  a shell or `mend resume --with shell` for a `mend run` command. On Boat, a shell tab left open in
  a conversation session no longer keeps it up by itself: it holds the session only while it is in
  use the same way. Sessions on Docker are unchanged.
- 06f54e1: When the Mend server stops, the checks it runs in the background on a session's saved
  work (the read-back of a final save before it is confirmed, and the early read of a save's packs)
  now stop with it instead of running on. A background read of a save's packs that fails now leaves
  a warning in the server log instead of ending without a word. Nothing else a person sees changes.
- 10982a5: Preview images, documents and media from captured worktrees and checkpoints. Captured
  previews show the files' bytes as the agent wrote them, before line-ending and LFS filters. Mend
  prepares files up to 2 GiB in an 8 GiB disk cache, then serves later opens and seeks without Git
  or capture restoration. The limits are per API process; a default install runs one, so the cache
  uses at most 8 GiB. Preparation that takes longer than ten seconds continues in the background;
  reopen the preview once it finishes. Captured asset URLs keep their original observation when a
  newer capture arrives. Every request still checks project access.
- 247d5f5: The server can check whether GitHub accepts your Mend key before you have a project:
  `POST /api/keys/git/check` asks GitHub's SSH greeting with the key and answers `accepted` (with
  your GitHub login, or the repository for a deploy key), `refused`, `unreachable` or `no-key`. It
  never creates a key, and it checks the Mend key whichever Git access mode you use.
- 4d35fa7: A person whose default Claude login is an API key can start their first session on a
  newly built image. Until Mend has checked whether an image runs per-person users, a launch ran
  with everyone's logins in one shared home; sealant never places a key there, so the launch was
  refused with
  `Your Claude login is an API key. This workspace keeps everyone's logins in one shared home…`, and
  the check that would have answered for the image runs only in a workspace that exists, so every
  retry was refused the same way until someone else started a session on that image. While an
  image's answer is unknown, a Claude session whose launcher's default login is a key now launches
  per person, with the key in their own home, and that launch answers for the image. Only an image
  that cannot run per-person users falls back to one shared home, where the refusal and its words
  still apply. Other launches are unchanged.
- 582ee3a: A session start that dies or is shut down after its agent's terminal opened, but before
  Mend recorded it, now closes that terminal and stops a workspace nothing else names, rather than
  leaving both running until the platform's time limit. Background work on the server that fails or
  dies now writes a log line instead of stopping without a trace.
- 6100370: A Codex reply no longer repeats its opening when Codex loses the model's response partway
  and asks again. Mend used to keep the lost words, cut mid-sentence, in front of the new reply, and
  stored the reply that way. The reply now starts over in place and reads once.
- 9e57087: A Codex conversation keeps going when Codex reports an error inside a turn. Before, the
  first reconnect Codex announced ended the conversation and cancelled its turns, and a turn that
  could not connect at all read "The turn was withdrawn". Now a reconnect is a warning, and a turn
  that fails reads as failed, in Codex's own words. An error outside any turn still ends the
  conversation, now with Codex's words instead of "Codex app-server reported an error."
- be72afe: Codex conversations no longer lose or stall turns when a sub-agent runs, Mend restarts, a
  conversation changes hands or the database has a moment's trouble:
  - A Codex sub-agent's messages, streamed text and tool calls no longer show up in the
    conversation's own turn. A sub-agent's approval or question, which nobody in Mend could answer,
    is declined at once, so the sub-agent carries on and reports back instead of waiting for good.
  - After Mend restarts, a turn Codex starts on its own, such as a goal carrying on, is recorded
    with its messages and its end. Before, it was dropped.
  - When another person's turn waits for a Codex that keeps failing to say whether its background
    terminals have finished, the turn now fails with words after a minute, as it does for a Codex
    that refuses to say. Before, it could wait for good.
  - A turn that ends while the database is briefly unavailable is saved once the database answers
    again, for up to about a minute. Before, the Codex process ended and its turn was cancelled.
  - Mend now recognises a database that restarted or could not be reached as a passing failure
    wherever it retries a write. Before, a failed query reached those retries in a wrapper they did
    not look inside, so a database restart ended a running agent's process instead of being waited
    out.

- 2ffab67: Update the bundled sealant SDK and images to 0.40.0-next.868.
  - **Boat project resources work after an upgrade.** The bundle now carries Boat's resource gateway
    image, so `mend server setup --boat-resources` works on a `-next` install without building that
    image by hand.
  - **Nix workspace images build again.** sealant created no `/usr/local/bin` before installing
    Doppler, and `nixos/nix` doesn't ship one, so every Nix build stopped at that step.
  - **Boat ledger tables are dropped.** A new install no longer creates Boat's three old ledger
    tables (`boat_allocations`, `boat_executions` and `boat_observations`). An existing server drops
    them on upgrade, which deletes their old rows for good: a database backup from before the
    upgrade is the only copy. Boat runs have lived in one row per run since 0.40.0-next.863, so no
    Boat run or session is affected.
  - **sealant can hold a Boat key per organization.** sealant stores more than one Boat key, and
    each Boat run stays on the account it was created under. Mend doesn't use this yet: every
    session still runs on the install's own key.

- f22a96d: Update the bundled sealant SDK and images to 0.40.0-next.870.
  - **sealant says what each runtime supports.** sealant can now list the runtimes it launches
    workspaces on and what each one can run. Mend does not read the list yet.
  - **Some refusals arrive sooner.** A workspace Boat cannot start from (a cloned repository, or
    dotfiles sent with the create) is now refused when the workspace is created, not after the
    worker has picked it up. Mend already starts Boat workspaces from a capture, so no session
    changes.
  - **Some refusal sentences changed.** Boat's sentence for Arch and Fedora now capitalizes the
    family name, and sealant's Docker and Kubernetes refusals no longer name operator settings. Mend
    shows them as before.

- 8764aef: Update the bundled sealant SDK and images to 0.40.0-next.872.
  - **A Boat launch Boat refuses ends sooner.** When Boat refuses to start a session's VM for a
    reason no retry can change (the Boat key, its permissions, the account, billing, a plan limit),
    sealant no longer retries the create for two minutes first. Rate limits, a busy Boat and no
    answer are still retried.
  - **Image builds keep Boat's reason.** An image build Boat refuses now ends with Boat's reason
    instead of a generic one, and is rebuilt on a later launch only when a later try can pass.
  - **A Boat key without every permission Mend needs is refused when it is connected.** Mend says
    which permissions are missing and points to the command on the Boat page that creates a key with
    all of them. Nothing is stored.
  - **Whitespace around a pasted Boat key is trimmed by Sealant too.**

- 426301b: Update the bundled sealant SDK and images to 0.40.0-next.874.
  - **An organization's own Boat key is enough for Boat.** Sealant no longer needs a Boat key in the
    server's environment to keep, check or launch in a key an owner connected. The server's own key
    becomes optional.
  - **A Boat session no Boat worker could start is refused when it is asked for.** It no longer
    waits and fails later. In the five minutes after the server starts, it is still accepted and
    waits.
  - **Sealant keeps the name of this server's Boat VMs and the owner of its Boat images.** Mend's
    setup still hands them over, so a server that already runs Boat keeps recognising its VMs and
    images.
  - **Boat keys are checked again every day.** What the Boat page shows is at most a day old.
  - **An image build Boat refused for a reason a person can fix is built again once that reason
    clears,** when the key is replaced or a check shows the cause gone.

- a463a0e: Pin sealant and its public SDK to 0.40.0-next.787 so each owner has 6,000 requests per
  minute, including the existing 20% interactive reserve. Bundle the matching sealant images and
  setup assets.
- 5449663: Update the bundled sealant SDK and images to 0.40.0-next.851. Boat sessions now run in
  the VM itself on sealant's guest agent, with a root Docker daemon, instead of in a box inside the
  VM. Boat needs no inbound ports: the resource tunnel is carried over HTTPS, so set
  `SEALANT_BOAT_GATEWAY_RELAY_HOST` to the address where Mend's worker reaches the Docker host. A
  Boat session's recorder attaches through Boat's hosted control relay. Public names resolve inside
  a Boat VM, and a project's resource names still resolve through the gateway. Docker now starts
  containers in a Boat session: the VM's agent runs the bundle's own containerd, and a session is
  ready only after a real container has run. A launch no longer fails when a credential script
  finishes before its input is closed, which every Boat launch hit. A Boat launch now waits for the
  VM to become ready for as long as its two-minute budget allows, where a slow VM used to fail it
  after about 45 seconds. A stopped Boat session is drained and deleted, never parked as a snapshot:
  `SEALANT_BOAT_AUTOMATIC_PARKING` and `SEALANT_BOAT_PARKING_DELAY_SECONDS` are retired and ignored.
  sealant's API now opens a Boat session's control connection itself, with the Boat key the bundle
  already gives it. When sealantd exits during a Boat session's readiness, the launch diagnostic now
  carries the end of its output. The SDK and the bundled sealant agree on the new Boat image
  publication, whose runtime names `sealantctl` where it named `socat` and the relay before.
- 18e8ab7: Update the bundled sealant SDK and images to include automatic boat parking, and ship the
  worker's boat guest assets beside its bundle. Boat stays off by default, with no new setting or
  UI.
- d5e51df: Update the bundled sealant SDK and images to 0.40.0-next.863. A Boat session now stops on
  the same stop and recover path as every other runtime, and its VM is deleted as soon as Boat
  reports it gone, about a second after the final capture where it could take 40 seconds. A stop
  interrupted by a server restart, a kept VM, or a slow deletion is finished within a tick or two,
  however long the server's history is. A "discard unsaved and stop" that meets another stop reads
  `discarded`, never `stopped`.

  This release runs a forward-only sealant migration: Boat's three per-run ledgers become one row
  per Boat run, existing runs are carried over, and the old tables are frozen until a later release
  drops them. A server that never ran a Boat session is unaffected. An older sealant cannot write
  Boat state against a migrated database, so rolling the server back past this release needs a
  database restore.

- 3a381e8: Update the bundled sealant SDK and images to 0.40.0-next.859. A Boat session whose
  worktree uses no project resources now starts with no resource gateway, so a Boat server can run
  with no gateway host at all: `SEALANT_BOAT_GATEWAY_HOST_ID`, `SEALANT_BOAT_GATEWAY_RELAY_HOST` and
  `SEALANT_BOAT_GATEWAY_IMAGE` are optional together, and with a gateway the relay host is required.
  Resources reach a new Boat session as soon as it is linked, and come back at once after a server
  restart. One gateway host carries up to 512 Boat sessions with resources at the same time. A
  server with the Boat key serves Boat to everyone who can start sessions.
  `SEALANT_BOAT_ADMISSION_OWNER_IDS` and `SEALANT_BOAT_GATEWAY_ENDPOINT` are retired and ignored.
- f8369a4: Connect the API keys the Anthropic Console creates today. The Console now issues keys
  linked to your account and lists older keys as legacy; Mend refused every new key as "not an
  Anthropic API key". Both kinds connect in Settings and with `mend connect claude --api-key`, and
  an Admin key is still refused. Update the bundled sealant SDK and images to 0.40.0-next.821.
- 366a7b2: Update the bundled sealant SDK and images to 0.40.0-next.815, which runs Mend's own reads
  on a person's API key, keeps a key's endpoint sealed with it, and sends that key's requests to its
  endpoint alone.
- 9d3cea3: Ubuntu projects can now have a session screen on amd64. Chromium is the official
  chromium-browser-snapshots build pinned to revision 1735811, with no automatic security updates
  until the pin is bumped, tracked as SLNT-536. On arm64 Ubuntu, sealant refuses Chromium at image
  planning.

  The bundle also carries sealant's boat groundwork with boat off. There is nothing new to choose.

- 534f1e0: Read resource definitions from a live workspace immediately when starting or comparing
  resources, so editing .mend/mend.toml no longer requires waiting for the next capture.
- 0c77750: Serve current co-located worktree images, HTML, PDF, video and audio in t3code through
  device-bound asset URLs. Stream contained file descriptors with byte ranges, recheck project
  access and device revocation, and apply the same expiring grant policy to chat images. A page of
  images waits its turn instead of failing, and a stalled reader frees its slot after 30 seconds.
  Two new budgets bound open raw reads (`MEND_BUDGET_ACCOUNT_RAW_READS`, `MEND_BUDGET_RAW_READS`).
  The edge Caddy that `mend server setup` writes keeps asset URLs and raw read paths out of its
  logs. Captured and checkpoint raw reads remain unavailable.
- 4ca9384: The Mend server reads and writes its database through many small repositories, one for
  each kind of record (a session's lifecycle, its capture drains, a conversation's turns, a
  project's settings), instead of a few very large ones. Nothing changes in what the server does.
- ba702dc: On a server set up with `--no-boat-resources`, `mend doctor` now reads the Boat resource
  gateway as off by the server's setting (`· boat gateway off · declared`, with how to turn it on)
  and exits 0 when nothing else fails, as `mend server status` does. Before, it marked the gateway
  `✗`, told you to restart a worker that was fine, and exited 1. A worker that should run the
  gateway and reports none still reads `✗`. Doctor needs a server of this version or later to know
  the setting.
- bd6442b: The edge that `mend server setup --edge` writes keeps a request's path in its log on
  Mend's origin and nothing else of its URL, and logs no URL at all for the t3code gateway's origin
  (`--t3-gateway-origin`). Before, it replaced only the values of `ticket`, `token` and `code` in a
  line's URL. Other query values reached its access lines, a T3 Code image URL's token and file name
  reached every line about the request, and the port-80 redirect's `Location` header carried the
  whole URL. Now Mend's site has a log of its own, the only one that keeps a path. From the first
  `?` or `#` the URL reads `REDACTED`, as does the userinfo of an absolute-form, opaque or `CONNECT`
  target, in the URL and in a `Location` header, on the access line and on Caddy's error lines.
  Every other line holds no URL and no `Location`: the gateway's, a request whose `Host` is spelled
  in another case or with a trailing dot, the port-80 redirect for one, and Caddy's line for a
  response cut short. The cost: access lines on Mend's origin show `?REDACTED` where an ordinary
  query was, and the lines of a request with such a `Host` hold no path. `mend server setup` and
  `mend server upgrade` from this version rewrite the edge's files.
- 2a8023d: A Mend server that sends traces now shows more of a session's launch and end in them:
  waiting for `install.sh`, laying in dotfiles, Codex conversations and agent memory, relinking
  repositories, adding a repository, saving the agent's own state when it ends, and accepting an
  organization invitation. When one of the server's background checks on a workspace hits an
  unexpected error, it now leaves a warning in the server log instead of carrying on without a word.
  Nothing else a person sees changes.
- 496caee: When the server's events connection to the database drops, the web app, the VS Code
  extension, T3 Code and the server's own listeners re-read what they show twice: once when it
  drops, as before, and again once it listens again. A change made while it was down no longer stays
  unseen until the next change.
- 261d70c: Each item of the server's exposure report (`GET /api/operator/exposure`) and of the multi
  mode gate (`GET /api/operator/gate`) now names its case in a `reason` field and carries that
  case's data in fields of its own: the plain http origins, the budgets that are off, where
  workspace SSH is published, the version a security review names, and so on. The web app's Settings
  → Server words each check from these. `detail` and `fix` are unchanged, so
  `mend operator exposure` and `mend operator gate` print what they printed before.
- f3bd70e: Work that fails or is cancelled now cleans up after itself and says why:
  - An adoption that fails or is cut off while Mend records the project removes its clone from the
    store, unless the project was already recorded.
  - A multipart capture upload whose completion fails or is cancelled is aborted, so the executor's
    retry starts from fresh URLs.
  - A server whose `MEND_MODE` names no mode (a typo such as `workr`) stops at startup instead of
    running as `all`. Unset, it still runs as `all`.
  - Background work in the server and the t3 gateway logs a failure it used to drop, and a shutdown
    is no longer read as a failed stop, revocation or reconnect.

- 9505d7d: The t3 gateway no longer erases queued messages when it cannot read its state file at
  start: it refuses new messages and queue changes until a restart reads them, and leaves the kept
  queue as it was. An open t3code connection now closes when its gateway bearer expires, not only
  when Mend refuses its device. Background work in the server and the gateway that fails is now
  logged, and the Slack event claim sweep, the gateway's refresh and event-stream loops and its
  periodic sweeps keep running after one failed pass instead of stopping silently.
- 629b0c5: Mend's Git signer now pushes only to the project's own repository, or another repository
  the session holds. A `git push` from a session to a different repository on the same host is
  refused with the repository it may push to, and a project with no origin pushes nowhere through
  the signer. Fetches still reach any repository on the origin's host, so submodules and private
  dependencies there keep working. An operator who set `MEND_GIT_TRANSPORT_BIND_ORIGIN=false` is
  unaffected.
- dfb6a59: Adding a public GitHub repository by its HTTPS address, as a project, a reference or your
  dotfiles, no longer calls it private when GitHub stops answering the read part-way. GitHub
  sometimes refuses reads without a credential for a while, part-way through a read. Mend now reads
  once more over HTTP/1.1 when that happens, which GitHub answered when it refused the same read
  over HTTP/2. If GitHub refuses again, Mend says that GitHub refused the read part-way and that the
  repository is public, and tells you to try again in a few minutes or use the SSH URL. A repository
  GitHub refuses from the first request keeps today's message: it is private, or the URL is wrong.
- 7dd98ab: The links Mend hands to a person now carry their secret after a `#`: an invitation is
  `/join#<token>`, a password reset `/reset#<token>`, and the Slack link button opens
  `/slack/link#<code>`. A browser never sends what follows the `#`, so the secret no longer reaches
  an edge's or a proxy's access log, Mend's request log, or a `Referer`. Settings and `mend org`
  show the new links. Expiry and single use are unchanged.

  Links issued before this version keep working until 0.39, which removes the old forms.
  `/join/<token>`, `/reset/<token>` and `/slack/link/<code>` open the same page, which moves the
  secret after the `#` before it fetches anything. An edge in front of Mend still sees such a link's
  path once, when it is opened. These pages, in both forms, answer `Referrer-Policy: no-referrer`
  and `Cache-Control: no-store`.

  Two more places kept a secret in a URL:
  - The web app's reads (tRPC queries) are now POSTs, so their input travels in the body. Before,
    the invitation preview put the token in `?input=`.
  - Signing in from a Slack link returns through `/login#next=…` and `/welcome#next=…`. Before, the
    code rode `?next=`. A `?next=` that Mend's API sends, such as the preview sign-in, still works.

  The edge that `mend server setup --edge` writes no longer logs the `X-Mend-Invitation` header, in
  which a sign-up from an invitation carries its token. `mend server setup` and
  `mend server upgrade` from this version rewrite the edge's files.

  Better Auth's `GET /api/auth/reset-password/<token>`, which no Mend client sends, now answers 404
  and stays out of Mend's request log and traces. `POST /api/auth/reset-password` is unchanged.

  Roll out the web tier before the API, which issues the new invitation and reset links and posts
  the new Slack links: a web tier older than this version opens a new link on a page that does not
  exist. A `mend server` install runs both in one container, so `mend server upgrade` updates them
  together. The Helm chart rolls its `web` and `api` Deployments out at once: a link issued during
  the rollout opens once the web pods are replaced.

- 1a77138: `mend handoff` without a prompt now waits for the hold when the server answers before it
  is up, as it does while a Boat VM boots. It follows the session for up to 3 minutes, says it is
  waiting, then prints `✓ held · idle, no agent`, or `! not held · failed · …` with the
  `mend resume … --with shell` command, as it does on Docker. A failed hold on Boat is no longer
  silent. Ctrl-C stops the watching, not the hold, and says so.
- 2284acf: An idle-stopped session keeps its summary, such as
  `idle · stopped after 15 min · mend resume --with shell reopens it`. Its process could exit while
  the stop was still saving its work. The settle for that exit then replaced the summary with none,
  so the session read only `stopped`. The words a stop asks for now outlast every settle until the
  session runs again.
- 6d7a876: An image pasted into a stopped session no longer waits for the session's workspace to
  start.
  - **The paste answers once the restart has begun.** Mend keeps the image and answers with the path
    it will have, so a workspace that takes minutes to build no longer ends the paste in a transport
    error after five minutes.
  - **The image reaches the agent before its message does.** Once the workspace is up, Mend places
    every kept image into it before the agent is sent anything, each image once.
  - **A restart that fails loses nothing.** The message reads `Not sent. The session didn't start.`
    as before. Mend still keeps the image, and sending the message again restarts the session and
    places it.

- 1d6915c: The server's inbox read (`GET /api/session-inbox` and one row's
  `GET /api/sessions/:id/inbox-row`) says more about each session, from Mend's own records and
  without reading a worktree:
  - `annotation.fileCount`: how many files the session's change has against its base, counted each
    time Mend takes a checkpoint. Null until one was counted.
  - `worktreeName`: the worktree's name as lists show it.
  - `failure`: for a failed session, why it ended, as Mend recorded it
    (`harness exited with code 3`).
  - `activity`: for a conversation whose turn is under way, what its agent is doing now: running a
    command, editing a file, searching, using a tool, thinking, writing or planning, with the
    command, file or tool when the agent named one.

  All four are new and optional, so clients that don't read them see no change.

- f918758: A session whose agent ends while someone is removing its project now ends its workspace
  as usual. Before, a project's automatic install that finished at that moment kept its workspace up
  for good, and every later removal of the project was refused as `executor not ended`, from the web
  and from `mend projects rm`, with no session left to stop. When a project removal is held only by
  a workspace that is still saving or ending, the refusal now says to wait for it, not to stop a
  session.
- 137a264: The server now cleans up after an interrupted start and recovers only from failures it
  expects:
  - A Service port whose start was stopped while its socket was still binding is closed, instead of
    staying bound until Mend restarts.
  - A preview port's last use is counted only once storage has written it, so a connection that
    closes soon after an unwritten stamp still records the port as used.
  - A mode switch, the delivery of a person's MCP servers, keeping their MCP sign-ins, a repository
    relink, a capture drain and a preview's idle stop still recover from the failures they expect. A
    bug in them now fails the work and is logged as an error, instead of being taken for one of
    those failures.
  - A dotfiles snapshot or Mend key that the disk refuses (no space, no permission) fails with the
    store's own error instead of crashing the request.

- f409294: Sessions and workspaces are no longer left behind when a launch, a stop or a restart goes
  wrong:
  - A launch that fails after its workspace was created now stops that workspace and shows the
    session as failed with the reason. Before, it could leave the session reading Starting and the
    workspace running until it timed out.
  - A stop the platform could not carry out no longer shows the agent as stopped. The session line
    says it could not be stopped, and Mend keeps managing the agent until it really ends.
  - After a restart, an agent whose workspace did not answer at once is reconnected when the
    workspace answers. Before, Mend gave it up.
  - A late status update can no longer move a stopped or failed session back to a live state.
  - A session started when the account already had its maximum number of launches under way now
    shows as failed with the budget's reason instead of reading Starting forever. Sessions queued
    while a project clones wait for a free launch slot and then start.
  - Only one Mend server can run sessions against a database at a time. A second server pointed at
    the same database refuses to start and says why, and a server that loses the database's engine
    lock to another one shuts down. Each server now uses one more database connection, to hold that
    lock.

- c9340b6: A Mend server's parts now reach its database and each other only where they say so, and
  each is built once. Nothing changes in what the server does. Its timing defaults can be set from
  the environment: `MEND_ENGINE_LEASE_HEARTBEAT`, `MEND_MCP_SESSION_IDLE`,
  `MEND_RESOURCE_PREPARE_BOUND`, and the preview and screen access rechecks
  (`MEND_PREVIEW_RECHECK_*`, `MEND_PREVIEW_ADMISSION_DEADLINE`, `MEND_PREVIEW_GRANT_CLEANUP_EVERY`,
  `MEND_SCREEN_RECHECK_*`). Leave them unset unless a guide says otherwise.
- ef8af64: A web page no longer shows "This page didn't load" with `CancelledError` when a live
  update arrives just as you open it, on pages that load a list the page itself is also refreshing,
  such as the setup steps.
- 9d0e98c: Live updates in the web app, the phone app and the t3code gateway now recover on their
  own:
  - A conversation that stops streaming in the web app, for example while Mend restarts, is followed
    again after a short wait, and at once when you come back to the tab or the network returns. It
    picks up from where it stopped, so nothing the agent said meanwhile is missed. Before, it stayed
    stopped until the page was reloaded.
  - On the phone, a stream that stops is followed again after a short wait, and at once when the app
    returns to the foreground. After more than a few seconds away it reconnects straight away rather
    than waiting a minute for a dead connection to time out.
  - On the phone, a page or proof published into a conversation while its agent's words were
    streaming no longer goes missing.
  - The web app now refreshes paired devices and access keys after a reconnect, and a session's
    details when its owner turns shared control off. The phone and the gateway now refresh a
    conversation's waiting line when it changes.
  - After a reconnect or an event, a list that was already being read when the change arrived is
    read once more, so it no longer stays on what it held before the change.
  - The t3code gateway follows a live conversation again after its stream ends for any reason, reads
    a project or conversation again when Mend did not answer the first time, and keeps an MCP app's
    capture on screen while Mend is briefly unavailable rather than clearing it.

- 3ff913e: `mend server setup` on an Apple Silicon Mac no longer stops with an error about building
  a `sealant-vmd` bundle. Until the macOS host-vm helper is published for download, setup offers
  host-vm only when `MEND_MAC_VMD_BUNDLE` names a local bundle or the helper is already installed.
  Otherwise it says what it saw and sets up Docker sessions.
- 0f753dc: Capture Codex MCP-app documents and keep their model context between turns. Authorized
  app callbacks use the same live app-server and login as the session that created the app. This is
  the server portion of MCP-app support; inline T3 frames and gateway RPC mappings follow
  separately.
- 3960077: Stopping a thread's first prompt in bb while `mend acp` copies the folder to Mend no
  longer leaves a second session. bb ends `mend acp` a few seconds after Stop, often before Mend had
  answered, and the next prompt then copied the folder again into a new session, leaving the first
  one holding a workspace with no agent. Now `mend acp` records the copy before sending it, and the
  thread's next prompt runs in the session that copy made. If the folder changed in between, even
  when Mend had already answered the stopped prompt, the next prompt starts from the folder as it is
  now, and the stopped prompt's session is stopped. A Stop or a SIGTERM while the copy uploads now
  ends the wait at once.
- cd493b4: A message sent to a stopped conversation no longer waits for its workspace to start.
  - **The send answers at once.** Mend keeps the message for the agent the resume brings up, so a
    workspace that takes minutes to build or start no longer ends in a transport error after five
    minutes. While it starts, the session reads Starting and the message reads
    `Waits for Codex to start.` A message sent again meanwhile waits the same way.
  - **A resume that fails says why.** The session reads failed with the launch's reason, and each
    waiting message reads `Not sent. The session didn't start.`, so it can be sent again. A message
    that was waiting when the session was stopped reads that the session was stopped.
  - **A long reason keeps its lines.** The web's "The session couldn't start." banner keeps a
    reason's line breaks and scrolls past a few lines.

- a580f68: A session started without a prompt is now named from the first message it is sent, from
  the web, the CLI or VS Code. Before, Mend looked for that message only in the agent's own
  transcript, which it often couldn't read, and the session stayed unnamed. Until a session is
  named, it reads as the first line of its first message, or "New session" before it has been sent
  anything. It no longer reads as its worktree's name, which made a second session in a worktree
  look exactly like the first.

  Naming no longer fails for an account whose naming runs on Codex: Codex refused the namer's answer
  format, so those sessions were never named.

- afcc49c: Mend no longer names a session "placeholder", "untitled", "new session" or the project's
  name. When a session's first message doesn't say what the work is ("hi", "test"), it stays unnamed
  and reads as that message. Once a later message says what the work is, Mend names the session from
  it.
- 748fd40: An npm project with no lockfile installs with `npm install --no-package-lock`, so a
  session's first turn no longer shows a `package-lock.json` the agent never touched, and a landing
  no longer pushes one. The npm mirror still serves that install.
- 5adff58: Mend's server and the t3code gateway now log and trace each request by its route's
  template, never by the URL a client sent. A request's log line reads
  `"http.route":"/api/sessions/:id"` with its method, status (or `aborted`) and duration, and a
  request no route answered reads `unrouted`. Before, the line held the request's path, so a CLI
  sign-in's user code (`/api/me/cli-auth/<code>`) reached the log, and a span held the path and
  query, so the t3code gateway's `?wsTicket=` reached it. A span now records no URL and no header,
  and fails only for a 5xx or an aborted request.

  The cost: a log line names the route, not the session or project it was for.

  The web tier's log about a failed call to Mend's server names the call
  (`userDevices.cliAuthRequest`) instead of the server URL it used.

  The edge that `mend server setup --edge` writes keeps paths in Mend's log, and now redacts the
  segment after `/join/`, `/reset/` and `/slack/link/` (links issued before this version),
  `/api/me/cli-auth/`, `/api/devices/` and `/api/auth/reset-password/`, in any case and with
  repeated slashes: an old invitation link is logged as `/join/REDACTED`. A path with a dot segment,
  a `;` or a backslash is logged as `/REDACTED`, and one with a leading `//` as `//REDACTED`.
  `mend server upgrade` from this version writes the new edge files. Lines written before the
  upgrade keep what they hold.

  A 5xx's log line carries its cause with the request's URL replaced by the route's template. Better
  Auth's console lines no longer hold the URL a sign-in rejected.

- 63d42b8: Starting a session from the web app is one request: Mend makes the session and launches
  its agent together, so closing the tab or reloading the page the moment you press Enter no longer
  leaves a session that reads Starting for good with your first message gone. A page reloaded during
  a start comes back to the session, with its first message, instead of an empty composer. If Mend
  never got the start, or refused it, the composer gets your words back with the reason.
- f66fb1b: `mend node` names each workspace image it loads from your server (`mend-node/…`) instead
  of leaving it as `<none>`, finds it again after a restart without downloading it, removes an older
  image of a project once a newer one has run and no container uses it, and removes the images it
  loaded when you run `mend node revoke`. It never removes an image it did not load.
- 56f5ac8: Changing your password keeps you signed in on the browser you changed it in again.
  Signing out, changing your password or revoking a sign-in now ends only the pages, frames and
  streams of the sign-ins that ended: those go to the sign-in page at once, without saying you were
  removed from your organization, and every other browser, terminal and frame stays as it was. A
  frame minted by a sign-in that ended still closes at once.
- 89636f3: Two images stored in the same second no longer lose one to a name clash. A pasted image,
  or a Slack turn's screenshot, is named after the second it arrived and a few random hex digits.
  Where the session's files live in the workspace, the default, the name now ends in eight random
  hex digits instead of four (`20261115-114621-3f9a07c2.png`), so two pastes in one second
  effectively never share one. Where Mend keeps the session's files beside it, a name another image
  already has makes Mend pick new digits and store it. Neither leaves the image out of the turn as
  "not attached · Mend could not store the file".
- 5f897a5: Opening `mend shell` while a per-person session resumes no longer fails the resume. The
  launch and the shell both made the person's Linux user at once, and the one that lost failed with
  `useradd: UID 40001 is not unique`. Now one waits for the other, for at most 60 seconds, and a
  copy whose exec was stopped part-way is not waited for.

  When a per-person launch cannot make its users in an image that can run them, the refusal now says
  what failed and to start the session again. Before, it said the image could not run per-person
  users and to pick another image or start a new worktree, which was wrong.

- 17bf41c: A paired phone opens a session's preview (ADR 0017 delivery step 10c).
  `POST /previews/:id/open` answers `{ url }`, the preview's `/__mend/auth` address with a
  single-use, thirty-second ticket minted for the calling sign-in or device, under the same rules as
  `/preview-auth`: the caller sees the project, the gateway is on, and the previews read gives the
  preview an Open. It refuses, with words, a token that is neither a sign-in nor a paired device,
  previews off, and previews served at `*.localhost`, which only the Mend machine reaches. Revoking
  the device ends the preview sign-in it opened. `GET /worktrees/:id/previews` now also says how the
  gateway routes previews (`routing`). The phone app's session screen shows a `Preview` action that
  opens the preview in its in-app browser, and each preview's status line under the header.
- b074235: Bump the pinned macOS `host-vm` helper (`sealant-vmd`) from `0.21.0-next.247` to
  `0.21.0-next.248` with its verified SHA-256 digest so Apple Silicon Macs pick up the musl DNS
  `AAAA NXDOMAIN` fix (`sealant-sh/sealantd#287`).
- b4dc8dd: Pin the macOS `host-vm` helper (`sealant-vmd` `0.21.0-next.247`) with its verified
  SHA-256 digest so `mend server setup` can download and verify it automatically on Apple Silicon
  Macs, and keep an already-installed or healthy running `sealant-vmd` at or above the pinned
  version without downloading or failing.
- b911d48: The bundled sealant is 0.40.0-next.1001 (with sealantd 0.21.0-next.239). A command run
  over a workspace's SSH (`ssh host cmd`) keeps all of its output when the client stops reading for
  a while, during the command or after it exits: the end of stdout and stderr is no longer cut off,
  stderr is never sent twice or stranded behind stdout, and a stream that really was cut short says
  so and exits 1 instead of reporting success. A client that went to sleep or dropped off the
  network no longer leaves its shell running until the server restarts, and a terminal resized while
  it opens keeps the new size. A session attached through sealant hears from the server as soon as
  it connects.
- 898dbe2: The bundled sealant is 0.40.0-next.1014, with the sealantd 0.21.0-next.241 workspace
  runtime and its 0.21.0-next.242 client. It carries sealant's Effect rework: idle Boat controls are
  released, secrets and streams survive an interrupted request, and every queue, child process and
  sweeper the API and workers start is released when they stop.
- 98a35e2: The bundled sealant is 0.40.0-next.1016. A cancelled MicroVM launch now aborts its
  in-flight requests, inference scratch directories are removed however a call ends, and each
  background job releases what it opened as soon as that job finishes.
- 110cbd8: The bundled sealant is 0.40.0-next.1021. A workspace's network subnet is freed however
  its start fails, and a job queue that fails while starting stops cleanly. Putting a person's
  logins into a workspace and applying their dotfiles now share the server's one sealant connection,
  at the request's own priority, instead of opening a new client for each call.
- 0f98134: The bundled sealant is 0.40.0-next.1023. Creating and stopping a workspace, and reading
  or auditing a run's commands, now share the server's one sealant connection, at the request's own
  priority, instead of opening a new client for each call. A launch that never becomes ready still
  fails with the same words, and one Mend started is still asked to stop.
- 80737e5: The bundled sealant is 0.40.0-next.1035. A session in a project with a Docker service, on
  a host that can't run the workspace's Docker service, now fails as soon as that service exits
  instead of after the readiness timeout of several minutes. "The session couldn't start." now gives
  the service's exit code, Docker's error and the last lines of its log, with secrets removed, so
  you can see why: user namespaces, AppArmor, storage or something else.
- a767ee8: The bundled sealant is 0.40.0-next.1036. A session on a Mac (host VM) or on Kubernetes
  that starts with two or more connected accounts' logins, such as both Claude and Codex, starts
  again. Before, it failed with "Writing credential file '$HOME/.codex/auth.json' exited with
  undefined" even though the file was written. When sealant really can't see whether such a step
  finished, it now says so instead of reporting "undefined".
- 35c0a5b: The bundled sealant is 0.40.0-next.1037. A session on a Mac (host VM) or on Kubernetes
  now gets all its logins in one step, and sealant reads that step's own result, so a busy
  connection can no longer lose it and fail the launch. If a login file is refused, the error still
  names the file, now with its reason. Updating the logins in a running session reads its result the
  same way.
- 9b648e1: The bundled sealant is 0.40.0-next.1039. A session on Docker now gets all its logins in
  one step, and its launch reuses one connection to the workspace instead of opening a new one for
  each step. Applying dotfiles and setting up the session's user read their result from their own
  step, so a busy connection can no longer lose it and fail the launch.
- 27d3c64: The bundled sealant is 0.40.0-next.982 (with sealantd 0.21.0-next.231). A run is
  dispatched in the same write that creates it, and a run whose worker was lost is reaped instead of
  staying `running`. A terminal attachment holds a bounded number of unread output records, names
  output the journal already rotated away instead of skipping it silently, and stops at once when
  its access token is revoked or expires; sealant also closes attach sockets, output streams and
  forwards on revocation. An attachment whose socket breaks fails instead of hanging.
- 9a39738: The bundled sealant is 0.40.0-next.988 (with sealantd 0.21.0-next.233). After a Mend
  restart, a session that was idle takes a new message as soon as the replay of its output ends, at
  the point sealant now names on attach, instead of waiting for the output to go quiet. Stopping a
  session reaches its program, and a session ended by a signal no longer reads as `exit 0`. Live
  streams that go silent for 45 seconds reconnect instead of hanging, and a session left idle behind
  a proxy that closes idle connections stays attached. A run's record reads to its end past 500
  events, and interactive runs settle on their own when their program exits. A large file piped into
  a command over a workspace's SSH, such as `ssh host 'tar -xzf -' < archive.tgz`, now arrives whole
  instead of losing chunks from the middle once it passes about 8 MB (sealant#753, SLNT-1476).
- d197cc0: The bundled sealant is 0.40.0-next.991 (with sealantd 0.21.0-next.234, sealantd#271, and
  sealant#754 to #756). Over a workspace's SSH, a command's stderr now stays out of its stdout, so
  `ssh host cmd > out.json` holds only the JSON, and input piped to a command that does not read it
  for a while, such as `ssh host 'sleep 15; cat' < file`, arrives whole instead of the command being
  killed after 10 seconds. A slow SSH client no longer exhausts the gateway, and a refreshed agent
  login keeps its expiry. A session whose run sealant no longer knows now settles instead of being
  retried for good.
- a5f2e3f: The bundled sealant is 0.40.0-next.999 (with sealantd 0.21.0-next.238). Over a
  workspace's SSH, a slow reader now gets all of its output instead of losing everything past 64
  MiB: an interactive shell, `ssh -t host cmd`, `ssh host cmd`, SFTP and forwarded ports all wait
  for it to catch up, so a terminal you pause or a long build log over a slow link no longer goes
  silent part-way. `ssh -t` uses your terminal's type, and a kept-open connection (OpenSSH
  ControlMaster, VS Code Remote-SSH) reconnects its next channel after the link to the workspace
  drops instead of failing until you reconnect. A Docker workspace created on this version answers
  its gateway, so an agent's reply, a download or the first request after a quiet spell no longer
  stalls for a minute or more. A session attached through sealant notices within 90 seconds when the
  server vanished without closing the connection, and attaches again from where its output stopped.
  A paste or write larger than 1 MiB to an attached session arrives whole.
- 7f641cb: The bundled sealant is the stable 0.40.2 release. Its images, Boat's resource gateway
  included, and its SDK now come from sealant's release channel instead of `next`. The code is what
  0.40.0-next.1039 already ran, with sealantd 0.21.0 under its release name.
- 9392fb0: A protocol session's preview starts after a turn that changed the worktree, in a project
  whose `mend.toml` names a `[preview]`, unless something already runs it (ADR 0017 delivery step
  10a). It runs setup when its fingerprint changed, then the recipes the Service depends on, then
  the Service, from the file as the turn left it and as the turn's sender. A question starts
  nothing, a changed turn followed by a question still starts it once, a person's Stop holds (during
  setup too), a running preview is left alone unless the turn changed its command, `cwd`, `env` or
  `depends`, which starts it again, and one automatic start of a preview runs at a time across
  sessions and API processes. `GET /worktrees/:id/previews` now returns each preview's status lines,
  such as `preview · web · answered HTTP 200 · observed 4 s ago` or
  `preview not prepared · web · setup failed`, and the worktree's own line when a turn's change was
  not captured. A session that ended before its turn was prepared is not started. Migration
  `0165_preview_preparations` marks every turn that already ended as decided, so nothing old starts
  after the upgrade.
- d7577c8: The pages the preview gateway answers itself (a preview a person stopped, one that did
  not start, a refused or restarted preview, no such preview, not signed in) are now small pages in
  Mend's look, light or dark with the browser, with no external assets or script. They keep their
  words and status codes. A stopped, refused or did-not-start page links to the preview's project in
  Mend, where Start is.
- 9a7f8eb: A session's Preview tab shows the running app inside the tab, where previews are on the
  same site as Mend over https (`previews.example.com` beside `mend.example.com`). Elsewhere the tab
  shows the Service's status and "Open in a new tab", and says why: a browser does not keep a
  preview signed in inside another site's page. Every answer from the preview gateway now says that
  only the preview itself and Mend's own origins may frame it, and it replaces the app's own
  `X-Frame-Options` and `frame-ancestors`. The web tier reads `MEND_PREVIEW_DOMAIN`,
  `MEND_PREVIEW_PUBLIC_PORT` and `MEND_PREVIEW_TAILNET_HOSTNAME` as the API does; the bundle already
  gives them to both, and the Helm chart now sets the preview domain on the web container too.
- fd22b31: Clarify that running previews rely on hot reload for code changes, and tell agents how to
  restart apps without it.
- b9ebb25: A shell opened while a new worktree's first per-person launch is still being prepared no
  longer makes that worktree, and every new worktree on the same image after it, run with one shared
  home. Before, the shell could make its person's user a few milliseconds before the launch checked
  the image, the check took that user for one the image ships ("uid 40001 is taken in this image"),
  and Mend recorded the image as unable to run per-person users. Now a shell, a Service or a paste
  into a person's home waits for the launch's check and setup to finish, usually a second or two,
  before it makes anyone. If the launch ends with one shared home, the shell runs as root, as the
  session does. If the launch is refused, the shell is refused in the same words. The check also no
  longer counts the launch's own people, as Mend makes them, as users the image ships. An image that
  really ships a user in the reserved range, or a person's name under another uid, is refused in the
  same words as before.
- 22b5f5a: A phone's push token now belongs to the paired device that registered it. Revoking that
  phone in Settings, or removing its person from the organization, drops the token in the same step,
  so Mend stops sending that phone notifications. Before, a revoked phone kept receiving them. Only
  a paired device's own token can register a push token: a browser sign-in or the machine token gets
  403, and the phone says to pair it from Settings → Devices. When a phone unpairs, it asks Mend to
  forget it with `DELETE /api/devices`, which carries no token, so the token no longer appears in
  Mend's request log or in an edge's access log. Server spans also redact the `token`, `ticket` and
  `code` query parameters.

  After the upgrade, phones get no notifications until they register again, because no existing
  token records which phone registered it. A phone with this version of the Mend app registers again
  the next time the app opens or comes back to the foreground. With an older app, tap **Enable
  notifications** in Settings again. An older app still unpairs with `DELETE /api/devices/<token>`:
  Mend ignores the token, forgets the calling phone, and keeps every `/api/devices/` URL out of its
  request log and traces, though an edge in front of Mend may still log that URL. This version of
  the app, paired to a machine older than this release, forgets nothing when it unpairs: revoke the
  phone in Settings → Devices on the machine instead. 0.37 ships the server and the app together.
  Downgrading the machine below this release stops notifications, and phones cannot register again
  until it runs this release or later.

- 3208b44: Show preview startup progress immediately in the browser, with Snake to play while
  waiting. Keep games running when the preview becomes ready, and preserve the requested path and
  query when opening it.
- c4b8802: Keep Mend working after its database connection drops (a Postgres restart, a failover, a
  proxy timing out an idle connection). Phone notifications, review prep and automatic landing pick
  up again on their own, and catch up on what changed while they were not listening, instead of
  stopping until the server restarts. An agent reply streaming at that moment is saved once the
  database answers again, and its turn completes, instead of reading "running" until you press Stop.
  A workspace woken for a preview keeps starting when the browser that asked for it goes away.
- b0db0c7: A Mend server says more when something goes wrong, and cleans up after itself. A folder
  whose create fails or is cut short no longer leaves its directory behind. A worktree or handoff
  that loses a race for its name now gets a clear answer instead of an internal error. Failures Mend
  works around (a status probe, a lease renewal, a terminal's activity stamp) are written to the
  server log instead of dropped, and every internal error carries a stack trace.
- 163a84a: Error messages from the server hide more of the credentials an upstream error can echo. A
  password, token, secret, passphrase, private key, API or access key, or credentials value is now
  removed however it is written: with a prefix on its name (`DB_PASSWORD=…`, `client_secret=…`),
  after `: ` or `=`, as a JSON or Python field (`"password": "…"`), or in quotes. An `Authorization`
  header's value goes in any case, GitHub's `token` scheme included. Its name stays, so the message
  still says what was refused, and ordinary text such as `exit code: 128` is left as it was.
- d791751: The server now keeps an expected refusal or a brief storage outage apart from a bug:
  - A session started in a project or worktree that is being removed is refused with "being
    removed", including from Slack, before anything is made.
  - Storage that is briefly unreachable while Mend fences an evidence read, revokes a pasted image's
    token, steers a running turn or tells feeds about a committed change is handled as before:
    logged, then tried again or passed over. A bug in those places now fails the work and is logged
    as an error instead.
  - A preview whose viewer's access check fails unexpectedly closes its forward pool instead of
    keeping it open.
  - A preview start that fails after its caller stopped waiting, and the automatic landing's event
    stream, log their failure instead of ending silently.

- 332e065: A message sent to a conversation that was idle when the Mend server restarted or upgraded
  now starts its turn. Since 0.37.0-next.1833 it stayed queued, with "working" showing, until
  someone stopped the session and started it again. After a restart Mend now waits only until it has
  read back what the agent said before the restart, then sends what is queued.
- b0a1338: Attaching to a session whose agent has ended takes you back into its open shell again. In
  the dashboard, `a` on an `idle · agent ended · 1 shell` session prints
  `no live terminal · rejoining the open shell` and lands in that shell, instead of ending at once
  with `terminal ended`; `mend attach <id>` now does the same, where it used to stop with
  `tty attach unavailable`. Mend no longer opens the ended agent's terminal for typing at all: a
  `/api/tty?session=` attach to it is refused, and the ended process's output is still read by its
  process, with no keys or resizes sent to it.

  Closing a shell while a command runs in it no longer lists it under "Shells that exited" on the
  session page. A shell that exits by itself (`exit`, `exit 3`) is still listed there, with its
  code.

- 0dd4b4b: Messages that named the Sealant control plane "Core" now call it "sealant", for example
  the session line `Remote-SSH: root, sealant can't bind your person` and
  `changes not read · sealant gave no reason`.
- 19c868e: Sessions come through a Mend restart, a sealant outage and a long command intact:
  - After `mend server restart`, the turns a session had already finished keep their times and their
    checkpoints. Before, each restart moved every earlier turn's end to the restart and took a fresh
    checkpoint under it, so a turn's diff and the point to go back to were lost.
  - When sealant is away for longer than a few seconds, or a long session's replay outruns what Mend
    can hold, Mend attaches to the agent's output again from where it stopped and the agent's turn
    goes on. Before, Mend cancelled the turn and left the agent running with nothing to send it
    messages.
  - A command with very long output shows its start and its latest output, with a note that the
    middle was left out, and live updates keep working. Before, one command printing more than about
    10 MB stopped every live update of the session for good.
  - A session Mend was starting when it restarted ends with "process restarted before the harness
    started" instead of reading "starting" for good.
  - A short database outage no longer ends a healthy session, a hand-over of a shared conversation,
    or the recovery of an agent after a restart. When Mend cannot stop an agent it failed to
    recover, it no longer starts a second one in the same worktree.
  - Turns imported from a terminal session show their steps in the order they happened.

- 06a53ed: Opening a review no longer fails now and then with `Could not access '<sha>'`.

  Opening a review saves a checkpoint and reads the change straight away, while Mend counts the
  change's files in the background. Both read the same copy of the project's Git history on the
  server, and the count rewrote that copy's `HEAD` file in place. A read that started in that moment
  found no repository and failed, so Review answered HTTP 422. Mend now replaces the file whole, so
  every read sees a complete repository. Nothing recorded was affected: opening the review again
  worked, and still does.

- 80b8a28: Review tours stop showing "Writing…" indefinitely when inference stalls, defects, or is
  interrupted. Review passes now time out after five minutes and record a plain failure. Opening
  review also expires abandoned running passes from older builds, so they can be requested again.
  Recording tools preserve sealant's monotonic timestamps instead of treating them as dates. NUL
  bytes are escaped in inference audit and tour text, and late writes for deleted changes are
  discarded.
- f010273: Leaving a screen while it changes can no longer crash the Mend server. Screen frames are
  decoded on threads of their own, and the server used to kill a thread when its viewer left, when a
  relay ended or when a frame took too long. Killed at the wrong moment, inside Node's zlib, the
  thread took the whole server down with it (`close before init`). A thread now finishes the frame
  it is on and exits. A frame that runs past its two-second deadline still ends the screen's
  connection then, and its thread exits as soon as that frame is done. Screens decode exactly as
  fast as before.
- ee497b4: A screen whose start reply was lost now waits for its whole process group to end before
  reading as ended. A desktop session child that survives TERM is killed, and a later Stop can still
  find the group after Xvnc removes its lock file.
- 7ff779e: Closing a session's screen viewer now closes the server's connection to that screen.
  Before, each time someone watched a screen, the connection stayed open until the Mend server
  restarted.
- f87de3c: On a busy server, an agent's first look at a session's screen no longer comes back with
  no frame. The two-second limit on decoding a screen frame now starts once the decoder thread is
  running, not while it is still starting.
- 403c8a8: A session whose worktree came back to files an earlier save already held (going back to a
  checkpoint, or a run writing the same files again) now finishes saving when it stops. Before, its
  Stop read `stopping · not saved · final seal not confirmed` for as long as the server ran, and the
  next session in that worktree waited on it. When Mend cannot finish checking a save, the
  `not saved` line now says what it could not check.
- 235654a: Update the bundled sealant SDK and images to 0.40.0-next.880.
  - **A personal Boat key now bills one wallet, fixed when it is connected.** sealant pins a
    personal key to the wallet it bills at that moment, and every request names that wallet from
    then on, so switching your active wallet in Boat no longer moves Mend's bill. Every VM and image
    sealant makes in Boat is recorded with the wallet it was made in. A key connected before this
    upgrade is pinned to the wallet it bills within about a minute; until then it starts no new Boat
    session, and sessions already running on it carry on.
  - **Boat keys need the `account.read` permission.** The command on the Boat page always asked for
    it; sealant now requires it. A key made without it keeps its running sessions but starts no new
    one, and the Boat page and `mend boat status` say so. Boat never adds a permission to an
    existing key: replace it with one made with the command on the page.
  - **Boat images nothing uses any more are removed.** Once an hour sealant deletes the saved Boat
    images it built that no session can start from any more: none used in the last day, and none a
    session stopped in the last 14 days would start from. An image goes at the first hourly pass
    after nothing can start from it and a day has passed since it was last used, so the saved
    snapshot count drops as each old image reaches that point, not all at the first pass. Each Boat
    account's saved snapshot slots fill up much more slowly.
  - **Nix sessions on Boat start with the shell their environment declares.** This changes a file in
    every Boat image, so each Boat environment's image is built once more, at its next session
    start.

- 927b22b: Update the bundled sealant SDK and images to 0.40.0-next.940. The workspace runtime
  (sealantd 0.21.0-next.209) does not change.
  - **Boat sessions start again.** Since 25 Nov 2026, Boat adds a `_generation` parameter to the URL
    it gives for a VM's control port. sealant refused that URL, so every Boat session failed as it
    launched, with
    `launch-held; diagnostic {"step":"host-agent",…,"status":null,"causeClass":null}`, and its VM
    was deleted. sealant now accepts the parameter, and Boat sessions start and run as before.

- 2e11e4e: The bundled sealant is 0.40.0-next.952. A Boat session no longer fails after two minutes
  of `starting · booting` while Boat is still copying a large or newly built workspace image onto
  its VM: the launch keeps waiting while that copy is moving, up to 6 minutes. A start that still
  stops says why in words, with how far Boat had got and that starting again is safe.
- ebabb08: Update the bundled sealant SDK and images to 0.40.0-next.892.
  - **Boat images made before the wallet upgrade are removed again.** On a server whose Boat key can
    bill more than one wallet, sealant 0.40.0-next.880 kept every saved image it had made before the
    upgrade, for good, and listed images as ones it could not reach that Boat had already deleted.
    sealant now records each such image in the wallet the key bills, and removes it at the first
    hourly pass after nothing can start from it and a day has passed since it was last used
    (`SEALANT_BOAT_IMAGE_MIN_AGE_HOURS`, counted from the last use, not from when it was made). The
    list of what sealant cannot reach clears by itself of everything Boat no longer holds, and what
    stays on it is mostly the work of a key without `account.read`. The Boat page,
    `mend boat status`, `mend doctor` and the instance page now say that, and say that replacing the
    key with one made with `account.read` is what clears the list.
  - **A full check's leftover VM is found in any wallet.** sealant looks for it in every wallet the
    key can bill, not only the active one, and deletes it.
  - **Stopping a session as its first Boat VM is created no longer leaves a VM billing.** A stop in
    the second the first VM was being created could leave a VM that sealant forgot and Boat kept
    billing.
  - **Two commands that overlap in one session each get their own output.** One of them could be
    handed sealant's own reading of the working tree instead. In Mend this showed up as a session
    start that failed with "the home's record does not unseal".

- 8296af2: Update the bundled sealant SDK and images to 0.40.0-next.918, which runs workspaces on
  sealantd 0.21.0-next.195.
  - **A connection that hangs and then drops while a workspace boots is asked again.** With sealant
    0.40.0-next.894, a session could still fail to start with "capture plan.get failed after 1
    attempts over 30.0 s" when one ask for its plan hung for 30 seconds before the connection
    dropped (1 of 14 Boat starts on our last check), and starting it again worked. sealantd now
    gives each ask a time limit of its own (10 s, then 15 s, then 20 s) and makes at least three, so
    the hung ask is made again. If every ask fails, the start ends with "capture plan.get failed
    after N attempts over T s"; when each ask hangs to its limit, that is about 46 seconds after the
    first. An answer slower than its limit on all three asks now fails the start, where before one
    ask could wait 30 seconds.
  - **The boot's reads from the capture store are retried.** After a dropped connection, a timeout
    or a server error, sealantd tries the same read up to four times before the boot fails.
  - **Every workspace image is built once more.** The workspace runtime changed again, so after the
    upgrade the first session in each project on Boat waits for its image to be built again, as long
    as a first build takes. On Docker and Kubernetes, each blueprint's image is built again once;
    the steps before the runtime's own layer can still come from the build cache. A server upgraded
    straight from a build older than 0.40.0-next.894 builds each image once, not twice. On Boat, old
    images keep their saved snapshot slots until sealant's hourly pass removes them, a day after
    each was last used.
  - **A resource reads stopped as soon as its stop returns.** sealant could read a resource that had
    just been stopped as still running until its next pass.
  - **A stop on Boat in a project with resources finishes in one pass** when it meets the resource
    gateway's own work, where now and then it failed and was stopped a pass later.

- 4063e36: Update the bundled sealant SDK and images to 0.40.0-next.894, which runs workspaces on
  sealantd 0.21.0-next.187.
  - **A session's start survives one dropped connection while its workspace boots.** About twice in
    150 Boat launches, a session failed to start with "capture plan.get failed: transport: io:
    unexpected end of file", and starting it again worked. sealantd now asks again, waiting 0.25 s,
    0.5 s, 1 s, 2 s and then 4 s between tries, and gives up about 20 seconds after the first
    failure. If it still fails, the error says how many times it tried and for how long. A
    connection that hangs before it drops is asked again too, from sealant 0.40.0-next.918 on (see
    that entry).
  - **Every workspace image is built once more.** The workspace runtime changed, so after the
    upgrade the first session in each project on Boat waits for its image to be built again, as long
    as a first build takes. On Docker and Kubernetes, each blueprint's image is built again once;
    the steps before the runtime's own layer can still come from the build cache. Running workspaces
    keep the runtime they started with until their image is rebuilt. On Boat, the old images keep
    their saved snapshot slots until sealant's hourly pass removes them, a day after each was last
    used.
  - **A terminal opened more than once stays live in each.** Terminal output now keeps reaching
    every attach to one session.
  - **A refusal for a malformed request never repeats what the request held.** No refusal did so
    before, but the guard meant to prevent it had not worked since sealant 0.39.0. A few refusals
    for unusual malformed requests now read "is invalid" in place of a check's own words.

- d2f6ec2: The Mend server now reaches Sealant through one shared connection for everyone, naming
  each workspace, run and session by its id, instead of keeping a separate Sealant client per person
  for as long as the server runs. A person's requests keep their priority when the server is busy,
  and nothing a person sees changes.
- 0929e56: The bundled sealant is 0.40.0-next.947. About 1 new server in 256 used to fail setup with
  its container unhealthy, because the SSH gateway generated a host key it then could not read, and
  crashed on every restart. A new host key now always reads, and a server already stuck that way
  repairs itself on its next start: the gateway replaces the unreadable key and says so in its log.
  Sealant's background jobs now also carry the trace of the request that queued them.
- 78e5a0a: Update the bundled sealant SDK and images to 0.40.0-next.941. The workspace runtime
  (sealantd 0.21.0-next.209) does not change.
  - **A Boat image quarantined because Boat's saved snapshot changed now says which field changed.**
    When the server refuses a saved Boat image because Boat reports a different identity for it
    (`native-snapshot-identity-mismatch`), the server log names each field that differs, with the
    value sealant saved and the value Boat reported:
    `Boat image identity differs: publication <id> quarantined (native-snapshot-identity-mismatch); differences [...]`.
    What is refused, and the rebuild that follows, are unchanged.

- 9d0b9fe: The bundled sealant is 0.40.0-next.955 (with sealantd 0.21.0-next.223), adding the
  `mac-vmd` host-vm backend for Apple Silicon macOS and updating the pinned `vm-runner` and
  `sealant-vmd` versions to `0.21.0-next.223`.
- 412d615: Mend runs Sealant 0.40.0-next.786. Workspaces on Kubernetes run each person as their own
  Linux user under runc, with a working `sudo` and ACLs on the shared worktree; gVisor (`runsc`)
  still takes one person (sealant#406). nix images run per person too: they carry the person layout,
  a setuid `sudo` and a nix daemon each person builds through, and a nix image build no longer fails
  on the pi install (sealant#408). Managed images make `/etc/shadow` readable by its owner, so a
  person's `sudo` works on hosts whose AppArmor confines PAM's helper; every managed per-person
  image rebuilds once (sealant#410). A launch sealant refuses over its owner map keeps the refusal's
  own code, `owner-map-unsupported` or `owner-map-unverified` (sealant#407), and a workspace forward
  can be bounded to one connection (sealant#411, sealant#412). The workspace package catalog knows
  what a screen needs, `tigervnc`, `xauth`, `xdpyinfo`, `openbox`, `chromium` and `fonts-dejavu`,
  and refuses `chromium` on Ubuntu 24.04 with its reason (sealant#419), and the XFCE desktop, its
  session bus and `ffmpeg` per family: `xfce`, `dbus` and `ffmpeg` (sealant#427).

  Opening a session in the web while its laptop terminal is attached keeps both terminals live. Each
  terminal replays and follows output independently, so joining or leaving on one device no longer
  freezes another. sealant pins sealantd 0.21.0-next.180 for this fix (sealant#430, sealantd#208).

  Sealant runs a project's resources: a container per instance with retained named volumes, CPU and
  memory limits, a reach network per linked workspace and an idle stop (sealant#431, sealant#432,
  sealant#433, sealant#435, sealant#436). Every workspace image carries `psql`, `pg_dump`,
  `pg_restore` and `redis-cli` from the package catalog (sealant#443).

  A workspace link can name the level each resource is reached at, so a worktree's own `@mail` and
  the project's `@mail` can both run without both answering to `mail`, and a worktree that turned a
  project resource off cannot reach it (sealant#444).

  Each person has a separate request allowance, so one person's background reads do not refuse
  another person's send. Send, steer, interrupt and Stop retain interactive capacity through their
  prerequisite reads. Long-lived streams and maintenance stay normal priority. The whole service key
  still has a fixed backstop, and refused requests identify their bucket and say that they were
  refused before work began.

- 63c11bf: Update the bundled sealant SDK and images to 0.40.0-next.939. The workspace runtime
  (sealantd 0.21.0-next.209) does not change.
  - **A database or service resource starts beside a running workspace on a Docker server.** On a
    Docker server, where each workspace has an egress network of its own (from
    `SEALANT_DOCKER_WORKSPACE_EGRESS_SUBNETS`), a project's resource never started once a session's
    workspace was already running. Joining the workspace to the resource's network failed with
    `cannot program address … because it conflicts with existing route`. The resource now starts and
    the workspace reaches it by its name. The workspace still refuses every other private address,
    other workspaces' resource networks included. When the resource stops while the workspace is
    still running, the workspace refuses that network again before the network goes to any other
    workspace.
  - **A workspace behind its own egress proxy that runs Docker inside starts again.** Its Docker
    service now joins the workspace's isolated network before that service's guard runs, where
    before the same route conflict stopped it.

- dae3dd6: Update the bundled sealant SDK and images to 0.40.0-next.923, which runs workspaces on
  sealantd 0.21.0-next.201.
  - **A session that claimed a standby saves at its stop.** With hot sessions on, a session that
    started from a waiting standby could fail to save when stopped: its stop read `stopping`, then
    after 10 minutes `not saved · … pending · workspace kept`, and the only way out, **Discard
    unsaved and stop**, threw away its work (2 of 13 claimed standbys on our test server; on Boat
    the VM stayed up and billed meanwhile). It happened when the standby's sealantd was shipping its
    own queued capture at the moment of the claim: that capture survived the claim, the session's
    first save merged with it, and the result could never be uploaded. sealantd now never merges a
    session's capture with one staged before the claim, and drops the standby's leftover once it is
    no longer being shipped.
  - **A session already kept this way is not repaired by the upgrade.** A workspace keeps the
    sealantd it started with, and the new one does not rewrite what the old one queued. Mend cannot
    open a shell or the terminal in it, read its files or resume it once its stop has begun saving.
    Before you discard such a session, copy out what you need from its workspace, which only an
    operator can reach on Docker or Kubernetes: see "A session that claimed a standby can stay not
    saved at its stop" in the known issues.
  - **A standby already waiting before the upgrade is not replaced by it.** It keeps the old
    sealantd, and a session that claims it can still meet the old behaviour. To replace a project's
    standbys, set its hot sessions to 0, wait until they are gone, then set the count back.
  - **A save already registered but still queued when a workspace's sealantd restarts is
    acknowledged.** Before, the next save after such a restart could be refused as a conflict, and
    nothing in that worktree saved again.
  - **Every workspace image is built once more.** sealantd changed again, so after the upgrade the
    first session in each project on Boat waits for its image to be built again, as long as a first
    build takes. On Docker and Kubernetes, each blueprint's image is built again once; the steps
    before the runtime's own layer can still come from the build cache. On Boat, old images keep
    their saved snapshot slots until sealant's hourly pass removes them, a day after each was last
    used.

- 1f9969b: The bundled sealant is 0.40.0-next.945. When a server reports to Sentry, Mend's calls
  into sealant now carry their trace, so a session's start reads as one trace from Mend's API
  through sealant's, and sealant's own processes report to the sealant project the operator names
  with `mend server setup --sealant-sentry-dsn`. A saved Boat image Boat no longer has is now
  quarantined as missing, and sealant says so in its log.
- 34b4dc9: `mend server setup --sealantd-sentry-dsn <dsn>` sends the errors and traces of the
  sealantd in each session's workspace to a Sentry project of its own, beside `--sentry-dsn` and
  `--sealant-sentry-dsn`. Off unless set, kept across reruns and upgrades, and `default` turns it
  off; `mend server status` says where it goes. Workspaces started after Mend restarts get it, and
  each workspace's trace now continues from Mend through sealant into its sealantd.

  The bundled sealant is 0.40.0-next.951, with sealantd 0.21.0-next.217. A workspace's build, launch
  and boot are now one trace under its create, its spans are described in plain words, and setup's
  host-vm self-test uses sealantd 0.21.0-next.217's vm-runner. Mend's calls into sealant keep their
  own operation in Sentry (`mend.sealant`), not the one the new SDK names its own span with.

- f35c4f0: The Mend server no longer holds up every session while it reads or writes a file: its
  store, sessions and API do their disk work without blocking. It reads its own settings once, at
  start, and its idle timeouts run on its own clock. Nothing changes in what the server does.
- a3991b6: The server refuses to start when `BETTER_AUTH_SECRET` or `DATABASE_URL` is unset, unless
  `NODE_ENV` is `development`, and says which variable is missing. Before, it signed sign-in
  sessions with a development secret anyone could read, and connected to the development database. A
  `PORT` that is not a port number also refuses to start, where before it was quietly replaced
  by 3101. Every image, bundle and chart Mend ships already sets these.

  Stored agent memory is no longer deleted when part of a session's harness home cannot be read: a
  folder that is there but cannot be listed leaves the memory delivered there as it was. A
  background job that fails is retried and logged with its whole cause, and a job queue that cannot
  reach its database fails the server's start with a reason.

- da085cd: A stopped Mend server now finishes shutting down before it exits, and reports how it was
  stopped: exit code 143 after SIGTERM and 130 after SIGINT. It no longer exits with 0 five seconds
  after the signal, whatever was still closing. A server that runs for weeks also stops keeping a
  lock for every project, screen and session it ever touched, and the t3 gateway keeps a bounded
  number of pull request and file listings per connection.
- faa0db3: The Mend server no longer exits when it cannot record whether a Service is reachable (a
  database outage while someone connects to a Service port, say). It logs a warning and keeps
  serving. A `MEND_DISPATCH_INTERVAL` that is not a duration now fails at startup instead of falling
  back to the default.
- 6a2bc95: When Run on a Service stops because a `[setup]` step did not finish, the server now
  answers with a refusal of its own, `ServiceSetupFailed`. The status (422) and the words are the
  same as before. The answer also carries the step, how it ended (its exit code, or that it ran past
  the step limit) and the end of its output as data. `mend service run` prints the same reason as
  before.
- 197968b: The Mend server's session engine is now reached through a few small services, one for
  each kind of thing a person does to a session, instead of one large one. Nothing changes in what
  the server does.
- a7d8801: The Mend server's session engine is built from smaller parts, each with one job. Nothing
  changes in what the server does.
- 5f07c48: A session's line no longer says "per-person users not yet known for this image; checked
  while this workspace starts" while Mend checks a new workspace image. The check still runs during
  the start, and the next launch on that image uses its answer.
- 1e83122: On a session page, `Ask before acting`, Fast and a model picked in the composer's menu
  now hold for every later message, as the menu shows. Before, only the first message after a pick
  went with it: the next ran on the agent's launch choice, so with `Ask before acting` still ticked
  the agent ran commands without asking.
- f40d99c: The server keeps each session's live state, locks and background work in one scope per
  session, closed a few minutes after nothing holds it, and drops a worktree's or an executor's lock
  once nothing waits for it. A long-running server no longer keeps something for every session it
  has ever seen, and attaching the same run twice no longer starts a second supervisor.
- c2cc782: `mend server setup --url https://<origin>` now works when you run HTTPS yourself on the
  server in front of Mend (nginx, Caddy, a Cloudflare Tunnel) and Mend's port stays on loopback.
  Setup used to refuse it with "--bind and --url must both describe localhost exposure", although
  `mend doctor` suggested exactly this command. Until the first account exists, anyone who reaches
  the origin can create it, and setup says so. A plain `http` URL beyond this machine on a loopback
  bind is still refused, now with a message that says how to fix it.
- a8526fd: Going back to First project from the Organization step in setup no longer shows "This
  page didn't load" with `CancelledError`. When the web app's event stream opens again, or
  reconnects, a read already under way finishes, instead of being cancelled and started again.
- a106685: Stopping setup no longer lets a step run its next command. Stop now pauses every process
  the step started before it ends any of them, so a step's shell can no longer see a command it
  waits on end and go on to the next line, such as a `rm`, a `git` write or a migration, in the
  worktree or workspace.
- b01fe23: In a session's Slack thread, **Open preview** is the message's main (green) button while
  the preview answers or starts, and it is gone after a person stops the preview: a person's Stop is
  never woken, so the button would only lead to the stopped page. The line still says who stopped
  it.
- 496caee: A session's Slack thread shows its worktree's previews. Under the status line, each
  preview has a line, such as `preview · web · starting · setup`,
  `preview · web · answered HTTP 200 · observed`, `preview · web · stopped by Maria` or
  `preview not prepared · web · <reason>`, and an **Open preview** button when Mend can open it. The
  button opens Mend's sign-in for the preview at `APP_URL`, which checks that the person can see the
  project. The link holds no credential and no preview host. The message moves as a preview
  prepares, starts, fails or stops, whichever session of the worktree runs it. A readiness check
  that repeats the same answer does not edit it. The end-of-session reply carries the previews as
  they read when it was posted. A Slack Connect channel shows previews only when the owner turned on
  external channels. A private project's channel thread shows none, and making a project private now
  edits its threads at once. With the preview gateway off, Slack shows no preview.

  The status message has one writer after launch, and Mend compares it whole, so a button that
  appears or goes reaches Slack. An edit Slack refuses waits for Slack's `Retry-After`, or backs
  off, on every worker, and Mend stops editing a message that was deleted or whose channel is gone.
  A thread whose previews cannot be read for a moment keeps the ones it shows, and its replies still
  post. The Slack reporter now shares the server's events connection, so a server pins four LISTEN
  connections instead of five, and the reporter looks at every active session again when that
  connection drops and once it is back, so a change made in between reaches Slack.

- 6b7c6f1: Add Open preview to the latest Slack turn reply with Push and open pull request when the
  preview becomes available, including follow-up turns.
- 998f0fe: The Mend server's launches, its protocol host, resources, Executor and landing are now
  each made of a few small services instead of one large one. Nothing changes in what the server
  does.
- fd96f9b: The Mend server's Sealant client, repository store, Slack runner and reporter, removal
  and the t3 gateway's state and Mend client are now each made of a few small services instead of
  one large one. Nothing changes in what the server or the gateway does.
- 06ef59c: When a server reports to Sentry, each of Mend's spans is named for the operation it
  times, in the area it belongs to (`mend.workspace.install_dependencies`, `mend.memory.deliver`,
  `mend.turn.steer`), with a short description of its own ("install workspace dependencies") instead
  of a word copied from its name. The web tier's procedures read in snake case
  (`mend.web.sessions.inbox_row`). A request no route matched is named by its path with its IDs and
  codes taken out, and a call's path and URL never carry a CLI sign-in code, a link's token or a
  resource's name.
- 38bd550: A session that claimed a hot standby saves when you stop it. Before, if the session was
  read while it was still starting (as `mend run`, `mend codex`, `mend claude` and `mend shell` do
  every few seconds), the stop could stay at "saving" and then read "not saved · workspace kept",
  and the container or Boat VM stayed up until you pressed "Discard unsaved and stop". Nothing was
  lost: the answer that held the stop up came from the standby before your session's worktree was on
  it, and Mend no longer counts such an answer as your session's unsaved work. A session already
  kept this way saves without a discard: once the server runs this version, Mend tries its stop
  again on its own, as it does for every kept stop, and the workspace ends.
- 226ba0f: A session that starts on a warm standby workspace keeps that workspace. Before this fix,
  one rare ordering could remove it without saving about a second after the session started: Mend
  drained the standby while a launch claimed it, and the ten-minute hot pool sweep marked the claim
  failed in between. Mend now checks for the session again once the standby is out of the pool, and
  stops a workspace that has a session as a session's workspace, which saves its work. Standbys that
  nobody claimed are still discarded, so their VMs end on Boat.
- d1039ea: A session that claims a hot standby whose re-plan fails now runs anyway, and leaves no
  standby running.
  - **Mend asks the standby to re-plan again.** A re-plan that fails, usually because a connection
    dropped, is asked up to three times within the launch's three minutes. sealantd's re-plan gives
    the same result when asked twice.
  - **Mend reads whether the re-plan took from the standby itself.** If the standby reports this
    session's worktree under the claim's epoch, the re-plan took and only its answer was lost: the
    session runs on the standby. If it still reports its `standby-<id>` placeholder, the re-plan
    never took, nothing of the session is on it, and nothing ran in it. Mend then discards the
    standby instead of trying to save it, and the session starts on a fresh workspace. Before this
    change the session sat at `starting · relaunch`, its stop read "not saved · workspace kept"
    after ten minutes, and on Boat its VM ran until someone pressed "Discard unsaved and stop".
  - **The fresh workspace can reach Mend.** Ending the standby also took the session's channel to
    Mend with it, so the fresh workspace's first request was refused and the launch failed
    (`wrong parent: chain head is n=0`). Mend now opens the channel again before it creates the
    fresh workspace.
  - **A Stop during the re-plan stops the launch.** Mend asks nothing more, starts nothing, and the
    Stop ends the standby. Before, the launch went on to a fresh workspace for a session its owner
    had stopped.
  - **A refused claim's drain no longer fails on `integer out of range`.** A standby's placeholder
    epoch is a time in milliseconds; the columns that keep an epoch are now `bigint`.
  - **Sessions that failed this way before the upgrade read what is known.** A failed session whose
    words said "the claimed standby may hold work not yet saved", and that has no drain left, now
    says that Mend could not confirm the standby had its worktree and that its command never ran. A
    session already kept this way ends at the capture reaper's next pass.

- 701586e: A message sent into a running turn stops reading "Sent into this turn" as soon as the
  agent takes it: Mend records when Claude Code or Codex read the words, and the conversation then
  shows the message as any sent message, placed where the agent read it.
- 98c042c: The server no longer exits when stopping a session hits a bug, and reports bad
  configuration plainly:
  - Stopping a session from inside its workspace, when the stop hits a bug, now logs a warning.
    Before, the failure ended the Mend process.
  - A malformed `MEND_BLOB_STORE`, a contradictory deployment setting or a CA file Mend cannot read
    now stops the server with that setting's own error, instead of an unexplained crash at start.
  - The t3 gateway logs why it stopped following Mend's event stream, instead of going quiet.
  - Connecting a Boat key removes the account it just made however the connect fails, not only when
    another connect won.
  - Several best-effort steps (pointers after a member is removed, MCP app capture, auto-naming on a
    message, reading back an agent's memory, preview access checks) now recover only from the
    failures they expect. A bug in them fails the work, or is logged as an error with its whole
    cause.

- 34354c0: Stopping a running command or terminal agent (`mend stop`) now holds end ownership across
  the process close and status write, so the PTY watcher and run supervisor wait for the stop
  instead of recording the close's signal exit first as `exited · code -1` (`agent failed`).
- f4671f2: Stopping a session's agent no longer sometimes closes a shell you have open beside it.
  When the agent ended the instant its terminal closed, Mend could see that end before the stop
  recorded it, read the stop as one with no agent to end, and close the session's shells too. The
  shell now stays open and keeps the workspace up, as it does on every other stop.
- 69a1472: A conversation keeps saving through a database restart or a dropped connection, and a bug
  that fails one streamed item no longer holds every later item of its turn behind it: that item is
  dropped and logged as an error. An agent output line over 64 MiB is dropped with a warning, and
  the lines after it still read, so a runaway line can no longer fill the server's memory. When the
  agent's recorded output has lost its start, rebuilding the conversation keeps the fuller text
  already saved. The phone and the t3 gateway now re-read, once their event stream is open, whatever
  they read before asking for it, and the web app does the same when its stream opens again in a
  tab, so a change made in between still shows.
- 2cda117: While Postgres is restarting or failing over, Mend waits only for storage itself to come
  back: a session's run, a protocol session's turns and a rehydrate after a restart pick up once the
  database answers, as before. A bug met on the way is no longer retried as if it were an outage:
  the run it broke settles and the log says why.

  A rollback in progress now refuses new work with a 409 that every route declares: launching,
  resuming or switching a session, opening a shell, adding or running a Service, pasting an image,
  taking a checkpoint, opening a review or starting a session. Slack and the start dialog show the
  refusal's own words, and an agent hook reported during a rollback is answered with a 409 instead
  of a server error.

  A background loop that is stopped (a shutdown, a session's Stop) now stops instead of carrying on
  as if the stop were a failure it could recover from.

- fee48fe: Stopping a queued message now always stops it. Stop cancels the message in the same step
  that reads it, so dispatch can no longer take it in between. A Stop that lands just as dispatch
  takes the message interrupts that turn once the agent starts it, instead of interrupting whatever
  the agent was running then. A follow-up or opening prompt whose delivery Mend could not confirm is
  no longer sent again when it is retried after a restart, as its "Mend will not resend" note
  already said; you can still send the words again yourself.

  A database blip no longer drops things that should survive it. A blip during a conversation
  stream's keepalive check keeps the stream open, and the check runs again on the next tick. The t3
  gateway stops following a live session only when Mend answers 401, 403 or 404, and follows it
  again after anything else. Recovery after a restart waits out a blip while it reads the
  conversation, so a surviving agent is hosted again instead of being left running with nothing
  attached.

  The web app's live updates come back as soon as the network does or the laptop wakes, rather than
  up to a minute later. A reconnect also refreshes agent logins, GitHub, and message and settle
  settings.

- f05efcf: Find in a T3 Code thread no longer risks taking the gateway down on a message nested
  thousands of levels deep, such as a pasted run of `>` quotes. A message whose lines nest more than
  100 quotes or list markers is searched as written instead of being parsed.
- 677d5da: T3 Code's Merge back saves a fork's selected context for its direct parent's next
  message. A newer merge-back from the same fork replaces its pending context. The action starts no
  turn, performs no Git merge and copies no files. Saved context survives Stop, Resume and deleting
  the fork; the parent's next message uses its sender's usual login.
- 026b780: When you run HTTPS yourself in front of Mend (`mend server setup --url https://<origin>`
  with Mend on loopback), setup now says how to reach the rest of the server from your other
  devices. For T3 Code, serve the gateway from that HTTPS on a name of its own, such as
  `https://t3.<host>`, to `http://127.0.0.1:3120`, and add that as the Remote link; behind
  `tailscale serve`, serve it on port 3120. For workspace SSH, which HTTPS cannot carry, publish it
  on a private network with `--ssh-bind`. Setup used to name only `http://127.0.0.1:3120`, which
  works on the server alone.
- aa9db3a: When the T3 Code gateway's find worker exits while it waits for the next search, the
  gateway now starts a new one and frees the old worker's slot. Before, the next find in a thread
  could wait forever on the exited worker and keep one of the four worker slots that find and
  highlighting share. A worker that exits as it starts, or just after it answers, no longer stalls a
  search either.
- 98c3ef3: The gateway that lets t3code's clients pair with Mend now builds each person's hub from
  smaller parts. Nothing a person sees changes.
- 0a49109: A message sent through the t3 gateway just after its session's agent stopped for idleness
  no longer waits an extra 2 seconds or more before the agent is launched again. When Mend refused
  the send because the agent had stopped, the gateway could send again on a read of the session that
  began before the stop and still showed the agent running. Mend refused it again, and the wait
  doubled each time. The gateway now sends again only after a read of the session's project that
  began after Mend refused.
- fc4cf72: The T3 Code gateway speaks t3code v0.1.2. Pair a t3code v0.1.2 client with Mend. "Send
  now" on a queued message sends it when the thread is stopped, and is refused while a turn runs, as
  t3code's own server refuses it. Settle and snooze follow v0.1.2's rules: a turn that completes no
  longer wakes a snoozed thread, settling ends a snooze, and a settle, snooze, pin or order sent
  again gets the answer it first got and is never applied twice, even after other commands or a
  restart. A terminal that was closed or stopped stays that way when a client reconnects. A missing
  `t3.json` reads as absent, not as a failed read.
- abdc52e: A T3 Code launch in a new worktree no longer fails when Mend leaves one of the startup
  wait's session reads unanswered, as it can while several workspaces start together. The gateway
  asks again a second later, until the launch's 10-minute deadline. Only a refused device or a
  missing session ends the wait sooner. Asking again only re-reads the session, so the opening
  message is still sent once. The server logs a session read that takes a second or more
  (`session detail read was slow`).
- a07afb4: Show captured Codex MCP apps inline in T3 Code, with authenticated sandboxed HTML and
  live tool, resource and model-context callbacks. App context belongs to the conversation on
  screen, including forks, and is supplied to its next Codex turn. Claude MCP apps remain
  unsupported, matching T3 Code v0.1.2.
- 7e43061: A message sent from T3 Code through Mend's gateway shows once. Mend stores the turn a
  moment before it answers the send, and a read of the thread in that moment showed the same words
  twice: Mend's turn and the message still being sent, one under the other. The gateway now shows
  that turn as the message itself, also to a client that reconnects during the send.
- e227e4b: Add repositories by Git URL or the GitHub picker in T3 Code, and rename adopted projects
  without moving their stores or sessions. GitHub lookup uses the person's connected login. Private
  picker selections use SSH with their configured Mend key or bridge, matching Mend's own adoption
  flow.
- f89aa4f: In T3 Code through Mend's gateway, a message sent while a turn runs shows only in the
  Queued panel until it is sent, then once in the thread; before, it also showed in the thread while
  it waited. A tool step from a turn that has finished no longer shows as waiting forever when Mend
  never recorded its result: it shows as failed, as T3 Code shows its own. A background command,
  task or sub-agent that outlives its turn still shows as running until it ends.
- 5bc2a9e: When a session you attached to goes back to being a conversation, whether you chose
  Continue as a conversation in the web or the terminal stayed closed, `mend attach`, `mend resume`
  and `mend rejoin` now say it "continued as a conversation" instead of "session ended".
  `mend message` to a session whose agent runs in a terminal now types the message into that
  terminal at its next turn boundary.
- 46aced6: A link that wraps over several rows of a web terminal opens whole. Before, Ctrl-click
  (⌘-click on a Mac) on a long sign-in URL, such as the one `claude mcp login` prints for an MCP
  server, opened only the part on its first row, which the server refused. Hovering any row of a
  wrapped link now underlines the whole link, and the click opens all of it.
- 96b7703: When a server reports to Sentry, its traces now read at a glance. Each span is filed
  under a real operation with a description: a request under its route, a call to sealant under its
  path with the IDs templated out, a database query as a short line naming its table that Sentry no
  longer blanks to `[Filtered]`, and Mend's own work as `mend.<area>.<operation>`. Lookups that only
  passed a call along no longer add a span of their own, and the web app no longer makes a span for
  its five-second read of a session's Executor calls.
- 464ee0f: When a server reports to Sentry, a trace now shows the steps a person would name, in
  plain words: `mend.auth — authenticate request`, `mend.access — authorize session`,
  `mend.session — launch session`, `mend.sealant — create workspace`. Helpers that only looked up a
  row, checked a guard or passed a call along no longer add spans of their own, so a launch no
  longer shows a stack of wrappers or an `Autogrouped` block. Health checks no longer make a trace
  each unless they fail, and a database query that ran outside any request or background job is no
  longer sent on its own.
- c54d438: Mend's traces in Sentry end. A Mend process with telemetry off, such as the T3 gateway,
  which the server never gives a DSN, makes no spans and sends no `traceparent`. Before, a gateway's
  polling put a day's requests into one trace. An event stream's or a socket's request span ends
  once it opens. What a running session does after its launch (supervision, process watchers,
  capture flushes, naming) is in traces of its own, linked to the start, so the start's trace shows
  the launch while the session runs. A sweep or a reaper pass that found nothing to do leaves no
  trace. The bundled sealant is 0.40.0-next.956, whose SDK sends no trace header when the caller's
  tracing is off.
- b2f692d: A conversation turn's checkpoint now sits after the turn it belongs to.
  - **The right line after each turn.** Mend records which turn each checkpoint was taken for, so a
    message sent the moment a turn ends no longer moves that turn's checkpoint under the next turn.
    Going back to a turn's line gives that turn's files, and Show changes opens that turn's changes.
  - **A message sent as a turn ends waits for its checkpoint.** It reaches the agent once Mend has
    saved the turn's files, usually a fraction of a second later, so the checkpoint holds only that
    turn's changes. If saving takes longer than 10 seconds, the message is sent anyway.
  - **A checkpoint Mend can't vouch for says so.** When the next turn had already started, or the
    workspace hadn't confirmed it saved the turn's last changes, the checkpoint is still taken and
    its details say which.

- aaa7f72: The Mend server now tells its own refusals apart from Sealant's failures by their kind: a
  busy session, a workspace being replaced, a launch stopped or refused, a step that did not finish,
  a mode switch or hand-over that did not happen. Every refusal still reaches the web app, the CLI
  and t3code in the same words and with the same status, and nothing a person sees changes.
- e8a09a2: `mend uninstall --server` removes every per-workspace Docker network Sealant creates for
  an installation's live or leftover workspaces (`-network`, `-egress`, `-isolated` and
  `-proxy-egress`), not only `-network`. Before, uninstalling while a session was running left its
  egress and egress-proxy networks behind on the Docker daemon.
- 9eb698e: In a session's Change tab, each comment under `Comments <n> not sent` now has
  `Mark addressed` and `Dismiss`, so you can take a comment back before it reaches the agent. A
  dismissed or addressed comment leaves the list and the next send. A change-level one shows as a
  card below with `Reopen`; a line comment's `Reopen` is on its card in the diff.
- a7c5fa1: Mend's web app can report its errors and traces to a Sentry its operator runs: given
  `SENTRY_BROWSER_DSN`, the browser loads Sentry's SDK, sends what an error screen caught and a
  trace of each page, and carries the trace on its calls to Mend's server. Without it, which is the
  default, the browser loads nothing of Sentry and sends nothing anywhere. Nothing about the person,
  no cookies, headers, request bodies or query strings are sent, and session replay stays off.

  A page that the server drew with a refusal, such as a session that no longer exists, now keeps the
  same screen once the browser takes over.

- b801226: Web: Projects, a project, Skills and Settings get a one-row header like a session's.
  Enter starts a new session from the composer and Shift+Enter makes a new line. Your pointer stays
  visible over a session's screen when the screen falls back to noVNC.
- 28e3106: Web: a session's composer keeps the same centred width on every tab.
- 4e9c535: Web and mobile: dark mode moves to a slate palette with stronger borders, clearer panel
  edges and brighter secondary text.
- 94802b7: The web Services card's Open goes to the worktree's preview of that Service when the
  preview gateway serves it (ADR 0017 delivery step 10b): a link to `/preview-auth`, which signs you
  in to the preview's own address. An https Service and an adopted one keep their own address, and
  Open waits until the card has read the worktree's previews. The preview's status line shows under
  the Service's row and keeps its age current, the worktree's own line (such as
  `preview not prepared · change not captured`) shows below the rows, and a preview that a sibling
  session of the worktree runs gets a row of its own that says so. The card re-reads on each step of
  a preview's preparation. `GET /worktrees/:id/previews` now also says, per preview, where it opens
  (`open`), which Service and session it binds (`boundTo`) and its status as facts (`facts`), and
  whether a start is under way (`starting`). With the gateway off, Open is the Service's own
  address, as before.
- 24f0398: Mend's web server joins the trace a browser or a client starts: each call it handles is a
  span of its own, the calls it makes to Mend's API are children of it, and the caller's trace goes
  on to the API. With `SENTRY_DSN` set, the web server sends those spans to Sentry, and reports a
  failure of its own (Mend's API not answering, an answer it cannot read, a bug) with the trace it
  happened in. Refusals the API answered are not reported again. Without a DSN nothing is sent.
- 98612a4: In the web app, a session's conversation and composer sit in a centred column on a wide
  screen. Resume moves out of the session header into the middle of the stopped screen on the Screen
  tab, so no button appears when you switch tabs. The header and tab line of Projects, a project,
  Settings and Skills stay put while the content below them scrolls.
- 76b0f13: On a session's page in the web app, sending a message no longer pushes the conversation
  up: while you are at the bottom it stays there as your message and the agent's reply arrive, and
  if you scrolled up to read it stays where you are and offers the way back to the latest. The
  Terminal tab of a conversation opens a shell by itself for the person who types there. The side
  panel shows the screen live instead of its size, and the tab line no longer shows a stray
  scrollbar.
- aed4e2f: When the web app reports to Sentry, its traces read more clearly. Every request to Mend's
  server is named `POST /trpc/:procedures`, however many calls it carries, with one span per call
  under it (`load inbox row`). Clicks and layout shifts are named for the part of the page they
  happened in (`SessionRow`, `Composer`), never a list of style classes, and no button's label is
  sent. Pages under an address no page owns read `/settings/*` or `/*`. A poll, a refetch or a click
  after a page has loaded now starts a short trace of its own, so a tab left open no longer grows
  one trace for as long as it stays open.
- d30faa9: When the web app reports to Sentry, a session page's load holds only what the page read
  to show itself. What an update from the server makes the page read again, and a read the page
  repeats while it loads, is now a short trace of its own. A page that kept receiving updates used
  to hold one load open for seconds and send thousands of spans in it. Mend's own spans in the
  browser are now named by what they do, in a few plain words: `start session`, `send message`,
  `show first agent output`, and `load session messages` for a call to the server.
- d55cb12: The server's logs and traces now include the requests a workspace makes to Mend over its
  session channel (services, repositories, resources, git and capture uploads), and a capture upload
  that fails on the server is logged with its cause. Stopping the server now also stops the channel
  requests still running.
- bfe84b3: The agent's workspace note now explains previews: what `[preview]` in `mend.toml` is,
  with an example; that the agent writes `mend.toml` itself (a person can scaffold one on their
  machine with `mend service init`); that Mend prepares the preview after a changed turn; and that
  people open it from Mend (Open preview on the Slack status message, Open on the web's Services
  card, Preview on the phone), since its address is not visible from the workspace. An agent asked
  for the preview now says where it is.

## 0.36.0

### Minor Changes

- 4d85059: What Claude Code learns about a repository now outlives the session. Mend keeps each
  person's agent memory per project: every session you start on it receives your memory, and what
  the agent learned is saved back when it ends, keeping both sides' lines when two of your sessions
  changed the same file. A second session of yours in a running workspace does not deliver memory
  that is already in place. `mend memory import`, run in a checkout, brings the memory Claude Code
  keeps for it on your machine. A file both sides have is merged keeping both sides' lines, and a
  note's frontmatter is merged key by key, with your machine's differing value kept as a comment.
  Mend remembers what it imported from each checkout on each machine, so the next import from there
  merges only what changed since and does not bring back a file removed in Mend. `--dry-run` shows
  the plan for each file, and every version an import replaces is kept. The import reads no
  transcripts, logins or settings. `mend memory`, `mend memory show` and `mend memory rm` list,
  print and remove your memory.

  Your memory never reaches anyone else's sessions, and is credited only to you. In a workspace that
  shares one home, the server records whose memory the home holds and only that person's sessions
  read it back. A launch in a worktree another person used first saves their memory for them and
  moves it aside, never deleted. A Codex session there that joins someone else's executor starts
  with memory off. Migration 0111.

- 10e09bd: The `ambient` git mode is gone. Projects that used it now use their creator's own git
  access mode (`mend keys mode`), or the Mend key when they never chose one: migration 0129 moves
  them on upgrade, and new projects default to `mend-key`. On a server from `mend server setup` or
  the Kubernetes chart, ambient meant the server container's own git and ssh setup, which is empty,
  so it reached only public HTTPS remotes. Both remaining modes reach those the same way, with no
  key and no shared agent: a bridge project with nobody running `mend keys share` now adopts and
  fetches an HTTPS remote instead of refusing for want of a signer. For an SSH remote, add your Mend
  key on the git host (`mend keys`) or share your agent (`mend keys share`, for a key that stays on
  your machine, such as a YubiKey). `mend adopt --auth ambient`, or an older client asking for
  ambient, is refused with a line naming `--auth mend-key` and `--auth bridge`. The dashboard's
  adopt offer lists `mend-key` and `bridge` and starts on your own mode, and the web adopt panel and
  project setup offer the same two. Recorded git operations keep the mode they ran under, `ambient`
  included. A server run from source as your own user still uses that user's git config (credential
  helper, `insteadOf`) for HTTPS remotes in either mode. Mend picks the signer by the URL git
  actually dials, after `insteadOf` (and `pushInsteadOf` for a push), so an https origin rewritten
  to ssh signs with your key or bridge. Wherever Mend resolves no signer, including a session's
  fetch of an unknown base, ssh runs with no config, no default keys and no agent, so it refuses
  rather than answer as the server process. The bridge no longer offers the server process's default
  key files beside the shared agent's keys. The dashboard reads your saved mode on its own, so its
  adopt offer starts on bridge even in a terminal with no agent to share.
- 7102a9d: A project's install command is now an "Automatic install" switch in the Dependencies card
  on its Setup page, on for every project. On, in capture mode, Mend picks the command from the
  lockfile at the root of the repository and runs it before the agent starts. The card shows what it
  detects on origin's default branch as last fetched, for example "detected · pnpm install
  --frozen-lockfile · from pnpm-lock.yaml on origin/main", and says "not read" when it could not
  read the tree. A custom command still replaces the detected one. Off, Mend runs no install for the
  project, in a session or in the install that fills the shared dependency cache; an agent can
  install by hand. A dependency tree already in saved state or the shared cache is restored either
  way. In co-located mode Mend runs no install, and the card says so.
  `PUT /api/projects/:id/install-enabled` sets the switch, and queues the install only when it goes
  from off to on; `GET /api/projects/:id/install-detection` reads the detected command. Migration
  0110 adds the column.
- 815ddef: A Claude workflow started in a protocol session now shows on the phone while it runs. Its
  card sits on the turn that started it and keeps updating after that turn ends: each phase, each
  agent's state, model, tokens and current tool, and the totals. Background agents and commands get
  the same card. When the workflow ends, Claude starts a turn of its own to report it. Mend used to
  drop that turn, so the result never appeared; it is now recorded, reads "the agent continued", and
  its reply reaches Slack like any other. A message sent while that turn runs waits for it.
  Automatic landing decides that turn by the request that started the workflow. A session whose
  workflow is still running is active: the idle stop never ends it, however long the workflow runs
  or goes quiet, and the phone shows it working. Once the workflow ends, the idle minutes count from
  then. A task whose agent process ended reads stopped.
- 974f020: Codex memory is carried per person per project, like Claude's. Mend turns Codex's memory
  on in every Codex session it starts, keeps Codex's memory folder and summary database with your
  other memory, and carries your earlier Codex conversations on the project into each new session,
  so Codex has something to learn from. `mend memory import` also brings the summaries Codex made on
  your machine of conversations held in the repository. `mend memory show codex:MEMORY.md` shows
  Codex's files. Codex's summary databases are merged by conversation.
- 5bbbe92: Workspaces carry `bun` and `unzip` by default. New installs list both in the default
  workspace packages, and migration 0127 adds them to every saved managed family environment that
  lacks them: the instance's, each organization's and each project's own. A custom base environment
  is left as it is. Each project's image rebuilds once, on its next launch, and grows by about 80
  MB. Standby workspaces from before are replaced, since their image no longer matches. pstack needs
  bun for `orch`, `watch-pr` and `ship-pr`. The machine scan under Suggestions from this machine
  also offers `bun` and `unzip`.
- 719ccde: `mend server upgrade --from-preview` moves a server on a preview numbered before the next
  channel (`0.36.0-preview.K`) to a next build or a new-style preview of the same version, once.
  Such a preview sorts above both, so a plain upgrade refuses it as a downgrade; the refusal now
  names this option. Before anything stops, the upgrade reads the migrations both databases applied
  and refuses, naming them, when the target image lacks one, changed one (Sealant's, by hash), or
  would skip one (a Mend migration below the highest id applied). A failure before the target starts
  recovers the preview's own image, as any upgrade does.
- fa75714: A Stop on Garage, the bucket `mend server setup` installs, no longer waits for its upload
  links to expire before its final save seals. Before, every such Stop waited about 10 minutes,
  longer after a large upload. Workspaces now send each upload's SHA-256 (sealantd 0.20), and Mend
  binds every upload link to the bytes it was minted for: Garage refuses any others through it, so a
  link can replace nothing, and the seal stands once the save is read back. An object up to 5 GB
  goes up as one bound upload instead of in parts. A restart of Mend holds no Stop. Mend reads a
  save back once, and checks packs on worker threads, up to eight at a time, as they arrive rather
  than when the session stops. A Stop still waits for an object over 5 GB, for an executor whose
  sealantd does not send SHA-256 (one started before the upgrade), and in the 20 minutes after the
  first start that follows this upgrade.
- 6156c33: `mend server setup` on a terminal with no flags asks its questions one at a time, in
  plain words: how people reach this Mend (just this machine, your private network or Tailscale, or
  the public internet with HTTPS), whether VS Code Remote-SSH reaches it from other machines, the T3
  Code gateway, the mirrors, and one organization or several. It reads Tailscale's name and address
  and what Tailscale Serve forwards, where your domain resolves, and whether 80 and 443 are taken,
  and says what it observed. On an existing install it shows what is saved and lets you change one
  thing. It ends with what changes and the same command with flags, and applies on a yes.

  Flags keep their meaning, and each changes only what it names. `--declare <item>` adds to the
  saved statements and `--declare none` clears them, `--undeclare <item>` takes one back, and
  `--origin none` clears the extra origins. A run with flags on an existing install says what it
  changes. With no terminal and no flags, a fresh install is refused and the message names the
  flags; `--yes` takes the defaults.

- c1ddcd1: `mend handoff ["prompt"]` copies the branch in your checkout into a new session: the
  commits ahead of the merge base with the default branch, the staged, unstaged and untracked files.
  The checkout is not written to. Gitignored files, `.env*` files, files over the server's file
  limit and files with a git filter attribute stay behind, each named. A `.env*` file inside a
  commit ahead is named with its commit, and an edit hidden by `assume-unchanged` or `skip-worktree`
  travels and is named with its bit. With a prompt the agent starts on it and the command returns;
  when it does not start, the CLI names the `mend <harness> --project … --worktree … '<prompt>'`
  that sends the same prompt. Without a prompt the workspace is held with no agent. The checkout's
  origin must be the project's origin (same host, port and path; path case counts except on
  github.com), an unadopted origin is offered for adoption (`--yes` without a terminal), and an
  older server is named with its version before anything is built. `mend resume` takes `--project`.
  The dashboard and `mend sessions` say `handed off from <machine>` on the worktree and its
  sessions.
- 62ae74f: `mend run` works for scripts. It prints the command's output (it printed record summaries
  such as `pty-out 9B @0`) and exits with the command's exit code. Its own lines go to stderr, so
  `out=$(mend run -- git log -1)` holds the command's output alone. `--detach` returns once the
  command runs, and `--json` prints the session and process ids (and, without `--detach`, how the
  command ended).

  A command the platform would refuse is refused before anything is created: more than 64 words or 1
  MiB, a word over 131,071 bytes, a program with leading or trailing whitespace, or a NUL byte. An
  argument may be empty, start with a newline or span lines, so a `bash -lc` script that starts with
  a newline runs (it used to create a session and then fail its launch).

  New: `mend logs <session> [--follow]` prints any session's recorded terminal output, and
  `mend wait <session> [--timeout <duration>]` (`90`, `90s`, `5m`, `1h`) returns once its command
  ended, with its exit code (124 on timeout).

  `mend run` and `mend logs` give stdout no more than a slow reader takes and exit only once it has
  all of it, waiting at most 5 seconds at exit for a reader that takes nothing. A signal stops
  watching with exit 128 + its number (130 for Ctrl+C) and puts the terminal's modes back, for
  `mend logs` too. Output that could not be delivered in full fails the run (exit 1).
  `mend wait --timeout` bounds every read and retry, never counts a previous process's end while a
  resume starts, and takes `--process <id>`.

- e720140: One model picker, the same on every client, and the server owns the list. The models each
  harness offers live in a table on the server, editable in place, and `GET /api/harnesses/models`
  hands every client the same list with the default and the efforts each model takes. Claude is
  offered by family alias (`fable`, `opus`, `sonnet`, `haiku`), which Claude Code resolves to the
  latest model of each family; a Claude session with no model chosen runs the latest Fable instead
  of Fable 5. Codex lists what `codex debug models` offers, GPT-6.1 Sol first and the default, and
  gains its `ultra` effort. The web composer, the phone's session composer and the VS Code picks
  choose from it with the default preselected; `mend models` prints it, and `--effort` takes `ultra`
  where the model does. Every picker offers only the efforts the chosen model takes, a launch turns
  an effort the model cannot take into the highest it can, and a saved model that is no longer
  listed reads as the default. Every session records the model and effort it was started with: the
  session page, the phone's session header and `mend sessions` show them.
- bc7e4f6: A Claude session also gets your own Codex login, and a Codex session your own Claude
  login, when you have connected it, so the agent can run `codex` or `claude` on your login: a Codex
  review from a Claude session, or pstack's Codex seat. Only your own logins are given. In a
  per-person workspace your other agent's login goes into your own home, and under shared control
  there a sender's turn reads the sender's own login, never the session owner's. In a workspace that
  shares one home, a join or a steered turn runs on the logins of whoever started it, these
  included, as before. A login of the other agent that is missing or needs reconnecting is left out,
  and the session starts without it. To give each session its own agent's login only, turn on **Give
  my sessions only the selected agent's login** in Settings → Connected accounts, or run
  `mend agent-logins selected` (`mend agent-logins all` turns it back). Migration 0131.
- 7e23de3: Hot sessions keep standby workspaces with per-person workspaces on. A standby starts in
  the layout its owner's new worktrees would run in. Where they run per person, it starts as its
  owner: their own Linux user, their logins written into their own home, no dotfiles at start, and
  its restore giving the worktree to them and the `mend` group. Their next session in a new worktree
  of theirs claims it, and the workspace's per-person preparation runs then, as a cold per-person
  launch's does; their dotfiles are fetched while the standby moves onto the worktree. Where new
  worktrees run with one shared home, standbys start with one shared home, as before.

  A standby serves only a launch decided in the layout it started in, for its owner, in a worktree
  they started: another person's session, the operator's `harnessLayout` asking for the other
  layout, or a worktree that has already run per person starts cold, and is never handed a standby
  that would then be stopped. Once claimed, a standby's layout stands: if Mend learns between the
  claim and the launch that the image cannot run per person, the launch runs with one shared home in
  that standby and says why. While the Sealant control plane cannot be asked, the pool keeps the
  standbys it has. A database migration records each standby's layout; standbys from before it start
  with one shared home, as they did.

  A claimed standby whose worktree changed since the claim is stopped before anything runs in it,
  and the session starts cold. A change to a person's dotfiles does not replace their standbys,
  which fetch dotfiles when claimed. While the Sealant control plane cannot be asked, an image known
  to run with one shared home still has its standbys claimed.

- 0dc3fde: Per-person workspaces (ADR 0016) are on by default. Each person who runs anything in a
  new worktree's workspace gets their own Linux user and home, and everything they run runs as them:
  their agent, shells, Services, `git push` and the `mend` helper, with their own Mend key or signer
  and Git author. `MEND_HARNESS_LAYOUT` is `person` unless set (an empty value counts as unset);
  this includes a loopback server on the capture store, the default `mend server setup`.
  `MEND_HARNESS_LAYOUT=shared` keeps new worktrees on one shared home. A worktree that has run per
  person stays per person whatever the setting.

  Each person's agent runs on their own Claude, Codex, GitHub and ChatGPT logins, written into their
  own home and removed when their last process there ends, never on another person's. A session
  whose owner has not connected the provider its harness needs is refused before it starts, whether
  it is the first in the worktree or a join:
  `Connect Claude to start a session here. Connect it in Settings → Connected accounts, or run mend connect claude.`
  Logins, the session token and the Git author reach the home through a single-use pickup only that
  person can redeem, never through a command's arguments. The workspace's own token is refused for
  Git and the helper.

  Everything Mend delivers goes into each person's home, as them: skills, agent memory, secret
  files, the pi profile, carried Codex conversations, the default shell profile and dotfiles. Each
  person's conversations and memory are read back from their own saved directory, so two people in
  one worktree each resume their own conversation. Your agent waits for your dotfiles' `install.sh`
  when you started the workspace, or when "Start my agents after install.sh" is on
  (`PUT /api/dotfiles/start-after-install`). Otherwise it starts beside it and the session line says
  `install.sh running`, then `install.sh finished after the agent started`. Dotfiles that take over
  two minutes leave the agent starting anyway (`dotfiles still applying`), and Mend puts its links
  back once they land. When Sealant restores a worktree saved per person, each person's saved files
  come back as theirs and the worktree is given to everyone working in it, so each person's
  processes can edit it and use `sudo`.

  Where a workspace cannot run per person, a new worktree runs with one shared home and the session
  says why: a nix image, an image without `sudo`, an image Core reports it cannot run that way, a
  Kubernetes or Cloudflare workspace runtime (ruled out before any launch), a Docker host that sets
  no-new-privileges (checked before anyone is made), or a Sealant that does not run processes as a
  person. A worktree already saved per person is refused there, with the reason. A remembered "no"
  is checked again by the next shared launch when a shared workspace can see every reason (no
  `sudo`, no ACLs and the like), and after a day when a person could not be made; a "no" from
  no-new-privileges, an owner map refused or Core is kept until the image changes. A per-person
  workspace's first setup sends one short line per member of the organization, so an organization of
  any size stays far below Linux's limit on a command's length.

  Starting a session where someone else's runs says that everything you run runs as you, on your own
  logins, but either of you can read the other's files, logins included. A live session reads
  `Shared workspace with Anna · each of you runs as yourself · either of you can read the other's files.`
  A turn that waits for another person's agent says what it waits for. The API's session list and
  view list the people live in each workspace (`livePeople`). Everyone in a per-person workspace has
  passwordless `sudo` and can read the others' files: see Known issues.

- 4f26ac6: pi and opencode run as Mend sessions beside Claude Code and Codex: `mend pi`,
  `mend opencode`, and the web and VS Code launchers. Both run in the unified image (Sealant 0.39
  bakes them in) without permission prompts: opencode through its own permission setting at launch,
  never by writing your opencode config; pi asks none, and Mend answers its project-trust question
  with `--approve`. pi takes a model, a thinking level and an opening prompt, keeps its home
  (`~/.pi`: settings, sessions, extensions and packages) with the session, resumes with `--session`,
  and gets Mend's workspace note and skills in its own folder. opencode opens its TUI on the prompt,
  keeps its data and state directories with the session (its conversations, the model it last used,
  its prompt history), and reads Mend's note and skills from Claude Code's. A stopped opencode
  session resumes its own conversation (`opencode --session <id>`), never another session's in the
  same worktree; when Mend cannot tell which conversation is the session's, the resume is refused
  and says so, and a shell resume opens the shell. Neither tool's logins are kept with the session:
  not their `auth.json`, and not opencode's MCP logins (`mcp-auth.json`).
- 36e7fd3: `mend connect pi` sends your pi setup to Mend, and every pi session you start receives
  it: your extensions, themes, prompt templates, settings, `mcp.json` and keybindings. A setup Home
  Manager links in is read through its links, and a package named by local path is copied in. Before
  pi starts, the session installs what your extensions import and the packages your settings
  declare. A package that fails to install, such as one that needs a compiler the image lacks, is
  left out of that session and the terminal says why, instead of stopping pi. Settings changed
  inside a session keep their values. `--dry-run` shows what would be sent and what stays on your
  machine: your login, sessions and installed packages never leave it.
- d5464b9: A pull request the agent opens with `gh pr create` is recorded when the turn that opened
  it ends, not when the agent stops. The look reads the pull request the turn named, in a command's
  output or the agent's own message, and keeps it only when GitHub says it was opened during that
  turn; it runs before automatic landing decides the turn, so a landing updates that pull request
  instead of opening a second. Mend now keeps each pull request's title, and the project and
  worktree lists carry each change's newest pull request (`#412 · open`, the state GitHub last
  reported, its title and URL) from one indexed read, never from GitHub. The web app's Now page and
  project worktree tree show it on each row, opening GitHub in a new tab. Migration 0104 adds the
  title column and that index.
- 00504e1: Any project of the store can be added to a running session from inside its workspace:
  `mend repo add <project>` puts a worktree of that project at `/workspace/repos/<name>`, on a
  branch of its own for the session, and `mend repo list` and `mend repo projects` show what is
  there and what can be added. Each repository is a worktree of its project, so it keeps its own
  change. On a capture-mode server the files are saved with the main repository's captures and come
  back on a resume; the session page lists each repository with its state and how it is saved. The
  review of a repository's own change follows once the capture daemon carries repository roots
  (docs/adr/0011-repositories-in-a-session.md). Removing a worktree that holds repositories refuses,
  naming each, and offers **Remove anyway** (`force=true`, `mend worktrees rm --force`). A private
  project can be added only from a session in another private project of yours; the refusal says
  why.
- d58ace9: Secret files: a file you keep in Mend, encrypted at rest, written into every session you
  own before its agent starts, such as `~/.aws/credentials`, a kubeconfig or an `.npmrc` token file.
  `mend secrets add <path> --from <file>` keeps one (or reads stdin), `mend secrets` lists them by
  path and size, `mend secrets rm <path>` removes one; the web app's settings page has the same list
  with add and remove, and the phone shows it. They are yours alone, the content never comes back
  out of the server, and a secret file is never captured: it goes into your own home directory in
  the workspace, outside what sessions capture, a path under a captured directory such as `.claude`
  is refused, and the workspace refuses to write through a symlink. In a workspace someone else
  launched that shares one home, none of your secret files is written, and the session line names
  them: `secret files · 1 not written · this workspace is another person's · ~/.aws/credentials`.
- 2dda87f: The packaged server knows its edge and its posture. `mend server setup --edge <host>`
  runs the Caddy TLS edge in front of Mend: the repository's `compose.edge.yaml` and `Caddyfile` are
  written into the install's generation beside `compose.yaml`, `MEND_EDGE_HOST` goes into
  `server.env`, the browser origin becomes `https://<host>` and Mend's own port stays on loopback.
  `--exposure` and `--tenancy` declare the posture the same way, and with `multi` or `public` the
  multi mode gate's settings follow (`MEND_SOURCE_POLICY=tenant`, `MEND_CAPTURE_REQUIRE_SIZES=true`,
  and for `public` `MEND_URL_BEARERS=refuse`) through a `compose.posture.yaml` that reads every
  value from `server.env`. Every `start`, `restart` and `upgrade` runs the generation's overlays
  with its `compose.yaml`, so an upgrade never drops the edge or the posture; `--no-edge` takes the
  edge away. `mend server status` reports the edge host, whether its container runs and whether
  Caddy's data holds a certificate, the exposure and tenancy declared beside what the running server
  observes, and, when this machine is signed in as the operator, every item of both gates.
- 9538d48: `mend server setup` runs two mirrors beside Mend, on by default: an npm mirror (nginx
  caching registry.npmjs.org, capped at 10g, least recently used out) and a Docker mirror
  (registry:3.1 caching Docker Hub, each layer kept seven days after it was fetched). A guard runs
  the Docker mirror: it clears the cache when it passes its cap (20g) and pauses the mirror while
  less than 5 GiB is free on its disk; session Docker daemons pull from Docker Hub meanwhile.
  Neither mirror publishes a host port. Each has a healthcheck that passes without reaching Docker
  Hub or registry.npmjs.org. `mend server upgrade` adds both to an install from before them.
  `--no-npm-mirror`, `--no-docker-mirror`, `--npm-mirror-max-size` and `--docker-mirror-max-size`
  change them. `--docker-hub-username` with `--docker-hub-token-stdin` and
  `--docker-hub-public-only` gives the Docker mirror a Docker Hub login, kept in `server.env` only:
  the last flag is the operator's statement that the token is scoped Public Repo Read-only, because
  every session can pull what it can read. `mend server status` reports each mirror's container,
  cache size, free disk and traffic as observed, and a paused Docker mirror with what its guard
  found left of the cache.
- f32ce88: A session's dependency install goes through the server's npm mirror
  (`MEND_NPM_MIRROR_URL`, which `mend server setup` sets): a plain `pnpm install`, `npm ci` or
  `npm install` gets `--registry=<mirror>` when the package manager, asked in the project as the
  person who runs the install (`npm config list` and `<pm> config get registry`, each bounded at 15
  s), reports the public registry and no login for it; when no config file or variable the install
  script reads, nor a `pnpm-workspace.yaml` in the project or above it, sets a registry; when every
  flag the command passes is one that cannot choose its own configuration; and when the mirror
  answers its ping. Scoped registries and their logins are untouched. A run through the mirror that
  fails, for any reason, runs once more as written, against the registry itself, and the engine logs
  `dependency install · retried without the npm mirror`. The public exposure gate's `core-private`
  item names the mirrors when sessions are pointed at them.
- 0dc3fde: In a per-person workspace, the default, shared control runs each turn on its sender's own
  login. A shared Claude or Codex conversation lives in a directory of its own in its owner's saved
  files, and each agent process of it runs in that one conversation home as the person whose turn it
  runs. Neither person's memory, instructions, settings or MCP servers reach the conversation, and
  scheduled prompts are off in it; its transcripts, tool outputs, sub-agents and task list stay with
  the session whoever sends the next turn. A resume continues the conversation's own file and never
  starts a new one in its place: if the file is missing, the turn fails and says so. A terminal
  session with shared control on runs as before: only its owner types there.

  When Bob sends a turn to Alice's conversation, Mend waits until Alice's agent has finished its own
  work (a running turn, background tasks, sub-agents, a goal, a background terminal, a monitor, a
  wakeup), stops nothing, and then continues the same conversation in a process of Bob's, on Bob's
  login, with the turn and any turn sent meanwhile; Bob is recorded as the turn's payer. While the
  turn waits, both people can read why; the person whose agent runs the work, or the session's
  owner, can end a task, a monitor, a terminal or a goal; a scheduled prompt is waited for at most
  10 minutes and then ends with Alice's agent, which the session line says. Alice's agent is never
  stopped on a guess: if Codex will not say what it runs, Bob's turn fails after a minute and
  Alice's agent goes on. Right before the stop Mend looks once more: if Alice's agent started
  something of its own, or Bob withdrew the turn, nothing is stopped. If Bob's process cannot be
  started after Alice's stopped, Alice's is started again on Alice's login, Bob's turn fails with
  the reason, and the next try waits a minute. If Bob's logins cannot be written, Mend tries once
  more, then refuses the turn with the reason; it never runs on another person's agent or login.
  Only the person an agent runs as answers its questions; anyone else is asked to send a turn
  instead. A steerer who has not connected the harness's provider is told to connect it before
  anything is sent, follow-ups and launches that open with their words included. Taking a shared
  conversation over into a terminal continues it in the same place. In a worktree that runs per
  person, only the person who made the worktree keeps Claude's scheduled prompts. The Shared control
  switch asks before it turns on, in words true to the session's workspace: in one that shares one
  home, each turn runs on the owner's logins and Git access, whoever sends it.

  Four rules hold in either layout: shared control cannot be turned on for an opencode session,
  which is one person's, and another person's turn to one is refused; turning shared control off
  cancels the turns other people queued instead of sending them; removing a person from the
  organization cancels the turns they queued; and a queued turn is withdrawn only by the person who
  sent it or the session's owner.

- 3b17bf6: The t3code gateway (docs/adr/0012): T3 Code works as a Mend client for its core workflow:
  threads, messages and images, the queue, approvals, diffs, files, the terminal, settle and snooze,
  and pins. A thread with no activity for three days settles on its own, as t3code's own server
  settles it; on the first read after the upgrade, that includes every thread already quiet that
  long. More of T3 Code is coming in 0.36 patch releases, before 0.37.

  `mend server setup --t3-gateway` turns it on. t3code's desktop, mobile and web clients add it as
  an environment, pair with a code from `mend pair`, and see this Mend's projects and sessions as
  their projects and threads: start a thread in a new or an existing worktree, from a base branch or
  from origin's latest, with the person's own setup action (imported from t3.json, never run from
  the file by itself) run on t3code's setup card before the first message (a failed setup is retried
  from the thread), keep project actions, send messages and up to 100 images, pick with `$` the
  skills Mend gives the session, @-mention project files, queue, edit and reorder what waits, answer
  approvals, choose the model, effort and permission mode for the agent's next start, rename, stop,
  archive and delete, read each turn's diff, the thread's files and its change, find text in a
  thread, open a terminal, pin threads and order the sidebar, and star models in the model picker,
  kept for that person alone, each as the person who paired and under Mend's own rules. From the git
  panel, the change's owner pushes the thread's change and opens its pull request through Mend's
  landing. t3code shows a provider as connected only when Mend holds that person's login for it.

  It runs in the Mend container on a listener of its own (port 3120, or `--t3-gateway-port`), and
  setup and `mend server status` say whether it answered. `--no-t3-gateway` turns it off. Off,
  nothing of it runs and the gate lists nothing about it.

  It speaks t3code `v0.1.1-preview.20261017.3254` (a client of `v0.0.46-nightly.20261010.2922` still
  pairs) and checks every call against the paired client's scopes, as t3code's own server does. Its
  state file holds every paired person's Mend device token and is readable only by the gateway's
  user (`0600` in a `0700` directory). Failed pairing codes count per client, and a client Mend
  rate-limits gets `429` with Mend's `retry-after`. Revoking a `t3code · …` device in Mend signs
  that client out: t3code shows "Connection failed: The environment credential is invalid." and
  stops reconnecting. While Mend cannot be reached, the gateway answers new connections and snapshot
  reads with a retryable `503`. Deleting a thread's worktree from t3code says that Mend keeps it and
  where to remove it.

- 5c74e9c: The t3code gateway now keeps your read state, so a thread that finished while you were
  away shows as done in t3code, and Mark unread works. It is yours alone, kept by the gateway across
  its restarts, and every device you pair sees the same. A paired t3code client is granted only what
  the gateway can do: settings, provider setup, diagnostics, the in-app browser, git writes, file
  edits and T3 Connect now show inert in t3code instead of looking live and then failing, and a
  Files-tab edit is no longer silently lost. Pairings made before are narrowed on their next
  request. A reasoning effort changed on a started thread applies from the agent's next start, and
  the thread says so; a changed service tier is refused rather than ignored. The scheduled tasks
  page and the device panel load instead of waiting forever, and the device setup wizard no longer
  opens. The docs list everything t3code offers that Mend refuses.
- ca586ed: The T3 Code gateway follows the server's exposure instead of loopback only, so T3 Code
  needs no SSH tunnel. On a loopback install it stays on `127.0.0.1:3120`. On a private install (a
  tailnet or LAN address) it is published on the same address as Mend's web port: T3 Code's Remote
  link takes `http://<the name Mend is reached by>:3120` and a code from `mend pair`. Behind the
  edge its port stays on `127.0.0.1`, and `mend server setup --t3-gateway-origin <host>` has the
  edge serve it over HTTPS on a host of its own (a t3code client always uses a server's root path,
  so it cannot sit under Mend's origin); setup says where that host resolves.
  `--no-t3-gateway-origin` takes it away. A public install never publishes the gateway's raw port
  beyond loopback.

  `mend pair` prints the address to enter in T3 Code's Remote link beside the code, and a link that
  carries both. `mend doctor` has a `t3code gateway` line with that address, and
  `mend server status` looks for the gateway where it is published. The guided setup says where the
  gateway will be reached before it asks to turn it on, and asks about the edge's host for it on a
  public install.

  The public exposure gate's `t3code-gateway` item reads where the gateway is published
  (`MEND_T3_GATEWAY_PUBLISHED`): on loopback it is observed; on a private address it is open until
  declared and, like `workspace-ssh`, an open one refuses a public start; served by the edge it is
  open until the operator checked that origin's certificate from outside and declared it.

- 1678a11: The t3code gateway now offers Settle and Snooze in a thread's menu. t3code hid both for
  Mend's threads because the gateway did not advertise them. Like the archive, they are your own
  view, kept by the gateway across its restarts: Mend's database is untouched, and someone else
  sharing the session does not see your settle or snooze. A snooze wakes at the time you chose, or
  earlier when the agent asks for an approval or an answer, or a turn fails or completes. A message
  sent to a settled or snoozed thread brings it back. Settle and snooze are part of the core T3 Code
  workflow that works with Mend in 0.36; more of T3 Code is coming in 0.36 patch releases, before
  0.37.
- 2ea4fba: Only a session's owner types in its terminal, even while control is shared. Attaching to
  a session someone else owns prints "This session runs in a terminal. Only <owner> types here; they
  can continue it as a conversation.", then streams the terminal without sending your keys or your
  terminal's size; Ctrl+] or Ctrl+C detaches. `mend shell` in someone else's session is refused: a
  shell is the owner's alone, and so is `mend service run`. `mend session share` says so in its
  help.
- d403ac5: The dashboard's panes are numbered the way lazygit numbers its panels: `[1] projects`,
  `[2] worktrees`, `[3] sessions` and `[0]` for the session pane. A digit jumps to its pane, Tab and
  Shift+Tab cycle through them and come back round, and Esc goes back to the pane you came from. `?`
  lists every key the dashboard answers to, read from the same table it runs on. `/` filters the
  focused list, and `+` and `_` cycle the screen mode: normal, half and full. The footer always ends
  with `? keys`. Tab used to step one pane right and stop at the end; Enter, `l` and `→` still do
  that. A digit or Tab into a starting session's pane hands the keyboard to its snake too.
- 17534ac: A workspace SSH key can now be removed. `mend ssh keys` lists every key your account
  registered, from every machine, and marks the one this machine offers;
  `mend ssh keys remove <fingerprint>` removes one, and Settings → Workspace SSH lists the same keys
  with a Remove action. The gateway looks a key up on every new connection, so the next connection
  with a removed key is refused; a connection already open stays open until it ends. You see and
  remove only your own keys. Removing a member removes all of theirs: a key the platform refuses
  stays owed, the removal says how many, and Mend retries until none is active.
  `mend uninstall --home` removes this machine's key, found by its public half, before it revokes
  the terminal's device token, and exits 1 naming the fingerprint when it cannot. The organization's
  audit log records each key registered and removed.
- 2dfea84: `GET /api/worktrees/:id/contents` reads a worktree's files: one file with `path=` (as the
  worktree stands, or at one of its checkpoints with `at=`), at most 1 MiB of it, its size, and
  whether it is binary; or, with `query=`, the lines that match a search across the worktree as it
  stands, untracked files included and ignored ones not, with `caseSensitive`, `wholeWord`, `regex`
  and a `limit` up to 500. A path must stay inside the worktree: `..`, an absolute path and `.git`
  are refused, and a symlink that leads out of the worktree reads as nothing there. The file is
  opened directory by directory without following a link, and what was opened is checked to be
  inside the worktree before it is read, so a directory swapped for a link while it is read never
  yields bytes from outside. A search is bounded as a whole (its limit, 4 MiB of output, 10 seconds)
  and answers what it found with `truncated`, each line cut at 2,000 characters: a large file never
  fails it. Anyone who can see the worktree may read it; to anyone else it is not there. The t3code
  gateway shows files and searches them with it (ADR 0012).
- e6eb644: `GET /api/worktrees/:id/diff?from=&to=` renders a slice of a worktree's checkpoint chain:
  from one checkpoint (or, with no `from`, the worktree's base) to a later one, with each file's
  status and line counts, and `whitespace=ignore` as the review diff takes it. Both ends are
  immutable commits, so a slice never moves. It reads through the same worktree reads as the change
  and review diffs, and anyone who can see the worktree may read it; to anyone else it is not there.
  A checkpoint not in the worktree's chain answers 404 naming it, and a slice that runs backward is
  refused. The t3code gateway reads one turn's work with it (ADR 0012).

  The answer is bounded: `files` lists the slice's files (the first ones, with `truncated`, when
  listing them passes 8 MiB or 10 seconds), and `diff` carries the patches of at most 200 of them
  within 8 MiB, each whole, within a 20-second deadline. `truncated` says when some have no patch
  and `omitted` names them; `path=` asks for one file's patch alone. A large slice answers with what
  fits, never an error.

### Patch Changes

- 39e44f9: Keep actual filenames in changed-file counts and Slack diffs, including Git-quoted
  Unicode names, escaped control characters and rename destinations. Read untracked names in Git's
  machine format so their file contents appear in the change instead of disappearing behind display
  quoting. Preserve the existing untracked-file render limit.
- 1871d56: A private repository adopted by its `https://` URL no longer reads as a refused key. On a
  server from `mend server setup`, Mend's own Git holds no HTTPS credential, so the clone always
  failed, and the message told you to add your Mend key (or check the shared agent), neither of
  which can sign an HTTPS clone. Adoption, refresh, reference repositories and landing now say the
  remote is HTTPS and name the SSH URL to adopt instead (for GitHub, GitLab, Bitbucket and Codeberg
  on their default port). A failed clone or fetch says only a public repository reaches Mend that
  way. A failed push says a public repository clones over HTTPS without a credential, but a push
  needs one. A server run from source as your own user still uses that user's git credential helper
  for HTTPS, as before. An https URL that git sends over ssh (a `url.<base>.insteadOf` rewrite)
  keeps the ssh reading. GitHub's ssh `ERROR: Repository not found.` now reads as the key not being
  authorized for the repository. An ambient refusal no longer says to try `git ls-remote` "in a
  shell here": on a server from `mend server setup` the server's container holds no key, agent or
  git credential of its host, and the line names `--auth mend-key` and `mend keys share`. In the
  dashboard, a refused adoption keeps the offer open with the server's reason in it, so you can pick
  another mode and try again; before, the reason showed for five seconds on one truncated line.
- 42f774e: Read the server's time through the Effect clock for pairing and CLI sign-in expiry,
  invitation expiry, request and sign-in budgets, Slack event ceilings and claim sweeps, automatic
  landing's turn freshness and pull request fetch times. Every duration, window and limit is
  unchanged.
- 4d5156d: On arm64 hosts (Apple silicon, ARM servers), Arch workspaces now build natively for
  `aarch64` instead of running `x86_64` under emulation (Sealant 0.39.0-next.721, sealant#360).
  Dependencies with native modules installed in an existing worktree (`node_modules`, `.venv`,
  `target/`) are `x86_64` builds: reinstall them (`pnpm install`, `uv sync`, …). The first Arch
  build on such a host downloads the Arch Linux ARM rootfs (829 MB) from `os.archlinuxarm.org`,
  outside the mirrors, and keeps it for every later Arch build there; a mirror slower than 1 MB/s is
  left for another (sealant#362). Every image plan now names its platform, so each workspace image
  is built once more at its next launch (on amd64 from the layer cache). The Mac guide and the
  workspace images guide say Apple silicon runs every workspace family natively again.
- b92bf85: Concurrent requests for the same job name and idempotency key now enqueue one live job
  across Mend server instances. Queued, active and retrying jobs hold the key; terminal jobs release
  it. Existing queues and pending jobs remain in place. Upgrade all producers before relying on this
  guarantee during a rolling deployment.

  Keyed enqueues use a separate PostgreSQL pool, with a maximum of one connection per Mend server
  instance by default. Set `MEND_JOBS_ENQUEUE_POOL_MAX` to a positive integer to change that limit;
  the existing worker pool remains separate.

- eb1c367: Commit every local credential and control revocation together when removing an
  organization member. Dispatch connection and session cleanup before notifications, so interrupted
  requests and failed notifications cannot leave a partially removed account.
- 7804ea2: Keep valid skill bundles when a directory symlink points back to an ancestor. Skip the
  cycle with an explanatory note while preserving distinct resource aliases at their bundle paths.
- a26ffb9: Remove temporary filesystem blob uploads after stream errors or interruption, waiting for
  the streams to close before cleanup. Failed uploads preserve any existing object.
- 22fa719: The packaged server's Sealant worker starts up to four workspaces at once, and stops up
  to four, instead of one at a time. A launch held the only slot until its executor was ready, the
  restore of a large save included, so on a box shared by several people and agents a session could
  wait half a minute behind another before its own start began. `WORKSPACE_BUILD_QUEUE_PREFETCH` in
  the server's environment still sets the number.
- 9d7b0a5: Recompute change summaries only from reads stamped with the requested capture, including
  the base when comparing the posted summary. Persist separate immutable observed bytes before
  publishing their pointer and observed state together, refusing publication if the head, base,
  verification result or claimed state changed while the observer was working.
- 42e1426: Reading an agent's memory and transcript back from a save fetches each pack once. A Codex
  memory read-back of 33 small files fetched the same 64 MB pack 33 times, 28 s of a Stop on the
  box.
- 956a334: Recheck the capture upload lease after bucket reads and URL signing, and charge upload
  bytes only after the publication check commits. Serialize final byte accounting with capture
  registration so overlapping requests cannot spend the same remaining allowance. Abort
  request-owned multipart uploads when signing fails or is interrupted. The check observes the
  holder's lease before handing off the response; it cannot revoke URLs already delivered or keep a
  lease alive after the check.
- 687ec8d: Keep branch listings tied to the requested captured snapshot when another capture has
  reused the runner cache.
- eef4f1d: A run's changes that Core never read are no longer shown to Mend's inference as an empty
  change. Core now says when it did not read a run's changes (the reading failed, none was recorded,
  or the run has not ended) and why; Mend's client kept only the files and the diff, so
  `read_change` showed an empty diff for something never observed. It now answers
  `changes not read · <reason>`. A control plane from before sealant#313 sends no such field, and
  its readings are read as made, as the SDK reads them.
- 1a90214: Check Git's effective clone, fetch and push destinations before transport, using the
  actual repository and configuration. Keep Git's original operand and select the owner's signer for
  the checked destination. Refused base refreshes still allow sessions to start from their local
  base. Dotfiles launches recheck the owner's current operator role, so a saved operator-only source
  loses that authority when the role is revoked.

  Mend clones no longer inherit Git's implicit system template. Explicit `GIT_TEMPLATE_DIR` and
  `init.templateDir` templates remain supported through owned snapshots when they contain regular
  files and directories without URL, include or remote settings. Links and special files, inherited
  repository-location overrides, conditional clone includes and preconfigured remotes are refused,
  including for operators. Existing-repository configuration remains available. Explicit URL pushes
  with matching rewrite rules for several bases require a named remote or one matching base.

- 7658a64: Disable Git HTTP redirects for IP-literal repository URLs under the tenant source policy,
  so an allowed address cannot redirect a clone to a destination the policy has not checked. Apply
  the refusal to the exact checked URL as well, so inherited URL-specific Git settings cannot
  re-enable redirects for that URL.
- 539d69f: Claude Code no longer updates itself inside a workspace. 10–30 s after the first Claude
  started, it updated itself (2.1.287 to 2.1.289) and left its native binary as a 500-byte stub, so
  every later `claude` in that workspace (a join, a second session) failed with "claude native
  binary not installed". Every workspace now starts with `DISABLE_AUTOUPDATER=1` (and opencode's and
  pi's own update switches), which reaches a `claude` typed in a shell too, and Claude's launch seed
  sets it again for workspaces started before this release. A project variable of the same name
  still wins.

  A launch that exits non-zero now settles `failed` whichever of Mend's two observers sees its end
  first. Core settles an interactive session's run `completed` whatever its process exited with, so
  a join that could not start read `completed` when the run's supervision saw it before the terminal
  watcher did.

- a9a107a: Claude sessions now start with the plugins their settings enable already installed,
  pstack among them. Claude Code 2.1.292 did not install them itself in a workspace: a conversation
  session added the marketplace and then missed the plugin, and a terminal session loaded it only in
  an executor's first Claude, without its SessionStart hooks. Before Claude starts, its launch seed
  now reads `enabledPlugins` from your own `~/.claude/settings.json` and the repository's
  `.claude/settings.json` and `.claude/settings.local.json`, adds a marketplace it does not know
  from their `extraKnownMarketplaces`, and runs `claude plugin install --scope user` for each plugin
  not yet installed, as the person whose Claude it is. It asks no one: whoever can commit to an
  adopted repository can enable plugins (hooks, MCP servers, agents) that then run in every member's
  Claude sessions on it, as that member. Every install at one launch shares 30 seconds; one that
  fails or runs out of time is named and Claude starts without it. The terminal names the plugins as
  their install starts (`mend: installing Claude plugins · pstack@pstack-claude …`) and what was
  installed before Claude starts (`mend: Claude plugins · installed: pstack@pstack-claude`); when
  every plugin is installed already, only the last line shows. A plugin that wants to run its
  marketplace's command at install is not installed. A new workspace installs them again:
  `~/.claude/plugins` is not saved between workspaces yet.
- 1b52238: Three CLI fixes from the live pass. Pull, keep working, pull again now fast-forwards.
  Before, every bundle committed the checkpoint anew on the agent's head, so any second `mend pull`
  was refused as non-fast-forward, even with nothing new. The clone now records the commit each pull
  left (`refs/mend/pulled/<branch>`). The next pull sends it (`GET /changes/:id/bundle?onto=<sha>`),
  and a server that sent you that commit for this change, and still holds it, builds the new
  checkpoint on it and leaves it out of the bundle. With nothing new, the branch stays and the CLI
  says `unchanged since the last pull · nothing moved`. A branch that cannot fast-forward (you
  committed on it, or the server no longer holds the last pull) is left as it is. The CLI says why,
  and `mend pull <session> --branch <name>` fetches into a new branch instead. Mend never
  force-updates a branch. An older server ignores `onto` and bundles as before. `mend server`
  refusals (an unknown flag, no server configured, a held lock) print just the refusal, without
  `Server storage operation failed:`, a doubled period and filesystem advice that does not apply.
  The advice now follows only the operating system's own failures, and anything else under the lock
  reads as `Server command failed unexpectedly`.
- bf33c63: Sessions can no longer reach the cloud metadata address (169.254.169.254, fd00:ec2::254),
  so a session on a cloud VM cannot read the instance's credentials: a connection from a workspace
  or from its Docker service's containers is refused at once, and the workspace gets no raw sockets
  to send packets past that. The bundled Sealant adds the refusal with a pinned busybox image that
  the Mend image names (`dev.sealant.mend.network-guard-image`) and hands its worker
  (`SEALANT_DOCKER_NETWORK_GUARD_IMAGE`); `mend server setup` and `mend server upgrade` pull it with
  the server's images, and an `--offline` setup refuses until it is loaded. Workspaces already
  running at the upgrade keep the address until they stop.
- 6cf4d21: Codex sessions Mend starts run with Codex's background server off
  (`-c features.daemon_auto_start=false`). Codex 0.160 starts a shared server by default, and that
  server first copies Codex's own release, about 427 MB, into the saved harness home, where every
  later session in the worktree would receive it. Mend's launches already stayed off the server as a
  side effect of another setting; the flag makes it explicit on every launch: conversation,
  terminal, prompt, resume, handoff, join and claimed standby.
- fef5a30: A resumed Codex conversation whose thread Codex cannot find
  (`no rollout found for thread id …`) fails the turn with "Codex could not find this conversation's
  thread. Nothing was sent." Before, Mend quietly started a new, empty thread under the same
  session, so the next turn went to a conversation with no history. A resume that fails for another
  reason, such as an unknown model, shows Codex's own message.
- 7159526: Report the full IPv6 link-local range, fe80::/10, in machine network observations and
  server setup.
- 7846b71: Report an adopted project's configured Git auth mode without claiming which transport or
  signer performed its clone. The original URL may be rewritten by Git, and the API does not return
  those observations.
- fdf9e20: The dashboard says what each session is doing:
  - A starting session names its launch phase, such as `booting`, `preparing the workspace` or
    `waiting for the previous save`, instead of a bare age.
  - A live session reads `up 4m` from its agent's own start, and a settled one `ended 5m ago`.
  - A worktree reads `starting` or `stopping` where it read `running` or `settled`.
  - A save with nothing queued reads `saving · no uploads pending`, not `saving · 0 B left`.
  - A stopping session with no save to report reads `workspace end not confirmed`. It is never
    hidden, and ⇧K no longer offers to stop Services it does not have.
  - Footer messages use `·` between facts, not em dashes.

- a0efb24: Read every repository timestamp, expiry and sweep cutoff from the Effect clock instead of
  the host clock, in Postgres and in-memory repositories alike. Columns Postgres stamps itself, and
  every TTL, grace and stale window, are unchanged.
- 26b0bb3: Keep desktop device sign-in expiry relative to response receipt, so server clock skew
  does not prematurely expire a valid request or extend its lifetime. Retain that deadline through
  delayed response bodies and delayed waiting, with legacy server Date handling matching the CLI.
- 67fdfbf: `mend doctor` and `mend server setup` no longer tell you to raise Docker's
  `shutdown-timeout` to 3600. dockerd's own shutdown already waits for each container's stop
  timeout, so the setting changed nothing. The `docker` line now reports what a Docker stop waits
  for: the longest stop timeout among the running containers, against the `TimeoutStopSec` of the
  systemd unit that runs the daemon, or `live-restore on`. A workspace that would outlast the unit
  is named, with the session to stop before you restart or upgrade Docker. Setup warns before it
  starts the containers. Until sealant#361 bounded it at 60 s, a capture workspace asked for 3600 s.
  `systemctl stop docker` then timed out, and the next `systemctl start docker` hung in "Restoring
  containers" for up to an hour. The self-hosting, VPS and troubleshooting pages say what to do
  before a Docker upgrade, and how to unstick a Docker that is already waiting.
- 26d4d02: Refuse dotfiles sync selections whose symlink targets or parent directories resolve
  outside the home directory. Keep in-home links and symlinked home directories, recheck selections
  before reading, and bound reads through the selected file descriptor to the existing one-MiB
  limit.
- 67c3248: Redact URL usernames and passwords from packaged Mend and t3code edge access logs while
  retaining request paths and existing query credential redaction.
- ed9f782: Mend runs on Effect 4.0.5, Effect's first stable release line, up from the 4.0.0-beta.93
  prerelease, and bundles Sealant 0.39.0-next.751, the first Core built on it. One change reaches a
  client: a request body that does not declare its length and grows past the body budget now ends
  the connection at the budget, where it was answered `413`. A declared length over the budget is
  still answered `413` before anything is read.
- 305cfd3: A removed account's event stream waits its one-second grace for the `access` event after
  the removal, however long the stream has been open. The grace used to count from the stream's
  opening, so a page open for more than a second was cut off before it learned why and landed on a
  plain sign-in.
- b83fe27: A session whose workspace image build fails now ends `failed`, with the build's reason,
  and frees its worktree. Before, Mend read the failed workspace as an executor kept for recovery
  and asked Sealant to stop it, which Sealant refused as "still launching" every time, so the
  session read `stopping · saving` until the machine was wiped. A launch that never ran an executor
  (no runtime, no drain) has nothing on any disk to save. A workspace whose executor ran is still
  kept.

  A session stopped while its image builds reads `stopped` from then on, not `starting` while the
  build runs on, and the build failing afterwards no longer rewrites it as `failed`.

- 4d63a2b: Keep tenant repository DNS pins authoritative when inherited Git settings supply a
  different address, clear the pin, or configure an override for the checked URL.
- 5a99f8b: Mend now projects a Codex or Claude conversation's final JSON message when its output
  ends without a terminating newline. Previously, the adapters flushed the decoder before reading
  any output and discarded that final message. An incomplete line boundary remains unacknowledged
  for replay.
- 190ebe9: A new session's executor is no longer replaced about two minutes after launch. Mend plans
  the replacement ahead of the platform's 8 h cap and moves it earlier when what is pending would
  take longer to upload, at the rate it observed between two flushes. A fresh executor ships a few
  KB of small captures a second while its ~800 MB `node_modules` bulk is still being built. That
  read as ~13 KB/s, an upload of 16 h, and the replacement fell due at once. It ended open shells,
  made a join wait 25–60 s for the replacement, and left a Stop nothing of its own to save. The plan
  now counts the upload at no less than 1 MB/s (one registration a second for captures), since the
  observed rate shows what was shipped, not what the store can take. What is pending moves the
  replacement no earlier than halfway through the executor's life. A replacement still starts in
  time when a large upload would not finish before the cap.
- 12b0eab: Fixes from the fresh-install test on stock Ubuntu 24.04:
  - `mend run -- bash` (or `sh`, `zsh`, `fish` and the other shells, given no script and no `-c`) is
    refused before anything is created. An attached `mend run` shows output and sends no keys, so
    the shell would sit waiting for input. The refusal points to **Open a shell** on the web,
    `mend shell`, or `mend run --detach` followed by `mend attach`. The line a Ctrl+C prints now
    also names `mend stop <id>` as the way to end the command.
  - On Node 22 the CLI installs and runs without warnings. The terminal dashboard's renderer is
    pinned to the version Mend is tested with, which declares no Node engine, so npm no longer
    prints `EBADENGINE`. The `node:sqlite` ExperimentalWarning is no longer printed. The CLI,
    `install.sh` and the docs all require Node.js 22.13 or newer, the first 22 release with
    `node:sqlite` unflagged. An older Node is refused in one line. The dashboard still needs
    Node 26.
  - A settled session with no run no longer reads "recording: off — launched before the platform's
    supervised path". A failed launch says it failed before a run started, and any other such
    session says no run started.

- 92be3f3: A fresh install on stock Ubuntu 24.04 now deals with the user namespace block before it's
  too late. `mend server setup` reads the Docker host's kernel before it pulls the Mend image. When
  the kernel refuses unprivileged user namespaces (`kernel.apparmor_restrict_unprivileged_userns=1`,
  the default since Ubuntu 23.10), setup says that no session can start and asks "Allow them now?
  [Y/n]". On a yes it writes `/etc/sysctl.d/60-mend-rootless-docker.conf` on the Docker host and
  applies it through a short privileged container on the Docker socket it already uses, then reads
  the kernel again. On a no, without a terminal, or on a rootless daemon, it prints the command to
  run on the host, and repeats it as its last line. `--allow-userns` and `--no-allow-userns` answer
  for a script.

  On such a host, a launch now fails at once with doctor's words and the command, before any image
  is built or any workspace is created. Before, it built for minutes and then failed with a raw
  `docker exec … is not running`. The web shows the finding on the Now page and in the sidebar's
  machine block, and a failed session's line sets the command apart.

  When setup changes Mend's URL, it says so with the command every other CLI runs
  (`mend login --url <new>`). When this machine's CLI points at the old URL and that URL no longer
  answers, setup offers to point it at the new one; the sign-in carries over, since a device's token
  is not bound to a URL. `mend doctor` recognises a CLI left on the old URL while the server on this
  machine answers at its new one, and says so instead of "start the Mend server". A setup re-run
  says to create the first account only while the instance has none. In the guided public HTTPS
  setup, a domain that does not resolve from this machine makes Enter at "Apply?" change nothing,
  and setup says why.

- ea947c8: Reject workspace Git tunnel requests containing extra commands, shell expansions,
  redirects, options or multiple repository arguments before looking up the account's signer.
  Standard Git quoting, including paths with spaces, apostrophes and exclamation marks, continues to
  work. The tunnel accepts literal unquoted paths or Git's single-quoted form; control characters
  and double-quoted or otherwise escaped paths are refused.

  After sign-in or registration, reject `next` paths whose backslashes or embedded tabs/newlines
  would make the browser navigate to another host. Valid local paths, queries and fragments are
  preserved.

- e4dee33: Mend asks git which URL it will dial before choosing who signs: `git ls-remote --get-url`
  for a fetch, and `git remote get-url --push` for a landing's push, so `url.<base>.insteadOf` and
  `pushInsteadOf` apply exactly as git applies them. Mend used to re-implement git's rewrite rule
  and got ties wrong: with two bases matching the same prefix, git keeps the base it saw first in
  its config, and Mend could read an ssh rewrite as https. The ssh operation then failed with no
  signer instead of signing with your Mend key or bridge. When git cannot answer, Mend still asks
  for a signer.

  When Mend signs (your Mend key, your bridge, or a session's git through the workspace transport),
  its ssh now ignores the server user's `~/.ssh/config`: an `IdentityFile` there is no longer
  offered beside the Mend key, and an `IdentityAgent` no longer replaces the bridge's socket. A
  server run from source that reached a git host through a `Host` alias or a `ProxyJump` in that
  file must use the host's real name.

- e6e70bd: Bounded git reads (diffs, searches) start their deadline the moment git starts again.
  Since the store moved to the Effect Clock, the deadline started only once the runtime got to a
  background task, so on a busy server a slow git could run past its bound and answer in full
  instead of being stopped with the output it had printed so far.
- 1fd102a: A change of sender under shared control no longer settles the session. The hand-over
  stops one person's agent before the next person's starts, and in that gap the session read as
  settled: Mend queued the owner's automatic tour and suggestions on the owner's login, a Slack
  thread could get its end-of-session summary mid-conversation, and phones were notified of a settle
  that did not happen. The session now stays running through the hand-over and settles once, when
  the conversation ends.
- 5181fd2: Agents in a workspace, from the 0.36 proof of agents you run yourself:
  - A `codex` you run yourself can run commands. Codex's own sandbox (bubblewrap) cannot start in a
    workspace: as a person it stopped with `bwrap: Unexpected capabilities but not setuid`, so every
    command failed and asked for approval. When a workspace starts, Mend now writes Codex's system
    default, `/etc/codex/config.toml`, with `sandbox_mode = "danger-full-access"`. It writes only
    where no file or link is there, and never replaces one that appears meanwhile. Approvals stay
    Codex's own default. A `sandbox_mode` in your `~/.codex/config.toml` wins.
  - A Codex conversation Mend starts in `ask` mode can run commands too. It asked Codex for
    `workspace-write`, the same sandbox, so every command failed. It now runs as the terminal's
    `ask` launch does: no sandbox, approval prompts on.
  - Mend no longer picks a Claude model. A Claude launch that names none runs on the model your
    Claude settings name, else Claude Code's own default, as a `claude` you run yourself does. The
    catalog marks no Claude default (migration 0130). The web and phone pickers read `default` and
    preselect no model, VS Code leads with `claude's own choice`, and t3code with "Claude Code's
    default". A model you pick is still sent, for that launch only. Mend's launch writes
    `skipDangerousModePermissionPrompt` into `~/.claude/settings.json` and never a model. It removes
    `claude-fable-5`, the model Mend wrote there until 2026-10-01. Before this, a launch wrote
    `"model": "fable"` there, so in a per-person workspace every `claude` you ran yourself, and the
    VS Code panel, opened on Fable after one Mend launch.
  - Stopping a shell session also closes the `mend shell` terminals opened beside it, and an agent
    running in them ends with them. Its own shell counted as an agent the Stop had ended, so the
    other shells stayed `running` and held the session `idle` until each was stopped by hand. A Stop
    that ends an agent Mend started still keeps your shells. A `mend shell` row now records the
    person it runs as.

- e32509e: Picking a session up on the phone, or taking it back in a terminal, starts the other mode
  in the workspace the session already runs in. It used to save and stop that workspace, then boot a
  new one and restore the save: 2 minutes 14 seconds for a pickup on a self-hosted box.
- f308f78: No session saves a login or token another person's session could pick up. An audit of
  Claude Code, Codex, opencode and pi, after a clean exit and killed in the middle of a turn, found
  credentials the saved harness state still held: Codex's MCP server logins
  (`~/.codex/.credentials.json`) and its shell snapshots (`~/.codex/shell_snapshots/`, every
  exported variable with its value), pi's own MCP logins (`~/.pi/agent/mcp-auth.json`) and its
  `mcp.json`, Claude Code's copies of `~/.claude.json` (`~/.claude/backups/`) and of every file it
  edits (`~/.claude/file-history/`), and clones and logs that keep a URL's token. Mend's list of
  them is one table, which the platform's must match and the docs page "How Mend handles your
  provider logins" lists in full. The Sealant runtime this release bundles leaves them out of what a
  remote workspace saves as well.

  Codex's machine state is never saved either, listed apart since none of it is a login:
  `~/.codex/packages/` (the runtime a `codex` typed by hand unpacks, about 427 MB) and the
  `app-server-daemon/` and `app-server-control/` directories its background server leaves.

  Codex sessions Mend starts run with its shell snapshot off (`-c features.shell_snapshot=false`),
  so the snapshot is never written. A pi session Mend starts runs on its owner's freshly delivered
  pi profile, on none, or does not start, whether it launches fresh or joins, resumes or follows up
  in a workspace where no pi is running: Mend moves aside the profile and settings an earlier
  session delivered into the worktree, never deleting them, then delivers the owner's. In a
  workspace that shares one home (`MEND_HARNESS_LAYOUT=shared`), a pi session beside a running pi,
  anyone's, runs on the profile already there (known issues); in a per-person workspace, the
  default, each pi runs on its own person's profile. A pi typed by hand in a session that is not a
  pi session is not set up (known issues).

- e4380af: The Helm chart runs the package and image mirrors as optional components:
  `mirrors.npm.enabled` (nginx-unprivileged caching registry.npmjs.org, capped at
  `mirrors.npm.maxSize`) and `mirrors.docker.enabled` (registry:3.1 caching Docker Hub under the
  packaged install's guard, capped at `mirrors.docker.maxSize`, `mirrors.docker.ttl`). Both leave
  `mirrors.minFree` free on their claims. An optional Docker Hub login comes from
  `mirrors.docker.upstreamCredentials.existingSecret`, and only with `publicReadOnly: true`, the
  operator's statement that the token is scoped Public Repo Read-only: every workspace can pull what
  it can read. Each mirror is one non-root replica on its own claim behind a ClusterIP Service,
  admitted only from Sealant workspace Pods. The API tier gets `MEND_NPM_MIRROR_URL`; NOTES.txt
  names the Sealant chart's `workspaces.docker.registryMirrors` value that points workspace Docker
  daemons at the mirror.
- 6e41e8d: Pull captured changes from the agent history recorded at their checkpoint, restoring the
  retained historical Git objects even after the runner cache is deleted. If retention removed that
  capture or its required Git objects, Mend now refuses the bundle with a reason instead of
  including newer agent commits. This preserves the existing retention policy and does not guarantee
  indefinite availability of historical bundles.

  Owner checkpoints also use the captured HEAD for detached worktrees, preserving the agent commits
  when the store still holds an older branch ref.

- 867466a: On a Docker host that refuses unprivileged user namespaces (Ubuntu 23.10 and later, by
  default), no session can start. `mend server setup` now says so as its last line and `mend doctor`
  reports it on a `workspaces` line, each with the command that allows them.
- d2b9750: Accept an inference answer returned after the last permitted tool round instead of
  reporting that the tool loop exhausted its budget. Further tool calls remain bounded by the
  requested limit.
- ba09aa9: A dependency install that Mend runs with pnpm no longer waits about 70 s on one stalled
  registry download. It gives up on a silent connection after 15 s instead of 60 s, and waits 2 s
  before the first retry instead of 10 s, so a stall now costs about 17 s. A tarball that keeps
  arriving, however slowly, still downloads in full. pnpm's update check is off for that install. If
  the shortened install fails after reporting retries, for example behind a proxy that always takes
  longer than 15 s to answer, Mend runs the command once more with pnpm's defaults and logs
  `dependency install · retried with defaults`. Settings already in place take precedence: in the
  command itself, the project's `.npmrc` or `pnpm-workspace.yaml`, your user config (`~/.npmrc` or
  `NPM_CONFIG_USERCONFIG`) or pnpm config, the image's global `npmrc`, or the environment. Other
  package managers, and custom commands that are more than a plain `pnpm install`, keep their own
  timeouts. The engine's install line now ends with the number of download retries pnpm reported:
  `dependency install · completed · exit 0 · fetch retries 2`.
- 99005fd: Read the Effect clock for push and Slack freshness, capture retention's pass time and job
  durations. Keep the existing two-minute freshness windows and retention thresholds.
- 6d30e0c: A second person can now join a live session's worktree. On a server with more than one
  person, the join used to wait about 30 minutes on a session line that read "the previous session
  in this worktree is not answering", then failed with "worktree leased". Mend asked Sealant about
  the first person's workspace as the second person, and Sealant only answers the person who created
  a workspace. Now Mend asks about a workspace as the person who created it:
  - Looking a workspace up, reading its records, saving it and ending its processes always work this
    way, whoever asks. So a check whether an executor still runs never mistakes "you may not see it"
    for "it is gone".
  - Running anything in it (a terminal, a shell, a Service, a command, a repository clone) works
    this way for a joiner while they can see the project and both people remain organization
    members. Otherwise Mend refuses it and says why.
  - Starting a workspace and using inference still run on your own account. A harness run through
    Sealant is only started by the workspace's creator.

  Removing a member now ends every agent, shell and Service of theirs, including in executors other
  people started. Any executor they started is retired: the sessions of others working in it are
  stopped with words telling them to start again in a workspace of their own, and it saves through
  the normal Stop. If the platform does not close a process, Mend keeps it recorded as running,
  tries again, and the session line says "could not be stopped · stop again". If the platform
  answers that it cannot find a running session's workspace, the waiting line now says so instead of
  "not answering", and the log records Sealant's answer.

  Known limit: in a workspace that shares one home (`MEND_HARNESS_LAYOUT=shared`, or an image that
  cannot run per-person homes, ADR 0016), every process in an executor runs as root in the home of
  the person who started it. A person who joins someone else's executor therefore:
  - runs their agent on that person's Claude or Codex login, and a conversation records its turns as
    billed to them;
  - gets root shells and Services in that person's home, which can read their Claude and Codex
    credential files and the executor's `GITHUB_TOKEN` and `GH_TOKEN`;
  - signs `git push` and `git fetch` from the workspace as that person: their Mend key, or their
    machine in bridge mode. The push is recorded on their session. A repository the joiner adds is
    cloned the same way.

  Landing a change is not affected. See Known issues in the docs.

  Mend also checks access again at startup and every minute. A removed member's sessions are
  stopped, and so is a session in someone else's workspace whose owner can no longer see the
  project. Each one's line says why, and the organization's audit log records it. A session in your
  own workspace keeps running when a project becomes private, as the setting says. Typing into an
  existing terminal and restoring a running agent after a restart follow the same rules. A member
  who lost project visibility can still watch their own terminal, but cannot type in it, and can
  always Stop their own session, which saves their work. A Stop of one person's session in a shared
  executor no longer ends anyone else's agent or the executor itself while someone else still works
  there.

  A Stop wins over a replacement or relaunch that is saving the executor from the moment it is
  asked, even while the platform is slow to close the agent: nothing starts on a new machine after
  it. A refused Stop leaves a replacement or relaunch that is still saving as it was; if it finishes
  meanwhile and ends the agent, the Stop counts as done and nothing starts after it. Its warning
  names the process, survives a Mend restart, and clears once that process is observed ended. One
  failed Stop does not interrupt the other sessions being stopped, and counts and audit entries
  report only sessions whose processes ended.

- 328ff0c: A session resumed on a server while another session in its worktree holds the executor
  continues its own conversation. The resume joined that executor and started Claude, Codex,
  opencode or pi with no resume arguments, so the harness opened a new conversation while the
  session's process named the old one. The join now passes the same resume arguments as a resume in
  a fresh executor.
- 945332f: Only intercept a standalone Ctrl+V key report for clipboard image paste. Preserve typing
  and arrow keys that arrive in the same terminal input chunk.
- cadd89c: A session starts without waiting on one exec per file. The skills, agent memory, pi
  profile and pasted images Mend writes into a capture-mode workspace now go in one exec per
  delivery, and a skill that sits in each harness's directory travels once. On the Docker box a new
  session wrote a 1.9 MB skills library in 103 execs and its memory in 11, about 60 s of a 90 s
  start; both now take one exec each.
- 17a9126: A foreground `mend claude` or `mend codex` now stops its session when its terminal closes
  (a closed window, `tmux kill-session`). The CLI's write to the dead terminal failed with EIO and
  the CLI exited before its stop went out, so the session kept running; the stop now goes out first,
  as on SIGHUP, and the CLI exits quietly.

  On the web, clicking a line number in a review puts the cursor in the comment box it opens, and a
  right-click menu takes focus once it shows, so Escape closes it and the arrow keys move through
  it. The worktree menu's `Copy worktree path` is now `Copy directory name`, which is what it
  copies: a captured worktree has no directory on the server.

  `Send review to session` is no longer offered for a `mend run` session, on the web and on the
  phone: a command has no agent for the review to start. The review says so instead, and the server
  refuses such a delivery in those words before recording anything.

- c9864ad: The phone names a pi session's harness "pi". Every harness other than Claude Code and
  Codex used to read "OpenCode" in the session lists, so pi and shell sessions were shown as
  OpenCode ones.
- 8ae89d7: The phone shows the change's pull request. The session's conversation has a card where
  Mend first recorded it: the number and title, its state as a dot and a word, its branch, whether
  it was opened outside Mend, when it was observed, and `changed since landing · 3 files` when the
  worktree moved on, with `Open on GitHub` and, for the change's owner, `Refresh`. A terminal
  session shows the newest one at the end of its transcript, the review shows it as a line above the
  change, and every session row on Now, Projects and a project's screen ends with `#412 · open`,
  which opens it on GitHub.
- b70e131: The phone's "Stop session" asks before it stops anything, and lives in the session
  header's "more" menu instead of beside the Shell button: one bump on it ended a session while its
  owner was using the shell.
- eea1a74: The phone's Stop button (the one beside the composer while the agent works) no longer
  reports a "JSON Parse error". The server stopped the turn and answered with no body, and the phone
  tried to read one.
- afd701f: The phone app in a browser asks before it acts. `Stop session`,
  `Replace this workspace now`, the shell's `Stop` and `Attach an image` did nothing there: they
  asked through the native alert, which React Native Web never shows. On the web build they ask in
  the app's own dialog, with the same words and buttons, and so do the app's notices
  (`No image on the clipboard`). Cancel sends nothing. The native apps keep their alerts.
- 08bbdf7: When a session's agent cannot continue in the other mode (a terminal or a conversation),
  Mend now says "This session's agent cannot switch to that mode." in the terminal, on the phone, in
  VS Code and on the web. The web previously said the session could not continue in that harness,
  which described a different action. The request and its refusal are unchanged on the wire, so
  earlier `mend` releases keep working against this server.
- 2c41a76: A repository URL with a login or token in it
  (`https://oauth2:TOKEN@gitlab.com/org/repo.git`) is refused at adoption and for reference
  repositories, as it already was for dotfiles, on every client and the API, with a message that
  points to `mend keys` and the agent bridge. Before, the adopted URL was stored as typed and every
  project read returned it to everyone who could see the project: on a shared project, the whole
  organization. Migration 0126 removes the credential from stored URLs. A project whose Git store
  still holds one (or includes another config file) is refused for fetch, push, landing, new
  worktrees and session launches until an operator removes it, and the server log names the command
  for each such project, at every refusal and at start; the store is never rewritten. Repository
  URLs in responses, Git errors, log lines and `--json` output no longer carry a credential. A
  co-located launch whose selected references or linked projects cannot be read is refused too,
  rather than mounted unchecked. A private repository that fetched only because its URL held a token
  now fails to clone or fetch from inside a session: switch its origin to SSH
  (`git@github.com:owner/repo.git`), which goes through Mend's git transport.
- c101dc8: Read back updated pull requests so landing records the current title. Keep temporary
  descriptions inside a private, owned directory and remove it after publication, write failure, or
  interruption, so late writes cannot recreate the description pathname after successful cleanup.
- cc6241e: A `claude`, `codex` or `pi` you run by hand in a session's shell or VS Code terminal is
  observed with the capture store, the default store. Its executor mounts nothing from the Mend
  host, and Mend was looking for the agent's transcript in a directory on the host that nothing
  wrote, so it never saw one. Mend now reads the worktree's latest capture, which the workspace
  takes a few seconds after a write, and finds the agent within about half a minute. In a per-person
  workspace it reads the session owner's saved directory: the agent is recorded as theirs, in their
  own sessions only, never in another person's session in the same workspace. A conversation from
  before the session started, or one written by an agent Mend runs in the same home, is not taken
  for one run by hand. A hand-run `opencode` is not observed: it keeps its conversations in a
  database. The VS Code page now says what observation covers and what it does not.
- 5a27a65: opencode has models to pick. The server's catalog lists the Codex models for opencode as
  it names them (`openai/gpt-6.1-sol` and the rest, through your ChatGPT login), so the web
  composer, VS Code and `mend models` offer them, and a session records the one it was started on.
  None is the default: a launch that names no model sends none, so the model in your project's or
  your own opencode config still decides, then the one opencode last used. An operator's own
  opencode rows are kept, and a row an operator flags as the default is the default. In VS Code,
  opencode's model pick leads with "opencode's own choice", so a plain Enter sends no model.
- 987901b: Keep terminal embed renewal tickets limited to twelve hours from the original URL mint,
  even when the first exchange is delayed. Later exchanges reuse that deadline, and socket tickets
  still last thirty seconds from their own mint.
- 1a9beec: Phone notifications use a scoped Expo transport with typed response decoding.
  Interrupting an in-flight delivery now aborts its HTTP request/body. Malformed successful replies
  are reported as delivery failures instead of trusting their unchecked shape; registered devices
  are not pruned on those failures. Recipient routing, freshness, baseline suppression and retry
  policy are unchanged.
- 41d2e38: A pasted image is now written by the process of the person who pasted it in a per-person
  workspace, as them, into their own saved directory
  (`/workspace/harness-home/people/<account id>/paste/`; a new directory is 0700 and the image
  0600). Before, Mend wrote it as root into the shared harness home. Root writes nothing of the
  person's: a first paste makes only that person's user and home, writes none of their logins and
  delivers nothing to them (no dotfiles or install.sh, skills, secret files or shell profile). Each
  paste fetches its image with a Mend token of its own, which redeems that paste's pickups and
  nothing else, is never revoked along with the person's other tokens, is revoked when the paste
  ends however it ends, and lapses 15 minutes after it is issued in any case.

  In every layout the paste writer follows no link, creates the image only where nothing is, and
  never changes the mode of a directory: a new directory is made with its mode in one step. Before,
  a `paste` link planted in the harness home led the root write outside it, and the writer widened
  the directory it found there to 0755. The co-located store's writer on the server follows the same
  rules, and refuses a paste on a server where no `/proc/self/fd` reaches a directory (a server run
  outside Linux, not the packaged one).

  Slack images take the same path, as the person who asked: in a captured session's running
  workspace, as that person where it runs per person. On the capture store, a Slack request that
  starts a session attaches no image, because its workspace does not exist yet when the opening turn
  is written. The turn and the requester's note say
  `not attached · the session has no running workspace to place it in yet`. Before, Mend wrote such
  an image on the server, where the workspace never saw it.

- 712f7d6: While a workspace gets ready, the session line now says where it stands, as Sealant
  reports it: "queued · waiting for a worker", "building the workspace image · step 3/12", then
  "booting". A first launch after an update can take many minutes to build its image without the
  launch giving up, and when a build stops making progress or runs past its limit the session says
  so, with the step it was on.
- 6f403f5: pi and opencode run on your ChatGPT subscription through the Codex login you connected.
  At each launch Mend writes that login into the tool's own `auth.json` (pi's `openai-codex`,
  opencode's `openai`), as a copy that cannot refresh; a login made inside the session is never
  replaced, and pi defaults to it only when you chose no provider. With that login and no recent
  model of its own, opencode starts on `openai/gpt-6.1-sol`; `--model`, your opencode config and a
  model picked inside opencode still come first.
- d8dff71: With `MEND_HARNESS_LAYOUT=person`, the default, a worktree whose workspace started before
  0.36 is moved over without losing anything. Mend credits the memory saved in the old shared home
  on the server: to the person the home's record names, else to the only person who had sessions
  there, else to nobody, and the worktree lists what it credited to nobody. When the worktree turns
  per person, it reads the old home's last capture once more and credits only what is new. A live
  workspace that shares one home is replaced on its own once nothing would stop that anyone would
  miss (no terminal session, shell, Service started by hand, agent turn, process Mend did not start
  or running container, and nothing it could not check) and only after its final save; until then it
  takes joins, turns and follow-ups from its launcher only and says why. The change's owner can
  replace it sooner with "Replace this workspace now", which lists everything that would stop and
  ends nothing that was not listed. An opencode conversation from that shared home cannot be resumed
  per person, and the session says so. With `MEND_HARNESS_LAYOUT=shared`, nothing changes. A session
  from before the worktree ran per person resumes from its conversation as last saved; it is copied
  into its owner's directory only if they lack it, and nothing is moved or deleted.
- de948a7: Preserve skill modes, modification times and internal hard links when moving them across
  filesystems. Verify a staged copy before removing the original, and refuse delivery when the copy
  capability or preservation checks fail.
- 6485add: Preserve whitespace and XML/code text when converting Codex and Claude conversations.
  Recognize complete Codex environment context separately from actual user input instead of dropping
  every message beginning with an angle bracket.
- 5dec60e: Preserve original structured tool arguments when native conversion through Claude would
  round a number, change JSON formatting, or consume a literal preservation envelope. Keep lossless
  structured inputs as ordinary native tool inputs.
- 430b2fd: `mend projects --json` prints JSON (it printed the table). A session id given first on a
  `mend service run` line is no longer ignored when `--name` is absent.
- 652abc2: Fixes from the 0.36.0-next.754 feature-map drive:
  - The web's "Discard unsaved and stop…" works. It always answered an internal error before, and it
    is the only way out of a stalled save.
  - A `mend run` session has no agent to resume. Resume on its own harness is gone from the web, the
    phone and the dashboard's picker; a shell or another harness is still offered. The server
    refuses in words:
    `This run session has no agent to resume. Resume it as a shell, or start another session in its worktree.`
  - The dashboard's review screen no longer opens the send editor on a `mend run` session. It says
    there is no agent to send the review to, as the web and the phone do.
  - `mend server status | head` no longer leaves a stale `server.lock`. A server command whose
    reader went away, or whose terminal closed, finishes what it started, releases the lock and
    exits 0. Every exit through `process.exit` releases a lock still held.
  - `mend uninstall` refuses with the lock's words while a server lock is held: which process holds
    it, and how to clear a stale one. It no longer crashes with a stack trace.
  - `mend uninstall --all` removes the edge's Caddy image too, after `--no-edge` took the edge away.
  - A managed OS family's packages save only when they are in Sealant's catalog. A name the platform
    matched to another project (`tree` → `python-urwidtrees`) is refused at save, not at every
    launch.
  - `mend memory rm codex:memories_1.sqlite` removes Codex's database, as the listing names it.
  - A removed member's open page lands on sign-in with the reason, even when the server closes its
    event stream before the reason goes out.
  - A failed hand-over's summary no longer ends a sentence with `..`.

- 7c7e755: Fixes from the 0.36.0-next.761 client pass:
  - `mend run -- bash -c '…'` runs bash. Any `bash` with arguments used to be swapped for the
    workspace's login shell (zsh by default), so bash builtins such as `mapfile` and `shopt` were
    "not found", sometimes with exit 0. The program you name now runs as itself, with exactly your
    argv. Only a bare shell session still opens the login shell.
  - Back-to-back `mend run` in one worktree no longer fails with "the executor is ending: a final
    capture flush closed admission" when the previous run's save is slow (a large untracked tree). A
    launch that joins the worktree's executor now counts as in use, so the previous run's save waits
    for it. If that save has already begun, the launch waits
    (`waiting · the previous session in this worktree is saving`) and then starts on a fresh
    executor.
  - "Discard unsaved and stop…" is offered once a save has stalled
    (`not saved · … · workspace kept`, or a step past its bound), not while it is still saving. If a
    discard waits on a save that then saves everything and ends the workspace, the session reads
    what that save recorded, not `unsaved work discarded`, and no discard is audited.
  - The session page no longer shows its owner the non-owner view ("runs as another account", "its
    owner shares control · Turn off", `PROJECTS/PROJECT`) for a few seconds. Ownership lines wait
    for the data they depend on. `sessions.recipes`, which reads the workspace and can take seconds,
    is no longer batched with the rest of the page's reads.

- 44dcc04: Fixes from the 0.36.0-next.761 fresh install on Ubuntu 24.04:
  - `mend uninstall --server` and `--all` finish in one run with live sessions. Both used to stop on
    `network sealant-…-network has active endpoints (mend-docker-mirror)`, because they removed the
    workspaces' networks while the Docker mirror was still attached to them. Workspace containers go
    first, then the server's own containers (the mirrors among them), then the networks.
  - An `--all` that stops before its images, sysctl file or build cache now says each one was "not
    reached". It used to say "kept · Docker's build cache" after a y, and say nothing about the
    rest. A yes to the build cache is carried out once the server is gone.
  - `mend uninstall --all` offers the metadata guard's busybox image even on a re-run, after the
    Mend image (whose label names it) is gone. It used to leave the image there without a word.
  - A launch refused because the host blocks user namespaces now prints a command that works when
    pasted: `… | sudo tee /etc/sysctl.d/60-mend-rootless-docker.conf && sudo sysctl --system`. The
    server's error scrubber had turned the path into `<path>`. The command crosses whole only when
    it is exactly the one Mend writes.
  - `mend server setup --yes` without `--allow-userns` says to re-run with `--allow-userns`, so that
    setup writes the sysctl file and `mend uninstall` can undo it. The command to run by hand comes
    second: a file written by hand has no marker, so uninstall leaves it.
  - The guided `mend server setup` asks about the host's user namespaces before its first question.
    The kernel probe uses the busybox image every install already needs (a few megabytes), not
    `postgres:17-alpine`, so nothing of the release is pulled before the question.
  - After a URL change, setup says that other accounts and other machines sign in again with
    `mend login --url <new>`, which asks for a new browser authorization. It used to say their
    sign-ins "move with" it.
  - A re-run of `mend uninstall` names only the containers, volumes and image Docker still holds, in
    its plan and in what it says it removed.

- 2687915: Fixes from the RC 0.36.0-next.768 re-checks.
  - A session whose workspace the host's Docker stopped or killed (a `systemctl restart docker`, a
    stop past its timeout) no longer reads `completed`. Core restarts such an executor on its own
    disk to save what it held. When that boot is what answers Mend, the session's line says
    `ended · the host's Docker stopped it`, with the last capture `not confirmed`, and then
    `saved at … · capture N` once the save is observed.
  - `mend doctor`, a launch refused on a host that blocks user namespaces, and the web's notice now
    name `mend server setup --allow-userns` first. Setup writes the sysctl file with its marker, so
    `mend uninstall --all` removes it and puts the kernel back. The manual command is still given as
    the alternative, and a file written by hand stays on uninstall.
  - When "Discard unsaved and stop" was asked but the save under way finished first and kept
    everything, the session now says
    `stopped · the save finished before the discard, so nothing was discarded`, not plain `Stopped`.
  - `mend doctor` on a MacBook that serves Mend now says, on a `lid` line, that closing the lid
    sleeps the Mac unless an external display and power are attached, which pauses the Docker VM. It
    reads `ioreg`'s `AppleClamshellCausesSleep`, so the line is there even when `pmset -g` reads
    `sleep 0`. A Mac mini has no lid and keeps only the `sleep` line.

- 1c146b3: Refuse a flag a command does not list, before the command reads, locks or sends anything.
  `mend dotfiles sync --dry-run` used to upload anyway; it now exits 1 with `unknown flag --dry-run`
  and the command's usage line. A flag that takes a value no longer takes the next flag as its
  value: `mend skills push --project --prune` pushes to the current directory's project and prunes,
  and `mend land <session> --branch --no-pr` says `--branch needs a value`.

  Also refused now: `--` outside `mend run` and `mend service run`, an unknown short flag such as
  `-n`, `--flag=value` spellings other than `--json=v2`, a flag value that starts with `-`
  (`--title -wip`), and flags placed before a subcommand's name (`mend skills --project web push`),
  which used to run a different subcommand. The help pages now list flags commands already read:
  `snake --no-tunnel`, `refresh --project`, `ssh --host`, `env cluster --clear`, and `-y` for
  `uninstall`, `session share` and `workspace replace`.

- 2b5da2f: Refuse saved-token socket URL fallback when upgrade-ticket support cannot be established
  from a successful health response. Keep compatibility with observed legacy servers and bound
  health discovery by cancellation and a five-second deadline.
- 9949ff7: A relaunch, resume or executor replacement waits for the session's own earlier executor
  to give up the worktree before it creates the next one. Mend read a lease that an earlier executor
  of the same session held as free: the next executor booted and waited for that lease until the
  platform gave up on it. Ending one executor also no longer releases a lease that a later executor
  of the same session holds.
- c268fd2: VS Code Remote-SSH, SFTP and `scp` into a per-person workspace run as its launcher's own
  Linux user, in their 0700 home with their logins, not as root. The launcher is the person whose
  launch started the workspace; after it stops, whoever launches the next one. Only the launcher can
  open Remote-SSH there. The API's session list and view name them (`workspaceLauncherUserId`), so
  an editor can say so before it opens instead of ending in a bare permission denial. Mend binds
  each account's person in Sealant once (`users.bindPerson`). If it cannot (an older Sealant, a
  refusal), Remote-SSH stays root and the session says
  `Remote-SSH: root, Core can't bind your person`; a Sealant that runs SSH only as root gives
  `Remote-SSH: root, this Sealant runs it as root`. When a workspace falls back to one shared home,
  Mend sets its SSH user back to root off the launch path, and until that lands the session says
  `Remote-SSH unavailable · the workspace's SSH user is not yet back to root · retrying`. A person
  launch whose Remote-SSH runs as root for any reason, a claimed standby included, says so on its
  session line.
- 651ceb8: A worktree whose change was never landed can now be removed from the web app and the CLI,
  in two steps. The web app's worktree menu shows the store's refusal in its own words, with the
  files and line counts not on origin, and offers "Remove anyway", which is the same removal with
  `force=true`. Clear settled says how many worktrees it kept for that reason.
  `mend worktrees rm <name>` removes a worktree from a terminal, prints a refusal as the server said
  it, and `--force` removes it anyway. A worktree whose workspace is still saving is refused either
  way.
- eaef936: Replay queued UDP requests to each candidate target until a reply selects one, and close
  candidates that finish after target selection or service restart.
- 618285c: A conversation session started with approvals on (`ask`) keeps them when it comes back.
  Resuming it, a follow-up to it after a stop or an idle stop, and a Slack reply that relaunches it
  now run with `ask` again, where they ran with approvals off. A relaunch that names a permission
  mode still runs on the one it names.
- 7fb0587: `mend resume <id>` resumes the session it is given. Without `--with` on the line it
  skipped the id and resumed the project's newest settled session instead, which may be another
  worktree's.
- 204613d: - The t3code gateway asks Mend whether a device is still paired when a socket opens with
  a bearer in its `Authorization` header, as it already did for a ticket. A device revoked in Mend
  is refused at once instead of reading for up to 15 seconds.
  - `mend pull` works for a branch whose name has characters above U+00FF (CJK, for example), which
    made the bundle download fail with a 500. The download names the file in UTF-8 (`filename*`)
    with an ASCII fallback, and sends the branch percent-encoded in `x-mend-bundle-branch-encoded`,
    which the CLI reads first.
  - The docs no longer call a workspace that shares one home the default: per-person workspaces are.
- 77b6109: Preserve CLI review rows and comment anchors for added or deleted lines starting with ++
  or --, including visible whitespace. Report added and deleted binary files as unsupported in the
  t3 gateway instead of empty text.
- b3f89db: Opening a review or marking a checkpoint while a session is stopping no longer hangs. The
  checkpoint uses the Stop's final save, which holds everything the session saved, and Mend does not
  ask the stopping executor again. The web, phone and terminal reviews say where that checkpoint
  came from, with the time of that save, for example
  `from the Stop's final save · capture 12 · 10:16`. They never show it as a fresh observation. A
  landing during a Stop waits for the Stop to finish, then lands what it saved. If the Stop takes
  longer than 45 seconds, the landing is refused with "the session is stopping", and nothing is
  landed. Opening a review answers within 90 seconds, or says it did not finish.
- 37c6e45: Suggest the user systemd manager when an observed rootless Docker service needs a longer
  stop timeout. Doctor and setup now show `systemctl --user edit docker.service` for that service.
- efcba11: A Stop whose session committed a large file no longer verifies the git pack twice. The
  register copies it down and verifies it once; the seal compares the stored index with the one
  verified and reads the pack again only if that changed. A 627 MB pack cost 7.9 s less on the box.
- 0dc3fde: The bundle runs Sealant 0.39 (0.35.1 ran 0.38.1): its API, worker and SSH gateway images,
  pinned by digest. Its workspaces run sealantd 0.20.
  - Every workspace image carries pi beside Claude Code, Codex and opencode, at fixed versions
    (Claude Code 2.1.292, Codex 0.160.1, opencode 1.18.34 and pi 1.0.4), so rebuilding an image no
    longer changes which version a session runs.
  - Sessions start faster: Mend sees each command it runs in a workspace end within about 25 ms,
    where it could wait a few hundred, and a launch runs about twenty of them. A workspace's
    readiness is read back sooner too.
  - Sealant no longer stores the arguments a process or terminal was started with, since they can
    carry secrets: a run's record shows the program and how many arguments it had. Upgrading runs a
    one-time purge of the arguments already stored, before Sealant starts. On a database the size of
    a small team's server it takes 15 to 45 seconds.
  - A command's arguments may be any string: empty, starting with whitespace or spanning lines. Only
    the program must be trimmed. A request Sealant refuses says why without quoting what was sent. A
    registry URL's user and password are sent as Basic auth and never printed, and what Sealant's
    API observes is redacted unless it is known to be safe.
  - Workspaces send each upload's SHA-256, pack indexes included, so a Stop on Garage can seal
    without waiting for its upload links to expire. No harness login is captured with the harness
    home, so the next session in the worktree never inherits one. A final save and a restore use
    every core, and the `socat` relay comes over HTTPS, checked against a pinned checksum.
  - A Stop is recorded once the executor has ended, before its remains are removed, and a run's
    changes are read from a refreshed copy of the index. A run no longer fails when the same
    telemetry event reaches its record twice.
  - A workspace's SSH sessions, VS Code Remote-SSH included, can run as its owner's own Linux user,
    the person their Sealant user is bound to. SFTP runs as that user too. The Fedora and Ubuntu
    images carry an `sftp-server`, with every sshd unit masked.
  - A terminal's file descriptors stay out of the programs it starts, which get only their standard
    input and output, and a directory a dotfiles copy makes takes the copied tree's mode.

- 1c9b7a3: A workspace container's own stop timeout is now 60 s, so restarting or upgrading Docker
  with a live session finishes inside systemd's 90 s instead of leaving Docker waiting in "Restoring
  containers" for up to an hour. A planned Stop still gives the workspace its full grace, read from
  the container's `sealant.stop-grace` label. A workspace that Docker's own stop kills keeps what it
  had not saved on its disk, and it is recovered. Workspaces started before the upgrade keep their
  3600 s until they stop: `mend doctor` names them. The upgrade page and release notes say so.
- 06f6fb8: The Setup page saves its own default packages on Arch again (and on Fedora and Ubuntu):
  Core resolves each id from the catalog its images install from, on amd64 and arm64 (sealant#364).
  On an arm64 host, the Arch Linux ARM rootfs download leaves a slow mirror, shows its progress and
  is downloaded once per host (sealant#362), and pacman in the image installs from measured Arch
  Linux ARM mirrors (sealant#365). Waits on a workspace no longer count a wall clock that jumped as
  time spent, as a VM's does after its host slept, and stopping a workspace whose image build failed
  reads `stopped` instead of being refused as still launching (sealant#363).
- 7014ef6: Files Mend places in a captured workspace (secret files, the pi profile, agent memory,
  skills, carried Codex conversations, pasted images) no longer pass through the platform's exec
  arguments, which Sealant Core before 0.39 stored in plaintext.
  - **The pickup ticket.** A launch puts a single-use pickup ticket in the exec instead of the
    bytes. The ticket is bound to the session, its owner and the executor's launch. It dies when its
    exec ends, with a ten-minute backstop. The same exec redeems it over the session channel and
    writes the bytes straight into place. Secret files and the pi profile's `mcp.json` are written
    0600, and never through a link.
  - **Node.** Secret files need `node` on the image's `PATH`. Without it the session line says so.

  A credential in an adopted origin no longer reaches a workspace: not its `origin` remote, the
  `mend repo add` clone, or what `mend repo projects` lists.

  **If you ran a 0.36 prerelease.** Secret files, pi profiles, agent memory and `mend repo add` are
  new in 0.36, and prereleases before this fix sent them as exec arguments, which Sealant stored.
  The Sealant this release bundles purges stored arguments when it upgrades; a database backup taken
  before then still holds them. If you used such a prerelease, rotate every credential kept as a
  secret file, every key in a pi profile's `mcp.json`, any secret written into agent memory, and
  every token in an origin added to a session with `mend repo add`. Upgrading from 0.35.1 needs none
  of this.

- 19b242d: Keep the first requested name in `mend service connect` when `--port` is absent. Explicit
  names now open only matching TCP service tunnels; omitting names continues to connect every live
  TCP service.
- 983d74f: New: `mend service run --wait` returns once the Service's port answers, waiting while its
  process runs, up to `--timeout <duration>` (default `10m`). It opens no tunnel and refuses a
  recipe that declares only a port, and the exit status says what was observed: `0` the port
  answered, `1` Mend refused the start, `2` the Service's process ended first (with its status and
  exit code), `3` the server no longer has the session, `124` still starting at the timeout. The
  wait judges only the process its own start began: the start sends an id the server stamps on that
  attempt, so another client's start, restart or stop never decides it. A server older than the CLI
  stamps none; there a start an edge cut is not followed, and a command that exits inside the
  server's minute reads as the refusal the server answers with (exit `1`).

  `mend service list` prints each Service's current attempt's process id, and `--json` prints the
  Services as JSON. `mend logs --service <name-or-id>` reads a Service's current attempt, and
  `mend logs --process` takes a Service's id or name too: a full id names its Service before any
  name, and a name two Services carry is refused with both ids listed. A Service with no attempt yet
  is refused with a line that says why nothing is recorded.

  A reader that closes the pipe early (`mend service list | grep -q web`, `| head -1`) no longer
  kills the CLI with an unhandled EPIPE and a stack trace: every command exits 0, quietly.
  `mend run` and `mend logs` still fail when their command's output could not be delivered.

- 36f4575: A session and its run settle together. A session settled by any path, a failed launch, a
  lost executor, the sweep after a restart, now settles the run it left open with the same outcome
  and summary. Startup and the lease reaper settle a run left `running` under a session that had
  already settled, once, with the session's words. A resume of such a session no longer fails on the
  one-active-run index with an unhandled error: the stale run is settled first and the resume goes
  on, and a run that is still live is refused in words, `a run of this session is still open`, and
  never settled.
- 25ad9a1: `mend server setup` on a terminal now asks which Docker Mend runs in, on a fresh install
  where more than one Docker engine answers (Docker Desktop beside OrbStack on one Mac, colima,
  Rancher Desktop, a rootless Docker). It is the first question, before the host's kernel is read,
  since that is read in the engine chosen. Each choice says what it is, its socket, and whether a
  Mend server or Mend's volumes are already there; the current context is the answer in brackets,
  and the choice goes into the printed command as `--context`. With one engine, setup says which it
  uses and asks nothing; a context on another machine is listed, not offered. `--context` and
  `DOCKER_CONTEXT` skip the question, and `--yes` or no terminal keeps the current context and names
  the others. A rerun keeps the engine its data is in and says so: another engine is a new install,
  `mend uninstall --server` and then `mend server setup` there.
- 3df5968: `mend server setup` on a machine with two Docker engines, such as Docker Desktop and
  OrbStack on one Mac, no longer installs a server it cannot reach. Before anything is pulled, setup
  checks that Mend's web and SSH ports are free where they are to be published, and says what holds
  one that is not: "127.0.0.1:3105, Mend's web port, is taken: another Mend, 0.27.4, answers there".
  On a terminal it offers the next free port; with flags it refuses and names `--port` or
  `--ssh-port`. After starting, it waits for health from the server it started, by version and by
  the instance id the server now reports in `/api/health`, so another Mend answering on the same
  port is said as one rather than read as this server's health.

  `--context` and `--docker-socket` choose the Docker engine and answer no question:
  `mend server setup --context orbstack` on a terminal now asks the questions and the Apply prompt,
  and without a terminal a fresh install with only those flags is refused like one with none
  (`--yes` takes the defaults). A fresh install without `--context` takes `DOCKER_CONTEXT`, as
  docker does; an existing install stays on the context its data is on and says so.

  When this machine's CLI points at another server, or where nothing answers, setup offers to point
  it at the server it installed. A sign-in made at another server stays behind, and the offer leads
  with no while that server still answers.

  `mend doctor` reads the Docker daemon of the installed server's own context for its docker line,
  so an OrbStack server is no longer told to restart Docker Desktop. When the CLI's loopback URL
  answers with a server other than the one installed here, the server line says so and gives
  `mend login --url`. The exposure line names the command to run
  (`mend server setup --edge <domain>`, or `--url https://<origin>` behind HTTPS you run) instead of
  an internal setting.

  The private-network question no longer offers Docker, OrbStack or vmnet bridge addresses, or
  network addresses ending in .0. On the public HTTPS walk, workspace SSH defaults to this machine
  until you state that you checked it from outside, so the defaults no longer undo each other, and
  the question about stating what you checked says what it is for.

- d3015d0: A guided `mend server setup` on a fresh machine now says before its first question when
  something that is not Mend's stands where the install goes, or when Docker cannot list what is
  there. Before, it asked every question and then refused. When several things are in the way, setup
  names each one, says why it cannot install beside it, gives the `docker … inspect` command for
  each, and names any leftovers of an earlier install beside them. A volume that only shares a name
  with Mend's is refused in the same words as a network or container. When Docker refuses to remove
  a leftover after a yes, setup says to stop what uses it and run setup again.
- 8b90e72: A fresh `mend server setup` in a Docker engine that holds what an earlier Mend install
  left now says what it found. Before, a single network left behind (`mend_default`, with Mend's
  Compose project label and nothing attached) stopped the install with "Docker volume ownership
  check failed (unowned-data, existing network without anchor) … do not delete or relabel existing
  data". Now setup names each thing: the bundle's networks with nothing attached, stopped containers
  a generation started, and volumes with Mend's installation label or the bundle's Compose names. On
  a terminal it offers to remove them before the first question. No is the default, and when volumes
  are among them it says their data goes with them. With flags or no terminal it points at
  `DOCKER_CONTEXT=<context> mend uninstall --server`.

  `mend uninstall --server` removes these leftovers when no installation is configured, a network or
  a stopped container alone included. After a setup that stopped before it activated a generation,
  it also removes the volumes that setup claimed (the anchor last) along with its identity, so the
  next setup is not refused.

  A network, container or volume that only shares a name with Mend's is still refused, in plain
  words: setup names it and says which label it carries (another Compose project's, or none). It
  gives the `docker … inspect` command that shows what it is, and suggests another Docker context.
  Docker failures and an identity that does not match keep their refusals.

- 4343382: `mend server setup` no longer offers a public address as a private network. Under "my
  private network or Tailscale" it offers only the tailnet, LAN or VPN addresses (RFC 1918, ULA) and
  carrier-grade NAT space, and pre-selects one of them. A public address is said as observed and
  left out, and so is "every address" when the machine holds a public one. On a VPS whose only
  address is public, setup says so and installs on this machine, with the ways to reach it from
  elsewhere: a tunnel, Tailscale, or public HTTPS. Before, Enter there published a fresh install on
  the public address as `private`, with registration open to whoever reached it first. A fresh
  install now refuses `--bind` on a public address without the edge, with flags too. On an existing
  install, a run that publishes Mend's port or workspace SSH on a public address while the exposure
  is not public says so beside the declared exposure. A Tailscale Serve name with Funnel on is said
  to be public and offered as a browser origin with No as the answer, and not at all on a fresh
  install. Moving the web to another address on a rerun keeps workspace SSH where it was published
  by default, instead of moving it along.
- 5ff702a: `mend server setup --ssh-bind <ip>` publishes workspace SSH on its own address. With
  `--edge`, the web port stays on loopback and the edge carries HTTPS only, so until now the SSH
  gateway stayed on loopback too and Remote-SSH from another machine (VS Code on a laptop,
  `mend ssh`) could not connect. `--ssh-bind 0.0.0.0`, or a private address, publishes it; the
  setting is kept across reruns and upgrades, and naming the `--bind` address takes it away. A
  release whose compose asset cannot honour it is refused rather than left on loopback.

  SSH published that way is its own item of the public exposure gate, `workspace-ssh`. The server
  reads where it is published (`MEND_SSH_PUBLISHED`), reports loopback as observed, and anything
  else as open until the operator states who reaches it (`MEND_EXPOSURE_DECLARED`, which
  `mend server setup --declare <item>` now writes). A `public` start waits for that statement, and
  setup refuses `--exposure public` with SSH beyond loopback until `--declare workspace-ssh`. Setup
  also says what it observed from its own machine: each address it tried, and whether an SSH banner
  answered.

  A rerun with `--port` now moves a saved plain-http `--url` that names the old port explicitly (the
  LAN or tailnet case) to the new one, as it already did for `http://localhost`; before, `APP_URL`
  kept pointing at a port nothing published. An `https` URL, or one whose port is implicit, is an
  endpoint in front of Mend and stays as it was.

- 22b7247: A shallow repository (a `git clone --depth` copy, a CI checkout, a mirror made from one)
  is now refused at adoption, and a project adopted from one before is refused when a session starts
  on it: "Mend doesn't support shallow repositories yet. Make the repository complete where it is
  hosted (`git fetch --unshallow`), then adopt it again." A session on one could never save: every
  save's git section failed verification at the shallow boundary, and its Stop read `saving` for up
  to 10 minutes, then `final seal not confirmed`. A project whose repository has grafts
  (`info/grafts`), which cut its history the same way, is refused at a session's start too. A Stop
  whose final seal Mend refused because that capture's git section failed verification now reads
  `not saved · final seal refused · git section failed verification · workspace kept` on the first
  final flush, and keeps the workspace; a seal withheld because a check could not finish keeps the
  ordinary wait. A shallow checkout on your own machine still adopts through its `origin` URL, in
  full.
- 5129189: Sign-in for a Mend on a Mac mini, reached from other machines. A server clock that
  disagrees with yours no longer breaks it. After a Mac sleeps, OrbStack's VM clock can run hours
  behind, and `mend login`, the VS Code extension and the authorize page compared the server's
  `expiresAt` with their own clock, so the request read as expired the moment it opened. The server
  now also sends `expiresIn` (seconds left, by its own clock) and clients count down from when the
  answer arrived. Against an older server they read `expiresAt` against its Date header. The server
  still judges expiry by its own clock alone. `mend doctor` says when the server's clock is more
  than two minutes off this machine's (`this server's clock is 116 min behind this machine's`), with
  what resets it. On a Mac with a server installed, it also says when the Mac still sleeps on its
  own (`pmset -g`): OrbStack and Docker Desktop pause their VM while it sleeps. The Mac mini guide
  says to turn automatic sleep off and Wake for network access on.

  `mend login` over SSH, or on Linux with no display, prints the link and code and opens no browser.
  Before, it opened the page on the far machine's screen. `--open` and `--no-open` decide outright.

  In VS Code, polling no longer waits for the "open the external website?" dialog, which can sit
  behind other windows on Linux. The sign-in shows the link and code with "Copy link" and "Paste a
  device token instead". The plain-http warning is shorter, says nothing over Tailscale (by address
  or `.ts.net` name), and says "anyone on this local network can read the token" on a LAN. "Open in
  VS Code" is in the session row's right-click menu too.

  The authorize page names the client asking: "Authorize VS Code?" for the extension, "Authorize
  this terminal?" for `mend login` (migration 0128 keeps which client opened a request). A guided
  `mend server setup --context orbstack` now puts `--context orbstack` in its "Same as:" command.

- fd1005f: Keep valid IPv4 interface addresses ending in `.0` in the server setup guide, including
  `/31` point-to-point endpoints and `/32` addresses. Exclude subnet bases using the interface's
  CIDR prefix while retaining bridge and loopback exclusions.
- 6d89841: Report Slack Socket Mode startup failure when its peer closes before the hello handshake,
  while established connections still end normally on disconnect.
- f7cf0d0: Use the Effect clock for both Slack connection age and reconnect waits. Keep the existing
  one-second ordinary reconnect floor, five-minute token-refusal delay and sixty-second
  healthy-connection reset.
- 176b506: Removing a workspace SSH key (`mend ssh keys remove`, Settings → Workspace SSH) says what
  happens to the connections already open with it. With the Sealant this release pins (0.39), they
  end within a minute. Against an older Sealant they stay open until you stop your running sessions,
  and the removal lists those sessions: the CLI prints `mend stop` for each, and Settings offers to
  stop them all after a confirmation. The published SSH port now has limits before login
  (sealant#359), and the docs describe them.
- b81e4ed: Startup never waits on an executor. The session engine's boot pass folds each unsettled
  row whose processes had all ended and that no drain holds, then stands; the workspace such a
  session left behind is drained after the boot, forked and as the session's owner, with the late
  harvest the restart cut short. Before, a session whose stop or resume was under way when Mend was
  replaced (its agent ended, its old executor still up) had its drain run inside startup, with no
  principal, so every lookup read `unknown` and the drain idled for up to its ten-minute stall
  window while nothing listened on the API port; the bundle restarted Mend at four minutes. Protocol
  pipes are rehydrated and Service forwards re-bound forked too, and the watchers of processes that
  were live across the restart run as their session's owner, so a process that ends after a restart
  is recorded as ended (a watcher with no principal was refused its first lookup and retried
  forever).
- 63e5d8b: A Stop asks its executor for one final save instead of three small ones first. The stop's
  checkpoint and the agent's harvest read that save. On the box this was 8.6 s of a 25 s Stop, and
  `mend stop` answered only after the first of those saves.
- e63d8eb: A Stop made while a status read was on its way makes one final flush and reads `stopped`.
  The person's view asks for the executor's status as they press Stop; the executor answered it
  during Mend's own final flush, and the answer arrived after the final one. The drain could not
  decide on evidence with an answer still unpublished, so it asked for a second final flush (5.1 s
  on the box), and the late `in-progress` answer read as a final flush made outside Mend, so the
  session said `stopped outside Mend · saved at …`. The drain now waits for that answer, and an
  `in-progress` answer during Mend's own final flush is Mend's.
- d24f789: `mend stop <id>`, `mend rejoin <id>` and `mend service logs <name>` take the id or name
  they are given. Without `--project`, `--harness` or `--from` on the line they skipped it, so
  `mend stop <id>` answered "several live sessions".
- ce30b1c: Read the store's capture proof dates, upload URL windows, signer-connected time and git
  output deadlines from the Effect clock. Every window, deadline and limit keeps its existing value.
- c7a6cae: Return a body-budget refusal for oversized streamed API requests instead of an internal
  server error. Keep unrelated read failures and interrupted requests unchanged.
- 9882e57: The T3 Code gateway reads time through the Effect clock: queue deadlines and retries,
  event and terminal timestamps, image and draft ages, device revocations and the event stream's
  reconnect backoff. The queue stays on a monotonic clock. Every delay, deadline and retry value is
  unchanged.
- bcf167f: The guided `mend server setup` no longer suggests an SSH tunnel. With no private network
  on the machine it offers a tailnet or public HTTPS. With the T3 Code gateway on loopback, this
  machine's or behind the edge on a public install, it gives the Tailscale Serve command that
  reaches the gateway from the tailnet whenever Serve already forwards Mend's port, and says so when
  Serve already forwards the gateway's.
- f10e041: Raise the packaged T3 Code gateway's data limit to 2 GiB so find in a thread and Files
  search highlighting can start their workers without crashing the gateway. Workers use 64 MiB code
  ranges and share four slots across find and highlighting, with slots held until termination
  completes. The heap stays at 256 MiB.
- e30572a: The web app runs on TanStack Start 1.0 (`@tanstack/react-start` 1.169.3) and TanStack
  Router 1.170.45, built with Vite 8. That moves `@tanstack/start-server-core` to 1.169.44, past
  GHSA-qx66-fv34-fjm8, and seroval to 1.6.11, past GHSA-p6vx-979v-rg4c and GHSA-jp82-f5mq-hwhp.
- b5ffdec: Keep the server identity and prepared generations when Docker discovery or ownership
  inspection fails during uninstall. Recheck the confirmed identity and generation under the store
  lock before removal, and record pending resources with their Docker context and owner before
  teardown, so interrupted cleanup can be retried on the same context.

  Uninstall now retains and refuses nonempty retry records from older versions that contain only
  resource names. Operators must verify their original Docker context and installation identity
  before repairing those records; uninstall does not guess their provenance. Empty older records
  remain valid.

- 4f9af27: Label another person's session as owned by them. The session page no longer presents the
  owner as the process credential identity when someone else steers a shared conversation.
- 9c92566: A session you start or resume from the dashboard attaches by itself once it runs, if you
  are still waiting on it. You no longer have to press `a`. The status line reads
  `ready · <name> · attaching` for a moment, with the snake's score when you played meanwhile, and
  then the terminal is the session's. If you moved to another session, column or project, or a
  dialog is open when the session runs, nothing takes the terminal. The status line reads
  `started · <name> · a attaches` instead. With several starts in flight, only the newest attaches.
  A start that fails, or a session that ends before it runs, attaches nothing and says so. After a
  detach the dashboard comes back with the session selected, and does not attach it again.
  `MEND_AUTO_ATTACH=off` leaves every attach to `a`.
- d403ac5: The dashboard's session pane names a session's running Services again. It read
  `GET /services` as a flat list of Services, while the server answers one view per Service with the
  Service nested inside it, so every session said `no services running`. `mend service list` and the
  dashboard now read the same view the same way. The harness picker for a new session in an existing
  worktree says the session joins that worktree, where it said `new worktree`, and the new-worktree
  form's base hint stays inside the form's border.
- 765bf12: The dashboard's snake no longer starts behind your back. It waits on the board until it
  has the keyboard, then counts down 3, 2, 1, go in big half-block digits sized to the board (small
  ones on a short terminal), with the snake visible underneath, and moves only after go. Starting or
  resuming a session from the dashboard gives the game the keyboard once the session's pane shows
  it, and so do Enter, `l` or `→` into a starting session's pane. While the game has the keyboard
  its board border is the accent colour, and the arrows and `h j k l` steer it. Space or `p` pauses,
  and the countdown runs again before the game resumes. Esc or `q` hands the keyboard back to the
  list you were in. No other key acts on the dashboard behind the game. The keys are listed under
  the board and in the footer. A dialog that opens over the game, such as the adopt offer at the
  start of `mend snake`, keeps the keyboard until it closes, and then the countdown starts. Another
  session's start failing leaves the game you are playing alone. In a short terminal the session's
  facts give way to the board. A terminal too small for the whole board says to make it taller, and
  the game does not take the keyboard.
- 08847fc: `mend uninstall` leaves a machine that can reinstall. The plan lists live sessions and
  their workspaces. After the same `type delete`, uninstall stops them and removes each with its
  Docker service, their volumes and its network, then the server. The report names each volume and
  network that went and each that did not. The `mend-store` anchor and the identity go last, only
  once everything else has. If Docker refuses something, uninstall keeps them and writes what is
  left to `uninstall-left.json`, so a second run finishes the job and `mend server setup` reinstalls
  over it. With no configuration here, volumes carrying Mend's installation label and no anchor are
  an earlier install's leftovers: setup's refusal now points at `mend uninstall --server`, which
  lists and removes them.

  With Docker stopped, `--server` and `--all` refuse before touching anything. They no longer remove
  the sign-in and ssh key first and leave them registered on a server that still exists. `--all`
  removes the server first, then asks the signed-in server, when it is another one, to forget this
  machine's key and device, and only then removes local files. A sign-in to the server being removed
  is not revoked: its token went with the server, and `--server` clears it from `cli.json`.

  `--all` also offers the images Mend pulled and built, with their size, and removes
  `/etc/sysctl.d/60-mend-rootless-docker.conf` when setup wrote it, putting back the setting it
  replaced. Docker's build cache gets its own question. The last line names what is still here, the
  CLI itself included (`npm uninstall -g @sealant/mend`), instead of "Mend is gone". Any answer to
  the confirmation other than the word removes nothing, says what was read and exits 1.

- d4a9099: `mend uninstall` removes only the `~/.ssh/config` blocks of the servers it removes: the
  one this machine is signed in to, and with `--all` the local installation's. It finds the local
  one by its alias or by its gateway, so a block set up before setup moved the URL is found too.
  Other servers' blocks stay, and the plan names each block that goes and each that stays, with its
  host and port. An older release's unscoped `Host mend-ws` block names no server, so uninstall no
  longer deletes it. It says the block stays and how to delete it by hand. The key directory stays
  while a block that stays signs with a key in it. `mend ssh setup` migrates that legacy block only
  when it points at the same gateway; one for another server stays.

  `mend ssh <session>` prints the exact `ssh ws-<workspace>@mend-ws-…` command for one session's
  running workspace. No other output showed the workspace id, and the Docker container's name is a
  different id that the gateway closes after its banner. `mend ssh setup` now points at it.

  The uninstall plan no longer counts the server's own `mend` container as a session workspace, so
  "N live sessions" is the number of sessions. An image Docker refuses is asked for again after the
  rest, since removing another tag often removes it, so the last line no longer reports an image
  that is gone. One that stays is named with Docker's reason.

  `mend adopt` over https no longer says "your Mend key signed this clone". The Mend key signs ssh
  remotes only, and adopt now says the clone went over https.

- 56d04eb: Keep the original fetch failure or credential refusal when an unknown base cannot be
  resolved after refreshing origin. Say origin was fetched only when that fetch succeeded. A known
  local base still starts a session after a best-effort refresh failure.
- 70cddcd: `mend server upgrade` no longer keeps every database backup it writes. Each one is a full
  dump under `backups/upgrade-UUID/` and can run to gigabytes. After the new version answers health,
  the upgrade records its backup as completed, keeps the newest two completed backups in the order
  Mend wrote them (its own included), removes the older ones and prints each with the space it
  freed. `--keep-backups N` changes the count and `--keep-backups 0` keeps them all. A failed
  upgrade removes nothing. A backup recorded as pending, or whose dump is incomplete, is always
  kept. Nothing is ever removed but an `upgrade-UUID` directory holding exactly `recovery.json` and
  `database.sql`, or what a removal cut short by a crash left behind: an `upgrade-UUID.removing`
  directory, an empty `upgrade-UUID` directory, or a completed record whose dump is gone.

  Backups written by releases before 0.36 carry no outcome. The first upgrade on 0.36 or later
  treats each one whose dump is whole as completed and keeps only the newest N, including the backup
  of an old upgrade that failed after its target started. Copy any you want to keep out of
  `~/.config/mend/backups/` before upgrading. Their removals end in
  `· from before 0.36, no recorded outcome`.

- d955e18: `mend server upgrade` reads a generation an older CLI wrote. 0.36.0-next.780 called a
  0.36.0-next.773 install with the t3code gateway on corrupt ("server.env does not match the
  persisted server config and identity"), because 780 renders three gateway lines 773 did not write.
  `server.env` is now read line by line: a line added since the generation was written is missing
  from it and comes in at what the config says when the upgrade renders the next generation, with
  the secrets unchanged. A line no render of the config carries, a value other than the one the
  config and identity give (a secret that is not the identity's, a changed address), and a missing
  line every `server.env` has carried still refuse, and say which line. The packaged acceptance now
  ends with an install written by the previous release's CLI from npm, which this CLI upgrades.
- 1d17c7f: The `/etc/sysctl.d/60-mend-rootless-docker.conf` that `mend server setup` writes on a
  host that refused user namespaces now starts with
  `# written by mend server setup; mend uninstall removes it`, followed by the setting it replaced
  (`# previous: kernel.apparmor_restrict_unprivileged_userns = 1`). `mend uninstall` can then remove
  only a file setup wrote, and put the kernel's setting back.
- 837ae17: Workspaces set `PAGER=cat`: the images carry no `less`, so `git log` in a terminal failed
  with `unable to execute pager 'less'`. Each person's processes inherit it too. A project variable
  named `PAGER`, a shell profile's, or `core.pager` in a person's git config wins; `GIT_PAGER` stays
  unset so that last one keeps working.

## 0.35.1

### Patch Changes

- c72fac3: The CLI speaks HTTP/1.1 to the server. Node 26's built-in `fetch` negotiates HTTP/2 and
  puts the whole process on one connection, and on an instance behind an edge that connection could
  wedge once the dashboard's or the tunnels' event stream opened: a dashboard launch sat at
  `starting` without reaching the server, and `mend attach` timed out waiting for its upgrade
  ticket. Each request now has its own connection, so one cannot hold up another.
- abd1da3: `mend connect claude` logs in afresh every time and keeps no copy on this machine, as
  `mend connect codex` does: the browser login runs against a throwaway directory, the grant is sent
  and the directory deleted (on macOS, with its Keychain item). It used to keep Mend's grant in
  `~/.config/mend/claude-grant` and send that again while it had not expired; once the server had
  refreshed the login, that copy held a spent refresh token, and a reconnect replaced a working
  login with a dead one. The old directory is removed on the next connect. Both logins' throwaway
  directories now live under `~/.config/mend`, where Codex no longer warns that it cannot create its
  helper binaries.
- 462f5ea: A stop sent while a session is still starting now ends it. Before, a stop that arrived
  before the agent's process existed found nothing to end, and the launch went on to start the
  agent: the session read `running` with no machine behind it once the stop's drain ended the
  executor. A launch now stands down just before it starts the agent when a stop came first, and one
  that started the agent anyway is stopped again as it finishes.

## 0.35.0

### Minor Changes

- 5203afa: Phone notifications no longer repeat a Slack thread. A session started from Slack pushes
  only what its thread does not already say: a failure (the thread marks it with an edit and ❌,
  which Slack does not notify), a question or approval in a channel thread whose project is private
  (that thread gets no replies), and everything once the organization's Slack app is removed. A
  finished turn, a completed session, and a question or approval the thread posts do not push. Each
  person now chooses what reaches their phones, in the phone's Settings → Notifications: turn
  finished, needs your input and failed (on by default), and sessions started from Slack (off by
  default). `GET` and `PUT /api/me/notifications` carry the setting; migration 0096 stores it, and
  an account with none saved hears the defaults. The idle stop and a person's own stop never push,
  even while the idle stop is on its way. On the phone, a push about the session on screen, its
  conversation or its terminal, stays silent.

### Patch Changes

- 642baee: `mend connect codex` gives Mend a Codex login of its own: it runs
  `codex login --device-auth` in a throwaway directory, sends that login and deletes it, instead of
  sending this machine's `~/.codex/auth.json`, whose refreshes the laptop would race.
  `--use-my-login` still sends the shared one. `mend accounts` and `mend doctor` say
  `reconnect needed · the provider refused the login` for an account the platform could not refresh.
  ADR 0008 and a new page, "How Mend handles your logins", describe the platform as the only
  refresher of a login and every other copy as one that cannot rotate.
- 6f46cd3: A tour, "Read this change" or "Suggest fixes" runs on the login of the person who asked
  for it, no longer on the change owner's. Passes review prep queues run on the login of the session
  that settled, and the tour a landing asks for on the lander's. A pass queued before this release
  says `the pass was queued before Mend recorded who asked for it · ask for it again`. Automatic
  landing reads a request's intent on the login of the turn's sender, and on no one's when the turn
  records none.
- 361d6a6: A session launches once at a time. A resume keeps the session's row settled until its
  agent runs, so a second resume sent meanwhile (a phone still offering Resume) drained the first
  one's new machine and started another; on alpha three taps started three machines and the session
  ended `failed`. The second resume, launch, handoff or follow-up is now refused with
  `starting · a launch of this session is already under way · nothing new started`, and the session
  reads `starting` everywhere while its launch is under way.

## 0.34.5

### Patch Changes

- 438fd70: An agent on a new machine no longer shows a blank screen while it starts. Until its first
  output, `mend attach`, the dashboard's `a`, and the web and desktop terminals say
  `claude is starting on the new machine · 23s`. The line is erased the moment the agent draws, and
  the agent's screen is not touched. A reattach to an agent that has already drawn shows its screen
  at once and never shows the line. The session line reads `claude is starting on the new machine`
  until the agent's record carries output. Each agent process now records when that happened
  (`firstOutputAt` on the session's processes, null until then; migration 0095).

  A launch now also reads the harness's files on the new machine in the background while the rest of
  its setup runs: the binary, its interpreter, and `claude --version` (or `codex`, `opencode`). The
  real start then finds them already read from the machine's lazily fetched disk. The warm-up runs
  from `/` with a throwaway HOME and removes it afterwards, so it writes nothing to the worktree or
  the harness home. It is abandoned after 60 seconds, and nothing it does can delay or fail the
  launch. A capture-mode standby is warmed when it is claimed, never before.

## 0.34.4

### Patch Changes

- c38952f: `mend attach`, the dashboard's `a`, and every command that attaches put the terminal in
  raw mode before they wait on the server. A slow server no longer leaves the terminal cooked,
  echoing every key locally under `attached · …`: the attach says `connecting to <id> · 12s`, Ctrl+]
  or Ctrl+C gives the terminal back, and after 30 seconds without an open terminal it says so and
  that the session keeps running. On connect the size goes up twice, one row short and then the real
  one, so Claude and other full-screen agents repaint at once instead of on the first key. When raw
  mode cannot be set, the attach says why.

  A long launch (a first launch building a workspace image for minutes) no longer ends in
  `cannot reach the Mend server`. `mend claude`, `mend codex`, `mend run`, `mend resume` and
  `mend rejoin` follow the session until its agent runs, showing the server's own words for what it
  is doing (`starting · building the workspace image`), whether the server answers the launch early
  or holds it, and whether that request times out or an edge cuts it. `cannot reach` is said only
  when no connection opened. `mend attach` on a session still starting follows it, then attaches.
  The dashboard keeps a launch whose request got no answer as a starting row.

- 448e0d3: `POST /sessions/:id/launch` answers within 30 seconds. A launch that takes longer keeps
  going in the background: the session reads `starting` and its line says where it is
  (`waiting · the previous session in this worktree is saving`,
  `building the workspace image (first launch after an update, ~8 min)`, `booting`). It then moves
  to `running` or settles `failed` with the reason. The VS Code extension follows the session line
  until the agent runs.
- 448e0d3: A session whose agent is running reads `running`, with its start time stamped. A client
  that gave up on a launch request (or a phone app sent to the background) no longer cuts the launch
  between the agent's start and its process row, and a session's `started_at` is no longer left
  empty.
- 448e0d3: A session started in a worktree whose previous session is still saving now waits for that
  save instead of failing with `worktree leased · … saving before it ends`. It reads
  `starting · waiting · the previous session in this worktree is saving`, then starts once the
  previous executor's end is confirmed. It is refused only after 30 minutes
  (`MEND_LAUNCH_LEASE_WAIT_SECONDS`), and a stop while it waits launches nothing.
- 448e0d3: Opening a session's terminal now gets an answer within 20 seconds. If the platform is
  slow to hand over the terminal, the attach is refused with
  `the platform did not attach the terminal within 20 s · the session keeps running · attach again`,
  before the CLI gives up on the connection.

## 0.34.3

### Patch Changes

- be11f31: A seal's checks no longer stall the Mend server. On alpha, a seal over a 1.57 GB capture
  (a pnpm `node_modules`) held the API's thread for over ten minutes, and every other request waited
  6–10 minutes. Mend now decodes each dir object once per check instead of once per member looked up
  through it, hashes and decompresses in slices that let other requests run between them, and runs
  one seal verification at a time. On a bucket that refuses overwrites (S3, R2, MinIO), a later seal
  also reuses the member digests and object proofs an earlier one took instead of reading those
  bytes again. On a bucket that does not (Garage), every seal reads everything again, as before.

## 0.34.2

### Patch Changes

- d2c2714: The packaged acceptance gives the degraded dotfiles session as long as the first one (20
  minutes): a session reads completed only once its final save is sealed, which on the bundle's
  Garage store waits about 10.5 minutes.

## 0.34.1

### Patch Changes

- 13c571c: The packaged acceptance waits for a stopped session's executor as long as a Garage-backed
  seal can take (about 10.5 minutes), instead of three minutes, so a release is no longer refused
  for keeping an executor until its work is sealed.

## 0.34.0

### Minor Changes

- 9cbcfe3: Mend reads and registers captures whose directories travel in dir packs (sealantd's
  capture manifest format 2): a pnpm `node_modules` that was about 20,000 uploads, one per
  directory, is now a few packs to upload and a few to restore. `plan.get` tells executors they may
  write it (`manifest_format: 2`); `MEND_CAPTURE_MANIFEST_FORMAT=1` tells them to go back to one
  object per directory. Captures already written one object per directory keep restoring, and so
  does a capture that holds one section of each. Register checks, prices and records dir packs like
  any pack; retention keeps them; the dependency cache promotes them.

  Retention also stops removing the directories below a live capture's older-format section once its
  epoch is fenced. It kept only that section's root, so when a head moved to a new executor and
  carried its bulk section along, the bulk tree's directories were swept once the head had stood for
  the 30-minute grace.

- 85dc7e8: A session that moves between executors of different platforms, such as arm64 and amd64,
  keeps each platform's dependency tree. sealantd now carries the bulk sections built on other
  platforms in the capture manifest (`sections.other_bulk`). `plan.get` answers each executor the
  tree built for its own platform, from `bulk` or `other_bulk`, and `"pending"` when there is none,
  so no executor restores a tree built for another platform. Register checks each carried section.
  It does not ask the bucket again about a section the parent capture already holds. Retention keeps
  every object a carried section names, under fenced epochs as well. The engine skips the install
  command when the head carries a tree for the executor's platform. The dependency cache never
  serves a record under the wrong platform. Manifests without `other_bulk` read and register exactly
  as before.
- ee1236e: A device token minted by hand. Settings → Devices gains "Mint a token by hand": name the
  device and Mend mints the same token a pairing claim would, shown once beside the configured
  origins, for a device that cannot scan a code: an App Review tester, a headless box. It lists and
  revokes like any paired device. `POST /api/me/devices` carries it.
- fb47287: Landing says why it did not land, and a request to land lands. Every turn automatic
  landing decides records a reason and logs it; beside a question, `autopr=false`, landing off and
  someone else's turn, a turn now reads `not landed · the change is empty`,
  `not landed · nothing new since the last landing` or `not landed · the change was not captured`
  (migration 0073). Before it reads the change for a landing, Mend asks the executor to flush its
  captures, up to three times: a stale head is neither landed nor called empty. Follow-ups are read
  before the change, and a request can read as `land` ("land it", "open a PR"), which lands the
  owner's change even when the turn changed nothing, and in a Slack thread even with automatic
  landing off. Inside a workspace, `mend land` lands the session's change as its owner and prints
  what was pushed and what GitHub said, or why not; the opening prompt tells the agent to run it
  when asked to publish, and never to push itself.
- da47b7e: A conversation session (started from Slack, or from the web or phone composer) no longer
  keeps its agent and workspace up until the platform's cap ends it. Mend stops an agent that has
  sat idle for `MEND_PROTOCOL_IDLE_STOP_MINUTES` (default 15; 0 turns the stop off): no turn in
  flight, no question or approval waiting, no live Service and no open shell. The stop is the Stop
  button's, so review prep runs, and the session reads
  `idle · stopped after 15 min · reply to resume`, with an `idle-stop` in its control log. The Slack
  thread's status message says the same and its reaction becomes 💤. The next message, a Slack reply
  or Resume, continues the same conversation. Migration 0072 adds the claim that stops each session
  once across workers.
- 5f18699: A stop no longer loses work an executor has not shipped. In capture mode every stop Mend
  asks for (the Stop button, `mend stop`, the idle stop, a relaunch, a replacement ahead of the
  platform's cap) drains first: Mend flushes, reads what is left and repeats until nothing is
  pending, then terminates the workspace, and releases the worktree lease only once the platform
  reports the workspace gone. While it drains the session reads `saving · 3 left` on the web, in
  `mend status`, on the phone and in its Slack thread. A drain that moves nothing for
  `MEND_CAPTURE_DRAIN_STALL_SECONDS` (default 600) reads `not saved · 3 pending · workspace kept`,
  tells the owner's phone once, and keeps the workspace; only the owner's **Discard unsaved and
  stop** (audited) ends it. The idle stop waits while captures are still shipping.
  `MEND_EXECUTOR_MAX_SECONDS` states the platform's cap, and a planned drain starts ahead of it,
  counted from the executor's own start. An executor the platform does not answer for is no longer
  taken for dead, and a session removed while its workspace is up is removed once the workspace has
  gone. Migration 0075 adds the capture columns to sessions.

### Patch Changes

- 645229d: A sealing register reads each pack at most once. On a bucket that does not refuse
  overwrites (Garage), one register of a large repository had read every pack again for each
  hardlinked file it checked: about 40 GB of reads for 0.78 GB of packs, taking 4.5 minutes. A
  register now answers within 40 seconds. If the seal checks take longer, the capture registers, the
  answer says the seal is withheld while verifying, and the seal is recorded once the checks pass. A
  retried register joins the one already running instead of starting a second.

  Upload URLs now last as long as their uploads need: at least 5.5 minutes, at most 15. On Garage a
  Stop's seal is withheld for about 10.5 minutes instead of 20.

  A capture step that runs past its bound (sealantd's `overdue`) shows on the session as
  `capture step overdue · <step> · running … · bound …`, and such a session never reads idle or
  saved. Migration 0093 adds the columns. Core does not forward the field yet.

  Sessions on SHA-256 projects start: capture 0 names the object format. A launch interrupted by a
  lost create answer now settles `stopped` once its executor ended, instead of staying `starting`. A
  withheld seal reads `final seal not confirmed`, not `not registered`. A session-channel request
  whose token lookup fails gets a 503 instead of stopping the Mend process.

- 8c721d7: A hot-pool standby in capture mode no longer runs anything before a session claims it.
  Mend used to run its helper install and workspace note in every standby right after it booted,
  which told the executor it held a session's work. A standby whose replan then failed wedged for
  about eleven minutes and ended `failed` with a discard needed, and shrinking the pool never
  released it. The setup commands, the helper and the note now run at claim, after the replan.

  After a `docker stop` outside Mend that saved, the session now settles
  `stopped outside Mend · saved at … · capture <n>`. Before, Core reported the executor `failed`
  with its container removed, and Mend read that as kept, so the session stayed `stopping`. An
  executor Core retains for recovery still reads as kept.

- bfa8d08: A seal now stands only while no upload URL of any epoch its objects live under could
  replace one, including packs it carries from an earlier epoch. Migration 0092 records those epochs
  on the seal. Once a seal is recorded, no epoch gets a URL for an object it names. A request for
  upload URLs that waited past its epoch's end records nothing and mints nothing.

  Saving what an executor already holds is never refused for the byte quota. That covers a draining,
  kept or recovering executor's uploads and registers, and every `final` capture's register. The
  byte ledger is now per executor launch, so a new executor starts with its own budget.

  A drain's FINAL answer reads saved only when the executor's recorded evidence does. That is the
  same decision seals and executor ends use. A delayed `complete` no longer logs `saved` or stops an
  executor whose evidence still holds an unsaved answer made after it, or one that cannot be ordered
  against it.

  Mend reads sealantd round 10's stores: the `wide_times` manifest feature (modification times
  before 1677 or after 2262, kept exactly and handed only to executors that read them), linked
  worktree admin under `.git/worktrees/`, and the extra git pack of nested-repository objects.

- a2d5b77: A final flush that Core's deadline or sealantd's own shutdown started is no longer
  refused for the byte or call quota. sealantd marks such requests `"flush":"final"`, and Mend
  exempts them whether or not it is draining the session, logging the bytes it admits over the
  quota.

  Mend refuses to adopt SHA-256 repositories ("Mend doesn't support SHA-256 repositories yet.") and
  removes the clone. A SHA-256 project adopted earlier is refused the same way when a session starts
  on it.

  Status lines no longer call a registered capture saved:
  `executor not answering · last capture 10 at 07:33:53 UTC · not confirmed` replaces
  `last saved capture 10 …`. A session whose executor the platform keeps for recovery reads
  `stopping · retained` instead of `running`, and a resumed session no longer shows the previous
  executor's `stopped outside Mend · saved at …` line.

  A launch that claimed a standby whose re-plan failed, and which held nothing, goes on with a cold
  executor at once (with sealantd's matching fix) instead of failing after about 12 minutes.

  The docs site has a new Known issues page: the seal wait on Garage, SHA-256 repositories, how
  build output carried from another platform is checked, and what a machine failure can lose.

- 9e0f933: A final seal is no longer refused because the store failed a read while Mend checked it.
  A 503 or a timeout from the bucket, or a database error while recording the seal, now answers
  `seal: withheld` with the reason `unavailable`. Mend drops that check, and the executor's next
  register checks the capture again and records the seal. Before, the refusal was cached as
  `unrestorable`, or the seal read `verifying` forever, until Mend restarted. Only bytes that are
  missing or read back wrong refuse a seal.

  A session resumed into a workspace kept by a Service no longer reads
  `running · executor not answering · …` once that executor has answered and started the new
  process. `executor lost · …` stays until a replacement picks the session up.

- 56794c2: A git step the Mend host could not finish no longer marks a sound capture `failed`.
  Before, one `git index-pack` killed by the OOM killer, a full disk while a pack was staged, or a
  large repository whose object walk printed past the 64 MiB buffer recorded the capture `failed`
  for good. Every later plan then restored an older git section under the newest capture, which
  dropped the last turns' commits and left a repository `git fsck` refused, and the final seal was
  refused on every ask. Now only git rejecting a pack's bytes, or a missing object, records
  `failed`. Anything else leaves the capture unverified, and it is checked again on the next
  register, seal re-ask or plan. The object walk no longer buffers git's output.

  A plan never mixes an older git section with a newer capture. If Mend cannot verify the head right
  now, the executor waits and asks again, and the session reads
  `launch waiting · capture <n>'s git section could not be verified on the Mend host · asked again`.
  If git rejects the head's content, the newest capture that verifies is restored whole, and the
  session reads `restored capture <m> · capture <n>'s git section failed verification`. Migration
  0094 resets every capture recorded `failed` to unverified, once, so it is verified again.

- 8c721d7: A recovery boot or an executor's own restart no longer waits on Mend verifying a capture
  it never restores. Before, a host fault on the Mend server (a full disk, a killed git) left a
  crashed executor's recovery unable to ship its staged captures until the fault cleared. Only a
  plan that lays the head down (a fresh launch, a resume or a claimed standby) checks it now.

  If git rejects the head's content, the launch is refused and the session reads
  `launch blocked · capture <n>'s git section failed verification · discard or contact the operator`.
  Mend no longer plans an older capture in its place, which the executor could not restore. A commit
  whose parent is missing now counts as a content rejection, and a check that keeps failing with the
  same unexplained git words is recorded `failed` after five tries instead of waiting forever.

  The `launch waiting · …` and `launch blocked · …` words are added beside the session's summary
  instead of replacing it, so `executor lost · …` is kept until the replacement answers. Words from
  a launch the session has moved on from are ignored.

- 592ab7c: A cold resume no longer changes the saved harness directories' modes and times while it
  moves the new executor's credentials into place. Before, a restored `~/.claude` saved at 0750 came
  back 0700. The move now copies only the entries the restored directory is missing. A session whose
  lost launch Mend recovers reads `stopping · … · stop requested · end not observed yet` until the
  platform reports its executor gone. Before, it said the executor had ended as soon as the stop was
  asked. Mend no longer deletes a skill directory the library replaces or drops. It moves the
  directory to `/workspace/harness-home/.mend/skills-kept/`, even when the directory is exactly as
  Mend wrote it.
- 97d92db: Every executor is one launch: the key its create is asked under names it (migration
  0083). Its session channel token is issued for that launch alone, `plan.get` names it as the
  executor, the store records a completed final flush only when the seal names it, and a stop
  attests the seal only with that launch's own runtime. A new launch never rotates another's token.
  A claimed standby is the session's executor before it is re-planned: when the replan answer is
  lost it drains like any executor, a kept standby refuses the launch, and a cold executor starts
  only once the standby's end is confirmed, under a fresh epoch.

  A create whose answer was lost holds every relaunch, the owning session's too, until its key is
  reconciled: an executor it made drains before anything new starts; nothing on record frees the
  worktree only once Core cancels the key (`cancelCreate`), and on SDK 0.37.2 the next launch asks
  the same create again under the same key.

  A key retention condemned is never registered again (`missing-objects` naming it); sealantd
  uploads the content under a new key generation, and Mend reads both key forms. A completion seal
  is recorded only over a git section Mend verified and worktree metadata that names only what the
  worktree tree holds; metadata naming a missing file is refused. A flush answer that does not
  report snapshot health holds a landing (`snapshot health not reported`), and a suspend flush logs
  `completed` only when the head caught up. A dir entry's nanosecond mtime is read and written back
  exactly.

  A capture whose git section names its trees (`worktree_tree`, `index_tree`, `raw_tree`: the
  `git_trees` feature) is read from `worktree_tree`, verified over all three trees, and planned only
  for an executor that reads the feature; every ref in it is the user's, `refs/sealant/capture/*`
  included. A final flush that answers `changed` (the disk changed after it) is not saved: the drain
  asks again, and never ends an executor on a completed answer it did not ask for in that round.

  An executor that ended on its runtime and that the platform keeps for recovery (`failed` in
  capture mode) is no longer read as dead: its lease and its channel token stay, the session reads
  `not saved · executor kept for recovery`, and only an end the platform confirms releases them. A
  `docker stop` that runs the executor's own final flush reads `stopping · saving`. A runtime that
  is not ready is kept on the kept backoff instead of being flushed every few seconds. The upload
  URL quota is per executor, free for keys already handed out, and never applied while a drain
  saves.

- fcd6e0a: Mend orders capture evidence by the executor's own stamp (`origin`: launch, boot, boot
  generation, observation), never by wall clocks (migration 0087). A seal stands for a lost final
  flush answer only when every unsaved answer the executor gave comes strictly before it; an answer
  nothing orders against it keeps the workspace. Every answer moves a per-executor evidence version.
  An answer still in flight, or one that failed to persist, leaves the executor's evidence unknown.
  A completion attestation, and a `stopped outside Mend · saved` end, commit only on the version
  they read. A stop's attestation carries the seal's stamp.

  Stored capture objects are write-once. Presigned PUTs sign `If-None-Match: *`, and `upload.urls`
  answers a key the bucket already holds as `present` after checking its bytes against its name.
  Cached checks of a key's bytes are bound to the store, and are trusted only once no upload URL can
  replace the object. The directory store publishes objects read-only. Garage v2.4.1 replaces bytes
  despite the header (measured). MinIO refuses with 412.

  A final seal also needs every tracked `hardlinks` group to be one blob of the tree the restore
  checks out, and every `shared` link to name a file its class carries with the tracked file's
  bytes.

- 73f049e: An executor's capture evidence is fenced in the database (migration 0088). A row is
  written before Mend asks the executor anything and deleted in the one transaction that publishes
  the answer: the session's reading, its saved or unsaved word, and the executor's evidence. An
  answer that arrived and could not be published keeps the executor's evidence unknown across
  restarts and engine processes, so an older seal no longer reads saved after a Mend restart. The
  session's queue reading keeps the executor's stamp, so a seal that covers it stands. Evidence that
  nothing orders against a save, or an answer not yet published, reads `completion unknown`, never
  `changes after that were not saved`.

  `upload.urls` answers `present` only to an executor whose `plan.get` listed it in
  `upload_answers`. An older daemon gets a write-once URL for a stored key whose bytes were
  verified, as before.

  On a bucket that ignores `If-None-Match` (Garage), a seal no longer stands while an upload URL of
  its epoch could still replace what it names (migration 0089 records each URL's expiry before it is
  handed out). Once none can, every object the seal names is read back first, and one that reads
  back as other bytes voids the seal. On such a bucket a seal stands up to twenty minutes after the
  last upload URL of its epoch.

  Register checks the worktree metadata against the tree the restore checks out (the raw tree when
  there is one) and the classes restored over it. A final seal also needs every inode the metadata
  links (hardlinks, shared, cross-class) to be promised one mode and one nanosecond mtime.

- 05497dc: `capture.register` now says whether the final seal it carried stands:
  `seal: {state: "recorded" | "withheld" | "refused", reason?}`. sealantd answers a final flush
  complete only on `recorded`. `plan.get` hands a head's `final_seal` on only while that seal
  stands. An upload URL handed out while a seal's objects are being read back leaves the seal
  withheld.

  Register checks worktree metadata against what the restore actually lays down: the workspace class
  over the raw tree, the bulk class where neither holds the path, and every ancestor of a named
  path. Every class entry a hardlink names promises its inode a mode and an mtime, so two different
  promises for one inode are never sealed.

  A SHA-256 repository's git section (`object_format: "sha256"`) is verified in a SHA-256
  repository. Object ids of another width are `unverified`, where before they read `verified`
  without a walk.

  A capture answer that arrives is kept as evidence even when the log line after it fails.

- 164dade: Mend now keeps every unsaved capture answer an executor gave, unless a later answer from
  the same boot or a later boot replaced it. A delayed old answer no longer erases a recovery boot's
  failure and makes an old seal read as saved again. A seal or a completed final flush counts as
  saved only when it came after every one of those answers. Migration 0090 adds the column that
  holds them.

  Issuing upload URLs and accepting a seal now wait on the same row (migration 0091), so a URL
  issued during a seal's verification is always seen. Once a seal is recorded, the stored objects it
  names never get an upload URL: `upload.urls` answers them `present`, or refuses them with
  `409 exists` if the executor does not read `present`.

  A tracked hardlink group, or a shared link's tracked file, has its bytes compared in the files the
  restore actually writes, including the workspace overlay. A group whose members differ only after
  the overlay is applied is not sealed.

  The git section's `ref_format` (sealantd's `ref_format` manifest feature, `reftable`) is decoded,
  handed only to executors that read it, and verified in a reftable repository. A ref backend Mend
  does not read is `unverified`, as is a section whose HEAD is `refs/heads/.invalid`, the
  placeholder in a reftable repository's `.git/HEAD` file.

  A discard logs the request before the stop, and logs `discarded` only after the platform confirms
  the end.

- 0b96ddc: Two retention passes that overlapped no longer delete a capture registered between them.
  A pass that condemned objects now holds a claim on them until it has deleted them and settled
  their tombstones (migration 0080); while any pass holds one, a register naming those objects is
  refused with `missing-objects`, and it registers once that pass is done and the executor has
  uploaded them again. A pass whose claim lapsed stops deleting and leaves the rest for the next
  pass.

  Mend's capture reader writes a file name or symlink text that is not UTF-8 as its bytes, as
  sealantd carries them in `raw_name` / `raw_target`, instead of the escaped name, and register
  refuses an entry whose raw bytes disagree with its name.

  Register validates the manifest as it is stored — a request carrying a different copy is refused —
  and refuses a capture whose worktree metadata document would not restore: an unread format, packs
  outside the workspace section, chunks that do not add up to its size and digest, or a document
  sealantd would reject.

  A capture whose manifest carries sealantd's `final_seal` (a completed final flush) records it on
  the chain for that executor and epoch (migration 0080), when it is complete and names the executor
  and epoch that registered it. It is what Mend reads as "saved".

  `plan.get` refuses a head holding `worktree_meta`, `symrefs`, `other_bulk`, raw names or a
  `final_seal` to an executor that does not list the feature in `manifest_features`, before it
  claims the lease (409 `manifest-features`), and answers the features Mend reads.

  `plan.get` names the executor a completed final flush must seal as. A ref name that is not UTF-8
  counts as a raw name, and the runner writes it into `packed-refs` and `HEAD` as its bytes.
  Register checks the metadata document's cross-class link groups, and a drain reads sealantd's
  `sealing` as "final seal not registered" and keeps asking.

- 323d9ac: Retention no longer deletes packs a capture registered during its pass still needs. A
  final capture that reused packs from a capture being thinned registered, and the pass then deleted
  those packs: the head could not be read. Register and retention now meet on a per-chain guard
  (migration 0076), so one of the two always sees the other; a capture naming objects retention is
  deleting is refused with `missing-objects`, and registers again once the executor has uploaded
  them again.

  Register refuses a capture Mend could not restore: a root no listed dir pack holds, a dir object
  that is not in the bucket, a chunk in no listed pack, a file whose chunks do not add up to its
  size, or a hardlink whose canonical member is missing (422 `unrestorable` or `missing-objects`).
  Sections carried unchanged from the parent are not walked again.

  Reading one file of a capture follows a hardlink member to its canonical member instead of
  returning an empty file, and fails when the bytes read are not the size the entry says. Transcript
  harvesting reads files this way.

  `plan.get` hands a head holding dir packs (format 2) only to an executor that says it reads them
  (`manifest_format` on the request), refusing any other with `manifest-format` before it claims the
  lease, and never tells an executor to write a format it did not say it reads. Rolling sealantd
  back is in ADR 0002 decision 30 and the server environment reference.

- 9b445f6: A resume no longer runs the dependency install when it cannot read the saved capture's
  manifest. Before, one failed read (a 503 from the bucket) counted as "no dependency tree for this
  platform", so `npm ci` ran over the restored `node_modules` and put a patched file back to the
  published bytes. Now Mend installs only when the manifest it read has no tree for the executor's
  platform, or the worktree has nothing saved yet. When the read fails, nothing is installed and the
  session says `dependency install skipped · capture <n> manifest unavailable`. Run the install
  yourself if the dependencies are missing.
- 90512b7: Two status lines now say what was saved. A launch that failed, and whose kept executor
  the platform ended after it sealed, reads `launch failed: … · saved at … · capture <n>`. A session
  Mend stopped because its executor ran a final flush on its own (a `docker stop`, a platform
  deadline) reads `stopped outside Mend · saved at … · capture <n>` once saved, as other sessions
  ended outside Mend do.
- 0a04c67: A resume keeps what you and the agent wrote in the harness's memory files. Mend's note in
  `~/.claude/CLAUDE.md` and `~/.codex/AGENTS.md` used to run from a `<!-- mend:mounts -->` line to
  the end of the file, and every launch cut the file there, so instructions added below the note
  were lost at the next resume. The note is now a block between two marker lines, and a launch
  replaces only that block. An old note becomes the block when it is exactly what Mend wrote; an
  edited one is left in place and the block is added after it. A file Mend cannot read is left
  alone. Three other launch writes no longer replace your files: Claude Code's `settings.json` and
  `~/.claude.json` are only merged into when they parse, Codex's trust table starts on its own line
  in `config.toml`, and a skill directory that differs from what Mend delivered is moved to
  `/workspace/harness-home/.mend/skills-kept/` instead of being deleted.
- 20bf55b: Mend runs Sealant 0.38.0 (sealantd 0.19.0): the bundle's Sealant API, worker and SSH
  gateway move to 0.38.0, and a capture flush now tells the platform whether it is a final flush, so
  a Stop's final save reaches the executor as a FINAL.
- c19da44: A session's executor is on its row from the moment the platform accepts it, before any
  setup command, relocation, install or harness runs in it. A launch that fails after that (a custom
  setup command that exits non-zero, a relocation, the harness PTY) drains the executor instead of
  stopping it outright, keeps holding removal and the worktree until its end is observed, and
  settles `failed` with the launch's own words. A lease that still names a session with no workspace
  on its row (a launch cut short around its create) holds removal and the worktree too, lapsed or
  not.

  A restart serves the channel of every session a worktree lease names, so an owner that stopped
  while a joined session still works keeps shipping. A relaunch whose opening prompt no process took
  after a restart launches again, or keeps the prompt and says `opening prompt not delivered · …`;
  the plan clears only once a turn with its correlation is accepted or the owner stops.

  Nothing reads `saved` from a capture's kind any more: only the executor's own `complete: true` for
  that executor and epoch, or the store's sealed record of it. An executor stopped outside Mend
  whose final capture registered without either reads
  `stopped outside Mend · last saved capture 21 at … · completion unknown`. A landing waits for a
  small snapshot that read everything: a failing small snap, an unreadable path or a small refusal
  hold it, however empty the queue; a failing bulk snap does not. An agent whose executor never
  answered reads `executor not answering · … · completion unknown`, never the harness's `completed`.
  The planned drain ahead of a platform's cap counts back from `workspace.runtimeDeadline()` once
  the SDK has it, and every drained stop tells Core the completion the store sealed.

  Every capture-mode executor create carries an idempotency key written on the session before the
  create is asked (migration 0082). A create whose answer was lost, in the launch or across a
  restart, is found by that key once the SDK can look (Core's next SDK): the executor goes on the
  session and drains, or, when none was made, the worktree is free again. The executor's runtime
  identity comes from the create's `launch.runtime`, else `workspace.runtime()`.

- 89d3c52: Capture mode: nothing an executor holds is let go on an empty queue alone.
  - Every drain (stop, idle stop, relaunch, replacement) asks for a final flush and counts only the
    executor's `complete: true` as saved. Until the SDK carries it, a drain keeps its workspace and
    reads `not saved · final flush not reported · workspace kept`; an incomplete flush names
    sealantd's reason. Nothing is started, joined or resumed in an executor sent a final flush.
  - The lead before a stated cap grows with what is pending at the executor's observed throughput.
  - A lapsed lease is not an end: another session is refused until the platform confirms the holder
    ended, and a release now clears the holder.
  - Worktree and project removal wait for drains, kept workspaces, unended executors and held
    leases; the session that owns an executor stays while another session works in it.
  - Every landing (Land panel, Slack, `mend land`, a completed turn) checkpoints only once the
    captures caught up; unknown is not caught up, and the landing reads exactly that capture.
  - A turn asked after the idle stop's claim is refused instead of queued against a stopped agent.
  - A relaunch interrupted by a restart finishes: drain, terminate, then the launch it was asked
    for, opening prompt included, exactly once (migration 0077).
  - The owner's stop during a replacement wins: the executor saves and ends, and no new one starts.
  - After a restart, a session still draining gets its executor channel back, so the drain can
    finish.
  - "Discard unsaved and stop" asks the platform for a stop that does not drain, and says so when
    the platform keeps the workspace.
  - An agent whose executor went away without Mend asking reads
    `failed · executor lost · last saved …`, never `completed`.
  - A launch that failed before any executor existed releases its worktree lease.

- 90512b7: Custom-image setup commands now run only on a worktree's first launch. Before, a resume
  ran them again over the restored worktree, so `npm ci` put a patched file in `node_modules` back
  to the published bytes before the shell opened. A launch that restores a saved capture (a resume,
  a recovery, a relaunch, a standby claimed onto saved work) runs none of them. It still installs
  the `mend` helper and git transport, and the session says
  `setup skipped · restored from capture <n>`. Run the install yourself after a resume if a lockfile
  changed. Put anything setup installs outside the worktree in Extra packages or the base image.
- 288727f: A resume leaves a skill directory alone when its files already match the library. Mend
  used to remove and rewrite it at every launch, so a script you made executable came back without
  its executable bit, and empty directories and hard links you added were lost. A skill Mend
  replaces or retires is deleted only when it is still exactly what Mend wrote, modes included;
  otherwise it is moved, unchanged, to `/workspace/harness-home/.mend/skills-kept/`. Mend's note and
  Claude Code settings writers no longer delete a file that happens to have their temporary file's
  name.

## 0.33.0

### Minor Changes

- baa5377: A default zsh profile for workspaces. When a session launches into a zsh workspace, Mend
  writes `~/.zshrc` and `~/.config/starship.toml` wherever your dotfiles left no file: history and
  completion settings, fzf and direnv hooks, the autosuggestions, syntax-highlighting and
  history-substring-search plugins, and a starship prompt. Mend never overwrites a file that exists,
  so your dotfiles always win. Every block checks for its tool first, so an image without one of the
  packages still starts the shell. A project turns it off under Setup → Dotfiles → Default shell
  profile.

  New installs default to zsh and add `starship`, `zsh-autosuggestions`, `zsh-syntax-highlighting`,
  `zsh-history-substring-search` and `direnv` to the default packages. A saved instance,
  organization or project environment is not changed. These package names need a Sealant release
  whose catalog has them.

- 13b1f67: Organizations have their own defaults. An organization's owners set its workspace
  environment and automation switches (background sessions, description and tour, fix suggestions,
  session naming, landing) in Settings; every project in the organization inherits them unless it
  overrides a value, and anything the organization leaves unset follows the instance. Members read
  the values that apply and where each came from. Changes are recorded in the organization's audit
  log.

  The instance's defaults stay the operator's, and Settings now shows their editors only to the
  operator instead of showing them to everyone and refusing the save.

### Patch Changes

- baa5377: Sealant 0.37.2: the package catalog gains `starship`, `zsh-autosuggestions`,
  `zsh-syntax-highlighting`, `zsh-history-substring-search`, `direnv` and `eza` on every managed OS
  family, which the default shell profile uses; and projects on the nix, Fedora and Ubuntu families
  launch again with packages such as `python` and `github-cli`, which Sealant 0.37.1 renamed to
  distro names and then refused. The image copies the released 0.37.2 Sealant API, worker and SSH
  gateway by digest, and `@sealant/sdk` and `@sealant/api-contracts` move to 0.37.2.
- 39bcdcd: Five web actions failed with "internal error": changing a project's visibility, turning
  shared control on or off, changing a member's role, uploading files to a folder, and choosing a
  project's folders. The web server passed plain objects where the API contract expects its request
  classes, which Effect refuses to encode. It now builds the request classes.

  The Slack link page confirmed nothing: its preview reached the API as a cookie-bearing POST
  without an Origin and was refused. The preview now travels as a mutation, which carries the page's
  Origin. Private Slack replies to a top-level mention (the link prompt, `settings` answers) were
  posted into a thread nobody had opened, where Slack shows them nowhere; they now appear in the
  channel.

## 0.32.1

### Patch Changes

- 0a6109c: Connecting a Slack app no longer refuses a valid app-level token with `invalid_auth`.
  Mend sent the `xapp-` token in the request body as well as the `Authorization` header, and Slack
  refuses an app-level token in a body. It now travels as a header only, the way the SDK's own
  Socket Mode client sends it. The app the token belongs to is read from `auth.test` for that token;
  the `app_id` on the socket URL is a hash, not the app id, and comparing it against the bot's app
  refused every pair of tokens.

## 0.32.0

### Minor Changes

- 01f6cb7: `mend doctor --bundle` collects what a maintainer asks for one output at a time into one
  tar.gz: this CLI and its environment, the doctor lines, the server's health, the local server's
  configuration (compose file, `.env` key names only), Docker's version, info, contexts, the Mend
  and workspace containers with their inspect facts, the local server's container logs, the running
  workspace containers' logs, every session with its processes, exit codes, argv and recorded
  terminal output, the connected accounts, and the versions and paths of claude, codex, gh, git and
  docker. Each part is collected on its own: one that fails leaves a `<name>.error.txt` in the
  bundle. One redactor runs over every file before it is written, the archive is mode 0600, and the
  command says so: it still contains logs and configuration, so read it before sharing.
  `--out <path>` and `--tail <n>` (lines per log and per record, default 500) are the options.

## 0.31.0

### Minor Changes

- 8f82bd3: Workspaces commit as you. "Git author" is a new account setting: a name and email in
  Settings, or `mend git-author "Name" you@example.com` (`--clear` goes back to the name and email
  you registered with, which is also what applies until you set one). Before the agent starts, every
  workspace receives it as system git config, co-located or captured, cold or a claimed standby. A
  `.gitconfig` from your dotfiles and a repository's own config still decide over it. Agents no
  longer have to make up an identity to commit.
- f57a064: Landing finds a pull request opened outside Mend and updates it instead of opening a
  second one. Mend looks with the owner's `gh` 45 s after the agent pushes a branch through the
  workspace transport, and again when the agent's turn ends while its workspace is up. "Check
  GitHub" in the Land panel, and `mend land <session> --check`, look on demand, even when nothing
  has landed yet. The lookup covers the worktree's branch, every branch the agent pushed, and any
  pull request that holds the agent's head commit. The next landing pushes that pull request's
  branch and updates it. A pull request from a fork is shown
  (`pull request #367 · merged · observed · opened outside Mend · from anna's fork`) and never
  updated, because Mend pushes to origin only. The lookup that finds the pull request to update no
  longer mistakes a fork's same-named branch for origin's.
- 77bd0d5: A stop ends the agent and leaves Services running, and a running Service keeps the
  workspace up. Every surface now says so: the web session page and project list, the desktop inbox
  and terminal header, and `mend sessions` and the dashboard read, for example,
  `agent stopped · 3 services keep the workspace up`. Stop services (`mend stop --services`, ⇧K on
  such a row in the dashboard, the button on the session page, and the desktop's stop services)
  stops all of them, and the workspace ends once nothing is live. Review prep now starts when the
  agent stops or exits, even while Services keep the workspace up.

### Patch Changes

- c980a4a: On captured workspaces (AWS MicroVM executors), a pasted image now reaches the agent:
  Mend writes it into the live workspace's harness home, at the same path the terminal pastes.
  Before, it landed on the Mend server, where no captured workspace could read it. A session with no
  live workspace now answers that it is not live instead of returning a path nothing can read. The
  owner's skills reach captured workspaces the same way, before the harness starts.
- 149b8ec: Mend caps its database connections: 6 for its queries (`MEND_DATABASE_POOL_MAX`), 3 for
  the job queue (`MEND_JOBS_POOL_MAX`) and 3 for sign-in sessions (`MEND_AUTH_DATABASE_POOL_MAX`),
  where each pool was previously uncapped at pg's default of 10. A refused connection from the job
  queue or the sign-in pool is logged and retried instead of exiting the API. The bundled image
  waits up to 240 s for Mend's first health answer before it restarts the bundle.
- f3f432c: Review passes no longer wait behind each other or run twice. Up to three tours, reads and
  suggestion passes run at once instead of one per kind. A request for a pass that is already queued
  or running for the change is absorbed: review prep, the review page and a landing share one key
  per change, which pg-boss's standard queues never enforced, and a tour whose diff has not changed
  since it was composed is not composed again. A pass reads "queued" from the moment it is
  requested, so the change page shows it waiting instead of "Composing…". Naming a session that
  settled without a first prompt stops there and leaves it unnamed, instead of retrying for an hour.
- f57a064: Sealant 0.37.1, with sealantd 0.18.2: dotfiles `manager: auto` picks stow only for a stow
  layout, so a home mirror keeps its dot entries; a restart keeps dotfiles; and a MicroVM boot
  failure reports sealantd's last output. The image copies the released 0.37.1 Sealant API, worker
  and SSH gateway by digest, and `@sealant/sdk` and `@sealant/api-contracts` move to 0.37.1.

## 0.30.0

### Minor Changes

- d91db01: `mend land <session>` publishes a session's change: Mend takes a checkpoint, commits what
  the agent left uncommitted, pushes the branch to origin (fast-forward only, never forced), and
  opens or updates its GitHub pull request. `--branch` names the branch on origin, `--no-pr` pushes
  only, and `--title` sets the pull request's title. It prints the landing and what Mend observed,
  in the remote's own words when a push is refused, and exits 1 then. Only the change's owner lands,
  and the session's branch is never moved.

  `mend pull <session>`, run in a local clone of the project, fetches the change as `mend/<name>`
  from a git bundle, before landing and without origin. It leaves the working tree and the current
  branch alone, only fast-forwards an existing branch, and refuses a bundle over the server's limit
  with its size.

  `mend codex|claude|opencode` take `--land` and `--no-land`, which override the project's "Land
  when a turn completes" setting for one session.

- 1aa929c: Session Services work in capture-mode (MicroVM) sessions, where Mend is not beside the
  worktree. `mend.toml` recipes are read from the session's live workspace, so
  `mend service run <name>`, the web's recipe list, and the agent's own `mend service run <name>`
  find them there; a session with no live workspace says so instead of answering 500. The agent's
  Mend Services instructions are written into capture-mode workspaces too, and the in-workspace
  `mend service run` and `mend service add` take `--http`/`--https`, so a Service the agent starts
  gets a browser URL.

  `mend attach`, `mend codex|claude|opencode`, and `mend rejoin`, attached to a session on a server
  that is not this machine, tunnel that session's live Services declared `--http` or `--https` to
  this machine's loopback: on the Service's own port when it is free, else on a free one, one line
  each (`web → http://localhost:5173`). A Service that stops closes its tunnel, detaching closes
  them all, and the Services keep running. The dashboard does the same for the selected session and
  shows where each opens in the session pane. `--no-tunnel` opts out; `mend service connect` is
  unchanged.

  The web's and the desktop's Services show `mend service connect <name>` in place of a dead Open
  link when a Service answers only on a remote Mend host's loopback.

- 5a08921: Mend in Slack (ADR 0006): an organization owner connects a Slack app made from Mend's
  manifest (Settings → Slack, Socket Mode, outbound only). `@mend <prompt>` in a thread starts a
  session for the linked person in the project the message, the thread or a default names, reports
  into the thread, and takes follow-ups there.

  Automatic landing (ADR 0007): a session started from Slack pushes its branch and opens or updates
  a pull request after a turn that asked for a change, never for a question. Projects can turn it on
  for their own sessions ("Land when a turn completes") or off for every session; `autopr=` in a
  Slack request overrides it.

### Patch Changes

- ff401b2: The server's clone of a dotfiles repository is bounded. It clones one branch at depth 1
  with no tags, never downloads a file larger than 4MB, is stopped past 64MB on disk or after 60
  seconds (git and every helper it started are killed), and the packed archive is capped at 4MB as
  it streams. Each refusal names the bound it hit, and a file over the per-file bound is named by
  its path. Under the tenant source policy the pinned ssh command keeps `BatchMode=yes`, so a
  dotfiles clone over ssh fails with ssh's own message instead of trying to prompt.
- 79045d4: The dotfiles repository's manager can be chosen. Settings → Dotfiles offers `auto`,
  `copy`, `stow` and `chezmoi`, each with a line saying what it does, and saving sends the choice;
  before, the page always kept `auto`. From the terminal,
  `mend dotfiles repo <url> [--ref <r>] [--subdirectory <d>] [--manager <m>] [--no-bootstrap]` sets
  the repository (the server tries the clone before it saves, as the web save does) and
  `mend dotfiles repo --clear` removes it. `mend dotfiles` now names the manager on the repository
  line, for example `(default branch · dots/ · manager copy · install.sh on)`.
- 74e0974: Adding files to a dotfiles snapshot (a merge, as the web's add-a-file does) now counts
  the files the snapshot already holds against the 4MB cap. Before, only the files being added were
  counted, so repeated additions could grow a snapshot past what one launch can carry. A merge that
  would pass the cap is refused with "snapshot exceeds the 4MB cap with the files it already holds",
  and the snapshot stays as it was.
- d445355: The server's clone of a dotfiles repository, at launch and when it is saved, now runs as
  the account whose dotfiles they are, never with the server's own Git and SSH setup. An SSH URL
  signs with that account's Git access: its Mend key, or its connected signer when its Git access is
  the bridge. An HTTPS URL clones without a credential, so only a public repository clones that way;
  a refused HTTPS clone says so and points to the SSH URL. These clones read none of the server's
  credential helpers, `.netrc`, SSH agent, SSH config or key files. On a single-tenant install
  (`MEND_TENANCY=single`) the operator's own dotfiles still clone with the server's setup, as
  before.
- 3e001fb: Saving a dotfiles repository now runs the launch's own clone and archive once, with the
  same limits and the same Git environment. A repository the server cannot clone, a branch or
  subdirectory it does not have, or a tree over the limits is not saved, and the save shows the
  reason. At launch, a dotfiles source that fails (the repository clone or the synced snapshot) no
  longer fails the session: the workspace starts without that source, the other source still
  applies, and the session records what was left out. The session page shows it, for example
  `dotfiles · repo not applied · <reason>`. Standby workspaces behave the same way. The server's
  clone of a dotfiles repository runs quietly, so a failure reason no longer includes the server's
  temporary directory. The save's clone holds one of the account's launch slots, so saves cannot
  start more clones than the `accountLaunchesInFlight` budget allows; past it the save is refused
  with `BudgetExceeded`. The session page says the dotfiles it lists were `sent at launch`, since
  Mend observes what it shipped, not what the workspace applied.
- 74e0974: A standby workspace is no longer handed to a session after its owner changes the dotfiles
  repository's branch, subdirectory, manager or `install.sh` setting. Before, only the URL and
  branch were compared, so a session could start with the manager the standby was warmed with; now
  any saved change sends the next session cold and the next reconcile warms a standby with the new
  setting. Every standby warmed before this release is replaced once after upgrading.

  `mend dotfiles sync <paths...>` refuses a path outside your home directory before it reads the
  file. Before, `mend dotfiles sync ../file` read the file and uploaded it, and only the server
  refused it. An absolute path under your home directory (what a shell makes of `~/.zshrc`) is now
  taken as its home-relative path.

- ed945d0: Saving a dotfiles repository whose URL carries a token or password is refused: Mend
  stores the URL and shows it on your sessions.

## 0.29.2

### Patch Changes

- 4ee3784: Runs on Sealant 0.37.0 (sealant-sh/sealant#278, #279). Sealant now owns a catalog of
  workspace packages: every id in Mend's default workspace list installs on fedora, arch, ubuntu and
  nix, on x86_64 and ARM64, from the family's repositories or from a pinned, checksum-verified
  release where the family has no package (`mise`, `lazygit`, `uv`). Until now the default list only
  built on Arch x86_64, so a new project on a Lambda MicroVM deployment failed at its first build. A
  package id Sealant does not know is refused when the session's workspace is created, naming it,
  rather than minutes later as a failed build. An Arch image build also fails at the package step
  now when pacman cannot install something, instead of two steps later on a missing `npm`.
  `@sealant/sdk` and `@sealant/api-contracts` move to 0.37.0, and the bundled server image pins the
  0.37.0 API, worker and ssh-gateway digests.

## 0.29.1

### Patch Changes

- f084783: Runs on Sealant 0.36.1 (sealant-sh/sealant#276). Workspace-scoped Docker inside a Lambda
  MicroVM session works on every managed OS family now, and three faults in the families' recipes
  are fixed on every runtime: an Arch project could not be built on ARM64 at all (Docker Hub's
  `archlinux` is x86_64 only; Sealant now builds Arch from Arch Linux ARM's signed rootfs), no
  native harness binary started on the nix family (its image had no FHS dynamic loader path), and a
  recent npm skipped opencode's install script. `@sealant/sdk` and `@sealant/api-contracts` move to
  0.36.1, and the bundled server image pins the 0.36.1 API, worker and ssh-gateway digests.

## 0.29.0

### Minor Changes

- `mend doctor` reports Mend's Claude grant, and `mend connect claude` notices a dead one. Claude
  reports `loggedIn` from what it stored, so a grant whose refresh token is gone or past its own
  28-day expiry still reads healthy; connecting now detects that and logs in again once. Doctor adds
  a `grant` line while Mend keeps a grant of its own: when it expires, that it is signed out, or
  that it cannot be read, each with `mend connect claude` beside it. Nothing is printed for someone
  who connected with `--use-my-login`, because there is no grant of Mend's own to report.
- `mend connect claude` gets Mend a Claude login of its own. Claude rotates its refresh token, so
  two copies of one login fight and whichever refreshes second is signed out; Mend refreshes on a
  schedule, which made your laptop the loser. It now logs in once against a directory Mend keeps
  (`$XDG_CONFIG_HOME/mend/claude-grant`, 0700), checks that Claude really read that directory,
  refuses a grant that is the one this machine already holds, and reports whether your own login
  survived. `--use-my-login` connects the shared login deliberately, and says what it costs.
- The session harness home stops handing out its credential. The mode keeper re-opens read bits
  every 15 seconds so the store-side reader can see harness state, and it was doing that to the
  provider credential the platform injects as well — leaving a refresh token good for weeks
  world-readable on the store. Credentials are now exempt, on the first pass and in the loop.
  Nothing store-side reads them: no harness lists a credential among the paths the harvest collects.
- `mend connect claude` sends the Claude grant alone. The credential document Claude Code writes
  holds `mcpOAuth` beside `claudeAiOauth` — refresh tokens for whichever MCP servers that machine
  authorized — and the whole file used to travel to the platform and into every workspace. Only the
  `claudeAiOauth` section leaves the machine now, the CLI says what it held back, and Mend's API
  narrows the same way so a hand-rolled client cannot widen it
  (`docs/adr/0005-claude-credentials-and-a-grant-of-mends-own.md`).
- f51da1f: Add budgets: what one client address, one account and one organization may ask of an
  instance. A request body is refused before it is decoded (1 MiB; 24 MiB on the routes that take a
  file), a WebSocket frame over 1 MiB closes its socket, requests are counted per minute per address
  and per credential with a tighter window for sign-in attempts, and an account holds a bounded
  number of unsettled sessions, launches starting at once, event streams, terminals, tunnels and key
  bridges. A refusal is `429` (or `413`) with the budget's name, and never stops a running session
  or closes an open connection. Every limit is a `MEND_BUDGET_*` variable, `0` turns one off, and
  `docs/operations/budgets.md` lists them. `sessions.create` and `sessions.launch` gain the
  `BudgetExceeded` error.
- b02b45e: Folders and reference repositories reach captured workspaces, and the multi mode gate
  passes. A captured workspace binds no host path, so each folder a project selected now travels
  with the session plan as a gzipped archive — a folder as `tar` of its contents, a reference as
  `git archive HEAD`, the tree an agent reads without the history behind it. sealantd 0.16.0 lays
  each one down beside the worktree, at `/workspace/home/<name>` and `/workspace/ref/<name>`, the
  same paths a co-located install bind-mounts.

  An archive is keyed by its own sha256 under the session's epoch prefix, so a re-plan of unchanged
  content writes nothing, the executor only ever holds URLs under its own prefix, and capture
  retention sweeps the archives with the fenced epoch. A source is a copy: writes inside a session
  stay in that session, because the archives land outside every capture root. A folder that cannot
  be archived is left out with a warning rather than costing the session its start, and one archive
  is capped at 64 MiB — the ceiling the daemon enforces too.

  Both gate items that waited on the platform are in: sealantd declares the length of every upload
  it asks a URL for, and lays down the plan's sources. With the source policy, upload length
  binding, loopback service ports and an operator present, `MEND_TENANCY=multi` no longer refuses to
  start. It requires sealantd 0.16.0 or newer, which the gate's detail names, and which the operator
  pins.

- 8007722: The CLI speaks organizations: `mend members` lists who belongs, `mend invite` prints a
  one-time link (owners), `mend folder list|create|push|rm` manages organization folders,
  `mend session share <id> on|off` turns shared control on or off, and `mend adopt` takes
  `--private` (the default) or `--shared`. The phone app hides steering actions from someone who
  cannot steer a session and stops retrying a terminal whose access was revoked. Projects adopted
  without a stated visibility, from any client, are private.
- 1224d70: Add an error boundary and a browser header policy. Error messages that leave the API are
  scrubbed of what arrived from below (server paths, internal hostnames, credentials and queries in
  URLs, tokens) while Mend's own words pass through; a defect answers `InternalError` with a
  reference id and its detail goes to the server log under that id. `MEND_ERROR_DETAIL=verbose`
  turns the scrubbing off for debugging a private instance. The web tier now sets a
  Content-Security-Policy (this origin only, no framing), `nosniff`, a referrer policy
  (`no-referrer` on pages whose URL carries a credential), a permissions policy, same-origin opener
  and resource policies, and HSTS when the origin is https. The terminal embed keeps working: the
  phone loads it as a top-level document.
- aedabb8: Add `MEND_EXPOSURE` (`loopback`, `private` (the default), `public`) and the public
  exposure gate. How an instance is reached is the operator's statement, since a server cannot
  observe what is published in front of it; Mend reports what it observes beside it.
  `MEND_EXPOSURE=public` refuses to start while an item Mend can observe is open: https browser
  origins, `Secure` session cookies, trusted proxies set and not wildcarded, every multi mode gate
  item (an operator account included), every budget, URL bearers refused, error redaction on, and a
  session channel that is https or declared private (`MEND_EXECUTOR_NETWORK=private`). Items no
  build can observe (Sealant and the database not reachable from outside, the edge's certificate, an
  independent reassessment recorded with `MEND_EXPOSURE_REASSESSED=<version>`) are reported as open
  or declared and never block a start; the first two close only when the operator, having checked
  from outside, names them in `MEND_EXPOSURE_DECLARED`. What the build contains and the API cannot
  see in effect (invitation-only registration, the web tier's header policy) is reported as carried,
  not observed. `mend operator exposure` prints the report; `/health`, which needs no sign-in,
  carries the declared exposure and how many items are open, never which. The gate reports what was
  observed; it never says an instance is fit to expose.

  Session cookies are now explicitly `HttpOnly` and `SameSite=Lax`, and `Secure` whenever `APP_URL`
  is https. The Helm chart (0.3.0) can render an Ingress to the web Service only, refused without
  TLS or with a browser origin that is not its host, and its NetworkPolicy admits the ingress
  controller's Pods by namespace and label. A Compose install run by hand gains an opt-in TLS edge,
  `deploy/docker/compose.edge.yaml` with a Caddyfile that keeps tickets and tokens out of its log;
  `mend server setup` installs do not apply it yet.

- c56e90d: Report how an instance is exposed, not whether a tailnet was found. The shell's machine
  block and `mend doctor` used to say `tailnet · reachable` or `tailnet · not detected`, inferred
  from an interface address in 100.64.0.0/10: a false alarm on a LAN or public install, and never a
  statement about who can reach the instance. They now say what the operator declared and what the
  server observed, for example `exposure · private · https · via proxy`, and `mend doctor` asks for
  https only when the instance is declared reachable beyond the machine. `GET /api/machine` gains
  `exposure` (declared mode, origin scheme, whether the request arrived through a trusted proxy, the
  kinds of address on the host without the addresses, open gate items); `tailnet` stays for older
  clients.
- 820eb92: Add organization folders: directories Mend keeps under the store, which owners create and
  fill and projects select to mount at `/workspace/home/<name>`, read-only unless chosen otherwise.
  They replace host mounts for everyone but the operator of a single-organization install. Uploads
  are capped at 1 MiB a file and 4 MiB a request, and paths never leave their folder. Project detail
  reports whether this deployment mounts them at all (`mountDelivery`).
- 311953b: Warm hot sessions for each person who recently ran a session in the project and can still
  see it, instead of as the first account, and drain a person's standbys once they lose access.
  Nothing runs as a stand-in account any more: a session with no owner cannot launch or be steered,
  the dependency install runs as whoever changed the install command (or the project's creator), and
  the retired queue's runs act as the operator.
- 4a53432: Owners can remove members, change roles, take over a project whose creator left, and read
  the organization's audit log. Removing a member deactivates the account, revokes its browser
  sessions, paired devices and phones, closes its open terminals, tunnels, key bridge and event
  streams on every server process, and stops its sessions through the normal flush and checkpoint.
  The static token now acts as the operator instead of the oldest account. Invitations, role and
  visibility changes, takeovers, folders and references are recorded in the audit log.
- 2540df0: The multi mode gate is computed. Each item answers from this build, this instance's
  configuration, or the platform work it waits on; `MEND_TENANCY=multi` refuses to start while any
  is open and names each with its fix. `/health` reports whether the gate passes and which items are
  open, and `mend operator gate` shows the details.
- adba99f: Recovery without email. Owners hand a member a one-time password reset link from
  Settings; the operator lists organizations, renames them, invites or grants an owner, and issues
  reset links from `mend operator`. A reset link works once for a day, and setting a password with
  it signs the account out everywhere. Every operator act is recorded in the affected organization's
  audit log.
- 3843b11: Add organizations. Upgrading creates one organization that every existing account joins;
  the oldest account becomes its owner and the instance operator, and every existing project stays
  visible to everyone as a shared project. New projects are shared unless adopted as private, and
  project names are unique within an organization. Registration now closes after the first account:
  owners mint single-use invitation links instead, and an account that could not join an
  organization is deactivated. `MEND_TENANCY` defaults to `single`; `multi` is refused at start
  until the isolation work lands.
- a2cab8c: Give each account its own ssh-agent bridge, so a shared signer only ever signs for the
  account that shared it, and send session notifications only to the session owner's phones.
  Reference repositories belong to the organization: owners add, refresh and remove them with their
  own git access, and a project can select only its organization's references. Calls to the GitHub
  API use the host's `gh` login only for the operator of a single-organization install. Adding host
  mounts is refused in multi mode, and multi mode also refuses raw service listeners off loopback.
- 01ba33f: Enforce project visibility on every route. A project, session, worktree, change, process
  or Service the caller cannot see answers exactly like a missing one, and the check runs before any
  effect. Members see shared projects and their own private ones; project settings are for owners
  and the project's creator; removal is for owners, or the creator of a private project; only owners
  change visibility, and organization owners may stop any session they can see. Machine settings and
  the retired queue are the operator's, and adding host mounts needs the operator role. Live events
  are filtered to what each account can see, and one closing stream no longer silences the others.
- 0e5387b: Runs on Sealant 0.34.0, which bakes sealantd 0.17.0 (sealant-sh/sealantd#86): the
  workspace daemon dials the session channel and every presigned object URL over HTTPS with a
  verified certificate, and refuses to boot otherwise, unless the launch states that the network
  between executor and channel is private. Mend now sends that statement with every capture launch
  as `source.transport`, built from `MEND_EXECUTOR_NETWORK=private`, and hands the daemon the roots
  of a private CA from `MEND_SESSION_ENDPOINT_CA_FILE` (the channel) and `MEND_BLOB_STORE_CA_FILE`
  (the bucket). The packaged bundle states `private` itself, since its Compose network never leaves
  the host. The Helm chart refuses to render a plain-http session channel without
  `exposure.executorNetwork: private` or `sessionChannel.tls.enabled`, and takes the channel's CA
  through `sessionChannel.tls.ca`.

  Upgrade note for the chart: set one of those two values before `helm upgrade`, and roll this Mend
  before or with Sealant 0.34; a Mend older than this release does not send the statement, and its
  workspaces would refuse to boot under the new daemon.

  `@sealant/sdk` and `@sealant/api-contracts` move to 0.34.0, and the bundled server image pins the
  0.34.0 API, worker and ssh-gateway digests.

- 188cd59: A session's owner can turn on shared control, letting anyone who can see the session
  steer it on the owner's credentials; the owner or an organization owner can turn it off. Session
  detail says what the viewer may do (steer, stop, change shared control). Interrupts, terminal
  attaches, shell opens, stops and shared control changes are recorded per session with who did
  them, and shared control changes also go to the audit log. While control is shared, notifications
  also reach whoever sent the latest turn. Removing a member turns off shared control on their
  sessions first.
- 55d0b02: Under `MEND_SOURCE_POLICY=tenant`, git dials exactly the address the source policy
  checked, over HTTPS and ssh, so a name cannot resolve somewhere else between the check and the
  connection. The dotfiles clone at each launch is now checked and pinned too.
- 4e78243: Mend checks where its own git goes. Adoption, reference repositories, dotfiles and
  project refreshes are refused for the cloud metadata service and, except for the operator, this
  machine; `MEND_SOURCE_POLICY=tenant` also refuses private and reserved networks and `git://`
  unless `MEND_SOURCE_ALLOWED_HOSTS` allows them. A workspace's git transport now signs only against
  its project's own remote; `MEND_GIT_TRANSPORT_BIND_ORIGIN=false` restores the old behavior for a
  machine one person uses.
- 14c6486: Add upgrade tickets, so no long-lived bearer rides a URL. A WebSocket opened by a browser
  or the CLI cannot set a header, and neither can a WebView loading a page, so the terminal, service
  tunnel and key bridge sockets and the phone's terminal embed carried the session or device token
  as `?token=`, where every proxy on the way could log it. `POST /api/upgrade-tickets` now mints a
  ticket that is single use, lives thirty seconds, and opens exactly one target with exactly the
  parameters it was minted for; the socket routes take it as `?ticket=`. The CLI (`mend attach`,
  `mend service connect`, `mend keys share`), the desktop app, the phone and the embed page all use
  tickets, and the embed page keeps a renewal ticket in memory so a dropped terminal reconnects for
  up to twelve hours. A ticket is bound to the sign-in or paired device that minted it: signing out
  or revoking the device ends every ticket it minted. `MEND_URL_BEARERS=refuse` answers `?token=`
  with 400; the default, `accept`, keeps clients older than this release working and logs each use.
  A client newer than its server falls back to `?token=` only when the mint answers 404 and
  `/health` does not report `upgradeTickets`.
- 341a001: Capture uploads can no longer store more than they declared. Presigned PUT and part URLs
  sign the declared size, so an S3-compatible bucket refuses any other length; a multipart upload
  must complete with exactly the parts its size implies, and an object whose stored size differs
  from its declaration is removed and refused with `size-mismatch` at complete or register.
  `MEND_CAPTURE_REQUIRE_SIZES=true` also refuses keys sent without a size (today's sealantd sends
  sizes only for multipart keys).
- fb73d6f: Settings shows your organization: members with roles, owners' invitation links, folders
  with their files and uploads, projects a departed member left behind, and the audit log. Owners
  change roles, remove members (the page says what removal does first), take over a departed
  member's project, and page back through the audit log. Invitation links open a join page that
  creates the account; a signed-in account is told which organization it already belongs to. A
  removed account's browser is signed out and told why.
- 289f409: The web app shows each person only the controls they may use. A session page names whose
  credentials it runs on, lets its owner turn shared control on or off (an organization owner can
  turn it off), and shows the record instead of the terminal to someone who cannot steer. Menus, the
  Services card and "Send review to session" follow the same rules. Adoption asks who may see the
  new project, owners change a project's visibility in its setup, managers pick the organization
  folders its sessions mount, and setup sections a viewer cannot change are replaced by a note
  saying who can.

### Patch Changes

- Runs on Sealant 0.36.0 (sealant-sh/sealant#267, #268, #270, #271, #273, #275), which bakes
  sealantd 0.18.1. A session on a Lambda MicroVM now boots the image built from its project's
  blueprint, so the project's OS, base image and packages apply there as they do on Docker and
  Kubernetes. AWS's managed image build runs the recipe, under a role that can read one prefix of
  the artifacts bucket, so no recipe step runs on the control plane and a MicroVM deployment needs
  no Docker. One recipe is one image, reused by every session with that recipe, and Sealant's
  retention deletes the ones nothing uses. Nothing changes for a Docker or Kubernetes install.
  `deploy/docker/compose.aws.yaml` and `deploy/aws/tofu` move with it: Sealant's four one-image
  MicroVM settings are retired (0.36.0 refuses to start while one is set) in favour of a build role,
  an artifacts prefix and an image name prefix; the worker's role gains the image actions on that
  name prefix; and the build role loses its write access and its registry access. The server image
  carries the in-VM agent's files beside Sealant's worker, which checks for them at start.
  `@sealant/sdk` and `@sealant/api-contracts` move to 0.36.0, and the bundled server image pins the
  0.36.0 API, worker and ssh-gateway digests.
- Runs on Sealant 0.35.1 (sealant-sh/sealant#263), which bakes sealantd 0.18.0
  (sealant-sh/sealantd#91, #93). That daemon sets the remotes `plan.get` names, so a captured
  session's repository has its `origin` and `git push` and `git fetch` work inside a session again;
  it also sends the reply to a graceful shutdown before it exits. `@sealant/sdk` and
  `@sealant/api-contracts` move to 0.35.1, and the bundled server image pins the 0.35.1 API, worker
  and ssh-gateway digests.
- Runs on Sealant 0.35.0 (sealant-sh/sealant#259, #260). The platform stores a Claude credentials
  file as its `claudeAiOauth` grant alone, dropping the `mcpOAuth` refresh tokens beside it at
  connect and at sync-back, and a connected account now reports how fresh its credential is:
  `accessExpiresAt`, `refreshExpiresAt`, `lastRefreshAt` and `lastRefreshOutcome`. `@sealant/sdk`
  and `@sealant/api-contracts` move to 0.35.0, and the bundled server image pins the 0.35.0 API,
  worker and ssh-gateway digests.
- Install the `mend` helper and the git transport inside captured workspaces. A captured workspace
  mounts nothing, so the two scripts never arrived while git was configured to use them: `git push`
  and `git fetch` over ssh, and `mend service` commands, failed inside every session on a server
  using the capture store (the default since 0.27.0). The scripts are now written into the workspace
  at provisioning and reach the server over the session endpoint. A workspace where they cannot be
  installed is logged, no longer passed over.
- A captured session's repository has its `origin`. sealantd builds that repository itself, so it
  had no remotes and `git push origin` failed with "'origin' does not appear to be a git
  repository". `plan.get` now names the project's origin for sealantd to set
  (sealant-sh/sealantd#91); a password embedded in an adopted URL is dropped first, so no credential
  enters a workspace. It takes effect with the Sealant release that bakes that daemon; an older one
  ignores the field.
- A workspace's git transport recognises the project's own remote when it names a user. Git hands
  its ssh command `git@host`, and the origin binding compared that whole destination with the
  origin's host, so every push and fetch to an ssh origin was refused as "bound to" another host.
  The user is now set aside the way ssh reads it, after the last `@`.
- 6b0eb97: Allow only a session's owner to steer it, including terminal and Service tunnel access.
  Legacy sessions without an owner continue to use the first account as their owner.
- 2c05944: Runs on Sealant 0.33.1, which bakes sealantd 0.16.0 (sealant-sh/sealant#249). That is the
  daemon release Mend's capture channel now expects: every PUT URL the executor mints is bound to
  the length the PUT sends, which is what `MEND_CAPTURE_REQUIRE_SIZES=true` refuses uploads without,
  and `plan.get`'s `sources` are laid down beside the worktree, which is how a project's folders and
  reference repositories reach a captured workspace.

  `@sealant/sdk` and `@sealant/api-contracts` move to 0.33.1, and the bundled server image pins the
  0.33.1 API, worker and ssh-gateway digests.

## 0.28.0

### Minor Changes

- 6a2c50e: Redesign the dashboard with stacked project, worktree, and session navigation beside a
  larger read-only conversation preview. Keep browsing separate from explicit attach, resume, and
  new-session actions, guard duplicate launches and destructive confirmations, and show launch and
  branch lookup failures.

  Use Ayu Mirage backgrounds and accents with brighter text and independent pane-title colors.
  Support narrow terminals, sanitize recorded output, and preserve readable Unicode wrapping in the
  preview.

### Patch Changes

- 4f00a9c: Adopt Sealant 0.33.0 in the public SDK, bundled service images and AWS deployment
  templates. Pin the AWS workspace-image recipe to the same release and retain the platform's
  runtime-specific Docker errors.

  AWS workspace Docker remains opt-in and requires a separate Docker-capable image with matching
  configuration on API and worker. Updating Mend does not install Docker into retained workspaces or
  change a running AWS deployment. The matching `sealantctl` packaging requirement still applies.

## 0.27.5

### Patch Changes

- 11083ed: Prevent coding-agent transcript data from being lost when a capture executor is replaced,
  and show when ended sessions without an observed transcript are omitted from a project's visible
  count.

## 0.27.4

### Patch Changes

- 5ece5a6: The capture store's byte quota is checked before bytes land, and is sized for captured
  dependency trees. `upload.urls` refuses a batch whose declared sizes would take the session past
  its quota with 413 `{reason: "byte-quota", limit, used, requested}` before any URL is minted; a
  key is priced once (reserved at its declared size, settled at the size the bucket reports when a
  register names it), so re-listed packs and retried batches cost nothing again. `capture.register`
  keeps the check as the backstop for keys uploaded without a size and answers 409 with the same
  body — a refusal of that capture, not a transport failure to retry. The floor rises from 512 MiB
  to 8 GiB per session (`MEND_CAPTURE_BYTE_QUOTA_FLOOR`; chart `captureStore.byteQuotaFloorBytes`),
  above which the 4× footprint rule still applies: on the cluster the first bulk capture of a
  Mend-size `node_modules` (775 MB, 134,103 files) was uploaded in full and then refused at
  register, and the executor retried it every 5 s.
- 1467699: The bundle pins Sealant platform 0.31.2 by digest and the SDK moves to 0.31.2; the
  workspace image carries sealantd 0.15.2. A capture-mode session's flush survives load: the
  daemon's orphan reaper was reaping the capture engine's own `git` children, so `capture.flush` was
  refused with `No child process` for 4% of flushes on a quiet machine and a third of them under an
  orphan storm — the failure that took down Mend's own v0.27.3 packaged acceptance on amd64. A
  capture the control plane refuses on the byte quota is now terminal: the shipper acks the 413 and
  stages over it, where it used to re-attempt the same register every five seconds for the life of
  the session. On Kubernetes a workspace pod's exit is observed from the runtime, so a dead executor
  is seen in seconds instead of reading `ready`, and `stop` on a pod that is already gone returns at
  once — the cluster proof spent most of its 122 s to declare an executor lost inside that wait.
  MicroVM launch material is published whole.

## 0.27.3

### Patch Changes

- 82bad9d: Capture mode, after the first cluster session on a Garage bucket:
  - The capture routes ask the bucket only about capture objects. `capture.register` refuses a
    manifest naming a key that is not `…/packs/<sha256>`, `…/trees/<sha256>` or
    `…/manifests/<sha256>` before any HEAD; `upload.urls` and `upload.complete` drop or refuse such
    keys; a plan presigns object keys alone. Every bucket failure inside a route now names the key.
  - Mend verifies a capture's git section itself (`index-pack --verify` plus
    `git rev-list --objects --missing=error` over the refs it names, on the runner) and records the
    outcome in `captures.git_fsck` — `checkpoint`, `turn`, `suspend` and `final` at register, `auto`
    at the first plan that would restore it. A capture whose pack omits a tree it names is accepted
    and marked `failed`; `plan.get` answers the same head with the git section of the newest capture
    that verifies (ADR-0002 16), and reads come from that capture, stamped.
  - The `upload.urls` request quota counts calls, not presigned URLs: 600 calls per session per
    rolling hour, at most 1,000 keys per call (the daemon batches 500). The old 2,000-URL quota
    refused the first bulk capture of any repository with more than a couple of thousand dir
    objects; bytes stay bounded at register (4× the project's footprint).
  - `review prep` logs a change git cannot read with git's command and stderr, the worktree and the
    chain head's verification state, instead of `Cause([Fail(GitError)])`; the passes are simply not
    queued.
  - `scripts/capture-e2e.sh` kills the executor with SIGKILL explicitly and `docs/KUBERNETES.md`
    states the distinction: a graceful `kubectl delete pod` is a planned stop (`final` capture,
    session `completed`); only a forced delete takes the `executor lost · lease expired` pickup
    path.

- 2c9df83: The bundle pins Sealant platform 0.31.1 by digest and the SDK moves to 0.31.1; the
  workspace image carries sealantd 0.15.1, the daemon with the fixes from the first capture-mode
  session on a cluster. Tracked files win over `.gitignore`: the materialiser keeps `.git/index`
  across its sweep, so a tracked file matching an ignore pattern (`tooling/typescript/core.json`
  under `core.*`) no longer vanishes from the next worktree tree. Stored tips are seeded from refs
  alone, so a pack after boot or replan carries every subtree the replacement executor needs instead
  of a negative it never received. Packs and staging survive a long ship: an unchanged snap discards
  only objects no queued capture still lists, a coalesced capture keeps the other class's dir
  objects, and the shipper mints upload URLs 500 keys per call, matching Mend's per-call quota.

## 0.27.2

### Patch Changes

- 4eee050: The packaged acceptance proves the recorded change from the capture store. Under captures
  the session's branch and worktree live on the executor's own disk and its commits reach Mend as
  captures in the bucket and Postgres, so the old
  `git --git-dir=<store>/repo.git rev-parse <branch>` inside the Mend container answered "unknown
  revision" and failed the v0.27.1 release run. The stage now reads the worktree's checkpoint chain
  and a Review slice whose base-to-checkpoint patch the git runner serves from packs, through the
  public API, and every lifecycle stage (setup rerun, restart, stop/start, upgrade) checks that
  chain and patch survive unchanged. The store volume and the executor's disk are never inspected.

## 0.27.1

### Patch Changes

- e1ebb78: The packaged-server acceptance catches up with captures everywhere (decision 8):
  `mend-garage` is the third external, ownership-labelled volume, the way `mend server setup` claims
  it — v0.27.0's release run refused the volume as unproven and leaked it at cleanup — and the
  session stage no longer looks for a workspace that mounts the store. A capture executor mounts
  nothing from `mend-store` (a store mount is now the failure), the session's change is observed
  from a registered capture (n ≥ 1), and the engine's `capture flush · completed · observed` report
  is required when the run ends. The CLI's setup, upgrade and start carry regression tests for the
  bucket's volume: a fresh install labels all three, an upgrade from a generation without Garage
  claims it under the unchanged identity, and a foreign `mend-garage` is refused with the same
  message as a foreign store or control volume. Capture mode's checkpoints have one writer per
  worktree: the engine serialises a worktree's checkpoints behind a per-worktree permit (the
  advisory lock is bypassed under captures), and the `checkpoints` insert is
  `ON CONFLICT DO NOTHING` — a taken ordinal answers with the row that stands when it records the
  same snapshot, else re-reads the chain and takes the next ordinal. Before this a user mark during
  the run-end checkpoint answered 500 (`checkpoints_worktree_ordinal_idx`, observed in v0.27.0's
  acceptance run).

## 0.27.0

### Minor Changes

- ebbe040: Sessions run on the capture store by default (`MEND_SESSION_STORE=captured`): a session's
  work product is a chain of captures in a bucket, and the executor that made it is disposable. The
  Docker bundle (`mend server setup`) ships Garage as that bucket, single-node on its own
  ownership-labelled volume `mend-garage`, laid out once at setup; an install from before the
  capture store is upgraded in place, and a worktree made before captures is backfilled from its
  files at first launch. Projects gain an install command and a per-project dependency cache, so a
  fresh executor restores `node_modules` and its kin instead of installing them again. The review
  header names the capture the bytes were observed at. The bundle pins Sealant platform 0.31.0 by
  digest, which carries the `capture` workspace source, the Compose-network attach for workspace
  containers, runtime-observed exits and `capture.flush`/`capture.replan`, with sealantd 0.15.0
  inside the workspace image.

## 0.26.0

### Minor Changes

- 8db9e9d: First contact is now a three-step setup instead of a bare sign-in form. The web app asks
  the instance whether any account exists (`GET /api/instance`, public): a fresh install opens on
  registration and says so; one with accounts opens on sign-in. Registration asks for the password
  twice, with a reveal on both fields, and continues to a second step (`/welcome`) that asks how the
  account reaches its repositories — the Mend key is created before that page paints and shown with
  where to add it, or the machine's ssh-agent bridge is chosen instead. The key's comment is now the
  account's email rather than `mend@<host>`; existing keys are relabeled in place on the next
  signed-in read (same key material, same fingerprint). The first-run checklist observes what it
  used to guess: the CLI's sign-in (its token is a device of platform `cli`), connected accounts
  (with the platform's own failure when it cannot be reached), paired phones, and git access — and
  every observation updates live over the event stream when `mend login`, `mend connect`,
  `mend pair` or `mend keys init` runs in a terminal, instead of waiting for a reload.
- 29b87fb: `mend uninstall` removes what Mend put on a machine. It asks for a scope when none is
  given: everything, the server only, or this machine's files only (`--all`, `--server`, `--home`;
  `--yes` skips the confirmation). The plan is printed before anything goes, and the server scope
  requires typing `delete`: it takes the Compose installation down with its volumes, removes the
  external store and control volumes only when their ownership label matches this installation,
  untags the release image, and deletes the private configuration's identity, generations and
  backups. The home scope revokes this terminal's device token first, then removes `cli.json`, the
  workspace SSH key and the managed `~/.ssh/config` block. Files Mend did not create are listed and
  kept; workspace containers are named with the command that removes them, never removed.

## 0.25.0

### Minor Changes

- 51c2742: The self-hosted server bundle no longer ships RabbitMQ or a workspace-image registry. It
  pins Sealant 0.29.0, which runs its job queue in Postgres and keeps workspace images in the host
  Docker Engine, so the Mend container now supervises only Mend and the Sealant API, worker and SSH
  gateway. Idle memory drops accordingly. The bundle asset contract moves to v2 (`compose.v2.yaml`,
  `setup-contract.v2.json`): no registry port is published, `--registry-port` is gone from
  `mend server setup`, and setup, start, restart and upgrade no longer run the loopback registry
  round-trip. Existing v1 installations upgrade in place with
  `mend server upgrade --version <target>`; their volume-ownership identity is carried over
  unchanged.

  The Mend API server and web front now run from esbuild bundles inside the images (no
  `node_modules`, no type stripping at start), which also drops code the server never calls, such as
  the OpenAPI viewers Effect re-exports.

## 0.24.2

### Patch Changes

- 8780acb: The dashboard no longer bounces on Enter while a session's workspace is still booting. A
  `starting` row has no terminal to attach yet, so Enter now leaves the dashboard up and says so,
  instead of suspending the screen once per keystroke and returning. A worktree header attaches its
  newest live member that is past starting.

## 0.24.1

### Patch Changes

- 106a49c: `mend server setup`, `start`, `restart` and `upgrade` now announce each slow phase before
  it starts: resolving the release, downloading assets, pulling images, starting containers and
  waiting for health. Image pulls show Docker's own progress on the terminal instead of running
  silently, so a first setup no longer looks frozen for the minutes a pull takes.

## 0.24.0

### Minor Changes

- f02a7ae: Redesign the web workbench around projects, worktrees, and their sessions. Add list and
  card views, compact project/worktree selection when starting a session, consistent page widths and
  setup cards, and a project setting to inherit or exclude global skills.

## 0.23.0

### Minor Changes

- e54c03d: Package Mend, the pinned Sealant runtime, RabbitMQ, and the workspace registry in one
  application image. Keep Postgres separate, preserve application data and SSH identity in named
  volumes, and supervise the application processes as one restartable unit.
- 13999dd: Use `APP_URL` and explicit `MEND_ALLOWED_ORIGINS` for authentication, credentialed CORS,
  pairing, and advertised addresses. Enforce the policy on unsafe cookie-authenticated requests and
  WebSocket upgrades, including the web proxy. Pairing clients honor the server's configured
  addresses. Stop trusting discovered container interfaces and forwarded host headers. Pin the
  Sealant SDK and API contracts to 0.28.0 for the upcoming container bundle.
- 95e3992: Support remote workspace SSH with per-server aliases, effective OpenSSH configuration
  checks, and usable client-key validation. Keep host-key trust explicit and leave unrelated SSH
  configuration intact.

  Adopt repositories by network Git URL only. Reject local paths, option-like sources, and Git
  remote helpers while preserving cwd project selection and session worktrees. Bundle the CLI's
  private workspace dependencies so its npm tarball works outside the monorepo.

- 867ee9d: Add server status, bounded logs, start, stop, restart, and explicit version upgrades.
  Verify installation ownership before operations. Validate target artifacts before stopping writers
  and save a private streamed database backup before activation. Retain the target pin and recovery
  files after possible migrations, with no automatic downgrade or database restore. Bound
  subprocesses and recover pre-startup failures without replacing identity or deleting volumes.
- a2acca0: Install only the CLI through npm or the POSIX bootstrap. Add explicit Docker server setup
  with exact version pins, private configuration generations, persistent identity, daemon volume
  ownership checks, and a real Engine registry roundtrip. Validate release assets and image versions
  before activation. Support explicit private origins, configurable ports, local release assets, and
  offline setup.

## 0.22.0

### Minor Changes

- 0ce748d: Docker inside workspaces on Kubernetes. Mend pins Sealant 0.27.0, which serves the
  workspace Docker switch on Kubernetes deployments whose operator enabled `workspaces.docker` (a
  rootless daemon beside the workspace, in a user-namespaced Pod). Where the deployment cannot serve
  it, the platform refuses at create and the session now shows that refusal in one sentence, naming
  the two ways out, instead of a launch failure minutes later. Platform error codes Mend branches on
  are read from the error body again (the SDK reports the error's tag as its code), which also makes
  the cluster-bindings refusal match the real platform.

## 0.21.1

### Patch Changes

- 2baf887: A new conversation inside an existing worktree (⇧S "session here" in the dashboard, the
  web's new session in a worktree, `POST /worktrees/:id/sessions`) now claims a ready standby
  skeleton like every other launch, instead of always creating a fresh workspace. A standby skeleton
  serves any worktree since 0.18.0; this path had simply been left on the cold road.
- 70a69e5: The Mend key's private half is pinned to mode 0600 on every use, not only when it is
  created. On Kubernetes the volume's fsGroup policy adds group read/write to every file at pod
  start, ssh then refuses the key ("UNPROTECTED PRIVATE KEY FILE"), and every mend-key fetch and
  push, host-side and through the workspace shim, failed with "Permission denied (publickey)".

## 0.21.0

### Minor Changes

- 5d9dd24: Git access is now a per-user choice, asked once on first run and kept in Settings: a Mend
  key of your own on the server (recommended; add it to your git account's SSH keys and every
  repository works, from detached sessions and the phone too, or add it as one repository's deploy
  key), or your own machine's key through the bridge. New projects adopt with your choice; a
  project's setup page still overrides it. `mend keys mode [mend-key|bridge]` sets it from the CLI.

  The Mend key is per user, not per server. A server-wide key from before is claimed by the first
  user who asks, so a public key already on your git host keeps working.

  When your choice is bridge, every attaching `mend` command (codex, claude, opencode, run, attach,
  shell, resume, rejoin) and the dashboard share this machine's ssh-agent for as long as they run,
  and the dashboard header says "agent shared". Projects then fetch their base before a worktree is
  created instead of silently starting on whatever the store last fetched. `mend keys share` still
  runs the relay in the foreground on a machine without one.

### Patch Changes

- 884f34f: Ctrl+V (image paste) and Ctrl+] (detach) in an attached terminal are now recognised in
  every form the kitty keyboard protocol can send them. Codex asks the terminal to report all keys
  as escape codes, and under that flag the lock modifiers ride along: with Num Lock on, Ctrl+V
  arrived as `ESC[118;133u` instead of `ESC[118;5u`, slipped past the matcher, and reached codex's
  own clipboard handler inside the workspace, which has no display and failed with an X11 error. The
  matcher now parses the report (key code, modifiers, event type) and masks the lock bits.

## 0.20.0

### Minor Changes

- 9972147: Ctrl+V in an attached terminal (`mend codex`, `mend claude`, `mend attach`, the
  dashboard) now pastes an image from this machine's clipboard into the session: the CLI reads the
  clipboard (wl-paste on Wayland, xclip on X11, osascript on macOS), stores the image beside the
  session, and pastes its workspace path, which codex and claude read as an attachment. Before, the
  keystroke reached the agent's own clipboard handler inside the workspace, which has no display,
  and failed with an X11 error. With no image on the clipboard the keystroke goes through untouched.

  The dashboard now renders every worktree as a header with its sessions indented underneath, one
  session or many. A worktree with a single session used to collapse into one row that carried the
  worktree's name, so ⇧D on it read as "remove the worktree" while it removed the session.

- 9972147: The dashboard hides settled sessions that never had a conversation — no transcript
  captured at settle, none in the harness home — since there is nothing to resume or hand off;
  `mend sessions --all` still lists them. Mend now records that fact once at settle (and classifies
  older sessions once at boot). ⇧D on a session row removes that session and leaves the worktree; a
  session killed a moment ago removes without a second stop, since the server closes its shells and
  settles it on the way out. ⇧D on a worktree header still removes the worktree.

## 0.19.0

### Minor Changes

- ff25c3c: The dashboard hides settled sessions that never had a conversation — no transcript
  captured at settle, none in the harness home — since there is nothing to resume or hand off;
  `mend sessions --all` still lists them. Mend now records that fact once at settle (and classifies
  older sessions once at boot). ⇧D on a session row removes that session and leaves the worktree; a
  session killed a moment ago removes without a second stop, since the server closes its shells and
  settles it on the way out. ⇧D on a worktree header still removes the worktree.

## 0.18.0

### Minor Changes

- a228468: The CLI explains itself. `mend help` is an index again: one line per command, grouped
  into start, sessions, services, project setup, and this machine, aligned in two columns at your
  terminal's width. Every command now has its own page, `mend help <command>` or
  `mend <command> --help`, with usage, a description, options, examples, and see-also;
  `mend help service` lists a family. Usage errors quote the same synopsis. The same pages ship as
  man pages: `man mend` and `man mend-<command>` after a global install, or `mend man <command>`
  from anywhere. Every description was rewritten to say what the command does in plain words.

  `mend version` (also `--version`, `-v`) prints this CLI's version, then the server's when it
  answers within two seconds, and states a mismatch as a fact.

- 62e947a: Linked projects. A project's setup page gains a "Linked projects" section: pick another
  adopted project and a name, and every next session of this project works in that project too,
  read-write, at `/workspace/repos/<name>`. The linked project's named worktree is bound at launch
  (blank picks, creating it if needed, the worktree named after its default branch); commits there
  are that project's own change, reviewed on its side, never part of this session's change. Distinct
  from references, which are read-only clones for reading, and from mounted folders, which are host
  paths and so cannot exist on a cluster. Linking rewarms the hot pool.
- d9e397e: Hot sessions are standby workspaces. A pooled workspace no longer pre-creates a worktree:
  it mounts the project's worktrees directory and the session that claims it binds its own worktree
  at launch, so the pool now serves a named join into an existing worktree as well as a brand-new
  one, and a skeleton never spends a worktree or a worktree row ahead of time. Every session's
  workspace is created this way (Sealant 0.26, sealantd 0.13), which is also what lets a project
  mount sibling repositories next. Migration 0048 relaxes the pool's worktree columns.

## 0.17.0

### Minor Changes

- 2227524: Paste an image into a session's terminal. Ctrl+V inside claude or codex reads the
  clipboard of the machine the TUI runs on — the workspace container, which has none — so pasting a
  screenshot did nothing anywhere in Mend. Now an image pasted or dropped onto the terminal (web,
  desktop) or the new `img` key on the phone's key bar goes to `POST /sessions/:id/images`: Mend
  stores the bytes in the session's durable harness home (mounted read-write into every workspace
  the session gets, never inside the worktree, so nothing touches the change or the checkpoints) and
  the terminal pastes the workspace path — which codex attaches as an image input and claude reads.
  PNG, JPEG, GIF, and WebP up to 8 MB; the format is sniffed from the bytes.

### Patch Changes

- 8bff8b1: Take a session over from a phone pickup. When a session is live in protocol mode (handed
  off to the phone), `mend attach` and the dashboard's attach now hand it back to a terminal — end
  the protocol agent, resume the same conversation as a TUI, and attach — instead of failing with
  "tty attach unavailable" or dropping you into a bare bash shell. `mend rejoin` already did this;
  the two most natural "get me in" entrypoints now match it.

## 0.16.0

### Minor Changes

- bef9f10: `mend skills` — skill libraries on the server. `mend skills push` scans
  `~/.agents/skills` (the shared agent-skills convention; `--dir` overrides) and uploads every
  bundle to your library, or a project's with `--project`; `--prune` removes server-side skills the
  directory no longer carries. `mend skills` lists a library. Sessions receive the merged libraries
  in their harness home at launch — claude and codex both discover them natively; a same-named
  project skill overrides a personal one.

## 0.15.2

### Patch Changes

- 0688777: Ambient-mode remote git operations now use `StrictHostKeyChecking=accept-new`, matching
  mend-key and bridge: a daemon has no terminal to answer a first-contact host-key prompt, so a
  server with an empty known_hosts (a fresh pod) could never reach any remote. A changed host key
  still refuses, and the failure message now names that one remaining case.
- 0688777: Worktree creation in the dashboard is one floating, fixed-size modal: name, base, and
  harness all visible at once — enter or tab advances (shift+tab and esc step back; esc cancels from
  the name), nothing shifts as focus moves. The base step is a fuzzy finder over the project's
  branches, prefilled with the branch checked out where `mend` ran when creating in that project; a
  name that joins an existing worktree shows the base as fixed. Running `mend` inside a repo the
  store doesn't know raises an adopt offer: the origin URL (or local path, honestly labeled) with an
  arrow-key auth-mode toggle — ambient, mend-key, or bridge.

## 0.15.1

### Patch Changes

- f4a6f5e: Entering a session whose agent terminal has ended now rejoins the shell already holding
  the workspace instead of opening a fresh bash per attempt — the failure mode where Ctrl+C out of
  an agent left a session held open by a stack of orphan shells. Stops and worktree removals in the
  dashboard paint optimistically: the row settles (its live process and service fact lines drop with
  it) or leaves the list before the server answers, and an error refetches truth.

## 0.15.0

### Minor Changes

- be4ece9: The worktree becomes the durable container: sessions are conversations inside it — many
  per worktree, several live at once — with one change and one checkpoint chain per worktree.
  Launching with an existing worktree name joins it (`--worktree` joins only); `s` in the dashboard
  starts a session inside the selected worktree, Shift+D is the one explicit removal (refused while
  anything is live), and deleting a session leaves the worktree, its change, and its checkpoints
  standing. `mend worktrees` lists containers with their sessions; `mend sessions --json` stays
  byte-stable v1, `--json=v2` emits the worktree envelope. Migration 0046 re-keys existing data
  one-worktree-per-session; review slices may now span checkpoints from different conversations of
  one worktree.

### Patch Changes

- fc9ea8e: The dashboard shows what actually lives in each worktree: live agent and shell processes
  hang under their worktree row beside the Services, and unnamed worktrees are called by their
  auto-name label (or short session id) instead of the `session/<uuid>` branch noise. The attach and
  rejoin banners use the same name.

## 0.14.0

### Minor Changes

- 0a90f6f: The dashboard groups everything by worktree: each session row leads with its worktree
  (branch), its live Services hang underneath, and the detail panel is titled by the worktree. A
  stop shortcut lands too — `x` (or `Shift+K`) arms against the selected worktree and a second press
  stops it; lowercase `k` stays vim-up. `mend attach`/`mend rejoin` banners name the worktree as
  well.
- 0a90f6f: The start-a-session flow asks the worktree's name first, then the session details — on
  the dashboard (`n` opens the name input, then the harness picker), the CLI (`mend claude` asks on
  a TTY; `--name` skips the ask), the web and desktop composers, and the phone. A named session gets
  branch `mend/<name>` and worktree directory `<name>`; empty keeps the auto-derived identity. Named
  sessions provision cold (hot skeletons carry pre-created worktrees), and a taken name fails with a
  readable message.

### Patch Changes

- 3204a33: Detach works — and leaves a working terminal — while talking to claude. The claude TUI
  pushes the kitty keyboard protocol through the PTY onto the user's own terminal: Ctrl+] then
  arrives as a CSI-u escape instead of the 0x1d byte the attach loop scanned for (detach silently
  dead), and after any detach the terminal kept encoding every keystroke as CSI-u junk. The detach
  key now matches both encodings, and ending an interactive attach restores the local terminal (pops
  the kitty keyboard stack, disables bracketed paste and mouse reporting, leaves the alternate
  screen, shows the cursor). Reattach replays from 0, which re-establishes whatever the TUI had set.

## 0.13.0

### Minor Changes

- df25891: Background sessions: launches take `--detach`/`-d` (start without attaching) and
  `--foreground` (the session stops when this CLI exits), governed by the new background-sessions
  switch in Settings with a per-project override. New `mend stop <prefix> | --all` ends a session
  explicitly — inside the workspace too, via the staged helper. Attach now tells a dropped
  connection apart from a settled session (no more "session ended" on a network cut), and
  SIGHUP/SIGTERM restore the terminal cleanly instead of leaving raw mode pushed.

## 0.12.2

### Patch Changes

- 559b1cf: The agent bridge reconnects after a server restart on shared storage. A dead pod's socket
  file on an NFS-backed mount answers `lstat` with EINVAL, and the bridge's cleanup (`rmSync`, which
  stats first) threw that at every attach — `mend keys share` could never reconnect after a pod swap
  until someone removed the file by hand. Cleanup now unlinks without statting; anything the
  filesystem still refuses is left for `listen` to report loudly.

## 0.12.1

### Patch Changes

- fdb8ca5: The branches and refresh endpoints answer instead of 400ing. Their handlers returned
  plain objects where the contract's `ProjectBranch` is a class schema — the work succeeded (the
  fetch ran) and then response encoding refused the body, starving the composer's branch picker and
  `mend refresh` alike. Handlers now construct instances, and a contract test pins the invariant:
  class schemas encode instances only, shape-alikes compile and then fail at runtime.

## 0.12.0

### Minor Changes

- 7652f22: Sessions carry their base branch, visibly and currently. A session records the base as
  you named it (`baseRef`) beside the pinned commit, and every surface shows it: the sessions table
  and dashboard, the web lists, session page and review header, and the mobile session screen. The
  web composer and the mobile start rows pick a base from the project's real branches instead of a
  blind text field. Bases are current, not adoption-day stale: provisioning freshens the base ref
  from origin through the project's git auth (best-effort — offline or signer-less still provisions
  on what the store has), and `mend refresh [project]` (`POST /projects/:id/refresh`) fetches every
  origin branch into the store on demand. Nothing is ever pruned; session branches are untouched.

### Patch Changes

- 482be61: External agents stay visible whatever their harness does to file modes. Workspaces run as
  root and codex tightens its state to 0700, which blinded the store-side observer (uid 1000) — a
  codex run in a workspace terminal never appeared. The relocate boot script now keeps the harness
  home group/other-readable (a detached root mode-keeper loop), the observer warns instead of going
  silently blind, and a conversation that went quiet before mend could see it is late-observed: the
  row appears already-ended and the conversation is captured into the record.
- b764702: Project stores defend themselves against root-side git. Workspace containers run git as
  root against the store's shared gitdir, and a root `git gc --auto` could leave the ref database
  root-owned — locking the server (uid 1000) out of creating session refs, failing every new session
  on the project. Stores now run `core.sharedRepository=group` with setgid group-writable trees:
  applied at adoption, healed into existing stores on the next worktree create, and applied to each
  session's worktree gitdir (where checkpoints write). A store already poisoned by an earlier root
  write still needs a one-off root `chown -R 1000:1000` — only root can reclaim root's files.

## 0.11.0

### Minor Changes

- 9a6567a: Harness state is durable by construction: every session mounts a store-backed harness
  home into its workspace, and boot symlinks each harness's `$HOME` state dirs (`.claude`, `.codex`,
  `.local/share/opencode`) onto it. A workspace that dies without settling no longer loses the
  conversation — relaunch commits a capture from the live harness home and resumes natively instead
  of failing with "Saved harness state is missing". The mounted home is also the server-side seam
  for upcoming skills management.
- 19da134: Agents run by hand — in a mend shell, an SSH session, an editor terminal — become
  first-class: their transcript writes through the mounted harness home are observed server-side and
  surfaced as `agent-external` process rows ("claude (observed)"). The session reads as running, the
  workspace lease holds while the agent works, and the conversation is harvested and natively
  resumable like any engine-launched agent's. The row ends when the writes go quiet (five minutes) —
  but quiet is an inference, not an exit: the workspace is never reaped on it, and the next write
  revives the session with a fresh observed row. Mend observes, it does not own the process.
- 6487570: Workspace SSH sets itself up. `mend ssh` shows the observed state (gateway, registered
  keys, ssh config); `mend ssh setup` makes a machine ready once — it prefers the running
  ssh-agent's key so no new key material is created, registers it under the signed-in user, and
  writes one managed `Host mend-ws` block. The VS Code extension discovers the gateway through the
  server and offers the same setup as a single dialog on first open; the manual gateway settings
  become overrides.

## 0.10.1

### Patch Changes

- a421d71: Two protocol-session fixes, both diagnosed live on a Kubernetes deployment:
  - Claude sessions no longer show every assistant message twice. The stream-json CLI echoes each
    completed content block as its own `assistant` event whose content array holds just that block;
    the adapter keyed those echoes by array position (always 0), so with a thinking block at stream
    index 0 the completed text landed on the thinking block's item while the streamed deltas had
    already built the same text under its real id. The adapter now recovers the true stream index by
    counting consumed blocks per provider message id.
  - Resuming (or following up on) a stopped protocol session onto a fresh workspace now restores the
    harvested harness state before the harness starts. `launchProtocol` passed an explicit null
    state to `launchInternal` — the contract that skips both the read and the restore — while the
    composed argv still resumed by provider id, so `claude --resume` exited with "No conversation
    found". Deployments that reuse a retained workspace never saw this; fresh-workspace relaunches
    (Kubernetes, stopped workspaces) always did.

## 0.10.0

### Minor Changes

- 5930a45: `mend login` signs in through the browser instead of asking for a password. The CLI opens
  an authorize request against the server, points the browser at `<server>/authorize?code=…`, and
  polls until you press Authorize there. Approval mints a revocable device token, the same kind a
  paired phone holds. It shows up under Settings → Devices and replaces the old expiring session
  token, so the CLI no longer signs itself out when a browser session would have lapsed. A server
  that is already configured (`--url`, `MEND_URL`, or the config file) is used without asking; only
  a fresh machine with nothing set prompts for the URL, and Enter accepts the default. `--email` and
  the terminal password prompt are gone. `mend logout` now revokes the device server-side before
  forgetting the token locally.
- 8e71837: `mend service run` reaches the Service in one step. On a local server nothing changes:
  the command starts the Service and returns, and the bound endpoint already answers on this
  machine. On a remote server (a VPS, a Kubernetes Pod) the CLI now keeps running and tunnels the
  Service's port to `127.0.0.1` here — the same authenticated WebSocket `mend service connect` opens
  — instead of printing a suggestion to run a second command. Ctrl-C closes the tunnel, never the
  Service. `--no-connect` restores start-and-return. UDP Services are unchanged (no connection to
  tunnel).

  The server side of the tunnel is now authorized as well as authenticated: `/api/service-tunnel`
  refuses callers who are not the Service's session owner with 403.

- 00c683a: The dashboard is a drawn multi-pane workbench: projects and sessions panes side by side,
  a session detail panel beneath them, and the harness picker as a panel in the detail slot — no
  painted background, the terminal's own ground shows through, and chrome is near-mono with color
  only where it states a fact. Async state moved to optimistic mutations: starting or resuming a
  session puts a `starting` row in the list at the keystroke and leaves the keyboard free while the
  workspace provisions, renames land immediately, and review comment triage never waits on a round
  trip. The event stream is now parsed properly — heartbeats and per-record-line progress no longer
  refetch the workbench, so an idle dashboard makes no requests.

## 0.9.0

### Minor Changes

- eb2d1e3: Cluster bindings: a project can declare name-only references to Kubernetes Secrets and
  ConfigMaps (`mend env cluster add secret|configmap <name>`, `remove <kind>/<name>`) and a
  workspace ServiceAccount (`mend env cluster sa <name>` / `sa --clear`); `mend env show` lists them
  as a third section beside Configuration and Secrets. On a Kubernetes deployment the platform
  resolves the names inside the workspace at launch — Mend stores and forwards names, never the
  bound contents. Each session run records the binding names, revision, and service account it
  launched with; a binding or ServiceAccount change drains warm skeletons the same way an env or
  secret edit does. On a deployment that cannot resolve them, launch refuses readably, naming each
  binding, before any workspace is created (requires the platform SDK 0.24.0 surface). Also in this
  release: SessionRepository, the identity-keyed authority for session workspaces.

## 0.8.0

### Minor Changes

- d398efd: The server is now two processes: the Mend API server (`apps/api` — the typed contract,
  auth, the WebSocket data planes, the session engine, and the workers; port 3101,
  `MEND_MODE=all|api|worker`) and a stateless web server (`apps/web` — the TanStack app plus a
  transparent `/api` proxy carrying HTTP, SSE, and WebSocket upgrades; port 3105). Clients keep one
  origin and need no changes. The single-host installer and Docker image supervise both via
  `scripts/serve.mjs`; on Kubernetes the chart deploys them as separate tiers, and the web tier can
  be replicated.

## 0.7.1

### Patch Changes

- 0759bbf: Platform SDK 0.23.0: session attach, SSE output streams, and workspace port forwards now
  carry the owner assertion alongside a service key (Kubernetes deployments authenticate this way —
  attach and Service tunnels were rejected without it), and `workspaces.create` no longer pins the
  runtime family to Docker, so the deployment's default runtime decides.

## 0.7.0

### Minor Changes

- 5e1f3ce: `mend service connect [name…] [--port <n>]` brings live Services to THIS machine's
  loopback: each connection tunnels over one authenticated WebSocket to the server, which pumps it
  into the same workspace forward the server-side listener uses — works identically whether the
  server is your laptop, a VPS, or a Kubernetes Pod. Service status lines now lead with what your
  terminal can actually use (the tunnel on a remote server, the bind authority only on a local one),
  and Enter on an idle session in the dashboard opens a fresh shell in the held workspace instead of
  failing with "attach unavailable".

## 0.6.0

### Minor Changes

- 3f1eea2: Onboarding: `mend pair` prints a QR (and an eight-character code) that pairs a phone with
  this machine — the phone gets its own revocable device token, listed and revoked under Settings →
  Devices. `mend doctor` is a read-only checklist: server, sign-in, connected accounts, adopted
  projects, local harness CLIs, tailnet address — each failing line names the command that fixes it.
  `mend help` now opens with the getting-started sequence. A hidden `mend qr <text>` backs the
  installer's closing QR.
- e63ac2f: Each Mend user is their own Sealant user. Mend now authenticates to the control plane as
  a service principal (`SEALANT_SERVICE_KEY`; `SEALANT_OWNER_USER_ID` is gone) and provisions one
  Sealant user per account on first use, so sessions, records and model calls are attributed to the
  person who made them and run on that person's own connected accounts.
  - `mend connect claude|codex|github [--from-stdin] [--remove]` sends this machine's credential
    (the file the provider's CLI wrote at login, or a pasted one) to the platform under your own
    user; `mend accounts` lists what is connected. The Sealant web app is no longer needed.
  - Settings → Connected accounts does the same on web and desktop.
  - A hot-pool skeleton is claimed only by sessions of the user it was warmed for.

  Requires a control plane with service principals (`SEALANT_SERVICE_KEYS`, `POST /v1/users`).

## 0.5.0

### Minor Changes

- d60fc4b: Start a session with a prompt: `mend claude "fix the auth test"` opens the harness with
  the quoted prompt as its first message, and the session is named from it immediately instead of
  after the 45-second transcript poll. New flags on `mend claude|codex|opencode`: `--model <id>` and
  `--effort low|medium|high|xhigh|max` map to the harness's own model and reasoning flags,
  `--base <ref>` bases the worktree on a branch or sha, `--ask` restores the harness's permission
  prompts instead of the default bypass, and `--fast` requests priority processing (codex
  `service_tier=priority` — 1.5x speed at increased usage). The server composes the harness argv
  from the structured start, so the same launch path backs the web composer. Bare `mend claude` and
  `mend run -- <command...>` are unchanged.
- 196b2c7: Protocol-mode agent sessions: launch codex or claude as a structured byte protocol
  (`codex app-server`, claude stream-json) instead of a PTY. The conversation becomes rows Mend owns
  — authored turns, streamed items, and agent requests (approvals, questions) that block until a
  person answers — with new session endpoints to submit and interrupt turns, list items and requests
  by cursor, and respond to a pending request. A session with a live protocol agent reads `waiting`
  while a request is pending. PTY launches are unchanged and remain the default; protocol mode
  requires a workspace image with sealantd ≥ 0.11.

### Patch Changes

- 06beffc: The CLI now resolves the cwd's project the way you expect: a project adopted from GitHub
  matches any clone of the same remote (https, ssh, `.git` spellings compared equal), and the
  directory-name fallback goes through the same normalization `mend adopt` uses, so a checkout
  called `Mend` matches the project `mend`. Previously a GitHub-adopted project only matched when
  the folder name was spelled exactly like the store name, and `mend claude` from a mismatched
  folder would try to adopt the repository again. The guess is now visible:
  `mend claude|codex|opencode` print `✓ project mend · main · from cwd` before creating anything,
  and `mend projects` marks the cwd's project with `▸`.

## 0.4.0

### Minor Changes

- 6ed7b44: Hot sessions: a project can keep workspaces ready so new sessions attach instantly. Set
  the count on the project setup page (default 0) and Mend pre-provisions that many complete session
  skeletons — worktree, session socket, and a live workspace; starting a session claims one and goes
  straight to the terminal instead of paying the container build, dotfiles, and credential setup at
  launch. The pool drains and rewarms itself whenever the image, variables, secrets, references,
  mounts, or dotfiles change, and the setup page reports what is observed ("2 ready · 1 warming").
  Each ready workspace is a live container on this machine — the count is explicit resource intent.
  Resumes still launch cold: a resume is bound to its existing worktree, which a pooled workspace
  cannot adopt.

### Patch Changes

- ee0fd13: `mend dotfiles` shows the repository's subdirectory when one is set. The dotfiles
  repository knob now takes a repo-relative subdirectory: the launch archive is re-rooted there
  (`git archive HEAD:<subdirectory>`), so a repo whose home tree lives in a subfolder — a `dots/`
  directory, a stow package — applies to `~` without restructuring. Configured in Settings →
  Dotfiles.

## 0.3.1

### Patch Changes

- 0704527: `mend shell` sessions get the agent accounts you actually have. The shell workspace asked
  the platform for credential bundles (Claude + Codex + GitHub, then Claude + Codex, then GitHub)
  and fell back to none when any named account was not connected — a Codex-only user opened a shell
  with no agent auth at all. The ladder now degrades per provider, so a Codex-only (or Claude-only)
  user still lands on that account.

## 0.3.0

### Minor Changes

- 12f71f2: `mend env load [path]` — load a `.env` file into the project's environment store: every
  `KEY=VALUE` line becomes an entry (comments and blank lines dropped; `export` prefixes, quoted and
  multi-line values honoured), routed by name into Configuration or Secrets. Secret-shaped names
  (`*_KEY`, `*_TOKEN`, `*_SECRET`, `*_PASSWORD`, …) land in Secrets, as does everything when you
  pass `--secret` (or only the names in `--secret A,B`). Secrets are encrypted at rest and never
  printed back; the rest are plain Configuration. `mend env [show]` prints the current sets as terse
  facts — names, revisions, byte counts, never secret values. New workspace launches receive both
  sets (secrets through the platform's transient secret channel, redacted from the record); running
  sessions are unaffected.
- e7fa8de: `mend login [--url <server>]` signs the CLI in: it prompts for the email and password of
  your Mend account, exchanges them for a bearer token, and stores it (0600) in the CLI config next
  to the server url, so every other command is authenticated without setting `MEND_TOKEN`.
  `mend logout` clears it. Unauthenticated calls now say which server refused them and point at
  `mend login` instead of the bare "set MEND_TOKEN" hint.

## 0.2.0

### Minor Changes

- fefa161: `mend dotfiles` — your dotfiles on the server, captured from the machine that has them:
  `mend dotfiles sync [--all | paths…]` scans a curated candidate list (shell/git/editor/terminal
  configs — never keys or histories) on the calling machine and streams contents into your
  per-account dotfiles store; `mend dotfiles [show]` prints the store as terse facts. Sessions apply
  the snapshot before the agent starts. Also: the CLI config moves to
  `$XDG_CONFIG_HOME/mend/cli.json` (default `~/.config/mend/cli.json`); a pre-XDG `~/.mend/cli.json`
  keeps working when it is the only one present.

## 0.1.1

### Patch Changes

- d8f049c: Exit interactive CLI commands as soon as the session-end control frame arrives instead of
  waiting for the terminal transport and record finalization to close.
