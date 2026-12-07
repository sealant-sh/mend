# Mend for bb

A bb plugin that makes Mend one of bb's agents, and adds a Mend tab to each Mend thread.

- **Mend in bb's agent list**, with its name, icon and sign-in hint. A thread's first prompt hands
  the folder off into a new Mend session; the agent, its commands and the session's code run in the
  Mend workspace. On your machine only `mend acp` runs.
- **bb's permission mode is Mend's Ask before acting.** Under Accept Edits the agent asks before it
  acts: bb accepts edits inside the thread's folder itself, and commands reach you. Under Full
  Access nothing asks, as in Mend by default. Switching the mode between prompts restarts `mend acp`
  on the same session.
- **The Mend tab** shows the session's page in Mend: the change with its review, previews and
  services. On bb's phone app, or when bb is served over https and Mend over http, it offers "Open
  in Mend" instead.

The plugin holds no Mend login. It asks the `mend` CLI on the machine where the thread's agent runs,
signed in with `mend login`.

## Install

You need the `mend` CLI on that machine (`npm install -g @sealant/mend`, then `mend login`), and a
folder that is a checkout of a project adopted into Mend.

From git:

```sh
bb plugin install git:https://github.com/sealant-sh/mend.git@main --subdirectory integrations/bb
```

From a clone of this repository, after `pnpm install`:

```sh
bb plugin install ./integrations/bb
```

Then pick **Mend** in bb's agent list. The plugin's **Agent** setting picks the coding agent a new
session runs (Mend's default, Claude Code, Codex or Antigravity: the agents Mend runs as a
conversation):

```sh
bb plugin config mend set harness codex
```

These are the agents Mend runs as a conversation (`CONVERSATION_HARNESSES` in `@mend/domain`, which
`mend acp harnesses --json` prints). bb installs the plugin with npm, which cannot take that
workspace package, and bb fixes a select setting's options when the plugin loads on bb's server,
which need not be the machine whose `mend` runs the thread; so `src/declaration.ts` writes the list
out and `test/harnesses.test.ts` fails when it differs from Mend's. A `mend` that lacks a picked
harness refuses it at once (`mend acp --with`).

## How it works

| Part            | Runs                                   | Does                                                                                                                    |
| --------------- | -------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `src/server.ts` | bb's server                            | Registers the `mend` provider; answers the tab by asking the host entry on the thread's machine.                        |
| `src/host.ts`   | the machine the thread's agent runs on | Re-exports bb's ACP bridge, which starts `mend acp --client bb`; runs `mend embed` and `mend acp sessions` for the tab. |
| `src/app.tsx`   | bb's page                              | The Mend tab, shown only on threads whose provider is `mend`.                                                           |

The tab asks `mend acp sessions --thread <id> --json` for the thread's session first. Only when the
page can be framed here does it ask
`mend embed --thread <id> --client bb --frame-origin <origin> --json` for a one-use link. The link
lives only in the tab's memory: bb's plugin RPC route answers `no-store`, `useRpc().call` is a plain
request with no query cache, and nothing in the plugin logs it. The frame is sandboxed so the page
can never navigate bb. The page posts `mend:embed-ready` when it shows and `mend:embed-expired` when
its view ends; the tab accepts either only from its own frame's window and Mend's origin. A frame
that says nothing within 20 seconds turns into "Open in Mend"; a view that ends asks for a new link,
and one that ends within a minute of opening waits for you.

The link is framed only when its origin is the origin of the server the `mend` CLI is signed in to
(the session's registry row): a link anywhere else is not framed or logged, and the tab offers "Open
in Mend" at the CLI's address instead. So the tab needs `mend` signed in through the same address
the web app is served at; a CLI that holds the web origin the server states at sign-in is SLNT-1620.
What `mend` prints is never shown or logged raw: the tab shows an envelope's `error.message`, Mend's
own words, or a fixed sentence of the plugin's.

## bb APIs it rests on

bb marks these experimental (`docs/api_to_audit.md` in bb). The plugin is built for plugin SDK
0.6.216 (bb 0.51.0) and declares `engines.bbPluginSdk: ^0.6.216`, so bb refuses it under another
major rather than loading it half broken.

| Member                                                           | Used for                                                  | If bb changes or drops it                                                  |
| ---------------------------------------------------------------- | --------------------------------------------------------- | -------------------------------------------------------------------------- |
| `experimental_providerBridge` / `experimental_acpProviderBridge` | bb's own ACP bridge starts `mend acp`                     | Mend is no longer an agent; the plugin needs a rebuild against the new kit |
| `experimental_bridgeOptions` (`acpLaunchSpec`, `permissionCli`)  | the launch, and bb's permission mode as `--approvals`     | the agent fails to start, or the permission mode stops reaching Mend       |
| `bb.experimental_providers` (manifest)                           | Settings → Providers lists Mend before the plugin loads   | Mend is missing from that list until the plugin loads                      |
| `experimental_visibility`                                        | Mend shows in the picker even where `mend` is missing     | it shows only where bb finds `mend`                                        |
| `app.slots.experimental_tab`                                     | the Mend tab                                              | the registration is guarded: the tab goes, the agent stays                 |
| `experimental_useThread`                                         | the tab shows only on Mend's threads                      | the tab shows on no thread                                                 |
| `experimental_useTabVisible`                                     | a link is asked for only while the tab is on screen       | the tab asks once it mounts, even hidden                                   |
| `bb.hosts.experimental_client` / `experimental_defineHostEntry`  | the tab's questions reach the CLI on the thread's machine | the tab can only say it could not reach Mend                               |

**bb's phone app** refuses frames from other sites and hands a refused frame's URL to the system
browser, which would spend the one-use link on a refusal. bb gives plugins no documented way to tell
its phone app, so the tab reads the bridge object the app puts on the page (`window.bb.native`).
That global is undocumented and can vanish; the 20-second ready timeout is the fallback.

## Package

`@sealant/bb-plugin-mend`, private until it is published. bb installs a plugin from git with npm,
which refuses pnpm's `catalog:` and `workspace:` even among devDependencies, so `package.json` names
versions outright; `test/catalog.test.ts` fails when one drifts from the workspace catalog.

```sh
pnpm --filter @sealant/bb-plugin-mend test
pnpm --filter @sealant/bb-plugin-mend typecheck
pnpm --filter @sealant/bb-plugin-mend lint
```

The tests run a fake `mend` (`test/fake-mend.ts`) on `PATH`.
