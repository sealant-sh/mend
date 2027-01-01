import { defineConfig } from "@playwright/test";

/**
 * The console's terminal on a real node (docs/blood-terminals.md, "The console"): run by the Blood
 * test `console_node_e2e_tests.blood`, which starts Postgres's database, the server with this
 * build, a node and a Docker workspace, and hands this run the server's address, a made-up
 * person's login and password, and a session whose workspace runs (`MEND_E2E_NODE_*`). It starts
 * nothing itself. Its pictures go to `e2e/.out/node`, which CI keeps for a short while.
 */
export default defineConfig({
  testDir: ".",
  outputDir: "../.out/node/results",
  fullyParallel: false,
  workers: 1,
  // A test that fails is a fact to read, not to try again until it passes.
  retries: 0,
  timeout: 180_000,
  expect: { timeout: 30_000 },
  forbidOnly: true,
  reporter: [["list"]],
  use: {
    browserName: "chromium",
    headless: true,
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
    locale: "en-GB",
    timezoneId: "UTC",
  },
});
