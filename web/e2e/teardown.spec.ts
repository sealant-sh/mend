import { expect, test } from "./fixtures.ts";

/**
 * A test's routes end with the test. The page outlives the server it was given, and goes on asking
 * while the server stops: a route of the test's that passes a request on (`route.fetch`) must not
 * meet the stopping server and fail a test that passed (#2367's run, discard.spec).
 */

test("a route that passes requests on, still asked while the server stops, fails nothing", async ({ page, server }) => {
  let passed = 0;
  await page.route(
    (url) => url.pathname === "/health",
    async (route) => {
      const real = await route.fetch();
      passed += 1;
      await route.fulfill({ response: real });
    },
  );
  await page.goto(`${server.url}/sign-in`);
  // The page asks without a pause, as a page polling does, through the test's end and the server's stop.
  await page.evaluate(() => {
    const ask = (): void => {
      void fetch("/health").then(ask, ask);
    };
    for (let i = 0; i < 8; i += 1) ask();
  });
  await expect.poll(() => passed).toBeGreaterThan(20);
});
