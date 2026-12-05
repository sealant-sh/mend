import { PgClient } from "@effect/sql-pg";
import type { WorktreeId } from "@mend/domain";
import { Effect, Layer } from "effect";
import * as Context from "effect/Context";

import {
  type CaptureScopeRef,
  type RegisterCapture,
  type SealedCompletion,
  captureScopesOf,
} from "../capture-store.ts";
import { scopesOfRow } from "./internal.ts";

/** The seals that make a capture stand: recorded, re-verified, voided, and the completion a sealed capture proves. */
export interface CaptureSealsRepoShape {
  /**
   * The sealed completion of `executorId`'s final flush on this worktree: under `epoch` when
   * given, else the newest epoch it sealed. Null when that executor never registered a sealed
   * capture — then nothing says its final flush completed.
   */
  readonly sealedCompletion: (
    worktreeId: WorktreeId,
    executorId: string,
    epoch?: number,
  ) => Effect.Effect<SealedCompletion | null>;
  /**
   * Record the `final_seal` of a capture already registered (e2e8 F2): what the register's CAS
   * records with the capture when Mend observed every section restore before it answered, and
   * this records once those checks finish after the register answered `withheld` (reason
   * `verifying`). The same conditions as the CAS's seal: the capture is the chain's head under
   * `epoch` — nothing registered after it — and the live lease under `epoch` names `seal.holder`
   * and the launch `seal.executorId` (or no launch). The lease row, then the chain row, are held
   * `FOR SHARE` (the order a register takes), so neither a register nor a claim nor a release
   * lands between the check and the insert. A seal of a later capture under the epoch is never
   * replaced. True when the seal is recorded for this capture.
   */
  readonly recordSeal: (input: {
    readonly worktreeId: WorktreeId;
    readonly epoch: number;
    readonly captureId: string;
    readonly n: number;
    readonly manifestKey: string;
    readonly names: ReadonlyArray<string>;
    readonly seal: NonNullable<RegisterCapture["seal"]>;
  }) => Effect.Effect<boolean>;
  /**
   * Every object the seal's capture names read back as what its name says, starting at `at`:
   * recorded on the seal while it still names that capture — and only if no upload URL of any
   * epoch its objects live under (`scopes`, 0092, cross-repo decision 31) was handed out since
   * `at` (review 2026-09-28 (8) #5, (10) #5): a compare-and-set against every one of those
   * epochs' recorded write authority, under the locks of their authority rows, taken in one
   * order before that authority is read (0091, cross-repo decision 26), so a URL handed out
   * while the objects were being read back — or while this waited — voids that read. True
   * when it was recorded.
   */
  readonly markSealReverified: (
    worktreeId: WorktreeId,
    epoch: number,
    captureId: string,
    at: Date,
  ) => Effect.Effect<boolean>;
  /** An object the seal's capture names read back as other bytes: it never stands again. */
  readonly voidSeal: (
    worktreeId: WorktreeId,
    epoch: number,
    captureId: string,
    reason: string,
  ) => Effect.Effect<void>;
}

/** The seals that make a capture stand: recorded, re-verified, voided, and the completion a sealed capture proves. */
export class CaptureSealsRepo extends Context.Service<CaptureSealsRepo, CaptureSealsRepoShape>()(
  "@mend/db/repos/capture-store/CaptureSealsRepo",
) {
  static readonly make: Effect.Effect<CaptureSealsRepoShape, never, PgClient.PgClient> = Effect.gen(
    function* () {
      const sql = yield* PgClient.PgClient;
      const sealedCompletion = Effect.fnUntraced(function* (
        worktreeId: WorktreeId,
        executorId: string,
        epoch?: number,
      ) {
        const [row] = yield* sql<{
          readonly worktreeId: WorktreeId;
          readonly epoch: number;
          readonly executorId: string;
          readonly captureId: string;
          readonly n: number;
          readonly sealedAt: Date;
          readonly bootId: string | null;
          readonly bootGeneration: string | number | null;
          readonly observation: string | number | null;
          readonly reverifiedAt: Date | null;
          readonly voidReason: string | null;
          readonly scopes: unknown;
        }>`
        SELECT worktree_id, epoch::int AS epoch, executor_id, capture_id, n, sealed_at, boot_id,
               boot_generation, observation, reverified_at, void_reason, scopes
          FROM capture_seals
         WHERE worktree_id = ${worktreeId}
           AND executor_id = ${executorId}
           AND (${epoch === undefined}::boolean OR epoch = ${epoch ?? 0})
         ORDER BY epoch DESC
         LIMIT 1`.pipe(Effect.orDie);
        return row === undefined
          ? null
          : {
              worktreeId: row.worktreeId,
              epoch: row.epoch,
              executorId: row.executorId,
              captureId: row.captureId,
              n: row.n,
              sealedAt: row.sealedAt,
              bootId: row.bootId,
              bootGeneration: row.bootGeneration === null ? null : Number(row.bootGeneration),
              observation: row.observation === null ? null : Number(row.observation),
              reverifiedAt: row.reverifiedAt,
              voidReason: row.voidReason,
              scopes: scopesOfRow({ worktreeId: row.worktreeId, epoch: row.epoch }, row.scopes),
            };
      });
      /**
       * `lockPutAuthority` for any scope a seal's objects live under — another worktree's too. A
       * worktree that is gone has no row made for it: nothing can be handed out under its prefix.
       */
      const lockScopeAuthority = (scope: CaptureScopeRef) =>
        Effect.gen(function* () {
          yield* sql`
          INSERT INTO capture_put_authority (worktree_id, epoch, expires_at)
          SELECT id, ${scope.epoch}, NULL FROM worktrees WHERE id = ${scope.worktreeId}
          ON CONFLICT (worktree_id, epoch) DO NOTHING`;
          const [row] = yield* sql<{ readonly expiresAt: Date | null }>`
          SELECT expires_at FROM capture_put_authority
           WHERE worktree_id = ${scope.worktreeId} AND epoch = ${scope.epoch}
           FOR UPDATE`;
          return row?.expiresAt ?? null;
        });
      const recordSeal = Effect.fnUntraced(function* (input: {
        readonly worktreeId: WorktreeId;
        readonly epoch: number;
        readonly captureId: string;
        readonly n: number;
        readonly manifestKey: string;
        readonly names: ReadonlyArray<string>;
        readonly seal: NonNullable<RegisterCapture["seal"]>;
      }) {
        const scopes = JSON.stringify(
          captureScopesOf({ worktreeId: input.worktreeId, epoch: input.epoch }, [
            input.manifestKey,
            ...input.names,
            ...(input.seal.scopes ?? []).map(
              (scope) => `captures/${scope.worktreeId}/${scope.epoch}/`,
            ),
          ]),
        );
        const rows = yield* sql
          .withTransaction(
            Effect.gen(function* () {
              yield* sql`
              SELECT 1 FROM worktree_leases WHERE worktree_id = ${input.worktreeId} FOR SHARE`;
              yield* sql`
              SELECT 1 FROM worktree_chain WHERE worktree_id = ${input.worktreeId} FOR SHARE`;
              return yield* sql<{ readonly worktreeId: string }>`
              INSERT INTO capture_seals (worktree_id, epoch, executor_id, capture_id, n, boot_id,
                                         boot_generation, observation, scopes)
              SELECT ${input.worktreeId}, ${input.epoch}, ${input.seal.executorId}, c.id, c.n,
                     ${input.seal.bootId ?? null}::text, ${input.seal.bootGeneration ?? null}::bigint,
                     ${input.seal.observation ?? null}::bigint, ${scopes}::jsonb
                FROM captures c
                JOIN worktree_chain ch ON ch.worktree_id = c.worktree_id
               WHERE c.id = ${input.captureId}
                 AND c.worktree_id = ${input.worktreeId}
                 AND c.epoch = ${input.epoch}
                 AND c.n = ${input.n}
                 AND ch.head_capture = c.id
                 AND ch.head_n = c.n
                 AND ch.head_epoch = ${input.epoch}
                 AND EXISTS (
                   SELECT 1 FROM worktree_leases
                    WHERE worktree_id = ${input.worktreeId}
                      AND epoch = ${input.epoch}
                      AND expires_at > now()
                      AND executor_id = ${input.seal.holder}
                      AND (launch_id IS NULL OR launch_id = ${input.seal.executorId}))
              ON CONFLICT (worktree_id, epoch) DO UPDATE
                 SET executor_id = EXCLUDED.executor_id, capture_id = EXCLUDED.capture_id,
                     n = EXCLUDED.n, sealed_at = now(), boot_id = EXCLUDED.boot_id,
                     boot_generation = EXCLUDED.boot_generation, observation = EXCLUDED.observation,
                     scopes = EXCLUDED.scopes, reverified_at = NULL, void_reason = NULL
               WHERE capture_seals.n < EXCLUDED.n
              RETURNING worktree_id`;
            }),
          )
          .pipe(Effect.orDie);
        return rows.length > 0;
      });
      const markSealReverified = Effect.fnUntraced(function* (
        worktreeId: WorktreeId,
        epoch: number,
        captureId: string,
        at: Date,
      ) {
        // Every authority row the seal's objects live under first (0092), in one order, then the
        // authority as it is now: `recordPutAuthority` takes the same lock on its epoch's row
        // before it records, so authority is either committed before this reads it (and refuses
        // the mark when it outlives `at`) or recorded after this commits — when it sees the seal
        // and hands out no URL that could replace what the seal names.
        const marked = yield* sql
          .withTransaction(
            Effect.gen(function* () {
              const [seal] = yield* sql<{ readonly scopes: unknown }>`
              SELECT scopes FROM capture_seals
               WHERE worktree_id = ${worktreeId} AND epoch = ${epoch}
                 AND capture_id = ${captureId} AND void_reason IS NULL`;
              if (seal === undefined) return false;
              const scopes = scopesOfRow({ worktreeId, epoch }, seal.scopes);
              for (const scope of scopes) {
                const authority = yield* lockScopeAuthority(scope);
                if (authority !== null && authority.getTime() > at.getTime()) return false;
              }
              const rows = yield* sql<{ readonly captureId: string }>`
              UPDATE capture_seals
                 SET reverified_at = GREATEST(COALESCE(reverified_at, ${at}), ${at})
               WHERE worktree_id = ${worktreeId} AND epoch = ${epoch}
                 AND capture_id = ${captureId} AND void_reason IS NULL
              RETURNING capture_id`;
              return rows.length > 0;
            }),
          )
          .pipe(Effect.orDie);
        return marked;
      });
      const voidSeal = Effect.fnUntraced(function* (
        worktreeId: WorktreeId,
        epoch: number,
        captureId: string,
        reason: string,
      ) {
        yield* sql`
        UPDATE capture_seals SET void_reason = COALESCE(void_reason, ${reason})
         WHERE worktree_id = ${worktreeId} AND epoch = ${epoch}
           AND capture_id = ${captureId}`.pipe(Effect.orDie);
      });
      return CaptureSealsRepo.of({
        sealedCompletion,
        recordSeal,
        markSealReverified,
        voidSeal,
      });
    },
  );
  static readonly layer: Layer.Layer<CaptureSealsRepo, never, PgClient.PgClient> = Layer.effect(
    this,
    this.make,
  );
}
