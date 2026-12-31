import type { Page } from "@playwright/test";

import { invite, signInAs } from "./api.ts";
import { expect, expectAccessible, test } from "./fixtures.ts";
import { madeUpPassword, type Person, type Server } from "./rig.ts";

/**
 * A project's network policy on its page, against the real server: read by anyone who sees the
 * project, changed by an owner signed in. The rig runs no machine, so how far a change reached
 * running workspaces is an answer the test serves.
 */

const signIn = async (page: Page, server: Server, who: Pick<Person, "login" | "password">) => {
  await page.goto(`${server.url}/sign-in`);
  await page.getByLabel("Login").fill(who.login);
  await page.getByLabel("Password", { exact: true }).fill(who.password);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByRole("link", { name: "Home" })).toBeVisible();
};

/** The server's answers to reads of `paths` fail while `fail.on`, as a blip would. */
const failReads = async (page: Page, paths: ReadonlyArray<string>, fail: { on: boolean }) =>
  page.route(
    (url) => paths.includes(url.pathname),
    (route) => (fail.on && route.request().method() === "GET" ? route.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ code: "unavailable", message: "try again" }) }) : route.fallback()),
  );

const project = async (server: Server, ada: Person) => {
  const op = await signInAs(server, ada);
  const id = (await op.post<{ id: string }>("/projects", { name: "checkout", repositories: ["/srv/repos/checkout"] })).body.id;
  return { op, id };
};

test("an owner makes a project Restricted to the hosts it needs: each said with its ports and paths, and where it's in effect", async ({ page, server, ada }) => {
  const { id } = await project(server, ada);
  await signIn(page, server, ada);
  await page.goto(`${server.url}/p/${id}`);
  const network = page.getByRole("region", { name: "Network" });
  await expect(network).toContainText("Standard");
  await expect(network).toContainText("The public internet, never a private, metadata or host address.");
  await expect(network).toContainText("Never: it's the Standard every project starts with.");
  await expect(network).toContainText("No workspace of it runs now.");
  await network.getByRole("button", { name: "Change…" }).click();
  const form = page.getByRole("form", { name: "Change the network policy" });
  // The form takes the button's place: focus goes to the mode chosen.
  await expect(form.getByRole("radio", { name: /^Standard:/ })).toBeFocused();
  await form.getByRole("radio", { name: /^Restricted:/ }).click();
  await form.getByLabel("Host", { exact: true }).fill("pypi.org");
  await form.getByRole("button", { name: "Add a host" }).click();
  // The row added takes focus.
  const second = form.getByRole("group", { name: "Host 2" });
  await expect(second.getByLabel("Host", { exact: true })).toBeFocused();
  await page.keyboard.type("files.example");
  await form.getByRole("group", { name: "files.example" }).getByLabel("Ports").fill("443, 8443");
  await form.getByRole("group", { name: "files.example" }).getByLabel("Only these paths").fill("/dist/");
  await expectAccessible(page);
  await form.getByRole("button", { name: "Save the policy" }).click();
  await expect(form).toHaveCount(0);
  await expect(network).toContainText("Restricted");
  const hosts = network.getByRole("list", { name: "Hosts it reaches" });
  await expect(hosts).toContainText("pypi.org · port 443");
  await expect(hosts).toContainText("files.example · ports 443, 8443, only /dist/");
  // Who changed it, by name and login.
  await expect(network).toContainText(", by Ada Lovelace (ada)");
  // Focus goes back to the button that opened the form.
  await expect(network.getByRole("button", { name: "Change…" })).toBeFocused();
  // Standard drops the list for good, and the form says so before it is saved.
  await network.getByRole("button", { name: "Change…" }).click();
  await expect(form.getByText("aren't kept")).toHaveCount(0);
  await form.getByRole("radio", { name: /^Standard:/ }).click();
  await expect(form).toContainText("Its 2 hosts aren't kept: Restricted would start from an empty list.");
  await form.getByRole("button", { name: "Cancel" }).click();
});

test("a read again that fails while an owner is changing it keeps what they typed, and says the last read failed", async ({ page, server, ada }) => {
  const { id } = await project(server, ada);
  // The page's own clock, so its next read comes when the test says.
  await page.clock.install();
  await signIn(page, server, ada);
  await page.goto(`${server.url}/p/${id}`);
  const network = page.getByRole("region", { name: "Network" });
  await network.getByRole("button", { name: "Change…" }).click();
  const form = page.getByRole("form", { name: "Change the network policy" });
  await form.getByRole("radio", { name: /^Restricted:/ }).click();
  await form.getByLabel("Host", { exact: true }).fill("pypi.org");
  // Its next read, 30 seconds on, fails.
  const fail = { on: true };
  await failReads(page, [`/projects/${id}/network`, "/projects"], fail);
  await page.clock.fastForward("00:31");
  await expect(network.getByRole("status").filter({ hasText: "Its network policy couldn't be read again just now: what shows is from the last read." })).toBeVisible();
  await expect(form.getByLabel("Host", { exact: true })).toHaveValue("pypi.org");
  await expect(form.getByRole("radio", { name: /^Restricted:/ })).toBeChecked();
  // The project's own read fails too, after a change the server takes: the page and the form stay.
  await page.getByRole("switch", { name: "Shared with everyone in the organization" }).click();
  await expect(page.getByRole("status").filter({ hasText: "The project couldn't be read again just now" })).toBeVisible();
  await expect(form.getByLabel("Host", { exact: true })).toHaveValue("pypi.org");
  fail.on = false;
  await form.getByRole("button", { name: "Save the policy" }).click();
  await expect(network.getByRole("list", { name: "Hosts it reaches" })).toContainText("pypi.org");
});

test("a row that can't be read is said at its field before anything is sent, and the server's refusal in its words", async ({ page, server, ada }) => {
  const { id, op } = await project(server, ada);
  await signIn(page, server, ada);
  await page.goto(`${server.url}/p/${id}`);
  const network = page.getByRole("region", { name: "Network" });
  await network.getByRole("button", { name: "Change…" }).click();
  const form = page.getByRole("form", { name: "Change the network policy" });
  await form.getByRole("radio", { name: /^Restricted:/ }).click();
  await form.getByLabel("Host", { exact: true }).fill("pypi.org");
  await form.getByLabel("Ports").fill("https");
  await form.getByRole("button", { name: "Save the policy" }).click();
  await expect(form.getByLabel("Ports")).toBeFocused();
  await expect(form.getByLabel("Ports")).toHaveAccessibleDescription("https isn't a port: ports are numbers from 1 to 65535, with commas between.");
  // Nothing was sent: the policy is still Standard at revision 0.
  expect((await op.get<{ revision: number }>(`/projects/${id}/network`)).body.revision).toBe(0);
  await form.getByLabel("Ports").fill("");
  await form.getByLabel("Host", { exact: true }).fill("*.pypi.org");
  await form.getByRole("button", { name: "Save the policy" }).click();
  const alert = form.getByRole("alert").filter({ hasText: "The policy wasn't saved." });
  // The proxy's own rule, in the server's words.
  await expect(alert).toContainText("Wildcards are not hosts; name each host.");
  expect((await op.get<{ revision: number }>(`/projects/${id}/network`)).body.revision).toBe(0);
});

test("a change made by someone else first is never overwritten: nothing is saved, and the form is read again from it", async ({ page, server, ada }) => {
  const { id, op } = await project(server, ada);
  await signIn(page, server, ada);
  await page.goto(`${server.url}/p/${id}`);
  const network = page.getByRole("region", { name: "Network" });
  await network.getByRole("button", { name: "Change…" }).click();
  const form = page.getByRole("form", { name: "Change the network policy" });
  await form.getByRole("radio", { name: /^Restricted:/ }).click();
  await form.getByLabel("Host", { exact: true }).fill("pypi.org");
  // Another owner's change, while this one is open.
  expect((await op.post(`/projects/${id}/network`, { mode: "restricted", hosts: [{ host: "registry.npmjs.org" }], revision: 0 })).status).toBe(200);
  await form.getByRole("button", { name: "Save the policy" }).click();
  const alert = form.getByRole("alert").filter({ hasText: "Someone changed the policy while you were changing it." });
  await expect(alert).toContainText("Nothing of yours was saved.");
  await expect(form.getByRole("button", { name: "Save the policy" })).toBeDisabled();
  // Reading it again fails: the cached policy is never handed back as the one to decide from.
  const fail = { on: true };
  await failReads(page, [`/projects/${id}/network`], fail);
  await alert.getByRole("button", { name: "Read it again" }).click();
  const unread = form.getByRole("alert").filter({ hasText: "The policy couldn't be read again." });
  await expect(unread).toContainText("Nothing of yours was saved");
  await expect(form.getByLabel("Host", { exact: true })).toHaveValue("pypi.org");
  await expect(form.getByRole("button", { name: "Save the policy" })).toBeDisabled();
  fail.on = false;
  await unread.getByRole("button", { name: "Read it again" }).click();
  // The form holds the policy as it is now; the person decides again.
  await expect(form.getByLabel("Host", { exact: true })).toHaveValue("registry.npmjs.org");
  await form.getByRole("button", { name: "Add a host" }).click();
  await page.keyboard.type("pypi.org");
  await form.getByRole("button", { name: "Save the policy" }).click();
  await expect(form).toHaveCount(0);
  const hosts = network.getByRole("list", { name: "Hosts it reaches" });
  await expect(hosts).toContainText("registry.npmjs.org");
  await expect(hosts).toContainText("pypi.org");
  expect((await op.get<{ revision: number }>(`/projects/${id}/network`)).body.revision).toBe(2);
});

test("a member reads the policy and where it's in effect, without the owners' change, and the page reads again until each workspace is on it", async ({ page, server, ada }) => {
  const { op, id } = await project(server, ada);
  expect((await op.post(`/projects/${id}/share`, { shared: true })).status).toBe(200);
  const sid = (await op.post<{ id: string }>("/sessions", { project_id: id, title: "Fix the cart total" })).body.id;
  const link = await invite(op);
  const bea = { login: "bea", password: madeUpPassword() };
  expect((await fetch(`${server.url}/invitations/accept`, { method: "POST", headers: { "Content-Type": "application/json", Origin: server.url }, body: JSON.stringify({ token: link.token, name: "Bea Example", ...bea }) })).status).toBe(201);
  // Two workspaces running, one not on it yet; then both.
  let caught = false;
  await page.route(
    (url) => url.pathname === `/projects/${id}/network`,
    async (route) => {
      const real = await route.fetch();
      const body = (await real.json()) as Record<string, unknown>;
      await route.fulfill({
        response: real,
        json: caught ? { ...body, workspaces: 2, current: 2, behind: [] } : { ...body, workspaces: 2, current: 1, asleep: 1, behind: [{ session: sid, machine: "mac-mini", why: "on mac-mini, which has not said it is on it yet" }] },
      });
    },
  );
  await signIn(page, server, bea);
  await page.goto(`${server.url}/p/${id}`);
  const network = page.getByRole("region", { name: "Network" });
  await expect(network).toContainText("On it now: 1 of 2 running workspaces.");
  await expect(network).toContainText("1 session asleep: it starts on it.");
  const behind = network.getByRole("list", { name: "Not on it yet" });
  await expect(behind.getByRole("link", { name: "Fix the cart total" })).toHaveAttribute("href", `/s/${sid}`);
  await expect(behind).toContainText("On mac-mini, which has not said it is on it yet.");
  await expect(network).toContainText("Only an owner of the organization can change it.");
  await expect(network.getByRole("button", { name: "Change…" })).toHaveCount(0);
  await expectAccessible(page);
  // The machine says it is on it: the page shows so without a reload.
  caught = true;
  await expect(network).toContainText("On it now: 2 of 2 running workspaces.");
  await expect(behind).toHaveCount(0);
});
