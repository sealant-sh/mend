# Running, backing up, and upgrading Mend

Operations guide for running Mend on your own machine or server (Phase 4.4, SLNT-1792).

## Surviving a reboot (`mend server start --boot`)

`mend server start --boot [--unit NAME]` installs a `0600` user systemd service
(`~/.config/systemd/user/<unit>.service`, default `mend-server.service`) without root:

- **Process supervision (`Type=simple`):** systemd supervises `mend server start --foreground` as
  `MainPID`, which prepares Postgres and runs the keeper in the foreground. If Docker is still
  starting at boot or the keeper exits unexpectedly, systemd restarts it (`Restart=on-failure`,
  `RestartSec=15`). On `systemctl --user stop`, `mend-node`, `mend-server`, and Postgres stop
  cleanly while running workspaces keep going (`KillMode=process`).
- **Zero secrets on the command line or unit file:** Postgres, `mend-server`, and `mend-node` read
  their credentials from `0600` files in `$MEND_STATE_DIR/secrets/`. Optional operator environment
  variables (such as `OTEL_EXPORTER_OTLP_ENDPOINT`, `SENTRY_DSN`, `MEND_ORIGIN`, or `MEND_S3_*`)
  may be placed in `$MEND_STATE_DIR/secrets/server.env` (`0600`), which the unit loads via
  `EnvironmentFile=-...`.
- **Lingering:** a user systemd service starts at boot before anyone logs in only when the user
  lingers. `mend server start --boot` and `mend server status` report your linger state; enable it
  once with:

  ```sh
  loginctl enable-linger
  ```

- **Managing the service:**
  - `mend server status [--unit NAME]` shows Postgres, server, console, node, image, and boot
    service status (including linger state).
  - `mend server stop [--unit NAME]` stops the active systemd user service so systemd stays in
    sync, then stops any remaining parts.
  - `mend server start --boot [new flags...]` updates the unit file and restarts it immediately so
    changed flags take effect right away.
  - `mend server uninstall [--unit NAME]` stops, disables, and removes the user systemd unit while
    keeping all data, secrets, the Postgres volume, and running workspaces intact.

## Backup and restore (`mend server backup` / `mend server restore`)

Every workspace save in the object store (`$MEND_STATE_DIR/saves/` or S3) is sealed to its
project's X25519 key, and each project key, agent login, Git login, and project secret is sealed in
PostgreSQL under the server's 32-byte master key (`secrets/store-key` or `--store-key-file`).

**Keep database + master-key backups apart from the object store.** Together, the backup archive
and the object store recover everything; neither alone can decrypt saves if compromised.

### Taking a backup

For a local `mend server` install:

```sh
mend server backup /path/to/mend-backup-$(date -u +%Y%m%dT%H%M%SZ).tar.gz
```

For a standalone `mend-server` install (external Postgres + S3):

```sh
mend server backup /path/to/mend-backup.tar.gz \
  --database-url-file /etc/mend/database-url \
  --store-key-file /etc/mend/store-key
```

What `mend server backup` does:
1. Refuses to write inside `$MEND_STATE_DIR/saves/` or overwrite an existing archive.
2. Runs `mend-server verify-key` to prove the master key decrypts every sealed row in
   `project_keys`, `agent_logins`, `git_logins`, and `project_env`.
3. Dumps PostgreSQL with `pg_dump --format=plain --no-owner --no-privileges --encoding=UTF8`
   (inside the local Postgres container over its Unix socket, or via a `0600` `PGPASSFILE` in a
   `0700` temp directory for standalone installs — never putting passwords on the command line or
   in environment variables).
4. Packages `manifest.json` (format version, Mend version, schema migration version, Postgres
   version, UTC timestamp, dump size & SHA-256, and the SHA-256 fingerprint of the master key —
   never the key itself), `database.sql`, and `store-key` (`0600`) into an atomic `0600` `.tar.gz`.

### Restoring a backup

Stop the server first (`mend server stop` for a local install, or stop `mend-server` for a
standalone install), then run:

```sh
# Into an empty database / fresh machine:
mend server restore /path/to/mend-backup.tar.gz

# Replacing an existing database or key:
mend server restore /path/to/mend-backup.tar.gz --force

# Standalone mend-server:
mend server restore /path/to/mend-backup.tar.gz --force \
  --database-url-file /etc/mend/database-url \
  --store-key-file /etc/mend/store-key
```

Safety guards built into `mend server restore`:
- Refuses group/world-readable backup files (`chmod 600` required).
- Inspects archive entries before extraction, rejecting path traversal (`..`), absolute paths,
  symlinks, hardlinks, directories, or unexpected files.
- Verifies `manifest.json`, `database.sql` size and SHA-256, and `store-key` fingerprint before
  touching Postgres or the existing key.
- Refuses restoring a backup whose `schema_version` is newer than the installed `mend-server`
  binary (`mend-server verify-key --known-schema`).
- Refuses restoring into a non-empty database or overwriting a differing master key without
  `--force`.
- Pre-stages and fsyncs the restored master key (`0600`), restores `database.sql` inside a single
  PostgreSQL transaction (`psql -v ON_ERROR_STOP=1 --single-transaction` — any SQL error rolls
  back completely), atomically renames the master key into place, and runs `mend-server verify-key`
  to confirm every sealed row opens.

### Restoring onto a fresh machine (disaster recovery)

1. Copy your object store directory into `$MEND_STATE_DIR/saves` (or configure `MEND_S3_*` for
   your S3 bucket). Server bare git repositories (`<store>/git` or `--repos`) are derived caches
   and do not need to be backed up separately.
2. Run `mend server restore /path/to/mend-backup.tar.gz` (creates the local Postgres container and
   restores both the database and `secrets/store-key`).
3. Start Mend with `mend server start` (or `mend server start --boot`). Mend automatically settles
   restored cluster transaction IDs (`store.settle_restored`), skips creating a duplicate person
   (`create-person --if-empty`), registers the new machine's node in the restored organization, and
   resumes existing sessions from the object store.
4. Sign in to the CLI with your existing account (`mend login http://127.0.0.1:<port>`).

## Upgrading Mend

Database migrations are forward-only (`pkg/store/src/migrate.blood`). An older `mend-server`
refuses to start against a database migrated by a newer version.

Safe upgrade order:
1. **Back up first:** `mend server backup /path/to/pre-upgrade.tar.gz` (while Postgres is running).
2. **Stop Mend:** `mend server stop` (or stop `mend-server` and `mend-node`; running workspaces
   stay alive).
3. **Replace binaries** (`mend`, `mend-server`, `mend-node`, `mend-guest`, `mend-egress`, and
   `mend-web` if installed) together so `nodeproto` versions match.
4. **Start Mend:** `mend server start` (or `mend server start --boot`). Pending migrations apply
   automatically under the migration lock before HTTP or nodes are served.
5. **Rollback (if needed):** stop the new binaries, reinstall the previous binaries, and run
   `mend server restore /path/to/pre-upgrade.tar.gz --force`, then start the previous version.
