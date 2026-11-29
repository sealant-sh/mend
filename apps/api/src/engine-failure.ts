import { StoreFailure } from "@mend/api-contracts";
import { SealantPlatformError } from "@mend/sealant";
import {
  type DotfilesResolveError,
  type EngineRefusal,
  type HarnessStateError,
  isEngineRefusal,
  type RecipeFileError,
  type ServiceBindError,
  type SessionLaunchSetupError,
} from "@mend/sessions";
import { Effect } from "effect";

/**
 * What the session engine answers in words a person reads as they are, and every route answers
 * the same way: Mend's own refusals (`EngineRefusal`), a failure the platform answered, a
 * harness's saved state Mend could not use, a setup command, dotfiles, a Service's port or a
 * recipe file that failed. Each crosses as a `StoreFailure` (422) with its message, which the
 * error boundary scrubs of anything from below (`error-boundary.ts`).
 */
export type EngineFailure =
  | EngineRefusal
  | SealantPlatformError
  | HarnessStateError
  | SessionLaunchSetupError
  | DotfilesResolveError
  | ServiceBindError
  | RecipeFileError;

const WORDS_TAGS: ReadonlySet<string> = new Set<Exclude<EngineFailure, EngineRefusal>["_tag"]>([
  "SealantPlatformError",
  "HarnessStateNotFoundError",
  "HarnessStateIOError",
  "HarnessStateInvalidError",
  "HarnessStateCommandError",
  "SessionLaunchSetupError",
  "DotfilesResolveError",
  "ServiceBindError",
  "RecipeFileError",
]);

/** Whether `error` is one the engine answers in its words (`EngineFailure`), by its tag. */
export const isEngineFailure = <E>(error: E): error is Extract<E, EngineFailure> =>
  isEngineRefusal(error) ||
  error instanceof SealantPlatformError ||
  (typeof error === "object" &&
    error !== null &&
    "_tag" in error &&
    typeof error._tag === "string" &&
    WORDS_TAGS.has(error._tag));

/**
 * `self` with every `EngineFailure` answered as a `StoreFailure` in its words; anything else, a
 * route's own refusal or a missing session, as it was.
 */
export const engineFailureAsStoreFailure = <A, E, R>(
  self: Effect.Effect<A, E, R>,
): Effect.Effect<A, Exclude<E, Extract<E, EngineFailure>> | StoreFailure, R> =>
  Effect.catchIf(
    self,
    (error: E): error is Extract<E, EngineFailure> => isEngineFailure(error),
    (error) => Effect.fail(new StoreFailure({ message: error.message })),
    Effect.fail,
  );
