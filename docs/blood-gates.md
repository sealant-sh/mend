# The gates

Status: 30 December 2026, piece 4.1e of `docs/blood-phase4.md`. Ticket SLNT-1792.

CI runs a set of gates beside the tests, each in `tooling/gates/gates.py`. Each one is shown failing
on planted cases in `tooling/gates/test_gates.py` and passing without them, since a check that
cannot fail proves nothing. Each says what it found by file, function and text, and what to do.
Run them all before a commit:

```sh
python3 -I tooling/gates/test_gates.py
python3 -I tooling/gates/gates.py static
```

`static` runs every gate below except running a suite. The whole of it takes seconds.

## One job a merge waits for: `Check`

`Check` needs every other job in `.github/workflows/blood.yml`, and fails unless each succeeded. A
job that was skipped or cancelled fails it too. `gates.py workflow` fails if a job is missing from
its `needs`, so a new job is added there in the same PR. The repository's settings on GitHub decide
which job a merge waits for; they are changed by the owner, not by a PR.

## Lint findings that hide a lost fact

`blood lint` reports advice and exits 0, so it cannot fail CI on its own. `gates.py lint` reads
`blood --json lint` and fails on a new `silent_try_discard`, `unused_needs` or `unused_fails`.

- `tooling/gates/lint-baseline.tsv` holds those that were there when the gate began: 166, of which
  124 `silent_try_discard`. A row is the rule, the file, the function and the code, so moving a line
  changes nothing. The same code twice in one function is two rows.
- The file only shrinks. A finding that is gone fails the gate until its row goes too:
  `gates.py lint --update` takes out the gone ones and never adds one.
- A discard that is meant says why at its place, at the end of the line or in the comment right
  above it:

  ```blood
  let _ = try std.sys.Fs.remove(tmp) // discard: a leftover is removed at the next start
  ```

  The gate reads that. A marker with nothing after it fails, and so does one with no discard under
  it. The reason says what makes losing the failure safe. If it is not true, it is worse than no
  reason.
- The other rules (style advice such as `needless_clone`) are not gated here. 4.1d's
  `blood-lint.json` decides which of them are errors.

**When it fails in your PR.** A new `silent_try_discard`: pass the failure on with `?`, act on it in a
`catch`, or log it. If nothing is lost when it fails, mark it with `// discard:` and the reason. A new
`unused_needs` or `unused_fails`: take the service or failure out of the row. If you only moved or
renamed code, its old row shows as gone and the new one as new: mark the new one, then run
`gates.py lint --update`.

## What the tests ran

Every `blood test` in CI goes through `gates.py run SUITE`. It runs
`blood --json test --show-output` with the suite's arguments from `tooling/gates/suites.json`, sets
`BLOOD_NO_VERDICT_CACHE=1`, and reads the JSON, not lines of text. The step fails on:

- a test that failed or did not complete, with its message and how to rerun it;
- a test excluded or skipped (`@skip`), refused, omitted or cached, since a cached verdict may come
  from a run that proved nothing;
- a test that skipped itself, which Mend's tests do by printing `SKIPPED` when a variable they need
  is not set, and then passing;
- a test on the suite's list (`tooling/gates/suites/SUITE.txt`) that did not run, or one that ran
  and is not on it.

On your own machine, run a suite the same way, `python3 -I tooling/gates/gates.py run SUITE`, or
name what you want: `blood test -k NAME`. A bare `blood test` runs every test of the workspace, even
from inside `pkg/x` or `apps/x`, whose directory does not narrow it: the suites that kill nodes,
servers and proxies among them.

The lists replace the hand-kept counts (`executed=5`). A count turned CI red when a test was added
and nobody changed it. A name says which test vanished. `gates.py lists`, run by `static`, compares
every list with what `blood test --list` selects, in a fraction of a second, so a list that is out of
date fails in the `gates` job long before its suite runs.

A suite marked `"split": true` in `suites.json` (`plain` and `db`) keeps one list for each package
instead: `suites/SUITE/PACKAGE.txt`, such as `suites/plain/apps/mend-server.txt`, the package being a
test file's path up to `src/`. Two PRs that add tests to different packages then never meet in one
file. `gates.py run` reads all of a suite's files together, and checks the same way. `lists` checks
each package's file against the tests blood selects in that package. It fails on a file for a package
with no test left in the suite (stale), on a split suite's old `SUITE.txt`, and on a folder for a
suite that is not split. A test that moves to another package fails in both files until `--update`
writes them again. A package with no test in a suite has no file.

**When it fails in your PR.** A new test: run `gates.py lists --update SUITE` (or with no suite, for
all) and commit the lists. A test that vanished: if you renamed, retagged or removed it on purpose,
update the list and say so in the PR. If not, find out why it is no longer selected. A test that
skipped itself: give the step the variable it names, or give the test the tag that keeps it out of
that suite.

Its JSON comes only at the end, so a suite's step prints nothing until it is done. `out/LABEL.json`
holds what blood said, and `out/LABEL.stderr` what it printed. A suite's `show` pattern prints
matching lines of its tests' output, such as the numbers `access` measures.

**A test that hangs is named by blood, not by the step's limit.** Blood 0.0.26 prints nothing when it
is ended from outside, with `--json` or without: SIGTERM ends it at once, and after SIGINT it goes on
until its tests end. A planted hanging test showed both. Blood does end a test that runs past its own
limit (its `@timeout`, or 30 s), and names it with how to rerun it. A plain `--timeout SEC` does not
shorten a test's own `@timeout`; `--timeout 'NAME=SEC'` does. So the slow steps run
`gates.py run SUITE --test-timeout SEC`, which hands blood `NAME=SEC` for each test on the list
whose own limit is longer. The old steps' `timeout 900 blood ...` could only kill blood without a
word, since some tests there allow themselves an hour. `--timeout SEC` stays as a backstop for the
whole run (SIGTERM, then SIGKILL), and says that it cannot name the test. GitHub's limit for the job
is the last one.

The plain run in `checks` used to include 18 tests that print `SKIPPED` and pass, because it lacked
the built CLI and `mend-egress`: the tags `bin` and `egress` now keep them out of it. Each of them
runs in the step that has its program.

## A flake that was a bug

The `git` suite's push test failed now and then at `fsck --strict` on the person's repository after
a landing. With git 2.56 (2.56.0 here, 2.56.1 on CI), a fetch starts
`git maintenance run --auto --detach`, seen in `GIT_TRACE2_EVENT`. After a few landings
that process repacks the repository with `repack -d --geometric=2 --write-midx`, and later with a
cruft repack, and it outlives `push`. It deletes packs under whatever the person's git, or the
test's fsck, is reading. Every run of the server's git now sets `maintenance.auto=false` and
`gc.auto=0` (`pkg/gitrepo/src/git.blood`). The test "landings leave the person's repository as git
left it" lands six times and finds no multi-pack-index, cruft pack or bitmap. It failed before the
fix. The node's `export` fetches into the person's repository by its own `git` command
(`apps/mend-node/src/export.blood`) and needs the same two settings.

## The API document is the server's

`docs/api/openapi.json` is the API's document, OpenAPI 3.1, written by `mend-server api-doc` from
`api.contract` (`docs/blood-api.md`, "The API document"). Clients are built from it, so a change to
`pkg/api` that it does not carry fails: `gates.py api --server out/mend-server` runs the server
built in the `checks` job and fails, naming the first line where they part, when the bytes differ.
Its bytes are the same on every machine. Build the server and run it with `--update`, then commit
the file with the change. The gate also asks the server for its revision (`mend-server
api-revision`, what it answers in `Mend-Api` and checks a console's build against) and fails unless
it is the file's SHA-256. No file holds that hash: the server works it out as it starts, and a
console's build from the same file, so two PRs that change `pkg/api` conflict only where they
change it. After a rebase or a merge, regenerate the document and `web/src/api/generated.ts`, never
merge them by hand. The access walk holds the server to the same document: every answer it
reads or is refused with, `api.check_reply`.

## Pure packages are pure

`caps: []` keeps a package from asking for the host, but the compiler accepts an `extern service` in
it, and a `std.sys.*` service in a `needs` row that its caller provides. `gates.py purity` reads
every `package.blood` and the package's own sources, not its tests, and fails when a package with
`caps: []` has C (`c_sources` or an `extern service`), names a `std.sys` service in a `needs` row,
or depends with `allow_ffi` on a package that is not allowed C. `tooling/gates/purity-allowed.tsv`
lists the exceptions and why: `czstd`, `capture.disk` and `linux` hold C, as AGENTS.md says.
`capture.check` and `guesthost` read the clock and are to be fixed, by a deadline or a clock service
of their own. A row that is no longer needed fails the gate.

## Waits in tests

A test that sleeps a fixed time hopes the thing is done by then. On CI's four slow CPUs it often is
not, and on a fast machine the time is wasted. `pkg/wait` waits for a condition instead:
`wait.until`, `wait.until_ok` (for a condition that can fail, whose failure ends the wait) and
`wait.value`. Each asks at once, then after pauses doubling from 5 to 250 ms, until a deadline that
should be generous.

`gates.py waits` finds every literal sleep of a second or more in a test file (`sleep_ms(N)`,
`Sys.sleep_ms(N)`, `std.sys.Clock.sleep(std.time.millis(N))` or `seconds(N)`), and fails on a new one
without `// wait:` and the reason no event marks the moment. `tooling/gates/waits-baseline.tsv` holds
the 46 that were there, by file, test and call, and only shrinks. A sleep that is the point, such
as an idle time that must pass, says so:

```blood
sleep_ms(3_000) // wait: the idle stop counts three seconds of no output; there is no event for it
```

## Kills in tests

A test once read an orphaned proxy's parent from `/proc/<pid>/stat` and sent it SIGKILL. On a
systemd desktop an orphan's parent is `systemd --user`, whose pid is above 1, so `victim > 1` did
not save it, and the person's whole session ended, twice. A pattern does the same at a remove:
`pgrep -f '<dir>/'` with an empty directory matches every process.

So a test kills through `pkg/testkill`. `testkill.kill(pid, Its { programs, dir, started }, sig)`
refuses pid 0, pid 1, the test itself, its own process group, a directory too wide to be one
test's (empty, relative, a home or a scratch root), and anything called `systemd`. It pins the
process with a pidfd, reads `/proc/<pid>/cmdline` (and its environment, for `MEND_NODE_STATE`), and
signals through the pidfd only when it is one of `programs`, names `dir`, or started at `started`
(`testkill.its_now`, read as the test starts it). `pids_of` finds a rig's processes in place of
`pgrep`; `kill_tree` takes a pinned parent's children with it; `group_holds` says a process group
is the test's before `kill -- -pgid`; `kill_unpinned` is the same checks for a package that cannot
hold `linux.Sys`, by start time only. A keeper writes its own pid beside its exit file
(`<exit>.keeper`), so a test that must kill it reads it there, never as a parent.

`gates.py kills` reads every test file (`*_tests.blood`) and every script (`.sh`, `.py`, `.ts`,
`.mjs`) under `apps`, `pkg`, `tooling` and `web/e2e`, outside `pkg/testkill` and the gates. It
refuses every signal there, whatever the words around it: `Process.kill(`, `Sys.kill(`,
`pidfd_kill(`, a shell's `kill` of anything but `-0`, `pkill`, `killall`, `os.kill`,
`process.kill`. The exceptions are a `testkill.` call and a kill of a child the test holds,
written as `child.pid()` in the call itself. It refuses too every read of where a parent's pid
comes from: `/proc/<pid>/stat`, `PPID`, `ppid`. The test that ended a desktop session read the
stat in Blood, split out field 4 over a few lines, and called `linux.Sys.kill`. No shell word was
in it, so a gate that looked for words would have passed it; `test_gates` holds that test as its
first case. On `blood` before the gate, it named 85 lines.

A line that must stay says why with `kill:`, as one inside a container does:

```blood
// kill: inside the workspace's container, whose pids are its own.
let k = sh("'${r.k.docker}' exec -u 0 ${d_container_name(r, id)} sh -c 'kill -9 $f'")
```

The suites that kill nodes, proxies, keepers or servers run in CI, never on someone's desktop
unless they ask for it.

## A run that may start and signal processes

On 1 January 2027 a `blood check && blood test` piped into `head` ran a bare `blood test` after the
check had failed: the pipe gave `head`'s status. A bare `blood test` runs every test of the
workspace, from any directory, so a slip started the server and node rigs on a person's desktop.
`testkill`'s checks kept anything else from being signalled, but a test's start is where to stop.

Now every test that starts a server, a node or a container, or signals a process, runs only with
`MEND_TEST_MAY_KILL=1` in its run's environment (`testkill.MAY_KILL`). Without it:
- each rig and kit skips at its start, saying why (`needs_server`, `needs_node`, `needs_lab`,
  `needs_binaries`, `needs_node_kit`, `needs_cli`, `needs_bin`, `docker_kit`, `guest_bin`,
  `tools_bin`, the runner's `tools`), as do the plain tests that start and signal processes of their
  own;
- `testkill` refuses every signal (`refusal` says so first), and `group_holds` holds no group. A
  held child (`signal_child`) is still ended: it is the test's own, and its start was held back.

The functions that really start things refuse too, in `may_not`'s words, so a new test that
forgets its entry's check still starts nothing: the server rigs' `start_bg` and `start_bg_both_as`
(every node and lab machine, `serve_machine` among them), `start_server_env` in both packages, the
CLI's `start_node_bg`, and the forge stand-ins' `start_lend_forge` and `start_forge`. `gates.py
starts` fails on a test file that starts a process or a container (`spawn_io`, `.abort()`,
`docker run`) and names none of these, nor `may_not`.

The server's db tests that start no process (the engine's, the feeds', the pulls', the retention
and terminal measures) take the same switch for the test database (`server_database_url`, in
`harness_tests.blood`). On 1 January 2027 a `blood test --tag db` typed inside `pkg/store` ran all
283 db tests of the workspace: a tag names no target. The rigs skipped, but these ran against the
person's Postgres. Now each skips at its start in `server_db_refusal`'s words, before any database.
`gates.py starts` fails on a line of the server's, outside harness_tests.blood, that takes the
store's `test_database_url` or `database_unset` straight: one test ("terminal adopt", from #2455)
had come in that way.
The store's own db tests need no switch: they may run on a person's machine, as
`blood test store --tag db`.

The plain tests that hold one child of their own and end it by its handle need no switch, and are
no gap: `signals_tests` (the node's signals), `dial_tests` (a stand-in for Docker's socket),
`channel_tests` (a pipe's other end) and objstore's `hostile_tests` (a task of its own, not a
process). They are on `START_OWN`, with those reasons.

CI sets it for every job (`.github/workflows/blood.yml`), and `gates.py run SUITE` sets it for the
suite it runs (`run_env`), so a suite never skips for it there; if one did, the skip fails the suite
as every skip does. On your own machine, run a suite that starts processes only through `gates.py
run`, and only one this machine may run.

## Fixed ports below the ephemeral range

The kernel gives outgoing connections ports from 32768 up (`ip_local_port_range`), so a job that
binds a fixed port there fails now and then with "address already in use": the S3 stand-in on
39000 did, just after the job had pulled an image. `gates.py ports` fails on a fixed port at or
above 32768 in the workflow or the tooling (a host's `:port`, `--port`, `-p`, `PORT=`, the
stand-in's port), unless the line above says why with `# port:`. The stand-ins are on 29000,
29001 and 29100.

## No programs in the tree

A bare `blood build` writes its program beside its package (`apps/mend-node/node`), and a
`git add -A` after it once committed two of them, 16 MB, to a branch of this public repository.
`gates.py binaries` fails on any tracked or staged file that is a compiled program (ELF or
Mach-O, by its first bytes), and on any over 2 MiB that `BIG_ALLOWED` in `gates.py` does not name
with a reason. Take such a file out of the index and out of the commit that added it, and ignore
it; build with `-o out/NAME`, which is ignored already.

## Models that prove more

The `verify` models of `pkg/session`, `pkg/capture` and `pkg/removal` now name what they prove:

- A space explored whole asserts `verify.Proof.assert_proved()`. That is not `assert_ok()`, which
  takes random trials as well.
- Each planted bug is checked with `verify.breaks`, naming the invariant it must break, and with
  every check on, so it must break that one first. Before, the turn and placement models took any
  violation (`assert_violated()`). The queue, guard and removal models checked one invariant with
  the others switched off (`only`), so another invariant could never be seen to fire first.
- With every check on, four planted bugs are caught first by an invariant other than the one their
  test named:

  | Planted bug | Named | Caught first by |
  | :--- | :--- | :--- |
  | `fold_oldest_after_restart` (queue) | wrong parent | queue leaves the chain |
  | `forget_refusal` (queue) | wrong parent | queue leaves the chain |
  | `node_delivers_late` (removal) | unsaved work removed | asked past a fence |
  | `gone_without_node_word` (removal) | removed label on a present workspace | removed but present |

  Their tests now name the one that fires first, and also check, with `only`, that the one they
  were planted for catches them on its own.

`verify.Sut` drives real code through a model's actions and compares states. Each of these models
already steps the real pure functions (`Turn.apply`, `NodeTurn`, `place`, `Queue`, `Chain.register`,
`PackState`, `Row.authorize` and the rest), so a `Sut` would only restate the same calls. It earns its
place where a model's rules are written again in other code: `pkg/store`'s removal and retention SQL
against `LedgerModel` and `GuardModel`, on Postgres. That is outside this piece's files. It is in
the plan under PR 2.
