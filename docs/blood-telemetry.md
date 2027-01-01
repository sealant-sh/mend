# What an operator can see (Phase 4.1d)

Status: the first of two PRs, 30 December 2026. Ticket SLNT-1792. This one builds `pkg/telemetry`,
`telemetry.export`, and moves `mend-guest`, `mend-egress`, `mend-runner` and `mend-capture` to
`std.Log`. The second moves the server and the node, carries one trace from the CLI to the guest,
and adds their metrics, `/metrics`, `/healthz` and `/readyz` (see the end).

## For an operator

### What every program writes

Every program writes one record a line to its standard error. On a terminal a line is text:

```
2026-12-30T19:22:40.259Z INFO  guest.daemon: serving on /run/mend/g.sock as pid 3288038 service=mend-guest version=0.1.0-blood
```

Anywhere else (a file, a journal, a pipe) it is one JSON object a line:

```json
{"ts":"2026-12-30T19:22:40.259117679Z","level":"info","kind":"event","target":"guest.daemon","msg":"serving on /run/mend/g.sock as pid 3288038","fields":{"service":"mend-guest","version":"0.1.0-blood"}}
```

| Variable | What it does | Unset |
| :--- | :--- | :--- |
| `MEND_LOG_FORMAT` | `text` or `json` | text on a terminal, JSON lines otherwise |
| `BLOOD_LOG` | which records are kept: a least level, then `target=level` rules, longest prefix first: `info`, `warn,egress.conn=info`, `debug,guest.saver=trace` | `info` |

Each record has `ts`, `level`, `target` (what part of which program: `egress.conn`, `guest.saver`,
`runner.monitor`), `msg`, and `fields`. Every record carries `service` and `version`. Records about
one thing carry its id under one key in every program: `org_id`, `project_id`, `session_id`,
`turn_id`, `node_id`, `workspace_id`, `capture_id`, `request_id`. An error carries `error.kind` and
`error.place`, and its own words in `msg`.

The levels mean:

- `error`: something failed that someone should look at. These go to Sentry when it is set.
- `warn`: something went wrong and was handled, or will be: a retry, a refused peer, a fallback, a
  loop that was held up.
- `info`: what an operator reads to know what happened: started, listening, stopped, a policy
  loaded, a connection's end. A few for each request or turn.
- `debug` and `trace`: for following one request; off unless `BLOOD_LOG` asks.

What a person reads from a command (`mend-guest probe`, `mend-capture snap`, usage) is not a record:
it stays on standard output or standard error as the command prints it.

A loop that something holds up says so, at most once a second: the proxy when its 100 ms tick is
250 ms late or more (`egress.loop`), the guest when one turn of its loop takes 250 ms or more
(`guest.loop`), each with `duration_ms`.

### Sending it elsewhere

Nothing leaves the machine unless you name where. Two destinations, each off until its variable is
set:

| Variable | What it does |
| :--- | :--- |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | An OpenTelemetry collector's base URL, `https://otel.example:4318`. Logs go to `/v1/logs`, spans to `/v1/traces`, metrics to `/v1/metrics`, as OTLP/HTTP protobuf. |
| `OTEL_EXPORTER_OTLP_HEADERS` | `key=value,...` sent with each request (`authorization=Bearer%20...`) |
| `OTEL_EXPORTER_OTLP_CERTIFICATE` | A PEM file of the CAs the collector's certificate must chain to, in place of the machine's roots |
| `OTEL_EXPORTER_OTLP_TIMEOUT` | Milliseconds one request may take, 1 to 60000; 10000 when unset |
| `SENTRY_DSN` | Errors to Sentry, as Sentry envelopes |
| `SENTRY_ENVIRONMENT`, `SENTRY_RELEASE` | The event's environment, and its release (the program's version when unset) |
| `MEND_SENTRY_CA_FILE` | A PEM file of the CAs a Sentry of your own is signed by |

Plain `http://` is spoken only to this machine or a private network; anything else is HTTPS,
checked against the roots or the CA named, through OpenSSL (`pkg/ossl`). Blood's own TLS is not used.

In this PR, only a program that provides `telemetry.export` exports; the server and the node do
from PR 2. The guest never exports: it has no network but its proxy, and the node reads its log.

### What leaves the machine

Only what is on one list, `allowed()` in `pkg/telemetry/src/allow.blood`, and only when it looks
like its class:

| Class | Keys | What it must be |
| :--- | :--- | :--- |
| id | `org_id`, `project_id`, `session_id`, `turn_id`, `node_id`, `workspace_id`, `capture_id`, `request_id`, `job_id` | a UUID, or 16 lowercase hex digits; or a number |
| code | `service`, `error.kind`, `error.place`, `outcome`, `decision`, `reason`, `ingress`, `runtime`, `state`, `signal` | one of the program's own words, on the `Vocabulary` it declares in its source |
| number | `exit_code`, `status`, `duration_ms`, `bytes`, `up_bytes`, `down_bytes`, `count`, `attempt`, `port`, `revision`, `closed`, `pid`, `errno` | a number or a flag |
| version | `version` | `0.1.0`, perhaps with a lowercase `-` or `+` suffix |

Besides those fields: each record's level, time, trace and span ids, its target and each span's name
(both codes, or `log` and `span` in their place), and a span's start, end and status. A record's
message never leaves. Nor does any other field: a host, an address, a path, a name, an error's
words.

So code, prompts, replies, file and repository and branch names, people's names and secrets stay
here. None is a UUID, 16 hex digits, a number or a version. A code is not told apart from a name by
how it looks (`fix-login` is both), so a code leaves only if the program wrote it in its own list.
32 random bytes in hex is what a key or a token looks like, so a 64-hex digest does not leave as an
id; a capture's id is sent as its first 16 digits.

To Sentry goes, for each error: its kind as the exception's type and value, its place as the
module, a fingerprint of service, kind and place, its trace and span ids, and its allowed fields.
Its words do not.

Each program also exports its own counts, every 10 seconds:

| Metric | What it counts, since the program started |
| :--- | :--- |
| `mend.telemetry.queued{signal}` | records (`logs`, `spans`, `errors`) taken into the export queue |
| `mend.telemetry.dropped{signal}` | records dropped because the queue was full |
| `mend.telemetry.sent{signal}` | records a collector or Sentry took (a 2xx answer to the request that held them) |
| `mend.telemetry.failed{signal}` | records whose request failed, or that were not sent while their destination was backed off |

`telemetry.export.prometheus_counts` gives the same as Prometheus text (`mend_telemetry_*_total`),
which the server's `/metrics` shows too: counts a dead collector never receives are still read
there.

What the export lost is also said, where a program says everything else: while records are dropped
or fail, a Warn record of target `telemetry.export` says how many (dropped because the queue was
full, not taken by the collector or Sentry, the last failed request's code, and the total since the
program started), at most once every 10 seconds (`telemetry.export.Losses`). The worker never logs,
so the program says it on a beat of its own: the server's `run_export_beat`, which also reads the
counts for `/metrics` each second, and the node's tend loop. That record stays on the machine:
`Export` never queues one of target `telemetry.export`, which with the collector dead would be lost
too and said again, every 10 seconds for as long as it is dead. An idle program says it once, and
again only when something else is lost.

### When a collector or Sentry is down

No request, turn or save waits for either. Records go into one queue of 2,048; a full queue drops
the newest and counts them. One thread of its own sends: a batch when 256 are waiting or the oldest
is a second old. A request that fails backs its destination off for a second, doubling to thirty,
and what would have gone meanwhile is counted as failed. Nothing is sent twice. At exit the program
spends at most 2 seconds, and one request's timeout, sending what is left.

Measured: 2,000 turns, each a span and 20 records (one an error), on this machine, with the
collector and Sentry each in one state, the queue 512 and the timeout 2 s
(`pkg/telemetry/export/src/standin_tests.blood`):

| State | p50 µs | p99 µs | max µs | RSS grew KiB | queued | dropped | sent | failed |
| :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| export off | 21 | 37 | 54 | 16 | 0 | 0 | 0 | 0 |
| answering | 25 | 44 | 67 | 2,156 | 15,400 | 28,600 | 15,400 | 0 |
| dead (refused connect) | 30 | 60 | 107 | 2,064 | 42,650 | 1,350 | 0 | 42,650 |
| refusing (503) | 32 | 68 | 99 | 4 | 37,070 | 6,930 | 0 | 37,070 |
| slow (1 s) | 24 | 47 | 117 | 0 | 792 | 43,208 | 792 | 0 |
| never answering | 24 | 40 | 59 | 0 | 792 | 43,208 | 0 | 792 |
| frozen (SIGSTOP) | 24 | 45 | 137 | 0 | 792 | 43,208 | 0 | 792 |

The counts are records, over the whole run of 44,000 (20 logs, one span and one error each turn).
The turns come far faster than a program makes them, so even an answering collector sees the queue
fill: what it shows is that a full queue costs a turn nothing. A turn's latency does not change with
the state of either destination; memory grows by at most the queue.

The same on the real server and node (`apps/mend-server/src/collector_e2e_tests.blood`, the `db`
suite, in CI since it stops and kills its stand-ins): each exports to a stand-in collector of its own
with every bound its default (queue 2,048, timeout 10 s), and one session runs four turns with both
collectors well, then four with them slow, refusing, never answering, frozen and dead. It fails when
a round's slowest turn is more than twice the well round's slowest and 3 s, when either program's
memory grows by 64 MiB, when `/metrics` counts nothing lost, or when either program does not say
what it lost. It prints each round's turn times and both programs' memory.

### What a session's start costs, step by step

A new workspace's start is a span of its own, `start` (target `node.start`), under the trace of the
turn it is made for. Its steps are spans under it, each as it ran. The steps can overlap or be
skipped, so `start`'s own duration is the start's, never the steps added up:

| Span | What it covers |
| :--- | :--- |
| `start.image` | the image made ready: a `docker pull`, or a microVM's rootfs built, when it is not on the machine; otherwise a look |
| `start.runtime` | the container or the microVM launched, with its proxy and, for a microVM, its runner |
| `start.guest` | the guest answering its node |
| `start.clone` | the repository cloned and the guest told what to save. `outcome` `skipped` when the workspace holds the code already |
| `start.restore` | the session's saves restored instead: `state` `server` from the store, `local` from another workspace on the node |

A step that fails ends its span in error. Each span says `runtime` (`docker` or `vm`) and
`session_id`, never a name, a URL or a path.

A Blood span ends in the function that began it. The agent's start runs on, past `start`, so it is
said by records with `duration_ms`. Each is `state`-coded:
- `start.agent`: the agent's process started, to its ready;
- `start.ready`: a new workspace asked for, to its agent ready, the whole start;
- `turn.first_word`: a prompt given to the agent, to its first word. With a replay agent this
  leaves out a real agent's own start and the model's answer;
- `turn.queued` (the server, `server.engine`): a turn queued, to the node told, on the database's
  clock. This is the server's part: the waits for a login, a machine or Git consent are in it.

The trace e2e (`trace_e2e_tests.blood`) checks that each span reaches the node's collector under
the client's trace, and that each record is said.

### What a crash leaves

| How it ended | What the program writes | Who sees it |
| :--- | :--- | :--- |
| a trap (exit 101) | `blood trap: <kind> in <function> at <file>:<line>` and a backtrace of addresses. Numbers may be in it (an index and a length), never a string's value. | its parent: the egress's keeper writes `exit 101` to `egress.exit`; the runner writes how its monitor ended; the node reads both. A trap skips `defer`, so the program cannot report it itself. |
| a signal | nothing | its parent, as `signal N` |
| out of memory | nothing: the kernel's OOM killer sends SIGKILL, so it is `signal 9` (137 from a shell) | its parent; telling it from another SIGKILL needs the cgroup's `memory.events`, PR 2's node |

`telemetry.ending_of(status, signal, stderr_tail)` reads which it was, and `trap_of` the trap's
kind and function from that line (`pkg/telemetry/src/exit.blood`, tested on a real program's
output). PR 2's node reports each to Sentry as an error of kind `exit.trap`, `exit.signal` or
`exit.failed`.

The proxy is the one program that stops when it cannot write its log: its standard error is a pipe
to its keeper, so a dropped line means the keeper is gone, and it exits 3 for the node to start a
proxy whose log is kept. Before this PR SIGPIPE ended it the same way; `log.Stderr` drops a line
instead, which the node's test of killing the keeper caught.

### The log's own disk

The programs only write to standard error; whoever holds it bounds it. The egress's keeper keeps
1 MiB and one older file; a microVM's console is kept the same way (`CONSOLE_MAX`). A write that
fails (a full disk, a closed pipe) is dropped and counted by `log.Stderr` (`Stderr.dropped()`), and
the program goes on. Not bounded yet, for PR 2: the runner's own `runner.log`, and a Docker
workspace's guest log, which is Docker's.

## How it is made

### `pkg/telemetry`

Pure but for `log`'s sinks: the guest uses it alone, and grew 90,112 bytes (2,356,872 to 2,446,984,
static musl), its `--version` p50 0.12 to 0.16 ms and `serve` to listening p50 0.31 ms both, over
200 and 30 runs.

- `Setup.from_env(service, version)`: `MEND_LOG_FORMAT`, `BLOOD_LOG`. A `main` provides
  `std.Log.Null, log.Stderr(t.stderr()), log.With(t.fields()), log.Filter.By(t.filter())`: the last
  layer meets a record first, so the filter drops before anything formats.
- `fields.blood`: the keys.
- `allow.blood`: `allowed()`, `Vocabulary`, `admit`, `admit_all`, `admit_version`, and the shapes
  `is_id`, `is_code`, `is_version`. Nothing else decides what leaves.
- `exit.blood`: `Ending`, `ending_of`, `trap_of`, `trap_kinds`.

### `telemetry.export`

- `Config.from_env`, `Otlp`, `Sentry` (`config.blood`). A DSN's key and the collector's header values
  are `std.Redacted`; no error's words hold them.
- `Queue` (`queue.blood`): a `std.sync.Channel` of `capacity`, `try_send` only, with counts. A record
  is admitted before it is queued, so the queue never holds what may not leave. A queue of a
  program that exports nothing takes nothing and counts nothing.
- `Export` (`layer.blood`): a `std.Log` layer, passing everything on unchanged, with its own
  `log.SpanTracker` (1,024 active spans; past that a span is passed on but not exported).
- `encode.blood`: OTLP by `otel`'s encoders (`encode_export_logs_request`, `encode_spans_proto`,
  `encode_export_metrics_request`), the envelope by hand.
- `worker.blood`: `run` and `with_worker`; requests by `objstore.fetch` over `pkg/ossl`, each bounded
  by its timeout; back-off by `schedule.exponential(1 s).capped(30 s)`. `run` has no `std.Log` in
  its `needs`, so the worker cannot log, and so cannot feed its own queue: the compiler keeps it so.

Why not `otel.http`: it can be given a transport, since it asks only for an `http.Client` service
and one could be provided over `pkg/ossl`. But its queue carries logs and spans only, so Sentry
would need a second queue, and the brief asks for one; its `LogSink` copies every field, so the
allowlist would have to sit in a layer of its own in front of it; and it brings `http` and its TLS
into every program that links it. The encoders are what is worth taking, and they are `otel`'s.

Why Sentry's envelopes and not its OTLP ingest: OTLP logs arrive in Sentry as logs, not as issues,
so errors would not be grouped, counted or alerted on. An envelope's event has an exception (kind),
a module (place) and a fingerprint, which Sentry groups by. Traces and logs go to the collector,
which may forward them to Sentry's OTLP endpoint if the operator wants them there too.

Sampling: in this PR every span at or above the least level is exported. PR 2 samples traces at the
server, parent-based, so a trace is kept or dropped whole.

### Tests

- `pkg/telemetry/src/allow_tests.blood`: every class, made-up secrets of every kind (API keys,
  GitHub and AWS tokens, a Postgres URL, a DSN, a signed URL, Mend's own key and node token formats,
  JWTs, PEM, 64 and 32 hex) refused under every allowed key; code-shaped names refused unless on
  the vocabulary. It failed first on `mend_ak_...` and `AKIA...`, and then, with the planted
  repository name `planted-private-repo`, on shape-only codes: what made codes a vocabulary.
- `export_tests.blood`: what is queued and every encoding of it holds none of fourteen planted
  values put in the message, the target, a span's name, every field; a flood of 200,000 records
  keeps the queue at its capacity and counts 199,936 dropped, and that count is in the exported
  metrics; spans keep their trace, parent, and a remote parent.
- `standin_tests.blood`, tagged `telemetry`, CI's `telemetry` job:
  - logs, spans, metrics and errors over TLS to a collector and a Sentry of `testdata/standin.py`;
    nothing planted in any body; each trace export decoded; each envelope read by
    `testdata/check_envelope.py` (three lines, its length, its id, its exception);
  - the table above, with a planted blocking put (`send` in place of `try_send`) seen to fail it:
    turns waited on the frozen collector until the test's limit;
  - the OpenTelemetry Collector 0.155.0 (contrib, file exporter, TLS) takes every signal with no
    request refused, and the last `mend.telemetry.dropped` it holds is the exporter's own count of
    a flood;
  - a failing export makes no new export and logs nothing, seen to fail with a planted worker that
    logs;
  - `promtool check metrics` reads `prometheus_counts`.
- `exit_tests.blood`: a real trap's lines, read into its kind and function.
- The egress, guest, capture and runner suites, and the node's Docker network suite, unchanged but
  for three tests that read the egress's per-connection line, now in JSON, and two new ones: a
  proxy frozen for a second says its tick was late and by how much (it fails on the proxy before
  this PR), and a guest whose standard error is `/dev/full` serves and saves as before (it passes
  before this PR too: it guards that a lost log never stops the guest).

Not covered by this PR: Sentry's own Relay reading the envelopes (`check_envelope.py` is ours); a
real OOM kill; the guest's late-loop record (a turn of 250 ms or more), which no test makes happen;
the runner's `runner.log` and a Docker guest's log, which nothing bounds yet.

## PR 2, in three

### 2a: the server

Done in `blood-p4-telemetry-2`:

- `mend-server` writes records, with each line's words as they were, so what a person or a test
  looked for is still there: in the `msg` of a JSON line, or after the target on a terminal. What a
  person runs (`create-person`, `create-node`, `forget-node`, `store`, `set-password`) still prints
  text for them. Targets: `server`, `server.engine`, `server.request`, `server.captures`,
  `server.checkpoints`, `server.landing`, `server.refresher`, `server.remover`, `server.retention`,
  `server.feeder`. A record names its session, turn, node, worktree, project, landing or login by
  id where its line does; names, paths and git's words stay in the message.
- Spans: `request` (each API request on a worker, with its `route` and `request_id`) and `save` (a
  capture's registration), both at Debug, so they are exported but kept off standard error unless
  `BLOOD_LOG` asks; `landing` (one step of a landing) and `refresh` (one login's refresh) at Info.
  `Export` sits last in `provide`, closest to the body, so it sees a Debug span the filter drops. A
  turn's sending and settling are records with its ids; its span across the server, the node and
  the guest comes with 2b's trace. The remover runs every second and has no span: its record says
  when it issued a removal.
- Why a session waits: each time the engine marks one waiting, a record says so, with its
  `session_id`, the words the person sees, and a `reason`: `node_silent`, `node_drained`,
  `no_machine`, `removal_holds`, or what `ensure_login` says where it makes its words:
  `no_logins_kept` (the server keeps none), `node_drained`, `no_login` (the person has none for the
  agent) or `login_refused`.
- Why a machine dropped off: `node … connected` and `node … disconnected: <why>`, each with its
  `node_id`.
- `telemetry.export` in the server's `main`, off until `OTEL_EXPORTER_OTLP_ENDPOINT` or
  `SENTRY_DSN`, its vocabulary the server's `words()` and every route's code. A wrong DSN or
  endpoint stops the server at its start, saying which variable.
- Sampling, `MEND_TRACE_SAMPLE` (0 to 1, default 1): a span is kept when its context says sampled
  and its trace's id falls in the share (`otel.SampleRule.ratio`). Every program with the same
  share keeps the same traces, so a trace is kept or dropped whole. `mend.telemetry` counts the
  spans not kept.
- `Options.database_url` is a `std.Redacted<str>`: `Show` prints `<redacted>`.
- `run_front` logs its failure's kind and place.
- The exporter, from the review of PR 1: a 429 or 503's `Retry-After` (seconds, at most 300) holds
  its destination back that long; an error of one kind and place is sent once in a minute
  (`repeat_window_ms`), then once more with `count`, how many followed; a request on a kept
  connection that broke as it was used is sent once more on a new one.

### 2b-1: the node, endings and the logs' disk

Done in `blood-p4-telemetry-3`:

- `mend-node serve` writes records with each line's words, targets `node`, `node.slot`,
  `node.drive`, `node.ship`, `node.restore`, `node.remove`, `node.export`, `node.network`, and
  the session's id where its line names one; what a person runs (`run`, `exec`, `attach`, `rm`,
  `stop`, `save`, `pair`) still prints text. Spans: `ship` (one capture shipped, at Debug),
  `restore` and `removal`.
- It exports, off until `OTEL_EXPORTER_OTLP_ENDPOINT` or `SENTRY_DSN`, with its vocabulary
  (`words.blood`, checked against its sources, and `ending_words`). Each of `serve`'s tasks
  provides `telemetry.export.Export` around what it runs, over the one queue `main` made, and the
  slots and the tender run in `serve_slots`: with the layer provided once around `cmd_serve`, Blood
  0.0.28's lowering refuses `cmd_serve` ("BIR ownership rule UseUninit: reading from an
  uninitialized or already-moved slot", at its forks) though `blood check` accepts it, while the
  same layer builds around the server's forks. Each task has its own span tracker, so a span that
  crosses tasks passes its context. CI's `checks` builds every program for that reason.
- How a proxy ended, said by `egress.node` when it starts the next one, from the keeper's
  `egress.exit`, the last `blood trap:` line of its log and the cgroup's `memory.events`:
  `exit.trap` (with the trap's kind as `reason`), `exit.oom` (SIGKILL while `oom_kill` rose since
  it started), `exit.signal` (with the signal's name), `exit.failed` or `exit.ok`. `oom_kill` is
  counted for the node's whole cgroup, so a proxy SIGKILLed by someone while another process there
  was killed for memory reads as `exit.oom` too: a best guess, not proof. A proxy the node stopped
  itself (`egress.node.stop`, before its signal, writes `egress.stopped`) is said at Info, as no
  ending.
- The proxy stops in the turn of its loop whose write to its keeper failed, not at its next tick:
  in the Docker test that kills the keeper, 0 of 50 requests failed (5 before; 0 when SIGPIPE
  ended it).
- `runner.log` becomes `runner.log.1` past 1 MiB before a runner opens it again; a Docker
  workspace's log, which Docker keeps, is at most 1 MiB and one older file
  (`--log-driver local`).
- `mend server logs` shows records as text (`HH:MM:SS LEVEL target: message (error.kind)`, a span's
  end with how long it took), passes through what is not a record, and takes `--json` for the lines
  as they are. The tail a failed `mend server start` prints is rendered the same way.

### 2b-2: the trace, and how each program ended

- One trace from a person's command to the agent (`pkg/telemetry/src/trace.blood`, the API's
  "Traces" in `docs/blood-api.md`):
  - `mend` makes one trace for each command and sends it as `traceparent` on every request;
    `mend --verbose <command>` says its id first.
  - The server reads a `traceparent` only from a signed-in person's request (`signed_in`, which
    touches no sign-in), and takes only its two ids: its flags and `tracestate` never count. The
    request span is the client span's child.
  - Whether the trace is kept is the server's to say, by `MEND_TRACE_SAMPLE` on the trace's id
    (`telemetry.export.Sampler`). The turn the request queues keeps the request span's
    `traceparent`, with that answer in its flags, in `turns.trace` (migration 15, provisional:
    `store.TRACE_MIGRATION` is its one place).
  - The engine's records of the turn sent and settled carry it; nodeproto 10's `Run` carries it to
    the node, which keeps it in the turn's record (`TurnRec.trace`), opens its `turn.give` span
    under it as it gives the turn to the agent (the giving, not the whole turn), and hands it to the
    guest with the turn's ask (guestproto 6's `Take`), whose record of the take, or of its refusal,
    carries it.
  - A workspace made for a turn passes it to the runner and the proxy it starts as `TRACEPARENT`
    (`runtime.Spec.trace`, `vmm.Machine.trace`), whose start records carry it.
  - A request that brings no trace (the console sends none) and whose span the server did not
    keep gets a trace of the server's own (`telemetry.new_context`), so every turn has one.
  - A node keeps or drops by the flags the server set: leave `MEND_TRACE_SAMPLE` unset on nodes,
    so their own ratio (1) never drops what the server kept.
  - The test: a server and a node each export to a stand-in collector; a prompt sent with a
    person's key and a `traceparent` that says "not sampled" puts the server's request span
    (parented on the client's span) and the node's turn span in their collectors under the
    client's trace id, and a request without a key with another trace leaves nothing of it
    (`apps/mend-server/src/trace_e2e_tests.blood`, in the `db` suite).
- How each program ended, said by the one that starts it again, as a proxy's is
  (`egress.node.say_ended`): an error with `error.kind` `exit.trap` (and the trap's kind),
  `exit.oom`, `exit.signal` or `exit.failed`, and Info for a clean exit or a stop the node made
  itself, which leaves a mark before its signal and takes it back when the stop fails:
  - A Docker workspace's guest (`node.guest`), from Docker's exit code, its `OOMKilled` and the
    last lines it wrote, when its container starts again (`mark`: `guest.stopped`).
  - A microVM's monitor and its runner (`node.runner`), from what the runner wrote to `exit` and the
    end of `runner.log`, and a guest's trap from its console since the run began, when it boots
    again (`monitor.stopped`).
  - A microVM whose CPU the host refused at its first run, before its guest came up (`FailEntry`
    on the console, which nested virtualization gives now and then), is booted again, twice at
    most (`runtime.vm.boot_again`): nothing ran in the guest, so nothing is lost. Each try is a
    Warn under `node.runner` with `error.kind` `boot.cpu_refused`; any other early end fails the
    launch, as before.
  - The server and the node (`mend server`'s keeper): its log says `mend-node ended with signal 9
    (out of memory) [exit.oom]`, and `mend server status` the last of it, by the same rule, with the
    `oom_kill` count of its own cgroup.
- A database with no free connections is said as such, with what to do, by `set-password` and a
  starting server, both where Postgres refuses a client and where the pool can get none.

### 2c: what to scrape

`mend-server --metrics-port PORT` opens a listener of its own on 127.0.0.1 only (0 for any free
port, which the log says: `/metrics, /healthz and /readyz answer on 127.0.0.1:N`). Nothing there
asks who is asking, so it takes only this machine's connections: a scraper beside the server, or
one that reaches it over a tunnel. It is off unless asked for, and it is not the API: the API's
port has no `/metrics`, and no kind of key opens it (`apps/mend-server/src/metrics.blood`).

- `/healthz`: 200 `ok` while the process answers.
- `/readyz`: 200 `ready` when a `SELECT 1` answers and this server holds the engine lease and
  has recovered its turns; else 503 and why. Today's `/health` on the API's port stays as it was.
- `/metrics`, in Prometheus text, every name under `mend_server_`. Its labels are a route's code,
  a status's class and an outcome's word, never an id or a name:

  | Metric | What |
  | :--- | :--- |
  | `requests_total{route,status}` | API requests answered, by route and status class (`2xx`, `4xx`, `5xx`; `aborted` for one that answered nothing) |
  | `request_duration_seconds{route}` | a histogram of how long API requests took, buckets from 10 ms to 60 s |
  | `turns_settled_total{outcome}` | turns a machine settled: `completed`, `failed`, `interrupted`, counted as each settles (a turn stopped before it reached a machine is not) |
  | `turns_queued`, `oldest_queued_seconds` | turns waiting to be sent, and how long the oldest has waited |
  | `sessions_not_saved`, `oldest_not_saved_seconds` | sessions whose last save failed (`save_state = 'not_saved'`, what the inbox shows as at risk), and how long the oldest has been so, from its first failure however often its node says so again (its `save.settled` event); an idle session with its work captured is not one |
  | `db_connections_in_use`, `_idle`, `_max` | the database pool |
  | `lease_held` | 1 when this server holds the engine lease and has recovered its turns |
  | `event_streams` | event streams open |
  | `terminals`, `terminal_viewers` | terminals open, a ticket not yet used counted (at most 64), and those a viewer is connected to now (docs/blood-terminals.md) |
  | `api_workers_busy`, `api_workers_max` | API requests a worker is answering now, and the workers (`API_WORKERS`): at the most, a request waits |
  | `slots_held{kind}`, `slots_max{kind}` | slots of slow work held, and how many there are: `verify_bulk`, `verify_small`, `derive`, `diff`, `hash`, `forge`, `push`, `store` (the store's slow calls on API workers) and `recover` (those of them that are recovers' walks). At the most, more of that work waits or is refused. A new kind is a row in `Hub.slots_held` and one in `slot_bounds()` |
  | `nodes_connected` | machines whose channel is open and said hello |
  | `login_refreshes_total{outcome}` | logins' refreshes: `refreshed`, `failed`, `refused` (the login is marked refused) |
  | `retention_last_look_seconds`, `retention_dropped_total` | seconds since retention last looked (-1 before it has), and the captures it dropped |

  And the export's own counts, under `mend_telemetry_`: `queued_total`, `dropped_total`,
  `sent_total` and `failed_total`, each by `signal` (`logs`, `spans`, `errors`), all 0 when nothing
  is exported.

  Counts kept in memory (`Hub.tallies`: requests and their durations, settled turns, refreshes,
  retention, the lease, busy workers) start again with the server, as Prometheus expects of a
  counter; the gauges read from the database at each scrape (`store.metric_facts`: the queue,
  sessions not saved) do not.

### `blood-lint.json`

0.0.26 reads four keys: `allow` (rules turned off), `affine` (types kept move-only on purpose),
`lexicon` and `cache_keys`. The file turns nothing off, so every rule `blood lint` has is on.
`lexicon: true` asks for names in the standard vocabulary; it is left off here because it would
rename things in files other threads have open. Turned on today it adds 12 advice findings, all
`banned_knob_name` but one: the four in the proxy and the guest (`Proxy.cfg`, `opts`) are renamed
in this PR; these eight are PR 2's:

| File | What |
| :--- | :--- |
| `apps/mend-node/src/export.blood:46` | parameter `cfg` of `node.export_stale` |
| `apps/mend-node/src/ledger.blood:23` | `node.NodeLedger` repeats its namespace (`lex_stutter_type`) |
| `apps/mend-node/src/restore.blood:249` | parameter `cfg` of `node.restore_from_server` |
| `apps/mend-node/src/slot.blood:471` | parameter `cfg` of `node.run_slot` |
| `apps/mend-server/src/landing.blood:26` | struct `mend.server.LandCfg` |
| `apps/mend-server/src/landing.blood:118` | parameter `cfg` of `mend.server.step_landing` |
| `apps/mend-server/src/landing.blood:279` | parameter `cfg` of `mend.server.lander_once` |
| `apps/mend-server/src/landing.blood:283` | parameter `cfg` of `mend.server.run_lander` |

Every finding of `blood lint` in 0.0.26 is advice, so it exits 0 with `lexicon` on or off.
