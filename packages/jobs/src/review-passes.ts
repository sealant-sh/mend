import { ChangePassesRepo } from "@mend/db";
import type { ChangeId } from "@mend/domain";
import type { PassKind } from "@mend/domain/workbench";
import { Cause, Effect, Exit, Option } from "effect";

import { JobRunner } from "./job-runner.ts";

/** The job that runs each machine pass over a change. */
export const REVIEW_PASS_JOBS = {
  tour: "compose-tour",
  read: "read-change",
  suggest: "suggest-change",
} as const satisfies Record<PassKind, string>;

/**
 * One key per change and pass, whoever asks: review prep at settle, the review page, a landing
 * that finds no tour. While that pass is queued or running, another request is dropped; the job
 * reads the change as it is when it runs, so the dropped request loses nothing. Once it is done,
 * the next request queues a new one.
 */
export const reviewPassKey = (kind: PassKind, changeId: ChangeId): string =>
  `${REVIEW_PASS_JOBS[kind]}:${changeId}`;

/**
 * Queue one machine pass over a change. The pass row reads `queued` first (unless the pass is
 * already queued or running), so the review page says so instead of spinning, and the worker's
 * `begin` replaces it. Answers whether this call queued a job, or which live job absorbed it.
 *
 * `requestedBy` is the Mend user whose login pays for the pass: the person who asked, or the owner
 * of the session whose settle or landing queued it (docs/adr/0008-one-refresher-for-provider-
 * logins.md, "Whose login pays"). A request absorbed by a pass already in flight spends nothing.
 */
export const queueReviewPass = Effect.fnUntraced(function* (
  kind: PassKind,
  changeId: ChangeId,
  requestedBy: string,
) {
  const jobs = yield* JobRunner;
  const passes = yield* ChangePassesRepo;
  yield* passes.queue(changeId, kind);
  return yield* jobs
    .enqueue({
      name: REVIEW_PASS_JOBS[kind],
      payload: { changeId, requestedBy },
      idempotencyKey: reviewPassKey(kind, changeId),
    })
    .pipe(
      // Died or interrupted too: a pass left `queued` with no job would never run or end.
      Effect.onExit((exit) => {
        if (Exit.isSuccess(exit)) return Effect.void;
        const error = Cause.findErrorOption(exit.cause);
        return passes.fail(
          changeId,
          kind,
          `the pass could not be queued: ${String(Option.isSome(error) ? error.value.cause : Cause.squash(exit.cause))}`,
        );
      }),
    );
});
