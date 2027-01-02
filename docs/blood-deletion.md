# Deleting accounts and organizations

Accounts and organizations can be deleted permanently with a two-step preview-and-confirm flow,
matching project deletion (`docs/blood-projects.md`). Neither can be done with an access key
(ADR 0023): both require a password sign-in, and self-deletion of an account or owner-deletion of
an organization also verifies the caller's current password on the confirmation request.

## For operators and users

### Deleting an account

- **Self-deletion:**
  - Preview: `mend account delete` (or `GET /auth/me/deletion`)
  - Confirm: `mend account delete --confirm CODE [--discard-unsaved]` (or `POST /auth/me/deletion` with `{ code, discard_unsaved, password }`)
- **Operator deletion** (for non-operator accounts):
  - Preview: `mend operator delete <person id>` (or `GET /operator/people/{id}/deletion`)
  - Confirm: `mend operator delete <person id> --confirm CODE [--discard-unsaved]` (or `POST /operator/people/{id}/deletion` with `{ code, discard_unsaved }`)

What happens when an account is deleted:
- **Refused (`409`) when:**
  - `sole_owner`: the person is the sole owner of any live organization. Add another owner (`mend members role <person id> owner`) or delete the organization first (`mend org delete`).
  - `last_operator`: the caller is the server's only remaining enabled operator.
  - `operator`: an operator cannot delete an operator account via `/operator/people/{id}/deletion`.
  - `busy`: a session in one of their private projects has a running turn or open landing.
  - `unsaved`: a workspace in a private project holds unsaved work and `--discard-unsaved` was not passed.
  - `changed`: the account's projects, sessions, machines, or memberships changed since the preview code was generated.
- **Erased / revoked immediately:**
  - All memberships, access keys (`revoked_why = 'account_deleted'`), browser sign-ins (`ended_why = 'account_deleted'`), open password resets, waiting approvals, agent logins, Git logins, Git consents, cached agent model lists, inbox marks, and pairing misses.
  - All open event streams, summary feeds, and terminal/SSH sessions for that person are ended immediately (`Hub.end_access`, `Hub.stop_person_terminals`), and self-deletion clears the session cookie (`Max-Age=0`).
  - All private projects owned solely by the person (and their sessions) are deleted atomically: project keys and environment variables/secrets are wiped immediately, workspaces are scheduled for removal on `pkg/removal`, and retention removes bare repositories and object-store blobs.
  - Personal paired machines (`nodes.owner_id = person`) are drained (`standby_target = 0`, `drained_at`, `removing_at`, `owner_left_at`) so standbys retire, workspaces are removed, and node tokens are revoked.
- **Preserved for organizations:**
  - Shared organization projects and the person's sessions in shared projects remain accessible to their organizations. Those sessions are stopped and saved via `stop_sessions_without_access` (and by retention on restart if the server stops before that call finishes).
  - The `people` row remains as an anonymized tombstone (`deleted_at = now()`, `name = 'Deleted account'`, `login = NULL`, `password_hash = NULL`, `operator = false`) so foreign keys in shared sessions and `audit_events` remain intact, while freeing the old login for future accounts.
  - `account.deleted` is recorded in each organization the person belonged to and in the server-level audit log.

### Deleting an organization

- **Owner deletion** (organization owners only):
  - Preview: `mend org delete` (or `GET /org/deletion`)
  - Confirm: `mend org delete --confirm CODE [--discard-unsaved]` (or `POST /org/deletion` with `{ code, discard_unsaved, password }`)
- **Operator deletion:**
  - Preview: `mend operator org delete <org id>` (or `GET /operator/organizations/{id}/deletion`)
  - Confirm: `mend operator org delete <org id> --confirm CODE [--discard-unsaved]` (or `POST /operator/organizations/{id}/deletion` with `{ code, discard_unsaved }`)

What happens when an organization is deleted:
- **Refused (`409`) when:**
  - `last_organization`: it is the server's only remaining live organization (preventing lockout of the operator's browser sign-in).
  - `busy`: any session in the organization has a running turn or open landing.
  - `unsaved`: any workspace in the organization holds unsaved work and `--discard-unsaved` was not passed.
  - `changed`: projects, sessions, machines, or memberships changed since the preview code was generated.
- **Erased / revoked immediately:**
  - Every live project and session in the organization is deleted atomically (project keys and env/secrets wiped, workspaces scheduled on `pkg/removal`).
  - Every machine in the organization is drained and scheduled for removal (`standby_target = 0`, `drained_at`, `removing_at`).
  - All open invitations are revoked, waiting approvals are denied, organization access keys are revoked (`revoked_why = 'org_deleted'`), browser sign-ins acting in the organization end (`ended_why = 'org_deleted'`), and all memberships of the organization are removed.
  - All event streams, feeds, and open terminals in the organization end immediately (`Hub.end_access`, `Hub.stop_org_terminals`).
  - `organization.deleted` is recorded in the organization and server-level audit logs.
  - Member accounts themselves are **not** deleted; members who belong to another organization continue working there normally.

## Implementation and crash recovery

- **Schema:** Migration 40 (`m0040_delete_account_org.blood`) adds `deleted_at` and `deleted_by` to `people` and `deleted_at`, `deleted_by`, and `purged_at` to `organizations`, with partial indexes for retention scans. No `nodeproto` changes are needed: existing stop, workspace-removal, standby-retire, and node-token revocation paths handle all machine cleanup.
- **Locking and concurrency:**
  - `delete_own_account` / `operator_delete_person` (`pkg/store/src/accounts_delete.blood`) acquire advisory lock `7004` first (serializing concurrent account deletions and `last_operator` checks alongside `FOR UPDATE` on enabled operator rows), then lock private `sessions` -> private `projects` -> `organizations` -> `people` -> `hold`/`hold_operator` -> `worktrees` -> `workspaces`.
  - `delete_org` / `operator_delete_org` (`pkg/store/src/orgs_delete.blood`) acquire advisory lock `7003` first (serializing concurrent deletions of the last two organizations), then lock `sessions` -> `projects` -> `organizations` -> `hold`/`hold_operator` -> `worktrees` -> `workspaces`.
- **Retention step 6c (`purge_organization`):**
  - After an organization is marked `deleted_at = now()`, retention steps 1–6b drop captures, delete object-store packs/manifests (including the 1-day second delete), delete bare git repos on disk, purge sessions, and purge projects, while the engine retires standbys, removes workspaces, and revokes node tokens.
  - Once every project of the organization has `purged_at IS NOT NULL` and every node of it has `revoked_at IS NOT NULL`, retention step 6c (`store.orgs_purge_due`, `store.purge_organization` in `apps/mend-server/src/retention.blood`) deletes remaining `invitations` and `approvals` and sets `organizations.purged_at = now()`.
  - Every step is idempotent and driven purely from durable Postgres rows, so a server crash at any point resumes cleanly on restart. If one deleted organization fails to purge, retention logs `server.retention.org_purge` and moves on so later organizations are never blocked.
