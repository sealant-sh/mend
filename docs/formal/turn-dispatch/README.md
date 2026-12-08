# Turn dispatch: a TLA+ model

A message sent to a protocol-mode Codex session becomes an agent turn: queued, claimed by the
protocol host's dispatcher, written to Codex as `turn/start`, then bound to the provider turn Codex
names and ended by Codex's `turn/completed`. Several writers move the same row: the person's send,
the dispatcher, Codex's notifications, a Stop on one message, the session's Stop, a retry with the
same launch correlation id, and recovery after a Mend restart. This directory holds a TLA+ model of
all of them, and a model checker (tlx) checks every order of their steps within the bounds below.

The agent-facing instructions (when to run it, how to update it, which code each step stands for,
the commit it was last confirmed at) are the project skill
[`.agents/skills/turn-dispatch/SKILL.md`](../../../.agents/skills/turn-dispatch/SKILL.md).

## The promises

| Invariant              | In plain words                                                                                                                                    | The harm when it breaks                                              |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------- |
| `AtMostOnce`           | Codex takes a message's input at most once.                                                                                                       | The agent does the work twice: two commits, two pushes, two replies. |
| `StoppedNeverStarts`   | Once a Stop has found a message queued, the message is never written to Codex. Nothing is written once the session's Stop has closed the adapter. | The agent acts on a message the person stopped.                      |
| `CompletedOnlyIfTaken` | A message reads completed only if Codex took it. A rejected or lost message never reads completed.                                                | The person reads "completed" for words the agent never saw.          |
| `NeverStranded`        | A message sent while the conversation starts waits only until the process that comes up takes it, or until the session settles and ends it.       | The message sits on the server and never reaches the agent.          |

The code and its tests claim all of them: the dispatcher puts a turn back only when it is certain
nothing was written, and a retry never requeues a turn whose delivery is unconfirmed; a Stop cancels
a queued turn in one statement; and the tests "never completes a rejected message with another
turn's end seen during the send" and "fails a message Codex rejected while a turn of its own started
during the send" (`packages/sessions/test/protocol-host.test.ts`) pin the third.

## What the model found

All three broke on `main` at `163a84a967`. SLNT-1493 fixed two of them, `StoppedNeverStarts` and
`AtMostOnce`: their `code-*` rows hold, and a mutant row that puts each fix back is violated as the
code was. `CompletedOnlyIfTaken` is still pinned in `check.sh` as a row expected to be violated,
with a row where it holds once the schedule it needs is taken away, one with the fix its ticket
suggests, and a mutant row that shows the property can fail. Below, under it, is why it stays.

### `StoppedNeverStarts`: a Stop on a queued message could be lost (SLNT-1021, fixed)

Before SLNT-1493:

1. A message is queued.
2. The person stops it. `interruptTurn` reads the row: `queued`.
3. The dispatcher's `claimNextTurn` takes it: `running`.
4. Stop's `cancelOpenForTurn` runs `… WHERE status = 'queued'`, which matches nothing, and returns.
5. The dispatcher writes `turn/start`. The agent works on the stopped message, and nothing
   interrupts it.

The window was one database round trip, and it opened whenever the turn before ended just as the
person stopped the next. Now the Stop's first statement is the cancel (`cancelQueuedTurn`,
`… WHERE status = 'queued' RETURNING`), and only a cancel that matched nothing reads the row and
acts on what it is now. That is the read and the cancel as one step, so `code-stopped-never-starts`
holds; `mutant-stop-read-then-cancel` puts the read first again and is violated.

A Stop that finds the turn claimed but not yet bound no longer interrupts whatever Codex runs then
(nothing, or a turn of Codex's own). It leaves a mark on the dispatch (`stopOnceBound`), which
interrupts the turn once it is bound, or cancels it if it puts the turn back. The interrupt is
`SAct` run later, a schedule the model already explores.

### `CompletedOnlyIfTaken`: a message can take the end of a turn Codex started itself (SLNT-466)

Row `code-timeout-slnt-466` is the schedule SLNT-466 names. It allows no restart and no retry.

1. The dispatcher claims the message and writes `turn/start`. The adapter's `sendInFlight` is true.
2. Codex starts a turn of its own (a goal continuing, its queue, the mailbox). Because a send is
   out, the adapter publishes its `turn/started` as `turn.started`. The host binds it to the message
   (`bindOwnSend`, the provisional bind).
3. Codex never answers `turn/start` within 60 s. The send fails _uncertain_, and `dispatchOne` takes
   the provisional bind as proof the message was written (`finishSend(started)`).
4. Codex's own turn ends. `completeTurn` matches the message by that id, and the message reads
   completed though Codex never took it. The request may still be waiting in Codex's stdin.

The model also finds a wider window than the ticket states, through the same bind:

- Codex can start its own turn _just before_ the write. Its `turn/started` is read after it, while
  `sendInFlight` is true.
- After a Mend restart, a bound turn stays running and the replayed output ends it
  (`code-completed-only-if-taken`'s shortest trace).
- Until SLNT-1463, an adapter made by `rehydrate` reported every turn as `turn.started` (`ownTurn`
  needed `rehydrate === undefined`), so any turn Codex started on its own that was read while a
  dispatch was Writing bound to the message, even with no send in flight. Now only a turn Mend
  recorded before the restart replays as `turn.started`; one Codex starts since is its own, as
  before a restart (`recorded`, set by `Restart`).
- The other turn need not be Codex's own. An earlier message whose send timed out with nothing bound
  fails "unconfirmed", and the next message is sent. If Codex then takes the earlier message late,
  its `turn/started` binds to the next message, which reads completed with the earlier message's
  turn.

Row `code-no-other-turn-seen-in-send` takes away every such read (while a dispatch is Writing, no
`turn/started` is read except the one for its own message) and holds. Row `fix-sketch-slnt-466` is
the ticket's fix (only Codex's answer binds, and an uncertain send fails) and holds.

**Why it stays pinned (SLNT-1493).** The ticket's fix trades one wrong word for another. When Codex
took the message but its answer was lost (a 60 s timeout, output that ended), the message would read
"failed: unconfirmed" while Codex works on it, and that turn's items and end would land on no row.
Today's provisional bind is right in that case and wrong only when the turn that started was another
one. Telling the two apart needs Codex to say which `turn/start` a turn answers: an id sent with
`turn/start` and echoed on the turn's user message, as `turn/steer`'s `clientUserMessageId` is.
Whether Codex does that for `turn/start` has to be checked against Codex itself before the bind can
rely on it. Until then the violation needs a lost answer, a restart, or an earlier message taken
late, each rare in ordinary use.

### `AtMostOnce`: a retry after a restart could resend a message Codex took (SLNT-1022, fixed)

Before SLNT-1493:

1. A review follow-up queues its turn under `follow-up:<id>`. The dispatcher writes `turn/start`.
   Codex takes it.
2. Mend restarts before it reads Codex's answer. `rehydrate` fails the turn "unconfirmed", because
   it is running with no provider turn id. The follow-up's delivery lease runs out: "Retry with the
   same key."
3. The retry calls `submitTurn` with the same correlation id. It requeued a failed turn with no
   provider turn id, and the dispatcher sent the message to Codex again.

The unconfirmed turn's own words say Mend will not send it again. Now the correlation requeue leaves
a turn failed with `TURN_DELIVERY_UNCONFIRMED` as it is, and the model gives that failure its own
status, `unconfirmed`, which `Retry` does not requeue. `code-at-most-once` holds;
`mutant-retry-unconfirmed` requeues it as before and is violated. A person can still send the words
again as a new message. Without any retry (`code-at-most-once-no-retry`) the property held before
too: the dispatcher puts a turn back only when the send was certainly not written.

### The start (SLNT-1237)

A conversation's first message, and any sent while it starts, are kept on the server before any
process is hosted: a _waiting_ turn, queued for the session with no process. The process that comes
up takes them as it is hosted (`ATake`, before it dispatches). A send that read no hosted process
can store its turn just after that take, so it hands its own turn over (`WTake`). The session's Stop
ends what waits at its entry and again at its settle; a launch that fails ends it when the session
settles failed.

Rows `start-never-stranded` and `start-stopped-never-starts` check this with the conversation
starting unhosted (`Starts = TRUE`), with no restart and no retry. Both hold. `mutant-no-own-take`
(the send does not hand over) and `mutant-attach-no-take` (the process takes nothing) break
`NeverStranded`: each shows a message stranded on the server.

### The resume (SLNT-1666)

A message to a stopped conversation resumes it, and the request that sent it answers once the
resume's conversation launch is admitted, long before its workspace is up. The resumed session's row
stays settled until its agent runs, so the repo admits a resume's waiting turn on the settled row
(`readsResuming`), and only the engine's read of the launch's flag (`conversationStarting`) guards
it. Two ends keep what waits from being stranded once that flag is down: the launch's own end
(`RLaunchEnd`, launchProtocol's `endResume`), which ends the waiting turns when the row reads
settled (a failed launch, or a Stop that settled the session after its agent started), and the
send's second look at the flag after it admitted its turn (`WEnd`), for a turn admitted after that
end.

Rows `resume-never-stranded` and `resume-stopped-never-starts` check this (`Resumes = TRUE`), with
no restart and no retry. Both hold. `mutant-resume-no-own-end` (the send does not look again) and
`mutant-resume-no-fail-end` (the launch's end ends nothing) break `NeverStranded`. The first version
of `endResume` ran only for a failed launch; the model found that a message read before the agent
started and admitted after a Stop settled the session waited for good, so it runs however the launch
ends.

## Run it

```sh
docs/formal/turn-dispatch/check.sh                # every row, full bounds (two messages)
docs/formal/turn-dispatch/check.sh --quick        # one message: seconds; what pull requests run
docs/formal/turn-dispatch/check.sh <row>          # one row with the checker's whole output and trace
docs/formal/turn-dispatch/check.sh --engine tlc   # any of these with TLC, to cross-check by hand
docs/formal/turn-dispatch/check.sh <row> | python3 -I docs/formal/standby-discard/trace.py   # a trace, one step per line
```

`check.sh` works as the standby-discard one does, with the same checker, tlx, built by `../tlx.sh`
at its pinned commit, and the same TLC for a cross-check by hand: see
[`../standby-discard/README.md`](../standby-discard/README.md), "Run it" and "tlx and TLC". A run
exits 0 only when every row ends with the verdict and the distinct-state count `ROWS` pins. A row
expected to hold uses every core; `MEND_FORMAL_WORKERS` caps that on a shared machine.

### Last full run

tlx, 12 workers, 2026-12-03 (SLNT-1493): Stop's cancel is one statement, and a retry no longer
requeues an unconfirmed turn. Every row was as expected: the verdict and the distinct-state count on
every row, at both bounds. The full bounds took 8 seconds, the largest row being `code-at-most-once`
and `code-stopped-never-starts` (4,659,579 distinct states each). Every count fell, most by more
than ten times: the old model's largest state spaces came from the retry that requeued an
unconfirmed turn and from the Stop's state between its read and its cancel. Run with both put back
(`retry-unconfirmed` and `stop-read-then-cancel`) and `answer-binds-only`, the model reaches
58,102,298 states, against the 53,248,336 `fix-sketch-slnt-466` had before; the difference is
`unconfirmed` now being a status of its own.

Before that, tlx, 8 workers on a loaded machine, 2026-12-03 (SLNT-1478), at `dd42ed77f3`:
`completeTurn` ends only an open turn, so a completion read again (a restart's replay, a late end)
leaves an ended turn as it is. Every row was as expected: the verdict and the distinct-state count
on every row, at both bounds. The full bounds took 4 minutes under load, the largest row being
`fix-sketch-slnt-466` (53,248,336 distinct states, 77 s). An ended turn no longer turns into another
end, so every row but the shortest violations grew.

Before that, tlx at `8fa4b25ca2`, 4 workers, 2026-12-02 (SLNT-1463). Every row was as expected: the
verdict and the distinct-state count on every row, at both bounds. The full bounds took 107 seconds,
the largest row being `fix-sketch-slnt-466` (52,725,404 distinct states, 42 s); `--quick` took about
3 seconds. `recorded` (the turn ids a restart's replay knows) grew every row's count but the start
rows'.

Before that, 2026-11-21 (SLNT-1237), at `59d4fa0666`: about 100 seconds, `fix-sketch-slnt-466` at
41,244,564 states. The start's variables grew every row's count, the start rows included.

Before that, 2026-11-17 (SLNT-1081): 53 seconds, `fix-sketch-slnt-466` at 24,417,284 states. TLC on
CI's four cores (run [43887573641](https://github.com/sealant-sh/mend/actions/runs/43887573641),
`b192d2e2`, the same model) took about 6½ minutes for the full bounds, that row 145 s.

## The rows

| Row                               | Breaks or restricts                                                   | Expected                        |
| --------------------------------- | --------------------------------------------------------------------- | ------------------------------- |
| `code-at-most-once`               | the code                                                              | holds (SLNT-1022 fixed)         |
| `code-at-most-once-no-retry`      | no retry                                                              | holds                           |
| `mutant-retry-unconfirmed`        | a retry requeues an unconfirmed turn, as before the fix               | violated                        |
| `mutant-putback-uncertain`        | an uncertain send is put back instead of failed; no retry             | violated                        |
| `code-stopped-never-starts`       | the code                                                              | holds (SLNT-1021 fixed)         |
| `mutant-stop-read-then-cancel`    | Stop reads the row, then cancels, as before the fix                   | violated                        |
| `mutant-write-after-close`        | `sendTurn` writes after `close()`                                     | violated                        |
| `code-completed-only-if-taken`    | the code                                                              | violated (SLNT-466)             |
| `code-timeout-slnt-466`           | no restart, no retry: the ticket's schedule                           | violated (SLNT-466)             |
| `code-no-other-turn-seen-in-send` | no other turn's `turn/started` read while Writing                     | holds                           |
| `fix-sketch-slnt-466`             | only Codex's answer binds; an uncertain send fails                    | holds                           |
| `mutant-end-to-claim`             | an end that matches no row is applied to the claim                    | violated, under the restriction |
| `start-never-stranded`            | starts unhosted; no restart, no retry (`NeverStranded`, `AtMostOnce`) | holds                           |
| `start-stopped-never-starts`      | starts unhosted; no restart, no retry                                 | holds                           |
| `mutant-no-own-take`              | a waiting send never hands its turn over                              | violated `NeverStranded`        |
| `mutant-attach-no-take`           | the hosted process takes no waiting turn                              | violated `NeverStranded`        |
| `resume-never-stranded`           | a resume; no restart, no retry (`NeverStranded`, `AtMostOnce`)        | holds                           |
| `resume-stopped-never-starts`     | a resume; no restart, no retry                                        | holds                           |
| `mutant-resume-no-own-end`        | a resume's send never looks at the flag again                         | violated `NeverStranded`        |
| `mutant-resume-no-fail-end`       | a resume's end ends no waiting turn                                   | violated `NeverStranded`        |

When a finding is fixed, its `code-*` row should start to hold. Change its expected outcome and
count in `ROWS` in the same pull request as the fix, and add a mutant row that puts the fix back.

## What the model is

**Steps.** One action is one SQL statement, one write to Codex's stdin, or one message Codex prints,
as the code awaits them. Every repo statement the dispatcher uses is one transaction under the
process's advisory lock, so it is one step. The comments in `TurnDispatch.tla` name the code for
each action, and the skill's coverage record maps them.

**Actors:**

- the person's send, to a hosted process or, while the conversation starts, as a waiting turn;
- the launch: its process is hosted and takes what waits, or the launch fails first; a resume's flag
  goes down as it ends, and its end follows;
- the dispatcher, which runs `dispatchOne` under the process's dispatch permit, so one at a time;
- the host reading Codex's output in order;
- Codex: it takes, refuses or never answers a `turn/start`, starts turns of its own, and ends turns
  by itself or on `turn/interrupt`;
- a Stop on one message;
- the session's Stop;
- a retry with the same correlation id;
- a Mend restart with Codex's pipe surviving.

**Bounds.** Full: two messages (`Turns = {t1, t2}`) and one turn of Codex's own. Each behaviour has
at most one message's Stop, one retry, one restart and one session Stop. Every order of the steps is
explored, with symmetry over the messages. `--quick` uses one message.

**Assumptions**, each either matching the code or only adding behaviours:

- Codex takes a `turn/start` only while it runs no turn. It can refuse one or leave it unanswered at
  any time. The 60 s timeout can fire at any moment while the answer is out, and an answer that
  arrives after it is dropped.
- A Mend restart forgets the dispatch, its held ends and any Stop in flight. `rehydrate` fails
  running turns with no provider turn id before anything is dispatched. Dispatch waits until the
  output Codex printed before the restart has been read (`entry.gate`). The new adapter knows
  Codex's current turn from the replay. The gate takes the replay as read once the adapter has
  handled every record below the journal's end, when the platform says where that is, or else once
  it has waited 300 ms for a record (`REPLAY_QUIET`). The model assumes the platform sends the
  recorded output back to back, with no pause that long inside it. Until SLNT-1469 the gate waited
  for the run's telemetry sequence, which an idle session's replay never reaches.
- The claim takes any queued message. The code takes the lowest ordinal; ordering is not part of any
  property here.

**Left out:**

- the rows of turns Codex opens by itself (`openHarnessTurn`, parking); the model keeps only their
  effect on Codex being busy;
- shared steering's hand-over (`stopping`, `failWaiting`);
- the history-rollback fence;
- Claude;
- several processes per session, and the relaunch requeue to a new process (the start's one process
  is in);
- a launch that attaches after the Stop found nothing to detach: the model assumes the launch read
  the Stop before its agent started (`refuseIfStoppedDuringLaunch`); one that did not is stopped
  again as it ends;
- a defect mid-dispatch (`leaveNothingStuck`);
- a dispatch that puts back a turn a Stop marked (`stopOnceBound`) cancels it: the Stop's cancel
  again, outside the bound of one Stop per behaviour. It only ends a turn nothing was written for;
- the budget-refusal retry, which comes before anything is written.

`engine.ts` holds the session Stop's order (`detach`, then `cancelOpenForProcess`) and the callers
of the correlation requeue. It is not in `COVERAGE`, because nearly every pull request changes it;
the skill names the functions to recheck.

## Files

| File                 | What it is                                                        |
| -------------------- | ----------------------------------------------------------------- |
| `TurnDispatch.tla`   | The model: state, one action per code step, the three properties. |
| `MCTurnDispatch.tla` | The model plus the restrictions the diagnostic rows use.          |
| `check.sh`           | The runner, and the rows with their expected outcomes and counts. |
| `COVERAGE`           | The covered code and the sync commit `verify formal` guards.      |
