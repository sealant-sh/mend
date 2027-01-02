import type { Page } from "@playwright/test";

import { invite, signInAs } from "./api.ts";
import { expect, expectAccessible, test } from "./fixtures.ts";
import { FORGE_TOKENS, madeUpPassword, type Person, type Server } from "./rig.ts";

/** Projects, agent logins and Git logins, as a person in a browser adds and changes them. */

const signIn = async (page: Page, server: Server, who: Pick<Person, "login" | "password">) => {
  await page.goto(`${server.url}/sign-in`);
  await page.getByLabel("Login").fill(who.login);
  await page.getByLabel("Password", { exact: true }).fill(who.password);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByRole("link", { name: "Home" })).toBeVisible();
};

/** A made-up API key, unlike any real one. */
const MADE_UP_KEY = "sk-made-up-for-the-browser-suite-1a2b";

test("a project is added private, listed, and an owner shares it", async ({ page, server, ada }) => {
  await signIn(page, server, ada);
  await page.getByRole("link", { name: "Projects", exact: true }).click();
  await expect(page.getByRole("heading", { name: "No projects yet" })).toBeVisible();
  await expectAccessible(page);
  await page.getByRole("button", { name: "Add project…" }).click();
  await page.getByRole("button", { name: "Add project", exact: true }).click();
  await expect(page.getByText("Give the project a name.")).toBeVisible();
  await expect(page.getByLabel("Name")).toBeFocused();
  await expectAccessible(page);
  await page.getByLabel("Name").fill("checkout");
  await page.getByLabel("Repository").fill("/srv/repos/checkout");
  await page.getByRole("button", { name: "Add project", exact: true }).click();
  await expect(page.getByRole("heading", { name: "checkout" })).toBeVisible();
  // Focus came back from the dialog to the page.
  await expect(page.getByRole("dialog")).toHaveCount(0);
  const toggle = page.getByRole("switch", { name: "Shared with everyone in the organization" });
  // The row says how it stands, and only that.
  const who = page.getByRole("region", { name: "Who sees it" });
  await expect(toggle).not.toBeChecked();
  await expect(who.getByText("Only you see it", { exact: true })).toBeVisible();
  await expect(who.getByText("You alone read its sessions. Turn this on to share it with everyone in the organization.", { exact: true })).toBeVisible();
  await expect(who.getByText("Everyone in the organization sees it", { exact: true })).toHaveCount(0);
  await toggle.click();
  await expect(toggle).toBeChecked();
  await expect(who.getByText("Everyone in the organization sees it", { exact: true })).toBeVisible();
  await expect(who.getByText("They can read its sessions too. Turn this off and only the person who added it sees it.", { exact: true })).toBeVisible();
  await expect(who.getByText("Only you see it", { exact: true })).toHaveCount(0);
  await expectAccessible(page);
  await page.getByRole("link", { name: "Projects", exact: true }).click();
  const row = page.getByRole("row", { name: /checkout/ });
  await expect(row).toContainText("/srv/repos/checkout");
  await expect(row).toContainText("Shared");
});

test("a member sees no one else's private project, and cannot share one", async ({ page, server, ada }) => {
  const op = await signInAs(server, ada);
  const made = await op.post<{ id: string }>("/projects", { name: "private-one", repositories: ["/srv/a"] });
  expect(made.status).toBe(201);
  const shared = await op.post<{ id: string }>("/projects", { name: "shared-one", repositories: ["/srv/b"], shared: true });
  expect(shared.status).toBe(201);
  const link = await invite(op);
  const bea = { login: "bea", password: madeUpPassword() };
  expect((await fetch(`${server.url}/invitations/accept`, { method: "POST", headers: { "Content-Type": "application/json", Origin: server.url }, body: JSON.stringify({ token: link.token, name: "Bea Example", login: bea.login, password: bea.password }) })).status).toBe(201);
  await signIn(page, server, bea);
  await page.goto(`${server.url}/p`);
  await expect(page.getByRole("row", { name: /shared-one/ })).toBeVisible();
  await expect(page.getByRole("row", { name: /private-one/ })).toHaveCount(0);
  // Ada's private project is as missing as one that never was.
  await page.goto(`${server.url}/p/${made.body.id}`);
  await expect(page.getByRole("heading", { name: "Page not found" })).toBeVisible();
  await page.goto(`${server.url}/p/${shared.body.id}`);
  await expect(page.getByRole("switch", { name: "Shared with everyone in the organization" })).toBeDisabled();
  await expect(page.getByText("Only an owner of the organization can change this.")).toBeVisible();
  // Nothing to turn, so no word of turning it.
  await expect(page.getByText("They can read its sessions too.", { exact: true })).toBeVisible();
});

test("a settings page named as its group is named once in the breadcrumb", async ({ page, server, ada }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await signIn(page, server, ada);
  await page.goto(`${server.url}/settings/account`);
  await expect(page.getByRole("navigation", { name: "Breadcrumb" })).toHaveText("Settings/Account");
  await page.goto(`${server.url}/settings/logins`);
  await expect(page.getByRole("navigation", { name: "Breadcrumb" })).toHaveText("Settings/Account/Logins");
});

test("on a server that keeps no logins, connecting one says so", async ({ page, server, ada }) => {
  await signIn(page, server, ada);
  await page.goto(`${server.url}/settings/logins`);
  await expect(page.getByText("Not connected. Your Codex sessions wait until you connect a login.")).toBeVisible();
  await page.getByRole("button", { name: "Connect Codex…" }).click();
  await page.getByLabel("API key").fill(MADE_UP_KEY);
  await page.getByRole("button", { name: "Connect login" }).click();
  await expect(page.getByRole("dialog").getByText("This server keeps no logins.")).toBeVisible();
});

test.describe("on a server that keeps logins", () => {
  test.use({ keepsLogins: true });

  test("an API key is connected, shown by its last characters only, and removed", async ({ page, server, ada }) => {
    await signIn(page, server, ada);
    await page.goto(`${server.url}/settings/logins`);
    await expectAccessible(page);
    await page.getByRole("button", { name: "Connect Codex…" }).click();
    await expect(page.getByRole("dialog", { name: /Connect your Codex login/ })).toBeVisible();
    await expectAccessible(page);
    // Sent empty: the field says what it needs.
    await page.getByRole("button", { name: "Connect login" }).click();
    await expect(page.getByText("Paste the API key.")).toBeVisible();
    await page.getByLabel("API key").fill(MADE_UP_KEY);
    await page.getByRole("button", { name: "Connect login" }).click();
    await expect(page.getByText(/An API key ending .*1a2b, connected just now\./)).toBeVisible();
    // The key is nowhere the page keeps things, nor in what it shows.
    const kept = await page.evaluate(() => JSON.stringify({ local: { ...localStorage }, session: { ...sessionStorage }, text: document.body.innerText }));
    expect(kept).not.toContain(MADE_UP_KEY);
    await page.getByRole("button", { name: "Remove…" }).click();
    await expect(page.getByRole("alertdialog", { name: "Remove your Codex login?" })).toBeVisible();
    await page.getByRole("button", { name: "Remove login" }).click();
    await expect(page.getByText("Not connected. Your Codex sessions wait until you connect a login.")).toBeVisible();
    // Its Remove… is gone: focus is on the agent logins, never lost at the top of the page.
    await expect(page.getByRole("region", { name: "Agent logins" })).toBeFocused();
  });
});

test.describe("Git logins, checked with a stand-in forge", () => {
  test.use({ keepsLogins: true, withForge: true });

  const connect = async (page: Page, forge: "GitHub" | "GitLab", host: string, token: string) => {
    await page.getByRole("button", { name: `Connect ${forge}…` }).click();
    await page.getByLabel("Host (optional)").fill(host);
    await page.getByLabel("Personal access token").fill(token);
    await page.getByRole("button", { name: "Connect login" }).click();
  };

  const addProject = async (page: Page, name: string, repository: string) => {
    await page.getByRole("link", { name: "Projects", exact: true }).click();
    await page.getByRole("button", { name: "Add project…" }).click();
    await page.getByLabel("Name").fill(name);
    await page.getByLabel("Repository").fill(repository);
    await page.getByRole("button", { name: "Add project", exact: true }).click();
  };

  test("an address copied without its scheme is offered as the address meant, and a private one with no login is added, saying a Git login is needed", async ({ page, server, ada, forge }) => {
    if (forge === null) throw new Error("the stand-in forge did not start");
    const looked: string[] = [];
    page.on("request", (q) => {
      if (q.url().endsWith("/projects/check-address")) looked.push(q.postData() ?? "");
    });
    await signIn(page, server, ada);
    // A relative path is never right, and nothing is asked of the server for it.
    await addProject(page, "checkout", "checkout");
    await expect(page.getByText("A repository is an https:// address, or an absolute path on the machine that runs sessions (one that starts with /).")).toBeVisible();
    await expect(page.getByLabel("Repository")).toBeFocused();
    // As copied from a browser's bar: the address meant, a press away. (The stand-in's own
    // address has a port, and host:port/path reads as git's SSH form, which the server answers.)
    await page.getByLabel("Repository").fill("github.com/acme/checkout.git");
    await page.getByRole("button", { name: "Add project", exact: true }).click();
    await expect(page.getByText("Give the address with its scheme.")).toBeVisible();
    await expectAccessible(page);
    await page.getByRole("button", { name: "Did you mean https://github.com/acme/checkout.git?" }).click();
    await expect(page.getByLabel("Repository")).toHaveValue("https://github.com/acme/checkout.git");
    await expect(page.getByLabel("Repository")).toBeFocused();
    expect(looked).toEqual([]);
    await page.getByLabel("Repository").fill(`https://${forge.github}/acme/checkout.git`);
    await page.getByRole("button", { name: "Add project", exact: true }).click();
    // The forge answers 404 to no login: private or not there. The project is added, and says so.
    await expect(page.getByRole("heading", { name: "checkout" })).toBeVisible();
    await expect(page.getByText("Mend needs a Git login to read its repository.")).toBeVisible();
    await expect(page.getByText(`${forge.github} needs a login to read it: it is private, or no repository is there, which it answers alike.`, { exact: false })).toBeVisible();
    await expectAccessible(page);
    await page.getByRole("link", { name: "Connect a Git login" }).click();
    await expect(page).toHaveURL(/\/settings\/logins$/);
    expect(looked).toHaveLength(1);
    // The server refuses the bare address itself, for every client.
    const op = await signInAs(server, ada);
    const bare = await op.post<{ message: string }>("/projects", { name: "bare", repositories: ["github.com/acme/checkout.git"] });
    expect(bare.status).toBe(400);
    expect(bare.body.message).toBe("a repository's address starts with its scheme: give https://github.com/acme/checkout.git");
  });

  test("an address Mend can't reach, or where a Git login reads nothing, asks before adding, and Add anyway adds it", async ({ page, server, ada, forge }) => {
    if (forge === null) throw new Error("the stand-in forge did not start");
    await signIn(page, server, ada);
    // No name server knows it.
    await addProject(page, "offline", "https://offline.invalid/acme/shop.git");
    const dialog = page.getByRole("dialog");
    await expect(dialog.getByText("Mend couldn't reach that address.")).toBeVisible();
    await expect(dialog.getByText(/Mend couldn't reach offline\.invalid/)).toBeVisible();
    await expectAccessible(page);
    await dialog.getByRole("button", { name: "Add anyway" }).click();
    await expect(page.getByRole("heading", { name: "offline" })).toBeVisible();
    // With a Git login for the forge, its 404 is nothing there to read.
    await page.goto(`${server.url}/settings/logins`);
    await connect(page, "GitHub", forge.github, FORGE_TOKENS.good);
    await expect(page.getByText(/^octo-cat on /)).toBeVisible();
    await page.goto(`${server.url}/p`);
    await addProject(page, "missing", `https://${forge.github}/acme/missing.git`);
    await expect(dialog.getByText("Nothing Mend can read is at that address.")).toBeVisible();
    await expect(dialog.getByText(`Your Git login for ${forge.github} reads no repository at /acme/missing.git: check the address, and that the login may read it.`, { exact: false })).toBeVisible();
    // Changed, it is looked at again, as it now stands.
    await page.getByLabel("Repository").fill(`https://${forge.github}/acme/missing-too.git`);
    await expect(page.getByRole("button", { name: "Add project", exact: true })).toBeVisible();
    await page.getByRole("button", { name: "Add project", exact: true }).click();
    await expect(dialog.getByRole("button", { name: "Add anyway" })).toBeVisible();
    await dialog.getByRole("button", { name: "Add anyway" }).click();
    await expect(page.getByRole("heading", { name: "missing" })).toBeVisible();
    // The look went to the forge, with the login.
    expect(forge.seen()).toMatch(/GET \/acme\/missing\.git\/info\/refs\S* host=forge\.localhost:\d+ auth=Basic /);
  });

  test("a Git login the forge no longer accepts is said as that, not as a wrong address, and the project is added all the same", async ({ page, server, ada, forge }) => {
    if (forge === null) throw new Error("the stand-in forge did not start");
    await signIn(page, server, ada);
    // With no login, a 401 is a login wanted, as a 404 is.
    await addProject(page, "before", `https://${forge.github}/expired/app.git`);
    await expect(page.getByRole("heading", { name: "before" })).toBeVisible();
    await expect(page.getByText("Mend needs a Git login to read its repository.")).toBeVisible();
    // With one the forge answers 401 to (expired, revoked), it says so, with the way to connect it again.
    await page.goto(`${server.url}/settings/logins`);
    await connect(page, "GitHub", forge.github, FORGE_TOKENS.good);
    await expect(page.getByText(/^octo-cat on /)).toBeVisible();
    await page.goto(`${server.url}/p`);
    await addProject(page, "expired", `https://${forge.github}/expired/app.git`);
    await expect(page.getByRole("heading", { name: "expired" })).toBeVisible();
    await expect(page.getByText("Your Git login wasn't accepted.")).toBeVisible();
    await expect(page.getByText(`${forge.github} didn't accept your Git login: it may have expired. Connect it again.`, { exact: false })).toBeVisible();
    await expect(page.getByText("Nothing Mend can read is at that address.")).toHaveCount(0);
    await expectAccessible(page);
    await page.getByRole("link", { name: "Connect it again" }).click();
    await expect(page).toHaveURL(/\/settings\/logins$/);
  });

  test("a GitHub and a GitLab login are checked, shown as whose they are, and one is removed by its host", async ({ page, server, ada, forge }) => {
    if (forge === null) throw new Error("the stand-in forge did not start");
    await signIn(page, server, ada);
    await page.goto(`${server.url}/settings/logins`);
    await expect(page.getByText("No Git logins yet")).toBeVisible();
    await expectAccessible(page);
    await page.getByRole("button", { name: "Connect GitHub…" }).click();
    await expect(page.getByRole("dialog", { name: /Connect a GitHub login/ })).toBeVisible();
    await expectAccessible(page);
    // Sent empty: the field says what it needs.
    await page.getByRole("button", { name: "Connect login" }).click();
    await expect(page.getByText("Paste the token.")).toBeVisible();
    await expect(page.getByLabel("Personal access token")).toBeFocused();
    await page.getByRole("button", { name: "Cancel" }).click();
    await connect(page, "GitHub", forge.github, FORGE_TOKENS.good);
    await expect(page.getByText(`octo-cat on ${forge.github}, a token ending 1a2b, connected just now. It lapses on 30 Jun 2027. Its scopes: repo, read:org.`)).toBeVisible();
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await connect(page, "GitLab", forge.gitlab, FORGE_TOKENS.goodGitLab);
    await expect(page.getByText(`tanuki on ${forge.gitlab}, a token ending 3c4d, connected just now.`)).toBeVisible();
    await expectAccessible(page);
    // The server asked the forge with each token, where each forge takes it.
    expect(forge.seen()).toContain(`GET /api/v3/user host=${forge.github} auth=Bearer ${FORGE_TOKENS.good}`);
    expect(forge.seen()).toContain(`GET /api/v4/user host=${forge.gitlab} auth=- private=${FORGE_TOKENS.goodGitLab}`);
    // No token is anywhere the page keeps things, nor in what it shows.
    const kept = await page.evaluate(() => JSON.stringify({ local: { ...localStorage }, session: { ...sessionStorage }, text: document.body.innerText }));
    expect(kept).not.toContain(FORGE_TOKENS.good);
    expect(kept).not.toContain(FORGE_TOKENS.goodGitLab);
    // Removed by its host, port and all; the GitLab one stays.
    await page.getByRole("button", { name: `Remove GitHub at ${forge.github}…` }).click();
    await expect(page.getByRole("alertdialog", { name: `Remove your Git login for ${forge.github}?` })).toBeVisible();
    await page.getByRole("button", { name: "Remove login" }).click();
    await expect(page.getByText(/^octo-cat on /)).toHaveCount(0);
    await expect(page.getByRole("region", { name: "Git logins" })).toBeFocused();
    await expect(page.getByText(`tanuki on ${forge.gitlab}, a token ending 3c4d, connected just now.`)).toBeVisible();
    const left = await (await signInAs(server, ada)).get<{ logins: Array<{ host: string }> }>("/git-logins");
    expect(left.body.logins.map((l) => l.host)).toEqual([forge.gitlab]);
  });

  test("a token the forge refuses, one single sign-on hasn't approved, and a host Mend may not ask each say so, and nothing is kept", async ({ page, server, ada, forge }) => {
    if (forge === null) throw new Error("the stand-in forge did not start");
    await signIn(page, server, ada);
    await page.goto(`${server.url}/settings/logins`);
    await connect(page, "GitHub", forge.github, FORGE_TOKENS.refused);
    const dialog = page.getByRole("dialog");
    await expect(dialog.getByText(`GitHub at ${forge.github} refused the token.`)).toBeVisible();
    await expect(dialog.getByText("It may have expired or been revoked, or be a token for another forge. Nothing was connected.")).toBeVisible();
    await expectAccessible(page);
    await page.getByLabel("Personal access token").fill(FORGE_TOKENS.sso);
    await page.getByRole("button", { name: "Connect login" }).click();
    await expect(dialog.getByText("Single sign-on hasn't approved this token.")).toBeVisible();
    await expect(dialog.getByText(/choose Configure SSO, and approve it for that organization/)).toBeVisible();
    // other.localhost is this machine too, but not a host the operator let in: the address guard
    // keeps the server from it, in the same words as a host where nothing answers.
    const port = forge.github.split(":")[1] ?? "";
    await page.getByLabel("Host (optional)").fill(`other.localhost:${port}`);
    await page.getByLabel("Personal access token").fill(FORGE_TOKENS.good);
    await page.getByRole("button", { name: "Connect login" }).click();
    await expect(dialog.getByText(`Mend couldn't check the token with other.localhost:${port}.`)).toBeVisible();
    await expect(dialog.getByText(/whoever runs this server must let it in with --forge-host/)).toBeVisible();
    await page.getByRole("button", { name: "Cancel" }).click();
    await expect(page.getByText("No Git logins yet")).toBeVisible();
    expect(forge.seen()).not.toContain("other.localhost");
  });

  test("a busy server is asked once more on its own, then says to try again", async ({ page, server, ada, forge }) => {
    if (forge === null) throw new Error("the stand-in forge did not start");
    let posts = 0;
    await page.route(
      (url) => url.pathname === "/git-logins",
      async (r) => {
        if (r.request().method() !== "POST") return r.continue();
        posts += 1;
        return r.fulfill({ status: 503, headers: { "Retry-After": "1" }, contentType: "application/json", body: JSON.stringify({ error: "busy", message: "the server is checking a Git login of yours already" }) });
      },
    );
    await signIn(page, server, ada);
    await page.goto(`${server.url}/settings/logins`);
    await connect(page, "GitHub", "", FORGE_TOKENS.good);
    await expect(page.getByRole("dialog").getByText("Mend is checking another Git login.")).toBeVisible();
    expect(posts).toBe(2);
  });
});
