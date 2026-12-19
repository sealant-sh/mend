# Mend

**Your own cloud for coding agents.**

[Website](https://mend.run) · [Documentation](https://docs.mend.run) ·
[Discord](https://discord.gg/s88CtBSym) · [For coding agents](https://mend.run/agent.md) ·
[Built on `@sealant/sdk`](https://github.com/sealant-sh/sealant)

Mend, by [Sealant](https://github.com/sealant-sh/sealant), sits underneath the AI coding tools and
apps you already use on hardware you own. Every session runs in its own git worktree and native
microVM or Docker container, with your dotfiles, skills, bound secrets, and logins. Close your
laptop and the agent keeps working — pick the same live session back up from a terminal, browser,
phone, desktop app, VS Code, T3 Code, Zed, Paseo, `bb`, or Slack.

```text
mend claude → isolated worktree + microVM/container → localhost dev server & live preview → review with provenance → commit or PR
```

## Quickstart

Requires **Node.js 22.13+** (Node.js 26+ for the terminal dashboard) and **Linux or macOS** (native
microVMs or Docker Engine / Docker Desktop with Compose v2).

```sh
# 1. Install the CLI (or: curl -fsSL https://mend.run/install.sh | sh)
npm install --global @sealant/mend

# 2. Set up the server on this machine (guided)
mend server setup

# 3. Inside any repository with a git remote, start your agent
mend claude        # or: mend codex · mend opencode · mend pi · mend run -- <cmd>
```

`mend server setup` starts Mend, Postgres, and Garage (for session captures), creates your first
account, and connects your local CLI. Inside any git checkout, `mend claude` (or `mend codex`,
`mend opencode`, `mend antigravity`, `mend pi`) adopts the repo into Mend's store, checks out a
durable worktree, and starts the session.

See [Install Mend](https://docs.mend.run/getting-started/install/) for flags, remote access,
upgrades, and backups, or point your existing coding agent at
[`https://mend.run/agent.md`](https://mend.run/agent.md).

## Why Mend

| Layer                  | What it gives you                                                                                                                                                                                  | Supported today                                                                                                       |
| :--------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :-------------------------------------------------------------------------------------------------------------------- |
| **Any app on top**     | The best AI coding client changes every six months. Steer the exact same live session from whichever app fits the moment without moving your worktrees or secrets.                                 | Terminal CLI & TUI · Web app · Electron desktop · Phone · VS Code (Remote-SSH) · T3 Code · Paseo · `bb` · Zed · Slack |
| **Any agent inside**   | Harnesses run unchanged on your own logins, dotfiles, skills, MCP servers, and bound secrets. Resume a conversation across Claude Code and Codex whenever you want.                                | Claude Code · Codex · Antigravity · OpenCode · Pi · arbitrary shell commands                                          |
| **Any hardware below** | Run on a Linux box under your desk, an Apple Silicon Mac Mini, a VPS, or Kubernetes. Pair a laptop with `mend node` for local speed, then hand live work off to the server before closing the lid. | Native microVMs (Linux KVM & macOS) · Docker · Boat · Kubernetes (Helm) · `mend node`                                 |

### What happens in a session

- **One place for every session and worktree:** Adopt a repo once; each session gets an isolated
  worktree and hidden checkpoint refs per turn so work never collides across parallel agents.
- **Dev servers on `localhost` + live preview links:** Run `pnpm dev` (or any service) inside the
  workspace and reach it on `127.0.0.1` on whatever machine you attach from, or open a live HTTPS
  preview link for the change from Slack, your phone, or the browser.
- **Review with provenance, then land when ready:** Every session is recorded. Ask why any hunk in
  the diff changed, send review comments straight back into the same live session, inspect browser
  walkthroughs or command proof artifacts, and push or open a PR only when you decide.
- **Open source and self-hosted:** Apache-2.0 licensed. Mend talks to
  [Sealant](https://github.com/sealant-sh/sealant) strictly through the public
  [`@sealant/sdk`](https://www.npmjs.com/package/@sealant/sdk) package.

## How Mend compares

| Capability                                                     | Mend (self-hosted)                  | `tmux` + `git worktree` | Hosted cloud coding agents | Dev containers / Coder |
| :------------------------------------------------------------- | :---------------------------------- | :---------------------- | :------------------------- | :--------------------- |
| Runs on your own hardware & logins                             | Yes (KVM / macOS VM / Docker / K8s) | Yes (host OS only)      | No (vendor cloud)          | Yes                    |
| Switch clients mid-session (CLI, web, phone, VS Code, T3 Code) | Yes                                 | Terminal only           | Vendor web UI only         | IDE / browser          |
| Bring any harness (Claude Code, Codex, OpenCode, Pi)           | Yes (unchanged)                     | Yes                     | Single vendor harness      | Manual per image       |
| Recorded checkpoints, diff provenance & proof artifacts        | Built in                            | None                    | Partial (PR only)          | None                   |
| Automatic live preview URLs & localhost port tunneling         | Built in                            | Manual                  | Limited                    | Manual / extra setup   |

## Connect from another device & deploy

`mend server setup` binds to localhost by default and guides you through private-network or public
HTTPS access. Detailed deployment guides live at [docs.mend.run](https://docs.mend.run):

- [Work from another device](https://docs.mend.run/guides/remote-access/) (private network,
  Tailscale, Cloudflare Tunnel, or TLS edge)
- [Mac Mini and VS Code](https://docs.mend.run/operate/mac-mini-vscode/)
- [Deploy on a VPS](https://docs.mend.run/operate/deploy-vps/)
- [Deploy on Kubernetes](https://docs.mend.run/operate/deploy-kubernetes/) (`deploy/helm/mend`)
- [Run each workspace in a microVM](https://docs.mend.run/operate/host-vm/)
- [Use with T3 Code](https://docs.mend.run/integrations/t3code/) ·
  [Use with Zed, Paseo, and `bb`](https://docs.mend.run/integrations/acp/) ·
  [Use with Slack](https://docs.mend.run/integrations/slack/)

## Monorepo

- `apps/api`: Mend API server (Effect HttpApi: auth, session engine, workers, landing, Slack)
- `apps/cli`: the `mend` CLI (`@sealant/mend` on npm) and OpenTUI terminal dashboard
- `apps/web`: web app (sessions inbox, live terminal/conversation, change review, projects,
  settings)
- `apps/desktop`: Electron workbench
- `apps/t3-gateway`: opt-in T3 Code environment gateway
- `apps/vscode`: VS Code extension (sessions + Remote-SSH workspaces)
- `apps/mobile`: Expo mobile app (source in repo; web app works on phone browsers)
- `apps/docs`: documentation site at [docs.mend.run](https://docs.mend.run) (Astro Starlight)
- `apps/marketing`: public site at [mend.run](https://mend.run) (TanStack Start on Cloudflare
  Workers)
- `packages/*`: shared libraries (`domain`, `db`, `api-contracts`, `sessions`, `store`, `ui`, …)
- `deploy/helm/mend`: Kubernetes Helm chart

[`PRODUCT.md`](PRODUCT.md) covers product principles and non-goals, and
[`DEVELOPMENT.md`](DEVELOPMENT.md) covers developing and testing Mend from source:

```sh
pnpm install
pnpm dev                         # web app + API on port 3105
pnpm --filter @mend/docs dev     # docs site on port 3103
pnpm verify check                # typecheck, lint, affected tests, format
```

## Acknowledgments

Mend uses code and ideas from these projects. Vendored code keeps its upstream license and notices
next to it.

- [t3code](https://github.com/pingdotgg/t3code) (T3 Tools Inc., MIT) is the project we've taken the
  most from:
  - `apps/mobile/modules/t3-terminal` vendors their native terminal module: libghostty on iOS via
    `GhosttyKit.xcframework`, and `libghostty-vt` over JNI on Android. Notices are in that
    directory.
  - `apps/desktop/src/renderer/src/terminal/ghostty` adapts their browser terminal, which is the
    official `libghostty-vt` C ABI compiled to wasm with their own renderer and input handling.
    Notices are in that directory.
  - The desktop inbox re-implements their sidebar model: a static creation order that activity never
    reorders, attention carried by contrast, unseen state kept on the client, lifecycle shelves, and
    jump hints while a modifier is held.
  - We studied these in their source and re-implemented them here: the terminal reconnect rules
    (fixed ladder, reset once stable, retry on focus), the mobile chat list's pinned-follow
    scrolling, PTY frame coalescing, and the notification suppression guards.
- [Ghostty](https://github.com/ghostty-org/ghostty) (Mitchell Hashimoto & contributors, MIT):
  `libghostty-vt` is the terminal core behind every Mend terminal, on all three platforms.
- [ghostty-web](https://github.com/coder/ghostty-web) (Coder, MIT): the wasm terminal used by
  `apps/web`.
- Symbols Nerd Font (Ryan L McIntyre, MIT): vendored with the desktop terminal so prompt glyphs
  render without a locally installed Nerd Font.

## License

Apache-2.0
