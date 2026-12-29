# egress.node

The node's side of a workspace's proxy: one `mend-egress` for each workspace. It knows nothing
of what the workspace runs in; the listeners come from whatever holds them, over a socket, so
Docker workspaces can use it as microVMs do.

| Call | What it does |
| :--- | :--- |
| `ca_cert(cfg, place)` | The workspace's CA, made once by `mend-egress ca` in `place.dir` (0700; the key 0600). Its certificate goes to the guest; its key only to the proxy, in the policy. |
| `ensure(cfg, place, access)` | A proxy runs with the policy for `access`: the one there, or a new one. |
| `heartbeat(place)` | Renews the lease. Without one for two minutes, Restricted access and brokered secrets stop. |
| `stop(place)` | Ends the proxy and waits until it has let go of its lock. |

- **Found again without a pid.** A proxy holds `egress.lock` for its life, and its admin socket
  reports its pid. A node that starts again finds it by the lock and asks the socket; it never
  starts a second one while the first is still starting.
- **Outlives the node.** It is started under init, with a keeper that keeps its log (one line
  per connection) to 1 MiB and one older file.
- **Policy for now.** Standard by default; Restricted with a list of hosts, each on ports 80 and
  443, and `host/path` to allow only requests under a path. The server's policy model comes later.
- The config is written mode 0600, the CA in a directory only this user enters.
