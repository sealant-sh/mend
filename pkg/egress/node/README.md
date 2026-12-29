# egress.node

The node's side of a workspace's proxy: one `mend-egress` for each workspace. It knows nothing
of what the workspace runs in. A microVM's `Place` names `listeners`, the socket its runner
hands the proxy's listeners over on; a container's names `explicit_unix`, where the proxy
listens as the explicit proxy, in the directory the container gets.

| Call | What it does |
| :--- | :--- |
| `ca_cert(cfg, place)` | The workspace's CA, made once by `mend-egress ca` in `place.dir` (0700; the key 0600). Its certificate goes to the guest; its key only to the proxy, in the policy. |
| `ensure(cfg, place, access)` | A proxy runs with the policy for `access`: the one there, or a new one. |
| `heartbeat(place)` | Renews the lease. Without one for two minutes, Restricted access and brokered secrets stop. |
| `stop(place)` | Ends the proxy and waits until it has let go of its lock. |

- **Found again without a pid.** A proxy holds `egress.lock` for its life, and its admin socket
  reports its pid. A node that starts again finds it by the lock and asks the socket; it never
  starts a second one while the first is still starting.
- **One at a time.** `ensure` and `stop` hold `ensure.lock` in `place.dir`, across threads and
  processes: a launch and the node's tending, or two nodes, never make the CA, the config or a
  proxy twice, and one never takes a proxy that is still starting for one that is ending.
- **Outlives the node.** It is started under init, with a keeper that keeps its log (one line
  per connection) to 1 MiB and one older file.
- **Policy for now.** Standard by default; Restricted with a list of hosts, each on ports 80 and
  443, and `host/path` to allow only requests under a path. The server's policy model comes later.
- The config is written mode 0600, the CA in a directory only this user enters.
