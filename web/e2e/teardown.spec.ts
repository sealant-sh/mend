import type { Page } from "@playwright/test";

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

/** Asks for one of the console's fonts without a pause, as a redraw asks for one it had not drawn with. */
const keepAskingForAFont = (page: Page) =>
  page.evaluate(() => {
    // A font the console's own stylesheet names: a file of the console, as a redraw would ask for.
    // Each rule, and those inside a rule that holds others (`@layer`, `@media`).
    const walk = (rules: CSSRuleList): CSSRule[] => [...rules].flatMap((r) => (r instanceof CSSFontFaceRule ? [r] : r instanceof CSSGroupingRule ? walk(r.cssRules) : []));
    const rules = [...document.styleSheets].flatMap((s) => walk(s.cssRules));
    const src = (rules[0] as CSSFontFaceRule | undefined)?.style.getPropertyValue("src") ?? "";
    const url = /url\("?([^")]+)"?\)/.exec(src)?.[1] ?? "";
    if (url === "") throw new Error("the console names no font");
    let n = 0;
    const ask = (): void => {
      n += 1;
      void fetch(`${url}?ask=${n}`, { cache: "no-store" }).then(ask, ask);
    };
    for (let i = 0; i < 4; i += 1) ask();
    return url;
  });

test("a file of the console asked for after the test's end, when the server is going, fails nothing", async ({ page, server, watched }) => {
  await page.goto(`${server.url}/sign-in`);
  const font = await keepAskingForAFont(page);
  expect(font).toMatch(/^\/assets\/.+\.woff2$/);
  // The page asks through the test's end and the fixture's final stop; while the test ran, each came.
  await expect.poll(() => watched.errors.length).toBe(0);
});

test("a file refused during a stop the test makes itself still fails the test, unless it allows it", async ({ page, server, watched }) => {
  await page.goto(`${server.url}/sign-in`);
  await keepAskingForAFont(page);
  await server.stop();
  // Its own stop is part of the test: the refusals are the console's errors, as any other.
  await expect.poll(() => watched.errors.some((e) => /a file of the console failed to load: net::ERR_CONNECTION_REFUSED \/assets\/.+\.woff2/.test(e))).toBe(true);
  watched.allow(/a file of the console failed to load: net::ERR_/);
});
