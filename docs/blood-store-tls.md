# TLS to the object store

Status: built, 30 December 2026. Ticket SLNT-1792. Before this change, `pkg/objstore` spoke plain
HTTP to an IPv4 address only, so no real bucket could be used (`docs/blood-capture-step3.md`,
"What is not covered yet"). Now the server and every node reach an S3 store by name over TLS.

## What it does

- **URLs** (`pkg/objstore/src/url.blood`): `https://HOST[:PORT]/...` and `http://...`, with HOST a
  name, an IPv4 address or `[IPv6]`. Plain HTTP goes only to this machine or a private network
  (loopback, 10/8, 172.16/12, 192.168/16, 100.64/10, fc00::/7), and a name is checked once it is
  resolved. Anything else is refused with `http://HOST is ADDRESS, not on this machine or a private
  network: use https://`.
- **TLS** (through `pkg/ossl`, OpenSSL 3): TLS 1.2 or newer, ALPN `http/1.1`, SNI with the name, the
  chain checked against the machine's roots (the first of `/etc/ssl/certs/ca-certificates.crt`,
  `/etc/pki/tls/certs/ca-bundle.crt`, `/etc/ssl/cert.pem`, `/etc/ssl/ca-bundle.pem`) and the host
  name (SAN only, no partial wildcards). Nothing turns checking off. `MEND_S3_CA_FILE` names the
  CA of a store that has its own, for the server and for each node. The store's certificate must
  then chain to it, and the machine's roots are not used. A file that cannot be read stops the
  start. Each refusal says what to do:

  | The store shows | The client says |
  | :--- | :--- |
  | An expired certificate | `the certificate of HOST has expired: the store must renew it` |
  | A certificate for another name | `the certificate HOST shows is for another name: the URL must name the store as its certificate does` |
  | One from a CA not among the roots | `the certificate of HOST is not signed by a CA among the roots in FILE: name its CA in MEND_S3_CA_FILE if it has one of its own` |
  | A self-signed one | `HOST shows a self-signed certificate: name its CA in MEND_S3_CA_FILE ...` |
  | TLS 1.1 only | `HOST does not speak TLS 1.2 or newer (OpenSSL: ...)` |
  | Plain HTTP on an https URL | `HOST:PORT does not answer in TLS: is it an http:// store?` |

  The client loads the roots once per process: `ossl` keeps a client context for each set of roots,
  keyed by their SHA-256.
- **Names** (`resolve.blood`): `getaddrinfo` has no deadline, so the client reads `/etc/hosts`,
  then asks the name servers of `/etc/resolv.conf` (at most three) for A and AAAA at once. It
  waits 1.5 s for each server, goes round them twice, and stops at the deadline, which is 10 s at
  most. It uses a connected UDP socket and random ids, and reads each answer with
  `egress.parse_answer`, which checks the id and the question and takes hostile bytes.
  `localhost` and the names under it are this machine. The client then tries each address in
  turn, IPv4 first: one that does not take the connection within 3 s is passed for the next. The
  `Host` header and the SigV4 signature carry the host as the endpoint names it, with its port when
  the endpoint gives one.
- **Kept connections**: an answer that ended cleanly (with a length, or chunks, and no
  `Connection: close`) leaves its connection in a pool in `ossl` for 4 s. The pool holds 4 per
  place and 32 in all, keyed by scheme, host, port and the digest of the roots. A kept connection
  is polled before it is used, and one the store closed or wrote to is dropped. If a request on a
  kept connection fails before any byte of the answer arrives, it is sent again on a new
  connection in two cases. The first is when its head never all went out, so the store cannot
  have acted on it. The second is when repeating it is harmless: GET, HEAD and DELETE, and PUT,
  whose URLs sign `If-None-Match: *`, so a second put finds the first and gets 412. A POST (the
  node's lease, plan, register and save words to the server) is never sent twice. A streamed put
  (`Exchange`) is never sent again: the node's lane retries it, as before.
- **What a store sends** (`frame.blood`), none of it trusted: a head of at most 64 KiB and 128
  lines; a body of at most what the caller asks for; chunked answers read and bounded (2 × the
  body bound + 64 KiB of wire); and refused outright are two lengths, a length with chunks, a
  coding other than chunked, folded lines and control bytes. 1xx answers are skipped, and 101 is
  refused. A redirect (301, 302, 303, 307, 308) is refused with its target named: its `Location`,
  or S3's `x-amz-bucket-region`. Every exchange has a deadline, and a store that takes or sends
  nothing for 30 s is given up on before it.
- **Bucket addressing**: `MEND_S3_STYLE=path` (the default, `https://HOST/BUCKET/KEY`) or
  `virtual` (`https://BUCKET.HOST/KEY`). AWS takes both in every region. Its documentation says
  that on 23 September 2020 it "decided to delay the deprecation of path-style URLs", and that
  over TLS a virtual-hosted bucket with a dot in its name does not match its wildcard certificate.
  `virtual` with such a bucket is refused at start, naming `MEND_S3_STYLE=path`. MinIO, Ceph RGW,
  Garage and Versity's gateway default to the path style, and take the virtual style once given a
  domain. The stand-in is run with both.
- **Checks at start**: the server reads `MEND_S3_ENDPOINT` (scheme, host, no path, plain HTTP
  only to a private address), `MEND_S3_BUCKET` (S3's naming rules), `MEND_S3_STYLE` and
  `MEND_S3_CA_FILE`, each refusal naming its variable. It then asks the bucket for an object that
  is not there. A certificate that does not verify, plain HTTP to a public address, or a redirect
  (a wrong region or style) stops the start. A store that does not answer yet is said, and the
  server starts. A node reads `MEND_S3_CA_FILE` at `serve`, and the CA is used for the store's
  URLs only, never for the server.
- **The disk store's door**: `PUT /store/{token}` is judged on its head by the server's reactor
  (`Front.check_head`), before any byte of its body is read. The token must be this server's and
  unexpired, the `Content-Length` must lie between a sealed object's header and the grant's
  maximum, and the body must not come in chunks. Anything else is answered 403 or 411 at once, so
  a stranger can make the server hold a head and no body. `disk_put` checks the token again once
  the body is in, since it may have expired while the body arrived.

## Tests

- `pkg/objstore/src/tls_tests.blood`, against a TLS server of the tests' own (`standin_tests.blood`,
  in the test process) with a CA made for each test:
  - a good certificate works, the name goes in SNI and Host, and three requests share one
    connection, one of them chunked;
  - an expired certificate, one for another name, one from an unknown CA, a self-signed one, and
    no CA file (the machine's roots) are each refused with the words above, and no request goes out;
  - a CA file that cannot be read is refused;
  - a plain HTTP server on an https URL is refused;
  - a server that stops half way through the handshake is given up on in 1.5 s;
  - tagged `tls`, OpenSSL's `s_server -tls1_1` is refused.

  Each refusal was seen passing a request first, in a scratch copy with `SSL_VERIFY_NONE` and no
  minimum version. The door test was seen failing there too, with `check_head` taken out.
- `pkg/objstore/src/hostile_tests.blood`:
  - a kept connection the store closed is not used;
  - a GET lost on a kept connection goes again, and a POST lost the same way does not;
  - a store that stops half way through a put, or through an answer, or answers a byte every
    150 ms, is given up on in time;
  - a head past 64 KiB, a body past its bound (by length, in chunks, to the close), `gzip` coding,
    two lengths and a redirect are refused, naming what came;
  - plain HTTP to a public name or address is refused before anything is sent;
  - a name's addresses are tried in turn past one that does not answer (a listener whose queue is
    full), and IPv6 is reached through `::1`;
  - names are asked of a name server of the test's own, again when it drops the first questions;
    a missing name is `no such name`, and a server that never answers is given up on in time.
- `pkg/objstore/src/frame.blood`, `url.blood`, `resolve.blood` and `sign_tests.blood`, pure: heads,
  chunks a byte at a time, URLs, hosts files, resolv.conf, the settings' refusals, and a
  virtual-host URL for AWS's own example bucket that carries AWS's own documented signature.
- `apps/mend-server/src/store_door_tests.blood` (`db`): heads alone, with 60 MB said and nothing
  sent, are answered 403 or 411 at once, `Expect: 100-continue` included; a put its token allows is
  kept.
- `tooling/s3-standin.sh NAME PORT ENVFILE tls` serves the S3 stand-in over HTTPS at
  `https://localhost:PORT`, with a certificate for `localhost` and `mend-test.localhost` from a CA
  made for the run, which `MEND_TEST_S3_CA_FILE` names. CI's `shipping` job runs the S3 suite over
  plain HTTP, over TLS, and over TLS in the virtual style, then the saves suites over TLS. Its
  `egress` job runs the client's tests and the `tls` one with a skip failing. The gateway closes every connection
  (see below), so in CI kept connections are proved by the client's own tests, not the S3 suites.

## Measured

`tooling/tcp-delay.py` adds 40 ms to every round trip between the store and the node and server,
and counts their connections (`measured over a far store, by connection`, tag `measure`, Docker,
on this 32-core machine). Each run is five edits and a first save of a `node_modules` of 40 MB
(3,200 files, generated, 19 MiB of packs), then one more edit. An edit's requests are the
plan's HEAD (server), the puts of its pack and its manifest (node), and the register's two GETs
(server).

MinIO (the local image `quay.io/minio/minio@sha256:14cea493…`) keeps connections:

| | http, kept | http, new each time | https, kept | https, new each time |
| :--- | ---: | ---: | ---: | ---: |
| An edit to `registered` (2,000 ms of it the guest's quiet time; edits 2 to 5) | 2,438 to 2,490 ms | 2,594 to 2,647 ms | 2,541 to 2,543 ms | 2,857 to 2,908 ms |
| Its connections to the store | 2 | 6 | 2 | 6 |
| The first edit after the server started | 2,594 ms, 2 | 2,909 ms, 9 | 2,700 ms, 2 | 3,272 ms, 9 |
| The first save of `node_modules` to `registered` (30 s of it quiet time) | 31.2 s, 4 | 31.6 s, 20 | 31.2 s, 4 | 32.1 s, 20 |
| The edit after it | 2,493 ms, 2 | 2,647 ms, 6 | 2,543 ms, 2 | 2,908 ms, 6 |

TLS costs each new connection one more round trip (TLS 1.3) on top of TCP's. Without kept
connections an edit over https takes about 260 ms more than over http. With them, it takes 100 ms
more than over http and 50 ms less than plain HTTP without them, and an edit's six requests use two
connections: one for the node and one for the server.

Versity's S3 gateway, the CI stand-in, answers every request with `Connection: close`, so nothing
is kept with it, which shows what a store that closes connections costs: an edit takes 2,594 ms
over http and 2,854 ms over https, with 6 connections, and the first save 31.5 s and 32.1 s, with
20.

## What is not covered

- **AWS itself.** No real bucket or credential was used. From AWS's documentation, and not tested:
  - AWS answers a wrong region with 301 (path style) or 307 or 400 (the legacy global endpoint);
    the client refuses each, naming `x-amz-bucket-region` when it is given.
  - A conditional put that races a delete of the same name can be answered `409 Conflict`; the
    node's lane takes it as a failure and puts again, which then finds the object or keeps it.
  - AWS throttles with `503 Slow Down`, which is a failure the lane retries, as any 5xx.
  - Its endpoints serve TLS 1.2 and 1.3, and IPv6 only on `s3.dualstack.REGION.amazonaws.com`.
  - How long AWS keeps an idle connection is not something the client relies on: it keeps one for
    4 s, polls it before use, and sends again only what is harmless.
- DNS over TCP, search domains, `options` in resolv.conf and NSS modules (mDNS, `myhostname`) are
  not used: a name the hosts file and the name servers do not know is not found. A truncated
  answer is a failure.
- The server's own API and the node's channel to it are still plain HTTP to this machine (put TLS
  in front with a reverse proxy, and reach a remote server through a tunnel), as before.
- Certificate revocation (OCSP, CRLs) is not checked, as most clients do not.
- The pool is per process, and a connection is used by one request at a time; there is no
  HTTP/2.
