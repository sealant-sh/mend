import type { Page } from "@playwright/test";

import { invite, personId, signInAs } from "./api.ts";
import { expect, expectAccessible, test } from "./fixtures.ts";
import { madeUpPassword, type Person, type Server } from "./rig.ts";

/** The organization's activity in Settings, on the real server: every change of access in words. */

const signIn = async (page: Page, server: Server, who: Pick<Person, "login" | "password">) => {
  await page.goto(`${server.url}/sign-in`);
  await page.getByLabel("Login").fill(who.login);
  await page.getByLabel("Password", { exact: true }).fill(who.password);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByRole("link", { name: "Home" })).toBeVisible();
};

test("an owner reads each change of access in a sentence, newest first, people with their logins, and a code it has no words for as it is", async ({ page, server, ada, pg }) => {
  const op = await signInAs(server, ada);
  const link = await invite(op, "member");
  const bea = { login: "bea", password: madeUpPassword() };
  expect((await fetch(`${server.url}/invitations/accept`, { method: "POST", headers: { "Content-Type": "application/json", Origin: server.url }, body: JSON.stringify({ token: link.token, name: "Bea Example", ...bea }) })).status).toBe(201);
  const beaId = await personId(op, "bea");
  expect((await op.post(`/org/members/${beaId}/role`, { role: "owner" })).status).toBe(200);
  const project = (await op.post<{ id: string }>("/projects", { name: "checkout", repositories: ["/srv/repos/checkout"] })).body.id;
  expect((await op.post(`/projects/${project}/share`, { shared: true })).status).toBe(200);
  expect((await op.post(`/projects/${project}/network`, { mode: "restricted", hosts: [{ host: "pypi.org" }], revision: 0 })).status).toBe(200);
  expect((await op.post("/keys", { name: "Laptop", days: 30 })).status).toBe(201);
  // A row of a code this console has no words for: a newer server's.
  pg.sql(server.db, `INSERT INTO audit_events (organization_id, actor_id, action, subject, detail) SELECT organization_id, person_id, 'member.teleported', '', '{}'::jsonb FROM memberships WHERE person_id = '${beaId}'`);
  // Then Bea is removed: the row an owner looks for names her, though she is in no list now.
  expect((await op.post(`/org/members/${beaId}/remove`, {})).status).toBe(200);
  await signIn(page, server, ada);
  await page.goto(`${server.url}/settings/activity`);
  const log = page.getByRole("list", { name: "Activity" });
  await expect(log.getByRole("listitem").first()).toContainText("Ada Lovelace (ada) removed Bea Example (bea) from the organization");
  await expect(log.getByRole("listitem").nth(1)).toContainText("Bea Example (bea): member.teleported");
  await expect(log).toContainText("Ada Lovelace (ada) made the access key “Laptop”, for 30 days.");
  await expect(log).toContainText("Ada Lovelace (ada) changed the network policy of the project checkout to Restricted, with 1 host.");
  await expect(log).toContainText("Ada Lovelace (ada) shared the project checkout with the organization.");
  await expect(log).toContainText("Ada Lovelace (ada) made Bea Example (bea) an owner.");
  await expect(log).toContainText("Bea Example (bea) joined by an invitation, as a member.");
  await expect(log).toContainText("Ada Lovelace (ada) made an invitation to join as a member");
  // Newest first: the key after the invitation.
  const texts = await log.getByRole("listitem").allTextContents();
  expect(texts.findIndex((t) => t.includes("access key"))).toBeLessThan(texts.findIndex((t) => t.includes("made an invitation")));
  // No id alone, anywhere.
  expect(texts.join(" ")).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-/);
  await expectAccessible(page);
});

test("a log longer than a page is read newest first, and each older page follows with no gap or repeat", async ({ page, server, ada, pg }) => {
  const op = await signInAs(server, ada);
  const me = await personId(op, "ada");
  // 450 keys made, one after another: k1 the oldest, k450 the newest.
  pg.sql(server.db, `INSERT INTO audit_events (organization_id, actor_id, action, subject, detail) SELECT m.organization_id, m.person_id, 'access_key.created', '', jsonb_build_object('name', 'k' || g, 'days', 30) FROM memberships m, generate_series(1, 450) g WHERE m.person_id = '${me}' ORDER BY g`);
  await signIn(page, server, ada);
  await page.goto(`${server.url}/settings/activity`);
  const items = page.getByRole("list", { name: "Activity" }).getByRole("listitem");
  await expect(items).toHaveCount(200);
  await expect(items.first()).toContainText("the access key “k450”");
  await expect(items.nth(199)).toContainText("the access key “k251”");
  await page.getByRole("button", { name: "Show older" }).click();
  await expect(items).toHaveCount(400);
  await expect(items.nth(200)).toContainText("the access key “k250”");
  await page.getByRole("button", { name: "Show older" }).click();
  await expect(items.nth(449)).toContainText("the access key “k1”");
  // Every key once, in order, newest first.
  const keys = (await items.allTextContents()).map((t) => /“k(\d+)”/.exec(t)?.[1]).filter((k) => k !== undefined).map(Number);
  expect(keys).toEqual(Array.from({ length: 450 }, (_, i) => 450 - i));
});

test("a member is told only the owners read the activity", async ({ page, server, ada }) => {
  const op = await signInAs(server, ada);
  const link = await invite(op, "member");
  const bea = { login: "bea", password: madeUpPassword() };
  expect((await fetch(`${server.url}/invitations/accept`, { method: "POST", headers: { "Content-Type": "application/json", Origin: server.url }, body: JSON.stringify({ token: link.token, name: "Bea Example", ...bea }) })).status).toBe(201);
  await signIn(page, server, bea);
  await page.goto(`${server.url}/settings/activity`);
  await expect(page.getByText("Only the organization's owners read its activity.")).toBeVisible();
  await expect(page.getByRole("list", { name: "Activity" })).toHaveCount(0);
});
