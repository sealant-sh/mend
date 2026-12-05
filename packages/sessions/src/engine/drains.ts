import { type SessionOutcome } from "@mend/db";
import { captureHarvestReady } from "@mend/domain/workbench";
import { SealantPlatformError } from "@mend/sealant";
import { Effect, Duration, Schedule } from "effect";

import { type DrainWord, CAPTURE_STATUS_TIMEOUT } from "./capture.ts";

export interface AgentEnd {
  readonly how: "exited" | "stopped";
  readonly exitCode: number | null;
  readonly outcome: SessionOutcome;
  readonly summary: string | null;
}

export type EndRecording = "recorded" | "already-ended" | "held";

/**
 * "Could not reach the platform" is not "the run is over". Only a
 * control-plane answer that the run no longer exists settles a session from
 * the supervision path; everything else — a wrong SEALANT_BASE_URL, a control
 * plane mid-upgrade, a network blip — leaves the session alone and retries,
 * so a misconfigured or briefly-blind server can never destroy live work it
 * didn't start.
 */
export const runIsGone = (error: SealantPlatformError) =>
  error.status === 404 || error.status === 410;

/** What the reaper writes when a lease lapsed and the platform no longer answers. */
export const EXECUTOR_LOST_SUMMARY = "executor lost · lease expired";

/** A launch whose executor was created but never reached its harness, with no words of its own. */
export const LAUNCH_NEVER_RAN_SUMMARY = "launch failed · the harness never started";

/**
 * The same launch while its executor's end is not observed: the platform took the stop and still
 * reports the executor (review 2026-09-28 (19) #2). The session reads `stopping` with these words
 * and keeps its row and lease; the reaper settles it `LAUNCH_INTERRUPTED_SUMMARY` once the platform
 * reports the executor gone.
 */
export const LAUNCH_STOP_UNOBSERVED_SUMMARY =
  "launch interrupted · the create's answer was lost · stop requested · end not observed yet";

/**
 * How old a FINAL answer may be and still stand for a new one (`recentFinals`): an executor sent a
 * final flush admits nothing, so nothing on its disk moves in between.
 */
export const FINAL_ANSWER_REUSE_MS = 5_000;

/** Whether a harvest put off until the drain may read the head; null asks a flush. */
export const harvestReadyOf = (reading: DrainWord): boolean | null =>
  reading === "none"
    ? null
    : reading === "sealed" || (reading !== "refused" && captureHarvestReady(reading));

/**
 * How long a drain whose final flush answered complete waits for an answer asked before it to be
 * published (`awaitEvidenceSettled`): a status read's own bound, and a second more for its
 * publication. Past it the drain goes on as before, asking for another final flush.
 */
export const EVIDENCE_SETTLE_WAIT = Duration.sum(CAPTURE_STATUS_TIMEOUT, Duration.seconds(1));

/**
 * What a launch that gave its claimed standby up says of it (SLNT-1053): its command never ran
 * there, and Mend could not confirm the standby took this session's worktree.
 */
export const CLAIMED_STANDBY_NEVER_RAN =
  "the claimed standby was not confirmed on this session's worktree · this session's command never ran in it";

/** What a launch that gave its claimed standby up said before SLNT-1053, and says now. */
export const CLAIMED_STANDBY_WORDS = [
  "the claimed standby may hold work not yet saved",
  CLAIMED_STANDBY_NEVER_RAN,
] as const;

/** A session whose launch gave its claimed standby up, once that standby ended with nothing. */
export const CLAIMED_STANDBY_ENDED =
  "launch failed: the claimed standby never took this session's worktree · this session's command never ran · the standby ended with nothing of the session on it · start the session again";

/**
 * How long a drain's span covers its passes (`runDrain`): a drain that saves is done well inside
 * it, and one that stalls (`DEFAULT_CAPTURE_DRAIN_STALL_SECONDS`) runs its later passes as traces
 * of their own, so no span stays open past about ten minutes (SLNT-1404).
 */
export const DRAIN_SPAN_BUDGET_MS = 5 * 60_000;

export const SUPERVISE_RETRY = Schedule.exponential("1 second").pipe(
  Schedule.modifyDelay(({ duration }) =>
    Effect.succeed(Duration.min(duration, Duration.seconds(30))),
  ),
);
