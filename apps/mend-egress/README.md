# mend-egress

The only way a workspace reaches the network. One runs for each workspace, on the host side. It
starts closed and lets nothing through until the node loads a policy.

```sh
mend-egress serve --config /run/mend/ws-1/egress.json --admin /run/mend/ws-1/egress.sock [--lock FILE]
mend-egress ca --cert FILE --key FILE     # a new workspace CA, both files mode 0600
```

`--lock` is held for the proxy's life: a second proxy for the same workspace refuses to start.
`egress.node` (`pkg/egress/node`) is how a node runs one for each workspace.

One event loop owns every socket, and each connection is a state machine with bounded buffers
(256 KiB per direction) and deadlines: 30 s for a first request head, 10 s for a ClientHello or a
PROXY header, 10 s to connect, 300 s idle. One slow or silent
connection never holds up another. OpenSSL 3 does every TLS handshake and certificate through
`pkg/ossl`, over memory buffers: it never touches a socket.

It caps connections at `max_connections`, or at what its open-file limit has room for (two each;
raise `LimitNOFILE` to have the full 1024), and refuses the rest at once. The admin socket has 16
of its own, so a workspace that takes every connection cannot stop a revocation.

## Config

```json
{
  "explicit": "10.200.0.1:3128",
  "transparent_http": "127.0.0.1:15080",
  "transparent_https": "127.0.0.1:15443",
  "transparent_tcp": "127.0.0.1:15444",
  "dns": "10.200.0.1:53",
  "upstream_dns": "127.0.0.53:53",
  "roots": "/etc/ssl/certs/ca-certificates.crt",
  "host_addresses": ["203.0.113.7"],
  "refuse": [],
  "max_connections": 1024
}
```

- `explicit` is `HTTP_PROXY` and `HTTPS_PROXY`: plain HTTP in absolute form, and `CONNECT`.
  `CONNECT` to port 53 is refused (`dns_port`): DNS is the proxy's to answer, never a tunnel to
  another resolver.
- `explicit_unix` is the same on a Unix socket, mode 0666. It is a container's only way out:
  the node mounts the socket's directory into it, and the directory decides who reaches it. A
  socket a dead proxy left at the path is replaced; anything else there is refused.
- The transparent listeners take connections the runner redirects, each behind a PROXY protocol
  v2 header that names the original destination.
- `listeners_from` names a Unix socket that hands over listeners made in the workspace's own
  network namespace, by `SCM_RIGHTS`: it is asked `listeners\n` and answers
  `dns_udp dns_tcp http https tcp` with five descriptors. The proxy accepts on them from this
  machine's namespace and dials out from it. Their connections were redirected by the
  namespace's nft rules, and the proxy reads where each was going from the kernel
  (`SO_ORIGINAL_DST`, on the connection's own namespace); one the kernel did not redirect is
  refused (`no_original_destination`). DNS datagrams count only with the mark the rules put on
  them (`egress.REDIRECT_MARK`, read with `SO_RCVMARK`, Linux 5.19 and later); others are
  dropped (`not_redirected`). So a namespace whose rules are gone reaches nothing, not even DNS.

  Why the kernel's record and not a forwarder that writes the PROXY header: a forwarder is a
  second process in the trust boundary that copies every byte of every connection, with its own
  buffers and deadlines, and has to read the same `SO_ORIGINAL_DST` anyway. Here it is one
  `getsockopt` in the proxy, and conntrack, which did the redirect, is what answers.
- `dns` answers the workspace over UDP and TCP on the same port.
- `roots` is what upstream certificates of brokered hosts must chain to. A policy whose CA is
  among them is refused.
- The host's public addresses are added to `host_addresses`, and so is every IPv6 network it is on:
  machines beside it are often behind the same firewall. They are read again every 5 seconds, and
  a change closes the connections it no longer allows. When the system does not list its IPv6
  addresses, all IPv6 is refused. An address the host is only reachable at through NAT is not
  known here: put it in `host_addresses`.
- `open_for_tests` opens ranges for servers standing in for the internet. Only tests set it, and
  it never opens metadata, link-local, NAT64 or the IPv4-embedding IPv6 forms.
- `ports_file`, when set, gets the bound ports as JSON, for listeners on port 0.

## Admin socket

Mode 0600. A peer whose uid is not the proxy's own, or that is in another user namespace (a
workspace's monitor runs as the same user, in one of its own), is closed at once. Each change sweeps every
live connection and closes the ones it no longer allows before it answers.

| Route | Body | Effect |
| :--- | :--- | :--- |
| `PUT /v1/policy` | a policy | load or replace it; `409` for an older revision |
| `POST /v1/revoke` | `{"revision", "hosts", "secrets", "all"}` | revoke; a policy re-sent at that revision keeps them revoked |
| `POST /v1/heartbeat` | `{"revision"}` | renew the lease; a revision ahead shuts lease-bound traffic until a policy at it |
| `GET /v1/health` | | pid, loaded, mode, revision, lease, connections |

## Policy

```json
{
  "mode": "restricted",
  "revision": 7,
  "lease_ms": 120000,
  "allow": [{"host": "api.github.com", "ports": [443], "methods": ["GET"], "paths": ["/repos/"]}],
  "secrets": [{
    "id": "gh", "placeholder": "mend_sec_0f3a9c", "value": "<the real token>",
    "headers": ["authorization"], "hosts": ["api.github.com"], "ports": [443]
  }],
  "ca": {"cert": "<workspace CA PEM>", "key": "<its key PEM>"},
  "revoked_hosts": [], "revoked_secrets": []
}
```

- **Standard** lets any public destination through. It always refuses, by the address it actually
  connects to: loopback, link-local and every cloud metadata address, private and carrier-grade
  NAT ranges, multicast, broadcast, reserved ranges, the host's own addresses, NAT64, and the IPv6
  forms of all of them (IPv4-mapped addresses are judged as the IPv4 they carry; IPv4-compatible,
  SIIT, 6to4 and Teredo forms are refused outright). Names are resolved by the proxy, every answer
  is checked, and it connects to the address it checked. DNS answers drop refused addresses.
- **Restricted** lets through only the listed hosts and ports, and answers DNS only for them, with
  A and AAAA only. A rule with `methods` or `paths` is enforced on every request, so for HTTPS the
  proxy ends the TLS.
- **Brokered secrets**: for a listed host on a listed port the proxy ends the TLS with a leaf from
  the workspace CA, checks that SNI, the `CONNECT` target and `Host` name the same host, puts the
  value in place of the placeholder in the named headers only, and opens a verified TLS
  connection upstream (HTTP/1.1 only). Response heads that echo the value get the placeholder
  back. Response trailers are dropped on those connections.
- The placeholder is found only as it is written. `Authorization: Basic`, which Git uses over HTTPS,
  hides it in base64, so a brokered Git login does not work yet.
- Without a heartbeat for `lease_ms` (at most 120 s), brokered secrets and Restricted access stop
  and their connections close. Standard access goes on.

## Logs

One line on stderr per connection: ingress, host, port, the address connected to, the decision
and why, and bytes each way. Never a path, a query, a header or a body.

## Tests

```sh
. tooling/env-openssl.sh            # NixOS: Clang 19 and OpenSSL 3 for pkg/ossl
blood test pkg/egress pkg/ossl
blood build proxy.main -o out/mend-egress
MEND_EGRESS_BIN=$PWD/out/mend-egress blood test --tag egress
apps/mend-egress/check-container.sh out/mend-egress       # curl, git, WebSocket from a container
```
