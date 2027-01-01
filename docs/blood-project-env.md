# A project's variables and secrets

What a project gives every workspace of its sessions besides its code: environment variables, and
secrets that are either handed to the workspace or kept out of it. This page is the design, agreed
before any code. Piece 4.2b, SLNT-1792. It is built in two PRs: variables and Direct secrets with
the API and the CLI (built: `pkg/projectenv`, `pkg/store/src/projectenv.blood`, migration 24,
`apps/mend-server/src/projectenv.blood`, `ToNode.Env`, `apps/mend/src/env.blood`), then Brokered
secrets. The console's page comes after both. "As built" below says where the first PR differs
from the design.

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
  - **Brokered**: a placeholder (`mend_sec_` and 24 characters) as the variable. Mend never puts
    the value in the workspace: the workspace's proxy puts it in one header of the HTTPS requests to
    the hosts the secret names, and nowhere else. The hosts named are trusted with it: see "What
    comes back" for what a host that echoes a request can hand the workspace. It is the path the
    agents' API keys take now (`nodeproto.Brokered`).

A Brokered secret names its **header** (`Authorization`), its **hosts** (exact names, no wildcards, no
addresses), and optionally **ports**, **methods** and **path prefixes**.

### What the proxy replaces, and what it cannot

- In a request to one of the secret's hosts and ports, in the header it names, the proxy replaces
  the placeholder where it stands in that header's value, and leaves the rest of the value as it
  is: `Authorization: Bearer mend_sec_…` goes out as `Bearer <value>`, `token mend_sec_…` as
  `token <value>` (`apps/mend-egress/src/proxy.blood`, `f.value.replace(placeholder, value)`).
- A request that does not carry the placeholder in that header goes out unchanged: no secret is
  added to it. A placeholder in another header, in the URL or in the body is left as it is, and so
  is one sent to any other host.
- A request that carries it but whose method or path the secret does not allow is refused (403
  `secret_scope`), never sent with the placeholder.
- **Only where the proxy reads TLS**: a secret goes in only on an HTTPS request the proxy ends TLS
  for, on a port the secret names. A request over plain HTTP, to `http://api.example.com` or on any
  other port, the secret's ports too, goes out with the placeholder as it is: the proxy never puts a
  value on a connection anyone on the way could read.
- **Basic auth does not work**: the client base64-encodes `user:placeholder`, and no placeholder
  survives that. Neither does a value the client signs with (an AWS key pair, an HMAC), since the
  client computes with the placeholder. Such a secret is given Direct, or as a Git login where it
  is one.

### What comes back

- A response's head that holds the value exactly (a header echoed back, as a debugging endpoint's
  `X-Echo` or a `Set-Cookie` made of it) comes back to the workspace with the placeholder in its
  place (`apps/mend-egress/src/conn.blood`, `redactions`), and a chunked body's trailers are dropped
  on a connection the proxy reads.
- **The body is relayed as it is.** A host named in the rule that returns the value in a response's
  body (an endpoint that echoes the request's headers as JSON, as `httpbin`'s `/headers` does), or
  returns it changed in the head (encoded, base64 or percent-encoded, or split across headers), hands
  the value to the workspace. Nothing the proxy could do to a body would catch every form (it may be
  compressed, chunked, or the value cut across two reads), so the rule's hosts are exact names,
  widening a rule needs the value again, and `mend env` says where each goes: name only hosts that
  are the API the secret is for.

### How the proxy reads HTTPS (built, for the agents' keys and the Git logins)

- Each workspace has its own CA, made by `mend-egress ca` on the node the first time the workspace's
  proxy starts (`egress.node.ca_cert`). Its key is 0600 in the node's directory for that workspace
  and never leaves the machine, nor goes into the workspace; it goes when the workspace is removed.
- The proxy opens TLS only to the hosts a secret or a Git lend names, or a Restricted rule with
  methods or paths (`egress.Policy.intercepts`), minting each host's leaf on first use. Every other
  connection it passes through unread.
- The guest trusts the CA beside the image's own roots before anything runs (`mend-guest`'s
  `trust_ca`): added to the system bundles (`/etc/ssl/certs/ca-certificates.crt` and the Red Hat
  and Alpine paths), kept at `/etc/mend/ca.pem` and where `update-ca-certificates` finds it again,
  and named for every process: `NODE_EXTRA_CA_CERTS`, `SSL_CERT_FILE`, `REQUESTS_CA_BUNDLE`,
  `PIP_CERT` (also in `/etc/profile.d/mend-ca.sh`).
- So curl, git, OpenSSL's programs, Python (`ssl` and `requests`), Node, Go (which reads the system
  bundle and `SSL_CERT_FILE`), Ruby and Rust with the system's roots trust it. Java reads its own
  store, so each JDK the image has gets the CA too (`mend-guest`'s `trust_java`): each directory of
  `/usr/lib/jvm`, `/opt/java` and `/usr/local`, and `$JAVA_HOME`, that holds `bin/keytool` and
  `lib/security/cacerts`, with that JDK's own keytool, each store once (Debian's JDKs share
  `/etc/ssl/certs/java/cacerts`), under an alias of the CA's own (`mend-workspace-` and 16 hex of its
  SHA-256), and marked in `/etc/mend/java-trusted` so a second boot runs no keytool. A store not
  marked is asked first (`keytool -list -alias`), so one that holds the alias already, its marks
  lost, is taken as trusted, not refused. A keytool that fails, or takes more than two minutes, is a
  warning record, and stops nothing. A program that pins
  its own roots or a certificate does not trust it, by design.

## Who may do what

- Anyone who may see the project reads the names of both, the values of variables, and for each
  secret how it is delivered and where.
- Its owner, and the organization's owners, add, change, rename and remove them (a new
  `access.Action.ProjectEnv`, decided by `decide` like the rest).
- **Where a secret may go is bound to its value.** Making a secret Direct, changing a Brokered
  secret's header, or adding a host or a port needs the value given again, so nobody sends on a
  value they don't know. Removing a host, a port, a method or a path needs no value: it only
  narrows where the value goes.
- A shared project's variables and secrets reach every member's sessions in it, on whatever machine
  runs them: that is what putting them on the project means, and the page says so where they are
  set (see "Who can read them on a machine").

## Limits and names

- Names: `[A-Za-z_][A-Za-z0-9_]*`, at most 128 bytes. One name is either a variable or a secret,
  never both.
- Refused, each with words that say why:
  - `MEND_*`: Mend's own.
  - What the workspace needs to work: `PATH`, `HOME`, `USER`, `SHELL`, `TERM`, `LANG`,
    `HTTP_PROXY`, `HTTPS_PROXY`, `NO_PROXY` (and their lower-case forms), `SSL_CERT_FILE`,
    `NODE_EXTRA_CA_CERTS`, `REQUESTS_CA_BUNDLE`, `PIP_CERT`, `GIT_CONFIG_*`, `LD_*`.
  - **What the agents themselves read**, which would change which account pays, where the
    conversation goes, or where the agent keeps it, for every member of a shared project. Read from
    the pinned binaries (Claude Code 2.1.358, Codex 0.180.0, `pkg/runtime/src/base.blood`): every
    `ANTHROPIC_*` (`ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, `ANTHROPIC_BASE_URL`,
    `ANTHROPIC_MODEL`, `ANTHROPIC_CUSTOM_HEADERS` and the Bedrock, Vertex and Foundry ones),
    every `CLAUDE_*` (`CLAUDE_CODE_OAUTH_TOKEN`, `CLAUDE_CODE_USE_BEDROCK`, `CLAUDE_CODE_USE_VERTEX`,
    `CLAUDE_CONFIG_DIR` …), every `OPENAI_*` (`OPENAI_API_KEY`, `OPENAI_BASE_URL` …), every
    `CODEX_*` (`CODEX_HOME`, `CODEX_API_KEY`, `CODEX_ACCESS_TOKEN`, `CODEX_CA_CERTIFICATE` …), and
    `AWS_BEARER_TOKEN_BEDROCK`. A refusal says: "OPENAI_API_KEY is what the agent reads for its own
    login, which Mend gives it: name your app's key otherwise, say MYAPP_OPENAI_API_KEY, and read
    that in the app." The agent's own login is a login, connected with `mend connect`.
  The list is checked against each new pinned version of either agent, as the transcripts are.
- Values: any bytes but NUL, at most 32 KiB each; at most 200 entries and 256 KiB in all for a
  project.
- A value may not be a Git login or an agent login the server already lends (compared when it is
  saved, as the token search compares): a Git token is a Git login, never a variable.

## How they are kept

- In a table of the project's (`project_env`: name, lane, delivery, hosts, ports, methods, paths,
  revision, who and when).
- Secrets' values sealed under the server's master key, AES-256-GCM, as agent logins are (migration
  9's way), `std.Redacted` from the request body on. Opened only to be sent to a node, for one
  workspace.
- Each change bumps the project's **env revision**, and is in the audit log with who, what name, and
  which lane (never a value). Each live session's record gets `project.env_changed` `{revision,
  names}` in the transaction, whose words say when it applies (below).
- **A project's deletion** (`docs/blood-projects.md`, #2385) deletes its variables and secrets in
  the deletion's own transaction, with its sealed key, not at the purge: no session can start in a
  deleted project, and keeping a secret until the purge would only keep it readable. The audit says
  how many went, with no name.

## How they reach a workspace

- The node is sent them as `ToNode.Env { session, revision, variables, direct, brokered }` (node
  protocol bump), the way Git lends go (`ToNode.Git`): with the turn that starts the agent, and
  again on each change for a session it serves. It keeps them in memory only: never in the
  session's directory, its log, `workspace.json` or the ledger file. A node that starts again asks
  for them again before it starts an agent.
- Variables and Direct secrets go in the `env` of the guest's `Start` of the agent's process.
  They are never on a command line. Nothing else gets them today: `mend-node exec` starts a
  process without them, and a terminal will get them when it is built (`docs/blood-terminals.md`).
- Brokered secrets go to the workspace's proxy as `Brokered`, the agent logins' way; their
  placeholders go in the `env` as the variable.

### When a change applies

Split by where the value lives:

- **Brokered: at once.** The value is in the proxy and the placeholder need not change, so a new
  value, a removed secret, or changed hosts reach the proxy as soon as the node has them, in a
  running turn too. That is what makes revoking one real. A removed secret's placeholder stays in
  the running agent's environment and goes out as it is: it is worth nothing.
- **Variables and Direct: from the next prompt.** Nothing is stopped when the change is made. When
  the next prompt comes and the workspace's env revision is not the project's, the node starts the
  agent's process again first and resumes its conversation, as it does for a replaced login
  (`drive`'s `replace_due`), and the same about work still running in the background there. A
  turn that is running keeps what it started with. The person reads, in the session and on the
  page: "applies from your next message".

## Network policy

Brokered secrets work under every policy, Restricted included, for hosts the project's policy
reaches; a host it does not reach is refused when the secret is saved, in words. **A secret never
opens a host.** If the policy later drops one of its hosts, a request there is refused as any other
is, and the secret's row says "its host api.example.com is no longer reachable under this project's
policy".

## What the saves carry

A save captures the workspace's files, not its processes' environment: a variable or a secret is in
no save by itself. But the agent can write what it reads into a file (a `.env` it makes, a log, its
conversation in `~/.codex` or `~/.claude`, which the `home` chain saves): a Direct secret may then be
in a save, sealed like everything in it. Mend never puts a Brokered one in the workspace. The page
says this where a secret is added: **Direct: the agent can read it, and what it writes is saved.
Brokered: Mend keeps it out of the workspace; the hosts you name are trusted with it.**

## Who can read them on a machine

The node holds both kinds in memory while it serves the session, and the proxy holds Brokered
values: whoever runs that machine, and anyone who can sign in to it as the user that runs
mend-node, can read them, as they can read the session's code and logins already
(`docs/blood-machines.md`). Who that is follows from who may pair it:

- a member's own machine, paired by that member with their password: it runs only their sessions,
  so a shared project's secrets reach it only in that member's sessions;
- an organization's machine, paired by an organization's owner: it runs every member's sessions.

So a project's owner who adds a secret trusts with it every member who can run a session there, on
their own machine, and the organization's owners' machines. The page says so beside **Secrets**.

## The API, the CLI and the console

- `GET /projects/{id}/env`: names, variables' values, secrets' lane, delivery, hosts, when set, the
  revision.
- `PUT /projects/{id}/env/{name}` with `{lane, value, delivery, header, hosts, ports, methods, paths,
  revision}` (the revision read, so two edits never overwrite each other: 409 `changed`), and
  `DELETE`. Each with an operation id. A change of where a secret goes without its value, when the
  rule above needs it, is 409 `value_needed`.
- `mend env [--project P]` lists them.
- `mend env set NAME=VALUE` sets a variable. **A secret's value is never on the command line**,
  where the shell keeps it and `/proc` shows it: `mend env set NAME --secret` reads it from standard
  input, or asks for it (not echoed) on a terminal; `NAME=VALUE --secret` is refused, saying so.
  `--brokered --header H --host H [--host H…] [--port N]` makes it Brokered.
- `mend env rm NAME`.
- `mend env load [.env] [--secret NAMES] [--all-secret]`: `main`'s routing of names that look secret
  (`TOKEN`, `SECRET`, `PASSWORD`, `PASSWD`, `CREDENTIAL`, `APIKEY`, a `_KEY` ending). A routed
  secret is **Direct**, since a file names no hosts; making it Brokered is a later `mend env set`.
  Before anything is stored it prints each name and where it goes (variable, or secret, Direct)
  and each line it cannot read, and stores on `--yes`, or when asked on a terminal.
- The project's page gets **Variables and secrets**: two lists, add, rename, replace, remove, import
  `.env`; a secret's row shows how it is delivered and where, never its value.

## Tests

- Pure: the name and value rules (the agents' names among them), the `.env` parser (quotes,
  `export`, comments; a line it can't read is said, never dropped), the routing of names that look
  secret, the rule of where a secret may go without its value.
- Store (db): the lanes, the revision's compare-and-set, the audit, the seal opened only for a node,
  a project's deletion taking them in its transaction.
- e2e (CI), the first PR: a variable and a Direct secret in the agent's environment and a
  terminal's; a change reaching the agent at the next prompt and not in the running turn; the token
  search finding no secret in a log, a command line, `/metrics` or the node's files.
- e2e (CI), the Brokered PR: the placeholder in the workspace and the real header at the stand-in
  host, as `Bearer <value>`, and not at another host, nor in another header; a request without the
  placeholder unchanged; a changed value reaching a running turn; the token search finding no
  Brokered value in the workspace, as root or as the agent.
- `docs/blood-secrets.md` gets a row, and `secrets_e2e_tests.blood` a marker.

## As built (the first PR)

- **One route for every change, all or none**: `POST /projects/{id}/env` with `{changes: [{name,
  lane, value, delivery, remove}], revision}`, under an operation id, as the network policy's is:
  the API has no `PUT` or `DELETE`. The changes are made together or not at all: one revision for
  all of them, one `project.env_changed` in each live session (`count` says how many, and its words
  too), and an audit row for each name. The sessions are told once the change is in, each in a
  transaction of its own with its row locked first, never under the project's lock (as
  `say_repository_changed` is): a person's action on a session locks the session and then shares the
  project's, so telling them under the project's lock could deadlock, and a change never waits on
  a busy session. `mend env set` and `rm` send a list of one, and `mend env
  load` the whole file. A refusal names every change at fault: 400 `invalid` for one the route
  refuses (a change whose name is not one is named by its place, never by what stands before its
  =); 409 `stale` when read at an older revision; 409 `other_lane` for names in the other lane,
  `absent` for ones to remove that are not there, `refused` when both; 409 `over` for the limits,
  all of them together. A secret on a server with no master key is 503 `no_logins`. `GET
  /projects/{id}/env` answers `{project, revision, variables, secrets, reach}`, and so does every
  change.
- **Brokered** came in the second PR: see "As built (the Brokered PR)".
- **Who may change them**: the project's creator, or an owner who sees it (`ChangeEnv`), by key too:
  a person's own script sets its own project's variables.
- **A value that is a login**: a value, of a variable or a secret, that is or holds one of the
  person's own Git logins, or is held in one of their agent logins, is refused, in words: a
  variable's is read by everyone who sees the project. Only the person's own are compared:
  comparing with everyone's would tell a member whether a guess is someone's token.
- **A `.env` file** is read as `pkg/projectenv`'s `parse_dotenv` says: a quoted value to its closing
  quote across lines, as a PEM key is written; a quote that never closes is said at its first line,
  and nothing after it is read, so no line of a key becomes an entry of its own. An escape in double
  quotes that is not one (`\d`) keeps its backslash. A value with `$NAME` or `${NAME}` is stored as
  it stands, and the plan says so beside it. `mend env load` stores the file whole or not at all: a
  name refused or a line not read stores nothing, and says each, with the command that stores the
  rest (`api.env_load_command`): `--skip NAME[,NAME]` leaves names out, `--rename OLD=NEW[,..]`
  stores one under another name (an agent's own `OPENAI_API_KEY` as `MYAPP_OPENAI_API_KEY`), and
  `--skip-unread` leaves out the lines not read, except after a quote that never closes, which no
  choice gets past. The plan lists what is skipped and renamed, and why each secret is one.
- **A URL with a login in it is a secret**, whatever its name (`projectenv.url_credential`): a
  password (`scheme://user:pass@…` or `scheme://:pass@…`, percent-encoded or not, and one holding a
  `/`, `?` or `#` that was not encoded, when what follows the last colon before the cut is no port
  and an @ comes after), or, for http and https, any user part, which is a token
  (`https://ghp_…@github.com/o/r`). `mend env set NAME=VALUE` with one is refused as a name that
  looks like a secret's is, unless `--variable`. When in doubt it is a secret: that costs a person
  one `--variable`, and the other way round a password read by everyone who sees the project.
- **The cases** of the `.env` reader and of the routing are one file, `pkg/projectenv/testdata/
  dotenv.json`, which `pkg/projectenv`'s tests and the console's read alike: `parse` cases (a file's
  text, the entries it gives, the lines it does not read, with why) and `route` cases (a name and a
  value, the lane, and why).
- **A secret from standard input** loses one final newline, and nothing else; bytes that are not
  UTF-8 are said to be so.
- **The words for the agents' own names** give the way that works: "OPENAI_API_KEY is read by the
  agent itself, which would use it in place of its own login for every session of the project: save
  it as MYAPP_OPENAI_API_KEY, and start your app with OPENAI_API_KEY="$MYAPP_OPENAI_API_KEY" in front
  of its command". The e2e checks that way on the built thing: the agent's environment holds
  `MYAPP_OPENAI_API_KEY`, not the app's key as its own, and a command started as the words say
  reads the app's key.
- **Sharing**: a shared project's view and every secret set there say, in one sentence, that its
  secrets reach every member's sessions in it, and so on their own machines; `mend project share`
  says the same when the project has secrets. Nothing is refused.
- **They reach the node before each turn**, whole (`ToNode.Env`, node protocol 17), as the network
  policy does: the node may have let the session go since the last. It keeps them in the session's
  book and its slot, in memory only. The agent's process starts with them; at a turn's start a
  process that started at another revision is stopped, and the turn runs on a new one that resumes
  the conversation (`drive`'s `env_changed`, the way a changed login is). A process started by
  `mend-node exec` does not get them: that is an operator's command on the machine, not the
  person's. There is no terminal yet.
- **The CLI** is `mend env [--project P]`, `mend env set NAME=VALUE [--variable]`, `mend env set NAME
  --secret`, `mend env rm NAME` and `mend env load [FILE] [--secrets A,B] [--all-secret] [--yes]`. A
  variable whose name looks like a secret's is set only with `--variable`. The e2e loads a file
  with a PEM key, a comment, a refused name and a name in the other lane: refused whole, then stored
  whole, one event in the session.
- **The secrets scan** (`secrets_e2e_tests.blood`) plants a project's Direct secret too, and finds it
  in no log, export, `/metrics`, command line or file others may read.

## As built (the console)

- **The project's page** has **Variables and secrets** after its network: two lists, each saying
  how many it holds, a field that finds a name once there are more than 12, and add, change,
  replace, remove and import a `.env` file. A variable's value is shown, folded to three lines
  when it is long, with a button that shows it whole; a secret's row says only how it is delivered,
  who set it and when.
- **What the reader may do** comes with the view: `may_change` (decided as a change is, by the same
  `access.decide` on `ChangeEnv`, asked before the route's gate) and `keeps_secrets` (the server has
  its master key). Without `may_change`, no control is offered, and the page says who changes them;
  without `keeps_secrets`, "This server keeps no secrets" stands in place of "Add a secret", before
  anyone types one. The access walk checks `may_change` against `decide` for every person who reads
  a project's env, by key and by sign-in.
- **A value typed is the form's alone**: never in the query cache, the address or storage, and gone
  when the form closes. A secret's value is hidden as it is typed, over several lines, with a Show
  button. A variable whose name looks like a secret's, or whose value is a URL with a password or a
  token in it, says so as it is typed and offers to make it a secret: the value goes with it.
- **A move between lanes** is one change: an item with `move` sets a secret over a variable of the
  same name, at one revision, never without either. The store makes the row a secret in place (its
  lane, its value cleared, the sealed value written in one upsert), and the audit row and the
  session's event say `moved`. Only a variable moves, to the secrets: a `move` to the variables is
  refused in words, since it would show what was hidden, and without `move` the other lane is
  refused as before (`other_lane`). A move does not undo who could read the value while it was a
  variable, so where the page offers one it says so: "Its value until now could be read by anyone
  who could see this project. If that matters, change it where it was issued, and save the new one."

- **An import** is read in the browser by the console's copy of `parse_dotenv` and routed as `mend
  env load` routes (`web/src/lib/env.ts`); both languages' tests read the same cases
  (`pkg/projectenv/testdata/dotenv.json`), so the two can't drift. Each entry the server would
  refuse, and each line that is not read, needs an answer before anything is saved: "Leave it out",
  or "Save it as MYAPP_…" where the refusal suggests a name, or "Move it to the secrets" for a name
  that is a variable now. Once answered, a row says what it came to, with a way back ("Change",
  "Put it back"), and the plan's one filled button is its Save. A quote that never closes can't be
  answered: nothing after it was read, so the file is fixed and chosen again. Nothing is left out
  without the person saying so, the button counts what will be saved, and the rest goes as one
  change.

## As built (the terminal's move)

- **`mend env set NAME --secret`** over a variable is refused before anything is sent, with the
  command that moves it: `mend env set NAME --secret --move --project id:…`. With `--move` it is one
  change at the revision read, and the command says who could read the value until now. A
  variable set over a secret (`NAME=VALUE`) is refused: a secret never moves to the variables.
- **`mend env load`** reads the project's variables and secrets before it prints its plan, and
  sends the change at that revision, so a change made meanwhile refuses it (409 `stale`) and
  nothing the person did not see is moved. A name that is a variable now goes to the secrets only
  when `--move NAME[,NAME]` names it. When only the routing's guess sent it there, the refusal
  names both ways out: `--move NAME` makes it a secret, `--variables NAME` keeps it a variable. The
  printed command that stores the rest picks `--move`, the safer one. `--variables` keeps names
  variables whatever they look like (the exception under `--all-secret`), and says so beside a
  value that is a URL with a password in it; a name in both `--secrets` and `--variables` is a
  usage error. A name that is a secret now stays one when only the guess would send it to the
  variables ("a secret, as it is now"), as the console's import keeps it; named in `--variables`,
  it is refused, and the refusal and its command keep it a secret with `--secrets NAME`.
- **The server's words** for the other lane name the way that works: "give move with the change to
  move it to the secrets in one change" for a variable, and "a secret never moves to the variables:
  that would show what was hidden" for a secret.

## As built (the Brokered PR)

- **The rule** (`egress.brokered_rule`, the proxy's own check, so the server never keeps one the
  proxy refuses): one header, a token and not one that frames or routes a request (`host`,
  `content-length` and the like), lower-cased; 1 to 16 hosts, exact names, no wildcard and no
  address; ports 1 to 65535, 443 when none; methods, upper-cased, any when none; paths that
  start with `/`, any when none. `pkg/projectenv`'s `Reach` is the same rule as the server keeps it.
- **The placeholder** is `mend_sec_` and 24 of `[a-z0-9]` from the server's randomness
  (`projectenv.placeholder_of`), made once when a secret becomes Brokered and kept while it stays
  so: the workspace holds it, and a new value or a narrowed rule changes nothing there. A value the
  proxy would refuse is refused first (`egress.brokered_value_problem`: shorter than 8 bytes, over
  8192, not one header line, or inside its placeholder or holding it), since a policy the proxy
  refuses takes every secret of the workspace's with it.
- **Kept** (migration 27): `project_env.rule` (jsonb) and `placeholder`, with a check that a Brokered
  row has both and no other has either; `projects.env_direct_revision`, moved only by a change of
  what the agent's environment holds (a variable, a Direct secret, a Brokered one added, removed or
  made Direct). The agent starts again when that revision moved, never for a new Brokered value.
- **The API**: `EnvItem` takes `header`, `hosts`, `ports`, `methods`, `paths` and `keep`; `keep`
  sends no value and keeps the one held, when the rule only narrows where it goes: a host, a port,
  a method or a path taken away (`projectenv.value_needed`). One that adds any, another header, or
  Direct is 409 `value_needed`, naming what it would add ("it would go to another host,
  files.example.com"), so nobody sends a value on that they do not know. `EnvEntry` of a Brokered
  secret answers its `placeholder`, the rule, and `unreached`: each host the project's policy does
  not reach now.
- **A secret never opens a host**: under Restricted, one whose host or port the policy does not
  list is refused when saved ("an owner allows it in the policy first"), and the proxy never adds a
  rule for it (`egress.Secret.opens` is false for a project's secret, as it is not for the agents'
  logins, whose endpoints the node opens). If the policy later drops its host, `mend env` says it
  goes nowhere there.
- **To the node** (protocol 19): `ToNode.Env` carries `direct_revision`, `brokered` (with methods
  and paths) and `version`, one of the server's sequence with the agent's logins and the Git lends,
  since the node gives the proxy one set of all three (`lend_from`). The engine's sweep sends a
  changed env at once to each workspace that holds an older one, so a new value, a removal or a
  narrowed rule reaches the proxy in a running turn. After a restart the node waits for the env too
  before it gives the proxy a set (`lend_known`).
- **The CLI**: `mend env set NAME --brokered --header H --host H[,H] [--port N[,N]] [--method
  M[,M]] [--path P[,P]] [--keep]`, the value from standard input or a terminal that does not show
  it, none with `--keep`. It says the placeholder and where the value goes; `mend env` shows each
  Brokered secret's rule, its placeholder and the hosts the policy does not reach.
- **A new value keeps how a secret is delivered.** A secret's change with no `delivery` is
  delivered as the secret is now, its rule and placeholder too (`delivery_for`), and is Direct only
  for a name new to the secrets, a variable moved to them included. So a key is rotated by its value
  alone, and nothing that gives a value the ordinary way puts a Brokered secret's value in the
  workspace: `mend env set NAME --secret`, `mend env load` (whose plan says "a secret, as it is now: brokered") and the console's Replace and import send no delivery. `mend env set NAME --secret` over a
  Brokered one answers that it stays brokered, and where it goes. An explicit `direct` is the one
  way to make a Brokered secret Direct: `mend env set NAME --direct`, whose answer says "It was
  brokered: its value is now in the workspace's environment, where the agent can read it, from each
  session's next message." A header or hosts with no `brokered` to go with them are refused in
  words, never taken as Direct.
- **A variable moved straight to a Brokered secret** works in one change: `move` with `delivery:
  brokered` and its rule makes the variable's row a Brokered secret in place, its value cleared,
  with a new placeholder, and the agent's environment holds the placeholder from the next message.
- **The console** sends no delivery from Replace and import, and a Brokered secret's row says where
  it goes in the words `mend env` uses ("Brokered, as mend_sec_…, in the authorization header to
  api.stripe.com, for GET and paths /v1/."), with each host the policy does not reach now; Replace
  over one says it stays brokered. Setting a secret Brokered from the console: see "As built (the
  console's stand-in)".
- **A Direct secret made Brokered** says what that does not undo, as a variable made a secret does:
  "Its value until now was in the workspace's environment, where the agent could read it and write
  it to a file, and a running agent holds it until its next message. If that matters, change it
  where it was issued, and save the new one." What the agent wrote of it is in its saves.
- **A change seconds after another** reaches the proxy at once: the node keeps a `Tried` of the
  env's version, as it does of the Git lends', and only a failed try of the same version waits its
  15 s. The engine's sweep keeps a `Set` of the sessions it asks about, and forgets on every channel
  a session the store no longer answers for.
- **The e2e** (`projectenv_e2e_tests.blood`, the `db` suite, against the stand-in internet's
  `api.test`): the agent holds the placeholder; `Bearer <value>` reaches the host in its header, and
  the placeholder goes out as it is in another header and to another host; a request without it
  goes out unchanged; an echo of the header in the response's head comes back as the placeholder;
  over plain HTTP, on a port the rule names, the placeholder goes out as it is; a method and a path
  the rule does not allow are 403 `secret_scope` and never sent; a new value goes out from the running workspace with no message and its agent left as it
  was, and the next message keeps the agent too; neither value is in the workspace (files, command
  lines, environments, as root and as the agent), a log or a file of the rig; that search finds, in
  the same run, a canary file it writes and the placeholder in the agent's environment, so a search
  that broke cannot pass. The secrets scan plants a Brokered one beside the Direct one.

## As built (the console's stand-in)

- **What the agent gets** is asked in Add a secret and Replace, under the value: "The value itself"
  (Direct) or "A stand-in, never the value" (Brokered), each said in words that need neither name.
  A new secret starts at the value itself; a name like an API key's or a token's says "This looks like
  an API key. A stand-in keeps it from the agent." Replace starts at how the secret is now and sends
  no `delivery` unless that changes.
- **Where it goes**: hosts (a web address pasted whole gives its host, said: "Taken as
  api.stripe.com."; its path never becomes a limit), the header (`Authorization` unless changed), and
  ports, methods and paths folded under "Limit it further", which folding never clears. The example
  follows the header (`Authorization: Bearer $NAME`, else `X-Api-Key: $NAME`), one sentence says where
  the value will go, and the warning says a host that sends back what it receives hands the value to
  the workspace. A value under 8 bytes or of more than one line is said as it is typed; a host a
  Restricted policy doesn't list is said too, with the policy's change for an owner.
- **"Where it goes…"** on a Brokered secret's row changes its rule with no value while it only narrows
  (`keep`), and asks for the value, saying why, the moment it would widen. The console's copy of
  `projectenv.value_needed` and the server's are held to one file of cases both sides' tests read
  (`pkg/projectenv/testdata/reach.json`).
- **Once saved** it says what happens next and teaches the variable ("Send it as `Authorization: Bearer
  $STRIPE_API_KEY`"), with the stand-in itself to copy for a tool that can't read a variable, which
  stops working if the secret is removed and made again.
- **A header is said capitalised** (`projectenv.header_shown`: `Authorization`, `X-Api-Key`) in the
  console and in `mend env`; the server keeps it lower-case, as the proxy compares it.

## Settled

1. When a change applies: Brokered at once; variables and Direct from the next prompt, the agent
   started again first when the revision differs.
2. Brokered secrets under every policy, for hosts the policy reaches; a secret never opens a host.
3. Per-person secret files are a later piece.
