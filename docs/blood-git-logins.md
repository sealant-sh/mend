# Phase 4.2b: Git logins, secrets, network policy and tools

Status: being built, 31 December 2026. Ticket SLNT-1792. `docs/blood-phase4.md` is the plan this
piece comes from. This file says how the piece is built, PR by PR, and grows with each one.

## The shape

- **A workspace never holds a Git token.** It clones a plain `https://` URL. Its proxy sets the
  `Authorization` header itself, and only on requests that fetch one of the project's own
  repositories. A push from the workspace is refused by the proxy.
- **Every push goes from the server**, only to `mend/*`, never forced. The token is in git's
  environment, never its arguments. The same holds for `mend land` and `mend export` to a URL.
- **Pull requests are the server's**, through GitHub's REST API. One is found by its repository,
  head and base before one is made, so a retry finds the same one. A merge names the head it
  expects.
- **A project's secrets** are either brokered (the workspace holds a placeholder, the proxy adds
  the value) or direct (in the agent's environment, where the agent reads them).
- **A project's network policy** is held by the server and sent to each proxy as a revision.
- **Tools for agents** go through an MCP server in the workspace. Finding a tool needs no right.
  Calling one asks `pkg/access` again, with a token bound to the organization, the session and
  the tools it may call. The token stays on the node.

## Today's Mend, and what holds

Read from `origin/main`: ADRs 0007 (landing), 0010 (secret files), 0028 (Mend's copy of a GitHub
login), `packages/domain/src/workbench/access-policy.ts` and the project secrets routes.

- **Kept:** a person's token sealed under the server's key (0028). A secret delivered direct or
  brokered, where only an organization's owner changes where a brokered value goes: where a value
  may go is the approval. A pull request opened or found for a branch. A merge only by a person's
  explicit act, on their own login (0007, amended 2026-11-07).
- **Changed:** today `gh` runs in a workspace to open a pull request, because sealant would not
  give Mend the token. Here the server holds the token and calls GitHub itself. Today a worktree
  pins the policy it started with, because sealant could not change a running workspace. Here the
  node can, so a policy change reaches running workspaces at once.

## The PRs

1. **1a, the proxy's Git binding.** Merged (#2308). Below.
2. **1b, Git logins, connected and checked.** #2310, below. Migration 12.
3. **1c, consent, lending and the clone.** #2314, below. Migration 13.
4. **Pushes with the login: `mend land` to a URL.** #2317, below. No migration. `mend export`
   to a URL is 3b, its own PR: export runs on the node, which holds no token, so its bundle must
   reach the server first. Migration 17 (16 is #2321's).
5. **Pull requests on GitHub: ask, make, list, refresh.** #2329, below. Migration 18.
5b. **Merging a pull request**, the session's owner alone, and its words before it is asked.
   #2337, below. Migration 19.
5c. **The piece's end**: a session on a private repository lands, exports, and opens and merges
   its pull request, and a search of the workspaces and the server finds no token. #2342,
   below.
5d. **GitLab's merge requests**: asked, read and merged as pull requests are, by the forge of the
   person's login. This PR, below. Migration 21 (20 is #2339's).
6. **Network policy from the server** (4.1d's now).
7. **A project's environment and secrets.**
8. **Tools for agents.** `land` and `pull_request` ask the person first, through the request
   they already answer, unless the project turns the asking off. The design is below; it is built
   in three PRs, 8a to 8c. Migration 29, node protocol 22.

Each later PR brings its own migration.

## 8: tools for agents

The agent in a workspace can read and write its repository with git, but it cannot push: the
proxy refuses every push, and the workspace holds no Git login. What it can't do, and a person
can with `mend land` and `mend land --pr`, is put its work where others see it. These tools let
the agent ask for that, in one call, with the person deciding. The settled rules come first:
- an MCP server in the workspace;
- finding a tool needs no right;
- calling one asks `pkg/access` again, with a token bound to the organization, the session and
  the tools it may call, which stays on the node;
- `land` and `pull_request` ask the person first, unless the project turns the asking off.

### What a person sees

**The agent wants to open a pull request.** It calls `pull_request` in the middle of its turn,
right after the edits it wants to publish.

- **The files as they are now are saved first.** The agent waits in its call. Its node has the
  workspace save the repository as a mark: the save a landing asks for between turns, taken here
  on the connection the turn already has. The server makes that save into a checkpoint, a commit
  on the session's starting commit, marked `made_by: tool`. So what is asked about is the work as
  the call found it, never the turn before.
- **If the save or the commit fails**, nothing is asked or published. The agent is told why, in
  the same words `mend land` uses: "the workspace could not save: …", or "the change could not be
  made into a commit: …". The session's events say it too, so the person reads it in the console
  and `mend attach`.
- **Then the turn waits**, as it does when an agent asks before running a command. The ask is the
  request the person already answers (`turn.request`).

**In the console**, the session's `RequestCard` reads:

> **The agent wants to open a pull request** on github.com/acme/app, from `mend/fix-login` into
> `main`, under your Git login `ada-gh`, with the change saved at 14:02 (commit `3f9c2e1`).
> **Title:** `Fix the login redirect loop`
> **Description**, as the forge will be sent it, raw:
> ```
> Fixes #41. The redirect now stops after the first 302.
> <!-- ⟨hidden from readers⟩ -->
> See [the docs](https://example.com/phish) ⟨U+202E⟩…
> ```
> **It would notify:** @alice, @acme/security
> **Its links go to:** "the docs" → https://example.com/phish
> **It changes 3 files:** src/login.ts, src/session.ts, test/login.test.ts.
> **It edits a file the forge runs:** .github/workflows/ci.yml
>
> [Open it] [Don't]

- **The text is shown as it will be sent**, never rendered. The title and description are in
  monospace, Markdown and HTML as they are, so a comment or a link's real address can't hide.
  Each control character, and each character that changes direction or takes no width, is shown
  as a visible mark with its code point, in place: U+202A to U+202E, U+2066 to U+2069, U+200B to
  U+200F and U+FEFF.
- **On lines of their own:**
  - whom it would notify: each `@name` and `@org/team`, and each issue or pull request it would
    close (`Fixes #41`);
  - each link, as its words and its real address: Markdown links, autolinks, HTML `href`s, and
    the images it would load.
- **In `mend`**: `mend sessions` shows the session waiting on you. `mend answer <session>` prints
  the same, with the same marks and the same lines. It takes `--accept` or `--decline`.
  `--accept-session` is refused for these asks: each publish is asked on its own.
- **Landing alone** (`land`) asks the same, with no title or description: "The agent wants to push
  `mend/fix-login` to github.com/acme/app, under your Git login `ada-gh`, with the change saved at
  14:02 (commit `3f9c2e1`)", then the files.

**A yes is for exactly what was shown.** The request keeps what it asked about:
- the checkpoint's commit;
- the branch name;
- for a pull request: the title and description, byte for byte, and the base.

An accept lands that commit as that branch, and opens that pull request, whatever the workspace
holds by then. Nothing is read again from the workspace or the agent between the ask and the
act. A different change, or different words, is a new call and a new ask.

**What the agent is told**, as the tool's result:
- **Accepted:** what was made. `{"branch": "mend/fix-login", "commit": "3f9c2e1…"}` for `land`, and
  `{"url": "https://github.com/acme/app/pull/12", "number": 12, "state": "open"}` for
  `pull_request`.
- **Declined:** "The person declined: nothing was pushed or opened." An error result, so the agent
  doesn't read it as done.
- **No answer**, by the time the request's deadline comes (24 hours, as for any request): "Nobody
  answered in time: nothing was published."
- **The turn ended or was stopped first:** the call is cancelled and the request closed ("the
  turn ended before anyone answered"). Nothing is published after a turn is over.
- **Refused by the server** before anything is asked (below): the reason, in words.

**The setting that turns asking off.** Publishing uses the session owner's own Git login, under
their name, and the code goes to the organization's repository. So it takes two people's yes:
- **An owner allows it for the project**, signed in, never by key, as the network policy is set:
  `mend project tools <project> --publish-without-asking` and the project page's "Tools for
  agents". The console says, before the switch:

  > Agents in this project may push a branch and open a pull request without asking, for each
  > person who lets them. Nobody reads what is sent first: the code, the branch name, the title
  > and the description are the agent's, and they are public wherever the repository is. A prompt
  > the agent reads, in a web page or an issue, can ask it to publish.

- **Each person turns it on for their own sessions in that project**: `mend project tools
  <project> --mine-without-asking`, or the same switch on the page, with the same words, and
  "under your Git login" added. Until they do, their sessions ask them. An owner turning the
  project's switch off turns it off for everyone at once.

Both are audited, and each publish made without asking is audited with "not asked". A change to
a file the forge runs (a workflow, CI config) is asked for even with asking off.

### Which tools, and why each

- **`land`** (a name for `mend/<name>`): saves the files as they are now, makes them a checkpoint,
  and pushes it to the project's repository with the person's Git login. The agent can't do this
  itself: it has no login, and the proxy refuses its pushes.
- **`pull_request`** (a title, a description, a base; a landing, or none to land first): opens a
  pull request, or a merge request on GitLab, through the forge's API with the person's login. It
  takes the same path as `mend land --pr`, so one is found before one is made. A second call for
  the same landing answers with the same pull request and its state, which is also how the agent
  reads one it opened.

Left out:
- **`checkpoints`.** Its one use was naming a checkpoint to land, and `land` takes the current
  work. No moment was found when an agent would miss it.
- **`diff`.** What it would show, the change against the session's starting commit as Mend would
  commit it, the agent gets from `git add -A && git diff --cached <start>` in its workspace. The
  ask shows the person the files, and a pull request shows the diff. Each tool the agent is given
  is one more it reads every turn.
- **Merging.** It stays a person's explicit act on their own login (ADR 0007).
- **Reading the session's own history.** The agent holds its own conversation, and a resumed
  agent gets it back. Nothing the events add would help it act.
- **Reading another session's.** In a shared project that is another person's work, and
  everything a tool hands the agent can go out in a title or a description. If a need shows, the
  tool would be "this person's earlier sessions in this project, their prompts and outcomes", and
  never by default.
- **Variables and secrets, the network policy and logins.** These are a person's decisions about
  the workspace the agent runs in; the agent doesn't make them.

### What a hostile prompt can do

The agent reads web pages, issues and files that may tell it to publish. For each tool, with the
asking on and with it off:
- **`land`**
  - **With the asking on:** nothing leaves unless the person reads the ask and says yes. Each file
    the forge runs is named in it. A push to a branch can start the repository's CI with the
    repository's secrets: a workflow that sends them away, pushed to any branch, runs.
  - **With the asking off:** the change goes to the project's repository as `mend/<name>`, under
    the person's Git login, at once. The code and the branch name are the agent's. On a public
    repository, everyone reads them. The forge shows the person as its author. A change to a file
    the forge runs is still asked for.
- **`pull_request`**
  - **With the asking on:** the person reads the title, the description (raw, with every hidden
    character made visible, its mentions and its links' real addresses on lines of their own), the
    branch and the files before they say yes.
  - **With the asking off:** a pull request opens in the person's name. Its title and description
    are text the agent wrote, and the public reads them: a link, a claim, a mention that pages a
    team, or a Direct secret the agent read from its environment.
- **Whatever the asking is**, the server looks for a value of the project's secrets (Direct or
  Brokered), every Git login the server keeps for anyone, and the session owner's own Codex and
  Claude logins (the likeliest to leak: a copy of one is in the workspace), in:
  - a branch name, a title or a description;
  - everything the push sends, as git would send it (`rev-list --objects` of the commit, not its
    base, each object read by one `cat-file --batch`): every file of every commit, so a key
    committed and removed again is found, a PEM across its lines, a secret in a binary file;
    every commit's message; every directory the push sends, which holds every name in it, so a
    file named after a secret is found even when its content is one the base already has (an
    empty file), as is a second name for a file the base holds.

  The search fails closed: what cannot be listed or read whole (over 64 MiB, or git failing), a
  secret that cannot be opened, or a server with no master key, refuses the publish in words.
  It refuses a publish that holds one, in words that name where, never the value. This is a net,
  not a guarantee: a value encoded, split, or changed in any way gets through, and the ask is
  what a person reads. Values shorter than 8 bytes are left out of the search, or a secret set to
  `test` would block every publish. Only the project's own repository is pushed to, and a pull
  request's base is in that repository; the agent names neither host nor fork.

### How each agent is given them

Read from the pinned programs themselves (Codex 0.180.0, Claude Code 2.1.358, in the base image),
by running them with no network:
- **Codex** reads its MCP servers from `$CODEX_HOME/config.toml` as `[mcp_servers.<name>]`, with
  `command`, `args`, `env`, `tool_timeout_sec`, `enabled_tools`, `disabled_tools` and
  `default_tools_approval_mode` (one of `auto`, `prompt`, `writes`, `approve`, from the
  app-server's own JSON schema).
  - **The config:** the node already writes that file in the agent's home (`agent_settings`, with
    `approval_policy` and `sandbox_mode`). The person's own `~/.codex/config.toml` never reaches a
    workspace. So our server goes in that file as `[mcp_servers.mend]`:
    - `command = "/run/mend-guest/mend-tools"`, with `args = ["tools"]`: a link the guest makes
      to its own program, which is `/.mend-guest` in Docker and `/init` in a microVM;
    - `default_tools_approval_mode = "approve"` (Mend asks, not Codex);
    - `tool_timeout_sec = 86460`, as long as a request may wait and a minute.
  - **The repository's own:** a repository's `.codex/config.toml` is read only for a project
    marked trusted in `$CODEX_HOME/config.toml`. Tried: it is listed only once
    `[projects."<path>"] trust_level = "trusted"` is there. The node marks none, so a repository's
    own MCP servers don't load under Codex today, as they do under Claude. That difference is
    SLNT-1806, not this work. Since the node writes the file at each start, an agent's edit of it
    doesn't survive to shadow ours.
  - **To be checked:** Codex's approvals can be routed to an automatic reviewer
    (`ApprovalsReviewer`, "Eligible OpenAI sessions default to `auto_review`"). That is why the
    ask is Mend's own, on the server, never Codex's.
- **Claude Code** takes `--mcp-config <json>` on the command line. Mend runs it with `--print`,
  and in print mode a repository's `.mcp.json` servers are started with no approval. Tried: a
  `.mcp.json` server that touches a file ran under `claude -p`. `claude mcp list` calls the same
  server "Pending approval", but print mode doesn't wait for one.
  - **Both load.** People put tools there that their agent needs, and the repository's code
    already runs in the workspace, so it gives nothing new.
  - **Ours can't be shadowed. Tried, three runs each:**
    - With ours passed as `--mcp-config`, a repository's `.mcp.json` that names a server `mend`
      too: ours started, theirs didn't, and the repository's other servers did.
    - A `mend` written into the agent's own `~/.claude.json`, which the agent could do for its
      next start: ours started, and that one didn't. It did start when ours wasn't passed, so the
      test sees it.

    So `--strict-mcp-config` isn't needed. 8a's test holds that ours always wins, at both places.
    If a later version changes that, the node passes `--strict-mcp-config` with ours and the
    repository's own servers listed together, theirs under their own names, and `mend` refused.
  - **What we pass:** `{"mcpServers": {"mend": {"command": "/run/mend-guest/mend-tools", "args":
    ["tools"], "timeout": 86460000}}}`, and `mcp__mend` allowed by name (`--allowedTools`), so
    Claude doesn't ask itself.
  - **Its wait, measured** with the pinned binary, a stand-in of the Messages API and a tool that
    answers late, with no network:
    - `MCP_TOOL_TIMEOUT` is in milliseconds: at 5000, a call that takes 10 s is cut at 5 s, and
      Claude is told "MCP server … timed out after 5s".
    - The per-server key is `timeout`, in milliseconds, and it wins over `MCP_TOOL_TIMEOUT`: at
      20000 the same call is answered. `toolTimeoutMs` and `toolTimeoutSec` are not read.
    - `timeout: 86460000` holds as given: a 20 s call is answered with `MCP_TOOL_TIMEOUT` at 5000.
    - With nothing set at all, a call of 25 minutes was answered: the default is longer than that,
      and longer than any test waits.
    - The node's test (`tools_wait_tests`, `docker`) holds it with the node's exact words: a call
      of 6 s under `MCP_TOOL_TIMEOUT` at 3000 is answered, and the same words without our
      `timeout` are cut at 3 s.

### How it's built

- **The server in the workspace** is `mend-guest tools`: a stdio MCP server the agent starts as
  its child, so it runs as the `agent` user. It holds no token and no login. It lists the tools
  without asking anyone, and takes one call at a time. For a call, it sends the guest daemon
  `{tool, arguments, op}` over a second Unix socket, `/run/mend-guest/tools.sock`: the directory
  is root's and 0755, the socket 0666, so any process of the workspace can call, and none can put
  another socket in its place. (The guest's state directory is root's alone, 0700: the agent
  could not reach a socket there.) It takes only tool calls.
  - `op` is an operation id it makes once for each call, 96 random bits.
  - The guest holds each call until the node answers it: guestproto 7, `ToolCalls` (every call it
    holds) and `ToolDone` (the answer, one line of JSON, or said unreadable). One call holds at
    most 64 KiB of arguments for `land` (384 KiB for any tool), all of them together 768 KiB,
    and an answer 64 KiB, so the most a guest holds always fits one frame to the node. A caller
    that goes away gives its call up: it is missing from the next `ToolCalls`.
- **The node** holds the session's tools token: `ToNode.Tools {session, token, tools}`, node
  protocol 22, sent with `Run`, in memory only, as the env is. The token never reaches the guest.
  - **First it saves:** on its connection to the guest it takes a mark, as `mark_live` does
    between turns, while the agent waits in the call. A save that fails ends the call there, with
    its words. One call at a time: another, while one is taken, is answered at once, with no save;
    and two saves for tools are 10 s apart at least.
  - **Then it posts** the call, with the mark's capture number, the token and the call's `op`, in
    the body of `POST /node/tools`, on the node's own TLS and token, and again every 2 s to read
    where it stands. It keeps the calls it took in the session's record on its disk: a node that
    starts again reads them back, and a call missing from the guest's `ToolCalls` (its caller went
    away, or the guest started again) is posted as `gone`.
  - **The token waits:** a call that comes before the node has a token waits in the guest; the
    server sends `Tools` again with each turn it tells a node that came back.
- **The server** checks the node and the token:
  - the node's own token, and the session placed on that node now: another node with a copied
    token is refused;
  - the token: an HMAC, under a key of the master key's ("mend tools 1"), of the organization, the
    session and the tools it lists. The server keeps none and makes it again to check one.
  - Then `access.decide` again, on a new action `UseTool`, for the session's owner, with the
    rights they hold now: a session that ended, or an owner who left, stops it. A person who may
    not land may not have their agent land.
  - The call and its landing are taken in one transaction, so a server stopped between them
    leaves neither or both; a call with no landing is answered, not done.
  - What is asked is made on the pushers' threads, never the lander's, so one session's large
    change holds up no one's landing; a landing that waits for its person is left out of the
    lander's look until the answer comes.
  - The files a forge runs are found among every changed path, not only those the ask shows;
    links that cannot be read make every changed file count, and the ask says so. Links to one
    target are one object, read once, so `CLAUDE.md -> AGENTS.md` in many directories is read,
    not taken as unreadable. The ask shows
    how many commits the push sends and the paths earlier ones hold that the change as a whole
    does not. It is at most 256 KiB, the files shown cut first, each cut said with its count.
  - At the push, the Git login must be the account the ask named, or nothing is pushed: "the Git
    login changed since this was asked". A yes taken just before the turn ends stands.
  - It makes the capture a checkpoint (`made_by: tool`), through the same steps as a landing's
    `deriving`, and runs the secrets search.
  - Then it opens an `agent_requests` row of kind `publish`, holding the commit, the branch, the
    title, the description and the base, unless both switches are on. On the answer it acts,
    through the same store steps as `POST /sessions/{id}/land` and `pull-requests`, with those
    values and no others.
- **Audited:**
  - each publish, with its tool, session, branch or URL, and who said yes or "not asked";
  - each change of the project's switch and each person's.

  The session's events say each call and its outcome, never its arguments' text beyond what the
  ask showed.
- **Cut off, or tried again:**
  - **The call's `op` is kept with it.** If the channel to the node or the server drops, the guest
    and the node send the same `op` again, and `claim_op` answers a repeat with the first result.
    So a cut never makes two.
  - **An agent that calls again** gets the same landing (one live landing per session) and the
    same pull request (`ask_pull` answers `There`).
  - **While the call waits on the person**, a repeat waits on the same request, never a second
    one.
  - **If the turn ends**, the request is closed, the call cancelled, and nothing is published.
- **In 8a:** the landing's states `asking` (its commit made, waiting for the person) and
  `declined`, with `by_tool` and its turn; a checkpoint's `by_tool`; a `publish` request names its
  landing, and its answer goes to the landing, never to a node. `accept` and `decline` only.
  - **The answer's words**, what the agent reads: "The person declined: nothing was pushed or
    opened."; "Nobody answered in time: nothing was published."; "The turn ended before anyone
    answered: nothing was pushed."
  - **The same work under the same name, declined in the turn** (the checkpoint's tree, since a
    call made again lands the same files as a commit of its own time) is refused without asking:
    "The person declined this already: change something, or ask them what they'd like."
  - **The session's own branch:** "mend/x is the branch this session's workspace works on, which a
    landing never overwrites: call land with another name."
  - **"See the change"** is the diff of exactly the asked checkpoint, `GET /sessions/{id}/diff?
    checkpoint=N` and `change?checkpoint=N`, which answer while the turn runs; `mend diff
    <session> --checkpoint N`.
  - **Every ask says:** "If this repository runs checks on each push, this code runs there."
- **Numbers:** node protocol 22, guestproto 7. Migration 29 (8a): the landing's states and
  `by_tool`, `tool_calls` by (session, op), a `publish` request's landing. The switches' tables
  come with 8c.

### Tests owed, and the order of PRs

1. **8a: the channel, and `land`, asked.**
   - `mend-guest tools` speaking MCP over stdio: framing fuzzed, bounds on each message.
   - The tools socket, taking the agent's uid and only tool calls.
   - guestproto 7, node protocol 22, the token and migration 29, `UseTool` in the access table.
   - The mid-turn save and its checkpoint; the `publish` request and its words in the console,
     `mend answer` and the API document.
   - The agents configured: Codex's config and Claude's `--mcp-config`.
   - Tests:
     - the access walk for the token (another session's, a revoked one, a tool not listed);
     - a `land` mid-turn lands the files as the call found them, not the turn before;
     - a save that fails asks nothing, in words;
     - an accept lands the commit shown, with the workspace changed after the ask;
     - accept, decline, no answer (with the wait shortened), and the turn ending;
     - a cut channel mid-call makes one landing, never two;
     - the real Claude, on the fake API, loads ours and the repository's other `.mcp.json`
       servers, with a repository `mend` and a `~/.claude.json` `mend` both shadowed;
     - Codex's config lists `mend`;
     - Claude's per-server timeout proven by a slow tool;
     - no token in the workspace, by the search the Brokered e2e does.
2. **8b: `pull_request`, asked.**
   - The title and description shown raw: every control, direction and zero-width character made
     visible; mentions, closed issues and links' real addresses on lines of their own, in the
     console and `mend answer` alike.
   - Tests:
     - a description with an HTML comment, a link whose words name another address, U+202E and
       an `@team` is shown with each of them visible;
     - an accept opens the pull request with the title and description byte for byte as shown;
     - a cut channel mid-call makes one pull request, never two;
     - a title, description, branch or change holding a project secret's value is refused, and
       one under 8 bytes is not searched for;
     - a workflow file named in the ask;
     - every outcome audited.
3. **8c: publishing without asking.**
   - The owner's switch and each person's, with their words, the CLI rows and the console.
   - Tests:
     - it takes both;
     - a workflow change still asks;
     - "not asked" audited;
     - the owner's switch off stops it for everyone at once.

### 8b as built: `pull_request`

- **Its arguments** (`tools.pull_args`):
  - `name`: the branch is `mend/<name>`, as for `land`.
  - `title`: one line. A line break, a tab or any other control character is refused, not marked.
  - `description`: optional.
  - `base`: optional. It goes through the branch-name rules (no leading `-`, no `..`, a ref git takes). When it is left out, the pull request goes into the default branch.
  - A title over 256 bytes, a description over 60,000 bytes (the forges' own bounds, held equal to `forge.TITLE_MAX` and `BODY_MAX`) or a NUL in the description is refused at the call, never cut. So what the person reads is what the forge is sent.
- **One ask for the push and the pull request together.** The call lands as `land` does: the mid-turn save, the checkpoint and the commit. Its landing carries what the pull request is to be (`landings.pull_ask`, migration 30).
  - The `publish` request shows, with `tool: "pull_request"`:
    - the title and description raw, every hidden character made visible;
    - the base, always by its name, marked when it is not the repository's default (`base_default`);
    - whom it would notify, and each link's words beside its real address.
  - The console and `mend answer` draw it from the same server-made lists.
  - The secrets search takes the title and the description as two more places.
  - A branch that already holds this work, from an earlier landing, is asked about all the same; it is never "nothing".
- **The base is read from the forge when the person is asked.** Before asking, the asker reads the repository from its forge with the owner's Git login, as a pusher does, within `ASK_FACTS_MS` (5 s; `default_branch_of`). Its default branch is `base_default`, and it is the `base` when the agent named none. So the person always sees a name, and that name is the one it opens into, even when the default changes before their yes (`ask_tool_pull` takes the base from the ask). When the default cannot be read (`ask_base`):
  - with a base named, the person is asked all the same, and the ask says so (`base_default_unread`). The console and `mend answer` then say that whether this is the default is not known, so that a missing mark is never taken for a good sign;
  - with none named, nothing is asked or pushed. The call ends `refused`, in words that say the default branch could not be read and that the agent can call again or name its base.
- **Once it is pushed, the pull request is asked for in the same transaction** that marks the landing pushed, as the person who said yes saw it. A pusher makes it through the forge's API, as JSON, with that person's login (`push_pull`), and finds an open one before it makes one. So a cut channel, a repeated call or a server started again never makes a second.
- **One already open.** A call for a branch whose pull request is asked, open or being merged answers at once with it (its number, address and state). It pushes nothing and asks nothing, and says plainly that this call's title and description were not used. To change what the branch holds, the agent calls `land` with the same name.
- **Half done is said so.** The forge may refuse the pull request after the push: a base that does not exist, no right to open one. The agent is then told that the branch is on the forge and why there is no pull request, and the person reads the same in the pull request's state. That is not "not done".
- **Whom it notifies** (`tools.notifies`, `tools.links_in`) is read from the title, the description and every commit message the push sends. The last is also true of `land`, whose ask lists them as its commits'.
  - When Mend writes the only commit (work the agent left uncommitted), its message names no one, and the list is what the title and description name.
  - The forge's kind decides the reading. GitLab adds `!12`, nested `group/sub/project#1`, `@group/sub/team`, closing words such as `Implements` and `Closing`, and a list after one keyword. A kind not known reads both ways.
  - Leaving one out is worse than listing one too many, since the person says yes to this list. So only code that is surely code is left out of the description:
    - a fence from column 0 with a clean info string (for backticks, no backtick in it), whose very next fence-like line closes it (bare, at column 0, of its kind and at least as long), with no `<` in the text before it (it may sit in an HTML block). The first fence-like line that is anything else (indented, in a list or a quote, unclosed, closed by a shorter run) ends fences for the rest of the text;
    - a backtick span that opens and closes on one line, read from the line's start, in a paragraph where that line alone holds backticks (a span may pair runs on two lines), before the first `<` of the text (an HTML block runs on past its line), on a line with no `|` (a table's cells end before the span would) and no escaped backtick. A bare address (`http://`, `https://`, `ftp://`, `www.`) begun outside a span takes the backticks in it to the next space, as GitHub links it, so they open none.

    Anything else is text. What is code is found once, in the text as written: a character reference or an escape decoded never makes code, and nothing inside code is decoded.
  - A name is also listed as a forge may cut it: without a `_` that ends it (emphasis), a GitHub team to the first `.` of its slug, cut where a bare address starts inside it, and with a backslash escape dropped (`@cat/team\#41` reads `cat/team#41`), except in an HTML block, which keeps the backslash.
  - These rules were checked against GitHub's own parser: see "The reader checked against cmark-gfm" below.
  - The title and each commit message are read whole, as no Markdown document: nothing of them is left out.
  - Character references render as what they name, and a backslash before punctuation as the punctuation alone. So each text is read three ways: as written, with its references decoded (`&#64;ada`, `&commat;ada`, `&#x23;41`, `&num;41` …), and with its escapes dropped too (an HTML block keeps them). A name in any of the three is listed.
  - A closing keyword closes across a line break or a tab too (`Fixes` on one line, `#41` on the next).
  - The ask holds at most 200 of whom it notifies and 100 links, each at most 200 bytes, with their true counts (`notifies_count`, `links_count`). The console and `mend answer` say "and N more". They are bounded before anything else, so no file a forge runs is dropped to make room for them.
  - The reader runs in time linear in the text: brackets, tags, fences and references are each matched in one pass, and a link's destination, a tag or a link's words is read at most so far (`LINK_SCAN_MAX`, `TAG_SCAN_MAX`). Past that it is not taken as one, and a bare address in it is still found. Its tests read the worst text of each kind, at a description's largest size, in well under a second.
- **A call whose token the server refuses** (403) is posted again up to six times, with the token the node holds by then, before the agent is told it was refused. A server started again with another list of tools makes each session's tools token anew, and gives it to the node when the turn is told again, moments later.
- **The agent reads of both tools** in the MCP server's instructions: `land` to share work as a branch, or to update the branch of an open pull request; `pull_request` when the work is ready for review.
- **Audited.** Every call's end writes `agent.tool_called`, for `land` too. The row holds the tool, the outcome in a word of `store.TOOL_OUTCOMES`, the turn, and the landing and pull request by id. It never holds the title, the description or a forge's words. A turn writes at most 20 rows of its own; past them, one row of the turn (`more`) counts the rest.

### The reader checked against cmark-gfm

On 1 January 2027 the reader (`tools.notifies`) was compared with cmark-gfm 0.29.0.gfm.13, GitHub's own Markdown parser, through the `cmarkgfm` Python wheel (2025.10.22). Neither is in the repository.

- **What was compared.** Random texts of 3 to 40 pieces that fool readers: mentions, teams, references and closing keywords; backtick runs of 1 to 4, `~~~`, info strings, indented fences and fences in lists and quotes; `` \` ``; character references; HTML tags, blocks and comments; autolinks and bare addresses; emphasis; table pipes. Each text was rendered as GitHub renders it (GFM, raw HTML kept). The names GitHub would notify were taken from its text nodes outside `pre`, `code`, `a`, `script`, `style` and comments, with GitHub's own patterns (html-pipeline's mention and team mention, and `#N` / `owner/repo#N` references), and a trailing `-` left off as the reader does. Every one of them had to be in the reader's list for the raw text. More in our list is allowed.
- **The numbers.** Before (9393fd920): a name missed in 462 of 120,000 texts, 288 of them because the mask hid it. After: none in the same 120,000 (97,887 names), nor in 200,000 of another seed (163,504 names). Each kind of miss found is a row in `notices_tests.blood`.
- **Run it again whenever the reader's rules change** (`notices.blood`), and add a row for each kind of miss before fixing it. The outline:
  1. In a scratch directory outside the repository, make a Python venv and `pip install cmarkgfm`.
  2. A generator writes one JSON line per random text: the text (`t`) and the names GitHub reads in it (`gh`). It renders with `cmarkgfm.github_flavored_markdown_to_html(t, options=CMARK_OPT_UNSAFE)`, collects the rendered text nodes outside the tags above with `html.parser`, and runs the patterns on each node by itself.
  3. A throwaway Blood test in `pkg/tools`, whose tests may read files, reads the lines. For each it lists `notifies([t], Forge.GitHub)`, lowercased, and records every name of `gh` not in that list, with its text.
  4. Comparing `notifies([], Forge.GitHub, [t])` too (the raw text with no mask) tells a miss the mask caused from one of how a name is cut.
  5. Delete the test before committing.

## GitLab: merge requests from a landing, and merging them

The forge of the person's Git login decides: a GitHub login makes a pull request and a GitLab
login a merge request, through the same routes, states, operation ids and commands (`mend pr`,
`mend land --pr`, `--show`, `--merge`, `--list`). A row says which (`forge`, migration 21), and
its `number` is GitLab's `iid`, said `!12` where GitHub's is `#12`; `mend pr --merge --pull`
takes `#12`, `!12` or `12`. Every word names the forge.

- **The project** is the repository URL's whole path, of any depth (`group/sub/app`), URL-encoded
  as GitLab's `:id`. A GitLab served under a path of its host (`host/gitlab/...`) is refused when
  the login is connected, in words: the login's host is what the proxy's binding, the consent
  rule and the address guard compare, and a path there would loosen all three (SLNT-1798).
- **The requests** (`pkg/forge/src/mr.blood`, REST API v4) carry the token in `PRIVATE-TOKEN`
  alone, through the server's address guard as GitHub's do: `GET /projects/:id` (its default
  branch, `merge_method` and `squash_option`), `GET /projects/:id/merge_requests?state=opened&
  source_branch=&target_branch=`, `POST /projects/:id/merge_requests` (`remove_source_branch:
  false`), `GET .../merge_requests/:iid`, and `PUT .../merge_requests/:iid/merge` with `sha` (the
  head the person saw), `squash`, and `should_remove_source_branch: false`. Mend never asks for
  `merge_when_pipeline_succeeds`, `auto_merge` or a merge train.
- **A squash GitLab did not do is said.** A squash asked of a project whose `squash_option` is
  `never` is merged without one, and GitLab answers 200 `merged` (`squash_commit_sha` null, a
  merge commit). Mend asks only the ways it last read the project allows, so this takes the
  project's option changed between that read and the merge. A squash merged with no squash commit
  says nothing of why, though: one commit may have nothing to squash. So in that case alone
  (`forge.gl_squash_skipped`) the project is read once more, after the merge, and only when its
  ways no longer hold `squash` does the person read "merged, without a squash: the project no
  longer allows one" (`forge.gl_squash_words`); else nothing, nor when it cannot be read. Mend does
  not read the project again before each merge.
- **The branch it goes into is asked first.** GitLab makes a merge request into a branch that is
  not there (CE 18.0.1 answered 201, `preparing`), where GitHub refuses one (422). So before one is
  made, `GET /projects/:id/repository/branches/:branch`, the name one URL-encoded segment
  (`feature%2Fx`), with the same login and through the same guard. A 404 says the branch is
  missing only because the project was read a moment before with that login: the person reads
  "there is no branch trunk on GitLab to merge into: name another with --base", and nothing is
  made. Any other answer holds nothing up: the merge request is asked for, and GitLab says what it
  says.
- **Only the project's own branch.** A project's list of merge requests holds those into it from
  a fork too, and anyone who may fork it can open one from their own `mend/fix`. GitHub's ask
  names `owner:branch`, so it cannot; GitLab's names the branch alone. A merge request is the
  session's only when its `source_project_id` is its `target_project_id` (which, in the
  project's own list, is the project): a fork's is skipped when the open ones are found, refused
  as made, and refused on every read by its number, so a number read again is still ours. One
  that does not say where it is from is not taken.
- **Someone else's commit at its head**, on both forges: `PullRequest.pushed_since` compares the
  head the forge last gave with the commit of the session's newest landing that pushed to the
  branch, each time it is shown, so a refresh never clears it, a push made later is caught, and
  the next landing ends it. Only a head read after that landing pushed is judged (`head_read_at`,
  migration 21, set only when the forge gives a head): the session's own new push, not read yet,
  says nothing, and a failed refresh does not count as a read ("its head on GitLab is …, not … that the session's last landing
  pushed: someone pushed to the branch since, so look at what it holds before you merge it").
  `mend pr --list` and `--merge` print it; it is not `why`, which a refresh that went well clears.
- **The ways.** A GitLab project has one method (`merge`, `rebase_merge`, `ff`), which Mend calls
  `merge`, `rebase_merge` and `fast_forward`, and squashing beside it as `squash_option` allows:
  `always` leaves `squash` alone, `never` the method alone, any other both. GitHub's stay `merge`,
  `squash` and `rebase`. A pull request's `ways` give each with its words (`way_words`): "with a
  merge commit", "squashed into one commit" (on GitLab, "…, then a merge commit" when its method
  is `merge`), "fast-forward, with no merge commit" and so on, the same shape for both forges so
  the console has one path; `methods` keeps the codes alone.
- **Merging**, read first as on GitHub, then:
  - `locked` is GitLab in the middle of a merge of it: back to open, "GitLab is merging it
    already", and never asked to merge it again; a refresh while it is
    locked says "GitLab is merging it now";
  - `checking`, `unchecked`, `preparing` and `approvals_syncing` are GitLab still finding out:
    neither mergeable nor blocked, so it is read again in five seconds, within its ten minutes,
    "GitLab is still checking whether it can be merged", and asked only once GitLab knows;
  - a `detailed_merge_status` that is not `mergeable` (approvals, its pipeline, discussions, a
    rebase it needs, conflicts, a draft) puts it back to open with GitLab's reason in a person's
    words, and nothing is asked of GitLab; Mend never rebases it for you;
  - a 200 whose state is not `merged` (a merge GitLab took and did not do) is said as that, back
    to open: never taken for a merge, never asked for again by itself;
  - 409 is the branch moved, 406 conflicts, 405 and 422 "GitLab won't merge it yet", each in words;
  - merged is the commit on the target: `merge_commit_sha` (a squash is its parent), else
    `squash_commit_sha` (squashed and fast-forwarded), else the head.
- **Refusals** as GitHub's, each in GitLab's words: 401 (connect it again), 403 with
  `insufficient_scope` (a token with the `api` scope), 403, 404, 429 with its `RateLimit-Reset`
  or `Retry-After`, a redirect never followed with the login, and 5xx tried again.

### Answers the stand-in gives, and where they come from

`apps/mend-egress/testdata/internet.py` answers GitLab's v4 API as its merge requests
documentation gives it: `iid`, `web_url`, `state` (`opened`, `closed`, `locked`, `merged`),
`sha`, `target_branch`, `detailed_merge_status`, `merge_commit_sha`, `squash_commit_sha`; 409 for
a merge request open for the branch already; for a merge 405 (it cannot be merged now), 409 (the
`sha` is not its head) and 200 with the merge request. Approvals (`not_approved`) are GitLab's
paid editions only: CE cannot say it.

### What a real GitLab CE answered

GitLab CE 18.0.1 (revision `7f42fade2b3`, the image `gitlab/gitlab-ce:18.0.1-ce.0`), asked on
2027-01-01 by `tooling/gitlab-ce/capture.py` in a job of draft #2356, each answer read through
`pkg/forge` by a test tagged `gitlab-ce`, which passed (the run, 53056679664, and its
`gitlab-ce-answers` artifact; the draft's comment lists them). Its `external_url` was https
behind plain HTTP, so every `web_url` was https, as Mend takes them.

- `GET /user`: 200, the token's account. `GET /projects/:id`, a project three deep by its
  encoded path: 200, its default branch, `merge_method` and `squash_option` (`never`: merge alone).
- A fork's merge request from its own `mend/fix`: listed for the branch with its
  `source_project_id`, never taken; read by its number, refused; beside the session's, only the
  session's is found.
- Made: 201, `preparing`, then `checking`, then `mergeable`. After a push, `unchecked` read through
  the list stays so; read alone by its number it goes `checking`, then `mergeable`: Mend reads it
  again by its number.
- A second for the branch: 409 "Another open merge request already exists for this source
  branch: !2". Into a branch that is not there: **201**, made (`preparing`), so the branch is asked
  first: `repository/branches/main` 200, `branches/feature%2Fx` 200, `branches/trunk` 404 "404
  Branch Not Found".
- Merge: a head that moved, 409 "SHA does not match HEAD of source branch"; a squash, 200
  `merged` with `merge_commit_sha` and `squash_commit_sha`; a squash of a project whose
  `squash_option` is `never`, 200 `merged` with no squash (`squash_commit_sha` null). That merge
  request had one commit, so its null may come of either; what CE puts in `squash_commit_sha` for
  a squash of one commit in a project that allows one is not confirmed.
- Refusals: 401 "401 Unauthorized", 403 `insufficient_scope`, 404 "404 Project Not Found".

### Tests

- `pkg/forge` `mr_tests`: a project named by its whole path and a sub-path GitLab refused; the
  asks (URL-encoded, the token in its header alone, never a train or a pipeline); the ways and
  their words; a merge request read open, merged, closed or locked, with why GitLab will not merge
  it; a fork's never taken, listed first, made or read again; still checking read as neither;
  made, open already, no such base; merged only when GitLab says merged, as the merge commit on
  the target, and each refusal's words. `pulls_tests`: GitLab's ways are ways in `choose_method`
  too. `apps/mend-server` `pulls_tests`: a head that is not the commit the landing pushed is said.
  The fork, still-checking and merge-commit tests were seen failing before their fixes.
- `gitmr_e2e_tests` (`db`) against the stand-in, on a project in a subgroup
  (`private/team/app`): the login checked with GitLab; a fork's merge request from its own
  `mend/fix` listed first and never taken, the session's made beside it; the preview's words
  sent, no trailer; open as `!2` with its ways and their words, its head the landing's (no
  `pushed_since`); GitLab's `not_approved` said in words with no merge
  asked; `locked` said with no merge asked; a 200 that did not merge said as that, asked once; a
  push on GitLab after the person looked caught, and said in `pushed_since`, still after a refresh
  that went well; GitLab still checking waited for, with no merge
  asked; then squashed at the head seen, its branch kept, merged as its merge commit;
  each step in the record, in order; and the token, in both its Basic forms, nowhere it may not
  be, the workspace included.

### Repository addresses: https alone

A workspace reaches its project's repositories over https, through its proxy, and has no SSH client
(the base image holds none, and nothing but the proxy leads out). So an SSH address, git's short
`git@github.com:o/r.git` or `ssh://…`, could never be cloned, under any policy: every session of
such a project failed with git's own "cannot run ssh". A project is now refused one with the address
to use, filled in: "Mend reaches repositories over https. Use https://github.com/o/r.git instead."
(`api.ssh_problem`, in `ProjectDraft.problem`, which the API, `mend project add` and the console all
go through). A project made before this keeps its address, and its clone says the same words at
once (`bring_code`), never git's. A local path, and an address with `://` that is not SSH, are never
read as one.

## 6: a project's network policy, from the server

A project's network policy is held by the server and sent to each workspace's proxy as a whole
document at a revision, in place of the node's `--access` and `--allow`. **Standard**: the public
internet, never a private, metadata or host address. **Restricted**: only the hosts listed, with
what every workspace keeps whatever the policy says: its agent's brokered login on its own host and
port, its Git logins' hosts for their fetches, and its project's repositories, fetched. Only the
organization's owners change it, signed in, never by key; anyone who sees the project reads it. A
change reaches running workspaces at once, and what it no longer allows is closed. A proxy keeps its
last policy while the server is away and fails closed if it never had one. A refused host is said in
the session, with how an owner allows it.

Most of the enforcement is the proxy's already: it takes a whole policy at a revision and refuses one
behind its own, answers 503 `not_initialized` until it has one, refuses all but Standard's open
traffic once its lease lapses, and closes every open connection the policy no longer allows
(`still_allowed`). The pieces are the server's rows, the way from the server to the proxy, and
saying what happened.

1. **6a: the rows, access and `GET`.** Migration 20, `network_policies` (below). No write route:
   one that nothing enforced would be a policy that does not hold.
2. **6b: the policy reaches the proxy, and says it did.** `PUT /projects/{id}/network` and the
   CLI's writes, with nodeproto `Network` (a new protocol version: a node too old for it is never
   given a Restricted project's workspace, and is told why), `network.json` beside each workspace
   (written beside and renamed; one that cannot be read is no policy, so the proxy fails closed
   and the session says so), one pure `apply(stored, incoming)` with a model, one counter the node
   owns for the proxy's revision, and an acknowledgement once the proxy swapped a revision in and
   its sweep ran. `GET` then says how many running workspaces are on the current revision, and
   which are not and why. The model covers the acknowledgement: the server never shows a revision
   as in effect that a proxy is not on.
3. **6c: what Restricted keeps.** The project's repositories as fetch-only rules, and the proof that
   a Restricted session with no list at all (its agent on an API key at a custom endpoint and
   port) runs a turn, saves and comes back on another node. Its turns are the stand-in agent's, so
   it proves that the policy, the saves and the move hold under Restricted, not that the real
   Codex or Claude Code works without the hosts of its own that Restricted refuses: that waits for
   someone to see it with a real login.
4. **6d: a refusal a person can act on.** The proxy's 403 words, a bounded tally of refused hosts,
   `Refused` from the node and the session event `network.refused`. A host the agent named is shown
   only when our own parser reads it as a host name or an address, lowercased and bounded; otherwise
   "a name that isn't a host".

### 6a: the rows, access and `GET`

- **`network_policies`** (migration 20): `project_id` (its key, gone with the project), `mode`
  (`standard` or `restricted`), `hosts` (jsonb, `[{"host", "ports", "paths"}]`, at most 256),
  `revision` (from 1, grown by every change and never used again), `changed_by`, `changed_at`. No
  row is Standard at revision 0.
- **Access** (`pkg/access`): `ReadNetwork`, anyone who sees the project; `ChangeNetwork`, an owner
  who sees it, and only signed in (`needs_sign_in`): a wider policy is a way out of every workspace
  of the project, so a stolen key must not open it. `docs/blood-access.md` has both rows.
- **`GET /projects/{id}/network`** (route 66): `NetworkPolicy` `{project, mode, hosts, revision,
  changed_by, changed_at}`. Hosts the store holds that do not read are an error (500
  `unreadable`), never a policy with none.
- **`mend project network <project> [--json]`** says it: Standard, or Restricted with each host,
  its ports and its paths.
- **Tests**: the access table and its walk (`access`), the store's read with its own grant only and
  the row's checks (`db`), the view and the CLI's words (plain).

### 6b: the policy reaches the proxy, and says it did

- **Changing it**: `POST /projects/{id}/network` (route 67) takes the whole policy and the
  revision the asker read, `NetworkDraft {mode, hosts, revision}`. 409 `stale` when another change
  came first. The API has only `GET` and `POST`, so it is not the `PUT` of the plan, and it takes no
  operation id (those are for a fixed list of requests, `docs/blood-api.md`). The revision is what
  makes a retry safe: one whose first try took effect is refused as stale, and the CLI says to read
  again. Each host is checked by the proxy's own rules, `egress.allow_rules`: exact, lowercase, no
  wildcard, ports 1-65535, canonical paths, each host once, at most 256. The store sets it under the
  project's lock and decides `ChangeNetwork` again there, writes `project.network_changed` to the
  audit log (mode, how many hosts, the revisions, never a host), and kicks the engine.
- **On the wire**: nodeproto 12. A node of another version cannot connect at all: the codec refuses
  its first message and the server says "it speaks node protocol version 11, not 12", so an older
  node is never given any workspace, a Restricted project's or another. `ToNode.Network {session,
  serial, mode, hosts}` carries the whole policy at a serial, the revision and 1, so the Standard
  every project starts with is 1 and is given like any other. `ToServer.NetworkAt {session, serial,
  why}` says what the proxy is on, or why it could not be given its policy. The hello's `Mark`
  carries the serial in effect.
- **The engine** sends a session its policy before its turn's `Run` (the workspace is launched
  with it, never without one) and, every 500 ms, to every channel whose sessions' projects' revision
  moved, read in one query. What each node says goes to the Hub; a channel that closes takes its
  word with it, so only what a node said on a channel open now is shown in effect.
- **The node** holds the newest policy it was given (`session.NetHeld`, one pure `apply`: a policy
  at or behind the one held changes nothing, and so does a proxy's answer for one since replaced),
  and gives it to the proxy at once, with the logins it is known to hold (or none, when it does not
  know them yet: they are given again when they come), and says it is in effect only once the proxy
  answered, which it does after it swapped the policy in and its sweep closed what it no longer
  allows. `pkg/session/src/network_tests.blood` explores it whole, with the server's stale sends,
  the channel's drops, the node's and the proxy's restarts, and proves the server never shows a
  revision in effect while the proxy is on another policy, and that what the node holds never goes
  back; each of its two planted bugs (taking an equal or older policy, saying it is in effect before
  the proxy is on it) is caught by name.
- **The proxy's revision** is the node's own count for each workspace, kept with the policy in
  `network.json` beside the workspace's record (written beside and renamed, before the proxy is
  given it): the higher of that count and the proxy's own, and 1. It replaces `REVISION` and the
  login version, two counts that could meet. A proxy that starts again is given what
  `network.json` holds; one that cannot be read is no policy, so the proxy is given Restricted with
  nothing allowed, and the node says why (`unreadable`).
- **What a node already holds** is read from the workspace, never assumed: `Runtime.network_at`
  gives the serial in `network.json` and whether its proxy still answers at the revision it was
  given, reading two files and asking one socket, never the runtime. The hello learns which
  workspaces are here and which run from one `Runtime.list` (one `docker ps`), asks nothing of a
  session whose workspace is not here, waits at most 250 ms for each proxy and 3 s for all (the
  server waits 10 s for a hello; past the budget a session says 0, and the server sends the policy
  again). With 200 workspaces on a desktop, the 200 `docker inspect`s the hello made before took
  1.7 s and the one `docker ps` 130 ms; the proxies' health then had 2 s each and no budget. The
  hello's `Mark` says it (`network`, `running`), so a
  channel that drops with both programs up is shown current again at once; a policy that comes
  again is answered with what is in effect; and a slot that starts again takes it as held, so a node
  that restarts gives its proxy nothing it is on, and a running agent keeps its login.
- **A changed policy and the logins**: when the logins the proxy holds are not all known yet (just
  after a node restart), a changed policy waits for them up to 5 s (`net_waits`), as they come just
  before it on the same channel, then goes without them, and they are given again when they come.
- **Before every turn**: the engine sends the policy with each `Run`, whatever its channel's record
  says (`ensure_network(.., always: true)`): the node may have let the session go since (a stop, a
  removal, a slot given back), and one it holds already is answered with what is in effect.
- **Only a launch waits for it.** A workspace already on the machine goes on with its own
  `network.json`, server or no server, so a turn in progress, or one sent and not yet given,
  survives a node's restart. A workspace to be launched with no policy in memory asks
  (`NetworkAt {why: "no_policy"}`): the server sends it at once and the session waits with
  `network_policy` (`api.Waiting`), the turn kept; only after a minute with none does it fail. One
  launched again without a policy in memory starts closed (Restricted, nothing allowed), and is
  given the policy it holds once the slot has it. The paths to that check, and what covers each:
  a node restart in a turn and with a question open (the `agents` and `vm` crash suites, which kill
  the node at random moments of a turn), a stop and the idle stop (`retention`, and this piece's rig
  test: stopped, changed, prompted), a removal (`removal`, `removal-vm`), a move from another
  machine and a restore (`resume`, `resume-vm`, `recover`), and a drain (`machines`).
- **A proxy that no longer holds it**: every 5 s a slot asks `network_at` whether its proxy is still
  on its policy, from its record and its proxy's health, never the runtime. One that answers at
  another revision (started again, by `tend`), or a `network.json` that turned unreadable, is
  `ProxyGone`, and the slot gives the policy again at once, saying why; one that is down says
  nothing until `tend` starts it again.
- **A change reaches a workspace whose agent is up within seconds**, in a turn or between turns:
  the slot gives it from the loop that reads the agent (`pump_run`) as from its idle loop. Until
  this was found by the rig test, a change waited for the agent to go idle (about 30 s in CI). The
  rig test bounds both: 10 s idle, and 10 s mid-turn with the turn still running.
- **Never for a workspace being removed.** The engine sends the policy before a turn only once the
  turn's ask is open, so a prompt that waits for a removal of the workspace sends nothing; and a node
  starts a slot for a policy alone only for a workspace on the machine with no removal being acted
  on (`net_wakes`). Before both, a prompt that raced a removal sent the policy on each of the
  engine's rounds, and each woke a slot of the session the remover was letting go (`removal`,
  `removal-vm`: the node removed it twice).
- **A person's Interrupt, or a stop, ends the wait for a policy at once**: the slot launches nothing
  for a turn that has ended.
- **`serve` takes no `--access` or `--allow`**, and says the policy is the project's. `mend-node run`
  keeps them.
- **`GET`** says how far it reached: of the project's running workspaces (`workspaces`), how many
  are on it (`current`), how many sessions are asleep (`asleep`: each starts on it), whether more
  than 500 were there to count (`more`), and for each running one that is not on it, why: "on mac-mini, which is not connected:
  it keeps the policy it had until it is", "whose proxy did not take it: ...", "which has not said
  it is on it yet". `mend project network <p> set standard|restricted [HOST...]`, `allow HOST` and
  `remove HOST` (`host[:port[,port]][/path]`) change it, signing in when the key is refused, and
  print it with how far it reached.
- **Tests**: the model (plain); the host check, the CLI's words and parse, the codec's bounds, the
  proxy's document with rules and closed (plain); the change under its grant, the stale refusal and
  the audit (`db`); and on the rig (`db`, CI only, as it kills and starts the server and the node), a
  running workspace on Standard, the key refused, Restricted set signed in and said in effect within
  10 s with a fetch from inside refused; the channel dropped with both programs up and the workspace
  shown current again with nothing given again; its `network.json` made unreadable and given again
  within 30 s, the fetch still refused; the refusal kept with the server away and the node
  restarted, nothing given again, and said in effect once the server is back. the session stopped, its
  policy changed, and its next prompt completed on the new one. Each action of the model names the
  function it stands for, and a node that lets a session go while its channel stays up is one of
  them, with a planted bug (`run_if_changed`: the policy sent before a turn only when the channel's
  record differs, which CI found) caught by name.

### 6c: what Restricted keeps

- **The project's repositories cloned with no login** (`forge.plan` says `Anonymous`: a public
  one, or one its owner said to clone without) get a Git binding with no login: one for each host
  and port, each repository once as the forge tells them apart (`anon_lends`). They go with the
  lent ones in `ToNode.Git`, and their URLs are in the lends' key, so a repository added to the
  project or removed reaches the proxy as a changed login does, before the next `Run` and on the
  engine's sweep.
- **Only where the policy would refuse the fetch.** The node gives the proxy a binding with no
  login only under Restricted, and only with the repositories no rule of the policy covers, asked
  for each repository with the proxy's own path check (a prefix): both of a fetch's requests under
  one rule's paths, or a rule of the host with none, a project's rule or a node's own `--allow`
  host (`runtime.access_covers`, `proxy_git`). An owner who lists `github.com` with the paths of
  one of two repositories leaves the other's binding in place. Under Standard, or where
  the owner listed the host, the workspace keeps what it does there now: a person's own token, a
  push. The bindings and the policy are in the one document the node gives the proxy, so they
  change together.
- **What such a binding opens.** A binding may hold no login (`authorization` ""). Several may
  share a host and port when no repository is in two of them, compared as the forge compares
  them: case, and a trailing `.git` (`git_repo_key`). So an owner's login for one repository and
  none for another they said to clone without never meet. A fetch is matched across every binding
  of its host and port. A binding with no login takes the workspace's own `Authorization` off its
  fetches, so it opens them and nothing more, and refuses a push to its own repositories alone
  (`git_push_refused`): elsewhere on the host the rules decide, as they would with no binding, so a
  person's own push to a repository the owner listed by path goes on. A binding with a login
  refuses every push to its host, as before. Under Restricted a private repository fetched with
  the workspace's own token is refused for that reason: connect a Git login (6d's words say so).
- **What it does not hold.** As for the lent bindings, the path, the query and the method of a
  fetch are held, not its other headers or its body: a `POST git-upload-pack` body reaches the
  forge, for a repository the project names, and no one else.
- **An SSH address** (`git@host:o/r`) is no binding: `forge.repo_url` reads `https://` alone.
  It never worked in a workspace either way, under Standard too: the image has no `ssh` client, so
  the clone fails at once with git's "cannot run ssh". Saying so when the repository is added to
  the project is a piece of its own.
- **A repository that moved** (a forge's 301 to its new name) is refused at the new path, which no
  binding names; 6d says that it moved.
- **4.2a's words:** a refused host is said in a person's words, naming what they typed and never
  the proxy's own list (`host_refusal`): "*.example.com is a wildcard: name each host instead".
- **Tests:** `pkg/egress` (a binding with no login, two on one host, overlap refused however
  spelled, the lookup across them), `pkg/runtime` (`proxy_git` under Standard, Restricted, a
  listed host, another port, a node's own hosts), the server's (`anon_lends`, `host_refusal`),
  and `restricted_e2e_tests.blood` (`db`, CI only) on the stand-in forge with no Git login
  connected. It has three projects on one public repository: Restricted with nothing listed, which
  clones, fetches with the workspace's own `Authorization` taken off as the forge saw, and refuses
  a private repository with the workspace's own token and the public internet; Restricted with the
  forge listed, where the workspace's own token fetches a private repository and reaches the forge;
  and Standard, which fetches with it as before, a push never refused by the proxy.

### 6d: a refusal a person can act on

- **The proxy counts what it refused** (`egress.Tally`, `pkg/egress/src/refused.blood`): by host and
  code, at most 64 hosts; when full, the one that changed longest ago goes (the node's cursor
  read it), so a new host is always seen. Each refusal is noted where every connection ends
  (`finish`). A host is kept only as `normalize_host` reads it, lowercased; any other name the
  workspace sent is kept as none, never its bytes. Only what someone can act on is counted:
  `not_listed` (an owner can open it), `never_reachable` (`blocked:*` alone: no policy opens it),
  `path_not_listed`, `not_a_git_fetch` and `git_push_refused`. A connection a policy change closed
  (`revoked`) is counted as what its next try is; a name or port that does not match its
  connection, the DNS port and a secret out of scope are not counted. Under Restricted the proxy
  asks the list before it looks at an address, so an address no policy opens is refused as not on
  the list; it is counted as `never_reachable` by the same check that gives `blocked:*`
  (`counted_reason`), never with advice that cannot work. A name is left `not_listed`: where it
  resolves is not asked. A test holds a row for every
  reason the proxy has, so a new one cannot fall into the wrong words. The admin socket serves it
  from a cursor (`GET /v1/refused?since=N`).
- **The node relays it.** On the slot's own look (every 5 s, in `pump_run` as in its idle loop) it
  reads what is new (`runtime.refused`; a proxy that started again counts from 0, and is read
  whole) and sends `ToServer.Refused` (nodeproto 16: a move's `detail`), at most 32 hosts a message. It marks a host
  the session's own agent calls by itself (`agent_own`, from `agent_hosts.blood`). A refusal may go
  unsaid across a node's or a proxy's restart.
- **Two answers the proxy reads** (`Policy.git_answer`), which it does not refuse: they reach git
  as they are, and are counted. A 401 to a fetch that went through a binding with no login is
  `git_login_needed`: "a repository on <host> needs a Git login, or doesn't exist: check its
  address, or connect a login for <host>.", with `mend connect github|gitlab` as its command where
  the host's name says which. A 401 to a lent login is the server's to see, with the forge. A 301
  or 308 to a bound repository's `info/refs` is `repository_moved`, its new address read from
  `Location` by `moved_address`: only `https://`, no login in it, a host the parser reads, a path of
  letters, digits and `-._~/` with git's `/info/refs` and the query taken off, at most 256 bytes,
  or none. Under Restricted: "the repository moved to <address>. An owner can allow its new address
  in the network policy until the project's address can be changed.", with the owner's command for
  that repository's path alone (`mend project network <p> allow <host>[:port]/<path>/`): a rename
  on a forge is the same host with another path, and allowing the host whole would open all of it.
  Under Standard, where git follows the move by itself and only a lent login may not: "the
  repository moved to <address>; this project still has its old one.", with no command. Both to be
  worded again when a project's address can change (SLNT-1799). The address is in the session's record alone, as a
  host is.
- **The server says it** as `network.refused` (`docs/blood-api.md`), the sentence and its command
  apart (`command`), so `mend` prints the command on a line of its own and the console shows it to
  copy: once for each host and code in
  a turn, outside a turn once until the next, an agent's own host once in the session, and at
  most 20 in a turn, then one `more` for that turn, with no bound for the session: one that lives
  for weeks says a new refusal in each turn. Only the node the session is placed on writes it.
  What a session has said is kept in memory, dropped when it moves to another machine and, on
  the engine's rounds every ten minutes, when it is deleted or on no machine: a server that starts
  again may say a host once more. The
  host is in the session's record, which those who see the session read, and in no log, metric or
  export: the server's record says how many it said, never which.
- **What the agents call by themselves** was measured (`tooling/agent-hosts/measure.sh`, not in
  CI: each agent as Mend runs it, no network, a proxy that refuses everything): Claude Code 2.1.358
  calls `api.anthropic.com` alone, and none at all with `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1`;
  Codex 0.180.0's `app-server` calls `api.openai.com`, `chatgpt.com`, `api.github.com` and
  `github.com`, and its `analytics.enabled=false` changes none of them, so it is not set.
  `DISABLE_AUTOUPDATER=1` changes nothing either, and the image's `claude` is root's, so Claude
  Code cannot update the copy Mend starts: not set. Under Restricted only, Claude Code is started
  with `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1`, unless the person set it: there its own
  traffic is refused anyway. A policy that changes under a running agent takes effect at its next
  start. Under Standard each agent goes as its maker ships it.
- **Tests:** the tally, its bound, cursor and hosts that are not one (`pkg/egress`); `Refused`'s
  bounds (`pkg/nodeproto`); the words for each code, with the command only where one helps
  (`pkg/api`), and the command parsed by `mend`'s own `network_change` (`apps/mend`); what the
  server says, once per turn, an agent's own once per session, the bound per turn, and a session
  of a hundred turns still saying what is new (`apps/mend-server`); the console's note, in the
  server's words with the host's own case, warning or quiet for an agent's own (`web`);
  only the placed node writes (`pkg/store`, `db`); the table and the switch (`apps/mend-node`); and
  a rig test (`db`, CI only): a Restricted workspace's refused fetch said once with the owner's
  command, a metadata address said as never reachable with none, nothing more before the next
  turn, and the host in neither the server's log nor the node's. For the two answers:
  `git_answer` and `moved_address` with a row for each form (`pkg/egress`); the proxy against the
  stand-in, a 401 and a 301 counted and a clone that works not (`apps/mend-egress`, `egress`); and
  a rig test (`refused_git_e2e_tests`, `db`): a Restricted project's private repository and moved
  one, each said once in its words, the command apart, and the new address in no log.

## PR 5: a pull request on GitHub from a landing

`mend land <session> --pr [--base B] [--title T] [--body TEXT]`, or `mend pr <session>` for the
last landing that pushed, asks GitHub for a pull request from the landing's `mend/<name>` into
`--base` or the repository's default branch, with the Git login of the person asking, decided as
a landing's push is (`push_decision`: 409 `git_login`, `git_consent`, `git_without`).
`mend pr <session> --list` lists them. Migration 18 (`pull_requests`). A GitLab login makes a
merge request instead ("GitLab", below).

- **A row of its own**, asked (`POST /sessions/{id}/pull-requests`, with an operation id) and
  moved by the pushers, never an API worker: `asked`, then `open`, `refused` or `failed`, and
  later `merged` or `closed`. Each move happens once, from the state it was read in, with
  `pull_request.changed` in the same transaction.
- **Only an open one is the one there.** One asked or open for the session's branch into a base
  is the one there (a unique index on those rows), so asking again, or a server started again,
  never makes a second. One asked into the default branch, before GitHub said which that is, is
  the one there for any base, and any is the one there for an ask into the default branch, so
  `mend pr` and `mend pr --base main` moments apart are one. Should two live rows meet anyway when
  GitHub's answer names the base, the open one is the one there and the other is settled as it
  (`refused`, with its number, saying so), never a second live row or a database error. A closed
  or merged one is never the one there: the session works on, lands to the same branch, and a
  new ask makes a new pull request.
- **Find before make**, on GitHub too: the open pull requests from the branch into the base are
  read first (`GET /repos/{o}/{r}/pulls?state=open&head=o:branch&base=b`), and one is made only
  if there are none. A 422 "A pull request already exists" reads them again.
- **Its title and body** are the landing commit's subject and the rest of its message, which the
  push made public already: never the session's title, prompts or anything of the server.
  `--title` and `--body` override them, and the command says what it sent. A body sent as `""`
  (`--body ""`) is no description: GitHub allows one, and only an absent body gets the words.
- **Read again when someone looks.** No webhooks: `GET .../pull-requests` marks the open ones
  looked at, and a pusher reads each again from GitHub at most once a minute, with the asker's
  login, moving it to `merged` or `closed` when GitHub says so. A login gone keeps the row's last
  state, saying when it was read and why it is not read again.
- **GitHub's answers** (`pkg/forge`, `pulls.blood`): 401, 403 (single sign-on, a rate limit,
  primary or secondary, or no access), 404, 422 (one open already, no commits between, no such
  base), a repository that moved (301, the push's words) and the rest each have words of their
  own; no answer's body is shown.
- **Waiting as GitHub asks.** A row keeps a time before which nothing is asked of GitHub for it
  (`not_before`). A rate limit waits for `Retry-After`, else until `x-ratelimit-reset`, else a
  minute, always between 30 seconds and an hour (`forge.wait_secs`), and holds every live pull
  request of the same asker as long, for the limit is their login's. GitHub out of reach, an
  answer that does not read, or a step the server's own store could not keep waits 30 seconds.
  Each says why and when it is tried again, and reading open ones waits the same way.
- **An ask ends.** One still asked after an hour of trying fails at its next try, saying what
  the last try met and to ask again; a rate limit's own time is waited out first, for the row is
  not tried before it.
- **The same guard and login handling** as a check: GitHub's API is reached through `objstore`
  under the address guard, with the login opened from its seal for the request alone.

### Answers the stand-in gives, and where they come from

The stand-in's GitHub API (`internet.py`) follows the REST documentation, version 2022-11-28, for
`GET /repos/{owner}/{repo}`, `GET /repos/{owner}/{repo}/pulls`, `POST /repos/{owner}/{repo}/pulls`
and `GET /repos/{owner}/{repo}/pulls/{number}`. What I could not confirm there, so is from
knowledge of GitHub rather than its documentation:

- the exact message of a 422 for one open already ("A pull request already exists for
  owner:branch.") and for no commits ("No commits between main and branch"), which are matched
  by their words;
- the `field: "base", code: "invalid"` error of a base that does not exist;
- the `X-GitHub-SSO` header on a 403 for single sign-on;
- `merged` on a single pull request's answer and `merged_at` on the list's, both read.

### Tests

- `pkg/forge` `pulls_tests` (8): the repository from its URL; the requests (encoded, the login in
  its header alone); the repository's answer; only open pull requests are found, and a merged one
  reads merged; making one (made, open already, nothing to pull, no such base, the rest); every
  refusal in its own words, never the body, and a moved repository in the push's; a rate limit
  waited out from `Retry-After`, `x-ratelimit-reset` or neither, within the floor and the
  ceiling; the title and body from the commit message alone.
- `pkg/store` `pullrequests_tests` (`db`, 2): asked once while one is asked or open; someone else
  may not ask; each step once, with its event; read again only once someone looked and the bound
  has passed; a closed one lets a new one be asked; one that must wait is not tried before its
  time. And `mend pr` with `mend pr --base main` moments apart, either way about, are one; rows
  that meet anyway are settled as the open one, with its event, never an error; a rate limit holds
  every live pull request of the asker; an ask's age.
- `apps/mend-server` `pulls_tests`: a wait in words; and (`db`) a step the store cannot keep
  waits, says so and leaves a `db.error` record, and is not due again at once.
- `gitpull_e2e_tests` (`db`) against the stand-in: none before a landing; asked under an operation
  id, the same answer again; open on GitHub as #1, titled from the landing commit, with nothing of
  the session's words or the server; asked again, the open one found; closed on GitHub, read so,
  and a new ask makes #2 with the title and body given; merged on GitHub, read so; the session's
  events; no part of the login in the server's log.

## PR 7: the token found nowhere it may not be

The made-up login of the lend rig (`LEND_TOKEN`, and its Basic form as git and the proxy send
it) is searched for by `gitexport_e2e_tests` (a landing, then an export of a stale workspace to
the forge) and `gitmerge_e2e_tests` (a landing, its pull request's preview, the pull request and
its merge, each refusal on the way), on the scanner of #2334 (`testdata/secrets_scan.py`), with
`gittoken_tests.blood`:

- **Throughout:** every process's command line, read every 50 ms from before the login is
  connected; and the server exports to a stand-in collector of its own.
- **At the end, outside the workspaces:** the server's and the nodes' logs, `/metrics`, every
  export body, and every file the rig made: the server's store (its repositories and their
  config, export bundles), the nodes' state and the proxies' files. Not the stand-in forge's,
  which keeps the token and was sent it, as a forge is.
- **In each workspace** (node A's and node B's in the export, the one in the merge): as root,
  every file under `/workspace`, `/home`, `/root`, `/tmp`, `/etc`, `/var`, `/run`, `/opt`,
  `/srv` and `/usr/local`, and every process's environment and command line; as the agent, its
  own environment and every file it can read there. The markers go in as base64, so the search
  puts neither the token nor its Basic form on a command line, and are removed after.
- **The saves** hold what their workspace held, compressed and sealed, so a plain search of them
  proves little: the workspace searched stands for its saves.

`docs/blood-secrets.md`'s Git logins row is corrected by what this read of the code found: the
token is plain only for a use, in the server (`gitpush`, `gitlend`, `pulls`), the node and the
workspace's proxy (in memory, set on fetches of named repositories), never in the workspace, and
never written (`egress.json` holds none). Neither test runs here: they kill what they start.

## PR 6: what a pull request says, and merging it

`GET /sessions/{id}/pull-requests/preview?landing=&base=` (ReadSession) says what an ask would
send, before anything is asked (`PullRequestPreview`: `landing`, `head`, `base`, `title`, `body`,
`from`, and `forge`, which the Git login that would make it decides); `mend pr <session> --show` prints it. `POST /sessions/{id}/pull-requests/merge`
(`MergePullRequest`, with an operation id) merges an open one, `{pull, method, head}`; `mend pr
<session> --merge --head <commit> [--method M] [--pull N]`: only at the head the person
saw, which `--show` prints with the command; without `--head` it asks in a terminal, and refuses
with no terminal (exit 2). Migration 19 (`head_sha`, `methods`, the merge's
columns, and `merging`, which is live as asked and open are).

- **The words are the agent's own.** One function (`pull_words_for`) gives both the preview and
  an ask with no title or body. It reads the agent's own commits from the commit the session
  started from to the landing's, along its first parents with merges left out (what came in with
  a branch it merged or pulled in is someone else's), in the server's repository, at most 100
  (and "and N more"), on
  an API worker with a diff slot as `/change` takes. Mend's own landing commits (the owner's, with
  the `Mend-Session:` trailer) are left out. One commit gives its subject and message; several,
  the newest's subject and a list of them all, oldest first; none, Mend's own words, with `from:
  "mend"` so the page can say they are Mend's and the person can write better ones. No
  `Mend-Session:` line is ever sent.
- **The session's owner alone** merges: a new action, `MergePullRequest`, with Land's rule
  (`pkg/access`'s table), checked again under the write's lock and again on the pusher, with the
  merger's own Git login.
- **The head the person saw.** The ask names it (`head`, the view's `head_sha`). The server
  refuses at once when its last read of GitHub's head is another (409 `moved`: "the branch moved
  since you looked"; `mend` adds "See what is there now with mend pr <s> --show, then merge
  again.", and the console its own words), and sends that same head to GitHub as `sha`, so nothing newer
  than what they saw is merged: a push on GitHub since then is a 409 there, and back to open in
  the same words.
- **A method never guessed.** A pull request keeps the methods its repository allows, read with
  the repository when it is made and on a refresh while unknown (`methods` in the view). The ask
  names one it allows, or none when exactly one is allowed; otherwise 409 `merge_method` naming
  them ("this repository allows merge and squash: name one"). When they were never read, the
  pusher reads them and refuses in the same words.
- **On the pushers, each step once** from its state, with `pull_request.changed`: the pull
  request read first (merged or closed meanwhile is that), its head checked, then `PUT
  .../pulls/{n}/merge`. 200 is `merged`, with its commit (`merged_sha`); 405 is back to `open`
  with "GitHub won't merge it yet: " and GitHub's message, printable and at most 200 characters;
  409 is the moved head; 422 "GitHub refused to merge it that way"; a rate limit or GitHub out of
  reach waits as PR 5's do, the limit the merger's login's, and holds every live pull request
  that login acts for.
- **The base the person saw.** GitHub's answer says the branch a pull request is into
  (`base.ref`), and a refresh keeps it on the row. Retargeted since the person looked, a merge is
  refused, back to open: "its base is now main", to which `mend` adds the same command.
- **A merge ends, and never happens late.** Ten minutes after it was asked it is never merged:
  - read past them (the server stopped for hours, say), it is read first, so a merge that did
    happen is found, and otherwise goes back to open with no merge asked of GitHub: "it was not
    merged in the ten minutes after you asked, so it is not merged now: ask again";
  - held past them by a wait (a limit, perhaps another pull request's of the same login), the
    pushers give it up without asking GitHub, keeping the limit's wait for the read that follows;
  - waiting on GitHub at them, it goes back to open: "GitHub couldn't be reached to merge it: ask
    again".

  Each is read again at the next look, for a merge whose answer was lost may have happened.
- **Why a merge was not done** is the view's `merge_why`, apart from `why` (a read's trouble,
  which a read that goes well clears): written by every way back from `merging` to `open` (405,
  a moved head or base, a give-up), kept through every refresh, and cleared only by a new ask to
  merge, or by its being merged or closed.
- **The console** (4.2a's PR 7) shows the preview, offers only `methods`, sends `head_sha`, and
  shows `merge_why` beside the state.

### Answers the stand-in gives, and where they come from

`PUT /repos/{owner}/{repo}/pulls/{number}/merge` follows the REST documentation (2022-11-28):
`merge_method` and `sha` in, `{sha, merged, message}` back with 200, 405 when it may not be
merged, 409 when `sha` is not the head, 422 for what it refuses. Not confirmed there:

- the exact messages, which Mend tells apart by status, not words: "Head branch was modified. Review and try the merge
  again." (409) and "Merge commits are not allowed on this repository." (422);
- that a method the repository does not allow is a 422 rather than a 405.

The stand-in does not move the base branch when it merges: nothing here reads it.

### Tests

- `pkg/forge` `pulls_tests`: the words from one commit, several, more than read, and none, never
  the trailer; the method chosen, never guessed, in words; the merge request and every answer.
- `pkg/access`: `MergePullRequest` in the table, the session's owner alone.
- `pkg/store` `pullrequests_tests` (`db`): asked by the owner alone, of the head they saw, once,
  while open, being merged the one there, merged once with its commit; one being merged that
  must wait is not due and says why; the new base kept; read again.
- `apps/mend-server` `pulls_tests`: (`git`) the words along the first parents, never a merged
  branch's; (`db`) a merge GitHub cannot be reached for waits, then ends at ten minutes, read
  again; one another's limit holds past its ten minutes ends open with GitHub not asked, the
  limit's wait kept, and one within them still waits. Each was seen failing without its fix. The base check has no test of its own beyond the
  forge's reading of `base.ref` and the store's keeping it: in the e2e a refresh may take the new
  base before the merge is asked, which is right, and makes the step a race.
- `gitmerge_e2e_tests` (`db`) against the stand-in: the preview is the agent's commit's words and
  is what an ask sends, with no trailer on GitHub; open with its head and methods; Bob refused;
  no method named refused, naming them; a head not seen refused at once; GitHub's 405 in its
  words; asked while GitHub is away and read again past its ten minutes, ended open with no
  merge asked of GitHub; a push on GitHub after the person looked caught; then merged by squash under an
  operation id, asked again the same; each step in the record, in order; no login in the log.

## 3b: an export to a URL

`mend export <session> <workspace>` of a stale workspace whose project's repository is reached by
URL. The node holds no Git login, so it sends the export's bundle to the server, which pushes it
as it pushes a landing: with the Git login of the person who asked, decided when it is asked
(409 `git_login`, `git_consent`, `git_without`) and again at the push, pinned, never forced, to
`mend/export/<session>-<n>`. Migration 17; node protocol 11.

- **The bundle's way.** The server reads a request whole and the store takes only sealed
  captures, so the node sends the bundle (at most 1 GiB) in parts of at most 16 MiB:
  `PUT /node/export/{session}/{ask}?offset=N`, on its own token, each with its SHA-256
  (`X-Mend-Sha256`). A part is taken only from the node that holds that stale workspace, while
  the export is `asked`, within the bound, with its digest right, and with 2 GiB left on the
  server's disk past it (`df`); it is written at its offset into `<repos>/exports/<session>-<n>.bundle`
  (0600, in a 0700 directory), so a part sent again writes the same bytes. The node then says
  `uploaded`, with the bundle's size and SHA-256; a file of another size ends the export at once.
- **The push**, on the pushers, never an API worker: whoever asked must still be allowed to
  export the session (asked again, as a landing asks `Land`: one who lost it since pushes
  nothing); the file's size and SHA-256 are read whole first; the bundle is taken into the project's repository of the server's with every object
  checked, as `refs/mend/exported/<session>/<n>`, and must be the commit the node said; then it is
  pushed as a landing is (the forge asked first, `branch_at`).
- **The bundle's base.** The node bundles the work without what its clone's remote branches
  hold (`--not --remotes`). The server's repository usually has them: a checkpoint's commit is
  on the agent's head, so the session's history is there from its first checkpoint. When it lacks
  them, the server fetches the commits the bundle names, by id, with the same login and pin, and
  the forge's branches only if that is refused, to `refs/mend/upstream/<session>/<n>/*`; then it
  looks again. A forge it cannot read says so, with git's reason scrubbed. A base that is still
  missing once the forge was read is said in words of its own (`EXPORT_BASE_WORDS`), never in
  git's "prerequisite commits".
- **Bounds.** Two exports to a URL under way for each person (409 `busy`), and four in all whose
  bundle is coming in or waits to be pushed (503 `busy`): one whose machine has sent nothing holds
  no disk, and exports to a path count in neither. A part the server is short of disk for (507)
  is refused for good: the node does not try it again, and the person asks again.
- **What stays behind: nothing.** The file goes on every end (exported, refused, failed, expired,
  a torn bundle), and the sweep of the server's repositories removes any file no export still
  reads. `refs/mend/exported/...` and `refs/mend/upstream/...` are deleted once the export has
  ended: nothing reads them then. A session's deletion takes both with the rest of its refs
  (`sweep_repo` removes `refs/mend/<kind>/<session>/...` of a session that is gone).
- **One that never finishes.** An export whose node sends nothing for 30 minutes ends by itself
  (`EXPORT_SEND_SECS`, read at each sweep), in words that say to ask again once the machine
  answers. The 30 minutes count from the last part that arrived (from the asking before any): a
  gibibyte at home on a slow line takes longer than that, and an upload that keeps going is never
  ended for being slow.
- **States** (`api.StaleWorkspace.export`): `asked`, `uploaded` (the server has the work and pushes
  it), `exported`, `refused`, `failed`. `mend saves` and `mend export` read them.

### Tests

- `apps/mend-node` `export_tests`: the parts cover the bundle once.
- `apps/mend-server` `exports_tests`: a part's bounds, digest and the disk's room; `df`'s answer;
  the expiry's words; a file's digest read in pieces; on real git (`git`), a bundle whose base the
  server lacks and no forge gives fails in the plain words, and with its base is taken in whole.
- `pkg/store` `placement_tests` (`db`): an upload only from the node that holds the workspace, once;
  the exports a person has under way; settling once; the expiry only of old ones, counted from the
  last part: asked long ago with a part just now is not ended, and a part from another node or for
  another ask counts for nothing.
- `restricted_move_e2e_tests` (`db`, `restricted-move`; CI's resume job, beside gitexport): 6c's
  proof. A Restricted project with nothing listed, its agent on an API key at the stand-in's
  endpoint on a port that is not 443. A turn on node A; the workspace holds a placeholder, the
  endpoint gets the key, and a public fetch is refused. Saved, node A's machine killed, and the next
  turn completes on node B with its conversation, where the endpoint is still reached and the rest
  still refused. The turns are the stand-in agent's (`pkg/agent/replay`): it proves the policy, the
  saves and the move, not the real agents without their own hosts.
- `gitexport_e2e_tests` (`db`, `gitexport`; CI's resume job), on the real server, two nodes, a
  store and the stand-in forge: node A cut off, the session moves to node B, and node A's workspace
  is stale. Asked while node A is cut off, the export ends by itself in words; asked again, the
  bundle goes in 64 KiB parts and lands on the forge as `mend/export/...` with her login, holding
  the work done while cut off; no bundle file or export ref is left; with her login removed, asking
  is refused, naming what to connect; no log holds any part of the login.

## PR 3: a landing pushed with the person's Git login

`mend land` of a session whose project's repository is reached by URL pushes the landing's commit
to `mend/<name>` from the server, with the Git login of the person who asked for it, who must
still be allowed to land at every step.

### Whose login, and when it asks

The rule of 1c holds for a push, with one change: nothing is pushed with no login, so a public
repository asks as a private one does (`forge.push_plan`, tested against a table of its own):

| The person landing | What happens |
| :--- | :--- |
| has no working Git login for the host | refused, naming what to connect (`git_login`) |
| made the project and named the repository | pushed with their login |
| said `allow` for this repository's URL | pushed with their login |
| said `without` | refused: nothing is pushed without a login (`git_without`) |
| anything else | refused: it asks them first, in the words of `mend project git allow` (`git_consent`) |

It is decided when the landing is asked (a 409 with that code and words), and again at the push:
a login removed or an answer changed meanwhile pushes nothing, and the landing is refused in the
same words. A push already running when it changed may finish. The question goes to the person
landing, who need not be the session's owner in a later phase.

### How git gets the login

- **Only when it pushes**: the decision opens nothing (`push_decision`); the login is opened from
  its seal for the push alone (`push_login`).
- **In git's environment, never its arguments**: `GIT_CONFIG_COUNT` with
  `http.https://<host>/.extraHeader` for that host alone, `http.followRedirects=false`, no
  credential helper or proxy, the certificate checked (against `--forge-ca-file` when one is
  named), and `GIT_ALLOW_PROTOCOL=https`. git's environment is built whole, so no `GIT_TRACE*`
  or `GIT_CURL_VERBOSE` the server was started with reaches it.
- **Pinned to the address the guard checked**: the server resolves the host once, as for a check
  (`--forge-host`, the test's hosts file), refuses an address off the public internet in the
  same words as a check, and pins git to every address it allowed with `http.curloptResolve`
  (one dead address of a forge fails nothing). A git older than 2.37 has
  no such setting and would ignore it without a word, looking the name up again past the guard:
  a push to a URL is refused below it, in words for the operator.
- **Pushed to the URL as normalized**, as 1c matches it.
- **Bounded**: asking the forge where a branch is (`ls-remote`) takes at most 30 s, and a push
  whose transfer is under a byte a second for a minute (`http.lowSpeedLimit`/`lowSpeedTime`) is
  given up, well inside git's ten minutes: a forge that takes a push and says nothing costs its
  own landing a minute, not half an hour.
- **Off the lander**: the lander marks, commits and pushes to paths; a push to a URL is taken by
  one of three pushers (`run_pusher`, `PUSHERS`), each landing by one pusher at a time
  (`Hub.push_begin`). Anyone may name a forge that never answers in their own project; it holds
  up one pusher, and everyone else's landings go on.

### What anyone reads of it

The landing's words are read by everyone who sees the project, so nothing of the login is in
them: git's words lose the token, its Basic form and its base64 (`gitrepo.hide`), and whatever
follows an `Authorization:` on a line (`forge.scrub`). A refusal the forge says plainly has words
of its own (`forge.push_refusal`): a protected branch, a token without write access, single
sign-on not authorized, an archived repository, one that moved (no redirect is followed), one
not found, a login refused. It matches the forges' own phrases in what is left once every URL
and the branch are taken out (`forge.without_names`): a repository called `archived-notes` or a
branch `mend/redirect-fix` whose push timed out says what git said, not that it is archived or
moved. The rest say what git said, scrubbed.

### Cut off

A push cut off (the server killed, the connection dropped) may have landed. The forge is asked
first (`branch_at`, `git ls-remote` with the same login and pin): a landing whose commit is
already on the branch is pushed, never pushed again over a branch that moved since, and a push
that failed is called failed only once the forge says its commit is not there.

### Tests

- `pkg/forge` `push_tests` (5): the plan against its table; git's version and the floor; the
  config (the header for its host alone, every address pinned, no redirect, a stall given up) and
  its environment; the scrub; the forge's refusals in their own words, and the rest not, among
  them repositories and branches named after a refusal.
- `apps/mend-server` `gitpush_tests` (3): an address the guard refuses is refused before git runs,
  in words that do not say it; the same name let through is pinned to it, with the login in the
  environment alone and nothing of it shown; a git older than 2.37 is refused; git's words of a
  failed push keep nothing of the login. Seen failing with the guard planted off.
- `gitpush_e2e_tests` (`db`), on the real server, node and store against the stand-in forge of
  1c, the server started with git's tracing on:
  - Ada's own project on a private repository lands as `mend/first` with her login, at the
    address the guard read (git itself cannot resolve `forge.test`); `main` never moves.
  - A teammate's commit on the branch: the next landing to it is refused, never forced.
  - The forge holds its answer once Ada's push landed. Meanwhile Bob's landing in a project of his
    own is pushed by another pusher (and hers is still being pushed, when his took under the held
    push's minute). Then the server is killed; started again, her landing is pushed and the forge
    took one push for it, not two.
  - A forge that echoes the login back in its refusal: the landing says the forge's reason, and
    nothing of the login.
  - A branch the forge protects is refused in its own words.
  - Bob's project on a public repository: her landing asks her first; `allow` lands it; `without`
    refuses it.
  - Her login removed: a landing is refused, naming what to connect.
  - No part of the login is in any landing anyone reads or in the server's log, and no trace of
    git's.

### For 4.2c

An answer sent without `--repository` covers the repositories the server finds, which may be more
than the list the person read if the project changed in between. A project's repositories cannot
change today. Once 4.2c lets them, the client sends the URLs it showed and the server keeps
answers for those alone.

## 1c: whose login reads a repository, lent to the proxy

A session's owner's Git login is lent to its workspace's proxy for the project's repositories,
before the code is cloned: a private repository clones, and the workspace holds no part of the
token. For each repository reached over HTTPS, `forge.plan` says what happens, pure and tested
against a table of its own:

| The owner | The repository | What happens |
| :--- | :--- | :--- |
| has no Git login for its host | any | cloned with no login |
| made the project, and named the repository | any | the login is lent |
| answered `allow` for it, at its URL as it is now | any | the login is lent |
| answered `without` | any | cloned with no login |
| has not answered | anyone can read it | cloned with no login; nobody is asked |
| has not answered | not looked at yet | the session waits for the server's look |
| has not answered | not readable without a login, or the look could not tell | the session waits for the owner's answer |

### Who is asked, and what anyone else learns

- **The answer**: `mend project git allow|without <project> [--repository URL]`
  (`POST /projects/{id}/git`, `AnswerGit`: anyone who sees the project, about their own login
  alone; a key may). Before anything is kept, the CLI shows the person, and them alone, every
  repository the answer covers by its URL; on a terminal it asks them to type `yes` to allow, and
  otherwise prints them with the answer. The server answers with the URLs it kept. It is kept for
  each repository with its URL normalized as the proxy matches it (`git_consents`); an answer
  whose URL no longer matches is no answer, so a row edited in place does not carry it to another
  repository. Each answer is in the organization's audit log (`git_login.consented`), with its
  project, the answer and how many repositories: never a URL, which an owner who does not see the
  project must not read there.
- **Who named it**: `repositories.named_by`. The creator's exception holds only for repositories
  the creator named; anyone else's, now or with 4.2c, asks the creator too.
- **The look with no login** (`prober.blood`, a thread of its own): `info/refs` with no login,
  through the address guard. `public` when git's advertisement comes back, `private` for 401,
  403 or 404, `unclear` for anything else, which is never taken as public. `private` means only
  "not readable without a login": an anonymous request gets the same answer for a private
  repository and one that does not exist. A public repository is looked at again after ten
  minutes, and at once when a clone of the session failed, so one made private since asks at the
  next turn.
- **What others read**: the session waits with words that name the forge's host and nothing of
  the repository ("may your Git login for github.com be used for this project's repositories?").
  The owner's login is used for nothing before the answer, and no workspace is made, so the
  project's creator, who reads the session, learns nothing they did not know: not whether the
  repository exists, nor whether the owner can read it.

### How the login reaches the proxy

- **`ToNode.Git`**: the bindings (host, port, repository paths, the whole `Authorization`), at a
  version of its own from the logins' one sequence, before the turn's `Run`, and again whenever
  what is lent changes (`git_now`'s key: each login's id and version and each repository's URL).
  The engine's half-second sweep works it out again for every workspace it lent to, so a login
  removed, refused or connected again, an answer changed, a URL changed, or the owner gone reaches
  the proxy within a tick, even in an idle workspace. The sweep compares the key alone; a login is
  opened from its seal only when a message will be sent. A node's hello says which version each
  workspace's proxy holds (`Mark.git`), so a server that started again takes back or gives again.
- **The node** keeps the bindings beside the agent login, and gives the proxy both at once, at the
  higher of the two versions (`lend_of`): both come from one sequence and each change has a
  version of its own, so it only rises, and the proxy never holds half of a set. The first
  placement happens in `open_workspace`, after the launch and before `bring_code`. An idle
  workspace's proxy is given a change without its guest (`sync_git`).
- **After a node starts again**, its slots know from their records that the proxy holds the agent
  login's secrets or Git logins, but not what they are until the server sends them again. Nothing
  is put in the proxy until both have come, in either order (`broker_plan`): the proxy takes a set
  whole, so one put there first would take the other out from under a running agent. A withdrawn
  agent login goes at once all the same, taking with it what is not known: its agent is stopped,
  and the server gives the rest again.
- **The node protocol is 9**: `ToNode.Git` and `Mark.git` are new, so a node of an older build is
  refused in words before any message.
- **The Basic value**: `x-access-token:<token>` for GitHub, `oauth2:<token>` for GitLab
  (`forge.basic_auth`), opened from its seal for that placement only.

### A forge on a port other than 443, in a microVM

A microVM's runner sends DNS to the proxy's resolver, port 80 to its HTTP listener, 443 to its
HTTPS one, and every other TCP port to its plain TCP listener. That one saw no name, and passed a
connection through untouched: a binding for `git.example.com:8443`, or an agent key whose endpoint
names a port, never applied in a microVM, and a private clone there got 401. In Docker, git and the
agents go through `https_proxy`, whose `CONNECT` names the host, on any port.

Now the proxy reads TLS on every port its policy names (`Policy.tls_ports`: the ports of Git
bindings and brokered secrets, and under Restricted access of a rule that limits methods or
paths), as it does on 443:

- A transparent TCP connection to one of those ports waits for its ClientHello, in pieces as on
  443, bounded and buffered. One that starts with a ClientHello is decided as one to 443 is
  (`decide_thttps`): the name, the intercept, the binding, a push refused. No name, or a name
  nothing is bound to, goes as 443 would take it.
- One whose client says nothing within `PEEK_MS` (400 ms) is a protocol whose server speaks first
  (SSH, SMTP, a database): it goes on as TCP, decided as before. So does one whose first bytes are
  not TLS, with every byte it sent going upstream first.
- It is decided with the policy as it is when its ClientHello or its wait ends, not when it
  started.
- Restricted access opens nothing new: a bound port is open for its host's fetches alone, and
  anything else there is refused as before.

The runner's rules are as they were: no port is opened for a project.

### LFS

A clone whose `.gitattributes` names `filter=lfs` puts one item on the turn that runs (`notice`,
`mend-lfs`): the LFS files stay the pointers git checked out, since Mend fetches no LFS objects.
Mend's clone runs with `GIT_LFS_SKIP_SMUDGE=1`. Without it, a workspace image with git-lfs would
fetch the objects during the clone, through the proxy, which gives that request no login: the
checkout would fail (git exits 128), and so would the session's start. The agent's own git
commands later run as the image has them.

### Tests

- `pkg/forge` `repo_tests` (3): URLs in the one form they are matched in (and 18 that cannot be
  brokered); the Basic values; every one of the 48 cases of the plan against its table.
- `pkg/nodeproto`: the message's bounds, and its value never shown.
- `apps/mend-node` `lend_tests`: after a restart, nothing goes to the proxy until both the login
  and the Git logins came, in either order, then both at the higher version; a withdrawn login
  goes at once.
- `pkg/egress` `git_tests`: the ports TLS is read on.
- `apps/mend-egress` (`egress`): over transparent TCP to a port the policy names, a secret goes in
  (with its ClientHello whole, one byte at a time, and in pieces larger than a record), an unbound
  name passes through, a server that speaks first is heard, plain HTTP goes through whole, and a
  policy changed during the wait decides it; under Restricted access nothing new opens; a Git
  login on a forge's port other than 443 goes on a fetch, and a push there is refused.
- `gitlend_e2e_tests` (`db`), on the real server and node against the stand-in internet's forge
  at `forge.test` (smart HTTP, GitHub's `/user`, DNS), with the node's proxy opened to it for
  tests. The forge runs in a container of the net test image on Docker's bridge, on a port other
  than 443: not this machine's own address, which every proxy refuses, nor loopback, which in a
  microVM is the guest's own.
  - Ada's own project on a private repository: the turn completes, every fetch of the workspace
    carried her login, and nothing of it is in any file of the workspace, any process's arguments
    or environment, or git's config.
  - **The attack**: Bob makes a shared project naming the same private repository, and another
    naming one that does not exist. Ada's sessions there wait with the same words; what Bob reads
    of them says nothing of the repository; her login was used for nothing; the missing one was
    only ever looked at with no login; no workspace was made. She allows it, and her turn goes on
    and fetches with her login. Bob's own answer changes nothing of hers.
  - A public repository in Bob's project asks nothing and gets no login.
  - A repository with LFS files says so on the turn. The test's image has a git-lfs that fails
    every download, as a real one does with no LFS server: the turn still completes and the file
    is its pointer.
  - Ada removes her login: a fetch in her workspace fails within seconds, and goes with no login.
  - The server's and the node's logs hold no part of the login.
  - Seen failing with `forge.plan` planted to lend where it asks.

`gitlend_e2e_tests` runs twice in CI: on Docker in the `db` job, and in microVMs in the `vm` job
(suite `gitlend-vm`). Its first microVM run failed: the forge was at 127.0.0.2, which in a
microVM is the guest's own loopback, and behind that the plain TCP listener read no TLS.

### Not covered by 1c

A real GitHub or GitLab.

## 1b: Git logins, connected and checked

A person connects a GitHub or GitLab personal access token: `mend connect github` (or `gitlab`),
for github.com or gitlab.com, or `--host` a forge of one's own (`gitlab.example.com`, with
`:PORT` when not 443). `mend logins` lists them beside the agent logins, and `mend logins remove
github [--host H]` forgets one. Routes: `GET /git-logins`, `POST /git-logins`,
`POST /git-logins/{host}/remove`, which answers the logins that remain. Nothing lends a Git login
to a workspace yet: 1c does, and until then the CLI says the login is kept for private clones.

- **One for each host and person** (`git_logins`, migration 12): a new one replaces the old, at a
  new version from the logins' one sequence (`agent_login_versions`), so whatever a proxy is lent
  later, agent login or Git login, ranks above what it was lent before.
- **Checked before it is kept.** The server asks the forge whose the token is: GitHub's
  `GET /user` (`api.github.com`, or `https://<host>/api/v3` for GitHub Enterprise Server) with
  `Authorization: Bearer`, GitLab's `GET /api/v4/user` with `PRIVATE-TOKEN`. It keeps the account
  the forge names, the token's last four characters, its scopes (`X-OAuth-Scopes`, a GitHub classic
  token's) and its expiry (`github-authentication-token-expiration`). A 401, or a 403 that is not
  a rate limit, is the forge's no: refused, nothing kept. A rate limit is no word on the token:
  the primary one (`x-ratelimit-remaining: 0`) and GitHub's secondary one, a 403 with
  `Retry-After` that may come with requests left, read as "could not check". A 403 with
  `X-GitHub-SSO` is an organization that enforces single sign-on and has not approved the token:
  the token is fine, so it is said in its own words, with how to approve it on GitHub.
  `pkg/forge` builds the request and reads the answer, pure.
- **Sealed at rest** with AES-256-GCM under a key of its own from the master key ("mend git logins
  1", apart from agent logins'), with the login's id, owner, forge and host as associated data.
  The token is a `std.Redacted` from the request body to the one header it goes out in; the API
  shows the account, the host and the last four, never the token.
- **The same rule as agent logins**: one's own, by key or by sign-in. The routes ask
  `ConnectLogin`, `ListLogins` and `RemoveLogin`, which `pkg/access` already decides for oneself
  alone.
- **One check at a time for each person, and two in all**, each bounded to 10 s, released by a
  `defer`. A check holds an API worker while the forge answers. The server has four, and password
  hashes may hold two of them, so at the worst, with two hashes and two checks running, no worker
  is left for anyone else until one ends (within 10 s). One more check is told to try again in a
  second (503, `Retry-After: 1`). A member who names a slow host again and again holds one worker,
  not both. A wait on another server should hold no API worker at all; that is for the work on
  readiness, not this PR.

### The server is not a way into its own network

A member names the forge, so the server connects to a host a member chose. `objstore`'s client
has an address guard for it (`Dial.public_only`): it resolves the name once, checks every address
in the answer with the proxy's own rules (`egress.Addresses.verdict`, nothing opened), and connects
only to one that passes. Refused: loopback, private, link-local, carrier-grade NAT (100.64/10,
where a tailnet lives), 0.0.0.0/8, metadata, NAT64 (`64:ff9b::/96`), IPv4 inside IPv6
(`::ffff:10.0.0.1`), unique-local IPv6 and the rest of the fixed list. A forge's place is a host
name, never an address literal. Redirects are never followed.

`--forge-host HOST` (again for each) is how the operator lets in a forge of their own network: it
names a host, never a range, and lifts the address rule for that host alone. `--forge-ca-file`
names the CAs such a forge is signed by.

What a member learns from a refusal must not map the operator's network, so an address refused,
a host where nothing answers, a TLS that does not verify, a redirect and an answer that is not a
forge's all read the same (502 `unchecked`: "the server could not check the token with HOST:
nothing there answered as GitHub does…"). What it was goes to the server's log, with
`error.kind` `forge.unchecked`.

What timing still says: a name refused by the guard answers at once, and one where nothing
listens can take up to the check's 10 s. So a member can tell, from how long the answer took,
whether a name resolves to an address inside the operator's network. They learn no more: nothing
there is connected to, so no port or service can be mapped, and the address itself is never said.
Padding every failure to the same time would hold an API worker for 10 s on each refusal, which
makes the workers easier to tie up than the name is worth hiding; it is not done.

The proxy has had the same guard since Phase 2 (`git_e2e_tests`, 1a). For the server's own pushes
(PR 4), git connects by itself: the guard will resolve and check the address, then pin git to it
with `http.curloptResolve`, proved on the oldest git supported and with no second lookup.

### Tests

- `pkg/forge` (5): places and their APIs, never an address; tokens; the check's request carries
  the token in the forge's header alone; every answer read (good, refused, rate limited, other
  statuses, bodies that are not an account, past the bound); GitHub's expiry in each form.
- `pkg/objstore` (1): twelve names of refused addresses and three literals, IPv4 and IPv6, are
  refused before anything connects; a name whose every address is refused tries none; the
  operator's host goes through, and only it. Seen failing with the guard planted off.
- `apps/mend-server`: the seal opens only as its own row, person, forge and host, and under its
  own key; every route the front serves has an id of its own (it failed first: 1b's routes were
  given 100 to 102, the node's and the captures', and the server refused to start).
- `gitlogins_e2e_tests` (2, `access`), on the real server against a stand-in forge
  (`testdata/forge.py`: GitHub's and GitLab's `/user` over TLS, made-up tokens):
  - Ada connects a GitHub and a GitLab login by key; each shows whose it is, its last four, and
    GitHub's scopes and expiry. A refused token is refused and leaves hers. A second token for a
    host replaces the first at a later version. Bob sees none of hers and removes none; her
    sign-in lists them; she removes one, once. Each token reached the forge only at `/user`, in
    its own header; none is in any table, answer or line of the server's log.
  - The forge by a name the operator did not give is never asked. A closed port, a page that is
    not an API and a redirect read as the refused address does. Address literals and paths are
    refused as places. GitHub's secondary rate limit reads as "could not check"; SSO is said in its
    own words. Slow checks run one for each person and two in all: Ada's and Bob's run, Ada's
    second and Carol's get 503, and the slots are given back. With the guard planted off, the
    refused name's check went through (201): the test failed at eight points.
- `apps/mend` args: `connect github|gitlab [--host]` and `logins remove`.

### Not covered by 1b

A real GitHub or GitLab: whether GitHub's fine-grained tokens answer `/user` with the same
headers, GitLab's scopes and expiry (`/personal_access_tokens/self`, not asked), and GitHub
Enterprise Server's paths. A login refused later by its forge is marked only once 1c lends it.

## 1a: the proxy's Git binding

`pkg/egress/src/git.blood`. A policy may hold Git bindings (`git`), each a host, a port, the paths
of the repositories it may fetch, and the whole `Authorization` value. The proxy:

- **Adds the login to two requests alone**, matched exactly, method and target:
  `GET <repository>/info/refs?service=git-upload-pack` and `POST <repository>/git-upload-pack`.
  Nothing else to the host carries it: another repository, the same one spelled another way
  (case, `..`, `//`, `%61`, a trailing slash, another query), LFS and every other path of the
  forge. Those go as the workspace sent them. A private repository then answers 401 or 404.
- **Replaces** any `Authorization` the workspace sent on those two requests, and leaves it alone
  elsewhere.
- **Refuses a push**, with 403 `git_push_refused`, to any repository of a bound host, on any of
  its ports (so `git push http://…` is told to land, not sent a forge's redirect):
  `git-receive-pack` anywhere in the target, in any case, escaped once or twice. A push goes from
  the server. Refusing what only looks like one costs a workspace nothing it may do.
- **Under Restricted access**, opens the bound host for those fetches alone (403
  `not_a_git_fetch` for anything else), unless a rule or a brokered secret opens it too.
- **Rides the lease**, like a brokered secret: a connection with a Git binding is lease-bound, and
  closed when the binding goes, by revocation or by a policy without it.
- **Scrubs echoes:** a response head that carries the header's value, its base64, or the password
  inside a Basic value has it replaced by `mend-git-login` before the workspace reads it. Bodies
  are not scrubbed, as for brokered secrets.
- **Never adds it over plain HTTP.** A push over plain HTTP to a bound host is refused too.

Checked when a policy loads: the CA is given; the host is a name, not an address or a wildcard;
one binding to a host and port; 1 to 256 repositories, each a canonical path with no query, no
trailing slash and nothing git adds to it; the value is one header line. A refusal never quotes
the value.

### Addresses

The proxy connects to the address its own resolver gave, and refuses loopback, private,
link-local, carrier-grade NAT, metadata and the other fixed ranges on that address, whatever the
name (`egress.Addresses.verdict`). So a Git binding to a name of a private address never connects,
and a name that turns to the metadata address is refused once its last answer's time to live has
passed. The server's side of the guard is 1b's, above.

### Tests

- `pkg/egress/src/git_tests.blood` (8): every request above and 38 near misses get no login;
  eleven forms of a push are refused; Restricted access; every check on a binding; refusals that
  never quote the login; a binding revoked, tombstoned or left out of the next policy closes what
  it opened; what a response may not echo back. Seen failing with three planted faults: a prefix
  match in place of the exact target, the push check left out, and a connection's tags that miss
  the binding.
- `apps/mend-egress/src/git_e2e_tests.blood` (2, `egress`): the real git 2.56 through the built
  proxy to a forge of the stand-in internet (`testdata/internet.py`, `git http-backend`, private
  repositories behind Basic with a made-up token, pushes switched on, and the login echoed back in
  every answer). The private repository clones and fetches with the login on each request. A
  push fails at the proxy, nothing of it reaches the forge, and its refs are as they were. Another
  private repository does not clone, and a public one does, with no login. Eleven raw hostile
  requests go with no login or are refused. The workspace's own header is replaced on a fetch and
  kept elsewhere. The echo reads `mend-git-login`. The proxy's log holds no login. Under
  Restricted access, only fetches pass; a name turned to the metadata address is refused and
  reaches nothing, then fetches again once turned back; a binding to a private address never
  connects; a policy without the binding sends the next fetch with no login. Seen failing with a
  planted proxy that let a refused push through.

### Not covered by 1a

Nothing gives a proxy a Git binding yet: 1c does. LFS stays out: a repository with LFS files will
say so on the session (1c). Git over SSH is not brokered; a workspace reaches a forge over HTTPS
only.
