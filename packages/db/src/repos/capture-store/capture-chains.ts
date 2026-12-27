import { PgClient } from "@effect/sql-pg";
import type { WorktreeId } from "@mend/domain";
import { and, asc, eq, sql as drizzleSql } from "drizzle-orm";
import { Effect, Layer, Option } from "effect";
import * as Context from "effect/Context";

import { MendDB } from "../../client.ts";
import { tryNotifyEvent } from "../../events.ts";
import {
  type CaptureRow,
  captures,
  worktreeChain,
  worktrees,
  projects,
} from "../../schema/workbench.ts";
import {
  CaptureConflictError,
  type CaptureConflictReason,
  type ChainHead,
  LEASE_TTL_SECONDS,
  type LeaseHolder,
  type RegisterCapture,
  type WorktreeLease,
  WorktreeLeasedError,
  captureScopesOf,
} from "../capture-store.ts";
import { worktreeHistoryBlocked } from "../history-fence.ts";
import { projectListed } from "../projects.ts";

/** Each worktree's capture chain and the lease over it: claimed, kept alive, released, and the captures registered on it. */
export interface CaptureChainsRepoShape {
  /** Lease + chain rows for a worktree (idempotent); the worktree row must exist. */
  readonly init: (worktreeId: WorktreeId) => Effect.Effect<void>;
  /**
   * Start, pickup or replacement: bump the epoch and fence the chain in one statement. Fails
   * `WorktreeLeasedError` while another holder's lease is live, and while another executor's
   * lease has lapsed without a `release`: a lapse is a partition until the platform says the
   * executor ended, and that executor may still hold work it has not shipped. The caller
   * confirms the end and releases first (`SessionEngine`); the same executor, or Mend's own
   * short `mend:` claim, may take a lapsed lease again.
   */
  readonly claim: (
    worktreeId: WorktreeId,
    executorId: string,
    ttlSeconds?: number,
    /**
     * The physical launch taking it (cross-repo decision 11): recorded on the lease, and a
     * lapsed lease of the same holder is taken again only by the launch it names (or one it
     * never bound). Absent: Mend's own claims, bound to no launch.
     */
    launchId?: string,
  ) => Effect.Effect<{ readonly epoch: number }, WorktreeLeasedError>;
  /**
   * Renew under the holder's epoch; false = the lease is gone (stop shipping, pause). With
   * `holder`, only while the lease names that holder and that launch (or no launch).
   */
  readonly heartbeat: (
    worktreeId: WorktreeId,
    epoch: number,
    ttlSeconds?: number,
    holder?: LeaseHolder,
  ) => Effect.Effect<boolean>;
  /**
   * The only write that advances truth. `lostAck` is true when the chain already stood at
   * `n` with this very capture id — a retry after a lost acknowledgement, not a conflict.
   */
  readonly register: (
    capture: RegisterCapture,
  ) => Effect.Effect<{ readonly lostAck: boolean }, CaptureConflictError>;
  /**
   * The holder ended (its termination observed, or its final capture registered): the next
   * claimer may take the worktree at once. Clears the holder, so a lapse and a release differ. An
   * executor holds a set's root and every checkout under one launch, so the root's release ends
   * that launch's leases on the checkouts with it.
   */
  readonly release: (worktreeId: WorktreeId, epoch: number) => Effect.Effect<boolean>;
  /**
   * Unplanned offline takeover (ADR 0030 §5.C, SLNT-1589): bump the epoch and sync
   * `worktree_chain.head_epoch` in one atomic CAS statement (`WHERE epoch = $expectedEpoch`),
   * clearing the stale holder with an expired timestamp so the server takeover launch can claim
   * immediately and any waking stale executor receives `409`. A root's takes the checkouts the same
   * executor holds with it, as `release` does.
   */
  readonly fence: (
    worktreeId: WorktreeId,
    expectedEpoch: number,
  ) => Effect.Effect<{ readonly epoch: number }, WorktreeLeasedError>;
  readonly leaseOf: (worktreeId: WorktreeId) => Effect.Effect<WorktreeLease | null>;
  /**
   * Prepare a local result under the current holder's live lease row lock. The synchronous
   * callback performs no I/O or publication mutation: COMMIT may still fail after it runs.
   * None means no callback ran. Claim/release waits until this short transaction closes.
   */
  readonly withCurrentLease: <A>(
    worktreeId: WorktreeId,
    epoch: number,
    holder: LeaseHolder,
    prepare: () => A,
  ) => Effect.Effect<Option.Option<A>>;
  readonly headOf: (worktreeId: WorktreeId) => Effect.Effect<ChainHead | null>;
  /** Every registered capture of the worktree, oldest first. */
  readonly listChain: (worktreeId: WorktreeId) => Effect.Effect<ReadonlyArray<CaptureRow>>;
  readonly captureById: (captureId: string) => Effect.Effect<CaptureRow | null>;
  /** The worktree's first capture, capture 0: what it started from. Null before it registers. */
  readonly firstCapture: (worktreeId: WorktreeId) => Effect.Effect<CaptureRow | null>;
  /** Every chain (retention walks them all; liveness is chain rows, never bucket listings). */
  readonly listChains: () => Effect.Effect<
    ReadonlyArray<{
      readonly worktreeId: WorktreeId;
      readonly headCapture: string | null;
      readonly retained?: boolean;
      readonly headN: number;
      /** Read before any row the caller computes liveness from; `condemn` takes it back. */
      readonly guard: number;
    }>
  >;
}

/** Each worktree's capture chain and the lease over it: claimed, kept alive, released, and the captures registered on it. */
export class CaptureChainsRepo extends Context.Service<CaptureChainsRepo, CaptureChainsRepoShape>()(
  "@mend/db/repos/capture-store/CaptureChainsRepo",
) {
  static readonly make: Effect.Effect<CaptureChainsRepoShape, never, MendDB | PgClient.PgClient> =
    Effect.gen(function* () {
      const db = yield* MendDB;
      const sql = yield* PgClient.PgClient;
      const init = Effect.fnUntraced(function* (worktreeId: WorktreeId) {
        yield* sql`
        INSERT INTO worktree_leases (worktree_id) VALUES (${worktreeId})
        ON CONFLICT (worktree_id) DO NOTHING`.pipe(Effect.orDie);
        yield* sql`
        INSERT INTO worktree_chain (worktree_id) VALUES (${worktreeId})
        ON CONFLICT (worktree_id) DO NOTHING`.pipe(Effect.orDie);
      });
      const claim = Effect.fnUntraced(function* (
        worktreeId: WorktreeId,
        executorId: string,
        ttlSeconds: number = LEASE_TTL_SECONDS,
        launchId?: string,
      ) {
        const launch = launchId ?? null;
        return yield* sql
          .withTransaction(
            Effect.gen(function* () {
              if (yield* worktreeHistoryBlocked(sql, worktreeId))
                return yield* new WorktreeLeasedError({ worktreeId });
              // No executor takes a worktree a removal is checking or deleting (0166), unless its
              // launch was admitted before the mark: the removal reads that admission. The project
              // and worktree rows are locked as the removal locks them, so each sees the other.
              const [fenced] = yield* sql<{ readonly marked: boolean }>`
              SELECT (removal_fence_marked(p.removal_phase, p.removal_since)
                      OR removal_fence_marked(w.removal_phase, w.removal_since))
                     AND NOT removal_fence_admitted(${executorId}) AS marked
                FROM worktrees w JOIN projects p ON p.id = w.project_id
               WHERE w.id = ${worktreeId}
               FOR SHARE OF p, w`;
              if (fenced?.marked === true) return yield* new WorktreeLeasedError({ worktreeId });
              // A concurrent claimer re-evaluates WHERE after the row lock; the chain learns the
              // new epoch in the same statement, so a stale register cannot land between this
              // claim and the new executor's first register.
              const rows = yield* sql<{ readonly epoch: number }>`
              WITH l AS (
                UPDATE worktree_leases
                   SET executor_id = ${executorId},
                       launch_id = ${launch}::text,
                       epoch = epoch + 1,
                       expires_at = now() + make_interval(secs => ${ttlSeconds})
                 WHERE worktree_id = ${worktreeId}
                   AND (expires_at IS NULL OR expires_at < now())
                   AND (executor_id IS NULL
                        OR (executor_id = ${executorId}
                            AND (launch_id IS NULL
                                 OR ${launch}::text IS NULL
                                 OR launch_id = ${launch}::text))
                        OR executor_id LIKE 'mend:%')
                 RETURNING epoch
              )
              UPDATE worktree_chain ch
                 SET head_epoch = l.epoch
                FROM l
               WHERE ch.worktree_id = ${worktreeId}
               RETURNING l.epoch::int AS epoch`;
              const row = rows[0];
              if (row === undefined) return yield* new WorktreeLeasedError({ worktreeId });
              return { epoch: row.epoch };
            }),
          )
          .pipe(Effect.catchTag("SqlError", Effect.die));
      });
      const withCurrentLease: CaptureChainsRepoShape["withCurrentLease"] = (
        worktreeId,
        epoch,
        holder,
        prepare,
      ) =>
        sql
          .withTransaction(
            Effect.gen(function* () {
              const [lease] = yield* sql<{ readonly held: boolean }>`
          SELECT (epoch = ${epoch} AND expires_at > clock_timestamp()
                  AND executor_id = ${holder.executorId}
                  AND (launch_id IS NULL OR launch_id = ${holder.launchId})) AS held
            FROM worktree_leases WHERE worktree_id = ${worktreeId} FOR SHARE`;
              if (lease?.held !== true) return Option.none();
              return Option.some(yield* Effect.sync(prepare));
            }),
          )
          .pipe(Effect.orDie);
      const heartbeat = Effect.fnUntraced(function* (
        worktreeId: WorktreeId,
        epoch: number,
        ttlSeconds: number = LEASE_TTL_SECONDS,
        holder?: LeaseHolder,
      ) {
        const rows = yield* sql<{ readonly worktreeId: string }>`
        UPDATE worktree_leases
           SET expires_at = now() + make_interval(secs => ${ttlSeconds})
         WHERE worktree_id = ${worktreeId} AND epoch = ${epoch} AND executor_id IS NOT NULL
           AND (${holder === undefined}::boolean
                OR (executor_id = ${holder?.executorId ?? ""}
                    AND (launch_id IS NULL OR launch_id = ${holder?.launchId ?? ""})))
         RETURNING worktree_id`.pipe(Effect.orDie);
        return rows.length > 0;
      });
      const register = Effect.fnUntraced(function* (capture: RegisterCapture) {
        // The CAS joins the live lease row; the captures row exists only if the CAS matched.
        // `head_capture IS NOT DISTINCT FROM $parent` is the wrong-parent check (NULL for n = 0).
        // Every chain whose objects the capture names must still hold the guard the register read
        // before it looked in the bucket (each UPDATE re-reads its row after a concurrent writer's
        // lock, so a retention pass that condemned anything in between makes this one miss), and
        // each is bumped, so a retention pass that read before this lands misses instead.
        const guards = capture.guards ?? [];
        const ownGuard = guards.find((entry) => entry.worktreeId === capture.worktreeId);
        const foreign = guards.filter((entry) => entry.worktreeId !== capture.worktreeId);
        // A condemned key never comes back (cross-repo decision 6): a pass that stalled past its
        // claim may still delete it after this lands.
        const names = JSON.stringify(capture.names ?? []);
        const sealExecutor = capture.seal?.executorId ?? "";
        const sealHolder = capture.seal?.holder ?? "";
        const sealBoot = capture.seal?.bootId ?? null;
        const sealGeneration = capture.seal?.bootGeneration ?? null;
        const sealObservation = capture.seal?.observation ?? null;
        // Every epoch prefix the sealed capture's objects live under (0092), its own always among
        // them: the write authority the seal stands over.
        const sealScopes = JSON.stringify(
          captureScopesOf({ worktreeId: capture.worktreeId, epoch: capture.epoch }, [
            capture.manifestKey,
            ...(capture.names ?? []),
            ...(capture.seal?.scopes ?? []).map(
              (scope) => `captures/${scope.worktreeId}/${scope.epoch}/`,
            ),
          ]),
        );
        // The launch registering (cross-repo decision 11): an older launch of the holder never
        // lands under a newer launch's epoch, whatever it learnt of it.
        const holderGiven = capture.holder !== undefined;
        const holderExecutor = capture.holder?.executorId ?? "";
        const holderLaunch = capture.holder?.launchId ?? "";
        // One transaction, lease row first (review 2026-09-28 (5) #8). A register that waits on
        // another chain's row must not land after its lease changed hands: holding the lease row
        // (FOR SHARE, the order claim and release take — lease, then chain) makes a release or a
        // claim wait for this register, and the statement after it reads the lease as it is now.
        // The chain CAS also requires `head_epoch` to be this capture's epoch — claim moves it in
        // the same statement as the lease — so an older epoch never lands over a newer claim.
        const rows = yield* sql
          .withTransaction(
            Effect.gen(function* () {
              yield* sql`
              SELECT 1 FROM worktree_leases WHERE worktree_id = ${capture.worktreeId} FOR SHARE`;
              const registered = yield* sql<{
                readonly id: string;
                readonly projectId: string | null;
              }>`
        WITH expected AS (
          SELECT e.worktree_id, e.guard
            FROM jsonb_to_recordset(${JSON.stringify(
              foreign.map((entry) => ({ worktree_id: entry.worktreeId, guard: entry.guard })),
            )}::jsonb) AS e(worktree_id text, guard bigint)
        ),
        foreign_guards AS (
          UPDATE worktree_chain c
             SET guard = c.guard + 1
            FROM expected e
           WHERE c.worktree_id = e.worktree_id AND c.guard = e.guard
           RETURNING c.worktree_id
        ),
        ch AS (
          UPDATE worktree_chain
             SET head_n = ${capture.n}, head_capture = ${capture.id}, head_epoch = ${capture.epoch},
                 guard = guard + 1
           WHERE worktree_id = ${capture.worktreeId}
             AND head_n = ${capture.n} - 1
             AND head_capture IS NOT DISTINCT FROM ${capture.parent}
             AND head_epoch = ${capture.epoch}
             AND (${ownGuard === undefined}::boolean OR guard = ${ownGuard?.guard ?? 0})
             AND (SELECT count(*) FROM foreign_guards) = ${foreign.length}
             AND NOT EXISTS (
               SELECT 1 FROM capture_tombstones t
                WHERE t.key IN (SELECT jsonb_array_elements_text(${names}::jsonb)))
             AND ${capture.epoch} = (
               SELECT epoch FROM worktree_leases
                WHERE worktree_id = ${capture.worktreeId} AND expires_at > now()
                  AND (NOT ${holderGiven}::boolean
                       OR (executor_id = ${holderExecutor}
                           AND (launch_id IS NULL OR launch_id = ${holderLaunch}))))
           RETURNING worktree_id
        ),
        sealed AS (
          INSERT INTO capture_seals (worktree_id, epoch, executor_id, capture_id, n, boot_id,
                                     boot_generation, observation, scopes)
          SELECT ${capture.worktreeId}, ${capture.epoch}, ${sealExecutor}, ${capture.id}, ${capture.n},
                 ${sealBoot}::text, ${sealGeneration}::bigint, ${sealObservation}::bigint,
                 ${sealScopes}::jsonb
            FROM ch
           WHERE ${capture.seal !== undefined}::boolean
             AND EXISTS (
               SELECT 1 FROM worktree_leases
                WHERE worktree_id = ${capture.worktreeId}
                  AND executor_id = ${sealHolder}
                  AND (launch_id IS NULL OR launch_id = ${sealExecutor}))
          ON CONFLICT (worktree_id, epoch) DO UPDATE
             SET executor_id = EXCLUDED.executor_id, capture_id = EXCLUDED.capture_id,
                 n = EXCLUDED.n, sealed_at = now(), boot_id = EXCLUDED.boot_id,
                 boot_generation = EXCLUDED.boot_generation, observation = EXCLUDED.observation,
                 scopes = EXCLUDED.scopes, reverified_at = NULL, void_reason = NULL
           WHERE capture_seals.n < EXCLUDED.n
          RETURNING worktree_id
        )
        INSERT INTO captures (id, worktree_id, n, parent, epoch, seq, kind, manifest_key,
                              sections, git_fsck)
        SELECT ${capture.id}, ${capture.worktreeId}, ${capture.n}, ${capture.parent},
               ${capture.epoch}, ${capture.seq.toString()}::bigint, ${capture.kind},
               ${capture.manifestKey}, ${JSON.stringify(capture.sections)}::jsonb,
               ${capture.gitFsck}
          FROM ch
        RETURNING id,
                  (SELECT project_id FROM worktrees WHERE id = ${capture.worktreeId}) AS project_id`;
              // The capture is the chain's head now. Sent on this transaction's connection, so
              // PostgreSQL delivers it at COMMIT, once the head is durable, and never on rollback.
              // A lost-ack retry or a refused CAS returns no row and moves nothing: no pointer.
              const projectId = registered[0]?.projectId ?? null;
              if (projectId !== null) {
                yield* tryNotifyEvent(sql, {
                  type: "worktree-capture",
                  worktreeId: capture.worktreeId,
                  projectId,
                });
              }
              return registered;
            }),
          )
          .pipe(Effect.orDie);
        if (rows.length > 0) return { lostAck: false };
        // Zero rows: diagnose. Same n, same id = a retry after a lost ack.
        const [existing] = yield* sql<{
          readonly id: string;
          readonly headN: number;
          readonly headCapture: string | null;
          readonly leaseEpoch: number | null;
        }>`
        SELECT c.id,
               ch.head_n,
               ch.head_capture,
               (SELECT epoch::int FROM worktree_leases
                 WHERE worktree_id = ${capture.worktreeId} AND expires_at > now()
                   AND (NOT ${holderGiven}::boolean
                        OR (executor_id = ${holderExecutor}
                            AND (launch_id IS NULL OR launch_id = ${holderLaunch})))) AS lease_epoch
          FROM worktree_chain ch
          LEFT JOIN captures c
            ON c.worktree_id = ch.worktree_id AND c.n = ${capture.n}
         WHERE ch.worktree_id = ${capture.worktreeId}`.pipe(Effect.orDie);
        if (existing !== undefined && existing.id === capture.id) return { lostAck: true };
        const reason: CaptureConflictReason =
          existing === undefined || existing.leaseEpoch === null
            ? "stale_epoch"
            : existing.leaseEpoch !== capture.epoch
              ? "stale_epoch"
              : existing.headN !== capture.n - 1
                ? "head_moved"
                : existing.headCapture !== capture.parent
                  ? "wrong_parent"
                  : "guard_moved";
        return yield* new CaptureConflictError({
          worktreeId: capture.worktreeId,
          n: capture.n,
          reason,
        });
      });
      /** The leases of a root's checkouts that the executor holding the root at `epoch` holds. */
      const leasesHeldWith = (worktreeId: WorktreeId, epoch: number) => sql`
        SELECT c.worktree_id, c.epoch
          FROM worktree_leases r
          JOIN worktrees root ON root.id = r.worktree_id AND root.repository_id IS NULL
          JOIN worktrees w ON w.set_id = root.set_id AND w.repository_id IS NOT NULL
          JOIN worktree_leases c ON c.worktree_id = w.id
         WHERE r.worktree_id = ${worktreeId} AND r.epoch = ${epoch}
           AND c.executor_id = r.executor_id
           AND c.launch_id IS NOT DISTINCT FROM r.launch_id`;
      const release = Effect.fnUntraced(function* (worktreeId: WorktreeId, epoch: number) {
        const rows = yield* sql<{ readonly worktreeId: string }>`
        WITH held AS (${leasesHeldWith(worktreeId, epoch)}),
        checkouts AS (
          UPDATE worktree_leases l
             SET expires_at = now(), executor_id = NULL, launch_id = NULL
            FROM held WHERE l.worktree_id = held.worktree_id AND l.epoch = held.epoch
        )
        UPDATE worktree_leases
           SET expires_at = now(), executor_id = NULL, launch_id = NULL
         WHERE worktree_id = ${worktreeId} AND epoch = ${epoch}
         RETURNING worktree_id`.pipe(Effect.orDie);
        return rows.length > 0;
      });
      const fence = Effect.fnUntraced(function* (worktreeId: WorktreeId, expectedEpoch: number) {
        return yield* sql
          .withTransaction(
            Effect.gen(function* () {
              if (yield* worktreeHistoryBlocked(sql, worktreeId)) {
                return yield* new WorktreeLeasedError({ worktreeId });
              }
              yield* sql`
              WITH held AS (${leasesHeldWith(worktreeId, expectedEpoch)}),
              l AS (
                UPDATE worktree_leases c
                   SET executor_id = NULL, launch_id = NULL, epoch = c.epoch + 1,
                       expires_at = now() - interval '1 second'
                  FROM held WHERE c.worktree_id = held.worktree_id AND c.epoch = held.epoch
                 RETURNING c.worktree_id, c.epoch
              )
              UPDATE worktree_chain ch SET head_epoch = l.epoch
                FROM l WHERE ch.worktree_id = l.worktree_id`;
              const rows = yield* sql<{ readonly epoch: number }>`
              WITH l AS (
                UPDATE worktree_leases
                   SET executor_id = NULL,
                       launch_id = NULL,
                       epoch = epoch + 1,
                       expires_at = now() - interval '1 second'
                 WHERE worktree_id = ${worktreeId}
                   AND epoch = ${expectedEpoch}
                 RETURNING epoch
              )
              UPDATE worktree_chain ch
                 SET head_epoch = l.epoch
                FROM l
               WHERE ch.worktree_id = ${worktreeId}
               RETURNING l.epoch::int AS epoch`;
              const row = rows[0];
              if (row === undefined) return yield* new WorktreeLeasedError({ worktreeId });
              return { epoch: row.epoch };
            }),
          )
          .pipe(Effect.catchTag("SqlError", Effect.die));
      });
      // Raw `sql` reads name their result keys in camelCase: the client transforms every result name
      // with snakeToCamel (`client.ts`), so `executor_id` arrives as `executorId` — a snake_case key
      // here reads `undefined` and silently turns a held lease into a free one (observed in the e2e).
      const leaseOf = Effect.fnUntraced(function* (worktreeId: WorktreeId) {
        const [row] = yield* sql<{
          readonly worktreeId: WorktreeId;
          readonly executorId: string | null;
          readonly launchId: string | null;
          readonly epoch: number;
          readonly expiresAt: Date | null;
          readonly live: boolean;
        }>`
        SELECT worktree_id, executor_id, launch_id, epoch::int AS epoch, expires_at,
               (expires_at IS NOT NULL AND expires_at > now()) AS live
          FROM worktree_leases WHERE worktree_id = ${worktreeId}`.pipe(Effect.orDie);
        return row === undefined
          ? null
          : {
              worktreeId: row.worktreeId,
              executorId: row.executorId,
              launchId: row.launchId,
              epoch: row.epoch,
              expiresAt: row.expiresAt,
              live: row.live,
            };
      });
      const headOf = Effect.fnUntraced(function* (worktreeId: WorktreeId) {
        const [chain] = yield* sql<{
          readonly worktreeId: WorktreeId;
          readonly headCapture: string | null;
          readonly retained?: boolean;
          readonly headN: number;
          readonly headEpoch: number;
        }>`
        SELECT worktree_id, head_capture, head_n, head_epoch::int AS head_epoch
          FROM worktree_chain WHERE worktree_id = ${worktreeId}`.pipe(Effect.orDie);
        if (chain === undefined) return null;
        const head = chain.headCapture === null ? null : yield* captureById(chain.headCapture);
        return {
          worktreeId: chain.worktreeId,
          headN: chain.headN,
          headEpoch: chain.headEpoch,
          head,
        };
      });
      const listChain = Effect.fnUntraced(function* (worktreeId: WorktreeId) {
        return yield* db
          .select()
          .from(captures)
          .where(eq(captures.worktreeId, worktreeId))
          .orderBy(asc(captures.n))
          .pipe(Effect.orDie);
      });
      const captureById = Effect.fnUntraced(function* (captureId: string) {
        const [row] = yield* db
          .select()
          .from(captures)
          .where(eq(captures.id, captureId))
          .limit(1)
          .pipe(Effect.orDie);
        return row ?? null;
      });
      const firstCapture = Effect.fnUntraced(function* (worktreeId: WorktreeId) {
        const [row] = yield* db
          .select()
          .from(captures)
          .where(and(eq(captures.worktreeId, worktreeId), eq(captures.n, 0)))
          .limit(1)
          .pipe(Effect.orDie);
        return row ?? null;
      });
      const listChains = Effect.fnUntraced(function* () {
        const rows = yield* db
          .select({
            worktreeId: worktreeChain.worktreeId,
            headCapture: worktreeChain.headCapture,
            headN: worktreeChain.headN,
            guard: worktreeChain.guard,
            retained: drizzleSql<boolean>`NOT (${projectListed}) OR removal_fence_marked(${projects.removalPhase}, ${projects.removalSince})`,
          })
          .from(worktreeChain)
          .leftJoin(worktrees, eq(worktrees.id, worktreeChain.worktreeId))
          .leftJoin(projects, eq(projects.id, worktrees.projectId))
          .pipe(Effect.orDie);
        return rows.map((row) => ({
          worktreeId: row.worktreeId,
          headCapture: row.headCapture,
          retained: row.retained,
          headN: row.headN,
          guard: row.guard,
        }));
      });
      return CaptureChainsRepo.of({
        init,
        claim,
        heartbeat,
        register,
        release,
        fence,
        leaseOf,
        withCurrentLease,
        headOf,
        listChain,
        captureById,
        firstCapture,
        listChains,
      });
    });
  static readonly layer: Layer.Layer<CaptureChainsRepo, never, MendDB | PgClient.PgClient> =
    Layer.effect(this, this.make);
}
