import type {
  CaptureRow,
  WorktreeLease,
  CaptureChainsRepo,
  CaptureSealsRepo,
  CaptureSummariesRepo,
  CaptureUploadAuthorityRepo,
  CaptureRetentionRepo,
} from "@mend/db";
import { type BlobStore, type CaptureManifest, decodeManifest } from "@mend/store";
import { type Clock, Effect, type FiberSet } from "effect";

import type { CaptureRemotes } from "../capture-remotes.ts";
import type { CaptureSources } from "../capture-sources.ts";
import type { CaptureGitVerifier, GitVerification } from "../capture-verify.ts";
import type { SingleFlight } from "../single-flight.ts";
import type { ChannelState } from "./channel-state.ts";
import { CaptureRouteError, storeError } from "./errors.ts";
import { BYTE_QUOTA_MULTIPLIER, type CaptureUploadPolicy } from "./policy.ts";
import { type CapturePlanNotice, type CaptureScope, UNEXPLAINED_CHECKS_BOUND } from "./scopes.ts";
import type { SealJobs } from "./seal-jobs.ts";
import type { RegisterAnswer, RegisterRequest } from "./wire.ts";

/** What every session's routes share: the channel's dependencies, its state and its fibers. */
export interface ChannelDeps {
  readonly chains: CaptureChainsRepo["Service"];
  readonly sealRecords: CaptureSealsRepo["Service"];
  readonly summaries: CaptureSummariesRepo["Service"];
  readonly uploadAuthority: CaptureUploadAuthorityRepo["Service"];
  readonly retention: CaptureRetentionRepo["Service"];
  readonly blobs: typeof BlobStore.Service;
  readonly policy: typeof CaptureUploadPolicy.Service;
  readonly verifier: typeof CaptureGitVerifier.Service;
  readonly sources: typeof CaptureSources.Service;
  readonly remotes: typeof CaptureRemotes.Service;
  readonly clock: Clock.Clock;
  readonly epochMillis: () => number;
  readonly state: ChannelState;
  readonly seals: SealJobs;
  /** The channel's background fibers (a register's pack warm-up): interrupted when it closes. */
  readonly fibers: FiberSet.FiberSet;
  /**
   * Registers in flight, by worktree, launch, epoch, n and capture (e2e8 F2): sealantd's retry
   * of a register it timed out joins the one still running — same request, same answer —
   * instead of verifying the capture again beside it; a register whose caller gave up runs on
   * for the retry to join.
   */
  readonly registersInFlight: SingleFlight<RegisterAnswer, CaptureRouteError, RegisterRequest>;
  /** Wake whoever waits for a register of the row's worktree (`CaptureChannel.awaitRegister`). */
  readonly publish: (row: CaptureRow) => void;
}

const leaseLost = () =>
  new CaptureRouteError({
    status: 409,
    reason: "lease-lost",
    message: "the worktree lease is not this executor's — stop shipping and pause",
  });

/**
 * What one session's routes share (`CaptureChannel.apiFor`): its worktree and launch, its byte
 * budget and ledger, the lease checks, and the git verification of a row.
 */
export const makeSessionContext = (channel: ChannelDeps, scope: CaptureScope) => {
  const {
    chains,
    summaries,
    blobs,
    policy,
    verifier,
    state: { unexplainedChecks, ledgerOf, publicationGateOf },
  } = channel;
  const worktreeId = scope.worktreeId;
  /** The physical executor asking (cross-repo decision 5). */
  const launchId = scope.launchId ?? scope.executorId;
  /** The one prefix this executor may write under: its worktree's, at the caller's epoch. */
  const underOwnPrefix = (key: string, epoch: number) =>
    key.startsWith(`captures/${worktreeId}/${epoch}/`);
  const underOwnWorktree = (key: string) => key.startsWith(`captures/${worktreeId}/`);
  const byteBudget = Math.max(
    policy.byteQuotaFloorBytes,
    BYTE_QUOTA_MULTIPLIER * Math.max(0, scope.footprintBytes),
  );
  const ledger = ledgerOf(launchId);
  const publicationGate = publicationGateOf(ledger);
  /**
   * Preserving what an executor already holds is never refused for budget (cross-repo
   * decision 30, review 2026-09-28 (10) #6): while its session drains, keeps or recovers it
   * (`CaptureScope.unmetered`) — the FINAL, and a recovery boot's shipping — the byte quota
   * prices what it saves and refuses none of it. So does the register of a `final` capture:
   * the bytes are in the bucket, and the capture is what saves them.
   */
  const preserving = scope.unmetered === true;
  const overByteQuota = (status: 409 | 413, used: number, requested: number) =>
    new CaptureRouteError({
      status,
      reason: "byte-quota",
      message: `byte quota: ${byteBudget} bytes per executor launch (${used} priced, ${requested} more asked)`,
      limit: byteBudget,
      used,
      requested,
    });
  /** This executor as the store binds a lease holder: its session and its launch. */
  const holder = { executorId: scope.executorId, launchId };
  /**
   * The lease names another holder, or another launch of this one (cross-repo decision 11,
   * review 2026-09-28 (4) #11): nothing this executor holds is the lease's, and it is told
   * nothing of that lease's epoch. A lease bound to no launch (taken before leases were
   * bound, or by Mend itself) is its holder's, whichever launch asks.
   */
  const heldByAnother = (lease: WorktreeLease) =>
    lease.executorId !== scope.executorId ||
    ((lease.launchId ?? null) !== null && lease.launchId !== launchId);
  /**
   * The lease predicate: live, held by this executor's own launch and under the caller's
   * epoch, else the 409 the caller needs.
   */
  const requireLease = (epoch: number) =>
    Effect.gen(function* () {
      const lease = yield* chains.leaseOf(worktreeId);
      if (lease !== null && lease.live && heldByAnother(lease)) return yield* leaseLost();
      if (lease === null || !lease.live) {
        return yield* new CaptureRouteError({
          status: 409,
          reason: "lease-lost",
          message: "the worktree lease is not live — stop shipping and pause",
          ...(lease === null ||
          lease.epoch === epoch ||
          (lease.executorId !== null && heldByAnother(lease))
            ? {}
            : { live_epoch: lease.epoch }),
        });
      }
      if (lease.epoch !== epoch) {
        return yield* new CaptureRouteError({
          status: 409,
          reason: "stale-epoch",
          message: `epoch ${epoch} is stale; the worktree is held under epoch ${lease.epoch}`,
          live_epoch: lease.epoch,
        });
      }
      return lease;
    });

  const requireWorktree = (claimed: string | null | undefined) =>
    claimed === undefined || claimed === null || claimed === worktreeId
      ? Effect.void
      : Effect.fail(
          new CaptureRouteError({
            status: 409,
            reason: "wrong-worktree",
            message: "this session token is scoped to another worktree",
          }),
        );

  const readManifest = (row: CaptureRow) =>
    blobs.get(row.manifestKey).pipe(
      Effect.catch(storeError("reading a manifest", row.manifestKey)),
      Effect.flatMap((bytes) =>
        decodeManifest(row.manifestKey, bytes).pipe(
          Effect.catch(storeError("decoding a manifest", row.manifestKey)),
        ),
      ),
    );

  /**
   * Git exiting on its own in words nothing here explains is not the content's on one ask; the
   * same words from the same row `UNEXPLAINED_CHECKS_BOUND` asks in a row are (review
   * 2026-09-28 (14) #4): `failed`, which a later check still re-reads. A signal, Node's own
   * failure, a host word or the bucket not answering never counts: those stay `unverified`.
   */
  const boundUnexplained = (row: CaptureRow, verification: GitVerification): GitVerification => {
    if (verification.unexplained !== true || verification.detail === null) {
      unexplainedChecks.delete(row.id);
      return verification;
    }
    const before = unexplainedChecks.get(row.id);
    const count = before?.detail === verification.detail ? before.count + 1 : 1;
    unexplainedChecks.set(row.id, { detail: verification.detail, count });
    if (count < UNEXPLAINED_CHECKS_BOUND) return verification;
    return {
      outcome: "failed",
      detail: `${verification.detail} (the same words on ${count} checks in a row)`,
    };
  };

  /**
   * Verify a row's git section now and record the outcome. `unverified` (the Mend host could
   * not finish the check) records nothing and answers `unverified` — never the row's older
   * word, which a check that concluded nothing does not confirm.
   */
  const checkRow = (row: CaptureRow, manifest: CaptureManifest) =>
    Effect.gen(function* () {
      const verification = boundUnexplained(row, yield* verifier.verify(scope.projectId, manifest));
      if (verification.outcome === "unverified") {
        yield* Effect.logWarning(
          verification.transient === true
            ? "capture channel: git section not verified · the Mend host could not finish the check"
            : "capture channel: git section not verified · nothing here verifies it",
        ).pipe(
          Effect.annotateLogs({
            worktreeId,
            n: row.n,
            captureId: row.id,
            recorded: row.gitFsck,
            detail: verification.detail,
          }),
        );
        return verification;
      }
      if (verification.outcome !== row.gitFsck) {
        yield* summaries.setGitFsck(row.id, verification.outcome);
      }
      if (verification.outcome === "failed") {
        yield* Effect.logWarning(
          "capture channel: git section failed verification · observed",
        ).pipe(
          Effect.annotateLogs({
            worktreeId,
            n: row.n,
            captureId: row.id,
            kind: row.kind,
            epoch: row.epoch,
            detail: verification.detail,
          }),
        );
      }
      return verification;
    });

  /** Tell the session what this plan did instead of restoring the head (`CaptureScope`). */
  const notePlan = (notice: CapturePlanNotice) =>
    scope.planNotice === undefined ? Effect.void : scope.planNotice(notice);
  return {
    channel,
    scope,
    worktreeId,
    launchId,
    underOwnPrefix,
    underOwnWorktree,
    byteBudget,
    ledger,
    publicationGate,
    preserving,
    overByteQuota,
    holder,
    heldByAnother,
    leaseLost,
    requireLease,
    requireWorktree,
    readManifest,
    checkRow,
    notePlan,
  };
};

export type SessionContext = ReturnType<typeof makeSessionContext>;
