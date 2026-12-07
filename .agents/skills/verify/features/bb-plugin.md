# Mend for bb: the plugin

`integrations/bb` (`@sealant/bb-plugin-mend`, plugin id `mend`) makes Mend one of bb's agents and
adds a Mend tab to each Mend thread (ADR 0029, "The Mend tab"; SLNT-1597). It registers the provider
`mend` through bb's own ACP bridge, which starts
`mend acp --approvals bypass --client bb [--with <harness>]` on the thread's machine; bb appends
`--approvals ask` under Accept Edits and `--approvals bypass` under Full Access (the last one wins).
The tab asks the `mend` CLI on the thread's machine, through the plugin's server and host entry, for
the thread's session (`mend acp sessions --thread`) and a one-use link (`mend embed`, SLNT-1596),
and frames the page.

## Sub-features

- `bb-plugin-install`:
  `bb plugin install git:https://github.com/sealant-sh/mend.git@<ref> --subdirectory integrations/bb`,
  or `bb plugin install ./integrations/bb` after `pnpm install`, lists `mend@0.1.0 running`;
  `bb provider list` has `mend  Mend`.
- `bb-plugin-agent`: Mend in bb's agent list and model picker with the Mend mark (a mask, so it
  follows bb's light and dark theme); its models are the harness's, set by the plugin's **Agent**
  setting (`bb plugin config mend set harness codex`). The picker shows no Ask before acting option:
  bb's permission menu is it.
- `bb-plugin-signed-out`: with no Mend login, picking Mend says "Not signed in" and the command that
  signs in.
- `bb-plugin-approvals`: under Accept Edits a command that writes reaches the person as bb's
  "Approval needed" prompt (edits inside the folder bb accepts itself); under Full Access the same
  command runs without asking. `ps` shows `mend acp` relaunched with that mode's `--approvals` last.
- `bb-plugin-tab`: the thread's side panel has a Mend tab (Mend mark) on Mend threads only. Its
  states: no session yet ("Your first prompt starts a session in Mend…", with what each permission
  mode does); opening; the page framed, with **Open in Mend** above it; the view ended (opened again
  by itself, or **Open it again** when it ended within a minute); signed out; `mend` missing; a
  failed `mend` command, as a fixed sentence
  (`mend embed failed (exit N). Is the mend CLI up to date?`), never what it printed; a link to any
  origin but the CLI's server: no frame, and **Open in Mend** at the CLI's address; bb's phone app
  or https bb with http Mend: **Open in Mend**, no frame and no link spent; a frame that never says
  it is ready: **Open in Mend** after 20 s.
- `bb-plugin-links`: **Open in Mend** opens `<server>/sessions/<id>` through bb's `openUrl`.

## How to get to it (user POV)

- bb 0.51.0 (plugin SDK 0.6.216) or a later 0.6 SDK, with the plugin installed and a `mend` CLI
  signed in on the thread's machine; a thread on a checkout of an adopted project, agent **Mend**.

## Driving it with verify

- Real bb, nothing system-wide:
  `HOME=<scratch>/home npm_config_cache=<scratch>/npm npx bb-app@0.51.0 --data-dir <scratch>/data --server-port 38986 --host-daemon-port 38987 --no-in-app-updates`;
  its CLI is `<data-dir>/bin/bb` with `BB_SERVER_URL`. Put a `mend` wrapper first on the daemon's
  PATH (`<scratch>/home/.zshenv`): the worktree's CLI with the checker's XDG and `MEND_URL` of a
  check VM copy.
- Drive bb's web UI with headless Chromium over CDP (`page.bringToFront()` before screenshots).
- Real turns on a copy run Codex: set the plugin's Agent to `codex`.

## Gotchas

- bb answers every approval itself under Full Access, its default.
- bb's ACP health only finds `mend` and runs `mend --version`; a machine with an older `mend` reads
  ready; the thread then shows that CLI's error, and the tab its fixed sentence.
- The tab frames only the origin of the server the `mend` CLI is signed in to. A CLI signed in at an
  address other than the server's `APP_URL` (loopback, a tailnet name) gets **Open in Mend** and no
  frame until the CLI holds the web origin the server states at sign-in (SLNT-1620).
- A switch between tabs in the panel remounts the Mend tab, which asks for a new link. Hiding the
  whole panel keeps the frame.
- A new thread has no Mend tab until its first prompt: bb makes the thread when the prompt goes. The
  no-session state shows only while the session starts (about 5 s); the tab polls every 5 s and then
  shows the page.
- The framed page is the real one since SLNT-1596 (`mend embed`, `/embed/<id>`); real bb was first
  seen framing it on 7 Dec 2026 (SLNT-1597), on a check VM copy whose `APP_URL` is the wrapper's
  `MEND_URL`.
- bb's desktop app (the `desktop-v<version>` AppImage, extracted with `--appimage-extract`, no
  install) runs under Xvfb. Unset `WAYLAND_DISPLAY` and pass `--ozone-platform=x11`, or its window
  opens on the real desktop. Give it `BB_SERVER_URL`, `BB_SERVER_PORT`, `BB_HOST_DAEMON_PORT` of the
  scratch bb and `BB_DESKTOP_ATTACH_WITHOUT_PROMPT=1`, or it starts its own bb on 38886/38887. Pass
  `--remote-debugging-port` to drive it over CDP. Don't click its links: Electron hands them to the
  system browser.
