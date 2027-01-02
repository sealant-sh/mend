# Every `mend` command, run as built

Each command and form the CLI's help lists, with the flags a test runs it with, the test that runs
it with the built `mend` as a person types it, and what that test reads back: through the API when
the command changes something, or what it must print when it only reads. 4.1d found three
commands (`project network`, `share`, `take-over`) that had answered "project has no command
called …" since #2279 while every test passed, because no test ran the built program. This page
keeps that from happening again.

**The gate** (`apps/mend/src/clirows_tests.blood`, plain) reads every usage line of the CLI's
helps (each `mend <command> --help` topic, the access commands' and `mend server`'s) and this
table. Each command in a help is a row here, and each row a command in a help; each flag a help
gives a command is in the row's flags run, or in its flags not run with why; and each row's test
is on one of the suites' lists (`tooling/gates/suites/`). A command added to a help with no row
fails, and so does a flag added with no word of it here.

**Each test is held to its rows.** The built CLI writes each run's words to the file
`MEND_TEST_ARGV_LOG` names, when a test sets it, and each test a row names under "Run by" checks
at its end that every flag its rows say is run was passed to a run of that row's command
(`pkg/clirows`, `unrun`): a flag the table says is run and no run passed fails that test. The
two rows run by `apps/mend/src/e2e_tests.blood` ("a person logs in…", "a server killed…") are not
held yet.

**Where each row runs:**
- **S**, one `mend-server` on one scratch database, with a master key, and no node: the `db`
  suite's "cli rows S" (`apps/mend/src/clirows_s_e2e_tests.blood`). Machines are made with
  `mend-server create-node` and never connect; a session waits for one.
- **N**, the landing rig: a store, the server's repositories, a node with Docker workspaces and
  the stand-in agents: "cli rows N" (`apps/mend-server/src/clirows_n_e2e_tests.blood`).
- **F**, the stand-in GitHub over TLS: the pull request test (`gitpull_e2e_tests.blood`).
- **M**, the `machines` suite: a second machine that pairs with the server.
- **Y**, the `systemd` suite: a container whose PID 1 is systemd.
- **D**, the `docker` suite: `mend server` on the runner's Docker.
- Rows another suite's tests already ran as built say which.

**`--json`:** *lines* is one JSON object per line (a list, or a turn's events as they come);
*object* one JSON object on one line; *indented* one JSON object over many lines, the server's
answer as it is (the access commands). Each command's help says which.

Secrets go in as a person gives them without a terminal: a key on standard input, a password
from `--password-file`, a code from `--confirm`. No test puts one on a command line.

| Command | Flags run | Flags not run, and why | Rig | `--json` | Run by |
|---|---|---|---|---|---|
| `` | `--help` `--version` `--verbose` | | S | | cli rows S |
| `account delete` | `--confirm` `--discard-unsaved` `--json` | | S | indented | cli rows S |
| `answer` | `--accept` `--accept-session` `--decline` `--cancel` | `--request`: needed only when more than one request waits, and a stand-in asks one at a time | N | object | cli rows N |
| `attach` | `--json` | | N | lines | a server killed in the middle of a reply |
| `audit` | `--json` `--after` | | S | indented | cli rows S |
| `budget` | `--json` | | S | indented | cli rows S |
| `checkpoints` | `--json` | | N | lines | cli rows N |
| `claude` | `--ask` `--json` `--model` `--effort` | `--project`: needed only with more than one project, and the rig has one | N | lines | cli rows N |
| `codex` | `--ask` `--json` `--model` `--effort` | `--project`: needed only with more than one project, and the rig has one | N | lines | cli rows N |
| `connect claude` | `--api-key` `--endpoint` | | S | | cli rows S |
| `connect codex` | `--api-key` `--endpoint` `--from-file` | | S | | cli rows S |
| `connect github\|gitlab` | `--host` | | F | | a pull request on GitHub from a landing |
| `departed` | `--json` | | S | indented | cli rows S |
| `diff` | `--turn` | `--checkpoint`: an agent's call's checkpoint, made only mid-turn by a call of `land`; the landing suite's `tools_e2e_tests` reads the same `diff?checkpoint=N` through the API while the turn runs; `--repository`: a session of several repositories, which the single-repository CLI rig does not make; the resume suite's `several_saves_e2e_tests` reads the same `diff?repository=NAME` through the API | N | | cli rows N |
| `discard` | `--confirm` `--node` | `--json`: its answer is the one the resume and removal tests read through the API | N | object | a node cut off while its agent writes |
| `env` | `--json` `--project` | | S | object | cli rows S |
| `env load` | `--all-secret` `--move` `--project` `--rename` `--secrets` `--skip` `--skip-unread` `--variables` `--yes` | | S | | cli rows S |
| `env rm` | `--project` | | S | | cli rows S |
| `env set` | `--brokered` `--direct` `--header` `--host` `--keep` `--method` `--move` `--path` `--port` `--project` `--secret` `--variable` | | S | | cli rows S |
| `export` | | `--json`: the resume test reads the branch from the repository; `--no-wait`: the export is waited for | N | object | a node cut off while its agent writes |
| `invitations` | `--json` | | S | indented | cli rows S |
| `invitations revoke` | | | S | | cli rows S |
| `invite` | `--days` `--note` `--owner` | | S | | cli rows S |
| `join` | `--as-me` `--login` `--name` | | S | | cli rows S |
| `keys` | `--json` | | S | indented | cli rows S |
| `keys add` | `--days` | | S | | cli rows S |
| `keys revoke` | | | S | | cli rows S |
| `land` | `--as` `--pr` `--base` `--title` `--body` | `--json`, `--no-wait`: the landing suite reads the landing through the API, and waits for it; `--repository`: a session of several repositories; `several_saves_e2e_tests` lands one repository alone through the API, and `several_landing_e2e_tests` runs `mend land` on a session of several | F | object | a pull request on GitHub from a landing |
| `leave` | | | S | | cli rows S |
| `login` | `--key-stdin` `--browser` | | S | | cli rows S |
| `logins` | `--json` | | S | lines | cli rows S |
| `logins remove codex\|claude` | | | S | | cli rows S |
| `logins remove github\|gitlab` | `--host` | | F | | a pull request on GitHub from a landing |
| `models codex\|claude` | `--json` | | N | lines | cli rows N |
| `members budget` | `--sessions` `--turns` `--tokens` `--store` | | S | | cli rows S |
| `members remove` | | | S | | cli rows S |
| `members reset` | | | S | | cli rows S |
| `members role owner\|member` | | | S | | cli rows S |
| `node install` | | `--unit`: the systemd suite installs the default unit | Y | | mend node install and mend server start --boot |
| `node pair` | `--again` `--name` | | M | | a token replaced while a turn runs |
| `node rotate-token` | | | M | | a token replaced while a turn runs |
| `node uninstall` | | `--unit`: the systemd suite installs the default unit | Y | | mend node install and mend server start --boot |
| `nodes` | `--json` | | S | object | cli rows S |
| `nodes approve` | | | M | | a laptop with a network of its own pairs through Caddy |
| `nodes drain\|undrain\|remove` | | | S | object | cli rows S |
| `nodes forget` | `--confirm` | | S | object | cli rows S |
| `nodes limit` | `--sessions` `--memory` `--disk` `--standbys` | | S | object | cli rows S |
| `nodes rename` | | | S | object | cli rows S |
| `operator delete` | `--confirm` `--discard-unsaved` `--json` | | S | indented | cli rows S |
| `operator disable` | | | S | | cli rows S |
| `operator enable` | | | S | | cli rows S |
| `operator org add` | | | S | | cli rows S |
| `operator org budget` | `--json` `--sessions` `--turns` `--tokens` `--store` | | S | indented | cli rows S |
| `operator org delete` | `--confirm` `--discard-unsaved` `--json` | | S | indented | cli rows S |
| `operator org invite` | | | S | | cli rows S |
| `operator org limit` | | | S | | cli rows S |
| `operator orgs\|people` | `--json` | | S | indented | cli rows S |
| `operator errors` | `--json` | | S | indented | cli rows S |
| `operator errors on\|off` | `--yes` | | S | | cli rows S |
| `operator reset` | | | S | | cli rows S |
| `org` | `--json` | | S | indented | cli rows S |
| `org delete` | `--confirm` `--discard-unsaved` `--json` | | S | indented | cli rows S |
| `password` | | | S | | cli rows S |
| `password reset` | | | S | | cli rows S |
| `pr` | `--base` `--body` `--head` `--json` `--list` `--merge` `--method` `--no-wait` `--pull` `--show` `--title` | `--merge` asking yes in a terminal: no test has a terminal; `--repository`: a session of several repositories; `several_landing_e2e_tests` runs `mend pr`, `mend pr --show` and `mend pr --list` on a session of several | F | object | a pull request on GitHub from a landing |
| `project add` | `--json` `--name` `--shared` | | S | object | cli rows S |
| `project git allow\|without` | `--repository` | | S | | cli rows S |
| `project ls` | `--json` | | S | lines | cli rows S |
| `project address` | `--repository` | | F | | a project's repository takes a new address only when it shares its history |
| `project delete` | `--confirm` `--discard-unsaved` | | N | | a project is deleted through mend, shown first |
| `project network` | `--json` | | S | indented | cli rows S |
| `project network allow\|remove` | | | S | indented | cli rows S |
| `project network set standard\|restricted` | | | S | indented | cli rows S |
| `project rename` | | | S | | cli rows S |
| `project share` | `--private` | | S | | cli rows S |
| `project store` | `--json` | | S | object | cli rows S |
| `project take-over` | | | S | | cli rows S |
| `recover` | `--confirm` `--earlier` `--without` | `--json`: the recover suite reads what it chose through the API | N | object | a pack both the conversation and the repository name, lost |
| `rename` | | | S | | cli rows S |
| `saves` | `--json` | | S | object | cli rows S |
| `send` | `--json` `--model` `--effort` | | N | lines | cli rows N |
| `server backup` | `--database-url-file` `--store-key-file` | | N | | mend server backup and restore recover all sealed logins, secrets and object store saves after DB and key wipe |
| `server logs` | `-f` | | D | | mend server from nothing |
| `server password` | `--login` `--password-file` | | D | | mend server from nothing |
| `server restore` | `--database-url-file` `--force` `--store-key-file` | | N | | mend server backup and restore recover all sealed logins, secrets and object store saves after DB and key wipe |
| `server start` | `--boot` `--image` `--port` `--runtime` | `--replay-agents`: the docker suite runs the stand-in agents from the image, which `--replay-agents` replaces; `--unit`: the systemd suite installs the default unit | D | | mend server from nothing |
| `server status` | | `--unit`: the systemd suite checks the default unit | D | | mend server from nothing |
| `server stop` | | `--unit`: the systemd suite stops the default unit | D | | mend server from nothing |
| `server uninstall` | | `--unit`: the systemd suite installs and removes the default unit | Y | | mend node install and mend server start --boot |
| `session delete` | `--confirm` `--json` | | S | object | cli rows S |
| `session machines` | `--json` | | S | object | cli rows S |
| `sessions` | `--json` | | S | lines | cli rows S |
| `shell` | `--attach` `--list` `--close` | | the built CLI, in a pty from `script`, against a stand-in terminal (`cli-bin`) | | mend shell's ~. detaches, and --attach, --list and --close |
| `ssh` | `--stdio` | | real OpenSSH client and built CLI against a Docker workspace (`db`) | | real OpenSSH ssh, sftp and -L port forwarding work end-to-end against a Docker workspace through mend-server and mend-node |
| `ssh config` | `--install` | | real OpenSSH client and built CLI against a Docker workspace (`db`) | | real OpenSSH ssh, sftp and -L port forwarding work end-to-end against a Docker workspace through mend-server and mend-node |
| `stop` | `--json` `--save` `--no-wait` | | N | object | cli rows N |
| `whoami` | `--json` | | S | indented | cli rows S |

`mend server keep` is parsed and in no help: it is what `mend server start` runs in the
background, as the keeper of the install, and no person is told to type it.

## The words that name a command

Every "mend <command>" in the words of the CLI, the server, the node and the console begins with a
row's command (`clirows_tests.blood` reads their sources). In the docs, these did not, and were
made right: `docs/blood-starts.md` named `mend status` for `mend server status`.
