# mend-server

The API, the session engine and the event streams, on Postgres. `mend server start` runs it for
you. By hand:

```sh
mend-server [--listen 127.0.0.1:8470] [--database-url URL | --database-url-file FILE]
            [--store DIR|s3 --store-key-file FILE]
mend-server create-person --name NAME [--key-file FILE] [--database-url-file FILE]
mend-server create-node --name NAME [--token-file FILE] [--database-url-file FILE]
```

The database URL comes from `--database-url`, the first line of `--database-url-file`, or
`MEND_DATABASE_URL`. Prefer the file: it keeps the password out of the process list.
`create-person` prints the person's first access key and `create-node` a node's token, each once.
With `--key-file` or `--token-file`, the key or token comes from that file instead, nothing is
printed, and one already recorded is left as it is, so the command can be run again.

People's Codex subscriptions are refreshed by this server alone, by running Codex: `codex
app-server` from its PATH, or the words of `MEND_SERVER_CODEX`. A server with neither says so as
it starts and refuses to connect a subscription, which would lapse within days; it takes API keys
and Claude logins all the same. Install Codex where the server runs, or name it.

Each of them applies new migrations first. A database with a migration this server does not know
was made by a newer Mend, and is refused.

## Saves

With `--store`, the server keeps workspaces' saves (`docs/blood-capture-step3.md`): in `DIR`, or in
the S3 bucket `MEND_S3_ENDPOINT`, `MEND_S3_BUCKET`, `MEND_S3_REGION`, `MEND_S3_ACCESS_KEY_ID` and
`MEND_S3_SECRET_ACCESS_KEY_FILE` name. The store must refuse a put with `If-None-Match: *` to a
taken name, as AWS S3 does.

- `MEND_S3_ENDPOINT` is `https://HOST[:PORT]`, such as `https://s3.eu-central-1.amazonaws.com`.
  The server and every node speak TLS 1.2 or newer to it (`pkg/objstore`, through OpenSSL), check
  its certificate against the machine's roots and its host name, and send the name in SNI.
  Checking cannot be turned off. Plain `http://` is taken only for this machine or a private
  network (10/8, 172.16/12, 192.168/16, 100.64/10, fc00::/7, loopback), and a name is checked
  once it is resolved.
- `MEND_S3_CA_FILE` names a PEM file of the CA a store with its own CA signs with. The store's
  certificate must then chain to it, and the machine's roots are not used. Give the node the same
  variable. A file that cannot be read stops the start.
- `MEND_S3_STYLE` is `path` (the default: `https://HOST/BUCKET/KEY`) or `virtual`
  (`https://BUCKET.HOST/KEY`). AWS takes both, for now, and recommends `virtual`.

On start the server asks the bucket for an object that is not there. A certificate that does not
verify, plain HTTP to a public address, or a redirect (a wrong region or style) stops the start,
saying which setting to change. A store that does not answer yet is said, and the server starts. Objects are sealed by the node to each project's key; each project's private key is sealed
under the master key in `--store-key-file`, made 0600 on first start, which the server says as it
makes it. Lose that file and no save can be read again: back it up with the database, apart from the
store. Without `--store`, sessions run and nothing is saved off their machines.

`PUT /store/{token}` is the disk store's door. A put is judged on its head, before any byte of its
body is read: its token must be this server's and unexpired, it must say a `Content-Length`
within the token's grant, and it must not come in chunks. Anyone else gets 403 or 411 at once,
so a stranger can make the server hold a head (64 KiB at most) and no body.

A node, under its token, takes a worktree's lease (`POST /node/lease`), asks which objects the store
lacks and gets a presigned URL for each (`/node/plan`), and registers a capture (`/node/register`):
the server reads it back through the project's key, checks it restores (`capture.check`, with
slots for build chains apart from the rest; a register with none free is answered `busy`), and appends it to its chain under the live epoch. `/node/save` is
the node's word on a stop. For a person: `POST /sessions/{id}/stop` asks for a final save, and
`GET /sessions/{id}/saves` says `saving as it goes`, `saving`, `saved`, or `not saved · <why> ·
workspace kept`, with each chain's newest capture.

`GET /health` needs no key. It answers `{"ok":true,"version":"…","node":"…","console":"…"}`, where
`node` is the id of the node whose channel is open, if any, and `console` is what the server does
with its web console: `served`, `unavailable` (it was given one it cannot serve; its log says why)
or `off`.
