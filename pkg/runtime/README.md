# runtime

The `Runtime` service: what a node uses to run a workspace. It says what a workspace is (an id
the caller picks, an owner, an image, a state) and nothing about containers or virtual machines,
so the microVM runtime can provide the same service.

| Operation | What it promises |
| :--- | :--- |
| `prepare(image)` | The image is here, and its id says which content it is. |
| `launch(spec)` | The workspace `spec.id` exists and its guest runs. Repeating it, after a crash or a lost reply, finds the first one and never makes a second. |
| `inspect(id)` | The workspace as it is now, or `None`. |
| `stop(id, grace_ms)` | The guest stops, and every process in it. Files stay. |
| `list()` | Every workspace this owner has here: what a restarted node finds. |
| `remove(id)` | The workspace and its files are gone. Removing one that is gone succeeds. |
| `connect(id)` | A byte stream to the guest, a `Channel`, for `guesthost.Conn`. |

A runtime acts only for its owner. Something under a workspace's name that is not the owner's is
reported as `NotOurs` and left alone.

`Channel` is a relay process's standard input and output, and implements `guesthost.Stream`.

## runtime.docker

`Runtime.Docker(Config { program, owner })` runs each workspace as one container:

- named `mend-<owner>-<id>`, so Docker's unique names make a retried launch find the first
  container, and labelled `sh.mend.workspace`, `sh.mend.owner` and `sh.mend.image`. Every
  operation reads the labels first and touches nothing whose owner label is not its own.
- whose main process is a static `mend-guest serve`, copied in with `docker cp` between
  `create` and `start`. The image needs nothing from Mend.
- running as root with every capability dropped except `SETUID`, `SETGID` and `KILL`, which the
  guest needs to run processes as another user and signal them, and with `no-new-privileges`.
  Nothing from the host is mounted.
- reached by `docker exec -i -u 0 <container> /.mend-guest connect`, a relay that joins its
  standard streams to the guest's socket. The socket stays `0600` root in a `0700` directory,
  and the guest refuses any other uid, so the agent's user cannot reach it.

### Why the `docker` program and not the Engine API

Reaching the guest is the deciding part. `docker exec -i` gives the relay plain pipes. Through
the Engine API, an exec attach is an HTTP connection upgrade on the Unix socket, followed by
Docker's multiplexed stream framing, and Blood's `http` client dials TCP only, so we would write
our own HTTP/1.1 client and hijack handling first. The program also follows `DOCKER_HOST`,
contexts, rootless sockets and registry credential helpers without code here.

What it costs: one process per operation (tens of milliseconds), and errors as text. Every query
uses a `--format` template we control, and the only error text read is Docker's "No such" and
"Conflict". `$MEND_NODE_DOCKER` can name another program, which is how the tests stop mend-node
between `docker create` and its answer.
