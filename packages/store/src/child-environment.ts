import { Effect } from "effect";
import * as Context from "effect/Context";

/** The environment a child process starts from, before what its call adds. */
export type ChildEnvironmentShape = Readonly<Record<string, string | undefined>>;

/**
 * The environment Mend's git and other child processes start from: this server's own. A test
 * that needs another (a `PATH` with a shim in front, a git config of its own, a padded
 * environment) provides this reference for the effect it runs, and never changes the process's
 * environment, which every other test in the process shares.
 */
export const ChildEnvironment: Context.Reference<ChildEnvironmentShape> =
  Context.Reference<ChildEnvironmentShape>("@mend/store/ChildEnvironment", {
    defaultValue: () => process.env,
  });

/**
 * `Effect.callback`, with the environment a child process it starts should inherit
 * (`ChildEnvironment`), read from the calling fiber.
 */
export const callbackWithChildEnvironment = <A, E>(
  register: (
    resume: (effect: Effect.Effect<A, E>) => void,
    environment: ChildEnvironmentShape,
  ) => void | Effect.Effect<void>,
): Effect.Effect<A, E> =>
  Effect.flatMap(ChildEnvironment, (environment) =>
    Effect.callback<A, E>((resume) => register(resume, environment)),
  );
