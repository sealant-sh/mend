# The guest's socket

A Docker workspace's node talks to its guest over `docker exec` running `mend-guest connect`: two
pipes through the Docker daemon. Every byte goes through three processes on its way, and a local
repository of 82 MiB took 1055 ms to go in that way on a CI runner. The same bytes over a Unix
socket took 328 to 369 ms, against 330 ms for the guest's own work on them alone. So once the
`docker exec` channel is up, the node moves it over a socket the guest dials, and keeps the
`docker exec` relay, idle, as the way back.

## Which way round

The guest connects out to the node. The node listens in the directory it already mounts
read-only into the container at `/run/mend/net` for the proxy (`runtime.docker.NET_DIR`).
Nothing in the workspace can make a socket there, or remove the node's, since the mount is
read-only. A socket of the guest's, which the node connected to, would be in a directory the
workspace writes, where anything running there could make one under the same name first.

## A dial

1. Each dial has a socket of its own, `n<8 hex digits>`, drawn with its word (and drawn again if
   one of that name is there): nine bytes, so the longest directory the runtime takes
   (`MAX_SOCKETS_PATH`) still has room for it within a socket's 107, with the `.new` it is made
   under. The name is no secret; the word is. A node
   often has several connections open to one workspace (the slot, the two ship lanes, the status
   round, the remover, a person's `mend-node exec`), and two dials on one name would break each
   other. The node listens on it only while that dial is expected, with mode 0666: in a rootless
   or remapped Docker the container's root is another uid here. The file's mode never decides who
   is let in. `serve` removes, when it starts and under its lock, any a node that died left there,
   by that pattern only (`runtime.docker.clear_dials`).
2. It draws a word of 32 random bytes and asks the guest, over `docker exec`, to dial
   (`guestproto.Request.Dial { name, word }`). The guest checks the name against that pattern only
   (`guestproto.dial_name_ok`: no slash, nothing else in the directory), connects to
   `/run/mend/net/<name>`, sends the word, serves the protocol on that connection as on any
   client's, and answers `Done`.
3. The node takes connections until it lets one in or the dial's time is up
   (`runtime.docker.let_in`). A dial takes at most a quarter of its connect's own limit for the
   guest's answer and another for the connection, and never more than 3 s each
   (`dial_budget`): a status round that connects within 2 s dials within 500 ms and 500 ms, and
   keeps half its time for its call. For each connection, before it reads anything, it checks
   `SO_PEERCRED` (`runtime.admit`):
   - the uid must be the container's root as this machine sees it, read from the guest's
     `/proc/<pid>/uid_map`;
   - the pid must be the guest's own, the container's PID 1 (`.State.Pid`, from the inspect the
     connect makes anyway).

   Only then does it read the word, waiting at most `WORD_MS` (250 ms), and compare it in
   constant time (`runtime.word_ok`). A connection that fails either check is closed and counted,
   and the wait goes on. One that connects and says nothing costs the wait 250 ms, never the
   whole dial.
4. The listener is closed and its file removed: nothing answers there once the dial is over.
5. The channel's bytes go over the connection it let in (`runtime.Channel.start_socket`, from
   `session.connect`). The relay stays open and idle.

The agent runs as another uid (1000 inside), so it is refused by its uid whatever it sends. Another
process of the container's root has the right uid and the wrong pid, so it is refused too.

## When it falls back

A workspace whose dial did not end with a connection let in stays on `docker exec`, as every
workspace did before. A fallback is never a failure. Each ending is said once for each workspace
and reason, as a `node.dial` record whose `reason` is one of these:

| `reason` | When | Level |
| :--- | :--- | :--- |
| `socket` | the bytes go over the socket, said once its threads run | Info |
| `refused` | connections that were not the guest's came and were closed (said beside how the dial ended) | Warn |
| `unverifiable` | this node cannot tell its peers apart: no pid for them (another pid namespace), or the container's root unmapped here (a node in a user namespace of its own, which sees every peer as the overflow uid) | Warn |
| `old_guest` | the guest is older than the node and does not know `Dial`: it answers `Malformed` under the call's id, and the connection goes on | Warn |
| `no_dial` | the guest could not dial, or did not answer | Warn |
| `no_connection` | the guest dialled, and no connection that was its came within 3 s | Warn |
| `no_socket` | the node could not listen, or could not draw a word | Warn |
| `no_threads` | the socket was let in, and its threads could not start: it is closed | Warn |

A fallback's record says how many fallbacks the node has had since it started (`count`). What it
said is the Docker runtime's own memory, not files: a serving node's memory is exactly "since it
started", a workspace removed is forgotten with it, and a command a person runs (`mend-node exec`)
keeps its own count, never the node's, and says its dials at Debug only
(`BLOOD_LOG=info,node.dial=debug` shows them): its output is the person's, and on a machine where
every dial falls back it would carry the same line each time. `MEND_NODE_GUEST_SOCKET=off` keeps every workspace on
`docker exec`, and dials nothing. A plain session on Docker has no fallback and no refusal at all,
which the local clone's end-to-end test holds it to by name.

## The channel over the socket

`guesthost.Stream` is a pure trait, so the socket's own calls run on two threads of the channel's:
a writer and a reader (`pkg/runtime/src/channel.blood`). `Conn` and every caller stay as they are.

- **Bounded both ways.** What the node sends waits in a queue of 8 pieces. What the guest sends
  waits in a queue of 8 pieces of at most 256 KiB. A side that sends faster than the other reads
  fills the queue, then the socket's buffer, and then waits, as it does on a pipe.
- **It always ends.** `close` tells each thread to stop and closes both queues, which wakes either
  one from a wait on them. A thread waiting on the socket looks again every 100 ms. The reader
  closes the socket only once the writer has ended, so its number is never reused under a thread
  still writing to it. A guest that ends closes the channel: its last bytes are read first, then
  the end, and the next send fails, as after `docker exec` ends.
- **Time limits hold.** A `recv` waits on the queue with the caller's own limit, whatever the
  threads are doing.

`pkg/runtime/src/channel_tests.blood` holds each of these to a test.

## Which connections dial

Every connection to a Docker workspace dials, short ones too: a short connection costs no more over
the socket than on `docker exec` alone. Measured on a CI runner (`measured: what a short connection
costs…`, a `mend-node exec` of `true`, a connect, one call and a close, ten each way, one after
another): a median of 124 ms over the socket, against 129 ms on `docker exec` alone. What a dial
adds (a listen, a round trip for the word, the check of the peer and two threads) is below what
the runs differ by. Were it to cost more than a few ms, only the connections that stay open or
carry bulk (the slot's, the ship lanes') would dial.

## A `Write` the input has no room for

A process's input may hold 1 MiB that it has not read (`MAX_INPUT`). A `Write` past that is now
held, up to four for each process, and answered `Done` once the process has read enough for it
(`take_held`). One held 5 s (`guestproto.HELD_MS`) is answered `InputFull` unwritten, with the rest
held for that process after it: well inside the host's 10 s wait for the answer (`CALL_MS`), so a
host never gives up on a `Write` that then goes in, and no input reaches an agent twice. One whose
client closed is dropped unwritten: its host never read an answer, and sends it again on its next
connection. Before, the guest refused it with `InputFull`, and the host read for 10 ms and asked
again. A fifth held `Write` is still refused with `InputFull`, as an older guest refuses every one,
so a host goes on reading and asking again with either.

## A microVM's guest

A microVM's guest has no dial: its node reaches it through its monitor's vsock socket, where Cloud
Hypervisor and Marrow take `CONNECT <port>` and answer `OK <port>` once the guest accepted. Until
now a relay process of this machine, `mend-guest connect --vsock`, did that and joined its pipes
to the node's. Now the node opens the monitor's socket itself (`runtime.vm.hybrid_open`, within a
quarter of the connect's limit and at most `DIRECT_MS`, 2 s), and the channel's threads move its
bytes as they do a dialled socket's (`Channel.direct`, started by `start_socket`), with no relay.

A guest not listening yet, just after its boot, is tried again every 15 ms within that time
(`hybrid_open_within`). Both monitors say it the same way: once the guest's kernel refuses the
port, they close the connection before any answer. The first connection after a boot is the
slot's, which lasts the session, so it would otherwise run on the relay for no reason, and the
`vm` suite's check of the direct way failed whenever the node came a few milliseconds early. A
guest still not listening once the time is up, or a monitor that does not answer in time or
answers anything but `OK`, is reached through the relay as before, said at Debug (`reason`
`no_direct`); `direct` at Debug says it went the direct way. Nothing needs to be let in: only the node's own user can open the
monitor's socket, in its own directory. `MEND_NODE_GUEST_SOCKET=off` keeps every microVM on its
relay too. A short connection costs the same either way: measured on a CI runner (the `vm` suite's
`measured: a short connection to vm`, ten each way, one after another), a median of 9 ms through
the monitor's socket against 10 ms through the relay, the runs spreading from 4 to 23 ms. What the
direct way gains is one process fewer for each connection, and no extra copy of its bytes through
that process.
