import type { Page } from "@playwright/test";

import { invite, signInAs } from "./api.ts";
import { expect, expectAccessible, test } from "./fixtures.ts";
import { madeUpPassword, type Person, type Server } from "./rig.ts";

/**
 * An install's first minutes: the organization named as its first owner's team and renamed by an
 * owner, and the first sign-in, from the link `mend server start` prints to a signed-in home.
 */

const signIn = async (page: Page, server: Server, who: Pick<Person, "login" | "password">) => {
  await page.goto(`${server.url}/sign-in`);
  await page.getByLabel("Login").fill(who.login);
  await page.getByLabel("Password", { exact: true }).fill(who.password);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByRole("link", { name: "Home" })).toBeVisible();
};

test("the first organization is its owner's team, an owner renames it in Settings, audited, and a member reads the new name", async ({ page, server, ada, browser }) => {
  const op = await signInAs(server, ada);
  const link = await invite(op);
  const bea = { login: "bea", password: madeUpPassword() };
  expect((await fetch(`${server.url}/invitations/accept`, { method: "POST", headers: { "Content-Type": "application/json", Origin: server.url }, body: JSON.stringify({ token: link.token, name: "Bea Example", login: bea.login, password: bea.password }) })).status).toBe(201);
  await signIn(page, server, ada);
  await page.goto(`${server.url}/settings/organization`);
  await expect(page.getByText("Ada Lovelace's team", { exact: true })).toBeVisible();
  await expectAccessible(page);
  await page.getByRole("button", { name: "Rename…" }).click();
  const field = page.getByRole("textbox", { name: "Name" });
  await expect(field).toBeFocused();
  await field.fill("  ");
  await page.getByRole("button", { name: "Save the name" }).click();
  await expect(page.getByText("A name is needed.")).toBeVisible();
  await field.fill("Analytical Engines");
  await page.getByRole("button", { name: "Save the name" }).click();
  await expect(page.getByRole("status").filter({ hasText: "Renamed to Analytical Engines." })).toBeVisible();
  await expect(page.getByRole("button", { name: "Rename…" })).toBeFocused();
  await expectAccessible(page);
  // The activity log keeps both names.
  await page.goto(`${server.url}/settings/activity`);
  await expect(page.getByText("renamed the organization from Ada Lovelace's team to Analytical Engines.")).toBeVisible();
  // A member reads it, and is offered no rename.
  const other = await browser.newPage();
  await signIn(other, server, bea);
  await other.goto(`${server.url}/settings/organization`);
  await expect(other.getByText("Analytical Engines", { exact: true })).toBeVisible();
  await expect(other.getByRole("button", { name: "Rename…" })).toHaveCount(0);
  await expect(other.getByText("Only an owner of the organization can rename it.")).toBeVisible();
  // The server refuses a member's rename as a missing route, and an empty name for anyone.
  const asBea = await signInAs(server, bea);
  expect((await asBea.post("/org/name", { name: "Mine now" })).status).toBe(404);
  expect((await op.post("/org/name", { name: "" })).status).toBe(400);
  await other.close();
});

test("the sign-in page says where a first sign-in link comes from only while nobody has a password", async ({ page, server, ada }) => {
  // Ada has a password (the rig sets it).
  expect(ada.login).toBe("ada");
  await page.goto(`${server.url}/sign-in`);
  await expect(page.getByText("No account? Ask an owner of your organization for an invitation.")).toBeVisible();
  await expect(page.getByText(/First time here\?/)).toHaveCount(0);
  // The server says ready. A server that waits says so, and the page says where the link comes from.
  const asked = await fetch(`${server.url}/auth/first-run`);
  expect(await asked.json()).toEqual({ result: "ready" });
  await page.route("**/auth/first-run", (r) => r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ result: "waiting" }) }));
  await page.reload();
  // It names the command that prints a link on a server already running: status, not start.
  await expect(page.getByText("First time here? Run mend server status on the machine Mend runs on: it prints your sign-in link.")).toBeVisible();
  await expect(page.getByText("mend server status", { exact: true })).toBeVisible();
  await expectAccessible(page);
});

test("a first sign-in link asks for a password for the login it names, and signs in with it", async ({ page, server, ada }) => {
  // The link's own check is the server's (store tests); here, the page around it.
  const used: string[] = [];
  await page.route("**/auth/reset", (r) => {
    used.push(r.request().postData() ?? "");
    return r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ result: "set" }) });
  });
  await page.goto(`${server.url}/reset?first=${ada.login}#${"ab".repeat(32)}`);
  await expect(page.getByRole("heading", { name: "Choose your password" })).toBeVisible();
  await expect(page.getByText(`You sign in to Mend as ${ada.login}.`, { exact: false })).toBeVisible();
  await expectAccessible(page);
  await page.getByLabel("Password", { exact: true }).fill(ada.password);
  await page.getByLabel("Confirm password").fill(ada.password);
  await page.getByRole("button", { name: "Set password" }).click();
  await expect(page.getByRole("link", { name: "Home" })).toBeVisible();
  expect(used).toHaveLength(1);
  expect(JSON.parse(used[0] ?? "{}")).toMatchObject({ token: "ab".repeat(32) });
});

test("a first sign-in link that was spent says how to get another", async ({ page, server }) => {
  await page.route("**/auth/reset", (r) => r.fulfill({ status: 404, contentType: "application/json", body: JSON.stringify({ error: "not_found", message: "no such link" }) }));
  await page.goto(`${server.url}/reset?first=ada#${"cd".repeat(32)}`);
  await page.getByLabel("Password", { exact: true }).fill("a long enough password");
  await page.getByLabel("Confirm password").fill("a long enough password");
  await page.getByRole("button", { name: "Set password" }).click();
  await expect(page.getByText("This sign-in link can't be used.")).toBeVisible();
  await expect(page.getByText(/mend server status/)).toBeVisible();
  await expectAccessible(page);
});

test("a first sign-in link a newer one replaced says so, and where the newer one comes from", async ({ page, server }) => {
  await page.route("**/auth/reset", (r) => r.fulfill({ status: 410, contentType: "application/json", body: JSON.stringify({ error: "replaced", message: "a newer link replaced this one" }) }));
  await page.goto(`${server.url}/reset?first=ada#${"ef".repeat(32)}`);
  await page.getByLabel("Password", { exact: true }).fill("a long enough password");
  await page.getByLabel("Confirm password").fill("a long enough password");
  await page.getByRole("button", { name: "Set password" }).click();
  await expect(page.getByText("This link was replaced by a newer one.")).toBeVisible();
  await expect(page.getByText("mend server status", { exact: true })).toBeVisible();
  await expectAccessible(page);
});

test("opening a first sign-in link spends nothing: only setting the password does", async ({ page, server }) => {
  const asked: string[] = [];
  page.on("request", (q) => {
    if (new URL(q.url()).pathname.startsWith("/auth/")) asked.push(`${q.method()} ${new URL(q.url()).pathname}`);
  });
  await page.goto(`${server.url}/reset?first=ada#${"ab".repeat(32)}`);
  await expect(page.getByRole("heading", { name: "Choose your password" })).toBeVisible();
  await page.reload();
  await expect(page.getByRole("heading", { name: "Choose your password" })).toBeVisible();
  expect(asked.filter((a) => a.includes("/auth/reset"))).toEqual([]);
});
