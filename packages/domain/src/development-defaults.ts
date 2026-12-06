import { Config, Option, Redacted } from "effect";

/**
 * Whether this process is a developer's own loop: `NODE_ENV` is `development` (the dev script sets
 * it) or `test` (vitest sets it). Anything else, unset included, is a deployment: every image,
 * bundle and chart sets `NODE_ENV=production`, and a process that says nothing is treated the same.
 */
export const DevelopmentMode: Config.Config<boolean> = Config.String("NODE_ENV").pipe(
  Config.withDefault(""),
  Config.map((value) => value === "development" || value === "test"),
);

/**
 * A missing value falls back to `fallback` in {@link DevelopmentMode} only. Outside it the missing
 * value fails with the config's own `ConfigError`, which names the variable, and a malformed value
 * fails in every mode: unlike `Config.orElse`, nothing here hides a bad value behind the fallback.
 */
export const withDevelopmentDefault =
  <A>(fallback: A) =>
  (self: Config.Config<A>): Config.Config<A> =>
    Config.flatMap(
      Config.option(self),
      Option.match({
        onSome: (value) => Config.succeed(value),
        onNone: () =>
          Config.flatMap(DevelopmentMode, (development) =>
            development ? Config.succeed(fallback) : self,
          ),
      }),
    );

/** The dev-compose database, used only in {@link DevelopmentMode} when `DATABASE_URL` is unset. */
export const DEVELOPMENT_DATABASE_URL = "postgres://mend:mend@localhost:5434/mend";

/** Mend's database: `DATABASE_URL`, required outside {@link DevelopmentMode}. */
export const DatabaseUrl: Config.Config<Redacted.Redacted<string>> = Config.Redacted(
  "DATABASE_URL",
).pipe(withDevelopmentDefault(Redacted.make(DEVELOPMENT_DATABASE_URL)));
