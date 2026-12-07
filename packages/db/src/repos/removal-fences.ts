import { PgClient } from "@effect/sql-pg";
import { type ProjectId, SessionId, type WorktreeId } from "@mend/domain";
import { HistoryAdmissionRefusedError, type StoppedRemoval } from "@mend/domain/workbench";
import { logFailure } from "@mend/telemetry";
import { Effect, Fiber, Layer, Schema } from "effect";
import * as Context from "effect/Context";

import { notifyEvent } from "../events.ts";
import { CurrentAccessKey } from "./audit-events.ts";
import { checkHistoryFence } from "./history-fence.ts";
import { ProjectNameTakenError } from "./projects.ts";
import { isDriverError } from "./unique-violation.ts";
import { uniqueViolationConstraint } from "./unique-violation.ts";

/** One removal attempt's mark: only its holder advances or clears it. */
export const RemovalFenceId = Schema.String.pipe(Schema.brand("RemovalFenceId"));
export type RemovalFenceId = typeof RemovalFenceId.Type;

/** One admitted start (`session_admissions`). */
export const SessionAdmissionId = Schema.String.pipe(Schema.brand("SessionAdmissionId"));
export type SessionAdmissionId = typeof SessionAdmissionId.Type;

export type FencedRow =
  | { readonly kind: "worktree"; readonly id: WorktreeId }
  | { readonly kind: "project"; readonly id: ProjectId };

export type FenceTaken =
  /** The mark is this removal's: read what stands in the way, then commit or release. */
  | { readonly _tag: "held"; readonly id: RemovalFenceId }
  /**
   * An earlier removal passed its checks and stopped while deleting: only the deletion is left.
   * The mark is this removal's now, under a new id, so the one that stopped can no longer act.
   */
  | { readonly _tag: "finish"; readonly id: RemovalFenceId }
  /**
   * Another removal holds this row's mark, its project's, or (for a project) a worktree's.
   * `stopped`: that one is a deletion of the project or a worktree that stopped partway, which
   * only removing it again finishes.
   */
  | { readonly _tag: "underway"; readonly stopped: StoppedRemoval | null }
  /** No such row: removed already. */
  | { readonly _tag: "gone" };

/** How often a holder renews its mark or an admission: a quarter of migration 0166's 120 s. */
export const REMOVAL_FENCE_RENEW_EVERY = "30 seconds";

/**
 * The SQLSTATEs migration 0166's triggers raise for new work a removal's mark refuses: MRFEN while
 * a removal is at work, MRFES for a deletion that stopped partway.
 */
export const REMOVAL_FENCED_SQLSTATE = "MRFEN";
export const REMOVAL_STOPPED_SQLSTATE = "MRFES";
export const REMOVED_PROJECT_SQLSTATE = "MRFRM";

/**
 * New work refused before it reached the database, as its triggers would have refused it: the
 * same defect, so every caller and the API's error boundary answer the two alike.
 */
export class RemovalFenced extends Error {
  readonly code = REMOVAL_FENCED_SQLSTATE;
}

/** A write into a removed project refused before it reached the database, as its triggers would. */
export class RemovedProjectRefused extends Error {
  readonly code = REMOVED_PROJECT_SQLSTATE;
}

/** Whether a failed query was new work refused by a removal's mark. */
export const isRemovalFenced = (error: unknown): boolean =>
  isDriverError(error, REMOVAL_FENCED_SQLSTATE) ||
  isDriverError(error, REMOVAL_STOPPED_SQLSTATE) ||
  isRemovedProject(error);

/**
 * An admission a removal's mark refused, typed for the caller that goes on without the work
 * (`whileAdmittedOrRefused`). `cause` is the refusal itself, the defect `isRemovalFenced`
 * recognizes, which `whileAdmitted` raises unchanged.
 */
export class RemovalFencedError extends Schema.TaggedError<RemovalFencedError>()(
  "RemovalFencedError",
  { sessionId: SessionId, cause: Schema.Defect() },
) {}

/** Why an admission was refused: a removal's mark, or a rollback's fence. */
export type AdmissionRefusal = RemovalFencedError | HistoryAdmissionRefusedError;

const isAdmissionRefusal = (error: unknown): error is AdmissionRefusal =>
  error instanceof RemovalFencedError || error instanceof HistoryAdmissionRefusedError;

export const isRemovedProject = (error: unknown): boolean =>
  isDriverError(error, REMOVED_PROJECT_SQLSTATE);

/**
 * A write the database refused because its project was removed (`isRemovedProject`), typed for
 * the caller that answers it: an upgrade ticket minted for a project removed since the caller read
 * it. `cause` is the refusal itself.
 */
export class RemovedProjectError extends Schema.TaggedError<RemovedProjectError>()(
  "RemovedProjectError",
  { cause: Schema.Defect() },
) {}

/** Whether the mark that refused it is a deletion that stopped partway. */
export const isRemovalStopped = (error: unknown): boolean =>
  isDriverError(error, REMOVAL_STOPPED_SQLSTATE);

/**
 * A removal's mark on the worktree or project row it removes (docs/adr/0007-landing.md,
 * "Worktree removal"). While a removal reads what stands in the way and while it deletes, the
 * mark makes migration 0166's triggers refuse new work there, so nothing starts between its
 * checks and its deletion; a start that committed first is what the checks then read. Whether a
 * mark stands is decided only in SQL (`removal_fence_marked`, `removal_fence_fresh`). Each step is
 * one short transaction: no lock is held across git, the network or the disk.
 */
export class RemovalFencesRepo extends Context.Service<
  RemovalFencesRepo,
  {
    /**
     * `checking` → `removed` under mark `mark`, with its audit entry, revoking what opens the
     * project. `forbidden`: `userId` may no longer remove it (`canRemoveProject`), read under the
     * lock of their membership. `lost`: the mark lapsed or went to another removal.
     */
    readonly keep: (
      id: ProjectId,
      mark: RemovalFenceId,
      userId: string,
    ) => Effect.Effect<"kept" | "lost" | "forbidden">;
    readonly restore: (
      id: ProjectId,
      userId: string,
      name?: string,
    ) => Effect.Effect<
      "restored" | "listed" | "purging" | "legacy" | "gone" | "forbidden",
      ProjectNameTakenError
    >;
    /**
     * Takes the purge's mark, with its `project.purge_started` entry, only while the project is
     * still the removal `confirmed` was read from: that name, removed at that moment. `changed`:
     * it was restored, renamed or removed again since, and the person confirmed something else.
     */
    readonly takePurge: (
      id: ProjectId,
      userId: string,
      confirmed: { readonly name: string; readonly removedAt: Date },
    ) => Effect.Effect<FenceTaken | { readonly _tag: "forbidden" } | { readonly _tag: "changed" }>;
    /**
     * Deletes the purged project's row, its exclusive context snapshots and its audit entry in one
     * transaction, only while `mark` is still the purge's and fresh. False: it is not.
     */
    readonly finishPurge: (
      id: ProjectId,
      mark: RemovalFenceId,
      userId: string,
    ) => Effect.Effect<boolean>;
    readonly take: (row: FencedRow) => Effect.Effect<FenceTaken>;
    /**
     * Keeps the mark fresh while its holder checks or deletes; false once the mark is no longer
     * `id`'s, or a check's mark lapsed, after which nothing may be deleted under `id`.
     */
    readonly renew: (row: FencedRow, id: RemovalFenceId) => Effect.Effect<boolean>;
    /**
     * A worktree's `checking` → `deleting`, only while the mark is still `id` and fresh. False:
     * the mark lapsed, or another removal took it over; nothing may be deleted. A project is never
     * committed: removal keeps it (`keep`), and a purge marks it `deleting` (`takePurge`).
     */
    readonly commit: (
      row: Extract<FencedRow, { readonly kind: "worktree" }>,
      id: RemovalFenceId,
    ) => Effect.Effect<boolean>;
    /** Clears the mark, only while it is still `id`. */
    readonly release: (row: FencedRow, id: RemovalFenceId) => Effect.Effect<void>;
    /**
     * A deletion under mark `id` failed partway and has stopped: the row stays marked `deleting`,
     * and the next removal finishes it at once instead of waiting out the lease.
     */
    readonly handOver: (row: FencedRow, id: RemovalFenceId) => Effect.Effect<void>;
    /** Whether a session may start in the worktree (or a new one in the project) now. */
    readonly admitsStart: (place: {
      readonly projectId: ProjectId;
      readonly worktreeId: WorktreeId | null;
    }) => Effect.Effect<boolean>;
    /**
     * Admits a start of the session before it runs anything: refused while a removal marks a
     * place it works in, unless the session is live already, or while a rollback fences its
     * worktree.
     */
    readonly admit: (sessionId: SessionId) => Effect.Effect<SessionAdmissionId, AdmissionRefusal>;
    readonly renewAdmission: (id: SessionAdmissionId) => Effect.Effect<void>;
    readonly endAdmission: (id: SessionAdmissionId) => Effect.Effect<void>;
    /**
     * Every session working in the worktree (`removal_fence_sessions_in`): its own, those holding
     * it as a repository, and those of projects linking it.
     */
    readonly sessionsIn: (worktreeId: WorktreeId) => Effect.Effect<ReadonlyArray<SessionId>>;
    /** Of those, the ones with a start admitted and still under way. */
    readonly startingIn: (worktreeId: WorktreeId) => Effect.Effect<ReadonlyArray<SessionId>>;
  }
>()("@mend/db/repos/RemovalFencesRepo") {
  static readonly layer: Layer.Layer<RemovalFencesRepo, never, PgClient.PgClient> = Layer.effect(
    RemovalFencesRepo,
    Effect.gen(function* () {
      const sql = yield* PgClient.PgClient;

      /** `canRemoveProject` for `by` on project `p`, as their membership reads now. */
      const mayRemove = (by: string) => sql`EXISTS (SELECT 1 FROM organization_members m
        WHERE m.user_id = ${by} AND m.organization_id = p.organization_id
          AND ((p.visibility = 'private' AND p.created_by_user_id = ${by})
               OR (p.visibility = 'shared' AND m.role = 'owner')))`;
      /** Holds `by`'s membership, so a demotion or a removal waits for this lifecycle change. */
      const lockMembership = (id: ProjectId, by: string) =>
        sql`SELECT 1 FROM organization_members WHERE user_id = ${by}
          AND organization_id = (SELECT organization_id FROM projects WHERE id = ${id}) FOR SHARE`;
      /** The entry names the project: once purged, nothing else in the log does. */
      const audited = (id: ProjectId, by: string, action: string) =>
        Effect.gen(function* () {
          const accessKeyId = yield* CurrentAccessKey;
          return yield* sql`INSERT INTO audit_events
              (id, organization_id, actor_user_id, action, subject_type, subject_id, data, access_key_id)
            SELECT ${crypto.randomUUID()}, organization_id, ${by}, ${action}, 'project', id,
                   jsonb_build_object('name', name, 'visibility', visibility), ${accessKeyId}
            FROM projects WHERE id = ${id}`;
        });

      const keep = Effect.fnUntraced(function* (
        id: ProjectId,
        mark: RemovalFenceId,
        userId: string,
      ) {
        return yield* sql
          .withTransaction(
            Effect.gen(function* () {
              yield* lockMembership(id, userId);
              const [row] = yield* sql<{ readonly held: boolean; readonly allowed: boolean }>`
                SELECT (removal_id = ${mark} AND removal_phase = 'checking'
                        AND removal_fence_fresh(removal_since)) AS held,
                       ${mayRemove(userId)} AS allowed
                FROM projects p WHERE id = ${id} FOR NO KEY UPDATE`;
              if (row?.held !== true) return "lost" as const;
              if (!row.allowed) return "forbidden" as const;
              yield* sql`UPDATE projects SET removal_phase = 'removed', removed_at = now(),
                removed_by_user_id = ${userId}, updated_at = now() WHERE id = ${id}`;
              yield* sql`DELETE FROM preview_grants WHERE preview_id IN (SELECT id FROM previews WHERE project_id = ${id})`;
              // Every ticket that opens something of the project: a renewal would otherwise mint
              // terminal tickets again once the project is restored. One statement over the few
              // live tickets, whatever the project's history (`upgradeTicketScope` pairs; ids
              // need no escaping).
              yield* sql`DELETE FROM upgrade_tickets t WHERE EXISTS (
                SELECT 1 FROM regexp_split_to_table(t.scope, '&') pair WHERE pair IN (
                  SELECT 'session=' || id FROM agent_sessions WHERE project_id = ${id}
                  UNION ALL SELECT 'process=' || p.id FROM session_processes p
                    JOIN agent_sessions a ON a.id = p.session_id WHERE a.project_id = ${id}
                  UNION ALL SELECT 'service=' || v.id FROM services v
                    JOIN agent_sessions a ON a.id = v.session_id WHERE a.project_id = ${id}
                  UNION ALL SELECT 'preview=' || id FROM previews WHERE project_id = ${id}))`;
              // Its embed links and grants end for good: a restore revives none (docs/adr/0031).
              yield* sql`UPDATE session_embeds SET revoked_at = now()
                WHERE project_id = ${id} AND revoked_at IS NULL`;
              yield* sql`INSERT INTO preview_controls (preview_id, revision, state)
                SELECT id, 1, 'automatic' FROM previews WHERE project_id = ${id}
                ON CONFLICT (preview_id) DO UPDATE SET revision = preview_controls.revision + 1, updated_at = now()`;
              yield* audited(id, userId, "project.removed");
              yield* notifyEvent(sql, { type: "project", projectId: id });
              return "kept" as const;
            }),
          )
          .pipe(Effect.orDie);
      });

      const restore = Effect.fnUntraced(function* (id: ProjectId, userId: string, name?: string) {
        return yield* sql
          .withTransaction(
            Effect.gen(function* () {
              // Serialize scratch recovery with other restores by the same creator.
              yield* sql`SELECT 1 FROM "user" WHERE id = ${userId} FOR UPDATE`;
              yield* lockMembership(id, userId);
              const [row] = yield* sql<{
                readonly phase: string | null;
                readonly legacy: boolean;
                readonly allowed: boolean;
              }>`
                SELECT removal_phase AS phase, removal_legacy AS legacy, ${mayRemove(userId)} AS allowed
                FROM projects p WHERE id = ${id} FOR NO KEY UPDATE`;
              if (row === undefined) return "gone" as const;
              if (!row.allowed) return "forbidden" as const;
              if (row.legacy) return "legacy" as const;
              if (row.phase === "deleting") return "purging" as const;
              if (row.phase !== "removed") return "listed" as const;
              yield* sql`UPDATE projects p SET name = coalesce(${name ?? null}, name),
                scratch_owner_user_id = CASE WHEN EXISTS (SELECT 1 FROM projects other
                  WHERE other.id <> p.id AND other.removed_at IS NULL
                    AND other.scratch_owner_user_id = p.scratch_owner_user_id) THEN NULL ELSE p.scratch_owner_user_id END,
                removal_phase = NULL, removal_id = NULL, removal_since = NULL,
                removed_at = NULL, removed_by_user_id = NULL, updated_at = now()
                WHERE id = ${id}`;
              yield* audited(id, userId, "project.restored");
              yield* notifyEvent(sql, { type: "project", projectId: id });
              return "restored" as const;
            }),
          )
          .pipe(
            Effect.catch((error) =>
              uniqueViolationConstraint(error) === "projects_organization_name_key"
                ? Effect.fail(new ProjectNameTakenError({ name: name ?? "" }))
                : Effect.die(error),
            ),
          );
      });

      const takePurge = Effect.fnUntraced(function* (
        projectId: ProjectId,
        userId: string,
        confirmed: { readonly name: string; readonly removedAt: Date },
      ) {
        return yield* sql
          .withTransaction(
            Effect.gen(function* () {
              yield* lockMembership(projectId, userId);
              // `removedAt` was read through the driver, which keeps milliseconds only.
              const [row] = yield* sql<{
                readonly phase: string | null;
                readonly fresh: boolean;
                readonly removed: boolean;
                readonly allowed: boolean;
                readonly confirmed: boolean;
              }>`
                SELECT removal_phase AS phase, removal_fence_fresh(removal_since) AS fresh,
                       removed_at IS NOT NULL AS removed, ${mayRemove(userId)} AS allowed,
                       coalesce(name = ${confirmed.name} AND removed_at >= ${confirmed.removedAt}
                         AND removed_at < ${confirmed.removedAt}::timestamptz + interval '1 millisecond', false) AS confirmed
                FROM projects p WHERE id = ${projectId} FOR NO KEY UPDATE`;
              if (row === undefined || !row.removed) return { _tag: "gone" } as const;
              if (!row.allowed) return { _tag: "forbidden" } as const;
              if (!row.confirmed) return { _tag: "changed" } as const;
              if (row.phase === "deleting" && row.fresh)
                return { _tag: "underway", stopped: null } as const;
              const id = RemovalFenceId.make(`rmv_${crypto.randomUUID()}`);
              yield* sql`UPDATE projects SET removal_phase = 'deleting', removal_id = ${id}, removal_since = now()
                WHERE id = ${projectId}`;
              yield* audited(projectId, userId, "project.purge_started");
              return { _tag: "finish", id } as const;
            }),
          )
          .pipe(Effect.orDie);
      });

      const finishPurge = Effect.fnUntraced(function* (
        id: ProjectId,
        mark: RemovalFenceId,
        userId: string,
      ) {
        return yield* sql
          .withTransaction(
            Effect.gen(function* () {
              const held = yield* sql`SELECT id FROM projects
                WHERE id = ${id} AND removal_id = ${mark} AND removal_phase = 'deleting'
                  AND removal_fence_fresh(removal_since) FOR UPDATE`;
              if (held.length === 0) return false;
              const snapshots = yield* sql<{ readonly id: string }>`SELECT id FROM context_snapshots
                WHERE id IN (SELECT context_snapshot_id FROM agent_sessions WHERE project_id = ${id}) FOR UPDATE`;
              yield* audited(id, userId, "project.purged");
              yield* sql`DELETE FROM previews WHERE project_id = ${id}`;
              // Inherited capture objects still need their owner's register/retention guard.
              yield* sql`UPDATE worktree_chain SET orphaned = true, head_capture = NULL, head_n = -1,
                head_epoch = 0, guard = guard + 1 WHERE worktree_id IN (SELECT id FROM worktrees WHERE project_id = ${id})`;
              yield* sql`DELETE FROM projects WHERE id = ${id}`;
              for (const snapshot of snapshots) {
                yield* sql`DELETE FROM context_snapshots WHERE id = ${snapshot.id}
                  AND NOT EXISTS (SELECT 1 FROM agent_sessions WHERE context_snapshot_id = ${snapshot.id})`;
              }
              yield* notifyEvent(sql, { type: "project", projectId: id });
              return true;
            }),
          )
          .pipe(Effect.orDie);
      });

      /** A removal of the project, or of one of its worktrees, whose mark stands. */
      const relativesMarked = (row: FencedRow) =>
        row.kind === "worktree"
          ? sql`
              SELECT 'project' AS kind, p.name, removal_fence_fresh(p.removal_since) AS fresh
              FROM projects p JOIN worktrees w ON w.project_id = p.id
              WHERE w.id = ${row.id} AND removal_fence_marked(p.removal_phase, p.removal_since)`
          : sql`
              SELECT 'worktree' AS kind, name, removal_fence_fresh(removal_since) AS fresh
              FROM worktrees
              WHERE project_id = ${row.id} AND removal_fence_marked(removal_phase, removal_since)
              ORDER BY removal_fence_fresh(removal_since) DESC, name`;

      const take = Effect.fnUntraced(function* (row: FencedRow) {
        return yield* sql
          .withTransaction(
            Effect.gen(function* () {
              const members =
                row.kind === "worktree"
                  ? yield* sql<{
                      readonly id: string;
                    }>`SELECT id FROM worktrees WHERE id=${row.id} ORDER BY id`
                  : yield* sql<{
                      readonly id: string;
                    }>`SELECT id FROM worktrees WHERE project_id=${row.id} ORDER BY id`;
              for (const member of members)
                yield* sql`SELECT pg_advisory_xact_lock(hashtext(${`mend:history-worktree:${member.id}`}))`;
              const [history] =
                row.kind === "worktree"
                  ? yield* sql`SELECT id FROM worktrees WHERE id=${row.id} AND history_operation_id IS NOT NULL`
                  : yield* sql`SELECT id FROM worktrees WHERE project_id=${row.id} AND history_operation_id IS NOT NULL LIMIT 1`;
              if (history !== undefined) return { _tag: "underway", stopped: null } as const;
              // Projects before worktrees, as the triggers lock them: a worktree's removal and
              // its project's take turns here, and each sees the other's mark.
              if (row.kind === "worktree") {
                yield* sql`
                  SELECT 1 FROM projects
                  WHERE id = (SELECT project_id FROM worktrees WHERE id = ${row.id})
                  FOR SHARE`;
              }
              if (row.kind === "project") {
                const removed =
                  yield* sql`SELECT id FROM projects WHERE id = ${row.id} AND removed_at IS NOT NULL FOR NO KEY UPDATE`;
                if (removed.length > 0) return { _tag: "gone" } as const;
              }
              const [found] = yield* sql`
                SELECT removal_fence_marked(removal_phase, removal_since) AS marked,
                       removal_fence_fresh(removal_since) AS fresh
                FROM ${sql(tableOf(row))} WHERE id = ${row.id} FOR NO KEY UPDATE`;
              if (found === undefined) return { _tag: "gone" } as const;
              const fence = decodeFenceRow(found);
              if (fence.fresh) return { _tag: "underway", stopped: null } as const;
              const [relative] = decodeRelatives(yield* relativesMarked(row));
              if (relative !== undefined) {
                return {
                  _tag: "underway",
                  stopped: relative.fresh ? null : { kind: relative.kind, name: relative.name },
                } as const;
              }
              // Marked but not fresh: a `deleting` mark whose holder stopped renewing it.
              const finish = fence.marked;
              const id = RemovalFenceId.make(`rmv_${crypto.randomUUID()}`);
              yield* sql`
                UPDATE ${sql(tableOf(row))}
                SET removal_phase = ${finish ? "deleting" : "checking"}, removal_id = ${id},
                    removal_since = now()
                WHERE id = ${row.id}`;
              return finish ? ({ _tag: "finish", id } as const) : ({ _tag: "held", id } as const);
            }),
          )
          .pipe(Effect.orDie);
      });

      const renew = Effect.fnUntraced(function* (row: FencedRow, id: RemovalFenceId) {
        const updated = yield* sql`
          UPDATE ${sql(tableOf(row))}
          SET removal_since = now()
          WHERE id = ${row.id} AND removal_id = ${id}
            AND removal_fence_marked(removal_phase, removal_since)
          RETURNING id`.pipe(Effect.orDie);
        return updated.length > 0;
      });

      const commit = Effect.fnUntraced(function* (
        row: Extract<FencedRow, { readonly kind: "worktree" }>,
        id: RemovalFenceId,
      ) {
        const updated = yield* sql`
          UPDATE worktrees
          SET removal_phase = 'deleting', removal_since = now()
          WHERE id = ${row.id} AND removal_id = ${id} AND removal_phase = 'checking'
            AND removal_fence_fresh(removal_since)
          RETURNING id`.pipe(Effect.orDie);
        return updated.length > 0;
      });

      const release = Effect.fnUntraced(function* (row: FencedRow, id: RemovalFenceId) {
        yield* sql`
          UPDATE ${sql(tableOf(row))}
          SET removal_phase = NULL, removal_id = NULL, removal_since = NULL
          WHERE id = ${row.id} AND removal_id = ${id}
            ${row.kind === "project" ? sql`AND removal_phase = 'checking'` : sql``}`.pipe(
          Effect.orDie,
        );
      });

      const handOver = Effect.fnUntraced(function* (row: FencedRow, id: RemovalFenceId) {
        yield* sql`
          UPDATE ${sql(tableOf(row))}
          SET removal_since = '-infinity'
          WHERE id = ${row.id} AND removal_id = ${id} AND removal_phase = 'deleting'`.pipe(
          Effect.orDie,
        );
      });

      const admitsStart = Effect.fnUntraced(function* (place: {
        readonly projectId: ProjectId;
        readonly worktreeId: WorktreeId | null;
      }) {
        const marked = yield* sql<{ readonly marked: boolean }>`
          SELECT EXISTS (
            SELECT 1 FROM projects
            WHERE id = ${place.projectId} AND removal_fence_marked(removal_phase, removal_since)
          ) OR EXISTS (
            SELECT 1 FROM worktrees
            WHERE id = ${place.worktreeId} AND removal_fence_marked(removal_phase, removal_since)
          ) AS marked`.pipe(Effect.orDie);
        return marked[0]?.marked !== true;
      });

      const admit = Effect.fnUntraced(function* (sessionId: SessionId) {
        const id = SessionAdmissionId.make(`adm_${crypto.randomUUID()}`);
        yield* sql
          .withTransaction(
            Effect.gen(function* () {
              yield* checkHistoryFence(sql, sessionId);
              yield* sql`INSERT INTO session_admissions (id, session_id) VALUES (${id}, ${sessionId})`;
            }),
          )
          .pipe(
            Effect.catchIf(
              (error) => error._tag !== "HistoryAdmissionRefusedError" && isRemovalFenced(error),
              (error) => Effect.fail(new RemovalFencedError({ sessionId, cause: error })),
            ),
            Effect.catchTag("SqlError", Effect.die),
          );
        return id;
      });

      const renewAdmission = Effect.fnUntraced(function* (id: SessionAdmissionId) {
        yield* sql`UPDATE session_admissions SET since = now() WHERE id = ${id}`.pipe(Effect.orDie);
      });

      const endAdmission = Effect.fnUntraced(function* (id: SessionAdmissionId) {
        yield* sql`DELETE FROM session_admissions WHERE id = ${id}`.pipe(Effect.orDie);
      });

      const sessionsIn = Effect.fnUntraced(function* (worktreeId: WorktreeId) {
        return decodeSessionIds(
          yield* sql`
            SELECT session_id AS id FROM removal_fence_sessions_in(${worktreeId})
            ORDER BY session_id`.pipe(Effect.orDie),
        ).map((row) => row.id);
      });

      const startingIn = Effect.fnUntraced(function* (worktreeId: WorktreeId) {
        return decodeSessionIds(
          yield* sql`
            SELECT DISTINCT a.session_id AS id
            FROM session_admissions a
            JOIN removal_fence_sessions_in(${worktreeId}) s ON s.session_id = a.session_id
            WHERE removal_fence_fresh(a.since)
            ORDER BY a.session_id`.pipe(Effect.orDie),
        ).map((row) => row.id);
      });

      return {
        keep,
        restore,
        takePurge,
        finishPurge,
        take,
        renew,
        commit,
        release,
        handOver,
        admitsStart,
        admit,
        renewAdmission,
        endAdmission,
        sessionsIn,
        startingIn,
      };
    }),
  );
}

/**
 * A removal's refusal raised as the defect it has always been, the driver error
 * `isRemovalFenced` recognizes, which the API's error boundary answers 409. A rollback's
 * `HistoryAdmissionRefusedError` stays typed, so every caller up to the HTTP handler sees it and
 * the contract declares it.
 */
export const dieOnRemovalFence = <A, E, R>(
  self: Effect.Effect<A, E | AdmissionRefusal, R>,
): Effect.Effect<A, Exclude<E, AdmissionRefusal> | HistoryAdmissionRefusedError, R> =>
  Effect.catchIf(
    self,
    isAdmissionRefusal,
    (refusal) =>
      refusal._tag === "RemovalFencedError" ? Effect.die(refusal.cause) : Effect.fail(refusal),
    (error) => Effect.fail(error),
  );

/**
 * Runs `start` admitted (`RemovalFencesRepo.admit`), renewing the admission while it runs and
 * ending it however `start` ends: by then what the start made is on its rows. A refused
 * admission stays typed, for a caller that goes on without the work.
 */
export const whileAdmittedOrRefused = <A, E, R>(
  fences: RemovalFencesRepo["Service"],
  sessionId: SessionId,
  start: Effect.Effect<A, E, R>,
): Effect.Effect<A, E | AdmissionRefusal, R> =>
  Effect.acquireUseRelease(
    fences.admit(sessionId),
    (id) =>
      Effect.gen(function* () {
        const renewal = yield* Effect.forkChild(
          Effect.interruptible(
            Effect.forever(
              Effect.sleep(REMOVAL_FENCE_RENEW_EVERY).pipe(
                Effect.andThen(fences.renewAdmission(id)),
              ),
            ).pipe(
              logFailure("removal fence: an admission's renewal stopped", { admissionId: id }),
            ),
          ),
        );
        return yield* start.pipe(Effect.ensuring(Fiber.interrupt(renewal)));
      }),
    (id) => fences.endAdmission(id),
  );

/** `whileAdmittedOrRefused`, with a removal's refusal raised as `dieOnRemovalFence` does. */
export const whileAdmitted = <A, E, R>(
  fences: RemovalFencesRepo["Service"],
  sessionId: SessionId,
  start: Effect.Effect<A, E, R>,
): Effect.Effect<A, Exclude<E, AdmissionRefusal> | HistoryAdmissionRefusedError, R> =>
  dieOnRemovalFence(whileAdmittedOrRefused(fences, sessionId, start));

const FenceRow = Schema.Struct({
  marked: Schema.Boolean,
  fresh: Schema.Boolean,
});
const decodeFenceRow = Schema.decodeUnknownSync(FenceRow);

const Relative = Schema.Struct({
  kind: Schema.Literals(["worktree", "project"]),
  name: Schema.String,
  fresh: Schema.Boolean,
});
const decodeRelatives = Schema.decodeUnknownSync(Schema.Array(Relative));

const SessionIdRow = Schema.Struct({ id: SessionId });
const decodeSessionIds = Schema.decodeUnknownSync(Schema.Array(SessionIdRow));

const tableOf = (row: FencedRow) => (row.kind === "worktree" ? "worktrees" : "projects");
