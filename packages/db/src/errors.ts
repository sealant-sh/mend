import { Cause, Effect, Schema } from "effect";
import { SqlError } from "effect/sql";

export class IssueNotFoundError extends Schema.TaggedError<IssueNotFoundError>()(
  "IssueNotFoundError",
  {
    issueId: Schema.String,
  },
) {}

/**
 * Another request held the change's Review lock past `lockTimeoutSeconds`
 * (`ReviewSlicesRepo.withChangeLock`): nothing was opened, and it can be asked again.
 */
export class ReviewChangeBusyError extends Schema.TaggedError<ReviewChangeBusyError>()(
  "ReviewChangeBusyError",
  {
    changeId: Schema.String,
    lockTimeoutSeconds: Schema.Int,
  },
) {}

/**
 * Postgres SQLSTATEs that say the server, not the statement, failed: an admin or crash shutdown,
 * a server not yet accepting connections, or one out of resources or connections. Effect's
 * classifier leaves these `UnknownError`, not retryable, though the same statement succeeds once
 * the server is back.
 */
const TRANSIENT_SQLSTATE = /^(57P0[1-3]|53\d{3}|58\d{3})$/;

const sqlStateOf = (error: unknown): string | null => {
  if (typeof error !== "object" || error === null || !("code" in error)) return null;
  return typeof error.code === "string" ? error.code : null;
};

/**
 * Whether `error`, or an error it wraps, is a storage failure that the same statement can get
 * past later: a lost or refused connection, a deadlock, a serialization failure, a lock or
 * statement timeout, or a server shutting down or out of resources. A syntax error, a constraint
 * violation, or anything that is not a SQL error is deterministic and is not.
 *
 * drizzle wraps a failed query's error in an Effect `Cause` (`EffectDrizzleQueryError`'s `cause`
 * is `Cause.fail(error)`), so a `Cause` is looked inside: it passes when every failure and defect
 * in it does. Before, the walk stopped at the `Cause`, so no failed drizzle query read as transient
 * and a Postgres restart ended a Codex process instead of being waited out (SLNT-1463).
 */
export const isTransientStorageFailure = (error: unknown): boolean =>
  transientIn(error, new Set<unknown>());

const transientIn = (error: unknown, seen: Set<unknown>): boolean => {
  for (let current = error; typeof current === "object" && current !== null; ) {
    if (seen.has(current)) return false;
    seen.add(current);
    if (SqlError.isSqlError(current)) {
      if (current.isRetryable) return true;
      const code = sqlStateOf(current.cause.cause);
      return code !== null && TRANSIENT_SQLSTATE.test(code);
    }
    if (Cause.isCause(current)) {
      const wrapped = current.reasons.flatMap((reason) =>
        Cause.isFailReason(reason)
          ? [reason.error]
          : Cause.isDieReason(reason)
            ? [reason.defect]
            : [],
      );
      return wrapped.length > 0 && wrapped.every((inner) => transientIn(inner, seen));
    }
    current = "cause" in current ? current.cause : undefined;
  }
  return false;
};

/**
 * Storage was unreachable or refused a statement for a reason that passes (see
 * `isTransientStorageFailure`): nothing was written, and the same read or write can be made
 * again. Repo methods whose callers wait storage out (the protocol host, boot repairs, run
 * supervision) fail with it instead of dying, so those callers retry on this tag alone and never
 * on a defect.
 */
export class StorageUnavailable extends Schema.TaggedError<StorageUnavailable>()(
  "StorageUnavailable",
  {
    operation: Schema.String,
    message: Schema.String,
    cause: Schema.Defect(),
  },
) {}

/**
 * Keeps a transient storage failure in the typed channel as `StorageUnavailable` and turns
 * every other failure into a defect, as `Effect.orDie` would. Pipe a repo method's whole body
 * through it, with no `Effect.orDie` inside, so a failed statement anywhere in it is classified.
 */
export const failTransientStorage =
  (operation: string) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, StorageUnavailable, R> =>
    effect.pipe(
      Effect.catch((error) =>
        isTransientStorageFailure(error)
          ? Effect.fail(
              new StorageUnavailable({
                operation,
                message: error instanceof Error ? error.message : String(error),
                cause: error,
              }),
            )
          : Effect.die(error),
      ),
    );
