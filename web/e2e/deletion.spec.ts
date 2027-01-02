import type { Page } from "@playwright/test";

import { invite, signInAs } from "./api.ts";
import { expect, expectAccessible, test } from "./fixtures.ts";
import { madeUpPassword, type Person, type Server } from "./rig.ts";

/**
 * Permanent deletion of accounts and organizations (`docs/blood-deletion.md`):
 * self-deletion in Settings › Account, owner organization deletion in Settings › Organization,
 * and operator account/organization deletion in Settings › Server.
 */

const signIn = async (page: Page, server: Server, who: Pick<Person, "login" | "password">) => {
  await page.goto(`${server.url}/sign-in`);
  await page.getByLabel("Login").fill(who.login);
  await page.getByLabel("Password", { exact: true }).fill(who.password);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByRole("link", { name: "Home" })).toBeVisible();
};

test("self account deletion: blocked as last operator and sole owner; member deletes own account with password re-entry", async ({ page, browser, server, ada }) => {
  const op = await signInAs(server, ada);
  const link = await invite(op);
  const bea = { login: "bea", password: madeUpPassword() };
  expect(
    (
      await fetch(`${server.url}/invitations/accept`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: server.url },
        body: JSON.stringify({ token: link.token, name: "Bea Example", login: bea.login, password: bea.password }),
      })
    ).status,
  ).toBe(201);

  // Ada is the only operator and sole owner: preview names both blockers and offers no delete button.
  await signIn(page, server, ada);
  await page.goto(`${server.url}/settings/account`);
  await page.getByRole("button", { name: "Delete account…" }).click();
  const adaDialog = page.getByRole("alertdialog", { name: "Delete your account?" });
  await expect(adaDialog).toContainText("You are this server's only operator.");
  await expect(adaDialog).toContainText(`You are the only owner of ${ada.name}'s team.`);
  await expect(adaDialog).not.toContainText("It can't be deleted now.");
  await expect(adaDialog.getByRole("button", { name: "Delete my account" })).toHaveCount(0);
  await expect(adaDialog.getByRole("button", { name: "Check again" })).toBeVisible();
  await expectAccessible(page);
  await adaDialog.getByRole("button", { name: "Close" }).click();

  // Bea is a regular member: wrong password refuses cleanly; current password deletes and signs out.
  const other = await browser.newContext();
  const beaPage = await other.newPage();
  await signIn(beaPage, server, bea);
  await beaPage.goto(`${server.url}/settings/account`);
  await beaPage.getByRole("button", { name: "Delete account…" }).click();
  const beaDialog = beaPage.getByRole("alertdialog", { name: "Delete your account?" });
  await expect(beaDialog).toContainText("No private projects or private sessions to delete.");
  const delBtn = beaDialog.getByRole("button", { name: "Delete my account" });
  await expect(delBtn).toBeDisabled();
  await beaDialog.getByLabel("Type bea to delete it").fill("bea");
  await expect(delBtn).toBeDisabled();
  await beaDialog.getByLabel("Current password").fill("wrong-password-12345");
  await expect(delBtn).toBeEnabled();
  await delBtn.click();
  await expect(beaDialog).toContainText("That isn't your current password.");
  await beaDialog.getByLabel("Current password").fill(bea.password);
  await delBtn.click();
  await expect(beaPage).toHaveURL(`${server.url}/sign-in?reason=deleted_account`);
  await expect(beaPage.getByText("Your account was deleted.")).toBeVisible();
  expect((await beaPage.request.get(`${server.url}/auth/me`)).status()).toBe(401);
  await other.close();
});

test("owner organization deletion: blocked as last organization; second organization deletes with password re-entry", async ({ page, server, ada }) => {
  const op = await signInAs(server, ada);
  await signIn(page, server, ada);
  await page.goto(`${server.url}/settings/organization`);
  await page.getByRole("button", { name: "Delete organization…" }).click();
  const blocked = page.getByRole("alertdialog", { name: `Delete “${ada.name}'s team”?` });
  await expect(blocked).toContainText("This is the server's only organization.");
  await expect(blocked.getByRole("button", { name: `Delete ${ada.name}'s team` })).toHaveCount(0);
  await expectAccessible(page);
  await blocked.getByRole("button", { name: "Close" }).click();

  // Create a second organization, join it as owner, and delete it from Settings › Organization.
  const made = await op.post<{ id: string; token: string }>("/operator/organizations", { name: "Northwind" });
  expect(made.status).toBe(201);
  expect((await op.post("/invitations/accept", { token: made.body.token })).status).toBe(201);
  expect((await page.request.post(`${server.url}/auth/switch`, { headers: { Origin: server.url }, data: { organization: made.body.id } })).status()).toBe(200);

  await page.goto(`${server.url}/settings/organization`);
  await expect(page.getByText("Northwind")).toBeVisible();
  await page.getByRole("button", { name: "Delete organization…" }).click();
  const dialog = page.getByRole("alertdialog", { name: "Delete “Northwind”?" });
  await expect(dialog).toContainText("No projects or sessions to delete.");
  const delBtn = dialog.getByRole("button", { name: "Delete Northwind" });
  await expect(delBtn).toBeDisabled();
  await dialog.getByLabel("Type Northwind to delete it").fill("Northwind");
  await dialog.getByLabel("Current password").fill("wrong-password-12345");
  await delBtn.click();
  await expect(dialog).toContainText("That isn't your current password.");
  await dialog.getByLabel("Current password").fill(ada.password);
  await delBtn.click();
  await expect(page).toHaveURL(`${server.url}/sign-in?reason=deleted_org`);
  await expect(page.getByText("The organization was deleted.")).toBeVisible();
  expect((await page.request.get(`${server.url}/auth/me`)).status()).toBe(401);
});

test("operator deletes a non-operator account and another organization from Settings › Server", async ({ page, server, ada }) => {
  const op = await signInAs(server, ada);
  const made = await op.post<{ id: string }>("/operator/organizations", { name: "Northwind" });
  expect(made.status).toBe(201);
  const link = await invite(op);
  expect(
    (
      await fetch(`${server.url}/invitations/accept`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: server.url },
        body: JSON.stringify({ token: link.token, name: "Bea Example", login: "bea", password: madeUpPassword() }),
      })
    ).status,
  ).toBe(201);

  await signIn(page, server, ada);
  await page.goto(`${server.url}/settings/server`);
  // Operator's own row has no Delete button; non-operator Bea and Northwind do.
  await expect(page.getByRole("button", { name: `Delete ${ada.name} (${ada.login})…` })).toHaveCount(0);
  await page.getByRole("button", { name: "Delete Bea Example (bea)…" }).click();
  const acctDialog = page.getByRole("alertdialog", { name: "Delete Bea Example (bea)?" });
  await expect(acctDialog.getByLabel("Current password")).toHaveCount(0);
  await acctDialog.getByLabel("Type bea to delete it").fill("bea");
  await expectAccessible(page);
  await acctDialog.getByRole("button", { name: "Delete Bea Example (bea)" }).click();
  await expect(acctDialog).toHaveCount(0);
  await expect(page.getByRole("status").filter({ hasText: "Deleted Bea Example (bea)." })).toBeVisible();
  await expect(page.getByRole("button", { name: "Delete Bea Example (bea)…" })).toHaveCount(0);

  await page.getByRole("button", { name: "Delete Northwind…" }).click();
  const orgDialog = page.getByRole("alertdialog", { name: "Delete “Northwind”?" });
  await expect(orgDialog.getByLabel("Current password")).toHaveCount(0);
  await orgDialog.getByLabel("Type Northwind to delete it").fill("Northwind");
  await expectAccessible(page);
  await orgDialog.getByRole("button", { name: "Delete Northwind" }).click();
  await expect(orgDialog).toHaveCount(0);
  await expect(page.getByRole("status").filter({ hasText: "Deleted Northwind." })).toBeVisible();
  await expect(page.getByRole("button", { name: "Delete Northwind…" })).toHaveCount(0);
});

test("unsaved workspace work requires explicit discard_unsaved opt-in before deleting", async ({ page, server, ada }) => {
  let posted: unknown = null;
  await page.route(
    (url) => url.pathname === "/auth/me/deletion",
    (r) => {
      if (r.request().method() === "GET") {
        return r.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({
            person: "p1",
            name: "Ada Lovelace",
            login: "ada",
            organizations: 1,
            private_projects: 1,
            private_sessions: 1,
            shared_sessions: 0,
            personal_machines: 0,
            unsaved: ["“Fix cart” on laptop has unsaved work after its last save."],
            lost: "account",
            code: "c0de12",
          }),
        });
      }
      posted = r.request().postDataJSON() as unknown;
      return r.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ private_projects: 1, private_sessions: 1, shared_sessions_stopped: 0, personal_machines: 0 }),
      });
    },
  );

  await signIn(page, server, ada);
  await page.goto(`${server.url}/settings/account`);
  await page.getByRole("button", { name: "Delete account…" }).click();
  const dialog = page.getByRole("alertdialog", { name: "Delete your account?" });
  await expect(dialog).toContainText("“Fix cart” on laptop has unsaved work after its last save.");
  await dialog.getByLabel("Type ada to delete it").fill("ada");
  await dialog.getByLabel("Current password").fill(ada.password);
  const delBtn = dialog.getByRole("button", { name: "Delete my account" });
  // Still disabled until unsaved work opt-in is toggled.
  await expect(delBtn).toBeDisabled();
  await dialog.getByRole("switch", { name: "Delete that work too" }).click();
  await expect(delBtn).toBeEnabled();
  await expectAccessible(page);
  await delBtn.click();
  await expect.poll(() => posted).toEqual({ code: "c0de12", discard_unsaved: true, password: ada.password });
});
