import type { Page } from "@playwright/test";

import { invite, signInAs } from "./api.ts";
import { expect, expectAccessible, test } from "./fixtures.ts";
import { madeUpPassword, type Person, type Server } from "./rig.ts";

/**
 * A project's variables and secrets on its page, against the real server: set, changed and
 * removed by its creator, read by a member who sees it and offered them no change, and a `.env`
 * file saved only once each entry refused and each line not read has an answer. The rig's server
 * keeps no secrets (it has no master key), so a secret is set against an answer the test serves.
 */

const signIn = async (page: Page, server: Server, who: Pick<Person, "login" | "password">) => {
  await page.goto(`${server.url}/sign-in`);
  await page.getByLabel("Login").fill(who.login);
  await page.getByLabel("Password", { exact: true }).fill(who.password);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByRole("link", { name: "Home" })).toBeVisible();
};

const project = async (server: Server, ada: Person) => {
  const op = await signInAs(server, ada);
  const id = (await op.post<{ id: string }>("/projects", { name: "checkout", repositories: ["/srv/repos/checkout"] })).body.id;
  return { op, id };
};

test("a project's creator adds a variable, changes it and removes it, focus going where each change leaves it", async ({ page, server, ada }) => {
  const { id } = await project(server, ada);
  await signIn(page, server, ada);
  await page.goto(`${server.url}/p/${id}`);
  const env = page.getByRole("region", { name: "Variables and secrets" });
  // This server keeps no secrets: it says so in place of the button, before anyone types one.
  await expect(env).toContainText("This server keeps no secrets: only variables can be set.");
  await expect(env.getByRole("button", { name: "Add a secret" })).toHaveCount(0);
  await env.getByRole("button", { name: "Add a variable" }).click();
  const form = page.getByRole("form", { name: "Add a variable" });
  await expect(form.getByLabel("Name", { exact: true })).toBeFocused();
  await page.keyboard.type("APP_PORT");
  await form.getByLabel("Value", { exact: true }).fill("8080");
  await expectAccessible(page);
  await form.getByRole("button", { name: "Save the variable" }).click();
  const said = env.getByRole("status");
  await expect(said).toHaveText("APP_PORT is saved. It applies from each session's next message.");
  await expect(said).toBeFocused();
  const list = env.getByRole("list", { name: "Variables" });
  await expect(list).toContainText("APP_PORT");
  await expect(list).toContainText("8080");
  // Changed: the form opens with its value, and Cancel puts focus back on what opened it.
  await list.getByRole("button", { name: "Change APP_PORT…" }).click();
  await page.getByRole("form", { name: "Change APP_PORT" }).getByRole("button", { name: "Cancel" }).click();
  await expect(list.getByRole("button", { name: "Change APP_PORT…" })).toBeFocused();
  await list.getByRole("button", { name: "Change APP_PORT…" }).click();
  const change = page.getByRole("form", { name: "Change APP_PORT" });
  await expect(change.getByLabel("Value", { exact: true })).toHaveValue("8080");
  await change.getByLabel("Value", { exact: true }).fill("9090");
  await change.getByRole("button", { name: "Save the variable" }).click();
  await expect(list).toContainText("9090");
  // Removed: the row goes, and focus with it to the list's place, never the top of the page.
  await list.getByRole("button", { name: "Remove APP_PORT…" }).click();
  await page.getByRole("alertdialog").getByRole("button", { name: "Remove APP_PORT" }).click();
  await expect(env).toContainText("None yet: ports, modes, switches and public addresses go here.");
  await expect(env.getByRole("status")).toHaveText("APP_PORT is removed. Sessions stop getting it from their next message.");
  expect(await page.evaluate(() => document.activeElement?.closest("section")?.getAttribute("aria-label") ?? "")).toBe("Variables and secrets");
});

/** Adds a variable from the page, as a person does: the section's button, its form, its Save. */
const addVariable = async (page: Page, name: string, value: string) => {
  const env = page.getByRole("region", { name: "Variables and secrets" });
  await env.getByRole("button", { name: "Add a variable" }).click();
  const form = page.getByRole("form", { name: "Add a variable" });
  await form.getByLabel("Name", { exact: true }).fill(name);
  await form.getByLabel("Value", { exact: true }).fill(value);
  await form.getByRole("button", { name: "Save the variable" }).click();
  await expect(env.getByRole("list", { name: "Variables" })).toContainText(name);
};

test.describe("on a server that keeps secrets", () => {
  test.use({ keepsLogins: true });

  test("a saved variable whose value is a URL with a password in it says so, and moves to the secrets in one change", async ({ page, server, ada }) => {
    const { id } = await project(server, ada);
    const sent: unknown[] = [];
    await page.route(
      (url) => url.pathname === `/projects/${id}/env`,
      (r) => {
        if (r.request().method() === "POST") sent.push(r.request().postDataJSON());
        return r.fallback();
      },
    );
    await signIn(page, server, ada);
    await page.goto(`${server.url}/p/${id}`);
    const env = page.getByRole("region", { name: "Variables and secrets" });
    await addVariable(page, "DATABASE_URL", "postgres://app@db/app");
    await env.getByRole("button", { name: "Change DATABASE_URL…" }).click();
    const form = page.getByRole("form", { name: "Change DATABASE_URL" });
    await form.getByLabel("Value", { exact: true }).fill("postgres://app:madeup-password@db/app");
    await expect(form).toContainText("DATABASE_URL's value is a URL with a password in it. As a variable, everyone who sees the project reads it.");
    // What a move does not undo: who could read it until now.
    await expect(form).toContainText("Its value until now could be read by anyone who could see this project. If that matters, change it where it was issued, and save the new one.");
    await form.getByRole("button", { name: "Make it a secret instead" }).click();
    const secret = page.getByRole("form", { name: "Save DATABASE_URL as a secret" });
    const value = secret.getByLabel("Value", { exact: true });
    // The value came with it, hidden as typed; focus is on it, and Show shows it.
    await expect(value).toBeFocused();
    await expect(value).toHaveValue("postgres://app:madeup-password@db/app");
    await expect(value).toHaveAttribute("data-hidden", "true");
    await secret.getByRole("button", { name: "Show" }).click();
    await expect(value).not.toHaveAttribute("data-hidden");
    await expect(secret.getByRole("button", { name: "Hide" })).toHaveAttribute("aria-pressed", "true");
    await expectAccessible(page);
    await secret.getByRole("button", { name: "Save the secret" }).click();
    await expect(env.getByRole("status")).toHaveText("DATABASE_URL is saved as a secret. It applies from each session's next message, and is never shown again.");
    await expect(env.getByRole("list", { name: "Secrets" })).toContainText("DATABASE_URL");
    await expect(env).toContainText("None yet: ports, modes, switches and public addresses go here.");
    // One change, the server's own move: at the revision read, never without either.
    expect(sent.at(-1)).toEqual({ changes: [{ name: "DATABASE_URL", lane: "secret", value: "postgres://app:madeup-password@db/app", move: true }], revision: 1 });
    // The value is in no address and no storage, and gone from the page with its form.
    expect(page.url()).not.toContain("madeup-password");
    expect(await page.evaluate(() => JSON.stringify({ ...localStorage }) + JSON.stringify({ ...sessionStorage }))).not.toContain("madeup-password");
    expect(await page.content()).not.toContain("madeup-password");
  });

  test("a Brokered secret's row says where it goes, as mend env says it, and Replace keeps it Brokered there", async ({ page, server, ada }) => {
    const { op, id } = await project(server, ada);
    // Made Brokered through the API, as `mend env set --brokered` makes one.
    const made = await fetch(`${server.url}/projects/${id}/env`, {
      method: "POST",
      headers: { Cookie: op.cookie, Origin: server.url, "Content-Type": "application/json", "Mend-Operation": crypto.randomUUID() },
      body: JSON.stringify({ changes: [{ name: "STRIPE_KEY", lane: "secret", delivery: "brokered", value: "sk_madeup_brokered_console_0001", header: "Authorization", hosts: ["api.stripe.com"], methods: ["GET"], paths: ["/v1/"] }], revision: 0 }),
    });
    expect(made.status).toBe(200);
    const placeholder = ((await made.json()) as { secrets: { placeholder?: string }[] }).secrets[0]?.placeholder ?? "";
    expect(placeholder).toMatch(/^mend_sec_[a-z0-9]{24}$/);
    const sent: unknown[] = [];
    await page.route(
      (url) => url.pathname === `/projects/${id}/env`,
      (r) => {
        if (r.request().method() === "POST") sent.push(r.request().postDataJSON());
        return r.fallback();
      },
    );
    await signIn(page, server, ada);
    await page.goto(`${server.url}/p/${id}`);
    const env = page.getByRole("region", { name: "Variables and secrets" });
    const list = env.getByRole("list", { name: "Secrets" });
    await expect(list).toContainText(`Brokered, as ${placeholder}, in the Authorization header to api.stripe.com, for GET and paths /v1/.`);
    await env.getByRole("button", { name: "Replace STRIPE_KEY…" }).click();
    const form = page.getByRole("form", { name: "Replace STRIPE_KEY" });
    await form.getByLabel("Its new value", { exact: true }).fill("sk_madeup_brokered_console_0002");
    await form.getByRole("button", { name: "Replace it" }).click();
    await expect(env.getByRole("status")).toHaveText("STRIPE_KEY's new value is saved. It stays brokered, in the Authorization header to api.stripe.com, for GET and paths /v1/, and reaches running workspaces at once. It is never shown again.");
    // No delivery went: the server kept it Brokered, its placeholder and rule too.
    expect(sent.at(-1)).toEqual({ changes: [{ name: "STRIPE_KEY", lane: "secret", value: "sk_madeup_brokered_console_0002" }], revision: 1 });
    await expect(list).toContainText(`Brokered, as ${placeholder}, in the Authorization header to api.stripe.com, for GET and paths /v1/.`);
    const now = await op.get<{ secrets: { name: string; delivery?: string; placeholder?: string; hosts?: string[] }[] }>(`/projects/${id}/env`);
    expect(now.body.secrets.find((s) => s.name === "STRIPE_KEY")).toMatchObject({ delivery: "brokered", placeholder, hosts: ["api.stripe.com"] });
    expect(await page.content()).not.toContain("sk_madeup_brokered_console");
  });

  test("an import moves a name the project holds as a variable to the secrets, once asked, with a way back", async ({ page, server, ada }) => {
    const { id } = await project(server, ada);
    await signIn(page, server, ada);
    await page.goto(`${server.url}/p/${id}`);
    const env = page.getByRole("region", { name: "Variables and secrets" });
    await addVariable(page, "DATABASE_URL", "postgres://app@db/app");
    await page.locator('input[type="file"]').setInputFiles({ name: ".env", mimeType: "text/plain", buffer: Buffer.from("DATABASE_URL=postgres://app:madeup-password@db/app\nPORT=8080\n") });
    const plan = page.getByRole("region", { name: "What .env gives" });
    await expect(plan).toContainText("DATABASE_URL is a variable now, which everyone who sees the project reads.");
    const question = plan.getByRole("group", { name: "What to do with DATABASE_URL" });
    // Only our guess sent it to the secrets: keeping it the variable it is settles it too, and its select says so.
    await question.getByRole("button", { name: "Keep it a variable" }).click();
    await expect(plan).toContainText("Stays a variable, as it is now: everyone who sees the project reads it.");
    await expect(plan.getByLabel("Where DATABASE_URL goes")).toHaveValue("variable");
    await expect(plan.getByRole("button", { name: "Save 2 entries" })).toBeEnabled();
    await plan.getByRole("button", { name: "Change: What to do with DATABASE_URL" }).click();
    await expect(plan.getByLabel("Where DATABASE_URL goes")).toHaveValue("secret");
    await question.getByRole("button", { name: "Move it to the secrets" }).click();
    // Answered: what it came to, in the ordinary tone, and the way back, which focus is on.
    await expect(plan).toContainText("Moves to the secrets, in place of the variable DATABASE_URL.");
    await expect(plan).toContainText("Its value until now could be read by anyone who could see this project.");
    const change = plan.getByRole("button", { name: "Change: What to do with DATABASE_URL" });
    await expect(change).toBeFocused();
    await change.click();
    await expect(question.getByRole("button", { name: "Move it to the secrets" })).toBeFocused();
    await question.getByRole("button", { name: "Move it to the secrets" }).click();
    await expectAccessible(page);
    await plan.getByRole("button", { name: "Save 2 entries" }).click();
    await expect(env.getByRole("status")).toHaveText("2 entries of .env saved. They apply from each session's next message.");
    await expect(env.getByRole("list", { name: "Secrets" })).toContainText("DATABASE_URL");
    await expect(env.getByRole("list", { name: "Variables" })).not.toContainText("DATABASE_URL");
    await expect(env.getByRole("list", { name: "Variables" })).toContainText("PORT");
  });
});

test("a .env file is saved only once each refused entry and each line not read has an answer, then the rest as one change", async ({ page, server, ada }) => {
  const { id } = await project(server, ada);
  let posts = 0;
  await page.route(
    (url) => url.pathname === `/projects/${id}/env`,
    (r) => {
      if (r.request().method() === "POST") posts += 1;
      return r.fallback();
    },
  );
  await signIn(page, server, ada);
  await page.goto(`${server.url}/p/${id}`);
  const file = "PORT=8080\nOPENAI_BASE_URL=https://llm.example.com\nGITHUB_TOKEN=ghp_madeup\nthis line has no equals\nNODE_ENV=production\n";
  await page.locator('input[type="file"]').setInputFiles({ name: ".env", mimeType: "text/plain", buffer: Buffer.from(file) });
  const plan = page.getByRole("region", { name: "What .env gives" });
  await expect(plan.getByRole("heading", { name: "What .env gives" })).toBeFocused();
  // The agents' own name, refused with the one it could be; a token, which this server can't keep; a line.
  await expect(plan).toContainText("is read by the agent itself");
  await expect(plan).toContainText("This server keeps no secrets, so it can't be saved as one.");
  await expect(plan).toContainText("Line 4: no = on it.");
  await expect(plan).toContainText("3 entries or lines need an answer: nothing is saved until each has one.");
  const save = plan.getByRole("button", { name: /^Save \d+ entr/ });
  await expect(save).toHaveText("Save 2 entries");
  await expect(save).toBeDisabled();
  await expectAccessible(page);
  await plan.getByRole("group", { name: "What to do with OPENAI_BASE_URL" }).getByRole("button", { name: "Save it as MYAPP_OPENAI_BASE_URL" }).click();
  // Answered: the name it's saved as, the one in the file, and how to start the app with it.
  await expect(plan).toContainText("Saved as MYAPP_OPENAI_BASE_URL.");
  await expect(plan).toContainText("OPENAI_BASE_URL in the file");
  await expect(plan).toContainText('Start your app with OPENAI_BASE_URL="$MYAPP_OPENAI_BASE_URL" in front of its command.');
  await expect(plan.getByRole("button", { name: "Change: What to do with OPENAI_BASE_URL" })).toBeFocused();
  await plan.getByRole("group", { name: "What to do with GITHUB_TOKEN" }).getByRole("button", { name: "Leave it out" }).click();
  await expect(plan.getByRole("button", { name: "Put it back: What to do with GITHUB_TOKEN" })).toBeFocused();
  await expect(save).toHaveText("Save 3 entries");
  await expect(save).toBeDisabled();
  await plan.getByRole("group", { name: "What to do with line 4" }).getByRole("button", { name: "Leave it out" }).click();
  await expect(save).toBeEnabled();
  expect(posts).toBe(0);
  await save.click();
  const env = page.getByRole("region", { name: "Variables and secrets" });
  await expect(env.getByRole("status")).toHaveText("3 entries of .env saved, 2 left out. They apply from each session's next message.");
  const list = env.getByRole("list", { name: "Variables" });
  for (const n of ["PORT", "MYAPP_OPENAI_BASE_URL", "NODE_ENV"]) await expect(list).toContainText(n);
  await expect(env).not.toContainText("GITHUB_TOKEN");
  expect(posts).toBe(1);
});

test("a file with a quote that never closes can't be saved as it stands, whatever is answered", async ({ page, server, ada }) => {
  const { id } = await project(server, ada);
  await signIn(page, server, ada);
  await page.goto(`${server.url}/p/${id}`);
  await page.locator('input[type="file"]').setInputFiles({ name: ".env", mimeType: "text/plain", buffer: Buffer.from('PORT=8080\nSIGNING_KEY="-----BEGIN\nB=2\n') });
  const plan = page.getByRole("region", { name: "What .env gives" });
  await expect(plan).toContainText("Line 2 opens a quote that never closes, so nothing after it was read: fix the file and choose it again.");
  await expect(plan.getByRole("group", { name: "What to do with line 2" })).toHaveCount(0);
  await expect(plan.getByRole("button", { name: "Save 1 entry" })).toBeDisabled();
});

test("a member who sees a shared project reads its variables, and is offered no change", async ({ page, server, ada }) => {
  const { op, id } = await project(server, ada);
  expect((await op.post(`/projects/${id}/share`, { shared: true })).status).toBe(200);
  const link = await invite(op);
  const bea = { login: "bea", password: madeUpPassword() };
  expect((await fetch(`${server.url}/invitations/accept`, { method: "POST", headers: { "Content-Type": "application/json", Origin: server.url }, body: JSON.stringify({ token: link.token, name: "Bea Example", ...bea }) })).status).toBe(201);
  await signIn(page, server, ada);
  await page.goto(`${server.url}/p/${id}`);
  const env = page.getByRole("region", { name: "Variables and secrets" });
  await env.getByRole("button", { name: "Add a variable" }).click();
  await page.getByRole("form", { name: "Add a variable" }).getByLabel("Name", { exact: true }).fill("NODE_ENV");
  await page.getByRole("form", { name: "Add a variable" }).getByLabel("Value", { exact: true }).fill("development");
  await page.getByRole("form", { name: "Add a variable" }).getByRole("button", { name: "Save the variable" }).click();
  await expect(env.getByRole("list", { name: "Variables" })).toContainText("NODE_ENV");
  await page.context().clearCookies();
  await signIn(page, server, bea);
  await page.goto(`${server.url}/p/${id}`);
  await expect(env.getByRole("list", { name: "Variables" })).toContainText("development");
  await expect(env).toContainText("Only the project's creator, or an owner of the organization, changes them.");
  await expect(env.getByRole("button")).toHaveCount(0);
});
