import type { Page } from "@playwright/test";

import { invite, signInAs } from "./api.ts";
import { expect, expectAccessible, test } from "./fixtures.ts";
import { madeUpPassword, type Person, type Server } from "./rig.ts";

/**
 * A project renamed, a repository given a new address, and a project deleted, from its page,
 * against the real server. Its checks of a new address's history reach a forge the rig does not
 * run, so those answers are served by the test; the deletion's cases a rig with no machine can't
 * make (a turn running, work not saved, forty sessions) too.
 */

const signIn = async (page: Page, server: Server, who: Pick<Person, "login" | "password">) => {
  await page.goto(`${server.url}/sign-in`);
  await page.getByLabel("Login").fill(who.login);
  await page.getByLabel("Password", { exact: true }).fill(who.password);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByRole("link", { name: "Home" })).toBeVisible();
};

const project = async (server: Server, ada: Person, name = "checkout") => {
  const op = await signInAs(server, ada);
  const id = (await op.post<{ id: string }>("/projects", { name, repositories: ["https://github.com/acme/checkout.git"] })).body.id;
  return { op, id };
};

test("a project's creator renames it, and focus comes back to Rename", async ({ page, server, ada }) => {
  const { id } = await project(server, ada);
  await signIn(page, server, ada);
  await page.goto(`${server.url}/p/${id}`);
  await page.getByRole("button", { name: "Rename…" }).click();
  const form = page.getByRole("form", { name: "Rename the project" });
  await expect(form.getByLabel("Name", { exact: true })).toBeFocused();
  await form.getByLabel("Name", { exact: true }).fill("storefront");
  await expectAccessible(page);
  await form.getByRole("button", { name: "Save the name" }).click();
  await expect(page.getByRole("heading", { name: "storefront", level: 1 })).toBeVisible();
  await expect(page.getByRole("status").filter({ hasText: "Renamed to storefront." })).toBeVisible();
  await expect(page.getByRole("button", { name: "Rename…" })).toBeFocused();
});

test("a new address the server can't read says so in its words, with the way to connect a Git login; one it takes shows the new address and lists the rules that open the old", async ({ page, server, ada }) => {
  const { id } = await project(server, ada);
  let answer: "refuse" | "take" = "refuse";
  // The rig reaches no forge to check a history with: once the change is answered, the projects are
  // read as the server would read them after it, with the new address.
  let moved = false;
  await page.route(
    (url) => url.pathname === "/projects",
    async (r) => {
      if (r.request().method() !== "GET" || !moved) return r.fallback();
      const real = await r.fetch();
      const body = (await real.json()) as { projects: Array<{ id: string; repositories: string[] }> };
      for (const p of body.projects) if (p.id === id) p.repositories = ["https://git.acme.test/acme/checkout.git"];
      return r.fulfill({ response: real, json: body });
    },
  );
  await page.route(
    (url) => url.pathname === `/projects/${id}/address`,
    (r) =>
      answer === "refuse"
        ? r.fulfill({ status: 409, contentType: "application/json", body: JSON.stringify({ error: "not_readable", message: "https://git.acme.test/acme/checkout.git cannot be read with your Git login for its host, or with none if you have none: connect one that reads it, or check the address. Nothing was changed" }) })
        : ((moved = true), r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ result: "changed", rules: [{ host: "github.com", paths: ["/acme/checkout.git"] }], commands: ["mend project network id:00000000 remove github.com"] }) })),
  );
  await signIn(page, server, ada);
  await page.goto(`${server.url}/p/${id}`);
  await page.getByRole("button", { name: "Change address of https://github.com/acme/checkout.git…" }).click();
  const form = page.getByRole("form", { name: "A new address for https://github.com/acme/checkout.git" });
  await expect(form.getByLabel("New address")).toBeFocused();
  await form.getByLabel("New address").fill("https://git.acme.test/acme/checkout.git");
  await form.getByRole("button", { name: "Change the address" }).click();
  await expect(form.getByRole("alert")).toContainText("Mend can't read https://git.acme.test/acme/checkout.git with your Git login for that host, or without one.");
  await expect(form.getByRole("link", { name: "Connect a Git login in Settings" })).toHaveAttribute("href", "/settings/logins");
  await expectAccessible(page);
  answer = "take";
  await form.getByRole("button", { name: "Change the address" }).click();
  const said = page.getByRole("status").filter({ hasText: "Its address is changed." });
  await expect(said).toBeFocused();
  // The row shows the new address, and its answer stays with it.
  await expect(page.getByRole("button", { name: "Change address of https://git.acme.test/acme/checkout.git…" })).toBeVisible();
  await expect(said).toBeVisible();
  await expect(page.getByRole("list", { name: "Rules that open the repository" })).toContainText("github.com");
  // The rules are removed where the policy is changed, never by a command pasted in a terminal.
  await expect(said).not.toContainText("mend project network");
  await said.getByRole("button", { name: "Remove them under Network…" }).click();
  await expect(page.getByRole("form", { name: "Change the network policy" })).toBeVisible();
});

test("a project is deleted once its name is typed, and the person lands on Projects, told so, with the project gone", async ({ page, server, ada }) => {
  const { op, id } = await project(server, ada);
  expect((await op.post<{ id: string }>("/sessions", { project_id: id, title: "Fix the cart total" })).status).toBe(201);
  await signIn(page, server, ada);
  await page.goto(`${server.url}/p/${id}`);
  const section = page.getByRole("region", { name: "Delete this project" });
  await expect(section).toContainText("The repository itself isn't touched: branches and pull requests already pushed stay.");
  await section.getByRole("button", { name: "Delete project…" }).click();
  const dialog = page.getByRole("alertdialog");
  await expect(dialog).toContainText("It goes with its variables and secrets, and its 1 session");
  await expect(dialog.getByRole("list", { name: "Sessions that go with it" })).toContainText("Fix the cart total");
  const remove = dialog.getByRole("button", { name: "Delete checkout and 1 session" });
  await expect(remove).toBeDisabled();
  await dialog.getByLabel("Type checkout to delete it").fill("checkou");
  await expect(remove).toBeDisabled();
  await dialog.getByLabel("Type checkout to delete it").fill("checkout");
  await expectAccessible(page);
  await remove.click();
  await expect(page).toHaveURL(`${server.url}/p`);
  const said = page.getByRole("status").filter({ hasText: "Deleted checkout and its 1 session." });
  await expect(said).toBeFocused();
  await expect(page.getByRole("link", { name: "checkout" })).toHaveCount(0);
  // Said once: a reload doesn't say it again.
  await page.reload();
  await expect(page.getByRole("heading", { name: "Projects", level: 1 })).toBeVisible();
  await expect(page.getByText("Deleted checkout")).toHaveCount(0);
  expect((await op.get<{ projects: ReadonlyArray<{ id: string }> }>("/projects")).body.projects.some((p) => p.id === id)).toBe(false);
});

const preview = (id: string, over: Record<string, unknown>) => ({ sessions: 1, others: [], unsaved: [], lost: "the project and 1 session", code: "c0de", name: "checkout", each: [{ session: "s1", label: "“Fix the cart total” (0b1e2f3a)", lost: "its conversation and its 3 turns", unlanded: false }], ...over, project: id });

test("a busy project can't be deleted: it says why, and Check again reads it again", async ({ page, server, ada }) => {
  const { id } = await project(server, ada);
  let busy = true;
  await page.route(
    (url) => url.pathname === `/projects/${id}/deletion`,
    (r) => (r.request().method() === "GET" ? r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(preview(id, busy ? { busy: "“Fix the cart total” (0b1e2f3a): a turn of it is running: stop it first (mend stop)" } : {})) }) : r.fallback()),
  );
  await signIn(page, server, ada);
  await page.goto(`${server.url}/p/${id}`);
  await page.getByRole("button", { name: "Delete project…" }).click();
  const dialog = page.getByRole("alertdialog");
  await expect(dialog.getByRole("alert")).toContainText("a turn of it is running. Stop it from its page, then check again.");
  await expect(dialog.getByRole("alert")).not.toContainText("mend stop");
  await expect(dialog.getByRole("link", { name: "“Fix the cart total” (0b1e2f3a)" })).toHaveAttribute("href", "/s/s1");
  await expect(dialog.getByLabel("Type checkout to delete it")).toHaveCount(0);
  busy = false;
  await dialog.getByRole("button", { name: "Check again" }).click();
  await expect(dialog.getByLabel("Type checkout to delete it")).toBeVisible();
});

test("work not saved is deleted only with the switch on, never by default, and a change meanwhile reads the preview again keeping the name typed", async ({ page, server, ada }) => {
  const { id } = await project(server, ada);
  const posts: unknown[] = [];
  let reads = 0;
  await page.route(
    (url) => url.pathname === `/projects/${id}/deletion`,
    (r) => {
      if (r.request().method() === "GET") {
        reads += 1;
        return r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(preview(id, { unsaved: ["“Fix the cart total” (0b1e2f3a)'s workspace ws-1 on laptop: 2 saves not shipped"], each: [{ session: "s1", label: "“Fix the cart total” (0b1e2f3a)", lost: "its conversation and its 3 turns", unlanded: true }] })) });
      }
      posts.push(r.request().postDataJSON());
      return r.fulfill({ status: 409, contentType: "application/json", body: JSON.stringify({ error: "changed", message: "the project changed since it was shown" }) });
    },
  );
  await signIn(page, server, ada);
  await page.goto(`${server.url}/p/${id}`);
  await page.getByRole("button", { name: "Delete project…" }).click();
  const dialog = page.getByRole("alertdialog");
  await expect(dialog).toContainText("Has changes never pushed");
  await expect(dialog).toContainText("Not saved yet, and lost unless its session is stopped first:");
  const discard = dialog.getByRole("switch", { name: "Delete that work too" });
  await expect(discard).not.toBeChecked();
  await dialog.getByLabel("Type checkout to delete it").fill("checkout");
  const remove = dialog.getByRole("button", { name: "Delete checkout and 1 session" });
  await expect(remove).toBeDisabled();
  await discard.click();
  await expect(remove).toBeEnabled();
  await remove.click();
  await expect(dialog.getByRole("alert").filter({ hasText: "It changed while you were looking." })).toBeVisible();
  expect(posts).toEqual([{ code: "c0de", discard_unsaved: true }]);
  expect(reads).toBe(2);
  await expect(dialog.getByLabel("Type checkout to delete it")).toHaveValue("checkout");
  await expect(discard).not.toBeChecked();
});

test("a deletion of forty sessions lists eight, those never pushed first, and counts the rest", async ({ page, server, ada }) => {
  const { id } = await project(server, ada);
  const each = Array.from({ length: 40 }, (_, i) => ({ session: `s${i}`, label: `“Session ${i}” (0000${String(i).padStart(4, "0")})`, lost: `its conversation and its ${i} turns`, unlanded: i >= 30 }));
  await page.route(
    (url) => url.pathname === `/projects/${id}/deletion`,
    (r) => (r.request().method() === "GET" ? r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(preview(id, { sessions: 40, each })) }) : r.fallback()),
  );
  await signIn(page, server, ada);
  await page.goto(`${server.url}/p/${id}`);
  await page.getByRole("button", { name: "Delete project…" }).click();
  const list = page.getByRole("alertdialog").getByRole("list", { name: "Sessions that go with it" });
  await expect(list.getByRole("listitem")).toHaveCount(8);
  await expect(list.getByRole("listitem").first()).toContainText("Session 30");
  await expect(page.getByRole("alertdialog")).toContainText("And 32 more, 2 with changes never pushed.");
});

test("a member who sees a shared project is offered no rename, address or deletion", async ({ page, server, ada }) => {
  const { op, id } = await project(server, ada);
  expect((await op.post(`/projects/${id}/share`, { shared: true })).status).toBe(200);
  const link = await invite(op);
  const bea = { login: "bea", password: madeUpPassword() };
  expect((await fetch(`${server.url}/invitations/accept`, { method: "POST", headers: { "Content-Type": "application/json", Origin: server.url }, body: JSON.stringify({ token: link.token, name: "Bea Example", ...bea }) })).status).toBe(201);
  await signIn(page, server, bea);
  await page.goto(`${server.url}/p/${id}`);
  await expect(page.getByRole("heading", { name: "checkout", level: 1 })).toBeVisible();
  await expect(page.getByRole("button", { name: "Rename…" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: /^Change address/ })).toHaveCount(0);
  await expect(page.getByRole("region", { name: "Delete this project" })).toHaveCount(0);
});
