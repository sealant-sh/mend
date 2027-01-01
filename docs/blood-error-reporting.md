# Error reports: one switch, the operator's

A server today sends its errors to Sentry whenever `SENTRY_DSN` is set when it starts
(`docs/blood-telemetry.md`, "Sending it elsewhere"), and so does each node with its own. Whoever
starts the program decides, once, and nothing in the server says it. This page is the switch that
replaces that. Whether this server and its nodes send error reports, and to whom, is one setting of
the server's. It is off until its operator turns it on, changed only by them, said to everyone who
uses the server, and never holds a DSN. Someone who runs a server of their own can, with nothing to
configure, choose to send its errors to the people who make Mend. It is built in the order at the
end; nothing here is built yet.

## Where reports may go

Three destinations, worked out when the server starts:

| The server was started with | Its destination |
| :--- | :--- |
| `SENTRY_DSN`, or `--sentry-dsn-file FILE` (new with this, so a DSN is not in a process's environment), that parses | **its own**: the operator's Sentry |
| either of those, naming a DSN that does not parse | **none**: said at start, in words and a record. Never the built-in one in its place |
| neither, and the program has a built-in DSN | **Mend's makers**: the built-in one |
| neither, and the built-in one is empty | **none** |

The built-in DSN is one constant in the program (`telemetry.export.MAKERS_DSN`), empty until
Mend's owner gives its value, in its own commit. No other DSN is in code, tests or docs. While it is
empty and none is named, the server has no destination, and the switch cannot go on: 409
`no_sentry`, with words that say how to name one. A test replaces the built-in one with
`MEND_TEST_MAKERS_DSN`; a program that finds it set says so at start, in a warning with no value
(`reports.makers_replaced`), so reports said to go to Mend's makers never go elsewhere unsaid.

A DSN, built in or named, is held in `std.Redacted` from where it is read, as every secret is
(`docs/blood-secrets.md`). Never in the database, the API, the console, a log, an audit row or a
test. What the operator is shown of it is the Sentry's host, for their own, or "the people who make
Mend", for the built-in one.

## What the switch is

- **One, for the whole server.** Not per organization or per person: the reports are the server's,
  about its code, and go to one place. An organization's owner cannot turn it on or off for theirs.
- **Off by default.** A new server, an upgraded one, and one whose setting cannot be read send
  nothing. A DSN, named or built in, no longer turns reports on by itself: it only gives the switch
  somewhere to go.
- **The operator's.** Changed only by the server's operator, with their password (never by key),
  as every `mend operator` command is (`docs/blood-access.md`, "The operator"). Audited as
  `server.error_reporting_changed`, in the operator's own log (no organization), with the new state
  and the kind of destination (`makers` or `own`), and nothing of a DSN.
- **A yes is for one destination.** The setting keeps, with "on", the destination it was turned on
  for: its kind, and for the operator's own, its host. Its words say where reports go before it is
  turned on ("Send error reports to the people who make Mend", "Send error reports to this server's
  Sentry at o123.ingest.sentry.io"), and the confirmation names it again.
- **Off when the destination changed.** At start, if the destination is not the one the yes was
  for, the switch is off, and stays off until the operator turns it on again for the new one. That
  covers another kind (their own removed, so the built-in one would be next), their own at another
  host, and none at all. The start's record says so (Warn, `reports.off`, with the kind agreed and
  the kind found, never a host), and the operator's page says why. Reports never start going
  somewhere nobody agreed to.
- **Seen by everyone who uses the server.** Whether reports leave is a fact about where people's
  sessions run. Anyone signed in reads one line: "This server sends error reports to the people who
  make Mend", "… to its operator's Sentry", or "does not". Only the operator reads more (below).

One server runs against a database at a time: a second waits for the engine lease (an advisory
lock, `store.ENGINE_LOCK_KEY`) before it serves anything, and reads the setting when it takes it.
So a change never has another running server to reach.

## What it changes in a running server

The export keeps running either way. Logs, spans and metrics to a collector
(`OTEL_EXPORTER_OTLP_ENDPOINT`) are not this switch's, and go on as they do.

- `telemetry.export` gets one shared state: off, or on for a destination. `Export` reads it for each
  error before it is queued: off, the error is not queued, and is counted
  (`mend.telemetry.withheld{signal=errors}`), so `/metrics` tells "reports are off" from "Sentry is
  down". The error stays in the server's own log, as now.
- **Off stops what is queued too.** The worker reads the state again just before each request to
  Sentry. Off, it drops the errors waiting, and those waiting for a backed-off retry, and counts them
  withheld. The one request already on the wire when the switch goes off is the only one that may
  still arrive: it is not recalled. So after "off", no envelope leaves but that one.
- The state is read from the database at start, before the export starts, and is off until it is
  read. A change takes effect at once: the route that makes it sets the state after its transaction
  commits, and answers once the export has it. Two changes answered out of order leave what the
  later revision said: the state keeps the setting's revision and takes none older. A server that
  could not read it stays off, and says so.
- **A stop leaves the state as it is.** What is queued under a yes is still sent within the
  worker's deadline at a stop, as before the switch: those are often the reports of why it stopped.

## What a report holds

Each error is one Sentry envelope. Its header holds the event's id. Its event holds:

| Part | What it is | To the operator's own | To Mend's makers |
| :--- | :--- | :--- | :--- |
| `event_id` | 32 random hex digits, made for this report | yes | yes |
| `timestamp` | when the error was recorded, to the millisecond | yes | yes |
| `platform`, `level` | `other`, `error` | yes | yes |
| `logger` | the record's target, a code of the program's (`server.retention`) | yes | yes |
| `release` | the program's version (`0.1.0-blood`), or `SENTRY_RELEASE` if it reads as one | yes | the program's version alone |
| `environment` | `SENTRY_ENVIRONMENT`, if set and code-shaped | yes | no: the operator's word may name them (`acme-prod`) |
| `tags.service`, `tags.error.place`, `exception` (type, value, module), `fingerprint` | the program (`mend-server`), the error's kind and place: codes of the program's own `Vocabulary` | yes | yes |
| `contexts.trace` | the record's trace and span ids, random | yes | yes: they tie the reports of one request or turn together, and mean nothing outside it |
| `extra` | the record's fields that `allowed()` lets out | all of them | the codes and the numbers below alone |

`allowed()` (`pkg/telemetry/src/allow.blood`) lets out ids, codes, numbers and a version. To Mend's
makers, of those:

- **Ids, none:** `org_id`, `project_id`, `session_id`, `turn_id`, `node_id`, `workspace_id`,
  `capture_id`, `request_id` and `job_id` name things inside one server and mean nothing to its
  makers, and together they would let someone tell one server's people and projects apart across
  reports. The trace id does what the makers need: it ties one failure's reports together.
- **Codes, all:** `service`, `error.kind`, `error.place`, `outcome`, `decision`, `reason`, `ingress`,
  `runtime`, `state`, `signal`. Each is a word of the program's own list, the same in every server.
- **Numbers, all but two:** `exit_code`, `status`, `duration_ms`, `bytes`, `up_bytes`, `down_bytes`,
  `count`, `attempt`, `revision`, `closed` and `errno` are sent. `port` and `pid` are not: a port is
  half an address, and a pid is the machine's.
- **The version:** yes.

No report holds, to anyone: a message's words, a person's or organization's name, a project, a
repository, a branch, a path, a host or an address, a prompt, a reply, code, or a secret. That is
`allowed()`'s rule already; the makers' case takes ids and two numbers out besides.

Whoever receives a report also sees the network address it came from (the server's or the node's
public address, or its NAT's), when, and that it came from Mend's telemetry (`sentry_client` in the
request's `X-Sentry-Auth`: `mend-telemetry/0.1`). The page says so beside the switch.

## Its nodes

A node sends its own errors with its own DSN today. Under the switch, a node sends only while its
server says so, and to the destination the server's yes was for:

- The server tells each node on its channel (`ToNode.Reports { to }`, the next nodeproto version),
  with `to` one of `off`, `makers` or `own`, when it connects and whenever the switch changes.
- **`makers`:** the node uses its own DSN if it was started with one, else the program's built-in
  one. A node with neither sends nothing.
- **`own`:** the node uses its own DSN. A node without one sends nothing, and never the built-in one.
  The operator's page lists those nodes by name: "these machines have no Sentry of their own named,
  and send nothing".
  A node's hello says where it can send (`Hello.sentry`: `own`, `makers` or `off`), never a DSN,
  and the server lists the connected nodes that send nothing where reports may go
  (`nodes_without`): those whose owner said no, and those with no Sentry for where they go.
- The makers' rule for what a report holds is the node's too: with `makers`, its reports carry no
  ids, port or pid.
- **Whoever runs a machine can say no for it.** A node is often a member's own laptop: under
  `makers`, the operator's yes would have it send to Mend's makers, who then see its network
  address. `mend-node serve --no-error-reports` (through `mend node install -- --no-error-reports`)
  says `off` in its hello and sends nothing, whatever its server says. It can only ever say no.
  The help a person reads when they pair or install a machine says so.
- A node starts off, and stays off until told. A node of an older protocol is told nothing and
  sends nothing: its own DSN is not honoured without its server's word.
- **A node cut off from its server stops sending** until its server tells it again. A channel
  that closes is noticed at once; one whose network just goes quiet, once the node has heard
  nothing for `nodeproto.QUIET_MS` (15 s; the server beats every 3 s). A node that is ending keeps
  the state it has, so what it was allowed to send is still sent. Its errors
  meanwhile are counted withheld. That loses the reports of the cut itself, and it means "off" is
  never missed by a node that was away when it was said.
- The server never sends a node a DSN.

## Where it shows

- **API:** `GET /server/error-reporting` for anyone signed in: `{to}` (`off`, `makers`, `own`).
  `GET /operator/error-reporting` for the operator: `{to, agreed, found, why_off, host, changed_secs,
  changed_by, revision, sent, failed, withheld, last_failure, nodes_without}`. `agreed` is the
  destination the yes was for and `found` the one the server started with; `why_off` is a code
  (`never_on`, `switched_off`, `changed_destination`, `none_found`, `unread`). The counts are the export's since the
  server started. `last_failure` is a code (`http.503`, `timeout`), never words from Sentry, and
  `nodes_without` the names of the nodes that send nothing under `own`. `POST
  /operator/error-reporting` `{on, to, revision}` turns it on for `to`, the destination the person
  was shown, or off: 200 once the export has it; 409 `changed` when the revision moved or the server
  found another destination than `to`; 409 `no_sentry` with none found; 503 `not_in_effect`, with
  the setting kept, when the export has not taken it within 2 s.
- **CLI:** `mend operator errors [--json]` says the state, where reports go or would go, the counts,
  and the machines that send nothing. `mend operator errors on|off [--yes]` changes it. Like every
  operator command it signs in with the password first, as where reports would go is the operator's
  to read; `on` then says where and what a report holds, and asks (`--yes` answers for a script;
  with no terminal and no `--yes` nothing changes). Each has its row in `docs/blood-cli-commands.md`,
  run by "cli rows S" with a built-in destination that nothing listens on.
- **Console:** a section of the Server settings page, "Error reports", after Organizations and
  Accounts (`web/src/pages/settings-server.tsx`, its words in `web/src/lib/reports.ts`). It holds
  the state in words that name where reports go or that there is nowhere and how to name one; why
  they are off when they are; "Turn on…", which asks with what a report holds and that its Sentry
  sees the network address, or "Turn off" at once; the counts and the last failure; and the
  machines that send nothing. A change the export has not taken within 2 s is read again by the
  page for 5 s before it says so.
- **Everyone else** reads one line on Machines, where they pair a machine: off, or on and to whom,
  with how to keep a machine of their own from sending any (`mend node install --
  --no-error-reports`). The operator's Sentry host is never shown to them.

## Tests it owes

No test uses a real DSN. The stand-in Sentry of `pkg/telemetry/export/testdata/standin.py` takes
the envelopes, as `standin_tests.blood` does now. A test that needs the built-in destination gives
the built-in DSN's place the stand-in's address, through a test-only override; the constant itself
stays empty in every test.

- **Plain:**
  - the destination table: each start's case, and a named DSN that does not parse never giving the
    built-in one;
  - the envelope for each destination: the makers' holds no id, `port`, `pid` or `environment`,
    checked against the event a record with every allowed field makes;
  - the state: off queues no error and counts it withheld, and logs and spans still go to a
    collector.
- **Export, against the stand-in:** errors queued while the stand-in stalls, then off, then the
    stand-in recovers, and nothing arrives; the ones dropped are counted withheld, and at most the
    one request on the wire when it went off arrives.
- **Store `db`:** the setting's row (off when absent), what it agreed to, its revision, the audit
  row with the kind and no DSN, and that only the operator's grant changes it.
- **Access:** `ChangeErrorReporting` is the operator's alone, signed in; `ReadErrorReporting` is
  anyone's signed in.
- **Rig (CI), the server and a node with the stand-in named:**
  - off at start: an error of each's sends nothing;
  - on: the next of each arrives; off again: nothing;
  - a restart keeps the state;
  - a node connected after the change is told on its hello;
  - on for its own Sentry, then a restart without `SENTRY_DSN`: the switch is off, says why, and
    nothing goes to the built-in place (the stand-in's other address) from the server or the node;
  - a node cut from its server sends nothing until it is back and told;
  - under `own`, a node with no DSN of its own sends nothing and is listed;
  - nothing of a DSN in any log, answer, page or audit row (searched for its key and project).
- **Console:** the section's states (none found, off, on for each destination, off because it
  changed, a failure, nodes that send nothing), and that a person who is not the operator sees the
  one line and no switch.

## Order

1. This page.
2. The destination and the built-in constant (empty), the setting with what it agreed to, its route
   and the access rows, the export's state and its check before each send, and the server's own
   reports under it (a migration of its own, numbered when it lands).
3. The nodes under it (a nodeproto version).
4. The console section and the CLI's rows.
5. The built-in DSN's value, when Mend's owner gives it, in its own commit.
