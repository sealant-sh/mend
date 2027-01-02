import type { Page } from "@playwright/test";

import { appendEvent, invite } from "./api.ts";
import { sessionWithChange } from "./changes.ts";
import { githubSession, openPull, pushed, REPO } from "./landings.ts";
import { expect, expectAccessible, test } from "./fixtures.ts";
import { madeUpPassword, type Person, type Server } from "./rig.ts";

/**
 * Landing a session's change from its Change tab, and its pull request. The rig runs no machine, so
 * a landing asked waits for its mark, and nothing is pushed: what a landing and a pull request came
 * to is written as the server keeps it (`landings`, `pull_requests`, and their events), and the
 * page reads it from the server (`landings.ts`).
 */

test.use({ keepsChanges: true });

const signIn = async (page: Page, server: Server, who: Pick<Person, "login" | "password">) => {
  await page.goto(`${server.url}/sign-in`);
  await page.getByLabel("Login").fill(who.login);
  await page.getByLabel("Password", { exact: true }).fill(who.password);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByRole("link", { name: "Home" })).toBeVisible();
};

const changeTab = async (page: Page, server: Server, sid: string) => {
  await page.goto(`${server.url}/s/${sid}`);
  await page.getByRole("tab", { name: /Change/ }).click();
};

test("the owner lands the change under a name, and reads that the landing waits for its mark", async ({ page, server, ada, pg, scratch }) => {
  const { sid } = await sessionWithChange(server, ada, pg, scratch);
  let asked: { readonly body: unknown; readonly op: string | null } | null = null;
  page.on("request", (r) => {
    if (r.method() === "POST" && new URL(r.url()).pathname === `/sessions/${sid}/land`) asked = { body: r.postDataJSON() as unknown, op: r.headers()["mend-operation"] ?? null };
  });
  await signIn(page, server, ada);
  await changeTab(page, server, sid);
  const form = page.getByRole("form", { name: "Land this change" });
  await expect(form).toBeVisible();
  await expectAccessible(page);
  // Before any landing, the box says where one with no name goes: the session's own branch, as the
  // server says it, never "where it went last".
  await expect(form.getByLabel("Branch")).toHaveAttribute("placeholder", `s-${sid.slice(0, 8)}`);
  await expect(form).toContainText(`Left empty, it goes to mend/s-${sid.slice(0, 8)}.`);
  await expect(form).not.toContainText("where the last landing went");
  // What a commit it writes is titled, as the server writes it, said before anything is pushed.
  await expect(form).toContainText("Work left uncommitted is committed as “Fix the cart total”: rename the session first to call it otherwise.");
  // A name the server doesn't take says why, in its words.
  await form.getByLabel("Branch").fill("Fix Cart!");
  await form.getByRole("button", { name: "Land" }).click();
  await expect(form.getByRole("alert")).toContainText("That isn't a name Mend takes for a branch.");
  await form.getByLabel("Branch").fill("fix-cart");
  await form.getByRole("button", { name: "Land" }).click();
  await expect(form.getByRole("status")).toContainText("Landing to mend/fix-cart");
  expect(asked).toMatchObject({ body: { name: "fix-cart" } });
  expect((asked as { op: string | null } | null)?.op).toMatch(/.+/);
  // The landing is listed, still going: no machine makes its mark here.
  const landings = page.getByRole("list").filter({ has: page.getByText("mend/fix-cart") });
  await expect(landings).toContainText("…");
  // One landing of a session at a time: said at the button before any click.
  await expect(form).toContainText("A landing to mend/fix-cart is under way. Another can be asked once it ends.");
  await expect(form.getByRole("button", { name: "Land" })).toBeDisabled();
});

test("a session with nothing saved says there's nothing to land yet", async ({ page, server, ada }) => {
  const { sid } = await githubSession(server, ada);
  await signIn(page, server, ada);
  await changeTab(page, server, sid);
  const form = page.getByRole("form", { name: "Land this change" });
  await form.getByRole("button", { name: "Land" }).click();
  await expect(form.getByRole("alert")).toContainText("Nothing to land yet.");
});

test("a landing that pushed offers a pull request; without a Git login its preview says to connect one, and Cancel goes back", async ({ page, server, ada, pg }) => {
  const { sid } = await githubSession(server, ada);
  pushed(pg, server, sid, "mend/fix-cart");
  await signIn(page, server, ada);
  await changeTab(page, server, sid);
  const open = page.getByRole("button", { name: /^Open a (pull or merge|pull|merge) request…$/ });
  await open.click();
  const form = page.getByRole("form", { name: "A pull or merge request from mend/fix-cart" });
  await expect(form.getByLabel("Title")).toBeFocused();
  // Ada has no Git login for github.com: the server's preview says so before anything is asked,
  // with the way to fix it.
  await expect(form.getByRole("alert")).toContainText("Connect a Git login first.");
  await expectAccessible(page);
  await expect(form.getByRole("link", { name: "Connect a Git login in Settings" })).toHaveAttribute("href", "/settings/logins");
  await form.getByRole("button", { name: "Cancel" }).click();
  await expect(form).toHaveCount(0);
  await expect(open).toBeFocused();
});

test("the form opens with what the ask would send, and the pull request asked carries what the person changed, under one operation", async ({ page, server, ada, pg }) => {
  const { sid } = await githubSession(server, ada);
  const landing = pushed(pg, server, sid, "mend/fix-cart");
  // The server's preview, as it reads the agent's own commits (its reading is the server's tests').
  await page.route(
    (url) => url.pathname === `/sessions/${sid}/pull-requests/preview`,
    (r) => r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ landing, head: "mend/fix-cart", base: "main", title: "Take the discount off before tax", body: "The total took tax on the discount.", from: "commits", forge: "gitlab" }) }),
  );
  const sent: Array<{ readonly body: unknown; readonly op: string | undefined }> = [];
  await page.route(
    (url) => url.pathname === `/sessions/${sid}/pull-requests`,
    async (r) => {
      if (r.request().method() !== "POST") return r.continue();
      sent.push({ body: r.request().postDataJSON() as unknown, op: r.request().headers()["mend-operation"] });
      // The first answer is lost; the same ask again is answered, as the server would: one pull request.
      if (sent.length === 1) return r.abort("connectionreset");
      const id = openPull(pg, server, sid, landing, 42);
      return r.fulfill({ status: 202, contentType: "application/json", body: JSON.stringify({ id, landing, repository: REPO, head: "mend/fix-cart", base: "main", title: "Take the discount off before tax", body: "The total took tax on the discount.", state: "asked", words: "asked of GitHub", asked_at: new Date().toISOString() }) });
    },
  );
  await signIn(page, server, ada);
  await changeTab(page, server, sid);
  await page.getByRole("button", { name: /^Open a (pull or merge|pull|merge) request…$/ }).click();
  const form = page.getByRole("form", { name: /request from mend\/fix-cart$/ });
  await expect(form.getByLabel("Title")).toHaveValue("Take the discount off before tax");
  await expect(form.getByLabel("Description")).toHaveValue("The total took tax on the discount.");
  await expect(form.getByLabel("Into")).toHaveValue("main");
  await expect(form).toContainText("From the agent's own commits");
  // Once the preview says which forge, the form says which request it is.
  await expect(page.getByRole("form", { name: "A merge request from mend/fix-cart" })).toContainText("It goes to GitLab, as a merge request.");
  await form.getByLabel("Title").fill("Take the discount off before tax, not after");
  await form.getByRole("button", { name: "Ask for it" }).click();
  await expect(form.getByRole("alert")).toContainText("Mend doesn't know whether the pull request was asked.");
  await form.getByRole("button", { name: "Ask for it" }).click();
  await expect(form).toHaveCount(0);
  expect(sent).toHaveLength(2);
  expect(sent[0]?.body).toEqual({ landing, base: "main", title: "Take the discount off before tax, not after", body: "The total took tax on the discount." });
  expect(sent[1]?.op).toBe(sent[0]?.op);
  // Listed as the server keeps it, with a link to GitHub, and no second ask offered for that landing.
  await expect(page.getByRole("link", { name: /#42 Take the discount off before tax/ })).toHaveAttribute("href", "https://github.com/acme/checkout/pull/42");
  await expect(page.getByRole("button", { name: /^Open a (pull or merge|pull|merge) request…$/ })).toHaveCount(0);
});

test("a preview that comes after the person typed a title fills only the rest, and a description emptied by hand says what is sent", async ({ page, server, ada, pg }) => {
  const { sid } = await githubSession(server, ada);
  const landing = pushed(pg, server, sid, "mend/fix-cart");
  let release: () => void = () => undefined;
  const held = new Promise<void>((r) => {
    release = r;
  });
  await page.route(
    (url) => url.pathname === `/sessions/${sid}/pull-requests/preview`,
    async (r) => {
      // Held until the person has typed: the preview comes late.
      await held;
      return r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ landing, head: "mend/fix-cart", base: "main", title: "Take the discount off before tax", body: "The total took tax on the discount.", from: "commits" }) });
    },
  );
  const sent: unknown[] = [];
  await page.route(
    (url) => url.pathname === `/sessions/${sid}/pull-requests`,
    (r) => {
      if (r.request().method() !== "POST") return r.continue();
      sent.push(r.request().postDataJSON() as unknown);
      return r.fulfill({ status: 409, contentType: "application/json", body: JSON.stringify({ error: "git_login", message: "connect a login" }) });
    },
  );
  await signIn(page, server, ada);
  await changeTab(page, server, sid);
  await page.getByRole("button", { name: /^Open a (pull or merge|pull|merge) request…$/ }).click();
  const form = page.getByRole("form", { name: "A pull or merge request from mend/fix-cart" });
  await form.getByLabel("Title").fill("My own title");
  release();
  // The description and the base are the preview's; the title stays the person's.
  await expect(form.getByLabel("Description")).toHaveValue("The total took tax on the discount.");
  await expect(form.getByLabel("Into")).toHaveValue("main");
  await expect(form.getByLabel("Title")).toHaveValue("My own title");
  // Emptied by hand, the description says it goes with none, before the ask.
  await form.getByLabel("Description").fill("");
  await expect(form.getByText("Left empty, it goes with no description.")).toBeVisible();
  await expect(form.getByLabel("Description")).toHaveAccessibleDescription(/Left empty, it goes with no description\./);
  await form.getByRole("button", { name: "Ask for it" }).click();
  await expect(form.getByRole("alert")).toContainText("Connect a Git login first.");
  expect(sent).toEqual([{ landing, base: "main", title: "My own title", body: "" }]);
});

test("a preview that can't be read leaves an untouched description out, so the server's words go, and says so", async ({ page, server, ada, pg }) => {
  const { sid } = await githubSession(server, ada);
  const landing = pushed(pg, server, sid, "mend/fix-cart");
  await page.route(
    (url) => url.pathname === `/sessions/${sid}/pull-requests/preview`,
    (r) => r.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: "internal", message: "no" }) }),
  );
  const sent: unknown[] = [];
  await page.route(
    (url) => url.pathname === `/sessions/${sid}/pull-requests`,
    (r) => {
      if (r.request().method() !== "POST") return r.continue();
      sent.push(r.request().postDataJSON() as unknown);
      return r.fulfill({ status: 409, contentType: "application/json", body: JSON.stringify({ error: "git_login", message: "connect a login" }) });
    },
  );
  await signIn(page, server, ada);
  await changeTab(page, server, sid);
  await page.getByRole("button", { name: /^Open a (pull or merge|pull|merge) request…$/ }).click();
  const form = page.getByRole("form", { name: "A pull or merge request from mend/fix-cart" });
  await expect(form).toContainText("What it would say couldn't be read.");
  // Never touched, the description is left out: the note says whose words go in its place.
  await expect(form.getByLabel("Description")).toHaveAccessibleDescription(/Left empty, the agent's own words are sent, or Mend's when it has none\./);
  await form.getByLabel("Title").fill("My own title");
  await form.getByRole("button", { name: "Ask for it" }).click();
  await expect(form.getByRole("alert")).toContainText("Connect a Git login first.");
  expect(sent).toEqual([{ landing, base: "", title: "My own title" }]);
});

test("an ask made while the preview is still being read leaves the untouched description out, so the server's words go", async ({ page, server, ada, pg }) => {
  const { sid } = await githubSession(server, ada);
  const landing = pushed(pg, server, sid, "mend/fix-cart");
  let release: () => void = () => undefined;
  const held = new Promise<void>((r) => {
    release = r;
  });
  await page.route(
    (url) => url.pathname === `/sessions/${sid}/pull-requests/preview`,
    async (r) => {
      // Held past the ask: a preview waiting for a diff slot.
      await held;
      return r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ landing, head: "mend/fix-cart", base: "main", title: "T", body: "B", from: "commits" }) });
    },
  );
  const sent: unknown[] = [];
  await page.route(
    (url) => url.pathname === `/sessions/${sid}/pull-requests`,
    (r) => {
      if (r.request().method() !== "POST") return r.continue();
      sent.push(r.request().postDataJSON() as unknown);
      return r.fulfill({ status: 409, contentType: "application/json", body: JSON.stringify({ error: "git_login", message: "connect a login" }) });
    },
  );
  await signIn(page, server, ada);
  await changeTab(page, server, sid);
  await page.getByRole("button", { name: /^Open a (pull or merge|pull|merge) request…$/ }).click();
  const form = page.getByRole("form", { name: "A pull or merge request from mend/fix-cart" });
  await expect(form).toContainText("Reading what it would say");
  await form.getByLabel("Title").fill("My own title");
  await form.getByRole("button", { name: "Ask for it" }).click();
  await expect(form.getByRole("alert")).toContainText("Connect a Git login first.");
  expect(sent).toEqual([{ landing, base: "", title: "My own title" }]);
  release();
});

test("when the agent's commits say nothing, the form says the words are Mend's own, so the person can write better ones", async ({ page, server, ada, pg }) => {
  const { sid } = await githubSession(server, ada);
  const landing = pushed(pg, server, sid, "mend/fix-cart");
  await page.route(
    (url) => url.pathname === `/sessions/${sid}/pull-requests/preview`,
    (r) => r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ landing, head: "mend/fix-cart", base: "main", title: "Work of Mend session 1a2b3c4d", body: "What the session left uncommitted, landed by Mend.", from: "mend" }) }),
  );
  await signIn(page, server, ada);
  await changeTab(page, server, sid);
  await page.getByRole("button", { name: /^Open a (pull or merge|pull|merge) request…$/ }).click();
  const form = page.getByRole("form", { name: "A pull or merge request from mend/fix-cart" });
  await expect(form.getByLabel("Title")).toHaveValue("Work of Mend session 1a2b3c4d");
  await expect(form).toContainText("these are Mend's own words. Write better ones before you ask.");
});

test("a pull request that changes comes into the open page, and someone else reads the landings without the owner's buttons", async ({ page, server, ada, pg }) => {
  const { op, sid } = await githubSession(server, ada, true);
  const landing = pushed(pg, server, sid, "mend/fix-cart");
  appendEvent(pg, server, sid, "", "landing.ended", { landing, branch: "mend/fix-cart", state: "pushed", commit: "4f1c2d9e8b7a6f5e4d3c2b1a0f9e8d7c6b5a4f3e" });
  const link = await invite(op);
  const bea = { login: "bea", password: madeUpPassword() };
  const accepted = await fetch(`${server.url}/invitations/accept`, { method: "POST", headers: { "Content-Type": "application/json", Origin: server.url }, body: JSON.stringify({ token: link.token, name: "Bea Example", login: bea.login, password: bea.password }) });
  expect(accepted.status).toBe(201);
  await signIn(page, server, bea);
  await changeTab(page, server, sid);
  const panel = page.getByRole("region", { name: "Landings" });
  await expect(panel).toContainText("mend/fix-cart");
  await expect(panel).toContainText("4f1c2d9");
  await expect(page.getByRole("form", { name: "Land this change" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: /^Open a (pull or merge|pull|merge) request…$/ })).toHaveCount(0);
  // The owner's pull request is made; its event brings it into Bea's open page.
  const pull = openPull(pg, server, sid, landing, 7);
  appendEvent(pg, server, sid, "", "pull_request.changed", { pull_request: pull, state: "open", head: "mend/fix-cart", base: "main", number: 7, url: "https://github.com/acme/checkout/pull/7" });
  await expect(panel.getByRole("link", { name: /#7 Take the discount off before tax/ })).toBeVisible();
  // Merging is the owner's alone.
  await expect(panel.getByRole("button", { name: /Merge #7/ })).toHaveCount(0);
  await expect(panel).toContainText("mend/fix-cart into main");
  await panel.getByText("What it says").click();
  await expect(panel).toContainText("The total took tax on the discount.");
  await expectAccessible(page);
});
