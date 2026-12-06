import { authSecret } from "@mend/auth";
import { describe, expect, it } from "@mend/test-ci/effect-vitest";
import { type Config, ConfigProvider, Effect, Exit } from "effect";

import { ServerPort } from "./app-layer.ts";

/** A start-up value that is missing in production, or malformed anywhere, refuses to start. */

const failure = <A>(config: Config.Config<A>, env: Record<string, string>) =>
  Effect.gen(function* () {
    const exit = yield* Effect.exit(config.parse(ConfigProvider.fromUnknown(env)));
    if (Exit.isSuccess(exit)) return null;
    return String(exit.cause);
  });

describe("start-up config", () => {
  it.effect("a production server without BETTER_AUTH_SECRET fails with a ConfigError", () =>
    Effect.gen(function* () {
      const reason = yield* failure(authSecret, { NODE_ENV: "production" });
      expect(reason).toContain("BETTER_AUTH_SECRET");
    }),
  );

  it.effect("a malformed PORT fails with a ConfigError instead of taking 3101", () =>
    Effect.gen(function* () {
      expect(yield* failure(ServerPort, { PORT: "three-one-oh-one" })).toContain("PORT");
      expect(yield* failure(ServerPort, { PORT: "70000" })).toContain("PORT");
      expect(yield* ServerPort.parse(ConfigProvider.fromUnknown({}))).toBe(3101);
      // 0 asks the system for a free port, as the root's build test does.
      expect(yield* ServerPort.parse(ConfigProvider.fromUnknown({ PORT: "0" }))).toBe(0);
    }),
  );
});
