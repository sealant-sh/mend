import type { PgClient } from "@effect/sql-pg";
import { OrganizationId, ProjectId, WorktreeId } from "@mend/domain";
import {
  HistoryOperationId,
  RollbackOperation,
  RollbackRefusedError,
} from "@mend/domain/workbench";
import { Effect, Schema } from "effect";

/** A generation belongs to one continuation, never to a turn or a lease timeout. */
export interface RollbackWorker {
  readonly operationId: HistoryOperationId;
  readonly token: string;
  readonly generation: number;
  readonly version: number;
}

export const SessionAdmission = Schema.Struct({
  organizationId: OrganizationId,
  projectId: ProjectId,
  worktreeId: WorktreeId,
  historyRevision: Schema.Number,
  worktreeEpoch: Schema.Number,
  ownerId: Schema.NullOr(Schema.String),
  shared: Schema.Boolean,
  visible: Schema.Boolean,
  changeOwner: Schema.NullOr(Schema.String),
  changeOwnerProven: Schema.Boolean,
  fence: Schema.NullOr(Schema.String),
  harness: Schema.String,
  removing: Schema.Boolean,
  draining: Schema.Boolean,
});
export const decodeOperation = Schema.decodeUnknownSync(RollbackOperation);
export const encodeOperation = Schema.encodeSync(Schema.toCodecJson(RollbackOperation));
export const refused = (code: RollbackRefusedError["code"], message: string) =>
  new RollbackRefusedError({ code, message });

export const lockWorktree = (sql: PgClient.PgClient, worktreeId: WorktreeId) =>
  Effect.gen(function* () {
    yield* sql`SELECT pg_advisory_xact_lock(hashtext(${`mend:history-worktree:${worktreeId}`}))`;
    const sessions = yield* sql<{
      readonly id: string;
    }>`SELECT id FROM agent_sessions WHERE worktree_id=${worktreeId} ORDER BY id`;
    for (const session of sessions)
      yield* sql`SELECT pg_advisory_xact_lock(hashtext(${`mend:agent-conversation:${session.id}`}))`;
    const processes = yield* sql<{
      readonly id: string;
    }>`SELECT p.id FROM session_processes p JOIN agent_sessions s ON s.id=p.session_id WHERE s.worktree_id=${worktreeId} ORDER BY p.id`;
    for (const process of processes)
      yield* sql`SELECT pg_advisory_xact_lock(hashtext(${`mend:agent-process:${process.id}`}))`;
  });
export const readRollback = (sql: PgClient.PgClient, id: HistoryOperationId) =>
  sql<{
    readonly operation: unknown;
  }>`SELECT operation FROM session_history_operations WHERE id=${id} AND operation->'intent'->>'kind'='rollback'`.pipe(
    Effect.orDie,
    Effect.map((rows) => (rows[0] === undefined ? null : decodeOperation(rows[0].operation))),
  );
export const heldRollback = (sql: PgClient.PgClient, worker: RollbackWorker) =>
  Effect.gen(function* () {
    const operation = yield* readRollback(sql, worker.operationId);
    if (operation === null) return null;
    yield* lockWorktree(sql, operation.intent.worktreeId);
    const [held] = yield* sql<{
      readonly operation: unknown;
    }>`SELECT o.operation FROM session_history_operations o JOIN worktrees w ON w.history_operation_id=o.id WHERE o.id=${worker.operationId} AND o.lease_token=${worker.token} AND (o.operation->>'generation')::bigint=${worker.generation} AND (o.operation->>'version')::bigint=${worker.version} FOR UPDATE OF o`;
    return held === undefined ? null : decodeOperation(held.operation);
  });

export const authorizeWorker = (
  sql: PgClient.PgClient,
  operation: RollbackOperation,
  actorId: string,
  files: boolean,
) =>
  Effect.gen(function* () {
    const [authorized] = yield* sql`SELECT s.id FROM agent_sessions s
      JOIN projects p ON p.id=s.project_id JOIN worktrees w ON w.id=s.worktree_id
      JOIN organization_members m ON m.organization_id=p.organization_id AND m.user_id=${actorId}
      WHERE s.id=${operation.intent.sessionId} AND p.organization_id=${operation.organizationId} AND p.removed_at IS NULL
      AND (p.visibility='shared' OR p.created_by_user_id=${actorId})
      AND (s.owner_user_id=${actorId} OR s.shared_control_enabled_at IS NOT NULL)
      AND (NOT ${files} OR (w.change_owner_user_id=${actorId} AND w.change_owner_proven))
      AND s.removal_requested_at IS NULL AND w.removal_id IS NULL FOR SHARE OF s,p,w,m`;
    if (authorized === undefined)
      return yield* refused(
        "actor_revoked",
        "Current session control or file authority is unavailable. The rollback remains fenced.",
      );
  });
