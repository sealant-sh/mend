---
name: box-main-run
description:
  One run of the daily check of Mend's main: starts and reports a full CI run, deploys a preview of
  main to check VM copies of the run's own data on this machine, uses them as a signed-in person
  through the flow list in up to three lanes at once, files a ticket per failure, and saves the
  run's data as the next master. Use when a scheduled task names this skill, or to run it by hand.
---

# Main on check VMs

A T3 scheduled task runs this once a day in the Mend project. One run starts a full CI run of `main`
and a preview build of it, boots up to three check VM copies of the run's own data on this machine
(`pnpm verify vm up`, `docs/operations/preview-builds.md`, "Check VMs"), deploys the preview to each
and uses Mend there as a person: the CLI and browser of the checker account, through the flows in
[flows.md](flows.md), split across the copies in lanes. Every author's own run is re-seen here, by
an agent that wrote none of it. You report and file tickets; you fix nothing.

The run owns its data. The master disk every copy boots from holds it: the checker account, the
second account, their agent logins and the fixtures, as the last run left them. Lane A's copy is the
run's own: at its end, `pnpm verify vm save` makes its data the data of the next master, keeping the
one before, and `pnpm verify vm build` builds that master. Lanes B and C are thrown away. Until 20
Nov 2026 the run held VM 131, which also serves the owner's instance and waited for other checks;
nothing here touches VM 131 now.

flows.md lists every feature of the map. Which of its flows a run does is the line `Runs:` at its
top; report any flow outside it as `not run · not in this run's set`. Every flow runs on every copy:
the preview of `main` this run builds serves the web app (`apps/web`) that ships, and
`pnpm verify box plan`'s `flows` line says all of them run.

## Who does what

The run is an Opus 5.5 thread that hands most flows to GPT-6.1 Sol subagents (the owner's choice on
SLNT-1050, 17 Nov). You are the Opus thread. You keep what needs judgement or happens once: steps 1
to 4 (the skip, the dispatches, the copies and their holds, the deploys and identity), the flows
`server.upgrade`, `server.data-intact`, `handoff.held`, `capture-and-save.live-stop`, the six that
run commands on a copy over ssh, which subagents never do (`server.status-logs`,
`land-change.web-push`, `land-change.cli-again` and `land-change.refused` on lane A;
`start-session.new-web-stream-recovers` and `start-session.stop-queued`, which restart Mend, on lane
C between two of its subagent runs, flows.md's group 10), the two whose recipe runs a real
`mend login`, which subagents may not (`sign-in.new-web-setup-revisit` and
`sign-in.new-web-authorize-account`, step 5), `skills.adopt-project-skills` (it makes a repository
on the copy over ssh), `start-session.restart-idle-conversation` (it restarts Mend over ssh: on lane
A in group 4, after the subagent run that ends with `start-session.web-write` and before the next
starts), `telemetry.web-trace` (it reads Sentry with the token only you may read: lane A, group 4,
after `start-session.web-write`), reading every subagent's evidence, step 6's wind-down and save,
and step 7's report and tickets. The subagents drive the other flows (step 5). Hand none of your own
flows to a subagent, and before each lane's copy goes, `undriven.mjs` names any flow of its groups,
yours included, that has no outcome yet (step 5). On 11 Dec
`start-session.restart-idle-conversation` was in none of lane A's runs and you never drove it, while
second looks ran beside groups 8 and 13 to keep the run under its cap; it was missing from this list
until then. Linear is reached through the Executor MCP server's `execute` tool, with the
`linear_app.org.localLinearMcp` connection; when your harness has no such tool, write the report to
`$E/report.md` and the tickets to `$E/tickets.md`, and say so in your last line.

You are the only writer of what this skill keeps. Work in the task's worktree of Mend, detached at
`origin/main`:

```sh
git fetch --quiet origin main && git checkout --quiet --detach origin/main && pnpm install --frozen-lockfile
```

## Names

```sh
BOAT_COPIES=2                                             # copies that may have Boat (see Lanes)
VMS=~/.local/share/mend-check-vms                         # the master and the run's saved data (box/)
KIT=~/.local/share/mend-boat-check                        # its checker account: cli/, password
KIT2=~/.local/share/mend-boat-check-2                     # the second account (fixtures.sh)
STATE=~/.local/state/mend-main-run                        # state.json, lock/, lanes/, runs/<tag>/
SHA=$(git rev-parse HEAD); TAG=main-${SHA:0:12}; E=$STATE/runs/$TAG
```

- `BOAT_COPIES` is how many of the run's copies may have Boat at once: 2, so lanes A and C both boot
  with Boat (Lanes; SLNT-1223). This machine has four Boat slots (`pnpm verify vm list`, SLNT-1218),
  shared with other checks. At 1, only lane A has Boat and carries every Boat flow, as on 20 Nov.
- `$VMS/box` holds the run's saved data: `world.sql`, `world.store.tgz` (the store directories that
  data names), `mend-git.tgz` (the git service's repositories), `mend-garage.tgz` (the blob store,
  where sessions' captures live) and `mend-boat-state.tgz` (the build journals of the Boat images
  the data names), each with the copy before it as `world.prev.sql`, `world.prev.store.tgz`,
  `mend-git.prev.tgz`, `mend-garage.prev.tgz` and `mend-boat-state.prev.tgz`. Beside them sit VM
  131's install identity and Boat key, which the data is sealed with. Never print, copy out or
  commit anything from `$VMS`. Never restore a `.prev` copy unless the newest is lost: its agent
  logins have been spent by the newer one, so expect `reconnect needed`.
- sealant reads an image's journal before every launch on it, and quarantines for good a `ready`
  image whose journal is gone (SLNT-1252), so the journals must travel with the data. A lane A
  without Boat loses none: Boat's state volume exists only on a copy `vm up --boat` set Boat up on,
  so the save of a copy without it writes the journals its master carried, byte for byte (checked on
  8 Dec, SLNT-1651). Any number of nights without Boat keep the last Boat night's journals in both
  the newest archive and `.prev`. The archive reads `0.0 MiB` in the report every night, with Boat
  or without: journals are small files, so that size never means it is empty.
- VM 130 (`alpha.mend.run`) is the owner's live server and VM 131 (`mend.yiannisp.dev`) the owner's
  preview server: nothing here reaches either. The preview workflow's `deploy` input targets VM 130;
  leave that input unset. Push no tag. Never ssh to `acer-laptop`.
- `WEB`, a copy's address, is not a name you set: step 4's `names.sh` reads it from the copy
  (`http://127.0.1.<n>:3105`) into `$STATE/lanes/<lane>/web`.
- The checker account (`boat-check@example.test`, owner of Default in the run's data) is signed in
  already in `$KIT/cli`. The wrappers of step 4 set `MEND_URL` to the lane's address, so that saved
  login works on every copy. Use that config as it is: never `mend login` or `mend logout`, and
  never read a token from it. The login is a device token in the run's data, so it comes back with
  that data each night. The password file is read only into the private account file of step 4. `M`
  and `M2` use their account's config whatever `XDG_CONFIG_HOME` the caller has, the run shell's own
  (`~/.config`, Yiannis's login) included, except a directory under `$STATE/runs/`: a flow's own
  config, such as the empty `no-login` that `pi-extension.chat`'s signed-out step points pi at
  (SLNT-1643). That one they keep, so the step sees `not signed in`.
- **Every `mend` call goes through `M` or `M2`.** The shell's own `mend`, and its config
  (`~/.config/mend`), belong to VM 131: on 9 Dec one bare
  `$STATE/cli/node_modules/.bin/mend --version` read that config and asked `mend.yiannisp.dev` for
  its version. So `names.sh` installs [mend-guard.sh](mend-guard.sh) as that path: it runs the CLI
  only when `MEND_URL` (or a login's `--url`) is the address of one of the run's copies and the
  config is one of the run's own (the two accounts', or a directory under `$STATE`), and otherwise
  prints `refused` and exits 3 before the CLI starts, writing a line to `$STATE/mend-refused.log`.
  `M`, `M2`, `fixtures.sh`, `cli-reads.sh`, `cli-log.mjs --step` and the two login recipes all call
  it that way. To see that the CLI is installed, run `M --version`, never the path itself. Never
  call the global `mend` nor `node` on the CLI's `main.js`: the guard cannot see those. Every line
  of `mend-refused.log` dated after the lock is a call that would have left the run's copies: the
  report names each (report.md). The guard takes `$STATE` and the two accounts' configs from where
  it is installed, never from `$HOME`, so a flow that runs the CLI under a scratch `HOME` of its own
  (Paseo, bb, `workspace-ssh.status`) keeps the checker's login and logs any refusal to the run's
  `$STATE`; on 10 Dec a guard that read `$HOME` refused all four (SLNT-1679). Only a login's `--url`
  names a server: another command's `--url` (`M pair --url …`, a pairing URL) is the copy's to
  check.
- Run the shell steps in `bash`. zsh does not split an unquoted `$MEND_VERIFY_BOX_SSH` into
  arguments, and it may alias `mend` to another checkout's CLI.

## Lanes

A lane is one check VM copy and the groups of flows.md's "Run order" that run on it. Each copy boots
with the same data, and nothing one copy does reaches another, so lanes run side by side. Within a
lane, groups run in the order below.

- **Lane A**, Boat when `BOAT_COPIES` is 1 or more; the refresher, and its data is saved: groups 1
  (with the three `land-change` flows Opus drives over ssh), 2, 3, 4, 6, 7, 8 and 13 (the second
  account's sessions, whose workspace image the saved data holds), then step 6's warm-up of what the
  next master needs. Group 13's Boat flows are `shared-control.two-people` and
  `per-person-homes.two-people`; with no Boat on lane A they are `not run · no Boat copy`.
- **Lane B**, never Boat: groups 5 and 11.
- **Lane C**, Boat when `BOAT_COPIES` is 2 or more: group 9 in its order, its Boat flows
  (`repositories-in-session.add-second`, `repositories-in-session.linked-at-launch`,
  `references-folders.select-link`) among the others (`organization.visibility-who-sees`,
  `organization.roles-roundtrip`, `organization.join-refused`, `operator.owner-grant-restore`); then
  group 10, whose Boat flows are `start-session.new-web-instant-start` and
  `start-session.stop-queued` (Opus's, with `start-session.new-web-stream-recovers`: both restart
  Mend, so they run between two of the lane's subagent runs, never beside one); then group 14
  (`live-copy.changed-files`, in `verify-fixture`) and group 15 (`acp.embed-frame`, in
  `verify-fixture`); then group 16 (`acp.paseo-panel` and `bb-plugin.real-bb`, in a subagent run of
  their own); then group 12, last.
- **Lane C without Boat** (`BOAT_COPIES` below 2, or every Boat slot held by other checks when it
  booted: its `copy.json` reads `"boat": false`): it runs groups 9, 10, 14, 15 and 12 but their Boat
  flows, and those and group 16 run on lane A after A's own groups, in their order. Groups 14 and 15
  have no Boat flow; group 16's sessions run in `<p>`, whose organization default is Boat.

Each lane carries about a third of the lane-minutes. On 23 Nov, the first night of three lanes of
flows, lanes A, B and C took 115, 142 and 146 minutes against the 105, 107 and 106 planned from 22
Nov's per-flow minutes. The plan had counted flows alone: the time between a lane's flows came to
30, 19 and 18 minutes, lane C's warm-up to 8, and two of lane B's recipes slept 22 minutes on the
server's purge hold (SLNT-1300). Measured from 23 Nov's own minutes, this split is about A 121, B
124 and C 121. That is near the floor for three copies: the flows alone are about 330 lane-minutes,
and each subagent run and second look adds to its lane, so no split brings every lane under about
120 while those two recipes sleep. When a report shows one lane more than 15 minutes longer than
another, move whole groups between lanes here and in flows.md's "Run order", keeping each Boat flow
on a Boat lane, each flow that needs a copy without Boat on lane B, and group 12 off lane A.

On 6 Dec (SLNT-1453) lane C ran 27 minutes longer than lane A (A 103, B 122, C 130). No whole group
fitted: on 4, 5 and 6 Dec group 9 took 28, 34 and 32 flow-minutes, group 10 about 80, group 12 four
(and never on lane A), and lane B's groups need a copy without Boat or are its bulk. So group 9's
four second-account flows became group 13, on lane A: 9, 10 and 9 flow-minutes on those nights. They
were also why lane C warmed up the second account's image first (1.4, 5.6 and 4 minutes), which lane
A's saved data already holds, so that warm-up went too. On those nights' minutes (lane A's of 5 Dec
less the 39 minutes every lane waited on the deploys) the lanes read A 127, B 121, C 113; A 124, B
130, C 117; and A 112, B 122, C 117: each night within 15.

On 7 Dec lane A ran 16 minutes longer than lane C (A 123, B 111, C 107). It also carried the new
`live-copy.changed-files`, which was in no group, for 9 minutes: 5 for Sol's run and 4 for a second
look. That flow became group 14, on lane C after group 10. It reads nothing another group made, it
is no Boat flow, and lane C's data is not saved, so it never leaves a worktree name for a later
night to trip on. Its write needs `verify-fixture`'s `README.md` (SLNT-1608). On 7 Dec's minutes,
with its 5 minutes without a second look, the lanes read A 114, B 111, C 112. Group 7 has also
carried `acp.chat` since #2101, which no run has timed yet. At its 10-minute cap lane A reads 124,
13 over B. On lane B instead, the flow would leave A at up to 124 against C's 107: 17 over.

On 8 Dec `acp.embed-frame` moved from group 7 on lane A to group 15 on lane C (SLNT-1642): its batch
makes worktrees with fixed names, which lane A's saved data would refuse from the second night on.
On a copy without Boat the batch and its recipe took about 3 minutes (the recipe waits 62 s for a
link to expire), so lane A loses about 3 and lane C gains as much.

On 9, 10 and 11 Dec lane A ran 60, 57 and 57 minutes longer than lane C (A 175, 182, 178; B 150,
174, 137; C 115, 125, 121), most of it in the ACP tools' flows and their second looks. So
`acp.paseo-panel` and `bb-plugin.real-bb` became group 16, on lane C after group 15 (SLNT-1453): 7 +
15, 12 + 21 and 9 + 18 minutes on those nights, Sol's runs and Opus's looks together. They read
nothing another group made: each clones `<p>` afresh and hands it off, and lane C's data is thrown
away, so their `master-<n>` handoff worktrees, and any a failed Claude handoff keeps (SLNT-1689), go
with the copy instead of into the saved data. On those nights' minutes the lanes read A 153, B 150,
C 137; A 149, B 174, C 158; and A 151, B 137, C 148, plus a few minutes on C for the group's own
subagent run. 11 Dec is within 15; 10 Dec's B was its own six second looks. Moving `acp.chat` and
`pi-extension.chat` too (25, 32 and 26 minutes) would put C 49 over A on 11 Dec, so they stay on
lane A, in group 7.

On 12 Dec, group 16's first night, the run took 2 h 40 min against 3 h 25 min the night before, with
lanes A 139, B 137, C 165. Lane C's excess was its two second looks, about 25 minutes, because
neither flow's cap reached Sol: it stopped Paseo at 10 minutes and bb at 11, both short of the turn
and the tab, after losing most of Paseo's ten to a Chromium the driver could not attach to. So each
long flow's entry in flows.md now carries its cap (`Cap:`), which sol-task.md tells Sol to read, and
both tools' Do lines start Chromium the way that attaches. Sol's runs of the two should then take
about the 17 and 18 minutes the flows took with their looks on 11 and 12 Dec, about 14 more than
Sol's cut runs, and need no look: lane C about 140 + 14 = 154 on 12 Dec's minutes, 15 over A, and
less where the attach fix saves Sol's lost minutes.

**Subagent runs on a lane.** A lane's time between flows is mostly waiting for Opus. Keep it short:

- Hand a lane's groups to as few subagent runs as keep each under about 40 minutes: group 4 in two,
  split after `start-session.web-write` with your two flows of the group between them; group 8 in
  one, group 10 in at most two, group 11 in at most four (six on 23 Nov cost lane B 19 minutes
  between them), group 16 in one of its own (bb's cap alone is 25 minutes).
- When a subagent returns and its reply names no failed flow that needs a second look (step 5),
  start the lane's next run at once, and read the evidence of the one that returned while it works.
  When that reading finds a flow whose evidence falls short, see it again on that lane as soon as
  the run now working returns, before the next starts.
- When two lanes' subagents return together, start the run of the lane that has no failure to look
  at first.

**Agent logins on a lane.** A lane's real Codex login is the run's: lane A's is saved, and every
lane's real turns use their copy's. The verify skill's CLI batches are written for a local stack,
which has no real login, so most begin with a step that pipes a fake credential into `mend connect`
(`00-codex-login`, `01-codex-login`, `02-claude-login`, …). On a copy that step replaces the real
login: on 22 Nov `composer-setup.json` did it on lane B and every later real turn there failed
with 401. So on every lane, run a batch's other steps and **skip each step that runs
`mend connect`**, and tell each subagent so. One flow is the exception, by its own Do line:
`settings.new-web-agent-logins` replaces and disconnects logins on purpose, so it runs its batch
whole, last on lane B but for `doctor.bundle-web`, after every flow there that needs a real login.

- **Lane A is the run's own.** The flows whose effects the next run reads run there: group 1's
  `server.data-intact`, the turn session the ledger keeps, the worktrees wind-down removes. Its copy
  alone may refresh the agent logins (State, "The logins"), and its data is saved (step 6).
- **B and C are thrown away** when their flows end. Whatever their flows change goes with them, so a
  restore a B or C flow misses changes nothing for later runs; it is still reported.
- **Fewer copies.** The run takes at most 3 copies, and this machine runs at most 5 counting other
  checks' (`copies.sh`). A lane with no room is left out and its groups run on lane A after A's own,
  in run order: B's, then C's. `start-session.docker-run` and `start-session.memory-limit` need a
  copy without Boat: with lane B left out they run on lane C when C has no Boat, and are
  `not run · no copy without Boat` otherwise. `settings.new-web-agent-logins` then runs last of all
  on whichever lane takes it, after every real turn there, and never on lane A: with lane B left out
  it runs last on lane C, or is `not run · would replace lane A's saved login`. Group 12 never runs
  on lane A either: with lane C left out it runs on lane B before its two `mend login` flows, and
  with both left out its flows are `not run · would change lane A's saved organization`.
- **Boat on lane C changes nothing else.** Lane C's copy never lifts the logins' claim, never
  refreshes a login and is never saved, Boat or not: what its Boat sessions change goes with the
  copy. Two Boat copies run under the same Boat deployment (preview-builds.md, "Check VMs"), and
  sealant on each acts only on its own copy's runs.

## State

`$STATE/state.json` is the run's memory. It lives on this machine, beside the scheduler, because a
skip must be decided before anything is touched, and the cleanup ledger must be exact: Linear can be
down, and a ticket comment is text a person may edit. Each report on SLNT-1050 names its commit, so
a lost file is rebuilt from the latest report.

```json
{
  "lastCommit": "<sha of the last run that reached the report>",
  "runs": [
    {
      "tag": "main-<sha12>",
      "commit": "<sha>",
      "at": "<UTC>",
      "version": "<preview version>",
      "copies": [{ "lane": "a", "slot": 2, "startedAt": "<UTC>" }],
      "saved": "<UTC of vm save, or null>",
      "master": "<the version vm build built, or null>",
      "worktrees": ["boat-check-ubuntu/main-run-<sha8>", "main-run-land/main-run-land-<sha8>", "…"],
      "session": "<the start-session.boat-turn session id>"
    }
  ]
}
```

`lastCommit` is the commit of `main` the run checked. A run's `commit` is the one it deployed, which
is the same except when a run checked `main` with an unmerged branch merged in (16 Nov: `main`
c416f754 with the SLNT-895 stack, deployed as 92eca0b8); then the two differ, by design.

`runs` is newest first, and lists only what this skill made and has not removed. Write each field as
soon as the step that made it succeeds, so a run that dies still leaves its ledger. `copies` are the
copies this run booted: a copy is this run's only while `pnpm verify vm list` shows that slot
running and `$STATE/lanes/<lane>/copy.json` names the same `startedAt`; slots are reused by other
checks. `worktrees` and `session` live in lane A's data, which is saved, so the next run's copies
hold them.

Beside it, `$STATE/listing/` holds the listing of step 6.2, taken on lane A just before its data was
saved: `projects.json` and `sessions.json`, with the tag in `tag`. It is flow `server.data-intact`'s
`before`, because tonight's lane A boots from exactly the data that listing read.

**The logins.** Every copy of the run's data holds the same Codex and Claude logins, and only
sealant's keep-fresh sweeper on a server refreshes them. A refresh spends the refresh token every
other copy holds: the first copy to refresh keeps the login and every other is signed out at its own
next refresh. So `vm save` holds each login against refresh in the saved data (a refresh claim of
2999 the sweepers never take), and `refresher.sh lift` takes that claim off on lane A's copy alone.
A copy another check boots in the day never refreshes; it runs on the access token the last save
left, which for Codex lives 240 hours (measured 20 Nov). A Claude access token lives about 8 hours,
so a copy booted more than 8 hours after a save holds an expired Claude token it cannot refresh
(SLNT-1219). `node .agents/skills/box-main-run/logins.mjs` prints when each saved login expires,
with times only.

**When the Codex login is refreshed** (SLNT-1448). sealant's Codex sweeper refreshes a login only
once its access token expires within 24 hours. That is a constant in sealant: no setting, and no
call that refreshes sooner. It checks 60 minutes after its worker starts, then 60 minutes after each
check ends. The worker runs inside the Mend container, so lane A's deploy (step 4) restarts it: its
checks fall at the deploy's minute, every hour. 240 − 24 hours is exactly nine days, so a refresh at
some clock minute opens the next window at that same minute nine nights later, which is lane A's
first check that night. Left to chance, that check misses the window by seconds as often as it meets
it. A miss leaves the next run with a token that expires mid-run, and lanes B and C, which never
refresh, lose Codex from then on. So the run picks the night, and lane A waits for the check:

- The **refresh's run** is the first run that starts less than 30 hours before the Codex login
  expires: `logins.mjs` prints `refresh on the run of <date>` on the Codex line. That night the
  window opens before 08:00 UTC, and the token is still good at least 6 hours into the run.
- On that run, lane A's data is saved only once its Codex line reads `refreshed`, `synced` at or
  after the window opened (`sealant's window opens <UTC>`) (step 6, item 3).
  `refresher.sh next <window opens>` names the check that refreshes and how long to sleep for it.
- A run whose Codex login expires less than 5 hours after its lock says so in the report's first
  lines. That follows a missed refresh night or a late start. Lane A refreshes at its first check,
  an hour after its deploy, but lanes B and C keep the old token and their Codex turns fail after it
  expires.

When a refresh night's deploy ends earlier in the minute than the last one did, its first check
falls before the window, and the refresh moves to the next check, an hour later. So lane A may wait
longer on later refresh nights. Once the window opens after 08:00, the refresh falls on the next
night's first check, with the login still good until 6 hours into that run, and the minute starts
again near 03:05.

## Limits

- **One run at a time.** `mkdir $STATE/lock` is the lock; write `{ "tag", "at" }` into
  `$STATE/lock/run.json`. A lock older than **24 hours** is a dead run: remove it, say so in the
  report, and go on. A dead run's copies (its ledger's `copies`, checked as State says) are deleted
  with `pnpm verify vm down <slot>` before this run boots its own, each after its Boat identity log
  is read into `$E/boat-identity/dead-<lane>.log` (step 5); when its `saved` is null and it had
  lifted the logins' claim, run `vm save <slot>` on its lane A copy first, as long as it still runs:
  it may hold the only login that can still refresh.
- **The wait.** A run waits for room on this machine (`copies.sh`) for at most **20 hours** from
  taking the lock, so it never meets the next day's run, then gives up with one skip line (step 3).
- **Load.** No copy boots while the 1-minute load average in `/proc/loadavg` is over **24**:
  `copies.sh` waits it out.
- **Processes.** At most one subagent per lane at once, so at most three.
- **Time.** Each step has the cap below. A step past its cap is hung: stop the command it started,
  mark it failed with `hung after <n> min`, and go on to what can still run. At **4 hours** from
  lane A's boot, start nothing new: wind down (step 6) and report what did not run as
  `not run · run cap`.

| Step                                                   | Cap                                  |
| ------------------------------------------------------ | ------------------------------------ |
| room for the copies (`copies.sh`)                      | 20 h                                 |
| the preview build                                      | 45 min                               |
| the full CI run, after the flows                       | 2 h                                  |
| `preview-deploy.sh`, per copy                          | 25 min                               |
| each flow, unless its flows.md entry has a `Cap:` line | 10 min                               |
| `bb-plugin.real-bb`                                    | 25 min                               |
| `acp.paseo-panel`                                      | 20 min                               |
| `acp.chat`                                             | 20 min                               |
| `adopt-project.new-web-projects`                       | 25 min                               |
| `adopt-project.new-web-first-project`                  | 25 min                               |
| `adopt-project.new-web-project-page`                   | 25 min                               |
| `workspace-images.new-web-project`                     | 25 min                               |
| the agent turn (`mend wait --turn`)                    | 8 min                                |
| the Codex refresh, its run only                        | two checks past its window's opening |
| `vm save`                                              | 15 min                               |
| `vm build`                                             | 30 min                               |
| any other single command over ssh                      | 5 min                                |

`bb-plugin.real-bb` installs the published bb with `npx`, walks bb's onboarding, runs two turns and
opens the frame. On 8 Dec it ran past the flow cap twice: about 10 minutes for Sol before its bb
died, and 17 for Opus's careful second look, which still did not reach the Mend tab. It stays Sol's:
it runs nothing on a copy over ssh, restarts nothing and needs no real `mend login` (Who does what),
so it gets a longer cap, not Opus. Its Do line starts bb so it outlives Sol's command session.

`acp.chat` runs `acp-client.mjs` seven times (the chat, then six Stop runs); on 11 Dec Sol's took 14
minutes with the cap cutting its last, the `--resume` run.

`adopt-project.new-web-projects`, `adopt-project.new-web-first-project`,
`adopt-project.new-web-project-page` and `workspace-images.new-web-project` run the verify recipes
`projects.mjs`, `first-project.mjs`, `project.mjs` and `project-workspace.mjs`, which wait out the
server's purge hold before they purge what they made (SLNT-1300): about 10 minutes of their 15
to 26. On 10 Dec Sol stopped first-project at the 10-minute flow cap inside that wait, and Opus ran
it again whole. No order keeps them out of it: the hold starts with the project each recipe makes.

**Long commands run detached.** A subagent's command session can end under a command still running:
its whole process group gets SIGTERM and the command dies with exit 143, while the subagent made no
call (Codex's own record of 9 Dec shows the session end and nothing that asked for it). It is no
fixed cap: 36 s and 4 minutes into two recipes on 4 Dec, about 10 into bb on 8 Dec, and 7.9 into the
projects recipe on 9 Dec, which Opus then ran again whole. So every command of a flow that can run
past a minute (a `web` or `web2` recipe, `acp-client.mjs`, `pi-client.mjs`, an `M wait`, bb, Paseo,
Chromium) is started with [detach.sh](detach.sh) `start`, in a session of its own that SIGTERM does
not reach, and waited for with `detach.sh wait` in calls of at most four minutes; one cut short is
called again. sol-task.md tells each subagent so. A flow past its cap is stopped with
`detach.sh stop`.

Each `gh` call spends a quota a dozen agents share: no polling loops of your own.

## 1. Skip or start

In order; the first that holds ends the run with one line in your final message, and nothing
started:

1. `mkdir $STATE/lock` fails and the lock is under 24 hours old: `skipped · a run is in progress`.
2. No product commit since `lastCommit`: run `pnpm verify plan --base <lastCommit> --json` and read
   `.verify/latest/plan.json`. No obligation with id `judge` means no product source changed. Then
   read `node .agents/skills/box-main-run/logins.mjs`. When its Codex line's
   `refresh on the run of <date>` is after today (UTC), end with
   `skipped · main has no product commit since <lastCommit:12>`. When it is today or earlier, the
   run does only the refresh, so the login does not expire before a run refreshes it: step 3 with
   `BOAT_COPIES=0` and lane A alone (`copies.sh <deadline> 0`, then `pnpm verify vm down` on any
   other lane it booted), `refresher.sh lift` on it, then the wait of step 6, item 3 (with no
   deploy, the worker started with the copy); then step 6, items 4 to 6, and end with
   `skipped · main has no product commit since <lastCommit:12> · logins refreshed and saved`. With
   no `lastCommit`, go on.

A skip removes the lock it took and leaves `lastCommit` as it was, so the next run tries again. Plan
`--base` against a `lastCommit` that is no longer on `main` fails: treat it as no `lastCommit`.

**Done when** the run stopped with a skip line, or you hold the lock and `main` has product commits.

## 2. Full CI and the preview build

Start both now; nothing waits for a server any more. A dispatch of `ci.yml` on `main` with
`formal=full` runs the same set as its nightly schedule: every package (a run that is not a pull
request selects all), cold (GitHub's runners hold no Turbo cache to read, which is what the
schedule's `--force` ensures on the box), and the formal models at full bounds. GitHub starts the
schedule hours late, so the run starts its own.

```sh
gh workflow run ci.yml --repo sealant-sh/mend --ref main -f formal=full
gh workflow run preview.yml --repo sealant-sh/mend --ref main
gh run list --repo sealant-sh/mend --workflow ci.yml --branch main --event workflow_dispatch \
  --limit 1 --json databaseId,headSha,createdAt,url
gh run list --repo sealant-sh/mend --workflow preview.yml --branch main --event workflow_dispatch \
  --limit 1 --json databaseId,number,headSha,createdAt
```

Take the runs whose `createdAt` is after your dispatches and note their ids in
`$STATE/lock/run.json`. The preview run's `headSha` is the commit you test: when `main` moved since
your checkout, `git checkout --detach <headSha>` and `pnpm install --frozen-lockfile`, and set
`SHA`, `TAG` and `E` from it. The version is
`node scripts/next-version.mjs --package apps/cli --preview <number> --main origin/main $SHA`. Wait
for the build as background work while step 3 runs:
`timeout 45m gh run watch <id> --repo sealant-sh/mend --interval 60 --exit-status`.

A failed build is a failure of `main`: no flow runs. File it (step 7) naming the failed job, delete
any copy step 3 booted (`pnpm verify vm down <slot>`, no save: nothing ran on it), and finish (step
8).

**Done when** both runs are started and noted, and you have `$SHA`, `$TAG` and the version.

## 3. The copies

Boot the lanes' copies with no model calls. Start from no lanes
(`rm -rf ~/.local/state/mend-main-run/lanes`, one plain command): an earlier run's lane files name
copies that are gone. Then run the script as a background command when your harness has them, and
read its last line when it ends; it stops itself after 110 minutes in any case:

```sh
deadline=$(( $(date -d "<the lock's at>" +%s) + 20 * 3600 ))
.agents/skills/box-main-run/copies.sh $deadline $BOAT_COPIES   # in the background; read its last line
```

Its last line says what happened:

- `copies a=<slot> [b=<slot>] [c=<slot>]`: those lanes' copies are up. Each lane's copy is in
  `$STATE/lanes/<lane>/copy.json` (`slot`, `url`, `ssh`, `startedAt`, `boat`); record each in the
  ledger's `copies` at once. A lane it left out runs on lane A (Lanes). A lane A with no Boat (its
  line reads `no Boat`, after 60 minutes of another check holding it) makes every Boat flow lane A
  would run `not run · no Boat copy`. Lane C does not wait for Boat: when every slot is held as it
  boots, it prints `lane c · no Boat slot free · …` and boots without Boat, and the Boat flows of
  groups 9 and 10 run on lane A (Lanes, "Lane C without Boat"). Each lane's line ends
  `telemetry passed|skipped|off`: `copies.sh` hands every copy this machine's Sentry DSNs when
  `~/.local/share/sentry-mend/verify.env` names them (SLNT-1383), reading only their four names from
  it, never running it. `off` (no file, or none of the names) or `skipped` (the copy's CLI refused
  them) makes `telemetry.web-trace` `not run · no DSN on this copy`; the copies run on either way.
  Never print a DSN, nor anything from that file, in the report, the evidence or a log.
- `failed <lane> <what failed>`: `vm up` failed for a reason other than room. Run it once more; a
  second failure is a Fix Now ticket (step 7), and the run ends after step 8 without moving
  `lastCommit`.
- `again <what blocked>`: a background command's 2-hour limit came first. Start it again with the
  same deadline; lanes already up are kept.
- `deadline <what blocked>`: 20 hours passed without room. End the run with
  `skipped · no room for a copy in 20 h: <what blocked>`, remove the lock, and leave `lastCommit`.
  The CI run still goes on the ticket: comment its link and conclusion on SLNT-1050.

Count the wait: from the lock's `at` to lane A's `startedAt`, for the report. Then, for each lane,
name its copy and hold it as this run (one plain command each; the copy's data is already the run's,
so there is nothing to load):

```sh
export MEND_VERIFY_BOX_SSH="$(jq -r .ssh $STATE/lanes/<lane>/copy.json)" MEND_VERIFY_OUTER_URL="$(jq -r .url $STATE/lanes/<lane>/copy.json)"
pnpm verify box prepare --tag $TAG --yes
```

A `prepare` that refuses only for live sessions (`<n> live sessions; no hold`) leaves that lane
unheld for now: go on with it to step 4, where "Sessions an earlier run left live" says what to do.

On lane A, and only there, lift the logins' claim, and read their state for the report:

```sh
MEND_VERIFY_BOX_SSH="$(jq -r .ssh $STATE/lanes/a/copy.json)" .agents/skills/box-main-run/refresher.sh lift
MEND_VERIFY_BOX_SSH="$(jq -r .ssh $STATE/lanes/a/copy.json)" .agents/skills/box-main-run/refresher.sh state
```

Then read `node .agents/skills/box-main-run/logins.mjs` (the saved data the copies booted from) and
keep its Codex line for the report. When its `refresh on the run of <date>` is today or earlier,
this is the refresh's run (State, "When the Codex login is refreshed"): note its
`sealant's window opens <UTC>` for step 6, item 3. When the Codex login expires less than 5 hours
after the lock, it expires during this run: the report's first line says so, with the time, and a
Codex turn that failed on lane B or C after it is reported as `failed · Codex login expired <UTC>`,
with no ticket.

`lift` must print `lifted=<n>` with n at least 1. `lifted=0` means the saved data held no claim (a
master built before SLNT-1216, as on 20 Nov), so lanes B and C could refresh too and spend the login
under lane A. Hold theirs at once, before their sweepers' first tick 15 minutes after their Mend
started, and say so in the report:

```sh
MEND_VERIFY_BOX_SSH="$(jq -r .ssh $STATE/lanes/<b or c>/copy.json)" .agents/skills/box-main-run/refresher.sh hold
```

**Done when** lane A's copy is up and held, every other lane's copy is up and held or named as left
out, and lane A's logins read `claim free`.

## 4. Deploy

Wait for the preview build (step 2) if it has not ended. Then, lane by lane, with that lane's
`MEND_VERIFY_BOX_SSH` and `MEND_VERIFY_OUTER_URL` exported as in step 3:

```sh
pnpm verify box cli --tag $TAG --yes         # this commit's CLI, under /root/box-$TAG-cli on the copy
mkdir -p $E
.agents/skills/box-main-run/names.sh <lane> .verify/box/cli-${SHA:0:12}/*.tgz
```

`names.sh` reads the copy's address into `$STATE/lanes/<lane>/web`, installs this commit's CLI once
for all lanes and writes, at fixed paths, the names every later command uses:

| Name          | Path                                                | What it is                                                                           |
| ------------- | --------------------------------------------------- | ------------------------------------------------------------------------------------ |
| `M`           | `~/.local/state/mend-main-run/lanes/<lane>/bin/M`   | mend, signed in as the checker account, at the lane's copy                           |
| `M2`          | `~/.local/state/mend-main-run/lanes/<lane>/bin/M2`  | mend, signed in as the second account, at the lane's copy                            |
| `box`         | `~/.local/state/mend-main-run/lanes/<lane>/bin/box` | `box '<command>'` runs it on the lane's copy over ssh                                |
| `web`, `web2` | `~/.local/state/mend-main-run/lanes/<lane>/bin/web` | `web <out dir> <recipe> [flags]`: the web driver against the copy, as either account |
| `$P`          | `~/.local/state/mend-main-run/private`              | mode 700, the two accounts' web sign-in and each lane's browser state                |

`$P` holds credentials and nothing else: the evidence scan (step 7) treats every value in it as a
secret, and `--delete-hits` deletes the evidence that contains one.

**Run every command as one plain command, by these full paths.** A shell function or variable does
not outlive one tool call, so write `~/.local/state/mend-main-run/lanes/a/bin/M stop <id8>`, not
`M stop` inside `bash -c '…'` or after `source`. This matters most for a removal (`… worktrees rm`,
`… secrets rm`, `… folder rm`, `rm -rf …`): Claude Code's removal check reads a plain command and
refuses one hidden in `bash -c` or a sourced file, and on 17 Nov that left a worktree, a secret and
a folder on the box. Give each removal its own command. Where these files write `M`, `M2`, `box` or
`web`, they mean those paths for the flow's lane.

Copy the listing the last run left, `$STATE/listing/`, into `$E/server.data-intact/before/`: it is
that flow's `before`. With no listing there, its listing half is `not run · no listing saved`. Read
`df -B1 --output=avail /` on lane A's copy. Then deploy, on each lane's copy, with the CLI `box cli`
installed. The lanes' deploys may run side by side as background commands, one per lane, each
writing its own log; lane A's is flow `server.upgrade`'s:

```sh
ssh $MEND_VERIFY_BOX_SSH "export PATH=/root/box-$TAG-cli/node_modules/.bin:\$PATH; \
  curl -fsSL https://raw.githubusercontent.com/sealant-sh/mend/$SHA/scripts/preview-deploy.sh \
  | timeout 25m bash -s -- <version> $SHA" 2>&1 | tee $E/deploy-<lane>.log
pnpm verify box identity --tag $TAG
pnpm verify health --url "$(cat $STATE/lanes/<lane>/web)"
```

The deploy upgrades from the master's build over the run's data. Then the lane's `M doctor` must
name its `web` as its server before any other `M` command: a different server means that lane does
not run, and its flows are `not run · <lane> not started`.

Record `version` in the ledger once lane A's deploy pulled the image. `identity` must read
`the box runs this head` on each lane; on a lane where it does not, the flows would test another
build: report that lane's flows `not run · identity`, file it, and delete the copy. A deploy that
exits non-zero while `identity` passes and `health` answers is still a deploy: record the exit and
its last lines in flow `server.upgrade` (lane A) or in the report (B, C).

**Sessions an earlier run left live.** A copy boots with the saved data, and a session saved before
it settled stays live there. On 12 Dec three of 11 Dec's failed Claude handoffs (SLNT-1689) were
live on lane B, which has no Boat to settle them, so `prepare` refused the hold and the deploy
refused with `<n> session(s) are live on this box · nothing deployed`. Then, on that lane:

1. List what the deploy counts as live, one plain command, into `$E/live-<lane>.txt`:
   `ssh $MEND_VERIFY_BOX_SSH "docker exec mend-postgres-1 psql -U mend -d mend -At -c 'select id, worktree, created_at from agent_sessions where settled_at is null'"`.
   `M sessions` does not show it: on 12 Dec those three read `failed` there and were still
   unsettled. Then `M stop <id8>` each.
2. Re-read the list. When every session still live was created before this run's lock, none is this
   run's, and its worktree is a leftover the ledger or the wind-down names (a `master-<n>`, or an
   earlier run's `main-run-…`), take the hold as `prepare` takes it, then deploy over them. Each is
   one plain command, `<stamp>` being the UTC time as `YYYYMMDDTHHMMSSZ`:

   ```sh
   ssh $MEND_VERIFY_BOX_SSH "set -euo pipefail; mkdir -p /root/backups /var/lib/mend-box-check; docker exec mend-postgres-1 pg_dumpall -U postgres > /root/backups/pre-$TAG-<stamp>.sql; tail -c 200 /root/backups/pre-$TAG-<stamp>.sql | grep -q 'dump complete'"
   jq -nc --arg tag $TAG --arg head $SHA --arg at "$(date -u +%FT%TZ)" --arg dump /root/backups/pre-$TAG-<stamp>.sql '{tag:$tag, head:$head, at:$at, dump:$dump}' | ssh $MEND_VERIFY_BOX_SSH 'cat > /var/lib/mend-box-check/hold.json'
   ```

   and the deploy of above with `export PREVIEW_DEPLOY_EVEN_IF_LIVE=1;` first in its ssh command.
   `fixtures.sh` reads that hold as `prepare`'s. On lane A, whose data is saved, the wind-down then
   removes those worktrees with `--force` (step 6), so the next master carries none of them.

3. When any still-live session is this run's, or was made after the lock, stop: deploy nothing on
   that lane, report its flows `not run · live sessions on <lane>`, and file it.

After step 2 the report's Copies line says so, as below; after step 3 the lane's `not run` line
names the sessions:
`lane <x>: <n> sessions an earlier run left live (<id8>, …), stopped and still live · hold taken by hand, deployed with PREVIEW_DEPLOY_EVEN_IF_LIVE=1 (SLNT-1689)`.

Then make sure the fixtures are there on each lane:

```sh
LANE=<lane> .agents/skills/box-main-run/fixtures.sh $TAG
```

It prints one line per fixture (`present`, `made`, or `manual: <step>`) and keeps them in the
report. Every fixture is in the saved data, so on a copy they read `present`; one it makes on lane A
is saved with A's data, one it makes on B or C goes with the copy. A fixture it could not make turns
the flows that need it on that lane into `not run · fixture <name> missing`; it never stops the run.

**Done when** `identity` passed and the fixtures were checked on every lane, or each lane that did
not is named with the reason.

## 5. The flows

Run each lane's groups (Lanes) in flows.md's "Run order": later flows in a lane reuse what earlier
ones made. Lanes run side by side. Do the flows Opus keeps (see "Who does what") yourself, in their
place in their lane's order. Hand the other groups to subagents in as few runs as Lanes ("Subagent
runs on a lane") says, one run after another within a lane; across lanes, up to one subagent each at
once. Two groups of one lane run side by side only when both are plainly independent reads (no
session made or stopped).

Start a subagent with T3's `delegate_task`: `target`
`{ providerInstanceId: "codex", model: "gpt-6.1-sol", options: { reasoningEffort: "high" } }`,
`isolation: "shared"` (it works in this worktree), and as `task` the text of
[sol-task.md](sol-task.md) with every `<…>` filled: the group's flow ids, the lane, this worktree's
path, the lane's `web`, the commit's first 8 characters, `$E`, the session ids earlier flows of that
lane made (from their `result.txt` or your own notes), and `<pg ip>`. A subagent never touches a
copy over ssh, so read `<pg ip>` for it: for a run with `session-shell.docker-isolation` (lane B,
group 5), right before that run, over lane B's `MEND_VERIFY_BOX_SSH`,
`docker inspect -f '{{range .NetworkSettings.Networks}}{{.IPAddress}} {{end}}' mend-postgres-1`, its
first address, the command and its output kept in `$E/session-shell.docker-isolation/pg-ip.log`; for
any other run, `none`. Wait for its completion, start the lane's next run when its reply allows
(Lanes), then read its evidence. Lanes' subagents share `$E` and its `timeline.txt`: each flow has
its own directory.

**The run's helpers are the skill's.** Record a CLI command with
`.agents/skills/box-main-run/cli-log.mjs <flow dir> -- <command>` (its stdout, stderr and exit go to
that flow's `cli.log`, and a flow dir that is not an absolute path under `$STATE/runs/` is refused),
a verify batch step with `cli-log.mjs <flow dir> --step <batch.json> <step> --lane <lane>` (it runs
the step as written with the lane's `M` as its `mend`, and skips a `mend connect` step), and a long
command with `detach.sh`. Copy no helper from an earlier run's evidence, and keep any script of your
own (a task filler, a table builder) in a `mktemp -d` directory outside `$E`, where no subagent
finds or changes it. Until 9 Dec each night copied the last one's Python helpers into its `$E`;
their paths named the night before, so a subagent rewrote `run-cli.py` to write where it was told,
and the old calls through it then wrote three `cli.log` files into the run's worktree (on 3 and 8
Dec the same happened to `run-command.py`). In `$E` the only scripts are flows' own recipe modules,
each in its `$E/<flow>/`. Before the report, `git status --short` in the run's worktree lists
nothing the run made.

**Check, do not trust.** A flow counts as `seen` only when its `result.txt`, `cli.log`, the web
driver's `steps.log` and its screenshots show every part of the flow's See line. Read each
`restored · … · read back:` line too: a `not restored` line, or a restore the Do line names with no
read-back, is yours to put right before the next flow of that lane that touches the same thing, and
goes in the report. Read them for every flow; open screenshots where the See line names a screen. A
`scripted` flow is `seen` by Sol only when its `steps.log` holds one run of its recipe, ending
`recipe ended` with no `FAILED ·` line, and its `result.txt` names no step the subagent took on the
copy in the recipe's place (a session it stopped, a worktree it removed, a module of its own that
carried on). Anything else is a failed flow to see again, whatever its first line says (sol-task.md,
"A scripted flow is seen through its recipe"). When your second look sees it only with a corrected
copy of the recipe, its row in the report names the recipe's fault and the ticket for it, never
"every part of the See line": on 24 and 25 Nov a subagent's hand stop let `worktrees.mjs` finish,
and the row read "every part of the See line" for two nights while the recipe stopped the wrong id.
A flow the subagent marked `failed`, or whose evidence falls short, you see again yourself, on the
same lane, before reporting it as failed or filing a ticket. Re-see only those flows, however many
there are in the group: a flow whose own evidence shows every part of its See line stays `seen` by
Sol, even beside a failed neighbour, a slip elsewhere in the group, or a damaged `timeline.txt`
(sol-task.md says what that costs). A slip that changed shared state (an extra invitation, a role or
visibility not put back) is a restore to put right and report, not a reason to re-see other flows. A
flow you re-do that makes a worktree needs a new name (`main-run-extras2-<sha8>`): the subagent's
removed worktree leaves its branch, and Mend refuses the name. Note per flow its lane, who drove it
(Sol, or Opus) and whether you re-did it.

How a flow is driven, by you or a subagent:

- A `scripted` flow runs its recipe with the verify skill's web driver. The lane's copy is the
  declared outer server (`MEND_VERIFY_OUTER_URL`, step 4), which is how the guard lets a driver
  reach it (`.agents/skills/verify/references/guard.md`): the owner asked for this run on SLNT-1050.

  ```sh
  MAIN_RUN_SESSION=<id> ~/.local/state/mend-main-run/lanes/<lane>/bin/web $E/<flow> \
    .agents/skills/box-main-run/recipes/<recipe>.mjs
  ```

  A flow whose Do says `Drive the recipe <name>` names the verify skill's recipe,
  `.agents/skills/verify/recipes/<name>.mjs`; run it the same way, after any CLI batch its Do names.

- A scripted CLI flow runs
  `E=$E SHA8=<sha8> LANE=<lane> .agents/skills/box-main-run/recipes/cli-reads.sh <flow id>` (it uses
  step 4's CLI and the checker account by default). It checks every part of the See line and writes
  `cli.log` and `result.txt`; exit 0 is `seen`, and exit 3 is `not run` because an earlier flow it
  reads did not run (its `result.txt` names which).

- An `agent` flow is driven by hand, as its feature file's "Driving it with verify" says, through
  `M` and a recipe module of your own run with `web` (it keeps the redaction and the screenshots'
  checks). Judge only the flow's See line.

- A verify CLI batch a flow names (`<name>.json` in `.agents/skills/verify/recipes/`) runs one step
  at a time through the lane's `M`, each step's `run` with `mend` replaced by `M`, skipping every
  step that runs `mend connect` (Lanes, "Agent logins on a lane").

- The two `mend login` flows are yours, on lane B in their place in group 11:
  `sign-in.new-web-setup-revisit` and `sign-in.new-web-authorize-account`. `setup-revisit` leaves
  the person it joins a member of Default, so neither ever runs on lane A, whose data is saved: with
  lane B left out they run on lane C, or are `not run · would add a member to lane A's saved data`.
  Each recipe runs a real `mend login` with a CLI config of its own, made under `$P`, so the
  checker's saved login is never touched; it reads the server's address from
  `.verify/stack/current.json` in the worktree and runs the `mend` it finds first on the PATH: the
  run's guarded `mend` (Names), which lets `mend login --url <lane B's web>` run in that fresh
  config. The run's worktree holds no stack, so give it that file for the two flows and take it away
  after, one plain command each. When the file is already there, a stack holds it: the two flows are
  `not run · a stack's file is in the way`, and you never overwrite or remove it.

  ```sh
  mkdir -p .verify/stack
  jq -n --arg web "$(cat ~/.local/state/mend-main-run/lanes/b/web)" '{ web: $web }' > .verify/stack/current.json
  PATH=$HOME/.local/state/mend-main-run/cli/node_modules/.bin:$PATH ~/.local/state/mend-main-run/lanes/b/bin/web $E/sign-in.new-web-setup-revisit .agents/skills/verify/recipes/setup-revisit.mjs
  PATH=$HOME/.local/state/mend-main-run/cli/node_modules/.bin:$PATH ~/.local/state/mend-main-run/lanes/b/bin/web $E/sign-in.new-web-authorize-account .agents/skills/verify/recipes/authorize-account.mjs
  rm .verify/stack/current.json
  ```

A scripted flow that fails is not yet a failure: drive it again the agent way, and report it failed
only when that sees the same.

Keep every CLI command's stdout, stderr and exit code in `$E/<flow>/cli.log`. Each flow ends as
`seen`, `failed` or `not run · <reason>`, against the flow's own See line, never a looser one. A
flow that needs an earlier flow's session and lacks it is `not run · <flow> failed`.

**A second look comes before the copy goes.** See each failed flow again on its own lane right after
its subagent run returns, before that lane's next run starts, so the state is the one the subagent
left and no subagent works beside you. Two kinds of failure need no second look, and the report's
table says which one each was:

- `failed · SLNT-n (known)` from flows.md: the flow has a `Waiting on:` line, and its evidence falls
  short on exactly the part that line names, the rest of its See line seen;
- a twin (report.md, step 3): an open ticket describes the same failure, the same part of the See
  line with the same words seen, and the evidence shows nothing else short.

Every other failure is seen again by you before its lane's copy is deleted.

**Leave the lane's browser clean.** `web` and `web2` save the browser's storage to
`$P/browser-<lane>.json` (`browser2-…` for `web2`) after every run, failed or not, and the lane's
next recipe starts from it. A recipe that stopped mid-dialog leaves what that page remembers there:
on 4 Dec a projects re-run that stopped left a failed clone recorded, and its dialog then covered
/projects and setup's First project step for the next two flows on lane B. So:

- Run a second look's recipe in a browser of its own: `MAIN_RUN_BROWSER=look` before the lane's
  `web` (names.sh), which uses `$P/look-browser-<lane>.json`. The driver signs in afresh; the lane's
  own browser is not touched. Remove that file once the look ends, one plain command:
  `rm -f ~/.local/state/mend-main-run/private/look-browser-<lane>.json`.
- Since mend#2210 the Feature map is behind a switch kept in the browser (a cookie), off in every
  fresh one. So a look's browser, or the lane's own after its file was removed, shows no Feature
  map, no Change row and no feature page until the look turns it on: `Turn on Feature map` on the
  project's Feature map page, or Settings → Appearance → Experimental → `Feature map`
  (`getByRole("switch", { name: "Feature map" })`; its `#show-feature-map` is a hidden input a click
  times out on), read back with `aria-checked="true"`. In the inbox a Change row can sit in a folded
  `Done <n>` group: expand it before looking for `a[href*='features?change=']` (20 Dec).
- When a subagent's recipe stopped (a `FAILED ·` line, or a run killed with no `recipe ended`),
  remove the lane's own browser file before the lane's next run starts, one plain command:
  `rm -f ~/.local/state/mend-main-run/private/browser-<lane>.json`. The next recipe signs in afresh.

A lane's copy is deleted (`pnpm verify vm down <slot>`, one plain command) only once every flow of
its groups has an outcome and each of its failed flows has had that second look or is one of the two
kinds above. Ask the first with
`node .agents/skills/box-main-run/undriven.mjs $E <the lane's groups>` (lane A: `1 2 3 4 6 7 8 13`;
lane B: `5 11`; lane C: `9 10 14 15 16 12`; when lane C had no Boat, check lane A after lane C's
copy went, with C's groups added, since their Boat flows and group 16 ran on A). It names each flow
of those groups with no `$E/<flow>/result.txt`, so write one for each flow you drive too, as
sol-task.md says, and it ends `undriven · none`. Drive each flow it names, or write its `result.txt`
as `not run · <why>`; one still undriven when the copy must go is `not run · left out`, in bold in
the report's first lines. Run it before the evidence scan, which deletes a `result.txt` that holds a
secret. It does not expand group 11's `*` entries: lane B's subagents name those flows in their
replies. Deleting a copy frees room for other checks, and nothing on it is kept.

**Read the Boat identity log before any copy goes.** When sealant refuses or removes a saved Boat
image, the copy's worker logs one line for it (SLNT-1347):
`Boat image identity differs: publication <id> quarantined (native-snapshot-identity-mismatch); differences [{"field":…,"recorded":…,"boat":…}]`
when Boat answers with another snapshot,
`Boat has no saved snapshot for image: publication <id> quarantined (native-publication-missing)`
when Boat has none of that name, and `Boat images no workspace can use were removed { … }` when the
copy's own retention deleted some. Only lane A's copy runs that retention: `copies.sh` boots it with
`vm up --boat --will-save`, and every other Boat copy with retention off. Those lines live only in
the copy's container log: `vm save` does not keep them and `vm down` deletes them. So right before
every `vm down` in this skill, a dead run's copies (Limits) included, and on lane A before `vm save`
(step 6), read it on that copy, one plain command:

```sh
.agents/skills/box-main-run/boat-identity.sh <lane> $E/boat-identity/<lane>.log
```

It prints `boat-identity · lane <lane> · read <UTC> · retention <off|on|none: no Boat> · none`, or
`found <n>` and each line with docker's timestamp in front. Lane A reads `retention on`, a Boat lane
C `retention off` and lane B `none: no Boat`; a removal line on lane B or C, or `retention on`
there, is a finding for SLNT-1347. Read every lane, B too. `not read: …` means the log could not be
read: report that, never `none`, and still delete the copy. Its values (a snapshot name, a `bx_` VM
id, a time, Boat's snapshot id) are not secrets: the report carries every line, under its own
heading (report.md). File nothing for them; SLNT-1347 reads them there.

On a Boat lane, `vm down` first stops every live session of both accounts through the copy's own
Mend and waits up to five minutes for Boat to confirm each VM the copy launched gone. When one is
not confirmed, it keeps the copy, fails, and names each VM with its sessions:
`kept: Boat VMs it launched still there: bx_… (session <id8> <status>)`. Then open each named
session on that copy's web (its `MEND_URL`), press Stop, or Discard unsaved and stop when its page
offers it, and run `vm down` once more. If it is still kept, leave that copy running, name each
`bx_…` and its session in the report's `Copies` line and on SLNT-1345, and go on: only the copy's
Mend can still reach that VM. Never pass `--leave-boat-vms`; deleting a copy with a VM left is the
owner's choice.

Then `vm down` removes from Boat, through sealant on the copy, each image the copy built that the
saved data does not keep (SLNT-1256): lanes B and C's, and lane A's none once it is saved. It names
them (`removed from Boat the images it built …`), and names any sealant refuses to remove
(`left in Boat, refused by sealant …`). One not confirmed removed in five minutes keeps the copy
(`kept: Boat images it built not confirmed removed: …`): run `vm down` once more, and if it is still
kept, leave that copy running and name each image in the report's `Copies` line and on SLNT-1256.
Never pass `--leave-boat-images`. When the run cap (Limits) comes first, report each failure that
had no second look as `failed · no second look (run cap)`, and say so in its ticket.

**Done when** every flow in this run's set has one of the three outcomes, checked by you, every
failure had its second look or is named as one that needs none, and lanes B and C are deleted.

## 6. Wind down and save

Everything here runs against lane A's copy, by lane A's names.

First, once lane A's flows are judged, **warm up what the next master needs**. A copy boots from the
data lane A saves, so what lane A builds tonight is there for every copy tomorrow, and what lanes B
and C build goes with them. On a copy, Boat builds a workspace image once for each person who starts
a session on it: the checker's sessions in `main-run-second` start at once, but the second account's
first session on a copy builds for about five minutes (measured 22 Nov: 332 s, then 0 s for its next
one). On 22 Nov `shared-control.two-people`'s session on lane C spent about five of its ten minutes
building (SLNT-1267); since 6 Dec it runs on lane A, in group 13, before this warm-up, so a night
whose preview changed the image builds it there once. With lane A on Boat, start one session there
as the second account, with `main-run-second` shared for those minutes and put back at once. Each is
one plain command, `<id>` being `main-run-second`'s id from `M projects --json`:

```sh
MAIN_RUN_PROJECT=<id> MAIN_RUN_VISIBILITY=shared ~/.local/state/mend-main-run/lanes/a/bin/web $E/warm-up/shared .agents/skills/box-main-run/recipes/second-visibility.mjs
~/.local/state/mend-main-run/lanes/a/bin/M2 run --project main-run-second --name main-run-image-<sha8> -- true
~/.local/state/mend-main-run/lanes/a/bin/M2 worktrees rm main-run-image-<sha8> --project main-run-second --force
MAIN_RUN_PROJECT=<id> MAIN_RUN_VISIBILITY=private ~/.local/state/mend-main-run/lanes/a/bin/web $E/warm-up/private .agents/skills/box-main-run/recipes/second-visibility.mjs
```

The `run` waits for its session, up to 15 minutes: it prints
`starting · building the workspace image` while Boat builds, and ends `✓ exited · code 0`. Remove
the worktree only once `M2 sessions --project main-run-second --all --json` reads that session
`completed`: a removal while its workspace is still ending is refused (`executor not ended`). The
image stays when the worktree goes (tried 22 Nov: the next session started without building). Put
the project back even when an earlier command failed, and read the last recipe's `steps.log`:
`main-run-second reads Only you`. A recipe that stops at the sign-in page (`page.waitForURL` timed
out on `/login`) is run once more. `vm save` (item 4) keeps the build's journal, so tomorrow's
copies start the second account's sessions without building, as long as tomorrow's preview builds
the same image. Report `warm-up · second account's image built in <m> min`, `· ready already` (no
`building` line), or what it read instead; with no Boat on lane A,
`warm-up · not run · no Boat on lane A`. It never stops the wind-down.

1. Stop every session this run started on lane A that is still live (`M stop <id8>`), and confirm
   `M sessions --project <project> --json` lists none of them.
2. Keep `runs[0]` (this run) and `runs[1]`: the next run reads their sessions. For every older
   entry, remove each of its worktrees with `M worktrees rm <name> --force --project <project>`, one
   plain command each, after checking each name has the shape `<project>/main-run-<word>-<8 hex>` or
   `<project>/main-run-<8 hex>`, `<project>` one of `boat-check-ubuntu`, `main-run-land`,
   `main-run-second`. A name of any other shape is not this skill's: leave it and say so. The one
   exception is a worktree `boat-check-ubuntu/master-<n>` (`<n>` digits): the ACP flows' handoffs
   from a clone on branch `master` (flows.md, group 7), whose Restore removes them. Remove each one
   left, whatever run made it, the same way; on 9 Dec `master-18` to `master-30` were there. A
   refusal (a live session) keeps that worktree and its entry: say so. Drop an entry once its
   worktrees are gone. An entry from before 21 Nov 2026 also names a `dump`, `cliDir` and `image` on
   VM 131: leave them there, since this skill no longer reaches VM 131, and name them once in the
   report. Then write the listing for the next run: `M projects --json` and
   `M sessions --all --project boat-check-ubuntu --json` into `$STATE/listing/projects.json` and
   `sessions.json`, and `$TAG` into `$STATE/listing/tag`, replacing what was there.
3. Read `df -B1 --output=avail /` on lane A's copy, and its logins:
   `MEND_VERIFY_BOX_SSH="$(cat $STATE/lanes/a/ssh)" .agents/skills/box-main-run/refresher.sh state`.
   On the refresh's run (step 3), lane A is saved only once the Codex line reads `refreshed`,
   `synced` at or after the window's opening. Until it does, ask when the next check comes:

   ```sh
   MEND_VERIFY_BOX_SSH="$(jq -r .ssh $STATE/lanes/a/copy.json)" .agents/skills/box-main-run/refresher.sh next <window opens>
   ```

   It prints `next Codex check about <UTC> · … · wait <s> s`. Sleep those seconds as a background
   command, then read `state` again. The first check at or after the window's opening refreshes, and
   the one after it is the sweeper's retry. On a run that locked at 02:00 the 30 hours end the wait
   before about 09:10 UTC. It may run past the 4-hour cap, which is for starting flows: start
   nothing else while it runs. When two checks at or after the window's opening pass without
   `refreshed`, save anyway. Then the report's first line reads
   `Codex not refreshed on its night: it expires <UTC>, during the next run`, and you file it Fix
   Now (step 7). A line reading `invalid`, or `refused` in its outcome, is the login signed out:
   report it and file Fix Now (step 7); the owner reconnects it. Not Claude's: refused since 20 Nov
   and left so by the owner (SLNT-1219), it gets the report's one line and no ticket.

4. Read lane A's Boat identity log (step 5, "Read the Boat identity log before any copy goes"), then
   save lane A's data as the next master's:

   ```sh
   .agents/skills/box-main-run/boat-identity.sh a $E/boat-identity/a.log
   pnpm verify vm save <lane A's slot>
   ```

   It refuses data carrying a migration `origin/main` lacks, then, with Mend stopped, holds the
   logins against refresh, dumps the databases and store, archives the git service, the blob store
   and Boat's build journals, and moves the five into `$VMS/box` once all five are whole, keeping
   the copies before as `*.prev.*`. A failed save leaves `$VMS/box` as it was: run it once more, and
   when it fails again keep lane A's copy running, file Fix Now and say so in the report. Do not
   delete that copy: it holds the newest logins. Record `saved` in the ledger. Then
   `node .agents/skills/box-main-run/logins.mjs` reads the saved logins: every line `held`.

5. `pnpm verify vm down <lane A's slot>` (a Boat VM it cannot confirm gone keeps the copy, as in
   section 5). Check `pnpm verify vm list` shows none of the ledger's copies but one kept that way,
   and drop the deleted ones from it.
6. Build the next master from the saved data, with this run's preview, right after the save. Other
   checks' copies may run: `vm build` builds the new disk beside the master and puts it in place
   only once it is sealed, and a copy started before keeps the master it booted from until its
   `vm down`.

   ```sh
   pnpm verify vm build --version <version> --sha $SHA
   ```

   (no `--from-box`: it builds from `$VMS/box`). Record `master` in the ledger from `vm list`. When
   it is refused because another build runs (`vm list` reads `the next one is building beside it`),
   wait for that one as background work, re-reading `vm list` every 2 minutes for up to 60 minutes,
   then build. A build that fails leaves the master before in place: run it once more; a second
   failure is Fix Now, filed with the build's step that failed. Day copies keep running on the
   master before, whose Codex access token stays valid until its own expiry.

`rm -rf ~/.local/state/mend-main-run/private` once the evidence scan (step 7) has passed, as one
plain command.

**Done when** no session of this run is live on lane A, its data is saved with every login held, no
copy of this run runs, and the next master is built (or the report says why not).

## 7. Report and tickets

First read the full CI run step 2 started. If it has not ended, wait for it as background work
(`timeout 2h gh run watch <id> --repo sealant-sh/mend --interval 120 --exit-status`); past that,
report it as `running` with its link. Then:

```sh
gh run view <id> --repo sealant-sh/mend --json jobs \
  --jq '.jobs[] | [.databaseId, .name, .conclusion] | @tsv'
gh api repos/sealant-sh/mend/actions/runs/<id>/artifacts --jq '.artifacts[].name' | grep -- '-retried$'
gh run download <id> --repo sealant-sh/mend -n <each -retried artifact> -D <scratch>   # retried-*.json
gh run view <id> --repo sealant-sh/mend --log --job <each formal job id> \
  | cut -f3- | sed -E 's/^\S+Z //' | grep -E '^\S+\s+\S+: '
gh run view <id> --repo sealant-sh/mend --log-failed | grep -E 'FAIL |not ok ' | head -40
```

A lane that retried a test uploads its report as `test-report-<job>-retried`; its `retried-*.json`
name each test. Each formal job prints one line per model with its status. Failed tests are the
`FAIL` and `not ok` lines of the failed jobs' logs. The home repo's `bin/ci failures` reads only
pushes to `main` and scheduled runs, so it does not see this dispatched run. Read the latest
scheduled `build-input-probe.yml` run's conclusion too.

A red full run is reported and ticketed like a failed flow, after looking in Linear's "Flaky tests"
project for the ticket the failed-tests watch (the home repo's `watch-ci-failures`) may already have
made for the same test: link that one. It never stopped the flows.

What else runs only on a schedule, and whether this check covers it:

| Scheduled work                                         | Covered here                                           |
| ------------------------------------------------------ | ------------------------------------------------------ |
| `ci.yml`'s nightly: every package cold, models full    | yes: step 2's dispatch runs the same set               |
| `build-input-probe.yml` (daily)                        | yes: its latest conclusion                             |
| the Undo crash property's full sweep (`docker-suites`) | yes: a job of every push to `main` and of the full run |
| `nightly-watch.yml` (every 6 h, on CI completion)      | no: it files the `nightly-failure` GitHub issue itself |
| `t3code-drift.yml` (daily)                             | no: it opens its own drift issue                       |
| `nix-server.yml` (Mondays)                             | no: weekly; its result is in GitHub                    |

Then, as [report.md](report.md) says: scan the evidence, comment the report on SLNT-1050, and file
one ticket per failure.

**Done when** the report is on SLNT-1050, leading with the full CI run, and every `failed` flow or
CI job has its ticket or a comment on an open one.

## 8. Finish

Set `lastCommit` to `$SHA` once the report is posted (a run whose build failed counts: its ticket is
filed), remove `$STATE/lock`, and end with one line per flow and the report's link.
