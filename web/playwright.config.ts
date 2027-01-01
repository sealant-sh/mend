import { defineConfig } from "@playwright/test";

/**
 * The browser suite: a real Chromium against a real `mend-server` and Postgres (e2e/rig.ts). Each
 * test has a database and a server of its own. `MEND_SERVER_BIN` names the server.
 */
export default defineConfig({
  testDir: "e2e",
  // A real node's: run by the Blood test that starts it (e2e/node/playwright.config.ts).
  testIgnore: ["node/**"],
  outputDir: "e2e/.out/results",
  snapshotPathTemplate: "{testDir}/aria/{arg}{ext}",
  globalSetup: "./e2e/global-setup.ts",
  globalTeardown: "./e2e/global-teardown.ts",
  fullyParallel: false,
  workers: 2,
  // A test that fails is a fact to read, not to try again until it passes.
  retries: 0,
  timeout: 90_000,
  expect: { timeout: 15_000 },
  forbidOnly: process.env["CI"] !== undefined,
  reporter: [["list"], ["json", { outputFile: "e2e/.out/report.json" }]],
  use: {
    browserName: "chromium",
    headless: true,
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
    // The console's own words are English, and dates and numbers are read the same way each run.
    locale: "en-GB",
    timezoneId: "UTC",
  },
});
