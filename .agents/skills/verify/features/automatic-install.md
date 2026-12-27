# Automatic install

In capture mode (the default session store), Mend installs a project's dependencies before the agent
starts when the session's saved state has no dependency tree for the workspace's platform, and fills
the project's shared cache that standby workspaces start from. The command is detected from the
lockfile at the root of the base tree (`pnpm-lock.yaml` → `pnpm install --frozen-lockfile`,
`package-lock.json` → `npm ci`, `Cargo.lock` → `cargo fetch --locked`, and so on), or a custom
command replaces it. A per-project switch turns it off; a tree already saved or cached is restored
either way. The switch is on the project's Workspace page, in the section `Dependencies`; each
repository's command is in its Edit repository… form, on the Repositories page.

## Sub-features

- `install-detected` shows the command a launch would detect, read from the base ref.
- `install-custom` saves a custom command that replaces the detected one; an empty save returns to
  detection.
- `install-switch` turns automatic install on or off (the switch `Automatic install`), keeping the
  custom command.
- `install-in-session` runs the install in a fresh worktree's workspace before the agent starts.
- `install-colocated` says the card applies to capture mode only on a co-located server.

## How to get to it (user POV)

- Web: a project's Settings → Workspace, section `Dependencies`, and Settings → Repositories (old
  anchor `#install-command`), for the project's creator and organization owners.
- CLI, TUI, desktop, mobile, VS Code, Slack: no surface. The effect shows in a session's worktree
  and in the server's log.

## Driving it with verify

Preconditions:

- Mend is healthy at `<web>` in capture mode (the `Dependencies` section does not read
  `Capture mode only. …`), signed in as the creator of `<project>` or an owner.
- `<repo-url>`'s default branch has `package.json` and `package-lock.json` at its root, with at
  least one dependency, and `node_modules` is in its `.gitignore`.
- Automatic install is on for `<project>` (the default) and no custom command is saved.
- `const section = (name) => page.locator("section").filter({ has: page.getByRole("heading", { name, exact: true }) })`.

- **Read the section.** Open `<web>/projects/<id>/settings/workspace`. Under the heading
  `Dependencies`: `Mend installs dependencies in each new worktree before the agent starts.`, the
  switch `page.getByRole("switch", { name: "Automatic install" })` with `aria-checked="true"`, and
  `Change a repository's install command in Repositories.`, whose link opens
  `<web>/projects/<id>/settings/repositories`. There each repository's row ends with the command it
  runs, set or found from its lockfile.
- **Install in a session.** Run
  `mend run --project <project> -- sh -c 'if test -d node_modules; then echo present; else echo absent; fi > INSTALL.txt'`.
  Exit code `0`. The change adds `INSTALL.txt` holding `present`. On a local server,
  `mend server logs` shows a line starting `session engine: dependency install ·`.
- **Custom command.** On Repositories, open the repository's **⋯** menu, choose `Edit repository…`,
  fill `Install command` with `npm install --no-audit` and choose `Save`. The row ends with it.
- **Back to detected.** Edit it again with the field empty. The row ends with the detected command.
- **Turn it off.** Set the command again, then switch `Automatic install` off on Workspace. The
  switch reports `aria-checked="false"` and its line ends `Mend keeps the install commands you set.`
- **No install when off.** Run the same `mend run` command again (it makes a new worktree). The
  change adds `INSTALL.txt` holding `absent`, unless the project's shared cache already holds a
  tree, which a standby restores even when off (see Gotchas).
- **Turn it on.** Click the switch again, and clear the command on Repositories to restore the
  precondition.
- **Proof.** ARIA snapshots and screenshots of `section("Dependencies")` in each state (detected,
  custom, off), the two `mend run` transcripts, and both review pages showing `INSTALL.txt`.

## Gotchas

- On a co-located server the section reads
  `Capture mode only. Sessions here run beside the store, where a worktree keeps its own dependencies, so Mend runs no install. The setting is kept for capture mode.`
  and the switch changes nothing a session can observe. Report the in-session steps unreachable
  there.
- The section's heading is `Dependencies`; `Automatic install` is a named `switch`, not an
  `on`/`off` pair. The `Dotfiles` section on the same sub-tab has two more switches
  (`Apply my dotfiles`, `Use the default shell profile`).
- Turning the switch on from off, or changing the command, queues an install session that fills the
  shared cache. A standby workspace starts from that cache, so with hot sessions on, a session can
  find `node_modules` even with the switch off. Set the project's hot sessions to `0` for the
  `absent` step.
- A worktree that already has a saved dependency tree restores it and runs no install. Every proof
  step needs a fresh worktree; `mend run` makes one per run.
- A plain `pnpm install` gets shortened network waits and one retry with pnpm's defaults; the log
  line ends `fetch retries <n>`, and a rerun logs `dependency install · retried with defaults`.
