import { changeSummaryKey, decodeChangeSummary } from "@mend/store";
import { Effect } from "effect";

import { bad, CaptureRouteError, storeError } from "./errors.ts";
import { LEASE_EXPIRES_IN_SECS } from "./policy.ts";
import type { SessionContext } from "./session-context.ts";
import type { ChangeSummaryRequest, HeartbeatRequest } from "./wire.ts";

/** `change.summary` for one session: the head's change summary, written beside it. */
export const makeChangeSummary = (session: SessionContext) => {
  const {
    channel: { chains, summaries, blobs },
    worktreeId,
    requireLease,
    requireWorktree,
  } = session;
  const changeSummary = Effect.fnUntraced(function* (input: ChangeSummaryRequest) {
    yield* requireWorktree(input.worktree_id);
    yield* requireLease(input.epoch);
    const summary = yield* decodeChangeSummary(input.summary).pipe(
      Effect.mapError((error) => bad(`summary: ${error.message}`)),
    );
    const capture = yield* chains.captureById(input.capture_id);
    if (capture === null || capture.worktreeId !== worktreeId) {
      return yield* new CaptureRouteError({
        status: 409,
        reason: "not-head",
        message: "the summary names a capture that never landed on this chain",
      });
    }
    const key = changeSummaryKey(worktreeId, capture.n);
    yield* blobs
      .put(key, new Uint8Array(Buffer.from(JSON.stringify(summary), "utf8")))
      .pipe(Effect.catch(storeError("writing the summary", key)));
    yield* summaries.acceptSummary(worktreeId, input.capture_id, key).pipe(
      Effect.mapError(
        () =>
          new CaptureRouteError({
            status: 409,
            reason: "not-head",
            message: "summaries are accepted only for the chain head",
          }),
      ),
    );
    return { accepted: true as const, key };
  });
  return changeSummary;
};

/** `lease.heartbeat` for one session: renew the lease, or say why it is not this executor's. */
export const makeHeartbeat = (session: SessionContext) => {
  const {
    channel: { chains },
    worktreeId,
    holder,
    heldByAnother,
    requireWorktree,
  } = session;
  const heartbeat = Effect.fnUntraced(function* (input: HeartbeatRequest) {
    yield* requireWorktree(input.worktree_id);
    const renewed = yield* chains.heartbeat(worktreeId, input.epoch, undefined, holder);
    if (renewed) return { expires_in_secs: LEASE_EXPIRES_IN_SECS };
    const lease = yield* chains.leaseOf(worktreeId);
    // Another launch's lease: nothing of it is told (cross-repo decision 11).
    if (lease !== null && lease.executorId !== null && heldByAnother(lease)) {
      return yield* new CaptureRouteError({
        status: 404,
        reason: "lease-lost",
        message: "the worktree lease is not this executor's — stop shipping and pause",
      });
    }
    if (lease !== null && lease.epoch !== input.epoch) {
      return yield* new CaptureRouteError({
        status: 409,
        reason: "stale-epoch",
        message: `epoch ${input.epoch} is stale; the worktree is held under epoch ${lease.epoch}`,
        live_epoch: lease.epoch,
      });
    }
    // sealantd's registrar reads 404 on lease.heartbeat as "lease lost" (pause, never kill).
    return yield* new CaptureRouteError({
      status: 404,
      reason: "lease-lost",
      message: "no lease row renewed — stop shipping and pause",
    });
  });
  return heartbeat;
};
