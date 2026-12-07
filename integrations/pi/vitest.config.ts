import { defineConfig } from "vitest/config";

export default defineConfig({
  // The integration tests drive real pi through whole fake turns, some of them seconds long.
  test: { environment: "node", testTimeout: 60_000, hookTimeout: 30_000 },
});
