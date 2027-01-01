import type { Page } from "@playwright/test";

import { invite, signInAs } from "./api.ts";
import { expect, expectAccessible, test } from "./fixtures.ts";
import { madeUpPassword, type Person, type Server } from "./rig.ts";

/** People: the organization's members, its invitations, and leaving it, on the real server. */

const signIn = async (page: Page, server: Server, who: Pick<Person, "login" | "password">) => {
  await page.goto(`${server.url}/sign-in`);
  await page.getByLabel("Login").fill(who.login);
  await page.getByLabel("Password", { exact: true }).fill(who.password);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByRole("link", { name: "Home" })).toBeVisible();
};

/** Someone who accepts an invitation of Ada's, as `name` with `login`. */
const joins = async (server: Server, ada: Person, name: string, login: string, role: "member" | "owner" = "member") => {
  const op = await signInAs(server, ada);
  const link = await invite(op, role);
  const password = madeUpPassword();
  const r = await fetch(`${server.url}/invitations/accept`, { method: "POST", headers: { "Content-Type": "application/json", Origin: server.url }, body: JSON.stringify({ token: link.token, name, login, password }) });
  expect(r.status).toBe(201);
  return { login, password };
};

test("an owner invites someone: the link is shown once, says who it's for, copies with one press, and leaving it uncopied asks first", async ({ page, server, ada, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await signIn(page, server, ada);
  await page.goto(`${server.url}/settings/people`);
  await expect(page.getByRole("heading", { name: "People", level: 1 })).toBeAttached();
  await expect(page.getByText("Ada Lovelace (ada), you")).toBeVisible();
  await page.getByRole("button", { name: "Invite someone" }).click();
  const form = page.getByRole("form", { name: "Invite someone" });
  await form.getByLabel("Note (for you)").fill("For Bea");
  await form.getByRole("button", { name: "Make the link" }).click();
  const once = page.getByRole("group", { name: "A link shown once" });
  await expect(once).toContainText("This link brings whoever you give it to into");
  await expect(once).toContainText("It's shown once: copy it now.");
  await expect(page.getByRole("list", { name: "Invitations waiting" })).toContainText("For Bea");
  await expectAccessible(page);
  // Leaving with it uncopied asks first; staying keeps it.
  page.once("dialog", (d) => {
    expect(d.message()).toContain("won't be shown again");
    void d.dismiss();
  });
  await page.getByRole("link", { name: "Account" }).first().click();
  await expect(once).toBeVisible();
  await once.getByRole("button", { name: "Copy link" }).click();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toMatch(/\/join#/);
  // Copied: leaving asks nothing.
  await page.getByRole("link", { name: "Account" }).first().click();
  await expect(page.getByRole("heading", { name: "Account", level: 1 })).toBeAttached();
});

test("a read again that fails keeps a link shown once on the page, and says the last read failed", async ({ page, server, ada }) => {
  await joins(server, ada, "Bea Example", "bea");
  // An invitation made earlier, to revoke.
  expect((await (await signInAs(server, ada)).post("/org/invitations", { role: "member", note: "Earlier" })).status).toBe(201);
  await signIn(page, server, ada);
  await page.goto(`${server.url}/settings/people`);
  await page.getByRole("button", { name: "Invite someone" }).click();
  await page.getByRole("form", { name: "Invite someone" }).getByRole("button", { name: "Make the link" }).click();
  const once = page.getByRole("group", { name: "A link shown once" });
  await expect(once).toBeVisible();
  const link = await once.locator('[data-slot="copy-field-value"]').textContent();
  // From here, reading the organization and its invitations again fails.
  await page.route(
    (url) => url.pathname === "/org" || url.pathname === "/org/invitations",
    (route) => (route.request().method() === "GET" ? route.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ code: "unavailable", message: "try again" }) }) : route.fallback()),
  );
  // A change the server takes, after which the page reads the organization again.
  await page.getByLabel("Role of Bea Example (bea)").selectOption("owner");
  await expect(page.getByRole("status").filter({ hasText: "The organization's people couldn't be read again just now" })).toBeVisible();
  // And the invitations, after a revoke.
  await page.getByRole("list", { name: "Invitations waiting" }).getByRole("button", { name: "Revoke the invitation for Earlier" }).click();
  await expect(page.getByRole("status").filter({ hasText: "The invitations couldn't be read again just now" })).toBeVisible();
  // The link, which can't be shown again, is still there.
  await expect(once.locator('[data-slot="copy-field-value"]')).toHaveText(link ?? "");
});

test("focus comes back to Invite someone when the form is cancelled, and when the link shown is done with", async ({ page, server, ada, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await signIn(page, server, ada);
  await page.goto(`${server.url}/settings/people`);
  const inviteButton = page.getByRole("button", { name: "Invite someone" });
  await inviteButton.click();
  await page.getByRole("form", { name: "Invite someone" }).getByRole("button", { name: "Cancel" }).click();
  await expect(inviteButton).toBeFocused();
  await inviteButton.click();
  await page.getByRole("form", { name: "Invite someone" }).getByRole("button", { name: "Make the link" }).click();
  const once = page.getByRole("group", { name: "A link shown once" });
  await once.getByRole("button", { name: "Copy link" }).click();
  await once.getByRole("button", { name: "Done" }).click();
  await expect(inviteButton).toBeFocused();
});

test("two people with one name are each said with their login, in the list and in the removal's question, and removal says what it does", async ({ page, server, ada, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await joins(server, ada, "Ada Lovelace", "ada2");
  await signIn(page, server, ada);
  await page.goto(`${server.url}/settings/people`);
  await expect(page.getByText("Ada Lovelace (ada2)", { exact: true })).toBeVisible();
  // A reset link is for one person, named with their login.
  await page.getByRole("button", { name: "Reset link for Ada Lovelace (ada2)" }).click();
  await expect(page.getByRole("group", { name: "A link shown once" })).toContainText("This link sets a new password for Ada Lovelace (ada2), for 24 hours");
  const once = page.getByRole("group", { name: "A link shown once" });
  await once.getByRole("button", { name: "Copy link" }).click();
  // A second link replaces the first, which no longer works: it hasn't been copied, so leaving asks.
  const value = once.locator('[data-slot="copy-field-value"]');
  const first = (await value.textContent()) ?? "";
  await page.getByRole("button", { name: "Reset link for Ada Lovelace (ada2)" }).click();
  await expect(value).not.toHaveText(first);
  let asked = false;
  page.once("dialog", (d) => {
    asked = d.message().includes("won't be shown again");
    void d.dismiss();
  });
  await page.getByRole("link", { name: "Account" }).first().click();
  await expect.poll(() => asked).toBe(true);
  await expect(once).toBeVisible();
  await once.getByRole("button", { name: "Copy link" }).click();
  await once.getByRole("button", { name: "Done" }).click();
  await page.getByRole("button", { name: "Remove Ada Lovelace (ada2)…" }).click();
  const dialog = page.getByRole("alertdialog", { name: /^Remove Ada Lovelace \(ada2\) from / });
  await expect(dialog).toContainText("saved and stopped now, never discarded");
  await expect(dialog).toContainText("cut off in an hour");
  await expect(dialog).toContainText("They can be invited again");
  await expectAccessible(page);
  await dialog.getByRole("button", { name: "Remove Ada Lovelace (ada2)" }).click();
  // Their row is gone: focus is on the members, never lost at the top of the page.
  await expect(page.getByRole("region", { name: "Members" })).toBeFocused();
  await expect(page.getByText("Ada Lovelace (ada2)", { exact: true })).toHaveCount(0);
});

test("the last owner who would leave is told to make someone else an owner first, with the way to it", async ({ page, server, ada }) => {
  await joins(server, ada, "Bea Example", "bea");
  await signIn(page, server, ada);
  await page.goto(`${server.url}/settings/people`);
  await page.getByRole("button", { name: "Leave…" }).click();
  await page.getByRole("alertdialog").getByRole("button", { name: /^Leave / }).click();
  const alert = page.getByRole("alert").filter({ hasText: "An organization keeps at least one owner." });
  await expect(alert).toContainText("Make someone else an owner first.");
  await alert.getByRole("button", { name: "Make someone an owner" }).click();
  // Not their own row, which comes first: the first member who isn't them.
  await expect(page.getByLabel("Role of Bea Example (bea)")).toBeFocused();
});

test("the last owner with no one else in it is told to invite someone first, and the button opens the invitation", async ({ page, server, ada }) => {
  await signIn(page, server, ada);
  await page.goto(`${server.url}/settings/people`);
  await page.getByRole("button", { name: "Leave…" }).click();
  await page.getByRole("alertdialog").getByRole("button", { name: /^Leave / }).click();
  const alert = page.getByRole("alert").filter({ hasText: "An organization keeps at least one owner." });
  await expect(alert).toContainText("invite someone, then make them an owner");
  await alert.getByRole("button", { name: "Invite someone" }).click();
  await expect(page.getByRole("form", { name: "Invite someone" }).getByLabel("As")).toBeFocused();
});

test("an owner who makes themselves a member is asked first, since only another owner can undo it", async ({ page, server, ada }) => {
  await joins(server, ada, "Bea Example", "bea", "owner");
  await signIn(page, server, ada);
  await page.goto(`${server.url}/settings/people`);
  const mine = page.getByLabel("Role of Ada Lovelace (ada)");
  await mine.selectOption("member");
  const dialog = page.getByRole("alertdialog", { name: /^Stop being an owner of / });
  await expect(dialog).toContainText("Only another owner can make you one again.");
  await expectAccessible(page);
  await dialog.getByRole("button", { name: "Stay an owner" }).click();
  await expect(mine).toHaveValue("owner");
  await expect(mine).toBeFocused();
  await mine.selectOption("member");
  await dialog.getByRole("button", { name: "Become a member" }).click();
  // The role control is gone with the owners' controls: focus is on the members.
  await expect(page.getByRole("region", { name: "Members" })).toBeFocused();
  // A member now: the owners' controls are gone.
  await expect(page.getByRole("button", { name: "Invite someone" })).toHaveCount(0);
  await expect(page.getByText("Ada Lovelace (ada), you")).toBeVisible();
});

test("an invitation revoked is no longer on offer, and invitations that couldn't be read say so", async ({ page, server, ada }) => {
  await signIn(page, server, ada);
  await page.goto(`${server.url}/settings/people`);
  await page.getByRole("button", { name: "Invite someone" }).click();
  const form = page.getByRole("form", { name: "Invite someone" });
  await form.getByLabel("Note (for you)").fill("For Cy");
  await form.getByRole("button", { name: "Make the link" }).click();
  const once = page.getByRole("group", { name: "A link shown once" });
  await expect(once).toBeVisible();
  await page.getByRole("button", { name: "Revoke the invitation for For Cy" }).click();
  await expect(once).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Invite someone" })).toBeVisible();
  // The list of invitations fails to load: an error with a way to try again, never an empty list.
  let fail = true;
  await page.route("**/org/invitations", (route) => (fail && route.request().method() === "GET" ? route.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ code: "unavailable", message: "try again" }) }) : route.fallback()));
  await page.reload();
  const error = page.getByRole("alert").filter({ hasText: "The invitations didn't load." });
  await expect(error).toBeVisible();
  fail = false;
  await error.getByRole("button", { name: "Try again" }).click();
  await expect(error).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Invite someone" })).toBeVisible();
});

test("a member reads who is in it without the owners' controls, and leaving their only organization says what to do", async ({ page, server, ada }) => {
  const bea = await joins(server, ada, "Bea Example", "bea");
  await signIn(page, server, bea);
  await page.goto(`${server.url}/settings/people`);
  await expect(page.getByText("Ada Lovelace (ada)", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Invite someone" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: /^Remove / })).toHaveCount(0);
  await page.getByRole("button", { name: "Leave…" }).click();
  await page.getByRole("alertdialog").getByRole("button", { name: /^Leave / }).click();
  await expect(page.getByRole("alert")).toContainText("This is your only organization.");
});
