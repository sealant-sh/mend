import type { Page } from "@playwright/test";

import { expect, expectAccessible, test } from "./fixtures.ts";
import type { Person, Server } from "./rig.ts";

/** Access keys in Settings, on the real server: made and shown once, used, revoked. */

const signIn = async (page: Page, server: Server, who: Pick<Person, "login" | "password">) => {
  await page.goto(`${server.url}/sign-in`);
  await page.getByLabel("Login").fill(who.login);
  await page.getByLabel("Password", { exact: true }).fill(who.password);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByRole("link", { name: "Home" })).toBeVisible();
};

/** What the server answers a request made with `key`. */
const asKey = async (server: Server, key: string): Promise<number> => (await fetch(`${server.url}/auth/me`, { headers: { Authorization: `Bearer ${key}` } })).status;

test("a key is made with a name, shown once, works, and stops working the moment it is revoked", async ({ page, server, ada, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await signIn(page, server, ada);
  await page.goto(`${server.url}/settings/keys`);
  await page.getByRole("button", { name: "Make a key" }).click();
  const form = page.getByRole("form", { name: "Make a key" });
  // The form takes the button's place: focus goes to its name.
  await expect(form.getByLabel("Name")).toBeFocused();
  await form.getByRole("button", { name: "Make the key" }).click();
  await expect(page.getByRole("alert")).toContainText("Name the key.");
  await form.getByLabel("Name").fill("Laptop");
  await form.getByLabel("Works for").selectOption("30");
  await form.getByRole("button", { name: "Make the key" }).click();
  const once = page.getByRole("group", { name: "A key shown once" });
  await expect(once).toContainText("This key acts as you in");
  await expect(once).toContainText("It's shown once: copy it now.");
  await expect(once).toContainText("--key-stdin");
  await expectAccessible(page);
  // Leaving with it uncopied asks first; staying keeps it.
  let asked = false;
  page.once("dialog", (d) => {
    asked = d.message().includes("The key hasn't been copied");
    void d.dismiss();
  });
  await page.getByRole("link", { name: "Account" }).first().click();
  await expect.poll(() => asked).toBe(true);
  await once.getByRole("button", { name: "Copy key" }).click();
  const key = await page.evaluate(() => navigator.clipboard.readText());
  expect(await asKey(server, key)).toBe(200);
  await once.getByRole("button", { name: "Done" }).click();
  const row = page.locator('[data-slot="setting-row"]').filter({ hasText: "Laptop" });
  await expect(row).toContainText(/Made .+ · expires /);
  // Revoking asks first, says what stops, and the key opens nothing from then on.
  await row.getByRole("button", { name: "Revoke Laptop…" }).click();
  const dialog = page.getByRole("alertdialog", { name: "Revoke Laptop?" });
  await expect(dialog).toContainText("Whatever uses it stops at once");
  await dialog.getByRole("button", { name: "Revoke Laptop" }).click();
  await expect(row).toContainText("· revoked");
  // Its Revoke… is gone: focus is on the list it was in, never lost at the top of the page.
  await expect(page.getByRole("region", { name: "Your keys" })).toBeFocused();
  await expect(row.getByRole("button", { name: /^Revoke/ })).toHaveCount(0);
  expect(await asKey(server, key)).toBe(401);
});

test("a key that never expires says so, and focus comes back to Make a key when the form or the key closes", async ({ page, server, ada, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await signIn(page, server, ada);
  await page.goto(`${server.url}/settings/keys`);
  // Cancelled: the button the form took the place of has the focus again.
  await page.getByRole("button", { name: "Make a key" }).click();
  await page.getByRole("form", { name: "Make a key" }).getByRole("button", { name: "Cancel" }).click();
  await expect(page.getByRole("button", { name: "Make a key" })).toBeFocused();
  await page.getByRole("button", { name: "Make a key" }).click();
  const form = page.getByRole("form", { name: "Make a key" });
  await form.getByLabel("Name").fill("Build server");
  await form.getByLabel("Works for").selectOption("0");
  await form.getByRole("button", { name: "Make the key" }).click();
  await expect(page.getByRole("group", { name: "A key shown once" })).toContainText("and never expires");
  await expect(page.locator('[data-slot="setting-row"]').filter({ hasText: "Build server" })).toContainText("never expires");
  const once = page.getByRole("group", { name: "A key shown once" });
  await once.getByRole("button", { name: "Copy key" }).click();
  await once.getByRole("button", { name: "Done" }).click();
  await expect(page.getByRole("button", { name: "Make a key" })).toBeFocused();
});
