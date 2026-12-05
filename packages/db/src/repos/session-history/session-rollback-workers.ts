import { randomUUID } from "node:crypto";

import { PgClient } from "@effect/sql-pg";
import {
  HistoryOperationId,
  RollbackOperation,
  RollbackRecovery,
  type RollbackProgress,
  RollbackRefusedError,
  type HistoryBlob,
  type RollbackFailure,
} from "@mend/domain/workbench";
import { Effect, Schema, Layer } from "effect";
import * as Context from "effect/Context";

import { notifyEvent } from "../../events.ts";
import {
  authorizeWorker,
  decodeOperation,
  encodeOperation,
  heldRollback,
  lockWorktree,
  readRollback,
  refused,
  type RollbackWorker,
} from "../session-history-rollback.ts";

/** The worker that carries out a rollback: its claim, checks, progress, saved recovery, release and publication, each fenced by its generation. */
export interface SessionRollbackWorkersRepoShape {
  readonly claimRollback: (input: {
    readonly operationId: HistoryOperationId;
    readonly token: string;
    readonly expectedVersion: number;
    readonly previousWorkerExited: boolean;
    readonly recovery?: { readonly actorId: string; readonly action: "finish" | "restoreSaved" };
  }) => Effect.Effect<RollbackOperation | null, RollbackRefusedError>;
  readonly checkRollbackWorker: (
    worker: RollbackWorker,
    actorId: string,
    files: boolean,
  ) => Effect.Effect<RollbackOperation, RollbackRefusedError>;
  readonly releaseRollback: (
    worker: RollbackWorker,
    actorId: string,
    reason: RollbackFailure,
    originalStateEvidence: HistoryBlob,
  ) => Effect.Effect<RollbackOperation, RollbackRefusedError>;
  readonly advanceRollback: (
    worker: RollbackWorker,
    progress: Exclude<RollbackProgress, { readonly kind: "complete" }>,
  ) => Effect.Effect<RollbackOperation | null>;
  readonly saveRecovery: (
    worker: RollbackWorker,
    recovery: RollbackRecovery,
  ) => Effect.Effect<boolean>;
  /** Only ProtocolHost calls this after proving candidate binding and file outcome. */
  readonly publishRollback: (
    worker: RollbackWorker,
  ) => Effect.Effect<RollbackOperation, RollbackRefusedError>;
}

/** The worker that carries out a rollback: its claim, checks, progress, saved recovery, release and publication, each fenced by its generation. */
export class SessionRollbackWorkersRepo extends Context.Service<
  SessionRollbackWorkersRepo,
  SessionRollbackWorkersRepoShape
>()("@mend/db/repos/session-history/SessionRollbackWorkersRepo") {
  static readonly make: Effect.Effect<SessionRollbackWorkersRepoShape, never, PgClient.PgClient> =
    Effect.gen(function* () {
      const sql = yield* PgClient.PgClient;
      return SessionRollbackWorkersRepo.of({
        claimRollback: (input) =>
          sql
            .withTransaction(
              Effect.gen(function* () {
                const operation = yield* readRollback(sql, input.operationId);
                if (operation === null) return null;
                yield* lockWorktree(sql, operation.intent.worktreeId);
                const actor =
                  input.recovery?.actorId ??
                  operation.recoveryAttempt?.actorId ??
                  operation.actorId;
                yield* authorizeWorker(
                  sql,
                  operation,
                  actor,
                  operation.intent.restoreFiles || input.recovery?.action === "restoreSaved",
                );
                const [held] = yield* sql<{
                  readonly token: string | null;
                }>`SELECT lease_token AS token FROM session_history_operations WHERE id=${operation.id} FOR UPDATE`;
                if (
                  held === undefined ||
                  (held.token !== null && held.token !== input.token && !input.previousWorkerExited)
                )
                  return null;
                const rows = yield* sql<{
                  readonly operation: unknown;
                }>`UPDATE session_history_operations SET lease_token=${input.token}, lease_until=NULL,
      operation=jsonb_set(jsonb_set(jsonb_set(operation,'{generation}',to_jsonb((operation->>'generation')::bigint+1)),'{version}',to_jsonb((operation->>'version')::bigint+1)),'{updatedAt}',to_jsonb(now()))
      WHERE id=${operation.id} AND (operation->>'version')::bigint=${input.expectedVersion} AND operation->'progress'->>'kind' NOT IN ('complete','failed') RETURNING operation`;
                if (rows[0] === undefined) return null;
                const claimed = decodeOperation(rows[0].operation);
                const next: RollbackOperation = {
                  ...claimed,
                  nativeAttempts: [
                    ...(operation.nativeAttempts ?? []),
                    {
                      key:
                        operation.generation === 0 ? operation.intent.candidateKey : randomUUID(),
                      actorId: actor,
                      generation: claimed.generation,
                    },
                  ],
                  ...(input.recovery === undefined
                    ? {}
                    : { recoveryAttempt: { ...input.recovery, requestedAt: new Date() } }),
                };
                yield* sql`UPDATE session_history_operations SET operation=${JSON.stringify(encodeOperation(next))}::jsonb WHERE id=${next.id}`;
                return next;
              }),
            )
            .pipe(Effect.catchTag("SqlError", Effect.die)),
        checkRollbackWorker: (worker, actorId, files) =>
          sql
            .withTransaction(
              Effect.gen(function* () {
                const operation = yield* heldRollback(sql, worker);
                if (operation === null)
                  return yield* refused(
                    "authority_uncertain",
                    "A different continuation owns this rollback.",
                  );
                if (actorId !== (operation.recoveryAttempt?.actorId ?? operation.actorId))
                  return yield* refused(
                    "forbidden",
                    "Only the admitted rollback actor can continue this operation.",
                  );
                yield* authorizeWorker(sql, operation, actorId, files);
                return operation;
              }),
            )
            .pipe(Effect.catchTag("SqlError", Effect.die)),
        releaseRollback: (worker, actorId, reason, originalStateEvidence) =>
          sql
            .withTransaction(
              Effect.gen(function* () {
                const operation = yield* heldRollback(sql, worker);
                if (operation === null)
                  return yield* refused(
                    "authority_uncertain",
                    "A different continuation owns this rollback.",
                  );
                if (actorId !== (operation.recoveryAttempt?.actorId ?? operation.actorId))
                  return yield* refused(
                    "forbidden",
                    "Only the admitted recovery actor can release this operation.",
                  );
                yield* authorizeWorker(
                  sql,
                  operation,
                  actorId,
                  operation.recoveryAttempt?.action === "restoreSaved",
                );
                if (operation.progress.kind !== "recoveryRequired")
                  return yield* refused(
                    "recovery_required",
                    "Only a reconciled recovery can release the original history.",
                  );
                const recoveryId = operation.progress.recoveryId;
                if (recoveryId === null)
                  return yield* refused(
                    "save_incomplete",
                    "The original retained save is unavailable.",
                  );
                const next: RollbackOperation = {
                  ...operation,
                  version: operation.version + 1,
                  updatedAt: new Date(),
                  progress: { kind: "failed", reason, recoveryId, originalStateEvidence },
                };
                yield* sql`UPDATE session_history_operations SET operation=${JSON.stringify(encodeOperation(next))}::jsonb,
      lease_token=NULL,lease_until=NULL WHERE id=${operation.id}`;
                yield* sql`UPDATE worktrees SET history_operation_id=NULL WHERE id=${operation.intent.worktreeId} AND history_operation_id=${operation.id}`;
                const peers = yield* sql<{
                  readonly id: string;
                }>`SELECT id FROM agent_sessions WHERE worktree_id=${operation.intent.worktreeId}`;
                for (const peer of peers)
                  yield* notifyEvent(sql, {
                    type: "session",
                    sessionId: peer.id,
                    projectId: operation.intent.projectId,
                  });
                return next;
              }),
            )
            .pipe(Effect.catchTag("SqlError", Effect.die)),
        advanceRollback: (worker, progress) =>
          sql
            .withTransaction(
              Effect.gen(function* () {
                const operation = yield* heldRollback(sql, worker);
                if (operation === null) return null;
                const transitions: Readonly<
                  Record<RollbackProgress["kind"], ReadonlyArray<RollbackProgress["kind"]>>
                > = {
                  admitted: ["saving", "failed", "recoveryRequired"],
                  saving: ["saved", "failed", "recoveryRequired"],
                  saved: ["preparingNative", "nativeReady", "failed", "recoveryRequired"],
                  preparingNative: ["nativeReady", "failed", "recoveryRequired"],
                  nativeReady: [
                    "nativeReady",
                    "restoringFiles",
                    "readyToPublish",
                    "failed",
                    "recoveryRequired",
                  ],
                  restoringFiles: ["nativeReady", "readyToPublish", "recoveryRequired"],
                  readyToPublish: ["nativeReady", "recoveryRequired"],
                  complete: [],
                  failed: [],
                  recoveryRequired: [
                    "saving",
                    "saved",
                    "preparingNative",
                    "nativeReady",
                    "restoringFiles",
                    "readyToPublish",
                    "failed",
                    "recoveryRequired",
                  ],
                };
                if (!transitions[operation.progress.kind].includes(progress.kind)) return null;
                if ("recoveryId" in progress && progress.recoveryId !== null) {
                  const [saved] =
                    yield* sql`SELECT id FROM session_history_recoveries WHERE operation_id=${operation.id} AND id=${progress.recoveryId}`;
                  if (saved === undefined) return null;
                }
                const next = {
                  ...operation,
                  progress,
                  version: operation.version + 1,
                  updatedAt: new Date(),
                };
                yield* sql`UPDATE session_history_operations SET operation=${JSON.stringify(encodeOperation(next))}::jsonb WHERE id=${operation.id}`;
                if (progress.kind === "failed" && progress.recoveryId === null) {
                  const stage =
                    operation.progress.kind === "recoveryRequired"
                      ? operation.progress.resume
                      : operation.progress;
                  if (stage?.kind !== "admitted" && stage?.kind !== "saving")
                    return yield* refused(
                      "recovery_required",
                      "Only a rollback that never reached native preparation can release an incomplete save.",
                    );
                  const [saved] =
                    yield* sql`SELECT id FROM session_history_recoveries WHERE operation_id=${operation.id}`;
                  if (saved !== undefined)
                    return yield* refused(
                      "recovery_required",
                      "This operation has a retained save and still requires recovery.",
                    );
                  yield* authorizeWorker(
                    sql,
                    operation,
                    operation.recoveryAttempt?.actorId ?? operation.actorId,
                    false,
                  );
                  yield* sql`UPDATE worktrees SET history_operation_id=NULL WHERE id=${operation.intent.worktreeId} AND history_operation_id=${operation.id}`;
                  yield* sql`UPDATE session_history_operations SET lease_token=NULL,lease_until=NULL WHERE id=${operation.id}`;
                  const peers = yield* sql<{
                    readonly id: string;
                  }>`SELECT id FROM agent_sessions WHERE worktree_id=${operation.intent.worktreeId}`;
                  for (const peer of peers)
                    yield* notifyEvent(sql, {
                      type: "session",
                      sessionId: peer.id,
                      projectId: operation.intent.projectId,
                    });
                  return next;
                }
                yield* notifyEvent(sql, {
                  type: "session",
                  sessionId: operation.intent.sessionId,
                  projectId: operation.intent.projectId,
                });
                return next;
              }),
            )
            .pipe(Effect.orDie),
        saveRecovery: (worker, recovery) =>
          sql
            .withTransaction(
              Effect.gen(function* () {
                const operation = yield* heldRollback(sql, worker);
                if (
                  operation === null ||
                  recovery.operationId !== operation.id ||
                  recovery.worktreeId !== operation.intent.worktreeId ||
                  recovery.generation > operation.generation
                )
                  return false;
                const encoded = Schema.encodeSync(Schema.toCodecJson(RollbackRecovery))(recovery);
                yield* sql`INSERT INTO session_history_recoveries (id,operation_id,organization_id,worktree_id,manifest_digest,manifest) VALUES (${recovery.id},${operation.id},${operation.organizationId},${recovery.worktreeId},${recovery.manifestDigest},${JSON.stringify(encoded)}::jsonb) ON CONFLICT (operation_id) DO NOTHING`;
                const [saved] = yield* sql<{
                  readonly digest: string;
                }>`SELECT manifest_digest AS digest FROM session_history_recoveries WHERE operation_id=${operation.id}`;
                return saved?.digest === recovery.manifestDigest;
              }),
            )
            .pipe(Effect.orDie),
        publishRollback: (worker) =>
          sql
            .withTransaction(
              Effect.gen(function* () {
                const operation = yield* heldRollback(sql, worker);
                if (operation === null)
                  return yield* refused(
                    "stale_revision",
                    "This rollback worker no longer owns publication.",
                  );
                const progress = operation.progress;
                if (
                  progress.kind !== "readyToPublish" ||
                  progress.evidence.sha256 !== progress.evidenceDigest
                )
                  return yield* refused(
                    "recovery_required",
                    "Native and file evidence are not ready for publication.",
                  );
                const publishingActor = operation.recoveryAttempt?.actorId ?? operation.actorId;
                const attempt = operation.nativeAttempts?.at(-1);
                if (
                  progress.candidate.key !== (attempt?.key ?? operation.intent.candidateKey) ||
                  progress.candidate.ownerId !== publishingActor
                )
                  return yield* refused(
                    "recovery_required",
                    "The native candidate does not belong to this operation's current preparation.",
                  );
                const [authorized] =
                  yield* sql`SELECT s.id FROM agent_sessions s JOIN projects p ON p.id=s.project_id JOIN worktrees w ON w.id=s.worktree_id JOIN organization_members m ON m.organization_id=p.organization_id AND m.user_id=${publishingActor}
      WHERE s.id=${operation.intent.sessionId} AND p.organization_id=${operation.organizationId} AND p.removed_at IS NULL AND (p.visibility='shared' OR p.created_by_user_id=${publishingActor}) AND (s.owner_user_id=${publishingActor} OR s.shared_control_enabled_at IS NOT NULL)
      AND (NOT ${operation.intent.restoreFiles} OR (w.change_owner_user_id=${publishingActor} AND w.change_owner_proven))
      AND s.history_revision=${operation.intent.from.historyRevision} AND w.history_epoch=${operation.intent.from.worktreeEpoch} AND w.history_operation_id=${operation.id} AND s.removal_requested_at IS NULL AND w.removal_id IS NULL FOR SHARE OF s,p,w,m`;
                if (authorized === undefined)
                  return yield* refused(
                    "actor_revoked",
                    "Current access or file authority changed before publication. The recovery remains fenced.",
                  );
                const [target] = yield* sql<{
                  readonly ordinal: number | null;
                }>`SELECT t.ordinal FROM session_turn_boundaries b LEFT JOIN agent_turns t ON t.id=b.turn_id WHERE b.id=${operation.intent.targetBoundaryId} AND b.session_id=${operation.intent.sessionId} AND b.observation->>'kind'='ready' AND (b.turn_id IS NULL OR t.withdrawn_history_revision IS NULL)`;
                if (target === undefined)
                  return yield* refused(
                    "boundary_unavailable",
                    "The exact active boundary is unavailable.",
                  );
                const suffix = yield* sql<{
                  readonly id: string;
                  readonly status: string;
                }>`SELECT id,status FROM agent_turns WHERE session_id=${operation.intent.sessionId} AND ordinal>${target.ordinal ?? -1} AND withdrawn_history_revision IS NULL ORDER BY ordinal`;
                if (
                  JSON.stringify(suffix.map((t) => t.id)) !==
                    JSON.stringify(operation.intent.removedTurnIds) ||
                  suffix.some((t) => t.status === "queued" || t.status === "running")
                )
                  return yield* refused(
                    "busy",
                    "The admitted history suffix changed. Publication was refused.",
                  );
                const [saved] =
                  yield* sql`SELECT id FROM session_history_recoveries WHERE id=${progress.recoveryId} AND operation_id=${operation.id}`;
                if (saved === undefined)
                  return yield* refused(
                    "save_incomplete",
                    "The independently retained original recovery is unavailable.",
                  );
                yield* sql`INSERT INTO session_history_revisions (session_id,revision,organization_id,native_binding) SELECT id,history_revision,${operation.organizationId},jsonb_build_object('kind','legacyUnverified','providerSessionId',provider_session_id) FROM agent_sessions WHERE id=${operation.intent.sessionId} AND history_revision=0 ON CONFLICT DO NOTHING`;
                yield* sql`INSERT INTO session_history_revisions (session_id,revision,organization_id,parent_revision,operation_id,target_boundary_id,native_binding) VALUES (${operation.intent.sessionId},${operation.intent.toRevision},${operation.organizationId},${operation.intent.from.historyRevision},${operation.id},${operation.intent.targetBoundaryId},${JSON.stringify(progress.candidate)}::jsonb)`;
                yield* sql`UPDATE agent_turns SET withdrawn_history_revision=${operation.intent.toRevision},withdrawn_by_operation_id=${operation.id} WHERE session_id=${operation.intent.sessionId} AND ordinal>${target.ordinal ?? -1} AND withdrawn_history_revision IS NULL`;
                yield* sql`UPDATE agent_sessions SET history_revision=${operation.intent.toRevision},provider_session_id=${progress.candidate.providerSessionId},updated_at=now() WHERE id=${operation.intent.sessionId}`;
                const epoch = operation.intent.from.worktreeEpoch + (progress.filesChanged ? 1 : 0);
                const publishedAt = new Date();
                const next: RollbackOperation = {
                  ...operation,
                  version: operation.version + 1,
                  updatedAt: publishedAt,
                  progress: {
                    kind: "complete",
                    result: {
                      recoveryId: progress.recoveryId,
                      targetBoundaryId: operation.intent.targetBoundaryId,
                      position: {
                        historyRevision: operation.intent.toRevision,
                        worktreeEpoch: epoch,
                      },
                      files: operation.intent.restoreFiles ? "restored" : "unchanged",
                      native:
                        operation.intent.removedTurnIds.length === 0
                          ? "already_at_boundary"
                          : "replaced",
                      publishedAt,
                    },
                  },
                };
                yield* sql`UPDATE worktrees SET history_epoch=${epoch},history_operation_id=NULL WHERE id=${operation.intent.worktreeId} AND history_operation_id=${operation.id}`;
                yield* sql`UPDATE session_history_operations SET operation=${JSON.stringify(encodeOperation(next))}::jsonb,lease_token=NULL,lease_until=NULL WHERE id=${operation.id}`;
                const peers = yield* sql<{
                  readonly id: string;
                }>`SELECT id FROM agent_sessions WHERE worktree_id=${operation.intent.worktreeId}`;
                for (const peer of peers)
                  yield* notifyEvent(sql, {
                    type: "session",
                    sessionId: peer.id,
                    projectId: operation.intent.projectId,
                  });
                return next;
              }),
            )
            .pipe(Effect.catchTag("SqlError", Effect.die)),
      });
    });
  static readonly layer: Layer.Layer<SessionRollbackWorkersRepo, never, PgClient.PgClient> =
    Layer.effect(this, this.make);
}
