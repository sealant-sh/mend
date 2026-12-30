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

Each of them applies new migrations first. A database with a migration this server does not know
was made by a newer Mend, and is refused.

## Saves

With `--store`, the server keeps workspaces' saves (`docs/blood-capture-step3.md`): in `DIR`, or in
the S3 bucket `MEND_S3_ENDPOINT` (`http://ADDR:PORT`: only plain HTTP yet, so only a store on this
machine or a private network you trust; TLS to the store is needed before any other; the store must
refuse a put with `If-None-Match: *` to a taken name, as AWS S3 and MinIO do),
`MEND_S3_BUCKET`, `MEND_S3_REGION`, `MEND_S3_ACCESS_KEY_ID` and `MEND_S3_SECRET_ACCESS_KEY_FILE`
name. Objects are sealed by the node to each project's key; each project's private key is sealed
under the master key in `--store-key-file`, made 0600 on first start, which the server says as it
makes it. Lose that file and no save can be read again: back it up with the database, apart from the
store. Without `--store`, sessions run and nothing is saved off their machines.

A node, under its token, takes a worktree's lease (`POST /node/lease`), asks which objects the store
lacks and gets a presigned URL for each (`/node/plan`), and registers a capture (`/node/register`):
the server reads it back through the project's key, checks it restores (`capture.check`, with
slots for build chains apart from the rest; a register with none free is answered `busy`), and appends it to its chain under the live epoch. `/node/save` is
the node's word on a stop. For a person: `POST /sessions/{id}/stop` asks for a final save, and
`GET /sessions/{id}/saves` says `saving as it goes`, `saving`, `saved`, or `not saved · <why> ·
workspace kept`, with each chain's newest capture.

`GET /health` needs no key. It answers `{"ok":true,"version":"…","node":"…"}`, where `node` is the
id of the node whose channel is open, if any.
