# Error reports: one switch, the operator's

A server today sends its errors to Sentry whenever `SENTRY_DSN` is set when it starts
(`docs/blood-telemetry.md`, "Sending it elsewhere"), and so does each node with its own. Whoever
starts the program decides, once, and nothing in the server says it. This page is the switch that
replaces that: whether this server and its nodes send error reports is one setting of the server's,
off until its operator turns it on, changed only by them, said to everyone who uses it, and never
holding the DSN. It is built in the order at the end; nothing here is built yet.

## What the switch is

- **One, for the whole server.** Not per organization or per person: the reports are the server's,
  about the server's code, and go to one Sentry. An organization's owner cannot turn it on or off
  for theirs.
- **Off by default.** A new server, an upgraded one, and one whose setting cannot be read all send
  nothing. A DSN set when the server starts no longer turns reports on by itself: it only makes the
  switch able to go on.
- **The operator's.** Changed only by the server's operator, with their password (never by key),
  as every `mend operator` command is (`docs/blood-access.md`, "The operator"). Audited as
  `server.error_reporting_changed`, in the operator's own log (no organization), with the new state
  and nothing of the DSN.
- **Seen by everyone who uses the server.** Whether reports leave is a fact about where people's
  sessions run. Anyone signed in can read it, on or off; only the operator reads more (below).

## Where the DSN lives

Where it lives now: in the server's environment or a file its operator names
(`SENTRY_DSN`, or, new with this, `--sentry-dsn-file FILE` so it is not in a process's environment), read at
start into `std.Redacted`, as every secret is (`docs/blood-secrets.md`). Never in the database, the
API, the console, a log, an audit row or a test. The switch says whether it is used; the DSN says
where to.

- No DSN: the switch cannot go on. The operator's page says "no Sentry is named for this server",
  and how to name one, and the answer to turning it on is 409 `no_sentry`.
- A DSN that does not parse: the server says so at start, in words and a record, as it does now,
  and the switch cannot go on either.
- The page shows the DSN's host alone (`o123.ingest.sentry.io`), so the operator sees which
  Sentry, and never its key or project.

No test uses a real DSN. The stand-in Sentry of `pkg/telemetry/export/testdata/standin.py` takes
the envelopes, as `standin_tests.blood` does now.

## What it changes in a running server

The export keeps running either way: logs, spans and metrics to a collector
(`OTEL_EXPORTER_OTLP_ENDPOINT`) are not this switch's, and go on as they do.

- `telemetry.export` gets one shared flag, read by `Export` for each error before it is queued:
  off, the error is not queued for Sentry, and is counted (`mend.telemetry.withheld{signal=errors}`),
  so `/metrics` tells "reports are off" from "Sentry is down". It stays in the server's own log as
  it does now.
- The flag is read from the database at start, before the export starts, and is off until it is
  read. A change takes effect at once: the route that changes it sets the flag after its transaction
  commits. A server that could not read it stays off, and says so.
- What an error report holds does not change: `allowed()` and each program's `Vocabulary`
  (`docs/blood-telemetry.md`, "What leaves the machine").

## Its nodes

A node sends its own errors with its own DSN today. Under the switch, a node sends only while its
server says it may:

- The server tells each node on its channel (`ToNode.Reports { on }`, the next nodeproto version)
  when it connects and whenever the switch changes. A node of an older protocol is told nothing and
  sends nothing (its DSN is not honoured without the server's word).
- A node starts off, and stays off until told. One that loses its server keeps what it was last
  told until it is told again, so a cut-off node does not start sending on its own.
- The node's DSN stays the node's (its own environment or file): the server never sends one.

## Where it shows

- **API:** `GET /server/error-reporting` for anyone signed in: `{on}`. `GET
  /operator/error-reporting` for the operator: `{on, named, host, changed_at, changed_by, revision,
  sent, failed, withheld, last_failure}`, the counts being the export's since the server started and
  `last_failure` a code (`http.503`, `timeout`), never words from Sentry. `POST
  /operator/error-reporting` `{on, revision}`: 200, 409 `changed` when the revision moved, 409
  `no_sentry` with none named.
- **CLI:** `mend operator errors` says the state and the counts; `mend operator errors on|off`
  changes it. Each gets its row in `docs/blood-cli-commands.md`, run by the rig that runs the
  stand-in Sentry.
- **Console:** a section of the Server settings page (`web/src/pages/settings-server.tsx`, #2397),
  "Error reports", beside Organizations and Accounts: the switch; the Sentry's host, or that none is
  named and how to name one; what a report holds and what it never does, in a few lines from the
  telemetry page; the counts and the last failure. For everyone else, one line where Settings shows
  the server: "This server sends error reports to its operator's Sentry" or "does not".

## Tests it owes

- **Plain:** the export with the flag off queues no error for Sentry and counts it withheld, and
  still sends logs and spans to a collector; with it on, as now.
- **Store `db`:** the setting's row (off when absent), its revision, the audit row with no DSN, and
  that only the operator's grant changes it.
- **Access:** `ChangeErrorReporting` is the operator's alone, signed in; `ReadErrorReporting` is
  anyone's signed in.
- **Rig (CI):** the server and a node with the stand-in Sentry named. Off at start: an error of
  each's sends nothing. On: the next of each arrives. Off again: nothing. A restart keeps the state.
  A node connected after the change is told on its hello. Nothing of the DSN in any log, answer,
  page or audit row (searched for its key and project).
- **Console:** the section's states (no Sentry named, off, on, a failure), and that a person who is
  not the operator sees the one line and no switch.

## Order

1. This page.
2. The setting, its route and the access rows, the export's flag, and the server's own reports under
   it (a migration of its own, numbered when it lands).
3. The nodes under it (a nodeproto version).
4. The console section and the CLI's rows.
