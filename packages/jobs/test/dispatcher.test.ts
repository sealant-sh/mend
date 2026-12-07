import { IssuesRepo, SettingsRepo } from "@mend/db";
import { Config, ConfigProvider, Effect, Exit, Layer } from "effect";
import { describe, expect, it } from "vitest";

import { Dispatcher, RunStarter } from "../src/index.ts";

/** Builds the dispatcher with `env` as its whole environment; nothing here ticks. */
const build = (env: Record<string, string>) =>
  Effect.runPromiseExit(
    Effect.scoped(
      Layer.build(
        Dispatcher.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.mock(IssuesRepo, {}),
              Layer.mock(SettingsRepo, {}),
              Layer.mock(RunStarter, {}),
              ConfigProvider.layer(ConfigProvider.fromEnv({ env })),
            ),
          ),
        ),
      ),
    ),
  );

describe("Dispatcher config", () => {
  it("uses the default interval when MEND_DISPATCH_INTERVAL is unset", async () => {
    expect(Exit.isSuccess(await build({}))).toBe(true);
  });

  it("fails the build when MEND_DISPATCH_INTERVAL is not a duration", async () => {
    const exit = await build({ MEND_DISPATCH_INTERVAL: "soon" });
    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      const error = exit.cause.reasons.find((reason) => reason._tag === "Fail")?.error;
      expect(error).toBeInstanceOf(Config.ConfigError);
    }
  });
});
