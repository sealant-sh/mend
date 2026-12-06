import { describe, expect, it } from "@mend/test-ci/effect-vitest";
import { Config, ConfigProvider, Effect, Exit, Redacted } from "effect";

import {
  DatabaseUrl,
  DEVELOPMENT_DATABASE_URL,
  withDevelopmentDefault,
} from "./development-defaults.ts";

const parse = <A>(config: Config.Config<A>, env: Record<string, string>) =>
  Effect.exit(config.parse(ConfigProvider.fromUnknown(env)));

describe("withDevelopmentDefault", () => {
  it.effect("takes the fallback for a missing value in development and in tests", () =>
    Effect.gen(function* () {
      for (const NODE_ENV of ["development", "test"]) {
        const url = yield* DatabaseUrl.parse(ConfigProvider.fromUnknown({ NODE_ENV }));
        expect(Redacted.value(url)).toBe(DEVELOPMENT_DATABASE_URL);
      }
    }),
  );

  it.effect("fails a missing value with a ConfigError in production, or with no NODE_ENV", () =>
    Effect.gen(function* () {
      for (const env of [{ NODE_ENV: "production" }, {}]) {
        const exit = yield* parse(DatabaseUrl, env);
        expect(Exit.isFailure(exit)).toBe(true);
        if (Exit.isFailure(exit)) expect(String(exit.cause)).toContain("DATABASE_URL");
      }
    }),
  );

  it.effect("fails a malformed value in development too, instead of falling back", () =>
    Effect.gen(function* () {
      const port = Config.Port("PORT").pipe(withDevelopmentDefault(3101));
      const exit = yield* parse(port, { NODE_ENV: "development", PORT: "not-a-port" });
      expect(Exit.isFailure(exit)).toBe(true);
    }),
  );

  it.effect("uses a value that is set, in every mode", () =>
    Effect.gen(function* () {
      const url = yield* DatabaseUrl.parse(
        ConfigProvider.fromUnknown({ NODE_ENV: "production", DATABASE_URL: "postgres://db/mend" }),
      );
      expect(Redacted.value(url)).toBe("postgres://db/mend");
    }),
  );
});
