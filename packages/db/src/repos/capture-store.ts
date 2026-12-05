import type { WorktreeId } from "@mend/domain";
import { Schema } from "effect";

import {
  type CaptureGitFsck,
  type CaptureKind,
  type CaptureRow,
  type PackClass,
} from "../schema/workbench.ts";

/**
 * The capture store's pointers (docs/adr/0002-session-capture-store.md "Postgres schema"):
 * leases, the chain head, capture rows, packs and summaries. Writes use row-fenced statements;
 * register and observed-summary publication own short transactions over one connection, including
 * through transaction-mode pooling and Hyperdrive. The row lock a concurrent
 * writer waits on re-evaluates the WHERE, which is the whole serialiser.
 *
 * Register and retention meet on `worktree_chain.guard` (migration 0076): a register bumps the
 * guard of every chain whose objects it names, retention bumps a chain's guard when it condemns
 * that chain's objects (`capture_tombstones`), and each writes only while the guard still reads
 * what it read before it looked — so a register never lands on bytes retention is deleting, and
 * retention never deletes bytes a register it did not see has named.
 *
 * Deletion then owns what it condemned (migration 0080): the condemnation takes a claim on every
 * key (`capture_deletion_claims`, one token per condemnation) that lasts until the pass has
 * deleted the bytes and settled the tombstone. A tombstone is permanent: no register ever names a
 * condemned key again (cross-repo decision 6, review 2026-09-28 (3) #2) — a pass that stalled past
 * its claim can still delete whatever sits at that key, so content retention condemned comes back
 * only under a new key (a new generation, `captures/<worktree>/<epoch>/g<n>/…`).
 */

/** 409 `worktree_leased`: someone holds the worktree and the lease has not expired. */
export class WorktreeLeasedError extends Schema.TaggedError<WorktreeLeasedError>()(
  "WorktreeLeasedError",
  { worktreeId: Schema.String },
) {}

/**
 * `guard_moved`: retention condemned objects of a chain the capture names, or another register
 * named them, after this register read the guards — read them again and retry.
 */
export const CaptureConflictReason = Schema.Literals([
  "stale_epoch",
  "wrong_parent",
  "head_moved",
  "guard_moved",
]);
export type CaptureConflictReason = typeof CaptureConflictReason.Type;

/** 409 on register: the CAS did not match; `reason` is the diagnosis after the fact. */
export class CaptureConflictError extends Schema.TaggedError<CaptureConflictError>()(
  "CaptureConflictError",
  { worktreeId: Schema.String, n: Schema.Int, reason: CaptureConflictReason },
) {}

/** 409 on summary: the capture is not the chain head (or never landed). */
export class SummaryRejectedError extends Schema.TaggedError<SummaryRejectedError>()(
  "SummaryRejectedError",
  { worktreeId: Schema.String, captureId: Schema.String },
) {}

export interface RegisterCapture {
  readonly worktreeId: WorktreeId;
  /** sha256 of the manifest bytes. */
  readonly id: string;
  readonly n: number;
  readonly parent: string | null;
  readonly epoch: number;
  readonly seq: bigint;
  readonly kind: CaptureKind;
  readonly manifestKey: string;
  readonly sections: unknown;
  readonly gitFsck: CaptureGitFsck;
  /**
   * The guard of every chain whose objects the capture names, its own included, as
   * `referenceState` read them before the register checked those objects in the bucket. The
   * CAS lands only while every one still reads so, and bumps each. Absent: the register names
   * only objects written for it (Mend's own capture 0), which no retention pass can have seen.
   */
  readonly guards?: ReadonlyArray<ChainGuard>;
  /**
   * Every key the capture names: the CAS lands only while retention has condemned none of them
   * (`capture_tombstones`). A condemned key is never registered again, whatever became of its
   * bytes since (cross-repo decision 6): a pass that stalled past its claim may still delete
   * them, so bytes uploaded there again are never a capture's.
   */
  readonly names?: ReadonlyArray<string>;
  /**
   * The capture's `final_seal`, validated by the caller (complete, this epoch, this executor,
   * every section observed restorable): the CAS records it when it lands and the lease names
   * `holder` — so a seal exists only for a capture registered on a contiguous chain, by the
   * executor holding the worktree. `executorId` is that executor's launch identity (cross-repo
   * decision 5): the one physical executor the seal speaks for. Absent: the capture seals
   * nothing.
   */
  readonly seal?: {
    readonly executorId: string;
    readonly holder: string;
    /** Where sealantd stamped the seal in its own order, when it did (0087). */
    readonly bootId?: string | null;
    readonly bootGeneration?: number | null;
    readonly observation?: number | null;
    /**
     * Every worktree epoch whose prefix holds an object the sealed capture names — its manifest,
     * packs, trees, dir packs, carried and inherited ones included (0092, cross-repo decision
     * 31). The seal stands only while no upload URL of any of them could replace one, and no
     * URL that could is handed out under any of them once it is recorded. The capture's own
     * epoch is always among them.
     */
    readonly scopes?: ReadonlyArray<CaptureScopeRef>;
  };
  /**
   * Who registers: the lease holder and the physical launch its token names (cross-repo
   * decision 11). The CAS lands only while the live lease names that holder and that launch
   * (or no launch — a lease taken before leases were bound to one). Absent: Mend's own writes
   * under its short `mend:` claim.
   */
  readonly holder?: LeaseHolder;
}

/**
 * A lease holder as the store binds it (cross-repo decision 11, review 2026-09-28 (4) #11): the
 * session (or Mend's `mend:` claim) and the physical launch — the executor's create key — whose
 * token it is. An older launch of the same session is another holder: it never learns, renews or
 * ships under a newer launch's epoch.
 */
export interface LeaseHolder {
  readonly executorId: string;
  readonly launchId: string;
}

/**
 * One worktree epoch's object prefix, `captures/<worktreeId>/<epoch>/`: what an upload URL's
 * write authority is recorded against (`capture_put_authority`), and what a seal's objects live
 * under (`capture_seals.scopes`, 0092).
 */
export interface CaptureScopeRef {
  readonly worktreeId: string;
  readonly epoch: number;
}

/** The scope a capture object key lives under (`captures/<worktree>/<epoch>/…`), or null. */
export const captureScopeOfKey = (key: string): CaptureScopeRef | null => {
  const match = /^captures\/([^/]+)\/(\d+)\//.exec(key);
  if (match === null) return null;
  const epoch = Number(match[2]);
  return Number.isSafeInteger(epoch) ? { worktreeId: match[1] ?? "", epoch } : null;
};

/**
 * The distinct scopes `keys` (object keys or tree prefixes) live under, `own` always among them,
 * in one order (worktree, then epoch): the order `markSealReverified` locks their rows in.
 */
export const captureScopesOf = (
  own: CaptureScopeRef,
  keys: Iterable<string>,
): ReadonlyArray<CaptureScopeRef> => {
  const found = new Map<string, CaptureScopeRef>([[`${own.worktreeId}\u0000${own.epoch}`, own]]);
  for (const key of keys) {
    const scope = captureScopeOfKey(key);
    if (scope !== null) found.set(`${scope.worktreeId}\u0000${scope.epoch}`, scope);
  }
  return [...found.values()].toSorted((a, b) =>
    a.worktreeId === b.worktreeId ? a.epoch - b.epoch : a.worktreeId < b.worktreeId ? -1 : 1,
  );
};

/**
 * A completed final flush, as the store holds it (migration 0080): the executor, the epoch it
 * held, and the sealing capture — what "saved" rests on.
 */
export interface SealedCompletion {
  readonly worktreeId: WorktreeId;
  readonly epoch: number;
  readonly executorId: string;
  readonly captureId: string;
  readonly n: number;
  readonly sealedAt: Date;
  /** Where sealantd stamped the seal in its own order; null when it did not. */
  readonly bootId: string | null;
  readonly bootGeneration: number | null;
  readonly observation: number | null;
  /**
   * When every object the sealed capture names was last read back as what its name says, at a
   * moment no upload URL of its epoch could replace one (0089); null or absent: never.
   */
  readonly reverifiedAt?: Date | null;
  /** Why the seal never stands again (0089); null or absent: it may stand. */
  readonly voidReason?: string | null;
  /**
   * Every worktree epoch whose prefix holds an object the sealed capture names (0092): the
   * write authority the seal stands over. Absent: its own epoch only.
   */
  readonly scopes?: ReadonlyArray<CaptureScopeRef>;
}

export interface ChainGuard {
  readonly worktreeId: WorktreeId;
  readonly guard: number;
}

/** What `referenceState` read, in one snapshot. */
export interface ReferenceState {
  /** The guard of every chain asked about that exists. */
  readonly guards: ReadonlyMap<WorktreeId, number>;
  /**
   * The keys asked about that retention condemned. `deleted` once their bytes are gone AND no
   * pass holds a live deletion claim on them: only then may a register bring one back.
   */
  readonly tombstones: ReadonlyArray<{ readonly key: string; readonly deleted: boolean }>;
}

/**
 * A retention pass's hold on what it condemns: `token` names this condemnation (fresh for each),
 * `ttlSeconds` how long the claim lives unless renewed. A lapsed claim is a pass that crashed.
 */
export interface DeletionClaim {
  readonly token: string;
  readonly ttlSeconds: number;
}

export interface WorktreeLease {
  readonly worktreeId: WorktreeId;
  readonly executorId: string | null;
  /**
   * The physical launch the lease is bound to (migration 0085); null for Mend's own `mend:`
   * claims and a lease taken before leases were bound to a launch. Absent reads null.
   */
  readonly launchId?: string | null;
  readonly epoch: number;
  readonly expiresAt: Date | null;
  /** `expires_at > now()` as the database sees it. */
  readonly live: boolean;
}

/**
 * What `recordPutAuthority` did: recorded the authority; or recorded nothing because a seal whose
 * objects live under the epoch's prefix is recorded that the caller did not check its keys
 * against (`sealed`: every such seal's capture); or recorded nothing because the lease is no
 * longer that epoch's, live and held by the caller (`lease`).
 */
export type PutAuthorityRecord =
  | { readonly recorded: true }
  | {
      readonly recorded: false;
      readonly reason: "sealed";
      readonly sealedCaptures: ReadonlyArray<string>;
    }
  | { readonly recorded: false; readonly reason: "lease" };

export interface ChainHead {
  readonly worktreeId: WorktreeId;
  readonly headN: number;
  readonly headEpoch: number;
  /** Null until capture 0 registers. */
  readonly head: CaptureRow | null;
}

export interface PackRecord {
  readonly key: string;
  readonly class: PackClass;
  readonly bytes: number;
  readonly worktreeId: WorktreeId | null;
  readonly epoch: number | null;
  readonly platform: string | null;
}

/** Lease TTL (ADR-0002 "Decisions made here" 8): heartbeat every 10 s against 30 s. */
export const LEASE_TTL_SECONDS = 30;
