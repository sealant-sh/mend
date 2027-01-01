import type { Page } from "@playwright/test";

import { invite, signInAs } from "./api.ts";
import { expect, expectAccessible, test } from "./fixtures.ts";
import { madeUpPassword, type Person, type Server } from "./rig.ts";

/** The server's operator in Settings, on the real server: organizations and accounts. */

const signIn = async (page: Page, server: Server, who: Pick<Person, "login" | "password">) => {
  await page.goto(`${server.url}/sign-in`);
  await page.getByLabel("Login").fill(who.login);
  await page.getByLabel("Password", { exact: true }).fill(who.password);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByRole("link", { name: "Home" })).toBeVisible();
};

const accept = async (server: Server, link: string, name: string, login: string) => {
  const token = link.split("#")[1] ?? "";
  const password = madeUpPassword();
  const r = await fetch(`${server.url}/invitations/accept`, { method: "POST", headers: { "Content-Type": "application/json", Origin: server.url }, body: JSON.stringify({ token, name, login, password }) });
  expect(r.status).toBe(201);
  return { login, password };
};

const orgRow = (page: Page, name: string) => page.getByRole("region", { name: "Organizations" }).locator('[data-slot="setting-row"]').filter({ has: page.getByText(name, { exact: true }) });

test("the operator makes an organization with its first owner's invitation, invites another owner, and sets its limit", async ({ page, server, ada, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await signIn(page, server, ada);
  await page.goto(`${server.url}/settings/server`);
  // Cancelled, the button the form took the place of has the focus again.
  await page.getByRole("button", { name: "Make an organization" }).click();
  await page.getByRole("form", { name: "Make an organization" }).getByRole("button", { name: "Cancel" }).click();
  await expect(page.getByRole("button", { name: "Make an organization" })).toBeFocused();
  await page.getByRole("button", { name: "Make an organization" }).click();
  const form = page.getByRole("form", { name: "Make an organization" });
  await expect(form.getByLabel("Name")).toBeFocused();
  await form.getByLabel("Name").fill("Acme");
  await form.getByLabel("Its invitation works for").fill("14");
  await form.getByRole("button", { name: "Make it, with its first owner's invitation" }).click();
  const once = page.getByRole("group", { name: "A link shown once" });
  await expect(once).toContainText("This link makes whoever you give it to the first owner of Acme, for 14 days.");
  await expectAccessible(page);
  await once.getByRole("button", { name: "Copy link" }).click();
  const link = await page.evaluate(() => navigator.clipboard.readText());
  await once.getByRole("button", { name: "Done" }).click();
  await expect(orgRow(page, "Acme")).toContainText("0 members, 0 owners · 0 sessions open, no limit");
  // Its first owner joins by the link.
  await accept(server, link, "Cy Owner", "cy");
  await page.reload();
  await expect(orgRow(page, "Acme")).toContainText("1 member, 1 owner");
  // Another owner's invitation, shown once.
  await orgRow(page, "Acme").getByRole("button", { name: "Invite an owner of Acme" }).click();
  await expect(orgRow(page, "Acme").getByRole("group", { name: "A link shown once" })).toContainText("an owner of Acme, for 7 days");
  await orgRow(page, "Acme").getByRole("group", { name: "A link shown once" }).getByRole("button", { name: "Copy link" }).click();
  await orgRow(page, "Acme").getByRole("button", { name: "Done" }).click();
  // A limit that isn't a number is said, and focused; a number is kept; empty is none.
  await orgRow(page, "Acme").getByRole("button", { name: "Limit of Acme…" }).click();
  const limit = page.getByRole("form", { name: "The limit of Acme" });
  await expect(limit.getByLabel("Sessions open at once")).toBeFocused();
  await limit.getByLabel("Sessions open at once").fill("ten");
  await limit.getByRole("button", { name: "Save" }).click();
  await expect(orgRow(page, "Acme").getByRole("alert")).toContainText("ten isn't a number of sessions.");
  await expect(limit.getByLabel("Sessions open at once")).toBeFocused();
  await limit.getByLabel("Sessions open at once").fill("5");
  await limit.getByRole("button", { name: "Save" }).click();
  await expect(orgRow(page, "Acme")).toContainText("of at most 5");
});

test("the operator gives an account a reset link, disables it, and enables it again, saying first what each does", async ({ page, server, ada, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  const op = await signInAs(server, ada);
  const bea = await accept(server, (await invite(op)).link, "Bea Example", "bea");
  await signIn(page, server, ada);
  await page.goto(`${server.url}/settings/server`);
  const accounts = page.getByRole("region", { name: "Accounts" });
  // Their own account has neither.
  const mine = accounts.locator('[data-slot="setting-row"]').filter({ hasText: "Ada Lovelace (ada), you" });
  await expect(mine).toContainText("this server's operator");
  await expect(mine.getByRole("button")).toHaveCount(0);
  const row = accounts.locator('[data-slot="setting-row"]').filter({ hasText: "Bea Example (bea)" });
  await row.getByRole("button", { name: "Reset link for Bea Example (bea)" }).click();
  await expect(row.getByRole("group", { name: "A link shown once" })).toContainText("This link sets a new password for Bea Example (bea), for 24 hours");
  await row.getByRole("button", { name: "Copy link" }).click();
  await row.getByRole("button", { name: "Done" }).click();
  await row.getByRole("button", { name: "Disable Bea Example (bea)…" }).click();
  const dialog = page.getByRole("alertdialog", { name: "Disable Bea Example (bea)?" });
  await expect(dialog).toContainText("Their sessions are saved and stopped, never discarded");
  await expect(dialog).toContainText("You can enable the account again; their old keys and reset links stay revoked.");
  await expectAccessible(page);
  await dialog.getByRole("button", { name: "Disable Bea Example (bea)" }).click();
  await expect(row).toContainText("disabled");
  await expect(row.getByRole("button", { name: "Reset link for Bea Example (bea)" })).toHaveCount(0);
  // Focus goes to what took the button's place.
  await expect(row.getByRole("button", { name: "Enable Bea Example (bea)…" })).toBeFocused();
  // Bea can't sign in any more.
  const beaSignsIn = () => fetch(`${server.url}/auth/sign-in`, { method: "POST", headers: { "Content-Type": "application/json", Origin: server.url }, body: JSON.stringify(bea) });
  expect((await beaSignsIn()).status).not.toBe(200);
  // Enabled again: her login and password open it; what she had stays, her old keys don't.
  await row.getByRole("button", { name: "Enable Bea Example (bea)…" }).click();
  const enable = page.getByRole("alertdialog", { name: "Enable Bea Example (bea) again?" });
  await expect(enable).toContainText("Their old access keys and reset links stay revoked");
  await expectAccessible(page);
  await enable.getByRole("button", { name: "Enable Bea Example (bea)" }).click();
  await expect(row).not.toContainText("disabled");
  await expect(row.getByRole("button", { name: "Disable Bea Example (bea)…" })).toBeFocused();
  expect((await beaSignsIn()).status).toBe(200);
});

test("the days an organization's first invitation works are sent as they are said: whole, and at most 30", async ({ page, server, ada }) => {
  await signIn(page, server, ada);
  await page.goto(`${server.url}/settings/server`);
  await page.getByRole("button", { name: "Make an organization" }).click();
  const form = page.getByRole("form", { name: "Make an organization" });
  await form.getByLabel("Name").fill("Initech");
  await form.getByLabel("Its invitation works for").fill("45");
  const sent = page.waitForRequest((r) => new URL(r.url()).pathname === "/operator/organizations" && r.method() === "POST");
  await form.getByRole("button", { name: "Make it, with its first owner's invitation" }).click();
  expect((await sent).postDataJSON()).toEqual({ name: "Initech", days: 30 });
  await expect(page.getByRole("group", { name: "A link shown once" })).toContainText("the first owner of Initech, for 30 days.");
});

test("a long list of accounts can be searched by name or login", async ({ page, server, ada }) => {
  const people = Array.from({ length: 12 }, (_, i) => ({ id: `00000000-0000-4000-8000-${String(i + 1).padStart(12, "0")}`, name: i === 7 ? "Søren Haddad" : i === 3 ? "Farah Ólafsdóttir" : `Person ${i + 1}`, login: i === 7 ? "sh" : `p${i + 1}`, organizations: 1, operator: false, disabled: false }));
  await page.route(
    (url) => url.pathname === "/operator/people",
    (r) => r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ people }) }),
  );
  await signIn(page, server, ada);
  await page.goto(`${server.url}/settings/server`);
  const accounts = page.getByRole("region", { name: "Accounts" });
  await expect(accounts).toContainText("12 accounts.");
  // Without its accents, whatever the case: "olaf" finds Ólafsdóttir, "SOREN" finds Søren.
  await accounts.getByLabel("Find an account").fill("olaf");
  await expect(accounts).toContainText("1 of 12 accounts.");
  await expect(accounts.locator('[data-slot="setting-row"]')).toHaveCount(1);
  await expect(accounts).toContainText("Farah Ólafsdóttir (p4)");
  await accounts.getByLabel("Find an account").fill("SOREN");
  await expect(accounts).toContainText("Søren Haddad (sh)");
  await accounts.getByLabel("Find an account").fill("nobody");
  await expect(accounts).toContainText("No account has “nobody” in its name or login.");
  await expect(accounts.locator('[data-slot="setting-row"]')).toHaveCount(0);
  await expectAccessible(page);
});

test("someone who isn't the operator sees no Server group, and its page says so", async ({ page, server, ada }) => {
  const bea = await accept(server, (await invite(await signInAs(server, ada))).link, "Bea Example", "bea");
  await signIn(page, server, bea);
  await page.goto(`${server.url}/settings/server`);
  await expect(page.getByText("Only this server's operator manages its organizations and accounts.")).toBeVisible();
  await expect(page.getByRole("link", { name: "Organizations and accounts" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Make an organization" })).toHaveCount(0);
});
