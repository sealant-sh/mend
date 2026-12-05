import { PgClient } from "@effect/sql-pg";
import { WorktreeId } from "@mend/domain";
import { HarnessLayout } from "@mend/domain/workbench";
import { Effect, Layer } from "effect";
import * as Context from "effect/Context";

import {
  type CapabilityWrite,
  type ExecutorLayoutRecord,
  type ImageLayoutCapabilityRecord,
  type PreReleaseMigrationRecord,
  type WorktreeLayoutRecord,
  type WorktreeSessionOwners,
} from "../harness-layouts.ts";
import {
  decodeCapabilityRow,
  decodeLaunchRow,
  decodeMigrationRow,
  decodeWorktreeLayoutRow,
} from "./internal.ts";

/** Which harness layout each worktree and launch runs, what each image can do, and the migration of a worktree's old shared home. */
export interface HarnessLayoutsRepoShape {
  /** The worktree's layout record; both fields null for a worktree with none. */
  readonly worktreeLayout: (worktreeId: WorktreeId) => Effect.Effect<WorktreeLayoutRecord>;
  /** The operator's `harnessLayout`, on the start that made the worktree. */
  readonly requestLayout: (worktreeId: WorktreeId, layout: HarnessLayout) => Effect.Effect<void>;
  /** A launch's decision, recorded before its executor is created; idempotent per launch. */
  readonly recordLaunch: (record: ExecutorLayoutRecord) => Effect.Effect<void>;
  /**
   * Prepare found the launch's executor runs the person layout: the launch is confirmed and,
   * in the same transaction, the worktree becomes `person` for good.
   */
  readonly confirmPerson: (launchId: string, worktreeId: WorktreeId) => Effect.Effect<void>;
  /**
   * Prepare found the launch's executor cannot run the person layout it was predicted on, on a
   * worktree with no layout: the launch is `shared`, from `fallback`.
   */
  readonly recordFallback: (launchId: string, reason: string) => Effect.Effect<void>;
  /** A shared launch's prepare ran: nothing to correct, the decision stands. */
  readonly confirm: (launchId: string) => Effect.Effect<void>;
  readonly launchLayout: (launchId: string) => Effect.Effect<ExecutorLayoutRecord | null>;
  /**
   * Whether any launch or worktree has a layout recorded at all: a person launch, a person
   * worktree, or an operator's `harnessLayout`. Read once at startup: with the flag off and
   * nothing recorded, every launch is `shared` and nothing here is read again (docs/adr/0016).
   */
  readonly anyRecorded: () => Effect.Effect<boolean>;
  readonly capabilityOf: (
    imageKey: string,
    runtime: string,
  ) => Effect.Effect<ImageLayoutCapabilityRecord | null>;
  /**
   * What an executor found about an image. A confirmed answer replaces any; an unconfirmed one (a
   * shared launch's probe) is written only where nothing is, or, with `replacing`, over the
   * "no" with exactly those reasons that it checked again (compare-and-set), or over any
   * unconfirmed answer.
   */
  readonly recordCapability: (record: CapabilityWrite) => Effect.Effect<void>;
  /** The migration of the worktree's old shared home, as its last run recorded it. */
  readonly preReleaseMigrationOf: (
    worktreeId: WorktreeId,
  ) => Effect.Effect<PreReleaseMigrationRecord | null>;
  /** A run of that migration, recorded in place of the last one. */
  readonly recordPreReleaseMigration: (record: PreReleaseMigrationRecord) => Effect.Effect<void>;
  /**
   * Worktrees that run per person and whose migration has no final run yet: the job's catch-up
   * after a restart.
   */
  readonly worktreesAwaitingMigration: () => Effect.Effect<ReadonlyArray<WorktreeId>>;
  /** Every account that ever had a session in the worktree (`worktree_session_owners`). */
  readonly sessionOwnersOf: (worktreeId: WorktreeId) => Effect.Effect<WorktreeSessionOwners>;
}

/** Which harness layout each worktree and launch runs, what each image can do, and the migration of a worktree's old shared home. */
export class HarnessLayoutsRepo extends Context.Service<
  HarnessLayoutsRepo,
  HarnessLayoutsRepoShape
>()("@mend/db/repos/harness-layouts/HarnessLayoutsRepo") {
  static readonly make: Effect.Effect<HarnessLayoutsRepoShape, never, PgClient.PgClient> =
    Effect.gen(function* () {
      const sql = yield* PgClient.PgClient;
      const worktreeLayout = Effect.fnUntraced(function* (worktreeId: WorktreeId) {
        const rows = yield* sql`
          SELECT harness_layout AS layout, harness_layout_requested AS requested
          FROM worktrees WHERE id = ${worktreeId}`.pipe(Effect.orDie);
        return rows[0] === undefined
          ? { layout: null, requested: null }
          : decodeWorktreeLayoutRow(rows[0]);
      });
      const requestLayout = Effect.fnUntraced(function* (
        worktreeId: WorktreeId,
        layout: HarnessLayout,
      ) {
        yield* sql`
          UPDATE worktrees SET harness_layout_requested = ${layout}
          WHERE id = ${worktreeId}`.pipe(Effect.orDie);
      });
      const recordLaunch = Effect.fnUntraced(function* (record: ExecutorLayoutRecord) {
        yield* sql`
          INSERT INTO executor_layouts
            (launch_id, worktree_id, session_id, layout, source, reason, image_key, confirmed)
          VALUES (${record.launchId}, ${record.worktreeId}, ${record.sessionId}, ${record.layout},
                  ${record.source}, ${record.reason}, ${record.imageKey}, ${record.confirmed})
          ON CONFLICT (launch_id) DO UPDATE
            SET layout = excluded.layout, source = excluded.source, reason = excluded.reason,
                image_key = excluded.image_key, confirmed = excluded.confirmed,
                updated_at = now()
            WHERE NOT executor_layouts.confirmed`.pipe(Effect.orDie);
        if (record.layout === "person" && record.confirmed) {
          yield* sql`
            UPDATE worktrees SET harness_layout = 'person'
            WHERE id = ${record.worktreeId} AND harness_layout IS NULL`.pipe(Effect.orDie);
        }
      });
      const confirmPerson = Effect.fnUntraced(function* (launchId: string, worktreeId: WorktreeId) {
        yield* sql
          .withTransaction(
            Effect.gen(function* () {
              yield* sql`
                UPDATE executor_layouts SET confirmed = true, updated_at = now()
                WHERE launch_id = ${launchId} AND layout = 'person'`;
              yield* sql`
                UPDATE worktrees SET harness_layout = 'person'
                WHERE id = ${worktreeId} AND harness_layout IS NULL`;
            }),
          )
          .pipe(Effect.orDie);
      });
      const recordFallback = Effect.fnUntraced(function* (launchId: string, reason: string) {
        yield* sql`
          UPDATE executor_layouts
             SET layout = 'shared', source = 'fallback', reason = ${reason}, confirmed = true,
                 updated_at = now()
           WHERE launch_id = ${launchId} AND NOT confirmed`.pipe(Effect.orDie);
      });
      const confirm = Effect.fnUntraced(function* (launchId: string) {
        yield* sql`
          UPDATE executor_layouts SET confirmed = true, updated_at = now()
          WHERE launch_id = ${launchId} AND layout = 'shared'`.pipe(Effect.orDie);
      });
      const launchLayout = Effect.fnUntraced(function* (launchId: string) {
        const rows = yield* sql`
          SELECT launch_id AS "launchId", worktree_id AS "worktreeId", session_id AS "sessionId",
                 layout, source, reason, image_key AS "imageKey", confirmed
          FROM executor_layouts WHERE launch_id = ${launchId}`.pipe(Effect.orDie);
        if (rows[0] === undefined) return null;
        return decodeLaunchRow(rows[0]);
      });
      const capabilityOf = Effect.fnUntraced(function* (imageKey: string, runtime: string) {
        const rows = yield* sql`
          SELECT image_key AS "imageKey", runtime, person, missing, confirmed,
                 observed_at AS "observedAt"
          FROM image_layout_capabilities
          WHERE image_key = ${imageKey} AND runtime = ${runtime}`.pipe(Effect.orDie);
        return rows[0] === undefined ? null : decodeCapabilityRow(rows[0]);
      });
      const recordCapability = Effect.fnUntraced(function* (record: CapabilityWrite) {
        // An unconfirmed answer (a shared launch's probe) is a first guess only: it never
        // replaces a recorded answer, sealant's "no" made into a record included.
        yield* (
          record.confirmed
            ? sql`
          INSERT INTO image_layout_capabilities (image_key, runtime, person, missing, confirmed)
          VALUES (${record.imageKey}, ${record.runtime}, ${record.person},
                  ${JSON.stringify(record.missing)}::jsonb, true)
          ON CONFLICT (image_key, runtime) DO UPDATE
            SET person = excluded.person, missing = excluded.missing, confirmed = true,
                observed_at = now()`
            : record.replacing === "unconfirmed"
              ? sql`
          INSERT INTO image_layout_capabilities (image_key, runtime, person, missing, confirmed)
          VALUES (${record.imageKey}, ${record.runtime}, ${record.person},
                  ${JSON.stringify(record.missing)}::jsonb, false)
          ON CONFLICT (image_key, runtime) DO UPDATE
            SET person = excluded.person, missing = excluded.missing, observed_at = now()
            WHERE NOT image_layout_capabilities.confirmed`
              : record.replacing !== undefined
                ? sql`
          INSERT INTO image_layout_capabilities (image_key, runtime, person, missing, confirmed)
          VALUES (${record.imageKey}, ${record.runtime}, ${record.person},
                  ${JSON.stringify(record.missing)}::jsonb, false)
          ON CONFLICT (image_key, runtime) DO UPDATE
            SET person = excluded.person, missing = excluded.missing, confirmed = false,
                observed_at = now()
            WHERE NOT image_layout_capabilities.person
              AND image_layout_capabilities.missing = ${JSON.stringify(record.replacing)}::jsonb`
                : sql`
          INSERT INTO image_layout_capabilities (image_key, runtime, person, missing, confirmed)
          VALUES (${record.imageKey}, ${record.runtime}, ${record.person},
                  ${JSON.stringify(record.missing)}::jsonb, false)
          ON CONFLICT (image_key, runtime) DO NOTHING`
        ).pipe(Effect.orDie);
      });
      const anyRecorded = Effect.fnUntraced(function* () {
        const rows = yield* sql<{ readonly recorded: boolean }>`
          SELECT EXISTS (SELECT 1 FROM executor_layouts WHERE layout = 'person')
              OR EXISTS (SELECT 1 FROM worktrees
                         WHERE harness_layout IS NOT NULL OR harness_layout_requested IS NOT NULL)
              AS recorded`.pipe(Effect.orDie);
        return rows[0]?.recorded === true;
      });
      const preReleaseMigrationOf = Effect.fnUntraced(function* (worktreeId: WorktreeId) {
        const rows = yield* sql`
            SELECT worktree_id AS "worktreeId", capture_id AS "captureId", capture_n AS "captureN",
                   final, credited_to AS "creditedTo", decided_by AS "decidedBy", credited,
                   not_credited AS "notCredited"
            FROM pre_release_migrations WHERE worktree_id = ${worktreeId}`.pipe(Effect.orDie);
        return rows[0] === undefined ? null : decodeMigrationRow(rows[0]);
      });
      const recordPreReleaseMigration = Effect.fnUntraced(function* (
        record: PreReleaseMigrationRecord,
      ) {
        yield* sql`
            INSERT INTO pre_release_migrations
              (worktree_id, capture_id, capture_n, final, credited_to, decided_by, credited,
               not_credited)
            VALUES (${record.worktreeId}, ${record.captureId}, ${record.captureN}, ${record.final},
                    ${record.creditedTo}, ${record.decidedBy},
                    ${JSON.stringify(record.credited)}::jsonb,
                    ${JSON.stringify(record.notCredited)}::jsonb)
            ON CONFLICT (worktree_id) DO UPDATE
              SET capture_id = excluded.capture_id, capture_n = excluded.capture_n,
                  final = excluded.final, credited_to = excluded.credited_to,
                  decided_by = excluded.decided_by, credited = excluded.credited,
                  not_credited = excluded.not_credited, ran_at = now()`.pipe(Effect.orDie);
      });
      const worktreesAwaitingMigration = Effect.fnUntraced(function* () {
        // A removed project's worktree waits for its Restore: nothing of it runs till then.
        const rows = yield* sql<{ readonly id: string }>`
            SELECT w.id FROM worktrees w
            JOIN projects p ON p.id = w.project_id AND p.removed_at IS NULL
            WHERE w.harness_layout = 'person'
              AND NOT EXISTS (SELECT 1 FROM pre_release_migrations m
                              WHERE m.worktree_id = w.id AND m.final)`.pipe(Effect.orDie);
        return rows.map((row) => WorktreeId.make(row.id));
      });
      const sessionOwnersOf = Effect.fnUntraced(function* (worktreeId: WorktreeId) {
        const owners = yield* sql<{ readonly userId: string }>`
          SELECT user_id AS "userId" FROM worktree_session_owners
          WHERE worktree_id = ${worktreeId} ORDER BY user_id`.pipe(Effect.orDie);
        const gaps = yield* sql`
          SELECT 1 FROM worktree_owner_gaps WHERE worktree_id = ${worktreeId}`.pipe(Effect.orDie);
        return { owners: owners.map((row) => row.userId), complete: gaps.length === 0 };
      });
      return HarnessLayoutsRepo.of({
        worktreeLayout,
        requestLayout,
        recordLaunch,
        confirmPerson,
        recordFallback,
        confirm,
        launchLayout,
        anyRecorded,
        capabilityOf,
        recordCapability,
        preReleaseMigrationOf,
        recordPreReleaseMigration,
        worktreesAwaitingMigration,
        sessionOwnersOf,
      });
    });
  static readonly layer: Layer.Layer<HarnessLayoutsRepo, never, PgClient.PgClient> = Layer.effect(
    this,
    this.make,
  );
}
