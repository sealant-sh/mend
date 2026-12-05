import { PgClient } from "@effect/sql-pg";
import type { WorktreeId } from "@mend/domain";
import { Effect, Layer } from "effect";
import * as Context from "effect/Context";

import {
  type CaptureScopeRef,
  type LeaseHolder,
  type PutAuthorityRecord,
} from "../capture-store.ts";

/** What an executor may upload: the signed URLs and upload windows handed out under each epoch, the pack index bindings, and what each launch listed. */
export interface CaptureUploadAuthorityRepoShape {
  /**
   * Upload URLs under `worktreeId`'s `epoch` prefix can write until `expiresAt` (0089, review
   * 2026-09-28 (7) #8): kept as the latest such time. Recorded before the URL is handed out.
   * Serialized with `markSealReverified` on the epoch's authority row (0091, cross-repo decision
   * 26, review 2026-09-28 (9) #6): the row is locked first, and what is recorded is read after
   * the lock.
   * - With `holder` (cross-repo decision 31, review 2026-09-28 (10) #5), the lease is read
   *   under the same transaction, its row held `FOR SHARE` (the order a register takes, so a
   *   claim or a release waits for this): nothing is recorded unless it is still live, under
   *   `epoch`, held by that holder and launch. A request admitted before its bucket reads never
   *   records authority for an epoch that ended while it waited.
   * - A recorded (not void) seal whose objects live under this prefix — of any epoch, any
   *   worktree (`capture_seals.scopes`, 0092) — names objects no overwrite-capable URL may
   *   reach: authority is recorded only when every such seal is among `checkedSeals` — the
   *   caller found none of their keys among the objects it is handing URLs out for — else
   *   nothing is recorded and those seals are named, for the caller to check.
   */
  readonly recordPutAuthority: (
    worktreeId: WorktreeId,
    epoch: number,
    expiresAt: Date,
    checkedSeals?: ReadonlyArray<string>,
    holder?: LeaseHolder,
  ) => Effect.Effect<PutAuthorityRecord>;
  /**
   * Records until when a write Mend lets out could still land bytes under the worktree's
   * prefixes: URLs bound to their bytes, or Mend's own put. Neither may replace an object, so no
   * seal waits on it, but purge does. False, and nothing may be written: `lease` is given and no
   * longer holds, or the project was removed.
   */
  readonly recordUploadWindow: (
    worktreeId: WorktreeId,
    until: Date,
    lease?: { readonly epoch: number; readonly holder: LeaseHolder },
  ) => Effect.Effect<boolean>;
  /**
   * The latest expiry of an upload URL handed out under any epoch of these worktrees, write
   * authority or bound to its bytes.
   */
  readonly putAuthorityUntilFor: (
    worktreeIds: ReadonlyArray<WorktreeId>,
  ) => Effect.Effect<Date | null>;
  /** The latest expiry of an upload URL handed out under that epoch's prefix, or null. */
  readonly putAuthorityUntil: (worktreeId: WorktreeId, epoch: number) => Effect.Effect<Date | null>;
  /**
   * The latest expiry of an upload URL handed out under any of `scopes` (0092): what a seal
   * whose objects live under them stands over. Null when none was.
   */
  readonly putAuthorityUntilOver: (
    scopes: ReadonlyArray<CaptureScopeRef>,
  ) => Effect.Effect<Date | null>;
  /**
   * What is on record about upload URLs that could replace an object under `scopes`, read in
   * one statement: `until`, the latest expiry of an unbound URL handed out under any of them
   * (`putAuthorityUntilOver`), and `spokenFor`, whether that record is whole. It is whole when
   * every worktree is there (one that is gone took its rows with it, and a URL handed out
   * before it went may still live) and `at` is past the cutover of migration 0099 (before it,
   * the server this one replaced may have bound a pack index URL nothing recorded). One
   * statement, so a worktree removed while a seal is being decided is either seen gone or
   * seen with its authority, never neither.
   */
  readonly sealAuthorityOver: (
    scopes: ReadonlyArray<CaptureScopeRef>,
    at: Date,
  ) => Effect.Effect<{ readonly until: Date | null; readonly spokenFor: boolean }>;
  /**
   * Record what the executor launch `launchId` listed in `plan.get`'s `upload_answers` (0100):
   * the latest plan's list replaces the one before.
   */
  readonly noteLaunchAnswers: (
    launchId: string,
    answers: ReadonlyArray<string>,
  ) => Effect.Effect<void>;
  /** What `launchId` last listed (`noteLaunchAnswers`); null when it never planned on record. */
  readonly launchAnswers: (launchId: string) => Effect.Effect<ReadonlyArray<string> | null>;
  /**
   * Bind the pack index `key` to `sha256` until `until` (0099, ADR 0002 decision 48), in one
   * step: `conflict` while a binding live at `now` names other bytes. A binding for the same
   * bytes is extended, never shortened. `fresh` says no live binding was there before. A binding is
   * never given back: nothing in its row says which call a signed URL under it belongs to.
   */
  readonly reserveBoundIndex: (
    key: string,
    sha256: string,
    now: Date,
    until: Date,
  ) => Effect.Effect<
    { readonly outcome: "reserved"; readonly fresh: boolean } | { readonly outcome: "conflict" }
  >;
  /**
   * Extend `key`'s binding to `until`: a URL is good from when it was signed. False when no
   * binding of `key` to `sha256` is live at `at`: the URL just signed is on no record, and must
   * not leave Mend. A binding that lapsed is never revived (Astra review, 2026-10-02): a seal
   * may have stood over other bytes since, and a URL for these would replace them.
   */
  readonly extendBoundIndex: (
    key: string,
    sha256: string,
    at: Date,
    until: Date,
  ) => Effect.Effect<boolean>;
  /** The bindings among `keys` still live at `at`. */
  readonly boundIndexesAmong: (
    keys: ReadonlyArray<string>,
    at: Date,
  ) => Effect.Effect<
    ReadonlyArray<{ readonly key: string; readonly sha256: string; readonly until: Date }>
  >;
}

/** What an executor may upload: the signed URLs and upload windows handed out under each epoch, the pack index bindings, and what each launch listed. */
export class CaptureUploadAuthorityRepo extends Context.Service<
  CaptureUploadAuthorityRepo,
  CaptureUploadAuthorityRepoShape
>()("@mend/db/repos/capture-store/CaptureUploadAuthorityRepo") {
  static readonly make: Effect.Effect<CaptureUploadAuthorityRepoShape, never, PgClient.PgClient> =
    Effect.gen(function* () {
      const sql = yield* PgClient.PgClient;
      /**
       * The epoch's authority row, locked for the rest of the transaction, as it is now (0091): it
       * is created with no authority when absent (a concurrent creator's insert is waited for), and
       * read by a statement of its own after the lock — each statement reads what committed before
       * it began, so nothing committed while this waited is missed.
       */
      const lockPutAuthority = (worktreeId: WorktreeId, epoch: number) =>
        Effect.gen(function* () {
          yield* sql`
          INSERT INTO capture_put_authority (worktree_id, epoch, expires_at)
          VALUES (${worktreeId}, ${epoch}, NULL)
          ON CONFLICT (worktree_id, epoch) DO NOTHING`;
          const [row] = yield* sql<{ readonly expiresAt: Date | null }>`
          SELECT expires_at FROM capture_put_authority
           WHERE worktree_id = ${worktreeId} AND epoch = ${epoch}
           FOR UPDATE`;
          return row?.expiresAt ?? null;
        });
      /**
       * Whether an upload URL may leave under the epoch now. The lease first, held `FOR SHARE` (the
       * order a register takes: lease, then the rest), and read as it is now: a claim or a release
       * waits for this transaction, and one that committed while the request did its bucket reads is
       * seen here. A removed project is issued no upload URL, its row held so a removal waits: purge
       * refuses only while earlier ones are valid.
       */
      const uploadAdmitted = (worktreeId: WorktreeId, epoch: number, holder?: LeaseHolder) =>
        Effect.gen(function* () {
          if (holder !== undefined) {
            const [lease] = yield* sql<{ readonly held: boolean }>`
            SELECT (epoch = ${epoch} AND expires_at > now()
                    AND executor_id = ${holder.executorId}
                    AND (launch_id IS NULL OR launch_id = ${holder.launchId})) AS held
              FROM worktree_leases WHERE worktree_id = ${worktreeId}
               FOR SHARE`;
            if (lease?.held !== true) return false;
          }
          const [parent] = yield* sql<{ readonly removed: boolean }>`
          SELECT p.removed_at IS NOT NULL AS removed
            FROM projects p JOIN worktrees w ON w.project_id = p.id
           WHERE w.id = ${worktreeId} FOR SHARE OF p`;
          return parent?.removed !== true;
        });
      const recordUploadWindow = Effect.fnUntraced(function* (
        worktreeId: WorktreeId,
        until: Date,
        lease?: { readonly epoch: number; readonly holder: LeaseHolder },
      ) {
        return yield* sql
          .withTransaction(
            Effect.gen(function* () {
              if (!(yield* uploadAdmitted(worktreeId, lease?.epoch ?? 0, lease?.holder)))
                return false;
              yield* sql`
              INSERT INTO capture_upload_windows (worktree_id, until) VALUES (${worktreeId}, ${until})
              ON CONFLICT (worktree_id) DO UPDATE
                SET until = GREATEST(capture_upload_windows.until, EXCLUDED.until)`;
              return true;
            }),
          )
          .pipe(Effect.orDie);
      });
      const recordPutAuthority = Effect.fnUntraced(function* (
        worktreeId: WorktreeId,
        epoch: number,
        expiresAt: Date,
        checkedSeals?: ReadonlyArray<string>,
        holder?: LeaseHolder,
      ) {
        return yield* sql
          .withTransaction(
            Effect.gen(function* () {
              if (!(yield* uploadAdmitted(worktreeId, epoch, holder)))
                return { recorded: false, reason: "lease" } as const;
              yield* lockPutAuthority(worktreeId, epoch);
              // Read after the lock: a seal marked while this waited is seen. Every seal whose
              // objects live under this prefix, whatever epoch or worktree it seals (0092).
              const seals = yield* sql<{ readonly captureId: string }>`
              SELECT capture_id FROM capture_seals
               WHERE void_reason IS NULL
                 AND ((worktree_id = ${worktreeId} AND epoch = ${epoch})
                      OR scopes @> jsonb_build_array(jsonb_build_object(
                           'worktreeId', ${worktreeId}::text, 'epoch', ${epoch}::bigint)))`;
              const checked = new Set(checkedSeals ?? []);
              const unchecked = seals.filter((seal) => !checked.has(seal.captureId));
              if (unchecked.length > 0) {
                return {
                  recorded: false,
                  reason: "sealed",
                  sealedCaptures: seals.map((seal) => seal.captureId).toSorted(),
                } as const;
              }
              yield* sql`
              UPDATE capture_put_authority
                 SET expires_at = GREATEST(COALESCE(expires_at, ${expiresAt}), ${expiresAt})
               WHERE worktree_id = ${worktreeId} AND epoch = ${epoch}`;
              return { recorded: true } as const;
            }),
          )
          .pipe(Effect.orDie);
      });
      const putAuthorityUntil = Effect.fnUntraced(function* (
        worktreeId: WorktreeId,
        epoch: number,
      ) {
        const [row] = yield* sql<{ readonly expiresAt: Date | null }>`
        SELECT expires_at FROM capture_put_authority
         WHERE worktree_id = ${worktreeId} AND epoch = ${epoch}`.pipe(Effect.orDie);
        return row?.expiresAt ?? null;
      });
      const putAuthorityUntilFor = Effect.fnUntraced(function* (
        worktreeIds: ReadonlyArray<WorktreeId>,
      ) {
        if (worktreeIds.length === 0) return null;
        const [row] = yield* sql<{ readonly expiresAt: Date | null }>`
        SELECT GREATEST(
          (SELECT max(expires_at) FROM capture_put_authority
            WHERE worktree_id IN ${sql.in([...worktreeIds])}),
          (SELECT max(until) FROM capture_upload_windows
            WHERE worktree_id IN ${sql.in([...worktreeIds])})) AS expires_at`.pipe(Effect.orDie);
        return row?.expiresAt ?? null;
      });
      const putAuthorityUntilOver = Effect.fnUntraced(function* (
        scopes: ReadonlyArray<CaptureScopeRef>,
      ) {
        if (scopes.length === 0) return null;
        const [row] = yield* sql<{ readonly expiresAt: Date | null }>`
        SELECT max(a.expires_at) AS expires_at
          FROM capture_put_authority a
          JOIN jsonb_to_recordset(${JSON.stringify(scopes)}::jsonb)
               AS s("worktreeId" text, epoch bigint)
            ON a.worktree_id = s."worktreeId" AND a.epoch = s.epoch`.pipe(Effect.orDie);
        return row?.expiresAt ?? null;
      });
      const sealAuthorityOver = Effect.fnUntraced(function* (
        scopes: ReadonlyArray<CaptureScopeRef>,
        at: Date,
      ) {
        const wanted = [...new Set(scopes.map((scope) => scope.worktreeId))];
        const [row] = yield* sql<{
          readonly expiresAt: Date | null;
          readonly found: number;
          readonly cutover: Date | null;
        }>`
        SELECT
          (SELECT max(a.expires_at)
             FROM capture_put_authority a
             JOIN jsonb_to_recordset(${JSON.stringify(scopes)}::jsonb)
                  AS s("worktreeId" text, epoch bigint)
               ON a.worktree_id = s."worktreeId" AND a.epoch = s.epoch) AS expires_at,
          (SELECT count(*)::int FROM worktrees
            WHERE id IN (SELECT jsonb_array_elements_text(${JSON.stringify(wanted)}::jsonb))
          ) AS found,
          (SELECT max(until) FROM capture_bound_index_cutover) AS cutover`.pipe(Effect.orDie);
        const cutover = row?.cutover ?? null;
        return {
          until: row?.expiresAt ?? null,
          spokenFor:
            (row?.found ?? 0) === wanted.length &&
            (cutover === null || at.getTime() >= cutover.getTime()),
        };
      });
      const noteLaunchAnswers = Effect.fnUntraced(function* (
        launchId: string,
        answers: ReadonlyArray<string>,
      ) {
        yield* sql`
        INSERT INTO capture_launch_answers (launch_id, answers, noted_at)
        VALUES (${launchId}, ${JSON.stringify(answers)}::jsonb, now())
        ON CONFLICT (launch_id) DO UPDATE
          SET answers = EXCLUDED.answers, noted_at = EXCLUDED.noted_at`.pipe(Effect.orDie);
        // Launches that last planned two months ago are long gone.
        yield* sql`
        DELETE FROM capture_launch_answers
         WHERE noted_at < now() - interval '60 days'`.pipe(Effect.orDie);
      });
      const launchAnswers = Effect.fnUntraced(function* (launchId: string) {
        const [row] = yield* sql<{ readonly answers: unknown }>`
        SELECT answers FROM capture_launch_answers WHERE launch_id = ${launchId}`.pipe(
          Effect.orDie,
        );
        if (row === undefined) return null;
        const answers = typeof row.answers === "string" ? JSON.parse(row.answers) : row.answers;
        return Array.isArray(answers)
          ? answers.filter((answer): answer is string => typeof answer === "string")
          : [];
      });
      const reserveBoundIndex = Effect.fnUntraced(function* (
        key: string,
        sha256: string,
        now: Date,
        until: Date,
      ) {
        return yield* sql
          .withTransaction(
            Effect.gen(function* () {
              // One reservation of a key at a time, whether or not its row exists yet. The row
              // itself is locked from this read to the write below, so an extension
              // (`extendBoundIndex`) waits and then extends what this wrote: it can never be
              // overwritten with an expiry worked out before it (Astra review, 2026-10-02).
              yield* sql`SELECT pg_advisory_xact_lock(hashtext(${`mend:capture-bound-index:${key}`}))`;
              const [row] = yield* sql<{ readonly sha256: string; readonly until: Date }>`
              SELECT sha256, until FROM capture_bound_indexes WHERE key = ${key} FOR UPDATE`;
              const live = row !== undefined && row.until.getTime() > now.getTime() ? row : null;
              if (live !== null && live.sha256 !== sha256) return { outcome: "conflict" } as const;
              // Never shortened for the same bytes, whatever was read above.
              yield* sql`
              INSERT INTO capture_bound_indexes (key, sha256, until)
              VALUES (${key}, ${sha256}, ${until})
              ON CONFLICT (key) DO UPDATE SET
                until = CASE
                  WHEN capture_bound_indexes.sha256 = EXCLUDED.sha256
                  THEN GREATEST(capture_bound_indexes.until, EXCLUDED.until)
                  ELSE EXCLUDED.until
                END,
                sha256 = EXCLUDED.sha256`;
              // Bindings long dead go, a few at a time. The outer predicate is asked of the row
              // as it is when it is deleted, so one renewed since the inner read stays; rows
              // another reservation holds are skipped, not waited for.
              const cutoff = new Date(now.getTime() - 60 * 60 * 1000);
              yield* sql`
              DELETE FROM capture_bound_indexes
               WHERE until < ${cutoff}
                 AND key IN (
                   SELECT key FROM capture_bound_indexes
                    WHERE until < ${cutoff}
                    LIMIT 200
                      FOR UPDATE SKIP LOCKED)`;
              return { outcome: "reserved", fresh: live === null } as const;
            }),
          )
          .pipe(Effect.orDie);
      });
      const extendBoundIndex = Effect.fnUntraced(function* (
        key: string,
        sha256: string,
        at: Date,
        until: Date,
      ) {
        const rows = yield* sql<{ readonly key: string }>`
        UPDATE capture_bound_indexes SET until = GREATEST(until, ${until})
         WHERE key = ${key} AND sha256 = ${sha256} AND until > ${at}
        RETURNING key`.pipe(Effect.orDie);
        return rows.length > 0;
      });
      const boundIndexesAmong = Effect.fnUntraced(function* (
        keys: ReadonlyArray<string>,
        at: Date,
      ) {
        if (keys.length === 0) return [];
        return yield* sql<{ readonly key: string; readonly sha256: string; readonly until: Date }>`
        SELECT key, sha256, until FROM capture_bound_indexes
         WHERE until > ${at}
           AND key IN (SELECT jsonb_array_elements_text(${JSON.stringify(keys)}::jsonb))`.pipe(
          Effect.orDie,
        );
      });
      return CaptureUploadAuthorityRepo.of({
        recordPutAuthority,
        recordUploadWindow,
        putAuthorityUntilFor,
        putAuthorityUntil,
        putAuthorityUntilOver,
        sealAuthorityOver,
        noteLaunchAnswers,
        launchAnswers,
        reserveBoundIndex,
        extendBoundIndex,
        boundIndexesAmong,
      });
    });
  static readonly layer: Layer.Layer<CaptureUploadAuthorityRepo, never, PgClient.PgClient> =
    Layer.effect(this, this.make);
}
