import type { ProjectRepositories } from "@mend/db";
import type { StoreServices } from "@mend/store";
import { Duration, Effect, Layer } from "effect";

import { sweepUnsettledRepositories } from "./project-creation.ts";

/** Outlasts any creation still in flight: one repository and one insert take seconds. */
const UNSETTLED_REPOSITORY_AGE = Duration.minutes(10);

/** The API process's startup sweep of repositories no project row claimed. */
export const UnsettledRepositorySweepLayer: Layer.Layer<
  never,
  never,
  StoreServices | ProjectRepositories
> = Layer.effectDiscard(
  sweepUnsettledRepositories(UNSETTLED_REPOSITORY_AGE).pipe(
    Effect.tap(({ settled, removed }) =>
      settled.length + removed.length === 0
        ? Effect.void
        : Effect.logInfo("project creation: unsettled repositories swept").pipe(
            Effect.annotateLogs({ settled: settled.length, removed: removed.length }),
          ),
    ),
  ),
);
