import { Effect, Layer, Schema } from "effect";

import { DependencyInstallJob, DependencyInstaller } from "./dependency-install.ts";
import { JobRunner } from "./job-runner.ts";

const decodeJob = Schema.decodeUnknownEffect(DependencyInstallJob);

/** Register the worker; the handler dies into pg-boss retry like every other job. */
export const DependencyInstallWorkerLayer: Layer.Layer<
  never,
  never,
  JobRunner | DependencyInstaller
> = Layer.effectDiscard(
  Effect.gen(function* () {
    const jobs = yield* JobRunner;
    const installer = yield* DependencyInstaller;
    yield* jobs.work("dependency-install", (payload) =>
      decodeJob(payload).pipe(
        Effect.flatMap((job) => installer.install(job)),
        Effect.asVoid,
        Effect.orDie,
      ),
    );
  }),
);
