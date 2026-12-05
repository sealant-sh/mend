import type { CaptureSealsRepo } from "@mend/db";
import { Cause, Deferred, Effect, Exit, FiberSet } from "effect";
import * as Semaphore from "effect/Semaphore";

import {
  SEAL_VERIFICATION_LIMIT,
  SEAL_VERIFICATION_LIMIT_WORDS,
  sealVerifications,
} from "../capture-seals.ts";

/**
 * What a sealing capture's read-back checks found (`sealChecks`): nothing, when the seal may stand.
 * `problems` are what the checks observed wrong with the capture — a verdict about its bytes,
 * kept for the re-asks. `unavailable` says the checks could not conclude (review 2026-09-28 (12)
 * #4): the store failed a read (a 503, a timeout — `BlobStoreError`), the checks died, or the seal
 * could not be recorded. Such a verdict says nothing about the capture: it is answered `withheld`
 * (`unavailable`), never kept, and the next ask checks again. It outranks `problems` — a problem
 * observed while the store was failing reads is not trusted as one.
 */
export interface SealVerdict {
  readonly problems: ReadonlyArray<string>;
  readonly unavailable?: ReadonlyArray<string>;
}

/** Whether `verdict` concluded nothing (`SealVerdict.unavailable`). */
export const verdictUnavailable = (verdict: SealVerdict): boolean =>
  (verdict.unavailable ?? []).length > 0;

/**
 * One sealing capture's seal checks (e2e8 F2): `verdict` once they end; `settled` once nothing
 * is left to record on their account — the register's CAS carried the seal (or refused it) with
 * the verdict in hand, or the recorder that took over once the register answered `withheld`
 * finished (`recording`) — however it ended: a recorder that failed or died settles it
 * `unavailable`, and the job is dropped for the next ask to start again.
 */
export interface SealJob {
  /** Its key in the channel's jobs (`sealKeyOf`). */
  readonly key: string;
  readonly verdict: Deferred.Deferred<SealVerdict>;
  readonly settled: Deferred.Deferred<SealVerdict>;
  recording: boolean;
}

/** How many seal verdicts reached after a register answered are remembered for its re-asks. */
const SEAL_VERDICTS_KEPT = 1_024;

/** What recording a seal asks of the store (`CaptureSealsRepo.recordSeal`). */
export type SealRecord = Parameters<CaptureSealsRepo["Service"]["recordSeal"]>[0];

/** The channel's seal jobs (`SealJob`), one per sealing capture, by key. */
export interface SealJobs {
  readonly dropSealJob: (job: SealJob) => Effect.Effect<void>;
  readonly sealJobFor: (
    key: string,
    checks: Effect.Effect<SealVerdict>,
    fresh: boolean,
    annotations: Readonly<Record<string, unknown>>,
  ) => Effect.Effect<SealJob>;
  readonly recordWhenChecked: (job: SealJob, record: SealRecord) => Effect.Effect<void>;
}

/**
 * The seal jobs of one channel. Their checks and recorders run in `fibers`, the channel's own:
 * none is tied to the register that started it, and every one is interrupted when the channel's
 * layer closes. A job interrupted so settles `unavailable` like any check that concluded
 * nothing; a defect is logged before it does.
 */
export const makeSealJobs = (
  sealRecords: CaptureSealsRepo["Service"],
  fibers: FiberSet.FiberSet,
): SealJobs => {
  /**
   * Seal checks by the same key (`SealJob`): one verification per sealing capture at a time,
   * run in the channel's fibers apart from the register that started it, and kept once ended for the executor's
   * re-asks — a verdict about the capture only: one that concluded nothing (`unavailable`) is
   * dropped, and the next ask checks again (review 2026-09-28 (12) #4). The oldest dropped past
   * `SEAL_VERDICTS_KEPT`; a re-ask that finds none checks again.
   */
  const sealJobs = new Map<string, SealJob>();
  /** Forget `job`, unless another job already took its key. */
  const dropSealJob = (job: SealJob) =>
    Effect.sync(() => {
      if (sealJobs.get(job.key) === job) sealJobs.delete(job.key);
    });
  /**
   * The seal checks for `key`: the ones running (or, unless `fresh`, ended) — else `checks`,
   * started now. A register's own verification is always fresh: a verdict an earlier pass reached
   * is not a proof about the bytes now (`proofStands`). Checks that die, or are interrupted,
   * conclude nothing (`unavailable`): the job is dropped and its verdict settled all the same. A
   * defect is logged with `annotations` first: it is a bug, never a word about the capture.
   */
  const sealJobFor = (
    key: string,
    checks: Effect.Effect<SealVerdict>,
    fresh: boolean,
    annotations: Readonly<Record<string, unknown>>,
  ) =>
    Effect.gen(function* () {
      const known = sealJobs.get(key);
      if (known !== undefined && (!fresh || !(yield* Deferred.isDone(known.verdict)))) {
        return known;
      }
      const job: SealJob = {
        key,
        verdict: yield* Deferred.make<SealVerdict>(),
        settled: yield* Deferred.make<SealVerdict>(),
        recording: false,
      };
      sealJobs.delete(key);
      sealJobs.set(key, job);
      for (const oldest of sealJobs.keys()) {
        if (sealJobs.size <= SEAL_VERDICTS_KEPT) break;
        sealJobs.delete(oldest);
      }
      // One seal verification at a time in this process (`sealVerifications`): a job waiting
      // for the permit is `verifying` to every ask, as a running one is. One that holds it past
      // `SEAL_VERIFICATION_LIMIT` concludes nothing and is dropped, asked again later.
      yield* FiberSet.run(
        fibers,
        checks.pipe(
          Effect.timeoutOrElse({
            duration: SEAL_VERIFICATION_LIMIT,
            orElse: () =>
              Effect.succeed<SealVerdict>({
                problems: [],
                unavailable: [
                  `the seal checks did not finish within ${SEAL_VERIFICATION_LIMIT_WORDS}`,
                ],
              }),
          }),
          Semaphore.withPermit(sealVerifications),
          Effect.tapCause((cause) =>
            Cause.hasInterruptsOnly(cause)
              ? Effect.void
              : Effect.logError("capture channel: seal checks died · concluded nothing").pipe(
                  Effect.annotateLogs({ ...annotations, cause: Cause.pretty(cause) }),
                ),
          ),
          Effect.onExit((exit) =>
            Effect.gen(function* () {
              const verdict: SealVerdict = Exit.isSuccess(exit)
                ? exit.value
                : {
                    problems: [],
                    unavailable: [
                      `the seal checks ended without a verdict: ${Cause.pretty(exit.cause)}`,
                    ],
                  };
              if (verdictUnavailable(verdict)) yield* dropSealJob(job);
              yield* Deferred.succeed(job.verdict, verdict);
            }),
          ),
        ),
      );
      return job;
    });
  /**
   * Once `job`'s checks end, record the seal they allowed (`CaptureSealsRepo.recordSeal`: the
   * capture still the chain's head, the lease still this launch's) and settle the job. Started
   * once per job; the register that answered `withheld` (`verifying`) no longer waits. The job
   * is settled on every exit of the recorder (review 2026-09-28 (12) #4): checks that concluded
   * nothing, or a record that failed or died (the database away), settle it `unavailable` and
   * drop it — never a job left `recording` with no recorder, which every later ask would wait
   * on — so the next ask checks and records again.
   */
  const recordWhenChecked = (job: SealJob, record: SealRecord): Effect.Effect<void> =>
    Effect.suspend(() => {
      if (job.recording) return Effect.void;
      job.recording = true;
      const annotations = {
        worktreeId: record.worktreeId,
        epoch: record.epoch,
        n: record.n,
        captureId: record.captureId,
      };
      const recorder = Effect.gen(function* () {
        const verdict = yield* Deferred.await(job.verdict);
        if (verdictUnavailable(verdict)) {
          yield* Effect.logWarning(
            "capture channel: a final seal whose checks could not finish · not recorded, checked again on the next ask",
          ).pipe(
            Effect.annotateLogs({
              ...annotations,
              unavailable: (verdict.unavailable ?? []).join("; "),
            }),
          );
        } else if (verdict.problems.length > 0) {
          yield* Effect.logWarning(
            "capture channel: a final seal over sections not verified restorable · not recorded",
          ).pipe(Effect.annotateLogs({ ...annotations, problems: verdict.problems.join("; ") }));
        } else {
          const recorded = yield* sealRecords.recordSeal(record);
          yield* Effect.logInfo(
            recorded
              ? "capture channel: final seal · verified after the register answered · recorded"
              : "capture channel: final seal · verified after the register answered · not recorded (the chain or the lease moved)",
          ).pipe(Effect.annotateLogs(annotations));
        }
        return verdict;
      });
      // Interrupted (the channel closing), the job is settled all the same and nothing is logged;
      // any other end before a verdict (the database away) is logged.
      return FiberSet.run(
        fibers,
        recorder.pipe(
          Effect.tapCause((cause) =>
            Cause.hasInterruptsOnly(cause)
              ? Effect.void
              : Effect.logWarning(
                  "capture channel: a final seal verified but not recorded · checked again on the next ask",
                ).pipe(Effect.annotateLogs({ ...annotations, cause: Cause.pretty(cause) })),
          ),
          Effect.onExit((exit) =>
            Effect.gen(function* () {
              const verdict: SealVerdict = Exit.isSuccess(exit)
                ? exit.value
                : {
                    problems: [],
                    unavailable: [`the seal was not recorded: ${Cause.pretty(exit.cause)}`],
                  };
              if (verdictUnavailable(verdict)) yield* dropSealJob(job);
              job.recording = false;
              yield* Deferred.succeed(job.settled, verdict);
            }),
          ),
        ),
      ).pipe(Effect.asVoid);
    });
  return { dropSealJob, sealJobFor, recordWhenChecked };
};
