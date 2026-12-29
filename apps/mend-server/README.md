# mend-server

The API, the session engine and the event streams, on Postgres. `mend server start` runs it for
you. By hand:

```sh
mend-server [--listen 127.0.0.1:8470] [--database-url URL | --database-url-file FILE]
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

`GET /health` needs no key. It answers `{"ok":true,"version":"…","node":"…"}`, where `node` is the
id of the node whose channel is open, if any.
