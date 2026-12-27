---
title: Server environment
description:
  Every environment variable the Mend server reads, with its default, and how to set them on the
  Docker install and on Kubernetes.
sidebar:
  order: 2
---

The Mend server (the API, its workers and the web tier) reads its configuration from environment
variables. Most have a default that suits a single machine. A few are checked at start, and a value
that contradicts another refuses to start with a sentence that names it.

The CLI reads its own variables (`MEND_URL`, `MEND_TOKEN`, `MEND_DETACH_KEY`), listed in
[CLI configuration](/reference/cli/#cli-configuration). A workspace's own environment is set per
project, in [Environment variables](/guides/environment-variables/).

## Origins, secrets and processes

| Variable                      | Default                    | What it does                                                                                                                                                                                                                                                                                                                                                      |
| ----------------------------- | -------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `APP_URL`                     | `http://localhost:3105`    | The exact browser origin, with no path or trailing slash. Links use it, cookies are `Secure` when it is `https`, and every workspace gets it as `MEND_ORIGIN`.                                                                                                                                                                                                    |
| `MEND_ALLOWED_ORIGINS`        | `[]`                       | A JSON array of further exact browser origins. No wildcards.                                                                                                                                                                                                                                                                                                      |
| `MEND_TRUSTED_PROXIES`        | empty                      | Comma-separated CIDRs of the proxy hops whose `X-Forwarded-For` entries Mend believes.                                                                                                                                                                                                                                                                            |
| `BETTER_AUTH_SECRET`          | required                   | The secret sign-in sessions are signed with. Required: unset, the server refuses to start unless `NODE_ENV` is `development`.                                                                                                                                                                                                                                     |
| `BETTER_AUTH_TRUSTED_ORIGINS` | unset                      | Must stay unset or empty; any other value refuses to start. Origins come from `APP_URL` and `MEND_ALLOWED_ORIGINS` only.                                                                                                                                                                                                                                          |
| `MEND_MODE`                   | `all`                      | Which halves of the API process run: `all`, `api` (HTTP only) or `worker`. `web` is read as `api`. Any other value stops the server at startup. Every mode runs the session engine, and one database takes one engine: a second server against the same database refuses to start (see [Troubleshooting](/operate/troubleshooting/#the-server-refuses-to-start)). |
| `PORT`                        | `3101` (API), `3105` (web) | The port the process listens on.                                                                                                                                                                                                                                                                                                                                  |
| `MEND_API_URL`                | `http://localhost:3101`    | Web tier: the API it proxies `/api` to.                                                                                                                                                                                                                                                                                                                           |
| `MEND_APP_URL`                | unset                      | Web tier: an app server already running. Unset, the web tier starts its own on `127.0.0.1:3210`.                                                                                                                                                                                                                                                                  |
| `MEND_VERSION`                | `dev`                      | The version `/health` reports and the reassessment gate item compares. Release images set it.                                                                                                                                                                                                                                                                     |

## Database

| Variable                      | Default  | What it does                                                                                                                                              |
| ----------------------------- | -------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `DATABASE_URL`                | required | Mend's Postgres database. Unset, the server refuses to start unless `NODE_ENV` is `development`, when it uses `postgres://mend:mend@localhost:5434/mend`. |
| `MEND_DATABASE_POOL_MAX`      | `6`      | Connections in the pool for Mend's queries.                                                                                                               |
| `MEND_JOBS_POOL_MAX`          | `3`      | Connections in the job queue's (pg-boss) pool.                                                                                                            |
| `MEND_JOBS_ENQUEUE_POOL_MAX`  | `1`      | Connections in the separate pool for keyed enqueues. Must be a positive integer.                                                                          |
| `MEND_AUTH_DATABASE_POOL_MAX` | `3`      | Connections in the sign-in (Better Auth) pool.                                                                                                            |

Mend also holds one connection for `LISTEN` and one for its engine lock, so the caps above total 15
per server instance at full load. They must fit under the Postgres server's `max_connections`
together with Sealant's pools when both databases share a server. See
[Troubleshooting](/operate/troubleshooting/#the-database-runs-out-of-connections).

Keyed enqueues use this separate pool to exclude concurrent live jobs with the same name and key.
Connection acquisition and each SQL query have a five-second timeout. This is a per-query limit, not
a deadline for the whole enqueue operation. Queued, active and retrying jobs hold the key;
completed, failed and cancelled jobs release it. Existing queues and pending jobs remain in place.
Upgrade every producer before relying on the guarantee across instances; older versions can still
enqueue duplicates during a rolling deployment.

## Sealant

| Variable              | Default                 | What it does                                                                          |
| --------------------- | ----------------------- | ------------------------------------------------------------------------------------- |
| `SEALANT_BASE_URL`    | `http://localhost:8080` | The Sealant API Mend calls.                                                           |
| `SEALANT_SERVICE_KEY` | unset                   | The service key Mend presents to Sealant. `SEALANT_API_KEY` is read when it is unset. |

## Store and capture

| Variable                                     | Default                      | What it does                                                                                                                                                         |
| -------------------------------------------- | ---------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `MEND_STORE_ROOT`                            | `~/.config/mend/store`       | The store directory: bare repositories, the runner cache, references. Follows `XDG_CONFIG_HOME`.                                                                     |
| `MEND_KEYS_ROOT`                             | `~/.config/mend/keys`        | Where Mend keys (`mend keys init`) are kept.                                                                                                                         |
| `MEND_SESSION_STORE`                         | `captured`                   | `captured` ships each session's work to the bucket. `colocated` is deprecated and logs a warning at start.                                                           |
| `MEND_BLOB_STORE`                            | `<store root>/_blobs`        | The capture store's bucket: `dir:///absolute/path`, or `s3://<bucket>?endpoint=<url>&region=<name>&forcePathStyle=<bool>`.                                           |
| `MEND_BLOB_STORE_PUBLIC_URL`                 | unset                        | The bucket endpoint presigned URLs name, when workspaces reach it at another address than Mend does. Unset, they name the endpoint in `MEND_BLOB_STORE`.             |
| `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY` | unset                        | Credentials for an `s3://` bucket, read through the AWS SDK's default credential chain.                                                                              |
| `MEND_CAPTURE_MULTIPART_THRESHOLD`           | `16777216` (16 MiB)          | Captures at or above this size upload in parts.                                                                                                                      |
| `MEND_CAPTURE_MULTIPART_PART_SIZE`           | `16777216` (16 MiB)          | The size of one part. At least 5 MiB, S3's minimum.                                                                                                                  |
| `MEND_CAPTURE_BYTE_QUOTA_FLOOR`              | `8589934592` (8 GiB)         | The smallest byte quota a session gets for its captures.                                                                                                             |
| `MEND_CAPTURE_REQUIRE_SIZES`                 | `false`                      | `true` refuses a capture upload that does not declare its size. Part of the multi mode gate.                                                                         |
| `MEND_CAPTURE_MANIFEST_FORMAT`               | `2`                          | `2` lets executors that read it ship a capture's directories in a few packs; `1` makes them write one object per directory again. Captures in either format restore. |
| `MEND_RUN_DIR`                               | `<store root>/_run/sessions` | Where per-session run directories live.                                                                                                                              |

An executor that dies between its parts and the completing request leaves an open multipart upload.
Mend's hourly retention pass aborts it; give a real bucket an `AbortIncompleteMultipartUpload` rule
after one day as well, for the hours Mend is down (see
[Deploy on Kubernetes](/operate/deploy-kubernetes/#step-2-make-the-bucket)).

To roll executors back to a sealantd that predates dir packs, set `MEND_CAPTURE_MANIFEST_FORMAT=1`
and restart Mend first, then keep the newer sealantd running until every session you mean to keep
has written a capture since (a stop writes one). `1` changes what executors write next; it does not
rewrite captures already written. An older executor asked to resume a session whose latest capture
still holds dir packs is refused before it touches the worktree (`manifest-format`), and the session
resumes on a sealantd that reads them.

## Stops and idle sessions

A stop, an idle stop, a relaunch and a replacement ahead of the platform's cap all drain first: Mend
flushes the executor's captures, reads what is left and repeats until nothing is, with no short
deadline. Meanwhile the session reads `stopping · saving · 3 left` and its workspace stays up. The
worktree lease is released only once the platform reports the workspace gone.

| Variable                                        | Default         | What it does                                                                                                                                                                                                                                                                                                                                                                                                                            |
| ----------------------------------------------- | --------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `MEND_CAPTURE_DRAIN_STALL_SECONDS`              | `600`           | A drain that moves nothing for this long reads `not saved · 3 pending · workspace kept`, and its owner's phone is told once. The workspace is kept and tried again after 10 s, doubling to 5 min while nothing changes, and at once when something does.                                                                                                                                                                                |
| `MEND_EXECUTOR_MAX_SECONDS`                     | unset (unknown) | The platform's cap on one executor, counted from its start. Set, Mend starts a planned drain and a replacement at the deadline less the two values below. Unset, a replacement starts at 7 h 30, which fits an 8 h cap only. Set it to the MicroVM runtime's maximum duration on AWS.                                                                                                                                                   |
| `MEND_CAPTURE_DRAIN_ESTIMATE_SECONDS`           | `300`           | How long a planned drain is given before that deadline.                                                                                                                                                                                                                                                                                                                                                                                 |
| `MEND_EXECUTOR_DEADLINE_MARGIN_SECONDS`         | `300`           | A further margin before that deadline.                                                                                                                                                                                                                                                                                                                                                                                                  |
| `MEND_PROTOCOL_IDLE_STOP_MINUTES`               | `15`            | Minutes an idle conversation session, and on Boat an idle terminal session, waits before Mend stops it the way Stop does. `0` turns the idle stop off. What counts as idle is in [When Boat VMs stop](/operate/boat/#when-boat-vms-stop).                                                                                                                                                                                               |
| `SEALANT_DOCKER_CAPTURE_STOP_GRACE_SECONDS`     | `3600`          | Read by the Sealant worker. How long a planned stop of a Docker capture workspace waits for the executor's final flush; Sealant passes it to `docker stop -t`.                                                                                                                                                                                                                                                                          |
| `SEALANT_DOCKER_CONTAINER_STOP_TIMEOUT_SECONDS` | `60`            | Read by the Sealant worker. The stop timeout of a workspace container for any other stop: a plain `docker stop`, or dockerd's own shutdown. See [Docker hangs on start](/operate/troubleshooting/#docker-hangs-on-start-after-a-restart-or-upgrade).                                                                                                                                                                                    |
| `SEALANT_DOCKER_WORKSPACE_MEMORY_LIMIT`         | `auto`          | Read by the Sealant worker. The memory limit of each session's workspace container: `auto` (half of the Docker host's memory, at least 2 GiB, at most 16 GiB, never above three quarters of the host), `none`, or a size such as `4g`, `4096m` or `4GiB`, at least `64m`. At the limit the kernel stops a process inside that workspace, and the session says so. `mend server setup --workspace-memory` sets it on the Docker install. |
| `SEALANT_DOCKER_SERVICE_MEMORY_LIMIT`           | `auto`          | Read by the Sealant worker. The same for each workspace's Docker service: `auto` is a quarter of the host, at least 1 GiB, at most 8 GiB, never above half. `mend server setup --workspace-docker-memory` sets it on the Docker install.                                                                                                                                                                                                |

Only the owner's **Discard unsaved and stop** ends a session with captures pending, and the
organization's audit log records it.

## Session channel

Workspaces reach their session over a mounted Unix socket by default, or over a network channel when
`MEND_SESSION_ENDPOINT_LISTEN` is set.

| Variable                         | Default                                                  | What it does                                                                                                                                                                                                                                                                                                                                                                                   |
| -------------------------------- | -------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `MEND_SESSION_RUNTIME`           | Docker installs: `docker`; Kubernetes: sealant selection | Where an organization's new session workspaces run until its owner chooses: `docker`, `host-vm` or `boat`. Saved by `mend server setup --session-runtime`, which takes all three; with no flag, setup chooses on a fresh install ([Host VM workspaces](#host-vm-workspaces)). Existing worktrees keep their choice. Boat requests are explicit and refused if unavailable; no Docker fallback. |
| `MEND_SESSION_RUNTIMES`          | unset: the one runtime `MEND_SESSION_RUNTIME` names      | The runtimes organizations may choose among, comma separated, from `docker`, `host-vm` and `boat`, such as `docker,boat`. `MEND_SESSION_RUNTIME` must be one of them; unset, it is the first. Saved by `mend server setup --session-runtimes`.                                                                                                                                                 |
| `MEND_DEPLOYMENT_MODE`           | `local`                                                  | `local` or `kubernetes`. In `kubernetes`, the session engine refuses to start without a network channel.                                                                                                                                                                                                                                                                                       |
| `MEND_SESSION_ENDPOINT_LISTEN`   | unset                                                    | `host:port` the network session channel listens on.                                                                                                                                                                                                                                                                                                                                            |
| `MEND_SESSION_ENDPOINT_URL`      | unset                                                    | The address workspaces use to reach the channel. Required with `MEND_SESSION_ENDPOINT_LISTEN`.                                                                                                                                                                                                                                                                                                 |
| `MEND_SESSION_ENDPOINT_TLS_CERT` | unset                                                    | The channel's certificate file. Set with `MEND_SESSION_ENDPOINT_TLS_KEY`, and the URL must then be `https`.                                                                                                                                                                                                                                                                                    |
| `MEND_SESSION_ENDPOINT_TLS_KEY`  | unset                                                    | The channel's private key file.                                                                                                                                                                                                                                                                                                                                                                |
| `MEND_SESSION_ENDPOINT_CA_FILE`  | unset                                                    | PEM roots workspaces verify the channel's certificate against, when a private CA signed it.                                                                                                                                                                                                                                                                                                    |
| `MEND_BLOB_STORE_CA_FILE`        | unset                                                    | PEM roots workspaces verify the bucket's certificate against.                                                                                                                                                                                                                                                                                                                                  |
| `MEND_EXECUTOR_NETWORK`          | unset                                                    | `private` states that executors reach the channel and the bucket over a network you control, so plain HTTP may be dialled. The only accepted value.                                                                                                                                                                                                                                            |

## Tenancy, git and services

| Variable                         | Default                  | What it does                                                                                                                                                                                                                                                                                                                                                                                               |
| -------------------------------- | ------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `MEND_TENANCY`                   | `single`                 | `single` or `multi`. `mend server setup` and the Nix module write `multi` on a fresh install; an install that never set it stays `single`. `multi` refuses to start while the multi mode gate has open items (`mend operator gate`), except `operator-present` before the first account exists.                                                                                                            |
| `MEND_ORGANIZATION_CREATION`     | `operator`               | Who creates organizations in `multi`. `operator` leaves it to accounts holding the operator role, who create one in the web app (and own it) or with `mend operator org create`; `anyone` lets every signed-in person create one and become its owner. `single` has one organization whatever this says.                                                                                                   |
| `MEND_SOURCE_POLICY`             | `operator`               | Where Mend's own git (adoption, reference repositories, dotfiles) may reach. `operator` allows private networks and never the metadata service. `tenant` refuses private, reserved and local addresses and `git://`, and pins git to the address it checked. The multi mode gate asks for `tenant` only with `MEND_EXPOSURE=public`: several organizations on one Mend belong to one business.             |
| `MEND_SOURCE_ALLOWED_HOSTS`      | empty                    | Comma-separated host names or CIDRs on a private network that the `tenant` policy may still reach. Loopback and the metadata service can never be allowed.                                                                                                                                                                                                                                                 |
| `MEND_GIT_TRANSPORT_BIND_ORIGIN` | `true`                   | A workspace's git transport signs fetches only for its project's remote host, and pushes only to its project's own repository. `false` lets it sign for any remote.                                                                                                                                                                                                                                        |
| `MEND_SERVICE_HOSTS`             | `127.0.0.1`              | Comma-separated literal IP addresses supervised Service listeners bind. Wildcard and public addresses are refused. Anything but loopback opens a multi mode gate item.                                                                                                                                                                                                                                     |
| `MEND_SERVICE_PORT_MIN`          | `43100`                  | The lowest port a Service listener takes.                                                                                                                                                                                                                                                                                                                                                                  |
| `MEND_SERVICE_PORT_MAX`          | `43999`                  | The highest port a Service listener takes.                                                                                                                                                                                                                                                                                                                                                                 |
| `MEND_HARNESS_LAYOUT`            | `person`                 | `person` gives each person their own Linux user and home in a workspace, for worktrees with no layout yet; `shared` keeps them on one shared home (and keeps Hot sessions' standbys). Unset or empty is `person`; any other value refuses to start. A worktree that has run `person` stays `person`. `mend server setup` has no flag for it. See [Per-person workspaces](/operate/per-person-workspaces/). |
| `MEND_GITHUB_API_URL`            | `https://api.github.com` | GitHub's REST API, which Mend asks for a person's organizations and repositories with their own connected GitHub login. Set it to GitHub Enterprise Server's API, such as `https://github.example.com/api/v3`.                                                                                                                                                                                             |

## Cloud metadata guard

| Variable                             | Default                                         | What it does                                                                                                                                                                                                     |
| ------------------------------------ | ----------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `SEALANT_DOCKER_NETWORK_GUARD_IMAGE` | the Mend image's pinned `busybox:1.37@sha256:…` | The image the Sealant worker runs in each workspace to refuse the cloud metadata address. Set by the Mend image; `mend server setup` preloads the same image (its `dev.sealant.mend.network-guard-image` label). |

## Workspace networks

On the Docker install each workspace gets a `/28` network of its own, carved from one range, behind
a guard that refuses the private ranges, link-local addresses, the metadata addresses and the host's
public addresses. A workspace reaches neither Postgres, Garage's admin port nor another workspace.
Workspaces no longer join `mend_default`, the Compose project's network, and nothing of it joins
theirs. A workspace reaches Mend through two Unix sockets Mend serves in the workspace's own
directory of the `mend-control` volume (`MEND_EXECUTOR_CONTROL_ROOT`, which the bundle sets):
`capture.sock`, for its captures and the object store's presigned requests, and `session.sock`, for
the session channel. A restart or upgrade of Mend serves them again for every workspace still
running. A workspace kept for recovery has `capture.sock` alone.

The compose file reads these from the `.env` beside it. `mend server setup` writes none of them, so
its installs keep the defaults; set them as in
[Set them on the Docker install](#set-them-on-the-docker-install).

| Variable                               | Default                              | What it does                                                                                                                                                                                                                                                |
| -------------------------------------- | ------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `MEND_WORKSPACE_EGRESS_SUBNETS`        | `10.233.0.0/16`                      | The IPv4 range workspace networks are carved from, as `SEALANT_DOCKER_WORKSPACE_EGRESS_SUBNETS`. Needs Docker Engine 25 or newer. Sealant removes a workspace's network only under the setting it was made with, so change it only while no workspace runs. |
| `MEND_OPERATOR_ALLOWED_PRIVATE_EGRESS` | empty                                | Comma-separated private addresses and blocks, IPv4 or IPv6, that workspaces may still reach behind the guard, such as a company registry or a database in the same network. Mend also reads it as the most an Access policy may allow. Empty allows none.   |
| `MEND_HOST_PUBLIC_IPS`                 | empty, which sealant reads as `auto` | Comma-separated public addresses of the host the guard refuses, and `auto` for the ones on its interfaces. A cloud host's public address behind 1:1 NAT is on no interface, so list it beside `auto`: `auto,203.0.113.7`. `none` reads none.                |

The Mend container hands the worker the two address lists under sealant's names
(`SEALANT_OPERATOR_ALLOWED_PRIVATE_EGRESS`, `SEALANT_HOST_PUBLIC_IPS`), and only when they are set.
`SEALANT_DOCKER_WORKSPACE_MIRROR_CONTAINERS` names what joins each workspace network, as
`container:alias`, comma separated: each mirror when it runs, and nothing else. The Sealant API
reaches each workspace's egress proxy through the control sockets' directory, to apply a policy
change or a revoked secret to a running workspace.

### Host VM workspaces

`host-vm` boots each workspace in a virtual machine of its own on this server's KVM. It needs one
more Compose file, `compose.host-vm.yaml`, merged after `compose.v2.yaml`. The overlay mounts two
volumes, `mend-vm-images` (base disks, one per workspace image) and `mend-vm-data` (each VM's data
disk), at `/var/lib/mend/vm-images` and `/var/lib/mend/vm-data`, and adds both roots to
`SEALANT_DOCKER_VOLUME_MAPPINGS`. Compose makes the volumes; setup claims neither.
`MEND_VM_IMAGES_VOLUME_NAME` and `MEND_VM_DATA_VOLUME_NAME` rename them. Without the overlay, the
bundle maps the store and the control sockets only, as before.

When the saved config's session runtimes name `host-vm`, `mend server setup` writes the overlay into
the install's generation, and every start, restart and upgrade runs it. A Compose install you run
yourself adds it by hand:

```sh
docker compose -f compose.v2.yaml -f compose.host-vm.yaml up -d
```

When `MEND_SESSION_RUNTIMES` or `MEND_SESSION_RUNTIME` names `host-vm`, the Mend container hands the
worker `SEALANT_HOST_VM_IMAGE_DIR` and `SEALANT_HOST_VM_DATA_DIR`. It refuses to start when
`host-vm` is named without the overlay's two mappings, or when
`SEALANT_DOCKER_WORKSPACE_EGRESS_SUBNETS` is unset: each VM runs behind an egress proxy on a network
of its own.

#### What setup chooses

On a fresh install, when neither `--session-runtime` nor `--session-runtimes` is given,
`mend server setup` looks at this server's KVM and saves what it found. An install that exists keeps
the runtimes it has, even one that never saved any: it stays on Docker until you offer more with
`--session-runtimes`.

- When the Mend it sets up predates host-vm (Mend 0.37.0-next.1748 is the first with it, and every
  later next build, preview and release has it), it offers `docker` alone without looking, such as
  `Observed: Mend 0.36.0 predates host-vm (the first Mend with it is 0.37.0-next.1748) — offering docker runtime (shared Linux kernel; no per-workspace VM isolation)`.
  An older image refuses `compose.host-vm.yaml` at start.
- On a Linux host with `/dev/kvm`, it runs the pinned vm-runner's `--self-test` through Docker (KVM,
  `/dev/net/tun`, nftables, Landlock and Cloud Hypervisor), then creates and removes an internal
  network with `com.docker.network.bridge.gateway_mode_ipv4=isolated`, which needs Docker Engine 28
  or newer. When both pass, it offers `host-vm` and `docker`, and new organizations start on
  `host-vm`:
  `Observed: this server's KVM passed the vm-runner self-test — offering host-vm (a virtual machine of its own per workspace) and docker; new organizations start on host-vm`.
- Otherwise it offers `docker` alone and says why, such as
  `Observed: /dev/kvm unavailable — offering docker runtime (shared Linux kernel; no per-workspace VM isolation)`.
  A failed check is named in the same place. macOS has no `/dev/kvm` for Docker's containers.

A saved choice is kept as it is, whatever a later run observes. Either flag wins over the choice and
skips the look, except that a flag naming `host-vm` runs the same checks, and setup refuses it,
changing nothing, with what it observed when one fails, or when the Mend it sets up predates
host-vm. The guide runs the checks before its questions, and its "Where can sessions run?" offers
host-vm and Docker where they passed. Pressing Enter there keeps what the server runs now.

#### Keep VM disks apart from the server's data

Each VM's data disk lives in `mend-vm-data`. A workspace VM that fills it fills the filesystem it
sits on, so when that is also where Postgres (`mend_mend-postgres`) or Garage (`mend-garage`) keeps
its data, they can run out of space. When the config names `host-vm`, each setup run compares the
volumes' filesystems on the Docker host (a bind volume's device, a volume's mountpoint, or Docker's
data root for one Compose has not made yet) and warns when they share one:

```text
Warning: mend-vm-data shares one filesystem with mend_mend-postgres (and mend-garage). A workspace VM that fills its disk can leave Postgres and Garage without space. To move mend-vm-data to a filesystem of its own: https://docs.mend.run/reference/server-environment/#keep-vm-disks-apart-from-the-servers-data
```

The warning never stops setup, and setup says when it could not check (a volume on another driver,
or `stat` failing). A filesystem quota on the directory Docker keeps the volume in also bounds it.
Docker cannot move a volume once it exists, so the steps depend on whether it does yet.

**Before the first setup that offers `host-vm`.** Create `mend-vm-data` yourself, as a local bind
volume on the filesystem you set aside, then run `mend server setup`. Compose uses the volume it
finds under that name, and warns that it did not create it; that is expected. The directory can stay
owned by root: Mend's worker makes each VM's disk for the runner's uid, 65532, itself.

```sh
sudo mkdir -p /srv/mend-vm-data   # on the filesystem of its own
docker volume create --driver local --opt type=none --opt o=bind --opt device=/srv/mend-vm-data mend-vm-data
mend server setup
```

**After Compose has created it.** `docker volume create mend-vm-data` with new options then does
nothing: the volume already exists, and setup warns again. Move it by hand, keeping the data disks
of stopped workspaces, which hold their work:

1. In Mend, stop every `host-vm` session, then run `mend server stop`.
2. `docker ps -a --filter volume=mend-vm-data` lists what still uses the volume. Remove the Mend
   container it lists with `docker rm <name>`; `mend server start` creates it again. A workspace's
   container in the list belongs to a session still running: start Mend, stop that session, and
   begin again.
3. Copy the volume's contents to the new filesystem, keeping owners, modes and sparse disks:

   ```sh
   sudo mkdir -p /srv/mend-vm-data
   sudo cp -a --sparse=always "$(docker volume inspect --format '{{.Mountpoint}}' mend-vm-data)/." /srv/mend-vm-data/
   ```

4. Remove the volume and create it again on the new filesystem:

   ```sh
   docker volume rm mend-vm-data
   docker volume create --driver local --opt type=none --opt o=bind --opt device=/srv/mend-vm-data mend-vm-data
   ```

5. `mend server start`. The next `mend server setup` checks the filesystems again and no longer
   warns.

## Package and image mirrors

`mend server setup` sets these from the install's mirrors; see [npm mirror](/operate/npm-mirror/)
and [Docker mirror](/operate/docker-mirror/). The `SEALANT_DOCKER_*` variables are read by the
Sealant worker that runs inside the Mend container.

| Variable                                   | Default | What it does                                                                                                                                                                                        |
| ------------------------------------------ | ------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `MEND_NPM_MIRROR_URL`                      | unset   | The npm mirror's origin, such as `http://npm-mirror:4873/`. Each session's dependency install goes through it when nobody set a registry or a login for registry.npmjs.org, and the mirror answers. |
| `SEALANT_DOCKER_REGISTRY_MIRRORS`          | unset   | Comma-separated http(s) origins every session's Docker daemon asks first for a Docker Hub image. The daemon falls back to Docker Hub when one fails.                                                |
| `SEALANT_DOCKER_REGISTRY_MIRROR_CONTAINER` | unset   | The container serving those mirrors, which Sealant connects to each session's Docker network, such as `mend-docker-mirror`.                                                                         |

The mirrors' own settings live in the install's `server.env`: `MEND_NPM_MIRROR_MAX_SIZE` and
`MEND_DOCKER_MIRROR_MAX_SIZE` (their caps), and `MEND_DOCKER_HUB_USERNAME` and
`MEND_DOCKER_HUB_TOKEN` when the Docker mirror has a Docker Hub login. Only the mirrors' containers
read them.

## Workspace images

Read by the Sealant worker that runs inside the Mend container, which removes workspace images no
workspace runs from once an hour. `mend server setup --workspace-image-keep` and
`--workspace-image-min-age` set them; see
[How long the server keeps workspace images](/guides/workspace-images/#how-long-the-server-keeps-workspace-images).

| Variable                         | Default | What it does                                                                                           |
| -------------------------------- | ------- | ------------------------------------------------------------------------------------------------------ |
| `WORKSPACE_IMAGE_RETAINED_PLANS` | `10`    | How many of the most recently built image definitions keep their newest image with no workspace on it. |
| `WORKSPACE_IMAGE_MIN_AGE_HOURS`  | `168`   | An image built within this many hours is never removed, whatever the count says.                       |

## Exposure

See [Exposure and the public gate](/operate/exposure/) for what each item means.

| Variable                    | Default    | What it does                                                                                                                                                                                                                                                                                       |
| --------------------------- | ---------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `MEND_EXPOSURE`             | `private`  | How the instance is reached, as you declare it: `loopback`, `private` or `public`. `public` refuses to start while an observable gate item is open.                                                                                                                                                |
| `MEND_EXPOSURE_DECLARED`    | empty      | Comma-separated gate items you verified from outside: `core-private`, `edge-tls`, `workspace-ssh`, `t3code-gateway`. Any other name refuses to start.                                                                                                                                              |
| `MEND_SSH_PUBLISHED`        | unset      | Where workspace SSH is published apart from the web port, `<address>:<port>` (`mend server setup --ssh-bind`). The gate's `workspace-ssh` item reads it.                                                                                                                                           |
| `MEND_EXPOSURE_REASSESSED`  | unset      | The version you recorded an independent security reassessment of. It counts only while it equals `MEND_VERSION`.                                                                                                                                                                                   |
| `MEND_URL_BEARERS`          | `accept`   | `accept` still reads a bearer from `?token=` on a socket URL and logs it; `refuse` answers 400.                                                                                                                                                                                                    |
| `MEND_T3_GATEWAY_ENABLED`   | unset      | `true` enables the [t3code gateway](/integrations/t3code/) in the Mend container, on 3120; whether it answers, `mend server status` says. `mend server setup --t3-gateway` sets it and publishes the port where Mend's web port is. While it is enabled, the exposure gate lists `t3code-gateway`. |
| `MEND_T3_GATEWAY_PUBLISHED` | unset      | Where the gateway's port is published, `<address>:<port>`; `mend server setup` writes it. The gate's `t3code-gateway` item reads it: on loopback it is observed, anywhere else open until declared.                                                                                                |
| `MEND_T3_GATEWAY_URL`       | unset      | The address a T3 Code client enters in its Remote link: `http://<host>:3120`, or `https://<host>` when the edge serves it (`--t3-gateway-origin`). `mend pair` and `mend doctor` show it.                                                                                                          |
| `MEND_ERROR_DETAIL`         | `redacted` | `verbose` turns off the scrubbing of error responses, for debugging a private instance.                                                                                                                                                                                                            |

## Budgets

`0` turns one budget off, and the public exposure gate needs all of them on. What each bounds is in
[Budgets](/operate/exposure/#budgets).

| Variable                                          | Default    |
| ------------------------------------------------- | ---------- |
| `MEND_BUDGET_BODY_BYTES`                          | `1048576`  |
| `MEND_BUDGET_UPLOAD_BODY_BYTES`                   | `25165824` |
| `MEND_BUDGET_FRAME_BYTES`                         | `1048576`  |
| `MEND_BUDGET_ADDRESS_REQUESTS_PER_MINUTE`         | `1200`     |
| `MEND_BUDGET_CREDENTIAL_REQUESTS_PER_MINUTE`      | `1200`     |
| `MEND_BUDGET_SIGN_IN_ATTEMPTS_PER_MINUTE`         | `20`       |
| `MEND_BUDGET_ACCOUNT_LIVE_SESSIONS`               | `24`       |
| `MEND_BUDGET_ORGANIZATION_LIVE_SESSIONS`          | `120`      |
| `MEND_BUDGET_ACCOUNT_LAUNCHES_IN_FLIGHT`          | `4`        |
| `MEND_BUDGET_BUNDLE_BYTES`                        | `67108864` |
| `MEND_BUDGET_HANDOFF_FILE_BYTES`                  | `8388608`  |
| `MEND_BUDGET_ACCOUNT_HANDOFFS_IN_FLIGHT`          | `2`        |
| `MEND_BUDGET_CONVERSATION_BYTES`                  | `67108864` |
| `MEND_BUDGET_ACCOUNT_ORIGIN_CHECKS_PER_MINUTE`    | `30`       |
| `MEND_BUDGET_ACCOUNT_EVENT_STREAMS`               | `12`       |
| `MEND_BUDGET_ACCOUNT_CONVERSATION_STREAMS`        | `24`       |
| `MEND_BUDGET_ACCOUNT_LOG_STREAMS`                 | `24`       |
| `MEND_BUDGET_ACCOUNT_TERMINALS`                   | `24`       |
| `MEND_BUDGET_ACCOUNT_TUNNELS`                     | `24`       |
| `MEND_BUDGET_ACCOUNT_KEY_BRIDGES`                 | `4`        |
| `MEND_BUDGET_ACCOUNT_SCREEN_VIEWERS`              | `8`        |
| `MEND_BUDGET_SCREEN_VIEWERS`                      | `16`       |
| `MEND_BUDGET_ACCOUNT_RAW_READS`                   | `128`      |
| `MEND_BUDGET_RAW_READS`                           | `512`      |
| `MEND_BUDGET_ADDRESS_PREVIEW_REQUESTS_PER_MINUTE` | `12000`    |
| `MEND_BUDGET_ACCOUNT_PREVIEW_CONNECTIONS`         | `48`       |
| `MEND_BUDGET_ACCOUNT_PREVIEW_STARTS_IN_FLIGHT`    | `4`        |
| `MEND_BUDGET_ACCOUNT_PREVIEW_STARTS_PER_MINUTE`   | `4`        |
| `MEND_BUDGET_ACCOUNT_EMBED_LINKS_PER_MINUTE`      | `20`       |
| `MEND_BUDGET_ACCOUNT_EMBED_GRANTS`                | `50`       |
| `MEND_BUDGET_ADDRESS_EMBED_REDEEMS_PER_MINUTE`    | `30`       |

## Slack

A Slack app's tokens are stored per organization when an owner connects it, not in the environment.
See [Slack](/integrations/slack/).

| Variable                         | Default | What it does                                                                                                                                                         |
| -------------------------------- | ------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `MEND_SLACK_EVENTS_PER_MINUTE`   | `120`   | Events one Slack app may deliver per minute, per worker process. `0` turns the limit off.                                                                            |
| `MEND_SLACK_INFERENCES_PER_HOUR` | `60`    | Thread readings one organization may run per hour, per worker process. Past it, Mend picks the project from the defaults without inference. `0` turns the limit off. |

## Inference

Mend uses inference on the connected accounts of the person it works for, through Sealant. It ships
no model keys. Naming a session, reading a request and reading a Slack thread run on the first of
the person's Claude, Codex and Antigravity logins that works. The walkthrough, `Read this change`
and suggested fixes need a Claude login.

| Variable                                  | Default                 | What it does                                                                      |
| ----------------------------------------- | ----------------------- | --------------------------------------------------------------------------------- |
| `MEND_INFERENCE_CLAUDE_ACCOUNT`           | unset                   | The connected Claude account inference uses. Unset, the person's default account. |
| `MEND_INFERENCE_CODEX_ACCOUNT`            | unset                   | The same for Codex.                                                               |
| `MEND_INFERENCE_ANTIGRAVITY_ACCOUNT`      | unset                   | The same for Antigravity.                                                         |
| `MEND_INFERENCE_NAMING_MODEL_CLAUDE`      | `claude-haiku-4-5`      | The model that names sessions, on a Claude account.                               |
| `MEND_INFERENCE_NAMING_MODEL_CODEX`       | `gpt-5.6-luna`          | The same, on a Codex account.                                                     |
| `MEND_INFERENCE_NAMING_MODEL_ANTIGRAVITY` | `gemini-4-hydrogen-low` | The same, on an Antigravity account.                                              |
| `MEND_INFERENCE_INTENT_MODEL_CLAUDE`      | `claude-haiku-4-5`      | The model that reads whether a request asked for a change, for automatic landing. |
| `MEND_INFERENCE_INTENT_MODEL_CODEX`       | `gpt-5.6-luna`          | The same, on a Codex account.                                                     |
| `MEND_INFERENCE_INTENT_MODEL_ANTIGRAVITY` | `gemini-4-hydrogen-low` | The same, on an Antigravity account.                                              |
| `MEND_INFERENCE_SLACK_MODEL_CLAUDE`       | `claude-haiku-4-5`      | The model that reads a Slack thread for its project and intent.                   |
| `MEND_INFERENCE_SLACK_MODEL_CODEX`        | `gpt-5.6-luna`          | The same, on a Codex account.                                                     |
| `MEND_INFERENCE_SLACK_MODEL_ANTIGRAVITY`  | `gemini-4-hydrogen-low` | The same, on an Antigravity account.                                              |

When Antigravity no longer offers the model named here, Mend uses Antigravity's own default.

## Remote workspace endpoints

Workspaces on another machine need public HTTPS addresses for Mend's session channel and capture
bucket. Set them together, without editing Compose:

```sh
mend server setup --yes \
  --session-endpoint-url https://mend.example.com:8443 \
  --blob-store-public-url https://mend.example.com:10000
```

This writes `compose.remote-endpoints.yaml` beside the install's Compose file. The session channel
listens on `127.0.0.1:13106` on the host, forwarded to Mend's port 3106. Garage listens on
`127.0.0.1:13900`, forwarded to its port 3900. Use `--session-endpoint-port` and `--blob-store-port`
to choose different host ports. The listeners stay on loopback regardless of `--bind`.

Configure your TLS proxy or Tailscale Funnel separately. It must forward the first HTTPS origin to
`127.0.0.1:13106` and the second to `127.0.0.1:13900`. The session channel needs streaming HTTP and
WebSockets; Garage needs its requests, paths and queries forwarded unchanged. Keep Garage's admin
and RPC ports private. Setup does not create forwarding, change DNS, or verify reachability from a
remote workspace. Check both endpoints from that network before starting a session.

The addresses apply to every new workspace, including local Docker workspaces. They must also be
reachable from Mend's containers. The generated overlay clears `MEND_EXECUTOR_NETWORK=private` so
workspaces verify TLS for these endpoints. Capture storage inside Mend still uses Garage's internal
address and existing credentials.

The setting survives setup reruns and upgrades. `mend server setup --yes --no-remote-endpoints`
removes the host listeners and restores the internal Docker addresses for new workspaces. Existing
workspaces keep the addresses they were launched with, so keep their forwarding available until they
stop. This setting alone does not set up Boat.

## Where sessions run

The operator declares where sessions may run on the server, and each organization's owner chooses
among those places for the organization's new sessions. There are three: `docker`, a container on
this server's Docker; `host-vm`, a virtual machine of its own per workspace on this server's KVM
([Host VM workspaces](#host-vm-workspaces)); and `boat`, remote VMs ([Boat](#boat)). On Docker
server installs, `mend server setup` asks where sessions can run: Docker, Boat, Docker and Boat, or,
where this server's KVM passed setup's checks, host-vm and Docker. On a fresh install with no flag
naming a runtime, setup chooses by itself: host-vm and Docker where those checks pass, Docker
otherwise ([What setup chooses](#what-setup-chooses)). An install that exists keeps what it offers.
With one place, every organization's sessions run there, as before organizations could choose. With
several, an organization's owner picks among them in the organization's **Settings → Runtime**, and
an organization that has not picked gets the server's default. Members see the choice and cannot
change it.

Declare it with flags as well. `mend server setup --yes --session-runtime boat` runs every
organization's new sessions on Boat. `mend server setup --yes --session-runtimes docker,boat` offers
both (`host-vm,docker` offers this server's KVM and Docker), and `--session-runtime` then names the
default an organization gets until it chooses. The choices are saved across setup reruns, restarts
and upgrades, and written to `server.env` as `MEND_SESSION_RUNTIMES` and `MEND_SESSION_RUNTIME`. An
organization cannot choose a place the server does not offer. When the operator stops offering the
place an organization chose, its new sessions run on the server's default.

Kubernetes deployments with no `MEND_SESSION_RUNTIME` and no `MEND_SESSION_RUNTIMES` keep sealant's
automatic runtime selection. Their organizations see "Sealant picks" and have nothing to choose.
Setting either variable explicitly requires exactly those runtimes, including on Kubernetes.
Existing installs keep their current behavior without configuration changes.

Each new worktree keeps the choice it was created with, including after stop and resume. Existing
worktrees keep their runtime path. What each runtime can run is Sealant's to say: Mend reads it and
shows a choice the organization's runtime cannot run as unavailable, refuses saving it, and starts a
new project on an environment that runtime can run. Existing projects keep their environments. See
[Boat's limits](/operate/boat/#limits) for what Sealant reports for Boat.

### Boat

Naming Boat with `--session-runtime` or `--session-runtimes` turns it on, with the two public
addresses described in [Remote workspace endpoints](#remote-workspace-endpoints) and no Boat key.
Setup refuses Boat without the addresses, and a Boat session never starts on Docker instead. Each
organization's owner connects the organization's own Boat key on its **Settings → Boat** page, or
with `mend boat connect`; Sealant keeps those keys sealed, not `server.env`.
[Run sessions on Boat](/operate/boat/) walks through the whole setup. Boat sessions bypass the
server's npm and Docker mirrors; local Docker sessions keep using them. When new organizations get
Boat, the server's default environment is Ubuntu until its operator saves another.

These are the Boat settings of a Docker install. Setup writes each one; a hand edit of `server.env`
is refused.

| Setting                           | Where it comes from                                                          | What it is                                                                                                                                                                  |
| --------------------------------- | ---------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `MEND_SESSION_ENDPOINT_URL`       | `server.env`, from `--session-endpoint-url`                                  | The public address Boat VMs dial for session traffic.                                                                                                                       |
| `MEND_BLOB_STORE_PUBLIC_URL`      | `server.env`, from `--blob-store-public-url`                                 | The public address Boat VMs dial for saved work.                                                                                                                            |
| `SEALANT_BOAT_API_KEY`            | `server.env`, only when given with `--boat-api-key-stdin`                    | The server's own Boat key. Optional: organizations with no key connected run their Boat sessions in its Boat account. `--no-boat-api-key` drops it.                         |
| `SEALANT_BOAT_ORGANIZATION`       | `server.env`, from `--boat-organization`                                     | The Boat organization the server's own key bills, named on every request it makes. Only with the server's own key.                                                          |
| `SEALANT_BOAT_DEPLOYMENT_ID`      | `server.env`, derived from the install's identity, or `--boat-deployment-id` | The label of this install's Boat VMs, which keeps installs that share a Boat account apart. Sealant keeps it after its first start with it.                                 |
| `SEALANT_BOAT_BUILDER_OWNER`      | `server.env`, derived from the install's identity                            | Who owns this install's Boat images. Sealant keeps it after its first start with it.                                                                                        |
| `SEALANT_BOAT_GATEWAY_HOST_ID`    | `server.env`, derived, while the resource gateway is on                      | The stable id of the Docker host the resource gateway runs on.                                                                                                              |
| `SEALANT_BOAT_STATE_DIRECTORY`    | `compose.boat.yaml`: `/var/lib/sealant/boat`                                 | Where Sealant's worker keeps its Boat build journal, on the volume `mend_mend-boat-state`. With it set, the worker launches Boat VMs, with or without the server's own key. |
| `SEALANT_BOAT_IMAGE_GC_ENABLED`   | `compose.boat-images.yaml`: `false`, only with `--no-boat-image-retention`   | Whether the worker removes the Boat images no session can start from any more. Unset, sealant's default, on.                                                                |
| `SEALANT_BOAT_GATEWAY_IMAGE`      | Mend's container: the gateway image this Mend version pins                   | The resource gateway's image, by digest. Setup preloads it.                                                                                                                 |
| `SEALANT_BOAT_GATEWAY_RELAY_HOST` | Mend's container: the Docker host's address as the container sees it         | Where the worker reaches the gateway. Not `127.0.0.1`, and `0.0.0.0` is refused.                                                                                            |
| `SEALANT_CREDENTIALS_KEY`         | `server.env`, generated at the first setup                                   | Seals every stored Boat key and every Boat run's bearer. Boat refuses to start without it.                                                                                  |

Sealant also reads `SEALANT_BOAT_API_KEY_FILE`, a path to a file holding the server's own key, for
deployments that do not run `mend server setup`. Set it or `SEALANT_BOAT_API_KEY`, never both. Mend
reads the server's own key back only as Sealant's last report of it: `mend server status`,
`mend doctor` and **Settings → Server** show who it is, the wallet it bills, whether it can start a
VM and when it expires, to the operator.

A Boat session reaches the project's resources, such as `@db`, through Sealant's resource gateway on
the Docker host. The gateway is optional. When a session's worktree binds no resource at the moment
its workspace is created, Mend creates the workspace without resources and Boat builds it no
gateway, so a Boat server with no gateway runs that session. A session whose worktree binds a
resource needs the gateway. On a server without one, that session is refused with a message that
says the server's Boat setup has no resource gateway.

On a Docker install, setup runs the gateway with Boat by default; `--no-boat-resources` turns it
off. A deployment run without `mend server setup` sets all three gateway settings
(`SEALANT_BOAT_GATEWAY_HOST_ID`, `SEALANT_BOAT_GATEWAY_IMAGE`, `SEALANT_BOAT_GATEWAY_RELAY_HOST`) in
Mend's environment, or none of them; Sealant refuses to start its worker when only some are set. The
worker carries each resource tunnel over Boat's HTTPS, so the host needs no inbound ports and no
firewall rule. One gateway host carries up to 512 Boat sessions with resources at the same time.
Change these settings only while no Boat session is running.

A Boat session created while its worktree bound no resource does not reach a resource the project
gains later. Mend says so when the resource is started or chosen, and the session reaches it once it
is stopped and started again.

Sealant no longer reads `SEALANT_BOAT_ADMISSION_OWNER_IDS`, `SEALANT_BOAT_GATEWAY_ENDPOINT`,
`SEALANT_BOAT_AUTOMATIC_PARKING` or `SEALANT_BOAT_PARKING_DELAY_SECONDS`. A server that still sets
them starts and ignores them.

## Telemetry

Mend's servers report nothing unless an operator names where: Mend runs on people's own machines,
and an install never reports to anyone by default. Given a Sentry DSN, the API, its worker and the
t3code gateway send their errors, traces and logs to that project. A process with none makes no call
at all: it makes no spans, and its requests carry no `traceparent`, `tracestate` or `baggage`.

A trace covers one thing a person or a timer asked for and ends with it. A live-update stream's or a
terminal socket's request span ends once it is open. What a session does after its launch (following
its run, watching its processes, saving its captures, naming it) is in short traces of its own, each
linked to the start. A sweep or a reaper pass that found nothing to do sends nothing.

| Variable                                                    | Default                 | What it does                                                                                                                                           |
| ----------------------------------------------------------- | ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `SENTRY_DSN`                                                | unset                   | The Sentry project this process reports to. Unset, telemetry is off. A value that is not a DSN is logged and leaves it off; it never stops the server. |
| `SENTRY_ENVIRONMENT`                                        | `development`           | The environment every report names.                                                                                                                    |
| `SENTRY_RELEASE`                                            | `mend-server@<version>` | The release errors are filed under, the one CI uploads the source maps for. Derived from `MEND_VERSION`; a `dev` build names none.                     |
| `SENTRY_TRACES_SAMPLE_RATE`                                 | `1`                     | The share of traces kept, from 0 to 1. A trace that arrives with its caller's decision keeps it.                                                       |
| `OTEL_EXPORTER_OTLP_ENDPOINT`, `OTEL_EXPORTER_OTLP_HEADERS` | the DSN's own           | With a DSN set, send traces and logs to this OTLP collector instead, with these headers (`name=value,…`).                                              |

What leaves the process is scrubbed first: no request or response bodies, prompts, agent or terminal
output, file contents, headers, cookies, tokens or environment; URLs lose their queries and server
paths their directories. Trace and span IDs are kept whole.

The Docker bundle runs Mend and sealant in one container, and each reports to a project of its own:
the bundle hands Mend's processes `MEND_SENTRY_DSN` and sealant's `SEALANT_SENTRY_DSN`, each as
their `SENTRY_DSN`, and only the web app `SENTRY_BROWSER_DSN`, which it serves to the browser. The
bundle's t3code gateway is given none, so it runs with telemetry off. `SEALANTD_SENTRY_DSN` goes to
sealant's worker alone, which hands it to the sealantd in each workspace it starts, with the trace
of the launch; a workspace with restricted egress may then reach that DSN's host on port 443.
Workspaces already running keep what they started with.

## Set them on the Docker install

`mend server setup` takes no environment variables. It writes the installation's `server.env`
itself, from its flags and the secrets it generates, and every later command checks that file
against the saved configuration: a hand edit makes the next command refuse with
`Server secrets are corrupt: server.env does not match the persisted server config and identity.`
The compose file also names each variable the Mend container receives, so a new line in `.env`
reaches nothing on its own. The edge, the posture, the mirrors and the t3code gateway are the flags'
business: `--edge <host>` writes the edge overlay and its Caddyfile into the generation;
`--exposure`, `--tenancy`, `--ssh-bind` and `--declare` write a `compose.posture.yaml` that hands
their variables to the container, reading each value from `server.env`; the mirrors are
`compose.mirrors.yaml`, which also hands the container `MEND_NPM_MIRROR_URL`,
`SEALANT_DOCKER_REGISTRY_MIRRORS` and `SEALANT_DOCKER_REGISTRY_MIRROR_CONTAINER` for each mirror
that runs, and a `SEALANT_DOCKER_WORKSPACE_MIRROR_CONTAINERS` that adds the mirrors to what joins
each workspace network; `--t3-gateway` writes `compose.t3.yaml`, which sets
`MEND_T3_GATEWAY_ENABLED=true`; and `--workspace-image-keep` and `--workspace-image-min-age` write
`compose.workspace-images.yaml`, which sets `WORKSPACE_IMAGE_RETAINED_PLANS` and
`WORKSPACE_IMAGE_MIN_AGE_HOURS` with the values written in the overlay itself, not in `server.env`;
`--workspace-memory` and `--workspace-docker-memory` write `compose.workspace-memory.yaml`, which
sets `SEALANT_DOCKER_WORKSPACE_MEMORY_LIMIT` and `SEALANT_DOCKER_SERVICE_MEMORY_LIMIT` the same way;
and `--sentry-dsn`, `--sealant-sentry-dsn`, `--sealantd-sentry-dsn`, `--sentry-browser-dsn`,
`--sentry-environment` and `--sentry-traces-sample-rate` write `compose.telemetry.yaml`, which sets
`MEND_SENTRY_DSN`, `SEALANT_SENTRY_DSN`, `SEALANTD_SENTRY_DSN`, `SENTRY_BROWSER_DSN`,
`SENTRY_ENVIRONMENT` and `SENTRY_TRACES_SAMPLE_RATE` the same way.

What `server.env` holds, all read by the compose files:

| Variable                                                                                                                                                                         | Set from                                                                                       |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| `MEND_VERSION`, `MEND_IMAGE_REPOSITORY`                                                                                                                                          | `--version`; `ghcr.io/sealant-sh/mend`                                                         |
| `APP_URL`, `MEND_ALLOWED_ORIGINS`                                                                                                                                                | `--url`, `--origin`                                                                            |
| `MEND_BIND_HOST`, `MEND_PORT`, `MEND_SSH_PORT`                                                                                                                                   | `--bind` (`127.0.0.1`), `--port` (`3105`), `--ssh-port` (`2222`)                               |
| `MEND_SSH_BIND_HOST`                                                                                                                                                             | `--ssh-bind`; absent when workspace SSH is published on `--bind`                               |
| `SEALANT_SSH_HOST`                                                                                                                                                               | the host name in `--url`                                                                       |
| `MEND_EDGE_HOST`                                                                                                                                                                 | `--edge`; read by `compose.edge.yaml`, absent without an edge                                  |
| `MEND_EXPOSURE`, `MEND_TENANCY`                                                                                                                                                  | `--exposure`, `--tenancy`; absent when never declared                                          |
| `MEND_CAPTURE_REQUIRE_SIZES=true`                                                                                                                                                | set with `--tenancy multi`, a fresh install, or `--exposure public`                            |
| `MEND_SOURCE_POLICY=tenant`                                                                                                                                                      | set with `--exposure public`                                                                   |
| `MEND_URL_BEARERS=refuse`                                                                                                                                                        | set with `--exposure public`                                                                   |
| `MEND_SSH_PUBLISHED`                                                                                                                                                             | `--ssh-bind` and `--ssh-port`, as `<address>:<port>`; absent when SSH is published on `--bind` |
| `MEND_EXPOSURE_DECLARED`                                                                                                                                                         | `--declare`, `--undeclare`; absent when nothing is declared                                    |
| `MEND_T3_GATEWAY_PORT`                                                                                                                                                           | `--t3-gateway-port` (`3120`); absent while the gateway is off                                  |
| `MEND_NPM_MIRROR_MAX_SIZE`, `MEND_DOCKER_MIRROR_MAX_SIZE`, `MEND_DOCKER_HUB_USERNAME`, `MEND_DOCKER_HUB_TOKEN`                                                                   | the mirror flags; each absent while its mirror or login is off                                 |
| `MEND_SESSION_ENDPOINT_URL`, `MEND_BLOB_STORE_PUBLIC_URL`                                                                                                                        | the paired remote endpoint flags; absent while remote endpoints are off                        |
| `MEND_SESSION_ENDPOINT_PORT`, `MEND_BLOB_STORE_PORT`                                                                                                                             | their loopback host ports, default 13106 and 13900                                             |
| `DOCKER_SOCKET_PATH`                                                                                                                                                             | detected, or `--docker-socket`                                                                 |
| `MEND_POSTGRES_ADMIN_PASSWORD`, `MEND_DB_PASSWORD`, `SEALANT_DB_PASSWORD`, `BETTER_AUTH_SECRET`, `SEALANT_CREDENTIALS_KEY`, `SEALANT_SERVICE_KEY`, `WORKSPACE_SSH_GATEWAY_TOKEN` | generated once, kept in the installation's identity                                            |
| `MEND_GARAGE_RPC_SECRET`, `MEND_GARAGE_ADMIN_TOKEN`, `MEND_GARAGE_KEY_ID`, `MEND_GARAGE_KEY_SECRET`                                                                              | derived from the identity                                                                      |
| `MEND_STORE_VOLUME_NAME`, `MEND_CONTROL_VOLUME_NAME`, `MEND_GARAGE_VOLUME_NAME`                                                                                                  | the fixed volume names                                                                         |

Inside the Mend container, a supervisor starts the Mend API and web tier and the pinned Sealant
processes. It sets these for the Mend API itself, whatever the container received: `PORT=3101`,
`MEND_MODE=all`, `MEND_STORE_ROOT=/var/lib/mend/store`, `SEALANT_BASE_URL=http://127.0.0.1:4000`,
and `DATABASE_URL`, `SEALANT_SERVICE_KEY`, `APP_URL` and `BETTER_AUTH_SECRET` from the container's
own values. Every other variable the container receives passes through to the API.
`MEND_EXECUTOR_NETWORK` defaults to `private` for the internal Docker addresses; the remote-endpoint
overlay clears it. The bundled Sealant worker starts and stops up to four workspaces at once
(`WORKSPACE_BUILD_QUEUE_PREFETCH`, `4` unless the container receives another value).

So on the Docker install made by `mend server setup`, every other variable on this page keeps its
default. To set one, run the Compose project yourself from the release's `compose.v2.yaml` and an
`.env` holding the values it names (`deploy/docker/bundle.env.example` lists them), and add the
variable to the `mend` service in an override file:

```yaml
# compose.override.yaml
services:
  mend:
    environment:
      MEND_SOURCE_POLICY: tenant
      MEND_DATABASE_POOL_MAX: "4"
```

```sh
docker compose -f compose.v2.yaml -f compose.override.yaml up -d
```

A project you run this way is yours to operate: `mend server start`, `restart` and `upgrade` run the
installation's saved `compose.yaml` and the overlays setup wrote beside it, nothing else. The
[Caddy edge](/operate/exposure/#the-caddy-edge) overlay is the same kind of override, and the one
setup writes for you.

## Set them on Kubernetes

The chart (`deploy/helm/mend`) sets the variables it owns from its values:

| Value                                             | Variable                                                                                                |
| ------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| `web.appUrl`, `web.allowedOrigins`                | `APP_URL`, `MEND_ALLOWED_ORIGINS` (both tiers)                                                          |
| `api.trustedProxyCidrs`                           | `MEND_TRUSTED_PROXIES`                                                                                  |
| `sealant.baseUrl`                                 | `SEALANT_BASE_URL`                                                                                      |
| `secrets.existingSecret`                          | `BETTER_AUTH_SECRET`, `SEALANT_SERVICE_KEY`, and `DATABASE_URL` or `MEND_DB_PASSWORD`                   |
| `exposure.mode`                                   | `MEND_EXPOSURE`                                                                                         |
| `exposure.executorNetwork`                        | `MEND_EXECUTOR_NETWORK`                                                                                 |
| `exposure.declared`                               | `MEND_EXPOSURE_DECLARED`                                                                                |
| `exposure.refuseUrlBearers`                       | `MEND_URL_BEARERS=refuse`                                                                               |
| `exposure.reassessedVersion`                      | `MEND_EXPOSURE_REASSESSED`                                                                              |
| `serviceHost.bindAddresses`, `portMin`, `portMax` | `MEND_SERVICE_HOSTS`, `MEND_SERVICE_PORT_MIN`, `MEND_SERVICE_PORT_MAX`                                  |
| `sessionChannel.*`                                | `MEND_SESSION_ENDPOINT_LISTEN`, `_URL`, `_TLS_CERT`, `_TLS_KEY`, `_CA_FILE`                             |
| `captureStore.blobStore.*`                        | `MEND_BLOB_STORE`, `MEND_BLOB_STORE_PUBLIC_URL`, `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`           |
| `captureStore.multipart.*`, `byteQuotaFloorBytes` | `MEND_CAPTURE_MULTIPART_THRESHOLD`, `MEND_CAPTURE_MULTIPART_PART_SIZE`, `MEND_CAPTURE_BYTE_QUOTA_FLOOR` |
| `mirrors.npm.enabled`, `mirrors.docker.enabled`   | `MEND_NPM_MIRROR_URL`, `SEALANT_DOCKER_REGISTRY_MIRRORS` (the gate's `core-private` item names them)    |

It also sets `MEND_DEPLOYMENT_MODE=kubernetes`, `MEND_MODE=all`, `MEND_SESSION_STORE=captured`,
`MEND_STORE_ROOT`, `MEND_KEYS_ROOT` and `MEND_VERSION`.

Everything else goes in `extraEnv`, as plain name and value pairs. They reach the API tier only,
never the web tier:

```yaml
extraEnv:
  - { name: MEND_SOURCE_POLICY, value: tenant }
  - { name: MEND_CAPTURE_REQUIRE_SIZES, value: "true" }
  - { name: MEND_BUDGET_ACCOUNT_LIVE_SESSIONS, value: "12" }
```

Telemetry is off on the chart too until it is set there. To turn it on, put `SENTRY_DSN`,
`SENTRY_ENVIRONMENT` and `SENTRY_TRACES_SAMPLE_RATE` in `extraEnv`.

Use `extraEnv` for the variables the chart does not set, and the value that maps to a variable for
the ones it does. See [Deploy on Kubernetes](/operate/deploy-kubernetes/).

## Screen video

| Variable                      | Default                                            | Meaning                                                                                                                                         |
| ----------------------------- | -------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `MEND_SCREEN_RTC_UDP_PORT`    | `3140`, packaged edge `443`                        | One UDP listener shared by every screen viewer. Valid ports are 1 through 65535. Open and forward this port to the API process.                 |
| `MEND_SCREEN_RTC_PUBLIC_HOST` | `APP_URL` hostname, packaged edge `MEND_EDGE_HOST` | IPv4 address or hostname announced in the ICE host candidate. Hostnames resolve to one IPv4 address. Use an address clients can reach directly. |

The packaged edge publishes 443/udp from Mend and 443/tcp from Caddy. Caddy has HTTP/3 off and
serves HTTP/1.1 and HTTP/2. Screens use WebRTC H.264 video and a data channel for the holder's
input, with no TURN. An unavailable encoder or UDP path falls back to the WebSocket screen viewer.
