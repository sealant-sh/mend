import type { Page } from "@playwright/test";

import { expect, test } from "./fixtures.ts";

/**
 * One frame for every page: signing in moves neither the sheet nor the desk's first line
 * (src/components/frame.ts). Measured in the browser, at the desktop width.
 */

const boxes = async (page: Page) => {
  const sheet = await page.locator("main").first().boundingBox();
  const title = await page.getByText("Mend", { exact: true }).first().boundingBox();
  if (sheet === null || title === null) throw new Error("no sheet or title on the page");
  return { sheet, title };
};

test("the sheet and the desk's first line stand where they stood after signing in", async ({ page, server, ada }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto(`${server.url}/sign-in`);
  await expect(page.getByRole("heading", { name: "Sign in" })).toBeVisible();
  const before = await boxes(page);
  await page.getByLabel("Login").fill(ada.login);
  await page.getByLabel("Password", { exact: true }).fill(ada.password);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByRole("link", { name: "Home" })).toBeVisible();
  const after = await boxes(page);
  for (const k of ["x", "y", "width", "height"] as const) {
    expect(Math.abs(after.sheet[k] - before.sheet[k]), `the sheet's ${k}: ${before.sheet[k]} then ${after.sheet[k]}`).toBeLessThan(0.5);
  }
  for (const k of ["x", "y"] as const) {
    expect(Math.abs(after.title[k] - before.title[k]), `"Mend"'s ${k}: ${before.title[k]} then ${after.title[k]}`).toBeLessThan(0.5);
  }
});
