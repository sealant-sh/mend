import { ProjectRepositories } from "@mend/db";
import { StoreRepositories } from "@mend/store";
import { Cause, Effect } from "effect";

/**
 * `record`, the writes that make an adopted clone a project's store, removing the clone at
 * `storePath` when they fail, die or are interrupted, unless a project row already claims it.
 * A row committed before the failure (a notification after the insert, a lost reply to the
 * insert) keeps its store; nothing else does, so a refused or cut-off adoption leaves no clone on
 * disk. When Mend cannot tell whether a row claims it, the clone is kept: a leftover clone costs
 * disk, a project without its store costs the project.
 */
export const removeAdoptedCloneUnlessRecorded =
  (storePath: string) =>
  <A, E, R>(
    record: Effect.Effect<A, E, R>,
  ): Effect.Effect<A, E, R | ProjectRepositories | StoreRepositories> =>
    Effect.gen(function* () {
      const projectRepositories = yield* ProjectRepositories;
      const storeRepositories = yield* StoreRepositories;
      const removeUnclaimed = Effect.gen(function* () {
        if (yield* projectRepositories.storeClaimed(storePath)) return;
        const removed = yield* storeRepositories.removeProjectStore(storePath);
        if (removed.leftover !== null)
          yield* Effect.logWarning("adopt: the clone of a failed adoption was not removed").pipe(
            Effect.annotateLogs({ storePath, leftover: removed.leftover }),
          );
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("adopt: kept the clone of a failed adoption it could not check").pipe(
            Effect.annotateLogs({ storePath, cause: Cause.pretty(cause) }),
          ),
        ),
      );
      return yield* Effect.onError(record, () => removeUnclaimed);
    });
