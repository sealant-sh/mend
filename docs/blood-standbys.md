# Hot standby workspaces

A hot standby is an empty, unassigned workspace (`b-<uuid_hex>`) booted ahead of time on a
machine's current workspace image, with its guest running and its egress proxy locked closed.
When a session starts (or moves to a machine without a live workspace there), the server claims
a ready standby atomically instead of launching a container or microVM on the critical path, swaps
its proxy to the project's network policy and logins, and clones or restores the repository into it.
Once claimed, a standby becomes an ordinary workspace of that session and is never returned to the
pool.

## For an operator

- **Off by default.** Every machine starts with `standby_target = 0`. No extra containers, microVMs,
  memory or disk are used until you opt in on a machine.
- **Turn it on per machine** (0 to 16):
  ```sh
  mend nodes limit <machine> --standbys 2
  ```
  Or via `POST /machines/{id}` with `{"action":"limit","standbys":2}`. Set `--standbys 0` to
  drain and remove every unbound standby on that machine.
- **Check pool state:** `mend nodes` (and `GET /machines`) reports `standby_target`,
  `standbys_ready`, and `standbys_warming` for each machine you own or share in your organization.
- **Capacity and headroom:**
  - A ready standby is **claimable capacity**, not a busy session: a machine with
    `max_sessions = 2`, 1 running session, and 1 ready standby still accepts a 2nd session by
    claiming that standby.
  - Warming a *new* standby counts `active_sessions + active_standbys + retiring_standbys` against
    `max_sessions` and requires the machine's configured `min_memory_mib` and `min_disk_mib`
    headroom, so standbys never starve active sessions.
- **Draining, image updates, and forgotten machines:**
  - Draining or removing a machine retires all unbound standbys on it (`drained`).
  - Updating a machine's workspace image or digest retires standbys built on the previous image
    (`image_changed`) and warms replacements on the new image.
  - Forgetting a machine (`mend nodes forget` / `mend-server forget-node`) writes off its unbound
    standbys (`forgotten`); claimed workspaces remain under the removal ledger as before.
- **Metrics (`/metrics`):**
  - `mend_server_standbys{state="warming"|"ready"|"retiring"}` — current pool gauges across
    non-revoked machines.
  - `mend_server_standby_claims_total{outcome="hit"|"miss"}` — new-workspace claim outcomes on
    machines with standbys configured.
  - `mend_server_standby_retires_total{reason="target_lowered"|"image_changed"|"drained"|"lost"|"timeout"|"orphan"}` — retirements initiated, by reason.

## Security and isolation

- **Zero cross-tenant leakage:** standbys are per-node and per-image, completely empty before
  claim (no repository, no project variables, no Git logins, no agent logins, no session id).
- **Closed network before claim:** `warm_one` launches every standby with
  `Access { restricted: true, hosts: [], rules: [], serial: 0 }` (Docker `--network none` with
  closed `mend-egress`; microVM with closed `mend-egress` inside its namespace). At bind time,
  `try_bind_standby` switches the running proxy to the project's policy and logins via
  `Runtime.broker` *before* any clone, restore, or agent process starts.
- **Zero reuse:** once a standby is claimed, it is owned by `workspaces` and removed through
  `pkg/removal` when the session stops, moves, or is deleted. It is never recycled into `standbys`.

## How it is made

### Pure state machine and model (`pkg/standby`, `pkg/standby/model`)

`pkg/standby` (`caps: []`) owns the pure standby lifecycle:
- States: `Warming`, `Ready`, `Claimed` (terminal for the pool), `Retiring { token }`, `Retired { reason }`.
- Transitions: `ready(got_image, current_image)`, `claim(current_image)`, `retire(reason)`
  (monotonically bumps `retire_token`, refused on `Claimed`), `complete_retire(token, outcome)`
  (`Removed` / `Gone` -> `Retired`; `Bound` is a defense-in-depth refusal and never marks
  `Retired`), and `forget()`.
- `warm_count(PoolRoom)` computes how many standbys to warm given target, active sessions,
  active/retiring standbys, `max_sessions`, and memory/disk headroom.
- `pkg/standby/model` exhaustively explores (`assert_proved()`) single- and multi-actor races
  including `StandbyLost` crossing `Run`, mid-`StandbyWarm` crashes, image upgrades, and server/node
  restarts, and verifies 4 planted bugs via `verify.breaks`.

### Postgres schema and lock order (`m0038_standbys`, `pkg/store/src/standby.blood`)

- `nodes.standby_target` (`integer NOT NULL DEFAULT 0 CHECK (0..16)`).
- `standbys` table with globally unique `name = 'b-' || replace(id::text, '-', '')`.
- **Global lock order:** `sessions -> worktrees -> workspaces -> standbys`.
  - `claim_standby` locks the live, non-deleted `sessions` row (`AND deleted_at IS NULL`), checks
    for an existing non-removed `workspaces` row on `(session_id, node_id)`, picks one `ready`
    standby matching `image_id` via `FOR UPDATE SKIP LOCKED`, inserts the `workspaces` row with
    `name = standby.name`, and marks the standby `claimed` in the same transaction.
  - Pool transitions (`warm_standby`, `standby_ready`, `standby_retire`, `standby_complete_retire`,
    `standby_forget_node`) lock only `standbys` rows, preventing deadlocks and ensuring a `claimed`
    standby can never be retired by the pool.

### Protocol (`pkg/nodeproto`, version 34)

- `Hello.standbys: Vec<StandbyMark>` reports every unbound `b-*` standby on disk and in the runtime
  (including half-booted or dead remnants as `ready: false`).
- `ToServer.Image.image_id` carries the runtime's prepared image content digest.
- `ToNode.StandbyWarm { name, image }` / `ToNode.StandbyRetire { name, token }`.
- `ToServer.StandbyReady { name, image, image_id }` / `ToServer.StandbyLost { name, why }` /
  `ToServer.StandbyRetired { name, token, outcome }`.
- `ToNode.Run.workspace` carries the authoritative workspace name (`b-...` or `s-...`).

### Node and server execution (`apps/mend-node/src/standby.blood`, `apps/mend-server/src/standby.blood`)

- **Dedicated standby worker on the node:** runs on its own task, never blocking the channel thread
  or occupying a session slot. Writes `<root>/standbys/<name>.json` (`ready: false`) before launch
  so a crash mid-warm is always visible to `scan_standbys` on reconnect.
- **Bind-on-`Run` and `StandbyLost` crossing `Run`:** under the workspace lock, `open_workspace_saying`
  persists `workspace.json` first and removes `<root>/standbys/<name>.json`, fencing out any late
  `StandbyRetire` (`is_bound_on_disk` checks both `workspace.json` and the removal ledger `inc > 0`).
  If the standby container/VM died or failed its clean-state probe before `Run` arrived, the node
  tears down any broken runtime under that same lock and cold-boots fresh under the **same** `b-...`
  name, keeping Postgres `workspaces.name` and the node strictly aligned.
- **Placement preference (`pkg/session/src/place.blood`):** among connected machines that already
  pass `session.fit`, placement prefers one holding a `ready` standby on its current `image_id`
  before breaking ties by lowest session load.
