import { PgClient } from "@effect/sql-pg";
import type { ProjectId, WorktreeId } from "@mend/domain";
import { eq, inArray, sql as drizzleSql } from "drizzle-orm";
import { DateTime, Effect, Layer, Schema } from "effect";
import * as Context from "effect/Context";
import type { Statement } from "effect/sql";

import { MendDB } from "../../client.ts";
import { type PackRow, type PackState, packs } from "../../schema/workbench.ts";
import { type DeletionClaim, type PackRecord, type ReferenceState } from "../capture-store.ts";
import { ReferenceStateRow, digestOf } from "./internal.ts";

/** Retention over the capture store: packs and their state, what is still referenced, and condemned objects through their deletion. */
export interface CaptureRetentionRepoShape {
  /**
   * Upsert pack rows (state `uploaded` unless already further along). A `retired` row whose
   * content a capture names again under a new key is live again at that key.
   */
  readonly recordPacks: (records: ReadonlyArray<PackRecord>) => Effect.Effect<void>;
  readonly listPacks: (state?: PackState) => Effect.Effect<ReadonlyArray<PackRow>>;
  readonly setPackState: (packIds: ReadonlyArray<string>, state: PackState) => Effect.Effect<void>;
  /**
   * A register's first read, before it checks the bucket: the guards of the chains owning the
   * objects it names, and which of those objects retention condemned — one snapshot.
   */
  readonly referenceState: (
    worktreeIds: ReadonlyArray<WorktreeId>,
    keys: ReadonlyArray<string>,
  ) => Effect.Effect<ReferenceState>;
  /**
   * Retention: tombstone `keys` (objects of `worktreeId`'s chain no row names) while the
   * chain's guard still reads `guard` — no register has named anything of the chain since
   * retention read it — bump the guard, and hold `claim` on every key until
   * `finishDeletion`. False: something moved; delete nothing.
   */
  readonly condemn: (
    worktreeId: WorktreeId,
    guard: number,
    keys: ReadonlyArray<string>,
    claim: DeletionClaim,
  ) => Effect.Effect<boolean>;
  /**
   * Of `keys`, the stored objects of the worktrees `own` (and of project `projectId`'s own
   * packs) that a capture or a summary of any other worktree still names, as a pack, its
   * index, a tree under the same prefix, a manifest or a summary: what a purge keeps. Read in
   * one statement over the names that fall under those prefixes; it may answer more than
   * keysOfSections would, never less.
   */
  readonly referencedElsewhere: (input: {
    readonly projectId: ProjectId;
    readonly own: ReadonlyArray<WorktreeId>;
    readonly keys: ReadonlyArray<string>;
  }) => Effect.Effect<ReadonlySet<string>>;
  /**
   * A purge's `condemn` of a removed project's chain: authorized only while the project's
   * `deleting` mark is `fenceId` and fresh, read under the project's lock.
   */
  readonly condemnForPurge: (input: {
    readonly worktreeId: WorktreeId;
    readonly guard: number;
    readonly keys: ReadonlyArray<string>;
    readonly claim: DeletionClaim;
    readonly projectId: ProjectId;
    readonly fenceId: string;
  }) => Effect.Effect<boolean>;
  /**
   * Retention, before it deletes: extend every claim `token` holds by `ttlSeconds`. Only while
   * none of them has lapsed — a lapsed one is renewed never, since a register may have brought
   * its key back. The number renewed: fewer than the keys condemned means stop deleting.
   */
  readonly renewDeletion: (token: string, ttlSeconds: number) => Effect.Effect<number>;
  /**
   * Retention, done with one condemnation: the tombstones of `deleted` read deleted (their
   * bytes are gone), and every claim `token` holds ends. A key whose delete failed keeps its
   * tombstone undeleted, so a register naming it is refused until a later pass removes it.
   */
  readonly finishDeletion: (token: string, deleted: ReadonlyArray<string>) => Effect.Effect<void>;
  /** Drop thinned capture rows; `checkpoints.capture_id` nulls and summaries cascade. */
  readonly deleteCaptures: (
    worktreeId: WorktreeId,
    captureIds: ReadonlyArray<string>,
  ) => Effect.Effect<ReadonlyArray<string>>;
}

/** Retention over the capture store: packs and their state, what is still referenced, and condemned objects through their deletion. */
export class CaptureRetentionRepo extends Context.Service<
  CaptureRetentionRepo,
  CaptureRetentionRepoShape
>()("@mend/db/repos/capture-store/CaptureRetentionRepo") {
  static readonly make: Effect.Effect<
    CaptureRetentionRepoShape,
    never,
    MendDB | PgClient.PgClient
  > = Effect.gen(function* () {
    const db = yield* MendDB;
    const sql = yield* PgClient.PgClient;
    const recordPacks = Effect.fnUntraced(function* (records: ReadonlyArray<PackRecord>) {
      // One row per digest: an upsert may not touch the same row twice in one statement.
      const byDigest = new Map<string, PackRecord>();
      for (const record of records) {
        if (!byDigest.has(digestOf(record.key))) byDigest.set(digestOf(record.key), record);
      }
      const unique = [...byDigest.values()];
      if (unique.length === 0) return;
      yield* db
        .insert(packs)
        .values(
          unique.map((record) => ({
            id: digestOf(record.key),
            key: record.key,
            class: record.class,
            bytes: record.bytes,
            worktreeId: record.worktreeId,
            epoch: record.epoch,
            platform: record.platform,
          })),
        )
        // A retired pack (its key condemned for good) whose content a register names again under
        // a new key — a new generation or epoch — is live again at that key, so a later pass
        // weighs and retires it there.
        .onConflictDoUpdate({
          target: packs.id,
          set: {
            state: "uploaded",
            key: drizzleSql`excluded.key`,
            updatedAt: yield* DateTime.nowAsDate,
          },
          setWhere: eq(packs.state, "retired"),
        })
        .pipe(Effect.orDie);
    });
    const referenceState = Effect.fnUntraced(function* (
      worktreeIds: ReadonlyArray<WorktreeId>,
      keys: ReadonlyArray<string>,
    ) {
      // One statement, so the guards and the tombstones come from one snapshot: a tombstone
      // written after it was taken bumped a guard this read returns stale.
      const [row] = yield* sql<{ readonly guards: unknown; readonly tombstones: unknown }>`
        SELECT
          (SELECT coalesce(jsonb_object_agg(worktree_id, guard), '{}'::jsonb)
             FROM worktree_chain
            WHERE worktree_id IN (SELECT jsonb_array_elements_text(${JSON.stringify(worktreeIds)}::jsonb)))
            AS guards,
          (SELECT coalesce(jsonb_agg(jsonb_build_object(
                     'key', t.key,
                     'deleted', t.deleted_at IS NOT NULL AND NOT EXISTS (
                       SELECT 1 FROM capture_deletion_claims d
                        WHERE d.key = t.key AND d.expires_at > now()))),
                   '[]'::jsonb)
             FROM capture_tombstones t
            WHERE t.key IN (SELECT jsonb_array_elements_text(${JSON.stringify(keys)}::jsonb)))
            AS tombstones`.pipe(Effect.orDie);
      const decoded = Schema.decodeUnknownSync(ReferenceStateRow)(row ?? {});
      const guards = new Map<WorktreeId, number>();
      for (const worktreeId of worktreeIds) {
        const guard = decoded.guards[worktreeId];
        if (guard !== undefined) guards.set(worktreeId, Number(guard));
      }
      return { guards, tombstones: decoded.tombstones };
    });
    const whileListed = <A>(worktreeId: WorktreeId, otherwise: A, action: Effect.Effect<A>) =>
      sql
        .withTransaction(
          Effect.gen(function* () {
            const rows =
              yield* sql`SELECT p.id FROM projects p JOIN worktrees w ON w.project_id = p.id
        WHERE w.id = ${worktreeId} AND p.removed_at IS NULL
          AND NOT removal_fence_marked(p.removal_phase, p.removal_since) FOR SHARE OF p`;
            if (rows.length > 0) return yield* action;
            const orphan =
              yield* sql`SELECT 1 FROM worktree_chain WHERE worktree_id = ${worktreeId} AND orphaned FOR SHARE`;
            return orphan.length === 0 ? otherwise : yield* action;
          }),
        )
        .pipe(Effect.orDie);
    /**
     * Tombstones `keys` and holds `hold` on each, in one statement that lands only while the
     * chain's guard still reads `guard` and `admitted` holds for it.
     */
    const condemnStatement = (
      worktreeId: WorktreeId,
      guard: number,
      keys: ReadonlyArray<string>,
      hold: DeletionClaim,
      admitted: Statement.Fragment,
    ) =>
      Effect.gen(function* () {
        const rows = yield* sql<{ readonly worktreeId: string }>`
        WITH ch AS (
          UPDATE worktree_chain SET guard = guard + 1
           WHERE worktree_id = ${worktreeId} AND guard = ${guard} AND ${admitted}
           RETURNING worktree_id
        ),
        t AS (
          INSERT INTO capture_tombstones (key, worktree_id)
          SELECT k.key, ch.worktree_id
            FROM ch, jsonb_array_elements_text(${JSON.stringify(keys)}::jsonb) AS k(key)
          ON CONFLICT (key) DO UPDATE SET deleted_at = NULL, created_at = now()
          RETURNING key
        ),
        c AS (
          INSERT INTO capture_deletion_claims (key, token, expires_at)
          SELECT t.key, ${hold.token}, now() + make_interval(secs => ${hold.ttlSeconds})
            FROM t
          ON CONFLICT (key, token) DO NOTHING
          RETURNING key
        )
        SELECT worktree_id FROM ch`;
        return rows.length > 0;
      });
    const condemn = Effect.fnUntraced(function* (
      worktreeId: WorktreeId,
      guard: number,
      keys: ReadonlyArray<string>,
      hold: DeletionClaim,
    ) {
      if (keys.length === 0) return true;
      // A tombstone already there (a pass that condemned it and failed to delete, one whose
      // bytes came back, or one another pass still holds) is condemned again: its bytes may be
      // going now. The claim rows land in the same statement, only if the guard held.
      return yield* whileListed(
        worktreeId,
        false,
        condemnStatement(
          worktreeId,
          guard,
          keys,
          hold,
          sql`(orphaned OR EXISTS (SELECT 1 FROM worktrees w JOIN projects p ON p.id = w.project_id
               WHERE w.id = ${worktreeId} AND p.removed_at IS NULL
                 AND NOT removal_fence_marked(p.removal_phase, p.removal_since)))`,
        ).pipe(Effect.orDie),
      );
    });
    const referencedElsewhere = Effect.fnUntraced(function* (input: {
      readonly projectId: ProjectId;
      readonly own: ReadonlyArray<WorktreeId>;
      readonly keys: ReadonlyArray<string>;
    }) {
      if (input.keys.length === 0) return new Set<string>();
      // `_` in an id widens a pattern: more names read, never fewer.
      const patterns = [
        `projects/${input.projectId}/%`,
        ...input.own.flatMap((id) => [`captures/${id}/%`, `changes/${id}/%`]),
      ];
      const own = [...input.own];
      const rows = yield* sql<{ readonly key: string }>`
        WITH names AS (
          SELECT s #>> '{}' AS name
            FROM captures c,
                 jsonb_path_query(c.sections, 'strict $.** ? (@.type() == "string")') s
           WHERE NOT (c.worktree_id = ANY(${own}::text[]))
             AND (s #>> '{}') LIKE ANY(${patterns}::text[])
          UNION SELECT c.manifest_key FROM captures c
           WHERE NOT (c.worktree_id = ANY(${own}::text[])) AND c.manifest_key LIKE ANY(${patterns}::text[])
          UNION SELECT k.key FROM capture_summaries k
           WHERE NOT (k.worktree_id = ANY(${own}::text[])) AND k.key LIKE ANY(${patterns}::text[]))
        SELECT key FROM unnest(${[...input.keys]}::text[]) AS key
         WHERE EXISTS (SELECT 1 FROM names n WHERE n.name = key
            OR (key LIKE '%.idx' AND n.name = left(key, -4))
            OR (strpos(key, '/trees/') > 0
                AND starts_with(n.name, left(key, strpos(key, '/trees/') + 6))))`.pipe(
        Effect.orDie,
      );
      return new Set(rows.map((row) => row.key));
    });
    const condemnForPurge = Effect.fnUntraced(function* (input: {
      readonly worktreeId: WorktreeId;
      readonly guard: number;
      readonly keys: ReadonlyArray<string>;
      readonly claim: DeletionClaim;
      readonly projectId: ProjectId;
      readonly fenceId: string;
    }) {
      if (input.keys.length === 0) return true;
      return yield* sql
        .withTransaction(
          Effect.gen(function* () {
            const held = yield* sql`SELECT 1 FROM projects p JOIN worktrees w ON w.project_id = p.id
              WHERE w.id = ${input.worktreeId} AND p.id = ${input.projectId}
                AND p.removal_phase = 'deleting' AND p.removal_id = ${input.fenceId}
                AND removal_fence_fresh(p.removal_since) FOR SHARE OF p`;
            if (held.length === 0) return false;
            return yield* condemnStatement(
              input.worktreeId,
              input.guard,
              input.keys,
              input.claim,
              sql`true`,
            );
          }),
        )
        .pipe(Effect.orDie);
    });
    const renewDeletion = Effect.fnUntraced(function* (token: string, ttlSeconds: number) {
      const rows = yield* sql<{ readonly key: string }>`
        UPDATE capture_deletion_claims
           SET expires_at = now() + make_interval(secs => ${ttlSeconds})
         WHERE token = ${token}
           AND NOT EXISTS (
             SELECT 1 FROM capture_deletion_claims
              WHERE token = ${token} AND expires_at <= now())
         RETURNING key`.pipe(Effect.orDie);
      return rows.length;
    });
    const finishDeletion = Effect.fnUntraced(function* (
      token: string,
      deleted: ReadonlyArray<string>,
    ) {
      yield* sql`
        WITH settled AS (
          UPDATE capture_tombstones SET deleted_at = now()
           WHERE key IN (SELECT jsonb_array_elements_text(${JSON.stringify(deleted)}::jsonb))
             AND deleted_at IS NULL
           RETURNING key
        )
        DELETE FROM capture_deletion_claims WHERE token = ${token}`.pipe(Effect.orDie);
    });
    const deleteCaptures = Effect.fnUntraced(function* (
      worktreeId: WorktreeId,
      captureIds: ReadonlyArray<string>,
    ) {
      if (captureIds.length === 0) return [];
      // Never the head, whatever the caller computed: the chain pointer stays consistent.
      return yield* whileListed(
        worktreeId,
        [],
        Effect.gen(function* () {
          const rows = yield* sql<{ readonly id: string }>`
        DELETE FROM captures c
         USING worktree_chain ch
         WHERE c.worktree_id = ${worktreeId}
           AND ch.worktree_id = c.worktree_id
           AND c.id <> ch.head_capture
           AND EXISTS (SELECT 1 FROM worktrees w JOIN projects p ON p.id = w.project_id
             WHERE w.id = c.worktree_id AND p.removed_at IS NULL
               AND NOT removal_fence_marked(p.removal_phase, p.removal_since))
           AND c.id IN ${sql.in([...captureIds])}
         RETURNING c.id`.pipe(Effect.orDie);
          return rows.map((row) => row.id);
        }),
      );
    });
    const listPacks = Effect.fnUntraced(function* (state?: PackState) {
      const query = db.select().from(packs);
      const rows = yield* (state === undefined ? query : query.where(eq(packs.state, state))).pipe(
        Effect.orDie,
      );
      return rows;
    });
    const setPackState = Effect.fnUntraced(function* (
      packIds: ReadonlyArray<string>,
      state: PackState,
    ) {
      if (packIds.length === 0) return;
      yield* db
        .update(packs)
        .set({ state, updatedAt: yield* DateTime.nowAsDate })
        .where(inArray(packs.id, [...packIds]))
        .pipe(Effect.orDie);
    });
    return CaptureRetentionRepo.of({
      recordPacks,
      listPacks,
      setPackState,
      referenceState,
      condemn,
      referencedElsewhere,
      condemnForPurge,
      renewDeletion,
      finishDeletion,
      deleteCaptures,
    });
  });
  static readonly layer: Layer.Layer<CaptureRetentionRepo, never, MendDB | PgClient.PgClient> =
    Layer.effect(this, this.make);
}
