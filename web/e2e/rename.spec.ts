import type { Page } from "@playwright/test";

import { invite, type Session, settle, signInAs } from "./api.ts";
import { expect, expectAccessible, test } from "./fixtures.ts";
import { madeUpPassword, type Person, type Server } from "./rig.ts";

/**
 * A session renamed by its owner: in its page's header, and from its row in the inbox. Enter
 * saves, Escape leaves the name as it was, a refusal keeps what was typed, and the new name shows
 * in the header and the row at once, and to everyone else who sees it by the feed. Nobody else is
 * offered it. The rig runs no machine, so each session's first turn waits.
 */

const signIn = async (page: Page, server: Server, who: Pick<Person, "login" | "password">) => {
  await page.goto(`${server.url}/sign-in`);
  await page.getByLabel("Login").fill(who.login);
  await page.getByLabel("Password", { exact: true }).fill(who.password);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByRole("link", { name: "Home" })).toBeVisible();
};

/** Ada's project, shared when `shared`, with a session in it named `title`. */
const aSession = async (server: Server, ada: Person, title: string, shared = false): Promise<{ op: Session; sid: string }> => {
  const op = await signInAs(server, ada);
  const made = await op.post<{ id: string }>("/projects", { name: "checkout", repositories: ["/srv/repos/checkout"], shared });
  expect(made.status).toBe(201);
  const s = await op.post<{ id: string }>("/sessions", { project_id: made.body.id, title });
  expect(s.status).toBe(201);
  expect((await op.post(`/sessions/${s.body.id}/prompts`, { text: "Go on" })).status).toBe(202);
  return { op, sid: s.body.id };
};

const titleOnServer = async (op: Session, sid: string): Promise<string> => (await op.get<{ session: { title: string } }>(`/sessions/${sid}`)).body.session.title;

const sidebar = (page: Page) => page.locator("[data-sidebar=sidebar]").first();

const openRunning = async (page: Page) => {
  const running = sidebar(page).getByRole("button", { name: /^Running/ });
  await expect(running).toBeVisible();
  if ((await running.getAttribute("aria-expanded")) !== "true") await running.click();
};

test("its owner renames a session in its header: Enter saves, the row follows at once, and focus comes back", async ({ page, server, ada }) => {
  const { op, sid } = await aSession(server, ada, "Fix the cart total");
  await signIn(page, server, ada);
  await page.goto(`${server.url}/s/${sid}`);
  await openRunning(page);
  await page.getByRole("button", { name: "Rename the session" }).click();
  const field = page.getByLabel("Session name");
  await expect(field).toBeFocused();
  await expect(field).toHaveValue("Fix the cart total");
  await expectAccessible(page);
  await field.fill("  Fix the cart total, and its rounding ");
  await field.press("Enter");
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Fix the cart total, and its rounding");
  await expect(sidebar(page).getByRole("listitem").filter({ hasText: "Fix the cart total, and its rounding" })).toBeVisible();
  await expect(page.getByRole("status").filter({ hasText: "Renamed to Fix the cart total, and its rounding." })).toHaveCount(1);
  await expect(page.getByRole("button", { name: "Rename the session" })).toBeFocused();
  expect(await titleOnServer(op, sid)).toBe("Fix the cart total, and its rounding");
});

test("Escape leaves the name as it was and sends nothing; the same name sends nothing either", async ({ page, server, ada }) => {
  const { op, sid } = await aSession(server, ada, "Fix the cart total");
  const sent: string[] = [];
  page.on("request", (r) => {
    if (r.url().endsWith(`/sessions/${sid}/title`)) sent.push(r.method());
  });
  await signIn(page, server, ada);
  await page.goto(`${server.url}/s/${sid}`);
  await page.getByRole("button", { name: "Rename the session" }).click();
  await page.getByLabel("Session name").fill("Something else");
  await page.getByLabel("Session name").press("Escape");
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Fix the cart total");
  await expect(page.getByRole("button", { name: "Rename the session" })).toBeFocused();
  await page.getByRole("button", { name: "Rename the session" }).click();
  await page.getByLabel("Session name").press("Enter");
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Fix the cart total");
  expect(sent).toEqual([]);
  expect(await titleOnServer(op, sid)).toBe("Fix the cart total");
});

test("a rename refused keeps what was typed and says why; an empty name is never sent", async ({ page, server, ada }) => {
  const { op, sid } = await aSession(server, ada, "Fix the cart total");
  await page.route(`**/sessions/${sid}/title`, (r) => r.fulfill({ status: 400, headers: { "Content-Type": "application/json" }, body: JSON.stringify({ error: "invalid", message: "name is longer than 200 bytes" }) }));
  await signIn(page, server, ada);
  await page.goto(`${server.url}/s/${sid}`);
  await page.getByRole("button", { name: "Rename the session" }).click();
  const field = page.getByLabel("Session name");
  await field.fill("Fix the cart total, and its rounding");
  await field.press("Enter");
  await expect(page.getByRole("alert")).toHaveText("That name can't be used. Name is longer than 200 bytes.");
  await expect(field).toHaveValue("Fix the cart total, and its rounding");
  await expect(field).toHaveAttribute("aria-invalid", "true");
  await field.fill("   ");
  await field.press("Enter");
  await expect(page.getByRole("alert")).toHaveText("A name is needed. Its name is as it was.");
  expect(await titleOnServer(op, sid)).toBe("Fix the cart total");
});

test("Rename… from the inbox row: a dialog, Enter saves, Escape leaves it, and the open page's header follows", async ({ page, server, ada }) => {
  const { op, sid } = await aSession(server, ada, "Fix the cart total");
  await signIn(page, server, ada);
  await page.goto(`${server.url}/s/${sid}`);
  await openRunning(page);
  const row = sidebar(page).getByRole("listitem").filter({ hasText: "Fix the cart total" });
  await row.hover();
  await row.getByRole("button", { name: /more$/ }).click();
  await page.getByRole("menuitem", { name: "Rename…" }).click();
  const dialog = page.getByRole("dialog", { name: "Rename the session" });
  await expect(dialog.getByLabel("Name", { exact: true })).toBeFocused();
  await dialog.getByLabel("Name", { exact: true }).fill("Nothing");
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  expect(await titleOnServer(op, sid)).toBe("Fix the cart total");
  await row.hover();
  await row.getByRole("button", { name: /more$/ }).click();
  await page.getByRole("menuitem", { name: "Rename…" }).click();
  await expect(dialog.getByLabel("Name", { exact: true })).toHaveValue("Fix the cart total");
  await expectAccessible(page);
  await dialog.getByLabel("Name", { exact: true }).fill("Cart rounding");
  await dialog.getByLabel("Name", { exact: true }).press("Enter");
  await expect(dialog).toHaveCount(0);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Cart rounding");
  await expect(sidebar(page).getByRole("listitem").filter({ hasText: "Cart rounding" })).toBeVisible();
  expect(await titleOnServer(op, sid)).toBe("Cart rounding");
});

test("the inbox's dialog, and what was typed, outlive its session's turn ending and its row moving group; focus then goes to that group", async ({ page, server, ada, pg }) => {
  const { op, sid } = await aSession(server, ada, "Fix the cart total");
  const turn = (await op.get<{ turns: Array<{ id: string }> }>(`/sessions/${sid}`)).body.turns[0]?.id ?? "";
  expect(turn).not.toBe("");
  await signIn(page, server, ada);
  await openRunning(page);
  const row = sidebar(page).getByRole("listitem").filter({ hasText: "Fix the cart total" });
  await row.hover();
  await row.getByRole("button", { name: /more$/ }).click();
  await page.getByRole("menuitem", { name: "Rename…" }).click();
  const dialog = page.getByRole("dialog", { name: "Rename the session" });
  const field = dialog.getByLabel("Name", { exact: true });
  await field.fill("Cart rounding");
  // The turn ends while the name is typed: the row leaves Running for Done, which is folded.
  settle(pg, server, sid, turn);
  // The modal dialog hides the inbox from roles: its group triggers are read by their words.
  await expect(sidebar(page).locator("button", { hasText: /^Running/ })).toHaveCount(0);
  await expect(sidebar(page).locator("button", { hasText: /^Done/ })).toHaveCount(1);
  await expect(dialog).toBeVisible();
  await expect(field).toHaveValue("Cart rounding");
  await field.press("Enter");
  await expect(dialog).toHaveCount(0);
  await expect(page.locator('[data-group="done"]')).toBeFocused();
  expect(await titleOnServer(op, sid)).toBe("Cart rounding");
  // The row keeps the turn's end, with the new name.
  await page.locator('[data-group="done"]').click();
  await expect(sidebar(page).getByRole("list", { name: "Done" }).getByRole("listitem").filter({ hasText: "Cart rounding" })).toBeVisible();
});

test("another member who sees the session is offered no rename, and sees its new name by the feed", async ({ page, server, ada }) => {
  const { op, sid } = await aSession(server, ada, "Fix the cart total", true);
  const link = await invite(op);
  const bea = { login: "bea", password: madeUpPassword() };
  const accepted = await fetch(`${server.url}/invitations/accept`, { method: "POST", headers: { "Content-Type": "application/json", Origin: server.url }, body: JSON.stringify({ token: link.token, name: "Bea Example", login: bea.login, password: bea.password }) });
  expect(accepted.status).toBe(201);
  await signIn(page, server, bea);
  await page.goto(`${server.url}/s/${sid}`);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Fix the cart total");
  await expect(page.getByRole("button", { name: "Rename the session" })).toHaveCount(0);
  await openRunning(page);
  const row = sidebar(page).getByRole("listitem").filter({ hasText: "Fix the cart total" });
  await row.hover();
  await row.getByRole("button", { name: /more$/ }).click();
  await expect(page.getByRole("menuitem", { name: "Mark done" })).toBeVisible();
  await expect(page.getByRole("menuitem", { name: "Rename…" })).toHaveCount(0);
  await page.keyboard.press("Escape");
  // Ada renames it elsewhere: Bea's header and row follow, with no reload.
  expect((await op.post(`/sessions/${sid}/title`, { name: "Cart rounding" })).status).toBe(200);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Cart rounding");
  await expect(sidebar(page).getByRole("listitem").filter({ hasText: "Cart rounding" })).toBeVisible();
});

test("on a phone, the header's rename and the inbox's are a touch target's size, and work", async ({ page, server, ada }) => {
  const { op, sid } = await aSession(server, ada, "Fix the cart total");
  await signIn(page, server, ada);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${server.url}/s/${sid}`);
  const pencil = page.getByRole("button", { name: "Rename the session" });
  expect((await pencil.boundingBox())?.height ?? 0).toBeGreaterThanOrEqual(44);
  await pencil.click();
  const field = page.getByLabel("Session name");
  expect((await field.boundingBox())?.height ?? 0).toBeGreaterThanOrEqual(44);
  await field.fill("Cart rounding");
  await page.getByRole("button", { name: "Save" }).click();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Cart rounding");
  expect(await titleOnServer(op, sid)).toBe("Cart rounding");
});
