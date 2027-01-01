# A project's variables and secrets

What a project gives every workspace of its sessions besides its code: environment variables, and
secrets that are either handed to the workspace or kept out of it. This page is the design, agreed
before any code; `docs/blood-secrets.md` gets its rows when it is built. Piece 4.2b, SLNT-1792.

`main`'s Mend has the same two lanes (`apps/docs/.../environment-variables.md`). What carries over is
the person's side: names everyone who sees the project may read, values of secrets no one reads
back, a Brokered secret the proxy sets on the way out. What changes is where the values go, since
here a workspace lasts across turns and its saves carry its home.

## What a person has

- **Variables**: a name and a value, readable back, for ports, modes, switches, public URLs.
- **Secrets**: a name and a value no one reads back; only whether it is set, and when it was last
  set. Each is delivered one of two ways:
  - **Direct**: the value, as the variable, in the agent's process and every process started in
    the workspace. The agent, and anything it runs, can read it.
  - **Brokered**: a placeholder (`mend_sec_` and 24 characters) as the variable; the workspace's
    proxy puts the value in one header of HTTPS requests to the hosts the secret names, and nowhere
    else. Nothing in the workspace can read it: the same path the agents' API keys take now
    (`nodeproto.Brokered`).

A Brokered secret names its **header** (`Authorization`), its **hosts** (exact names, no wildcards, no
addresses; each must be one the project's network policy lets workspaces reach, or it is refused
when saved, in words), and optionally **ports**. It goes only in that header, only to those hosts.

## Who may do what

- Anyone who may see the project reads the names of both, the values of variables, and for each
  secret how it is delivered and where.
- Its owner, and the organization's owners, add, change, rename and remove them (a new
  `access.Action.ProjectEnv`, decided by `decide` like the rest). A shared project's secrets reach
  every member's sessions in it: that is what putting them on the project means, and the page says
  so where they are set.
- Turning a Brokered secret Direct, or widening its hosts, is an organization owner's alone: it hands
  the value to the workspace, or sends it further.

## Limits and names

- Names: `[A-Za-z_][A-Za-z0-9_]*`, at most 128 bytes. Refused, with why: `MEND_*` (Mend's own), and
  what the workspace needs to work: `PATH`, `HOME`, `USER`, `SHELL`, `TERM`, `LANG`, `CODEX_HOME`,
  `HTTP(S)_PROXY`, `NO_PROXY`, `SSL_CERT_FILE`, `GIT_CONFIG_*`, `LD_*`. One name is either a variable
  or a secret, never both.
- Values: any bytes but NUL, at most 32 KiB each; at most 200 entries and 256 KiB in all for a
  project.
- A value may not hold a Git login or an agent login the server already lends (the server compares
  against the project's lent logins when it is saved, as the token search does): a Git token is a
  Git login, connected with `mend connect`, never a variable.

## How they are kept

- Variables in a table of the project's (`project_env`: name, value, kind, revision, who and when).
- Secrets' values sealed under the server's master key, AES-256-GCM, as agent logins are (migration
  9's way), `std.Redacted` from the request body on. Opened only to be sent to a node, for one
  workspace's start.
- Each change bumps the project's **env revision**, and is in the audit log with who, what name, and
  which lane (never a value). A session's record gets `project.env_changed` `{revision, names}` in
  the transaction, for the sessions that are live, so the person reads that it applies next time.

## How they reach a workspace

- The node is sent them with the turn that starts the agent, as `ToNode.Env { session, revision,
  variables, direct, brokered }` (node protocol bump), the way Git lends go (`ToNode.Git`). It
  keeps them in memory only: never in the session's directory, its log, `workspace.json` or the
  ledger file. A node that starts again asks for them again before it starts an agent.
- Variables and Direct secrets go in the `env` of the guest's `Start` of the agent's process, and of
  each process started in the workspace on the person's behalf (a terminal, `mend-node exec`). They
  are never on a command line.
- Brokered secrets go to the workspace's proxy as `Brokered`, the agent login's way; their
  placeholders go in the `env` as the variable.
- **When a change applies**: at the next start of the agent's process, which is the next turn after
  an idle stop, a move or a node's restart. A running agent keeps what it started with. Whether the
  node should also restart an idle agent to put a changed revision in place (as it does for a
  replaced login) is the first open question below.

## What the saves carry

A save captures the workspace's files, not its processes' environment: a variable or a secret is in
no save by itself. But the agent can write what it reads into a file (a `.env` it makes, a log, its
conversation in `~/.codex` or `~/.claude`, which the `home` chain saves): a Direct secret may then be
in a save, sealed like everything in it. A Brokered one cannot, since the workspace never has it.
The page says this where a secret is added: **Direct: the agent can read it, and what it writes is
saved. Brokered: nothing in the workspace can.**

## The API, the CLI and the console

- `GET /projects/{id}/env`: names, variables' values, secrets' kind, delivery, hosts, when set, the
  revision.
- `PUT /projects/{id}/env/{name}` with `{lane, value, delivery, header, hosts, ports, revision}` (the
  revision read, so two edits never overwrite each other: 409 `changed`), and `DELETE`. Each with an
  operation id.
- `mend env [--project P]`, `mend env set NAME[=VALUE] [--secret] [--brokered --header H --host
  H...]` (a secret's value from standard input when not given), `mend env rm NAME`, `mend env load
  [.env] [--secret NAMES]` with `main`'s routing of names that look secret.
- The project's page gets **Variables and secrets**: two lists, add, rename, replace, remove, import
  `.env`; a secret's row shows how it is delivered and where, never its value.

## Tests

- Pure: the name and value rules, the `.env` parser (quotes, `export`, comments, a line it can't
  read is said, never dropped), the routing of names that look secret.
- Store (db): the lanes, the revision's compare-and-set, the audit, the seal opened only for a node.
- e2e (CI): a variable and a Direct secret in the agent's environment and a terminal's; a Brokered
  secret's placeholder in the workspace and the real header at the stand-in host, and not at
  another; a change applying at the next agent start and not before; the token search finding no
  secret in a log, a command line, `/metrics`, the node's files or a Brokered one in the workspace.
- `docs/blood-secrets.md` gets a row, and `secrets_e2e_tests.blood` a marker.

## Open questions

1. **When a change applies.** At the next agent start only (above), or also by restarting an idle
   agent as a replaced login does? The second puts a rotated secret in place sooner; it also stops
   an agent the person may be about to prompt.
2. **Which network policies allow Brokered secrets.** `main` allows them only under an elevated
   policy. Here the proxy already brokers agent logins under every policy; a project secret's hosts
   must be ones its policy reaches. Is that enough, or does a Restricted project refuse them?
3. **Per-person secret files** (`~/.aws/credentials`, a kubeconfig). Here the `home` chain saves the
   home, so a file written there is saved, sealed, and restored on another machine. `main` keeps
   them out of its captures by path. Left out of this piece, as a later one, unless you want it in.
