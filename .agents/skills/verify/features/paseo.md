# Mend in Paseo

A Paseo plugin, `integrations/paseo` (`@sealant/paseo-plugin-mend`, plugin id `mend`), puts Mend in
Paseo's agent list and adds a Mend panel to a Mend agent. The provider is Paseo's ACP kit
(`runAcpProvider`) starting `mend acp --client paseo`, so everything `acp.md` says holds. The
panel's server side runs `mend acp status --json` on the daemon's machine and holds no login of its
own. Nothing of the session runs on the person's machine.

## Sub-features

- `paseo-provider`: one install puts Mend in Paseo's providers, labelled `Mend`, with Mend's mark
  (`icon.svg`) and the description "Runs your agent in a Mend workspace, with its previews, Services
  and review". The composer's default chips read `Default model` and `Default thinking`, not
  `Default`. Ask before acting is the kit's select, `Off` / `On`, under that label.
- `paseo-agent`: Settings → Plugins → Mend → Agent offers exactly what `mend acp harnesses --json`
  lists (claude, codex, antigravity); the next new session runs it (`--with`, one kit connection per
  agent) and the model list follows it without a reload. A stored agent Mend does not list starts
  Mend's default.
- `paseo-panel`: an agent panel `mend/session`, titled `Mend`, opened by the `Mend` pill above a
  Mend agent's composer or the Command Center item "Open the Mend session". It shows the session's
  title and server host; a status line (`Running`, `Waiting for you`, `Turn completed · observed`,
  `Completed · observed`, `Failed`, `Idle`, `Stopping`, `Stopped`, `Starting`); what the agent does
  now, or its failure in Mend's words; Change (`N files · +a −d`, `N open review comments`, "Review
  in Mend"); Previews and Services with their state and an `Open <name>` link; "Open in Mend".
- `paseo-panel-stale`: a missed read (Mend not answering, a failed plugin RPC even with a read
  cached) keeps the last session read with `As of HH:MM` and no "Answer in Mend"; `gone`,
  `signed_out`, `other_server` and no CLI drop it for good. A Service only the Mend host reaches
  shows `needs a tunnel: mend service connect <name>`, not a link.
- `paseo-panel-states`: notices in place of the session: `No session yet` (an agent whose thread has
  no Mend session; Paseo 0.19.3 makes an agent only with its first prompt, so a person does not see
  it there, and `client/view.test.ts` checks it), `The session is gone`, `Signed out of Mend` (with
  `mend login`), `Mend's CLI is not on this machine` (with "Install mend"),
  `Signed in to another Mend`, `Mend is not answering` (kept above the last session read),
  `Not a Mend agent`.
- `paseo-refresh`: the panel reads again every 5 s while Paseo shows the agent running or a turn is
  open (or the session starts, stops or waits) and every 30 s otherwise; it stops while the app is
  in the background and when the panel unmounts. One read per agent runs at a time on the daemon.
  Each read is `mend acp status … --no-line-counts`; a full read (line counts, a git run on the
  server) follows at most every 30 s and when a turn ends, and its counts are kept beside the cheap
  file count.
- `acp-status`: `mend acp status <acp-session-id> --json` or
  `mend acp status --client <c> --thread <id> --json` (see acp.md).

## How to get to it (user POV)

- `paseo plugin add <checkout>/integrations/paseo`, or
  `paseo plugin add git:sealant-sh/mend:integrations/paseo --ref <branch>`, with **Enable plugins**
  on. The first client to load it asks "Allow plugin in this app?".
- New workspace or a project's new agent → provider **Mend**, in a checkout of an adopted project.
- The `Mend` pill above the composer, or ⌘K / Ctrl+K → "Open the Mend session".

## Driving it with verify

- Paseo is not part of a verify stack. Run the published `@getpaseo/cli` (the version the plugin's
  `requirements.paseo` names) from a scratch prefix with HOME, `PASEO_HOME` and the npm cache in a
  `mktemp -d`, `PASEO_LISTEN=127.0.0.1:<port>`, `PASEO_RELAY_ENABLED=false`,
  `PASEO_WEB_UI_ENABLED=true`, `paseo daemon run`, `pluginsEnabled: true`. Put a `mend` first on the
  daemon's PATH that runs the CLI under test with the box account's login (`XDG_CONFIG_HOME`,
  `MEND_URL`) and a scratch `XDG_STATE_HOME`. Drive the bundled web UI with headless Chromium.
- `paseo run --provider mend --cwd <clone> --no-wait "<prompt>"` starts a Mend agent without the UI;
  `paseo ls --json` gives its id, and `/h/<server id>/agent/<agent id>` opens it.
- The panel's states without a turn: `no-session` (unit-tested only: Paseo 0.19.3 makes an agent
  only with its first prompt), `no-cli` (a daemon PATH with node but no `mend`), `signed_out` (the
  wrapper pointed at an empty `XDG_CONFIG_HOME`).

## Gotchas

- Paseo 0.19.3's ACP kit applies only the deprecated `settings` for option changes, so Ask before
  acting stays the kit's select; a plugin `controls` entry would be drawn but its change dropped.
- 0.19.3 has no declarative composer pill, `useActionScope` or panel `minWidth`; the plugin follows
  the agent list and places one pill per Mend agent.
- `/changes/:id/stats` runs git on the server on every read, so the plugin reads it at most every 30
  s (`--no-line-counts` otherwise).
- The plugin keys an agent to its Mend session by the ACP session id Paseo saved
  (`persistence.sessionId`, `plugin:{"version":1,"data":{"sessionId":…}}`), falling back to
  `PASEO_AGENT_ID`, which `mend acp` records as the thread id.
