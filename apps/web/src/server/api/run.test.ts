import { Effect, Exit, Layer, ManagedRuntime } from "effect";
import { HttpClient } from "effect/http";
import { describe, expect, it } from "vitest";

import { WebTierLayer } from "./run.ts";

/**
 * The web tier's root builds, serves its client, and closes. It is built the way `run.ts` builds
 * it, through a `ManagedRuntime` the first call waits for, and disposed as a stop disposes it.
 */
describe("the web tier's runtime", () => {
  it("builds on its first call, which waits for the build, and disposes cleanly", async () => {
    const runtime = ManagedRuntime.make(WebTierLayer);
    const exit = await runtime.runPromiseExit(Effect.as(HttpClient.HttpClient, "served"));
    expect(exit).toEqual(Exit.succeed("served"));
    await runtime.dispose();
  });

  it("builds and closes as a layer, with nothing left to require", async () => {
    const exit = await Effect.runPromiseExit(Effect.scoped(Layer.build(WebTierLayer)));
    expect(Exit.isSuccess(exit)).toBe(true);
  });
});
