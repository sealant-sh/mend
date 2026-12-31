import type { Page } from "@playwright/test";

import { signInAs } from "./api.ts";
import { expect, expectAccessible, test } from "./fixtures.ts";

/**
 * One frame for every page: signing in moves neither the sheet nor the desk's first line
 * (src/components/frame.ts), measured at the desktop width; and on a phone, the tab bar in the
 * sidebar's place (src/components/phone-tabs.tsx).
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

test("on a phone the tab bar takes the sidebar's place: Inbox is home, New session is its own page, and Settings signs out", async ({ page, server, ada }) => {
  const op = await signInAs(server, ada);
  const made = await op.post<{ id: string }>("/projects", { name: "checkout", repositories: ["/srv/repos/checkout"] });
  expect(made.status).toBe(201);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${server.url}/sign-in`);
  await page.getByLabel("Login").fill(ada.login);
  await page.getByLabel("Password", { exact: true }).fill(ada.password);
  await page.getByRole("button", { name: "Sign in" }).click();
  // Home is the inbox, with the tab bar and no sidebar.
  await expect(page.getByRole("heading", { name: "Inbox", level: 1 })).toBeVisible();
  const tabs = page.getByRole("navigation", { name: "Tabs" });
  await expect(tabs.getByRole("link")).toHaveText(["Inbox", "Projects", "Machines", "Settings"]);
  await expect(tabs.getByRole("link", { name: "Inbox" })).toHaveAttribute("aria-current", "page");
  await expect(page.getByRole("complementary", { name: "Sidebar" })).toHaveCount(0);
  await expectAccessible(page);
  // New session is a page of its own, back to Inbox.
  await page.getByRole("link", { name: "New session" }).click();
  await expect(page).toHaveURL(`${server.url}/new`);
  await expect(page.getByRole("heading", { name: "New session" })).toBeVisible();
  await expect(tabs).toHaveCount(0);
  await page.getByRole("link", { name: "Inbox" }).click();
  await expect(page.getByRole("heading", { name: "Inbox", level: 1 })).toBeVisible();
  // Projects, and a project's page back to it.
  await tabs.getByRole("link", { name: "Projects" }).click();
  await expect(tabs.getByRole("link", { name: "Projects" })).toHaveAttribute("aria-current", "page");
  await page.getByRole("link", { name: /checkout/ }).first().click();
  await expect(page).toHaveURL(`${server.url}/p/${made.body.id}`);
  // One header on the project's page: back, then its title.
  await expect(page.getByRole("heading", { name: "checkout", level: 1 })).toBeVisible();
  await page.getByRole("link", { name: "Back to Projects" }).click();
  await expect(page).toHaveURL(`${server.url}/p`);
  // Settings says who is signed in, and Sign out is a row of its own at its foot.
  await tabs.getByRole("link", { name: "Settings" }).click();
  await expect(page.getByText("Ada Lovelace")).toBeVisible();
  await page.getByRole("button", { name: "Sign out" }).click();
  await expect(page).toHaveURL(`${server.url}/sign-in`);
});

test("on a phone, a session or project that isn't there, or doesn't load, still has a way back", async ({ page, server, ada }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${server.url}/sign-in`);
  await page.getByLabel("Login").fill(ada.login);
  await page.getByLabel("Password", { exact: true }).fill(ada.password);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByRole("heading", { name: "Inbox", level: 1 })).toBeVisible();
  const missing = "00000000-0000-4000-8000-000000000000";
  await page.goto(`${server.url}/s/${missing}`);
  await expect(page.getByRole("heading", { name: "Page not found" })).toBeVisible();
  await page.getByRole("link", { name: "Back to Inbox" }).click();
  await expect(page.getByRole("heading", { name: "Inbox", level: 1 })).toBeVisible();
  await page.goto(`${server.url}/p/${missing}`);
  await expect(page.getByRole("heading", { name: "Page not found" })).toBeVisible();
  await page.getByRole("link", { name: "Back to Projects" }).click();
  await expect(page).toHaveURL(`${server.url}/p`);
  // The projects can't be read: the page says so, and the way back is there.
  await page.route((url) => url.pathname === "/projects", (r) => r.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: "internal", message: "the server could not answer" }) }));
  await page.goto(`${server.url}/p/${missing}`);
  await expect(page.getByRole("link", { name: "Back to Projects" })).toBeVisible();
});
