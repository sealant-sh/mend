# Secrets in Blood Mend

What each secret the server, the node, the proxy and the guest hold is, where it is in plain text,
and where it can and cannot go. "Same user" means a process of the same Unix user, or root: one
that may read `/proc/<pid>/environ` and the program's own files anyway. Anyone on the machine may
read a process's command line (`/proc/<pid>/cmdline`), so no secret goes there.

`apps/mend-server/src/secrets_e2e_tests.blood` (the `db` suite, in CI) checks this end to end: a
server and a node of the rig, each exporting to a stand-in collector, run a session's turns with
secrets planted (the person's key, the node's token, the master key, an agent login, the database
password when the rig's has one, given in a 0600 file, and the collector's authorization header).
Every log, every export body, `/metrics`, every process's command line (read every 50 ms while the
turns run) and every file of the rig others may read (but what the stand-in collectors were sent,
whose headers hold the authorization header as a collector's do) is searched for each, by
`apps/mend-server/testdata/secrets_scan.py`, which reads them from a 0600 file and names a secret
found by its name, never its value.

The Git token is searched for by `gitexport_e2e_tests`, `gitmerge_e2e_tests` and
`gitmr_e2e_tests` (`gittoken_tests.blood`): planted as a login of a stand-in forge, through a
landing, an export of a stale workspace, a pull request and its merge, and a GitLab merge request
and its merge, in both forges' Basic forms. Every command line is sampled throughout, and
the server exports to a stand-in collector. At the end, its logs and the nodes', `/metrics`, the
export bodies and every file the rig made are searched (but the stand-in forge's, which keeps the
token as a forge does). So is each workspace: as root (every file, and every process's
environment and command line) and as the agent sees it (its environment and every file it can
read). A save holds what its workspace held, compressed and sealed, so the workspace searched
stands for its saves.

## Each secret

| Secret | Enters | Plain text in | Log, error, export, `/metrics` | `Show` | Command line | Another program's environment | Files |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| Database URL and password | `--database-url-file` (refused unless 0600), `MEND_DATABASE_URL`, or `--database-url` | `Options.database_url` is `Redacted`; exposed only to open the pool | never: `pg`'s errors and config show it redacted | redacted | only with `--database-url`, which the server warns of when the URL holds a password | none | `mend server`'s install writes it 0600 (`write_private`) and passes the file |
| Master key | `--store-key-file`, made 0600; an existing file is refused unless 0600 | `Keeping.master`, `LoginKey`: bytes, in no `Show` type | never | — | its path only | none | the key file, 0600; inside a `mend server backup` `.tar.gz` archive (0600, refused on restore unless 0600), with only its SHA-256 fingerprint in `manifest.json` |
| Backup `.pgpass` & `secrets/server.env` | `mend server backup`/`restore` standalone mode writes a `0600` `PGPASSFILE` in a `0700` temp dir (removed on exit); `mend server start --boot` optionally loads `secrets/server.env` via `EnvironmentFile=-...` | `PgConn.password` is `Redacted` | never | redacted | never | none (`PGPASSFILE` path only) | `0600` inside `0700` temp dir (deleted on exit); `secrets/server.env` 0600 |
| S3 keys | `MEND_S3_ACCESS_KEY_ID`, `MEND_S3_SECRET_ACCESS_KEY` or `_FILE` (refused unless 0600) | `objstore.S3`, no `Show` | never | — | never | the server's own environment only; git and Codex get an explicit one | the `_FILE` |
| Presigned URLs and the store's own tokens | made by the server for each object | `nodeproto.Put.url`, `Fetch.url`, `Fetch.data_key`: hidden from `Show` | a node's error names a URL by `objstore.url_place` only (`https://host`, `/store/…`) | hidden | never | none | never written |
| Agent logins (Codex `auth.json`, API keys, Claude tokens) | the API, `Redacted`; sealed with AES-256-GCM in the database | while the refresher runs, `auth.json` 0600 in a 0700 directory, removed after; in a workspace, the agent's file 0600 | never: reasons quote codes and words, not the secret | `Brokered.value`, `LoginFile.data` hidden | never | Codex's `HOME`/`CODEX_HOME` name the file; the agent sees placeholders, the proxy sets the real header | as above |
| Git logins (forge tokens) | the API, `Redacted`; sealed with AES-256-GCM in the database | opened from its seal for one use only: in the server by `gitpush` (a landing's and an export's push, its Basic header), `gitlend` (a workspace's lend, the same header) and `pulls` (GitHub's API, a Bearer token; GitLab's, its `PRIVATE-TOKEN` header); in the node and the workspace's proxy, the Basic header in memory (`ToNode.Git`, then the policy over the proxy's 0600 admin socket), set only on fetches of the repositories it names. Never in the workspace: the agent's git sends none | never: git's output is scrubbed of the token, its Basic form and base64; GitHub's answers are never shown | `nodeproto`'s `authorization` hidden; `GitLend`, `egress.Git`, `GitDoc` and `PolicyDoc` have no `Show` | never: config goes by `GIT_CONFIG_*` | **yes, by design**: `GIT_CONFIG_VALUE_n` of the `bash`, `timeout` and `git` the server runs, same user only | never written: the proxy's `egress.json` holds none |
| A project's secrets (docs/blood-project-env.md) | the API (`api.EnvDraft.value`, `Redacted`), or `mend env set NAME --secret` from standard input or a terminal that does not show it; `NAME=VALUE --secret` is refused; sealed with AES-256-GCM in the database under a key of their own ("mend project env 1"), with the project and the name as associated data | opened from its seal for one use only: `ensure_env`, into the `ToNode.Env` sent before each turn and on each change; in the node, in memory only (`EnvNow`), never in the session's directory; a Brokered one's value in the node and the workspace's proxy alone, given over its admin socket with the agent's logins | never: the audit and `project.env_changed` name it, never its value; a change's operation id is an HMAC under the key, never a plain hash of the body | `EnvVar.value` hidden | never: `mend env` reads it apart, and the guest's `Start` carries it | **yes, by design, when Direct**: the agent's process and everything it starts, in the workspace; when Brokered, never: the workspace holds its placeholder, and the proxy sets the value in its header to its hosts | never written by Mend; what the agent writes of it is in its saves, sealed |
| A session's tools token (docs/blood-git-logins.md, 8) | made by the server for each session: an HMAC-SHA-256, under a key of its own from the master key ("mend tools 1"), of the organization, the session and the tools it may call; never stored | sent to the session's node in `ToNode.Tools` (`ToolsToken.token` hidden); in the node, in memory only (`ToolsNow`), never in the session's directory, and written out only into the body of a post (`ToolPost`, `apps/mend-node/src/tools.blood`), since a `Redacted`'s JSON is "<REDACTED>"; in the server, `nodeproto.ToolWord.token` is `Redacted`, and compared in constant time | never: a refusal is a status and a code | hidden | never | none: never in the workspace; the agent's MCP server reaches only the guest, and the node adds the token | never written |
| Node tokens | made on the node, written 0600 (`write_private`); the server keeps a hash | `Redacted` from the file to the `Authorization` header | never | — | its path only | none | the token file: the node refuses one others may read |
| People's access keys, cookies, the device secret, pairing polls | headers and the API; the database keeps hashes | `Redacted` in `auth.blood`; `Web.device_secret` is in no `Show` type; `ApprovalAsk.poll`, `ApprovalPoll.poll` hidden | requests are logged by route code only | hidden | never | none | the CLI's `login.json`, 0600 |
| Invitation and reset links | made once, shown once | `api.Link`, `OrgMade`, `Invitation`: token and link hidden from `Show` | never | hidden | `mend join` and `mend password reset` ask for the link; one given on the command line still works, and is warned of | none | none |
| The proxy's CA key | `mend-egress ca`, written 0600 in a private directory | `Policy.ca_key`, no `Show`; over the admin socket, 0600 | never | — | its path only | none | the key file, 0600; only `ca.pem` goes into a workspace |
| The proxy's admin token | made once per workspace by `egress.node` (`getrandom`, 32 bytes hex), written 0600 in `admin.token` and `egress.json` inside the 0700 `egress/` directory | `Redacted` in `mend-egress` (`Proxy.admin_token`) and `egress.node`, sent in `X-Mend-Admin-Token` over the 0600 admin socket, compared in constant time | never: missing or wrong token returns 401 `unauthorized` | redacted | never (config file path only) | none | `admin.token` and `egress.json`, both 0600 in a 0700 directory; checked by `secrets_e2e_tests.blood` |
| OTLP headers, `SENTRY_DSN` | the environment | `Redacted` | never: a failed request is a code | redacted | never | the node's `docker` commands inherit the node's environment: same user only | none |
| A terminal's ticket (docs/blood-terminals.md) | made by the server for `POST /sessions/{id}/terminals`, shown once in its answer; the server keeps its hash in memory, for 30 s and one use | the answer's `ticket`, and the client's `Sec-WebSocket-Protocol` offer `mend.ticket.<ticket>`, never a URL | never: the upgrade reads the header and logs nothing of it, a refusal is `403 ticket` with no more said, and the 101 answers `mend.terminal.v1` alone. The access suite's terminal test reads the server's whole log for every ticket it was given (`terminal_e2e_tests.blood`) | — | never | none | none |
| A forge fetch's bridge token (docs/blood-kept-packs.md, "Built: a forge's repository") | made by the node for one fetch into what it keeps: 24 random bytes, `Redacted` | the bridge's standard input (`mend-guest bridge`, the node's child), and the `Proxy-Authorization` git sends the bridge, which compares it in constant time and takes it out before the proxy; never reaches the proxy, the forge or a workspace | never: git's words are scrubbed of it (`forge_scrub`), the bridge logs no head. `keptforge_e2e_tests` searches every file of the rig for each token a test's node made (`MEND_NODE_TEST_BRIDGE_TOKENS`, 0600), plain and as Basic | — | never: it goes on standard input and in `GIT_CONFIG_VALUE_n` | **yes, by design**: `GIT_CONFIG_VALUE_n` (`http.proxy`) of the node's own `git`, same user only | never written, but to a test's own 0600 file |
| A repository URL with a login in it | — | refused: a project's URL may not hold one (`api.holds_login`); connect a Git login for the host instead | — | — | — | — | — |

## A secret file from a container's mount

The server refuses a secret file that another user may read or write (`private_file_problem`): the
master key, `MEND_S3_SECRET_ACCESS_KEY_FILE` and `--database-url-file`. Mend ships no container of
the server and plans none: `mend server start` runs Postgres in Docker and the server and node as
programs of the user's own (in 4.4, as that user's systemd service). An operator who runs the server
in a container anyway gets secrets mounted 0444 (Docker) or 0440 (Kubernetes with an `fsGroup`),
which it refuses, saying why. Any one of these gives it the value:

- the variable in place of the file: `MEND_S3_SECRET_ACCESS_KEY`, `MEND_DATABASE_URL`, which only
  the server's own user (and root) can read in `/proc/<pid>/environ`;
- the mount made 0400 and the server's user's: Compose's `secrets:` entry with `mode: 0400` and
  `uid:`, or Kubernetes' `defaultMode: 0400` with no `fsGroup` on the pod;
- a copy made at start, before the server runs: `install -m 600 /run/secrets/database-url
  "$HOME/database-url"`, and `--database-url-file "$HOME/database-url"`.

The master key is written by the server itself, 0600, on a volume it can write: it is never a
mounted secret.

## What this changed

- A secret file another user may read or write is refused, as the node's token file already was:
  the master key, `MEND_S3_SECRET_ACCESS_KEY_FILE` and `--database-url-file`
  (`private_file_problem`).
- A project's repository URL that holds a login (an http(s) URL with a user part, or any with a
  password) is refused. It would have been kept, listed, passed to git on its command line in the
  guest, and quoted in errors.
- `--database-url` with a password says that any process on the machine can read it there.
- `mend join` and `mend password reset` ask for their link instead of taking it on the command line,
  and warn when one is given there.
- A node's error about a URL it cannot reach names the URL's place, not its signature or token.
- Fields that held a secret in a `Show` type are hidden from it, or the type no longer derives it.

## Left as they are

- A Git login is in the environment of the git the server runs (`GIT_CONFIG_VALUE_n`): a process of
  the same user may read it while the push runs. A 0600 config file would be read the same way.
- The node's `docker` commands inherit its environment, so the OTLP headers and Sentry's DSN, when
  set, are in theirs.
- `guestproto.Request.WriteFile.data` (a file's contents, a login's among them) is shown by `Show`:
  no code shows a request, and a variant's field cannot be hidden by the derive.
