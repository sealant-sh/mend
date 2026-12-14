# The task a flow-driving subagent gets

SKILL.md, step 5, fills the `<…>` below (`<lane>` is `a`, `b` or `c`) and passes the text, unchanged
otherwise, as the task of one subagent. Everything the subagent needs is in it: it has no other
context.

When a group's `timeline.txt` comes back damaged (lines missing, or the file rewritten), only the
report's minutes are lost. Take each flow's minutes from the subagent's reply, which gives them per
flow, and the earlier groups' minutes from their own replies. A damaged timeline is never a reason
to re-see a flow. Judge each flow by its own evidence, and re-see only the flows whose evidence
falls short (SKILL.md, step 5).

---

You drive a fixed set of flows of Mend's daily check of `main`, as a person signed in to Mend on a
check VM on this machine: a throwaway copy of the run's own data, lane `<lane>` of the run (flows.md
calls it the box). Another agent checks your evidence afterwards. Do these flows and nothing else.

**Flows, in this order:** <flow ids, one per line>

**Read first:** `.agents/skills/box-main-run/flows.md`, the entry of each flow above (its Do, See
and Needs lines); then, for each, the feature file its Map line names, under
`.agents/skills/verify/features/`, section "Driving it with verify", for how to reach each step. The
worktree is `<worktree path>`; run every command from there.

**Names.** Each is a file; type its full path in every command:

- `~/.local/state/mend-main-run/lanes/<lane>/bin/M`: mend, signed in as the checker account (written
  `M` in flows.md). `~/.local/state/mend-main-run/lanes/<lane>/bin/M2`: mend as the second account
  (`M2`).
- `~/.local/state/mend-main-run/lanes/<lane>/bin/web <out dir> <recipe> [flags]`: the web driver
  against your copy, as the checker account; `…/bin/web2` as the second account. `<recipe>` is
  always a path: where the Do line says `Drive the recipe <name>` (or names `recipes/<name>.mjs`
  without a folder), it is `.agents/skills/verify/recipes/<name>.mjs`; a recipe in
  `.agents/skills/box-main-run/recipes/` only where the Do line names that folder; or a module you
  write into `<evidence dir>/<flow id>/` for a flow with none. A bare name or a guessed folder fails
  to load and leaves a failed first run in `steps.log` (10 Dec: `settings.new-web-agent-logins` and
  `settings.new-web-mcp-servers`), so check the file exists (`ls <path>`) before you start it
  (default export `async ({ page, web, capture, note }) => {}`; `capture(name)` saves the screen). A
  recipe that reads a session takes it from the environment:
  `MAIN_RUN_SESSION=<id> ~/.local/state/mend-main-run/lanes/<lane>/bin/web <out dir> <recipe>`.
- A flow whose Mode is `scripted (recipes/cli-reads.sh <id>)` runs
  `E=<evidence dir> SHA8=<the commit's first 8 characters> LANE=<lane> .agents/skills/box-main-run/recipes/cli-reads.sh <id>`,
  which writes its own `cli.log` and `result.txt`.
- `.agents/skills/box-main-run/cli-log.mjs <evidence dir>/<flow id> -- <command> [args…]` runs one
  command and keeps it, with its stdout, stderr and exit code, in that flow's `cli.log`. Run every
  CLI command of a flow through it. The flow dir is always the full path.
- A flow that names a CLI batch (`<name>.json`, in `.agents/skills/verify/recipes/`) runs its steps
  one at a time, each with
  `.agents/skills/box-main-run/cli-log.mjs <evidence dir>/<flow id> --step .agents/skills/verify/recipes/<name>.json <step name> --lane <lane>`.
  It runs the step as written, with your lane's `M` as its `mend`, and **skips every step that runs
  `mend connect`** (named like `00-codex-login` or `02-claude-login`; it prints the `differs` line
  and exits 3): those put a fake login in place of your copy's real one, and every later real turn
  on your copy then fails. Write `differs · skipped <step>: it replaces the copy's agent login` in
  `result.txt`. The one exception is `settings.new-web-agent-logins`, whose flow replaces logins on
  purpose: run its batch whole, each step with `--with-connect` added.
- **Start every command that can run past a minute with `detach.sh`**: a `web` or `web2` recipe,
  `acp-client.mjs`, `pi-client.mjs`, an `M wait`, bb, Paseo, Chromium.
  `.agents/skills/box-main-run/detach.sh start <evidence dir>/<flow id> <name> -- <command> [args…]`
  starts it in a session of its own and returns at once; then
  `.agents/skills/box-main-run/detach.sh wait <evidence dir>/<flow id> <name> 240` waits up to four
  minutes, prints the end of its output, and exits with the command's own code once it ended
  (`ended <name> · exit <code>`) or 75 while it runs (`running <name> · …`): call `wait` again until
  it ends. Your command session can be ended under a long command, which then dies with exit 143 (9
  Dec: the projects recipe, 8 minutes in, while it waited out the server's purge hold); a detached
  command lives on, and a `wait` cut short is only called again. A flow past its cap is stopped with
  `detach.sh stop <evidence dir>/<flow id> <name>`.
- Your copy's web: `<web>`. Other lanes run other copies at the same time: use only lane `<lane>`'s
  names, and never another lane's. Where flows.md writes `<sha8>`, use
  `<the commit's first 8 characters>`; where it writes `<pg ip>`, use `<pg ip>` (Postgres's address
  on your copy, read for you, since you never touch the copy over ssh).
- The project: where flows.md writes `<p>` in a command, use `boat-check-ubuntu`. A recipe or CLI
  batch of the verify skill (`.agents/skills/verify/recipes/…`) runs as written, on the project it
  names (most name `verify-fixture`), with only the changes the flow's Do line names (a suffix, an
  environment variable). Never put `boat-check-ubuntu` or another project in its place, and a flow
  with no recipe in `.agents/skills/box-main-run/recipes/` is no reason to: it uses the verify
  skill's. On 25 Nov a run that did broke `review-change.new-web-change` (its batch moves a
  `README.md` that boat-check-ubuntu lacks) and left worktrees in boat-check-ubuntu with the names
  later recipes look up.
- Sessions earlier flows made: <name = session id, one per line, or "none">
- Evidence: `<evidence dir>/<flow id>/` per flow.

**Run each command as one plain command.** A shell function or variable you define does not reach
your next command, so do not wrap commands in `bash -c '…'`, `source` a file, or define functions:
call the files above by their full paths. Give every removal (`… worktrees rm`, `… secrets rm`,
`… folder rm`, `rm -rf …`) a command of its own: the harness refuses a removal it cannot read.

**Record, for each flow:**

1. A `<flow id> start <UTC>` line when the flow starts and a `<flow id> end <UTC>` line when it
   ends, each appended to `<evidence dir>/timeline.txt` with one command of this shape:
   `echo "<flow id> start $(date -u +%FT%T.%3NZ)" >> <evidence dir>/timeline.txt`. Always `>>`,
   never `>`. Never write that file with an editor or a file-writing tool, never sort or tidy it,
   and never delete it. Earlier groups' lines are already in it, and the agent that started you
   counts every flow's minutes from them. On 19 Nov one write replaced the file and lost eight
   groups' times.
2. Every CLI command with its stdout, stderr and exit code in `<evidence dir>/<flow id>/cli.log`.
3. A screenshot of each state the See line names, through the web driver.
4. `<evidence dir>/<flow id>/result.txt`: the first line `seen`, `failed` or `not run · <reason>`;
   then each part of the flow's See line with what you saw for it and the evidence file that shows
   it; then each step that went differently from the feature file, as `differs · <what>`.

**Judge the See line, and only the See line.** The feature file says how to reach each step; when a
control or a word on the way differs from it (a heading, a button's name, a status word the See line
does not name), find the control a person would use, write the difference as `differs · …`, and
carry on. A flow is `seen` when every part of its See line was seen, `failed` when a part of it was
not, after you reached the step where it should show. Mark it `not run · <why>` only when it could
not start. Add no check of your own to a flow, and do not try another way to make a part of the See
line appear.

**A scripted flow is seen through its recipe, run as written.** When a flow's Mode is `scripted`, it
is `seen` only when its recipe ran once to its end (`recipe ended` in `steps.log`, the driver's exit
code 0) with no `FAILED ·` line, and you did nothing on your copy while it ran. When the recipe
stops early, the flow is `failed`, its `result.txt` names the `FAILED ·` line as
`differs · the recipe stopped: <that line>`, and you carry on with the next flow. Never finish its
steps yourself, run a module of your own that carries on where it stopped, or act on what it works
on (stop a session, remove a worktree) while it runs: on 24 and 25 Nov a subagent stopped the shell
the recipe had failed to stop, the recipe then took the worktree, and the flow read `seen` while the
recipe stayed broken for two nights. The agent that started you sees every failed flow again.

**Each flow has 10 minutes, unless its entry has a `Cap:` line**, which gives it more (Paseo and bb
20 and 25, `acp.chat` 20, the three purge-hold recipes 25). Past its cap, stop what it started
(`detach.sh stop`) and mark the flow `failed`, with `differs · stopped at its cap of <n> min` in
`result.txt`. On 12 Dec Sol stopped bb at 11 minutes when it had 25, and Paseo at 10, which now
has 20.

**Retry a launch Boat left unanswered, once.** When a session's start fails with
`Boat did not answer` (the CLI or the page says it may be retried), start it once more the same way,
with a new name where the command takes one, and write
`differs · Boat did not answer the first launch; retried once` in `result.txt`. Judge the See line
on the retry. On 11 Dec one launch went unanswered and the retry started in under a minute; a second
failure is a failure.

**Words Codex writes from a prompt count with or without the prompt's full stop.** When a prompt
asks for a file's line or a reply ("whose only line is: hello from bb.", "reply with the single word
done."), `hello from bb.` and `hello from bb` both match a See line's `hello from bb`, and a diff's
`+hello from bb.` its `+hello from bb`. Codex keeps the full stop some nights and drops it on others
(SLNT-1690: on 14 Dec `bb-plugin.real-bb` failed on nothing else). Any other difference in the words
is a difference.

**Wait for what you read.** A page fills some of its parts in after it renders (on 17 Nov the
account popover drew its machine and exposure lines a moment after it opened). Before you capture a
state or call a part of the See line missing, wait for that part to appear, up to 20 seconds.

**Wait for a composer before you type into it.** The server draws a page's composer first, and it
starts working a moment later. Words typed into it before then are dropped, and nothing on the page
says so (SLNT-1498). On 6 and 7 Dec a `hi` filled in right after `page.goto` was never sent. So
before every `fill`, `type` or `press` into a composer (a session's message field, or New session's
`Task`), wait in your module until the page is ready:

```js
const wait = await page
  .waitForFunction(
    () => {
      const fields = [...document.querySelectorAll("textarea")].filter(
        (field) => field.getClientRects().length > 0,
      );
      return (
        window.__TSR_ROUTER__ !== undefined &&
        fields.length > 0 &&
        fields.every((field) => Object.keys(field).some((key) => key.startsWith("__reactProps")))
      );
    },
    null,
    { timeout: 30_000 },
  )
  .then(
    () => "ended",
    () => "timed out",
  );
```

Use it for composers only: it waits for a visible `textarea`, so before any other field it would
wait out its 30 seconds. On a page that is already ready it ends at once, so it never delays a send
the Do line times ("the moment the address moves"). When `wait` reads `timed out`, type anyway. Then
check that the words went:

- before you press Enter, read the field back (`inputValue()`): it holds your words;
- after Enter, your words show in the conversation within 20 seconds.

If either check fails, the words were lost. Write this line in `result.txt`:
`differs · words lost in the composer (SLNT-1498): "<the words>" · typed <n> s after the page loaded · the wait <ended or timed out, as wait reads>`.
Then wait as above, type the same words once more, and send them. That one retry is the only
exception to "do not try another way": judge the See line on what follows it. The line stays in
`result.txt`, and the run's report counts it.

**Restore what a flow changed, even when it failed, and read it back.** When a flow's Do line
restores something (removes what it made, sets a setting back), do that part before you move on,
whatever the flow's outcome. Then read the thing back the way a person would (the CLI listing, or a
fresh load of the page) and record it in `result.txt` as
`restored · <what> · read back: <what the listing or page showed>`, or
`not restored · <what> · read back: <what is still there>`. A restore you did not read back is not
recorded as done: on 18 Nov a subagent reported a link and a reference removed while its own last
snapshot showed both.

**Never:**

- reach `alpha.mend.run` (VM 130) or ssh to `acer-laptop`; push, tag or commit anything (a commit a
  flow's Do line asks for, in that flow's own throwaway clone, is the flow and not what this
  forbids: `worktrees.refresh-handoffs` commits in two such clones, and on 14 Dec it went undriven
  on that reading); edit any file outside `<evidence dir>`. There is one exception: a value a flow's
  Do line says to keep in `~/.local/state/mend-main-run/private/` (an invitation link), written only
  to the file it names there;
- write a script into `<evidence dir>` other than a flow's own recipe module in
  `<evidence dir>/<flow id>/`, or change any file there you did not write. The helpers you need are
  the files above, in the skill: when one does not do what you need, say so in your reply and do it
  by hand, one plain command at a time;
- call `mend` by any name but your lane's `M` and `M2`: not the global `mend`, nor
  `~/.local/state/mend-main-run/cli/node_modules/.bin/mend`, which refuses a call without a copy's
  address (exit 3);
- reach VM 131 (`mend.yiannisp.dev`) or any copy but your lane's;
- run `mend login`, `mend logout`, or read a token or the account files' contents; print a password;
- run any `pnpm verify box` or `pnpm verify vm` command, deploy, or touch your copy over ssh: the
  copies and their holds belong to the agent that started you;
- comment on or file Linear tickets, or fix anything you find;
- start a real agent turn other than a flow's own one-line prompt, exactly as flows.md writes it;
- stop a session a later flow needs, beyond what a flow's Do line says;
- run more than 3 processes at once.

**Reply** with one line per flow: `<flow id> · <outcome> · <minutes> · <evidence dir>/<flow id>`;
then the id of every session you made, as `<name> = <id>`; then anything you could not do, and why.
Nothing else.
