import type { Page } from "@playwright/test";

import { invite, personId, signInAs } from "./api.ts";
import { expect, expectAccessible, test } from "./fixtures.ts";
import { madeUpPassword } from "./rig.ts";

/** Signing in, joining from an invitation and a reset link, as a person in a browser does them. */

/** The account menu's button at the foot of the sidebar: named by who it is, then "account menu". */
const accountButton = (page: Page, name: string) => page.getByRole("button", { name: new RegExp(`^${name} .*account menu$`) });

test("a signed-out visit goes to sign in, and back to the page it asked for", async ({ page, server, ada }) => {
  await page.goto(`${server.url}/settings/account`);
  await expect(page).toHaveURL(/\/sign-in\?next=%2Fsettings%2Faccount$/);
  await expect(page.getByRole("heading", { name: "Sign in" })).toBeVisible();
  await expectAccessible(page);
  await page.getByLabel("Login").fill(ada.login);
  await page.getByLabel("Password", { exact: true }).fill(ada.password);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page).toHaveURL(`${server.url}/settings/account`);
  await expect(page.getByRole("heading", { name: "Account" })).toBeVisible();
  await expect(page.getByRole("main").getByText(ada.login, { exact: true })).toBeVisible();
  await expectAccessible(page);
});

test("a wrong password says so, and nothing about the account", async ({ page, server, ada }) => {
  await page.goto(`${server.url}/sign-in`);
  await page.getByLabel("Login").fill(ada.login);
  await page.getByLabel("Password", { exact: true }).fill("not the password");
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByText("Wrong login or password.")).toBeVisible();
  await page.getByLabel("Login").fill("nobody-here");
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByText("Wrong login or password.")).toBeVisible();
  await expectAccessible(page);
});

test("signing in and out works from the keyboard alone", async ({ page, server, ada }) => {
  await page.goto(`${server.url}/sign-in`);
  await page.keyboard.press("Tab");
  await expect(page.getByLabel("Login")).toBeFocused();
  await page.keyboard.type(ada.login);
  await page.keyboard.press("Tab");
  await expect(page.getByLabel("Password", { exact: true })).toBeFocused();
  await page.keyboard.type(ada.password);
  await page.keyboard.press("Enter");
  await expect(page.getByRole("heading", { name: "No sessions here yet" })).toBeVisible();
  // Focus moved to the new page's title.
  await expect(page.getByRole("heading", { name: "No sessions here yet" })).toBeFocused();
  // One organization: no organization's name anywhere on the page.
  await expect(page.getByText("switch organization")).toHaveCount(0);
  await accountButton(page, ada.name).focus();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("menuitem", { name: "Sign out" })).toBeVisible();
  await page.keyboard.press("Escape");
  // Focus is back on the button that opened the menu.
  await expect(accountButton(page, ada.name)).toBeFocused();
  await page.keyboard.press("Enter");
  await page.getByRole("menuitem", { name: "Sign out" }).press("Enter");
  await expect(page).toHaveURL(`${server.url}/sign-in`);
  const me = await page.request.get(`${server.url}/auth/me`);
  expect(me.status()).toBe(401);
});

test("someone invited makes an account and lands signed in, and the link works once", async ({ page, browser, server, ada }) => {
  const operator = await signInAs(server, ada);
  const link = await invite(operator);
  expect(link.link).toBe(`${server.url}/join#${link.token}`);
  await page.goto(link.link);
  // The secret left the address bar at once.
  await expect(page).toHaveURL(`${server.url}/join`);
  const org = ada.name;
  await expect(page.getByRole("heading", { name: `Join ${org}` })).toBeVisible();
  await expectAccessible(page);
  // Sent empty: each field says what it needs, and focus goes to the first.
  await page.getByRole("button", { name: `Join ${org}` }).click();
  await expect(page.getByText("Give your name, as others in the organization will see it.")).toBeVisible();
  await expect(page.getByLabel("Your name")).toBeFocused();
  await expect(page.getByText("Fix the 3 fields above to go on.")).toBeVisible();
  await expectAccessible(page);
  const password = madeUpPassword();
  await page.getByLabel("Your name").fill("Bea Example");
  await page.getByLabel("Login").fill("bea");
  await page.getByLabel("Password", { exact: true }).fill(password);
  await page.getByLabel("Confirm password").fill(password);
  await page.getByRole("button", { name: `Join ${org}` }).click();
  await expect(page.getByRole("heading", { name: "No sessions here yet" })).toBeVisible();
  await expect(accountButton(page, "Bea Example")).toBeVisible();
  // Neither the link's secret nor the password stayed anywhere the page keeps things.
  const kept = await page.evaluate(() => JSON.stringify({ local: { ...localStorage }, session: { ...sessionStorage }, url: location.href, cookie: document.cookie }));
  expect(kept).not.toContain(link.token);
  expect(kept).not.toContain(password);
  // The same link in another browser: used.
  const other = await browser.newContext();
  const second = await other.newPage();
  await second.goto(link.link);
  await expect(second.getByText("This invitation can't be used.")).toBeVisible();
  await expect(second.getByText("It was already used.")).toBeVisible();
  await other.close();
});

test("a login that is taken is said under its field", async ({ page, server, ada }) => {
  const operator = await signInAs(server, ada);
  const link = await invite(operator);
  await page.goto(link.link);
  const password = madeUpPassword();
  await page.getByLabel("Your name").fill("Someone");
  await page.getByLabel("Login").fill(ada.login);
  await page.getByLabel("Password", { exact: true }).fill(password);
  await page.getByLabel("Confirm password").fill(password);
  await page.getByRole("button", { name: /^Join / }).click();
  await expect(page.getByText("That login is taken.", { exact: false })).toBeVisible();
  await expect(page.getByLabel("Login")).toBeFocused();
});

test("a link that is no invitation says so", async ({ page, server }) => {
  await page.goto(`${server.url}/join#${"0".repeat(64)}`);
  await expect(page.getByRole("heading", { name: "This link is not an invitation" })).toBeVisible();
  await page.goto(`${server.url}/join#cut-short`);
  await expect(page.getByRole("heading", { name: "This link is not an invitation" })).toBeVisible();
  await expectAccessible(page);
});

test("a reset link sets a new password once, and every sign-in ends", async ({ page, browser, server, ada }) => {
  const operator = await signInAs(server, ada);
  const link = await invite(operator);
  const bea = { login: "bea", password: madeUpPassword() };
  const made = await fetch(`${server.url}/invitations/accept`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: server.url },
    body: JSON.stringify({ token: link.token, name: "Bea Example", login: bea.login, password: bea.password }),
  });
  expect(made.status).toBe(201);
  // Bea signed in elsewhere: the reset ends that sign-in.
  const elsewhere = await signInAs(server, bea);
  const id = await personId(operator, bea.login);
  const reset = await operator.post<{ link: string }>(`/operator/people/${id}/reset`, {});
  expect(reset.status).toBe(201);
  await page.goto(reset.body.link);
  await expect(page).toHaveURL(`${server.url}/reset`);
  await expect(page.getByRole("heading", { name: "Set a new password" })).toBeVisible();
  await expectAccessible(page);
  const fresh = madeUpPassword();
  await page.getByLabel("New password", { exact: true }).fill(fresh);
  await page.getByLabel("Confirm new password").fill(fresh);
  await page.getByRole("button", { name: "Set password" }).click();
  await expect(page.getByText("Password changed.")).toBeVisible();
  expect((await elsewhere.get("/auth/me")).status).toBe(401);
  await page.getByLabel("Login").fill(bea.login);
  await page.getByLabel("Password", { exact: true }).fill(fresh);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(accountButton(page, "Bea Example")).toBeVisible();
  // The link again, in another browser: spent.
  const other = await browser.newContext();
  const again = await other.newPage();
  await again.goto(reset.body.link);
  await again.getByLabel("New password", { exact: true }).fill(madeUpPassword() + "x");
  await again.getByLabel("Confirm new password").fill(await again.getByLabel("New password", { exact: true }).inputValue());
  await again.getByRole("button", { name: "Set password" }).click();
  await expect(again.getByText("This reset link can't be used.")).toBeVisible();
  await other.close();
});
