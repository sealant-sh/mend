import { Effect, Layer, Schema } from "effect";

import { JobRunner } from "./job-runner.ts";
import { SummaryObserveJob, SummaryObserver } from "./summary-observe.ts";

const decodeJob = Schema.decodeUnknownEffect(SummaryObserveJob);

/** Register the worker; the handler dies into pg-boss retry like every other job. */
export const SummaryObserveWorkerLayer: Layer.Layer<never, never, JobRunner | SummaryObserver> =
  Layer.effectDiscard(
    Effect.gen(function* () {
      const jobs = yield* JobRunner;
      const observer = yield* SummaryObserver;
      yield* jobs.work("summary-observe", (payload) =>
        decodeJob(payload).pipe(
          Effect.flatMap((job) => observer.observe(job)),
          Effect.asVoid,
          Effect.orDie,
        ),
      );
    }),
  );
