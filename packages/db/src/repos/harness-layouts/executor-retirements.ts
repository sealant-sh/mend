import { PgClient } from "@effect/sql-pg";
import { Effect, Layer } from "effect";
import * as Context from "effect/Context";

import { type ExecutorRetirementRecord, type RetirementStopRecord } from "../harness-layouts.ts";
import { decodeRetirementRow } from "./internal.ts";

/** Executors marked to retire, and the sweep's progress through each. */
export interface ExecutorRetirementsRepoShape {
  readonly retirementOf: (workspaceId: string) => Effect.Effect<ExecutorRetirementRecord | null>;
  /** Every executor marked to retire: what the sweep picks up after a restart. */
  readonly listRetirements: () => Effect.Effect<ReadonlyArray<ExecutorRetirementRecord>>;
  /** Mark (or update) an executor's retirement; a `retiring` one keeps its state. */
  readonly markRetirement: (
    record: Omit<ExecutorRetirementRecord, "state" | "updatedAt" | "restart">,
  ) => Effect.Effect<ExecutorRetirementRecord>;
  /** `marked` to `retiring`: false when it was not marked (another attempt holds it). */
  readonly beginRetiring: (workspaceId: string) => Effect.Effect<boolean>;
  /**
   * Back to `marked`, with what was found and when it was checked (null: nothing was checked
   * this time, and no earlier check's time is kept for it).
   */
  readonly unmarkRetiring: (
    workspaceId: string,
    found: {
      readonly stops: ReadonlyArray<RetirementStopRecord>;
      readonly reason: string;
      readonly checkedAt: Date | null;
    },
  ) => Effect.Effect<void>;
  /**
   * A `retiring` row stays `retiring`, with why (a final flush not saved yet, which its drain
   * asks again) or the Services its replacement starts again.
   */
  readonly noteRetiring: (
    workspaceId: string,
    note: { readonly reason?: string; readonly restart?: ReadonlyArray<string> },
  ) => Effect.Effect<void>;
  /** The executor was replaced or ended: its retirement is over. */
  readonly clearRetirement: (workspaceId: string) => Effect.Effect<void>;
}

/** Executors marked to retire, and the sweep's progress through each. */
export class ExecutorRetirementsRepo extends Context.Service<
  ExecutorRetirementsRepo,
  ExecutorRetirementsRepoShape
>()("@mend/db/repos/harness-layouts/ExecutorRetirementsRepo") {
  static readonly make: Effect.Effect<ExecutorRetirementsRepoShape, never, PgClient.PgClient> =
    Effect.gen(function* () {
      const sql = yield* PgClient.PgClient;
      const retirementOf = Effect.fnUntraced(function* (workspaceId: string) {
        const rows = yield* sql`
          SELECT workspace_id AS "workspaceId", worktree_id AS "worktreeId", session_id AS "sessionId",
                 launcher, pre_release AS "preRelease", state, stops, reason,
                 checked_at AS "checkedAt", restart_services AS "restart",
                 updated_at AS "updatedAt"
          FROM executor_retirements
          WHERE workspace_id = ${workspaceId}`.pipe(Effect.orDie);
        return rows[0] === undefined ? null : decodeRetirementRow(rows[0]);
      });
      const listRetirements = Effect.fnUntraced(function* () {
        const rows = yield* sql`
          SELECT workspace_id AS "workspaceId", worktree_id AS "worktreeId", session_id AS "sessionId",
                 launcher, pre_release AS "preRelease", state, stops, reason,
                 checked_at AS "checkedAt", restart_services AS "restart",
                 updated_at AS "updatedAt"
          FROM executor_retirements ORDER BY updated_at`.pipe(Effect.orDie);
        return rows.map((row) => decodeRetirementRow(row));
      });
      const markRetirement = Effect.fnUntraced(function* (
        record: Omit<ExecutorRetirementRecord, "state" | "updatedAt" | "restart">,
      ) {
        // A retiring row is the replacement's: the sweep changes nothing of it, its time included.
        const rows = yield* sql`
          INSERT INTO executor_retirements
            (workspace_id, worktree_id, session_id, launcher, pre_release, state, stops, reason,
             checked_at)
          VALUES (${record.workspaceId}, ${record.worktreeId}, ${record.sessionId},
                  ${record.launcher}, ${record.preRelease}, 'marked',
                  ${JSON.stringify(record.stops)}::jsonb, ${record.reason}, ${record.checkedAt})
          ON CONFLICT (workspace_id) DO UPDATE
            SET stops = CASE WHEN executor_retirements.state = 'retiring'
                             THEN executor_retirements.stops ELSE excluded.stops END,
                reason = CASE WHEN executor_retirements.state = 'retiring'
                              THEN executor_retirements.reason ELSE excluded.reason END,
                checked_at = CASE WHEN executor_retirements.state = 'retiring'
                                  THEN executor_retirements.checked_at ELSE excluded.checked_at END,
                updated_at = CASE WHEN executor_retirements.state = 'retiring'
                                  THEN executor_retirements.updated_at ELSE now() END
          RETURNING workspace_id AS "workspaceId", worktree_id AS "worktreeId", session_id AS "sessionId",
                 launcher, pre_release AS "preRelease", state, stops, reason,
                 checked_at AS "checkedAt", restart_services AS "restart",
                 updated_at AS "updatedAt"`.pipe(Effect.orDie);
        return decodeRetirementRow(rows[0]);
      });
      const beginRetiring = Effect.fnUntraced(function* (workspaceId: string) {
        const rows = yield* sql`
          UPDATE executor_retirements SET state = 'retiring', updated_at = now()
          WHERE workspace_id = ${workspaceId} AND state = 'marked'
          RETURNING workspace_id`.pipe(Effect.orDie);
        return rows.length > 0;
      });
      const unmarkRetiring = Effect.fnUntraced(function* (
        workspaceId: string,
        found: {
          readonly stops: ReadonlyArray<RetirementStopRecord>;
          readonly reason: string;
          readonly checkedAt: Date | null;
        },
      ) {
        yield* sql`
          UPDATE executor_retirements
             SET state = 'marked', stops = ${JSON.stringify(found.stops)}::jsonb,
                 reason = ${found.reason}, checked_at = ${found.checkedAt},
                 restart_services = '[]'::jsonb, updated_at = now()
           WHERE workspace_id = ${workspaceId}`.pipe(Effect.orDie);
      });
      const noteRetiring = Effect.fnUntraced(function* (
        workspaceId: string,
        note: { readonly reason?: string; readonly restart?: ReadonlyArray<string> },
      ) {
        yield* sql`
          UPDATE executor_retirements
             SET reason = COALESCE(${note.reason ?? null}, reason),
                 restart_services = COALESCE(${note.restart === undefined ? null : JSON.stringify(note.restart)}::jsonb, restart_services),
                 updated_at = now()
           WHERE workspace_id = ${workspaceId} AND state = 'retiring'`.pipe(Effect.orDie);
      });
      const clearRetirement = Effect.fnUntraced(function* (workspaceId: string) {
        yield* sql`DELETE FROM executor_retirements WHERE workspace_id = ${workspaceId}`.pipe(
          Effect.orDie,
        );
      });
      return ExecutorRetirementsRepo.of({
        retirementOf,
        listRetirements,
        markRetirement,
        beginRetiring,
        unmarkRetiring,
        noteRetiring,
        clearRetirement,
      });
    });
  static readonly layer: Layer.Layer<ExecutorRetirementsRepo, never, PgClient.PgClient> =
    Layer.effect(this, this.make);
}
