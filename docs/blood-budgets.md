# Budgets (per-organization and per-member)

Mend lets operators set resource ceilings per organization and lets organization owners set tighter
ceilings per member within their organization, without hardcoded provider pricing tables.

## What an operator or owner can limit

Every ceiling is an integer on measurable server resources (`-1` means unlimited, `0` blocks all
new work for that resource):

| Resource | Flag | Enforced on | Resets |
| --- | --- | --- | --- |
| Open sessions | `--sessions` | `POST /sessions` | When sessions are stopped/saved or deleted |
| Turns per UTC day | `--turns` | `POST /sessions/{id}/prompts` | Next UTC midnight (`YYYY-MM-DDT00:00:00Z`) |
| Billable tokens per UTC month | `--tokens` | `POST /sessions/{id}/prompts` | First of next UTC month (`YYYY-MM-01T00:00:00Z`) |
| Live capture storage bytes | `--store` | `POST /sessions` and `POST /sessions/{id}/prompts` | When sessions or projects are deleted and purged |

- **Billable tokens** count `input + output + reasoning` tokens reported by the agent. Cached
  prompt tokens are stored for visibility and excluded from billable totals.
- **Storage bytes** match `GET /projects/{id}/store` and session storage accounting: live, lost,
  and doomed capture packs plus capture manifests (deduplicated across a member's own worktrees);
  `gone` packs are excluded.
- **Both ceilings apply:** when both an organization ceiling and a member ceiling are set, the
  tighter ceiling stops new work. Organization ceilings are checked before member ceilings.
- **In-flight turns and safety paths are never blocked:** a running turn finishes normally even if
  its token usage pushes the month over its ceiling (the *next* prompt is refused). Interrupting a
  turn, stopping or saving a session, exporting a stale workspace, landing a branch, discarding, or
  deleting a session, project, account, or organization is never refused by a budget.
- **Refusal shape:** when a ceiling is reached, `POST /sessions` and `POST /sessions/{id}/prompts`
  answer HTTP `429 Too Many Requests` with error code `budget_exceeded` and a message naming the
  scope (`the organization's` or `your`), the resource, current usage vs ceiling, and the UTC reset
  timestamp when time-based.

## Commands

- **Read current budgets and usage:**
  ```sh
  mend budget [--json]
  ```
  Every member sees the organization's ceilings and consumption alongside their own per-member
  ceilings and consumption. Organization owners also see the breakdown for every member.

- **Set or clear a member's ceilings (organization owner, password sign-in required):**
  ```sh
  mend members budget <person id> [--sessions N] [--turns N] [--tokens N] [--store N]
  ```
  Only the flags given are updated; omitted ceilings remain unchanged. Pass `-1` to clear a ceiling
  back to unlimited, or `0` to block new work.

- **Read or set an organization's ceilings (server operator, password sign-in required):**
  ```sh
  mend operator org budget <org id> [--json]
  mend operator org budget <org id> [--sessions N] [--turns N] [--tokens N] [--store N]
  ```
  `mend operator org limit <org id> <sessions>` continues to update `max_open_sessions` as before.

## HTTP API

| Route | Action (`pkg/access`) | Who | Notes |
| --- | --- | --- | --- |
| `GET /org/budget` | `ReadOrg` | Any member (key or sign-in) | `members` populated for owners only |
| `POST /org/members/{id}/budget` | `ManageBudget` | Org owner (password sign-in) | Audits `member.budget_set` |
| `GET /operator/organizations/{id}/budget` | `OperatorRead` | Operator (password sign-in) | Org + all members |
| `POST /operator/organizations/{id}/budget` | `OperatorWrite` | Operator (password sign-in) | Audits `organization.budget_set` |

## How it is made

- **Pure rules & exhaustive model (`pkg/budget`, `pkg/budget/model`):** `budget.Limits`,
  `budget.Snapshot`, `budget.Usage`, distinct signed `budget.UsageDelta` (so downward usage
  corrections never clamp negative deltas to zero), `budget.check_new_session`,
  `budget.check_new_turn`, and `budget.usage_delta`. `pkg/budget/model` exhaustively proves
  ceiling enforcement, exact conservation between `turns` and rollups across repeated/incremental/
  corrected `UsageUpdated` reports, and unblocked safety stops, with four `verify.breaks` mutants.
- **Schema (migration `41`, `m0041_budgets.blood`):**
  - `organizations` adds `max_turns_per_day`, `max_tokens_per_month`, `max_store_bytes` alongside
    `max_open_sessions`.
  - `memberships` adds `max_open_sessions`, `max_turns_per_day`, `max_tokens_per_month`,
    `max_store_bytes`.
  - `turns` adds `usage_input`, `usage_output`, `usage_cached`, `usage_reasoning` tracking the
    exact counts already folded into `usage_periods`.
  - `usage_periods` stores O(1) rollups keyed by `(scope_kind, organization_id, person_id,
    period_kind, period_start)` (`person_id = 00000000-0000-0000-0000-000000000000` for `org` rows,
    with no FK on `person_id` so account deletion tombstones are never blocked). Retention step 6c
    (`purge_organization`) deletes `usage_periods` rows for purged organizations.
- **Atomic concurrency & lock ordering (`pkg/store/src/budgets.blood`):**
  - `create_session_checked` locks `organizations FOR UPDATE` -> `memberships FOR UPDATE` ->
    `hold`, serializing concurrent open-session checks without lock-upgrade deadlocks and never
    touching `sessions` or `usage_periods`.
  - `queue_prompt_checked` locks `sessions FOR UPDATE` -> `hold` -> `usage_periods` in canonical
    `(scope_kind, organization_id, person_id, period_kind, period_start)` order (`member` day,
    `member` month, `org` day, `org` month). It checks ceilings *before* `claim_op` and increments
    `usage_periods.turns` *after* `claim_op`, so `429` refusals never write dangling `operations`
    rows and duplicate operation ids never double-count turns.
  - `apply_usage_in` (inside `apply_entries`'s `.Usage` arm) locks `sessions` -> `turns` ->
    `usage_periods` in the exact same canonical order, folding only `budget.usage_delta` attributed
    to the turn's own UTC `created_at` day and month.
