import type { Page } from "@playwright/test";

import { invite, type Session, signInAs } from "./api.ts";
import { BUILD_A } from "./builds.ts";
import { expect, expectAccessible, test } from "./fixtures.ts";
import { madeUpPassword, type Person, type Server } from "./rig.ts";

/**
 * The inbox and New session: sessions read from their summaries and kept right by the feed, a
 * start that keeps its prompt until the server took it, and marks. The rig runs no machine, so a
 * session's first turn waits; what is checked is the list, not the agent.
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
  const made = await op.post<{ id: string }>("/projects", { name, repositories: ["/srv/repos/checkout"] });
  expect(made.status).toBe(201);
  return { op, id: made.body.id };
};

/** A session in the project, with a first prompt: its turn waits for a machine, as the rig has none. */
const started = async (op: Session, projectId: string, title: string): Promise<string> => {
  const made = await op.post<{ id: string }>("/sessions", { project_id: projectId, title });
  expect(made.status).toBe(201);
  expect((await op.post(`/sessions/${made.body.id}/prompts`, { text: "Go on" })).status).toBe(202);
  return made.body.id;
};

const sidebar = (page: Page) => page.locator("[data-sidebar=sidebar]").first();

/** Opens a group of the inbox that is folded. */
const openGroup = async (page: Page, label: string) => {
  const trigger = sidebar(page).getByRole("button", { name: new RegExp(`^${label}`) });
  await expect(trigger).toBeVisible();
  if ((await trigger.getAttribute("aria-expanded")) !== "true") await trigger.click();
};

test("a session started from home is in the inbox, and its page says what it is", async ({ page, server, ada }) => {
  await project(server, ada);
  await signIn(page, server, ada);
  await expect(page.getByRole("heading", { name: "New session" })).toBeVisible();
  // Home never says there are no sessions: it is the composer.
  await expect(page.getByText("No sessions here yet")).toHaveCount(0);
  await expect(sidebar(page).getByText("No sessions yet. Start one with New session.")).toBeVisible();
  await expectAccessible(page);
  await page.getByLabel("The first prompt").fill("Add a test for the cart total");
  await page.getByRole("button", { name: "Start session" }).click();
  await expect(page).toHaveURL(/\/s\/[0-9a-f-]{36}$/);
  await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
  await expect(page.getByText("checkout").first()).toBeVisible();
  // The composer let go of the prompt once the server took it.
  expect(await page.evaluate(() => Object.keys(localStorage).filter((k) => k.startsWith("mend:new-session-draft")))).toEqual([]);
  await expect(page.getByRole("heading", { name: "Add a test for the cart total" })).toBeVisible();
  await openGroup(page, "Running");
  await expect(sidebar(page).getByRole("link", { name: /Add a test for the cart total/ })).toBeVisible();
  await expectAccessible(page);
});

test("a session started before the list has it opens on its title, and never says it isn't there", async ({ page, server, ada }) => {
  await project(server, ada);
  // Anything on screen that says the page is missing, at any moment, is kept.
  await page.addInitScript(() => {
    const w = window as unknown as { missingSeen: boolean };
    w.missingSeen = false;
    new MutationObserver(() => {
      if (document.body?.innerText.includes("Page not found") === true) w.missingSeen = true;
    }).observe(document, { subtree: true, childList: true, characterData: true });
  });
  // The list is read, and its feed held back: the new session reaches the page first.
  let release = () => {};
  const held = new Promise<void>((r) => (release = r));
  await page.route("**/summaries/feed**", async (route) => {
    await held;
    // discard: a feed the reload ended has no request left to go on with.
    await route.continue().catch(() => {});
  });
  await signIn(page, server, ada);
  await page.getByLabel("The first prompt").fill("Add a test for the cart total");
  await page.getByRole("button", { name: "Start session" }).click();
  await expect(page).toHaveURL(/\/s\/[0-9a-f-]{36}$/);
  await expect(page.getByRole("heading", { level: 1, name: "Add a test for the cart total" })).toBeVisible();
  await expect(page.getByText("Starting", { exact: true })).toBeVisible();
  await expect(page.getByText("checkout · Codex")).toBeVisible();
  await expectAccessible(page);
  // Opened again, in a tab that didn't start it: the session's own read, and still its title.
  await page.reload();
  await expect(page.getByRole("heading", { level: 1, name: "Add a test for the cart total" })).toBeVisible();
  release();
  // The list brings it, and the whole page follows.
  await expect(page.getByRole("tab", { name: "Conversation" })).toBeVisible();
  await expect(page.getByRole("heading", { level: 1, name: "Add a test for the cart total" })).toBeVisible();
  expect(await page.evaluate(() => (window as unknown as { missingSeen: boolean }).missingSeen)).toBe(false);
  // A session that is gone still says so.
  await page.goto(`${server.url}/s/00000000-0000-4000-8000-000000000000`);
  await expect(page.getByRole("heading", { name: "Page not found" })).toBeVisible();
});

test("a session started from home is named by the server from its first prompt, as the CLI's are, and the page's first line gives way to that name unsaid", async ({ page, server, ada }) => {
  const { op } = await project(server, ada);
  // Anything said as a rename, on screen or to a screen reader, at any moment, is kept.
  await page.addInitScript(() => {
    const w = window as unknown as { renamedSaid: boolean };
    w.renamedSaid = false;
    new MutationObserver(() => {
      if (document.body?.textContent?.includes("Renamed") === true) w.renamedSaid = true;
    }).observe(document, { subtree: true, childList: true, characterData: true });
  });
  let release = () => {};
  const held = new Promise<void>((r) => (release = r));
  await page.route("**/summaries/feed**", async (route) => {
    await held;
    // discard: a feed the page left has no request left to go on with.
    await route.continue().catch(() => {});
  });
  await signIn(page, server, ada);
  const line = "Refactor the capture store so that packs are written once and read many times over";
  await page.getByLabel("The first prompt").fill(`${line}\n\nKeep every test as it is.`);
  const made = page.waitForRequest((r) => r.method() === "POST" && new URL(r.url()).pathname === "/sessions");
  await page.getByRole("button", { name: "Start session" }).click();
  // The console names nothing: one rule, the server's, for every client.
  expect((await made).postDataJSON()).not.toHaveProperty("title");
  await expect(page).toHaveURL(/\/s\/[0-9a-f-]{36}$/);
  const id = new URL(page.url()).pathname.split("/").at(-1) ?? "";
  // Until the list has it: what was typed first.
  await expect(page.getByRole("heading", { level: 1, name: line })).toBeVisible();
  release();
  // Then the server's name, cut at a word within 60 characters.
  const named = "Refactor the capture store so that packs are written once…";
  await expect(page.getByRole("tab", { name: "Conversation" })).toBeVisible();
  await expect(page.getByRole("heading", { level: 1, name: named })).toBeVisible();
  const read = await op.get<{ session: { title: string } }>(`/sessions/${id}`);
  expect(read.body.session.title).toBe(named);
  await openGroup(page, "Running");
  await expect(sidebar(page).getByRole("link", { name: new RegExp(named) })).toBeVisible();
  expect(await page.evaluate(() => (window as unknown as { renamedSaid: boolean }).renamedSaid)).toBe(false);
});

test("the list's feed stays open: the list is read once, and a session started elsewhere arrives within a look", async ({ page, server, ada }) => {
  const { op, id } = await project(server, ada);
  const reads: string[] = [];
  const ended: string[] = [];
  page.on("request", (q) => {
    if (new URL(q.url()).pathname === "/summaries") reads.push(q.url());
  });
  page.on("requestfailed", (q) => {
    if (q.url().includes("/summaries/feed")) ended.push(q.failure()?.errorText ?? "");
  });
  page.on("requestfinished", (q) => {
    if (q.url().includes("/summaries/feed")) ended.push("finished");
  });
  await signIn(page, server, ada);
  await page.getByRole("link", { name: "Projects", exact: true }).click();
  await page.getByRole("link", { name: "Home" }).click();
  // Past several of the server's checks of every stream's access (one a second).
  await page.evaluate(() => new Promise((done) => setTimeout(done, 4_000))); // wait: the feed must stand through the server's checks
  expect(ended).toEqual([]);
  expect(reads).toHaveLength(1);
  await started(op, id, "Started from a terminal");
  await openGroup(page, "Running");
  // A look is at most a second or so away; a list read again after a wait would be later.
  await expect(sidebar(page).getByText("Started from a terminal")).toBeVisible({ timeout: 3_000 });
  expect(reads).toHaveLength(1);
});

test("a session started elsewhere arrives in the inbox without a reload, also across a server restart", async ({ page, server, ada }) => {
  const { op, id } = await project(server, ada);
  await signIn(page, server, ada);
  await started(op, id, "Started from a terminal");
  await openGroup(page, "Running");
  await expect(sidebar(page).getByText("Started from a terminal")).toBeVisible();
  await server.restart(BUILD_A);
  const op2 = await signInAs(server, ada);
  await started(op2, id, "After the restart");
  // The list reconnected from its last frame and goes on.
  await expect(sidebar(page).getByText("After the restart")).toBeVisible({ timeout: 45_000 });
  await expect(sidebar(page).getByText("Started from a terminal")).toBeVisible();
});

test("marking a session done moves it to Done, and back", async ({ page, server, ada }) => {
  const { op, id } = await project(server, ada);
  await started(op, id, "Tidy the readme");
  await signIn(page, server, ada);
  await openGroup(page, "Running");
  const row = sidebar(page).getByRole("listitem").filter({ hasText: "Tidy the readme" });
  await expect(row).toBeVisible();
  await row.hover();
  await row.getByRole("button", { name: /more$/ }).click();
  await page.getByRole("menuitem", { name: "Mark done" }).click();
  const done = sidebar(page).getByRole("button", { name: /^Done/ });
  await expect(done).toContainText("1");
  await openGroup(page, "Done");
  const doneRow = sidebar(page).getByRole("list", { name: "Done" }).getByRole("listitem").filter({ hasText: "Tidy the readme" });
  await expect(doneRow).toBeVisible();
  await doneRow.hover();
  await doneRow.getByRole("button", { name: /more$/ }).click();
  await page.getByRole("menuitem", { name: "Mark not done" }).click();
  await expect(sidebar(page).getByRole("button", { name: /^Done/ })).toHaveCount(0);
});

test("a session snoozed until tomorrow comes back by itself at 9:00, with nothing else redrawing the list", async ({ page, server, ada }) => {
  const { op, id } = await project(server, ada);
  await started(op, id, "Tidy the readme");
  // The browser's clock, moved on below; the server's stays as it is.
  await page.clock.install();
  await signIn(page, server, ada);
  await openGroup(page, "Running");
  const row = sidebar(page).getByRole("listitem").filter({ hasText: "Tidy the readme" });
  await row.hover();
  await row.getByRole("button", { name: /more$/ }).click();
  await page.getByRole("menuitem", { name: "Snooze until tomorrow" }).click();
  await expect(sidebar(page).getByRole("button", { name: /^Snoozed/ })).toContainText("1");
  await expect(sidebar(page).getByRole("list", { name: "Running" })).toHaveCount(0);
  // Past 9:00 tomorrow, in the browser's own time.
  await page.clock.fastForward("34:00:00");
  await expect(sidebar(page).getByRole("button", { name: /^Snoozed/ })).toHaveCount(0);
  await openGroup(page, "Running");
  await expect(sidebar(page).getByRole("list", { name: "Running" }).getByRole("listitem").filter({ hasText: "Tidy the readme" })).toBeVisible();
});

test("a start the server didn't take keeps the prompt, and Try again makes the session once", async ({ page, server, ada }) => {
  const { op } = await project(server, ada);
  await signIn(page, server, ada);
  let refused = 0;
  // The first prompt's answer is lost on the way back; the server took it, the page can't know.
  await page.route("**/sessions/*/prompts", async (route) => {
    if (refused === 0) {
      refused += 1;
      await route.fetch();
      await route.abort("connectionreset");
      return;
    }
    await route.continue();
  });
  await page.getByLabel("The first prompt").fill("Make the build faster");
  await page.getByRole("button", { name: "Start session" }).click();
  await expect(page.getByText("The session started, and the prompt wasn't sent yet.")).toBeVisible();
  await expect(page.getByLabel("The first prompt")).toHaveValue("Make the build faster");
  await page.getByRole("button", { name: "Try again" }).click();
  await expect(page).toHaveURL(/\/s\//);
  // One session, with one turn: the second send was the first one again, under its operation id.
  const sessions = await op.get<{ sessions: Array<{ id: string }> }>("/sessions");
  expect(sessions.body.sessions).toHaveLength(1);
  const detail = await op.get<{ turns: unknown[] }>(`/sessions/${sessions.body.sessions[0]?.id ?? ""}`);
  expect(detail.body.turns).toHaveLength(1);
});

test("a session's change waits for review, and leaves it once the server says it landed", async ({ page, server, ada, pg }) => {
  const { op, id } = await project(server, ada);
  // A session at rest: no prompt, so nothing runs and nothing waits.
  const made = await op.post<{ id: string }>("/sessions", { project_id: id, title: "Fix the cart total" });
  expect(made.status).toBe(201);
  const sid = made.body.id;
  // The rig runs no machine, so the checkpoint and the landing are written as the server's own
  // threads write them; the summary and its feed are the server's.
  pg.sql(server.db, `INSERT INTO worktrees (project_id, session_id) VALUES ('${id}', '${sid}')`);
  pg.sql(server.db, `INSERT INTO checkpoints (worktree_id, n, state, commit_id, files, added, removed, made_at) SELECT id, 1, 'made', repeat('a', 40), 2, 10, 1, now() FROM worktrees WHERE session_id = '${sid}'`);
  await signIn(page, server, ada);
  await openGroup(page, "To review");
  const row = sidebar(page).getByRole("link", { name: /Fix the cart total/ });
  await expect(row).toContainText("Idle · checkout · +10 −1");
  const by = pg.sql(server.db, `SELECT owner_id FROM sessions WHERE id = '${sid}'`);
  pg.sql(server.db, `INSERT INTO landings (session_id, by_id, branch, state, checkpoint_n, commit_id, when_secs, done_at) VALUES ('${sid}', '${by}', 'mend/fix-the-cart', 'pushed', 1, repeat('b', 40), 1798000000, now())`);
  // The feed moves it to Done, with the landing's words.
  await openGroup(page, "Done");
  await expect(sidebar(page).getByRole("button", { name: /^To review/ })).toHaveCount(0);
  await expect(row).toContainText("Landed · checkout · +10 −1");
  // It works on past the landing: a checkpoint with another tree brings it back to review.
  pg.sql(server.db, `UPDATE checkpoints SET tree_id = repeat('c', 40) WHERE n = 1 AND worktree_id = (SELECT id FROM worktrees WHERE session_id = '${sid}')`);
  pg.sql(server.db, `INSERT INTO checkpoints (worktree_id, n, state, commit_id, tree_id, files, added, removed, made_at) SELECT id, 2, 'made', repeat('d', 40), repeat('e', 40), 3, 14, 1, now() FROM worktrees WHERE session_id = '${sid}'`);
  await openGroup(page, "To review");
  await expect(row).toContainText("Changed since landing · checkout · +14 −1");
  // And back to the landing as it stood, for the session's page.
  pg.sql(server.db, `DELETE FROM checkpoints WHERE n = 2 AND worktree_id = (SELECT id FROM worktrees WHERE session_id = '${sid}')`);
  await openGroup(page, "Done");
  await expect(row).toContainText("Landed · checkout · +10 −1");
  await row.click();
  await expect(page.getByText("Landed", { exact: true })).toBeVisible();
});

test("a prompt the server took, whose answer was lost, and then edited, is sent again as a prompt of its own", async ({ page, server, ada }) => {
  const { op } = await project(server, ada);
  await signIn(page, server, ada);
  // The first prompt reaches the server, which takes it; its answer never comes back.
  let lost = false;
  await page.route(
    (url) => /^\/sessions\/[0-9a-f-]{36}\/prompts$/.test(url.pathname),
    async (r) => {
      if (lost) return r.continue();
      lost = true;
      await r.fetch();
      return r.abort("connectionreset");
    },
  );
  await page.getByLabel("The first prompt").fill("Add a test for the cart total");
  await page.getByRole("button", { name: "Start session" }).click();
  await expect(page.getByText("The session started, and the prompt wasn't sent yet.")).toBeVisible();
  await expect(page.getByLabel("The first prompt")).toHaveValue("Add a test for the cart total");
  // Edited before trying again: under the old id, the server would answer with the first turn.
  await page.getByLabel("The first prompt").fill("Add a test for the cart total, with a discount");
  await page.getByRole("button", { name: "Try again" }).click();
  await expect(page).toHaveURL(/\/s\/[0-9a-f-]{36}$/);
  const sid = new URL(page.url()).pathname.split("/").at(-1) ?? "";
  const detail = await op.get<{ turns: Array<{ prompt: string }> }>(`/sessions/${sid}`);
  expect(detail.body.turns.map((t) => t.prompt)).toEqual(["Add a test for the cart total", "Add a test for the cart total, with a discount"]);
});

test("an unsent prompt stays with the person who wrote it: not the next person to sign in here, and not past signing out", async ({ page, server, ada }) => {
  const { op, id } = await project(server, ada);
  expect((await op.post(`/projects/${id}/share`, { shared: true })).status).toBe(200);
  const link = await invite(op);
  const bea = { login: "bea", password: madeUpPassword() };
  const accepted = await fetch(`${server.url}/invitations/accept`, { method: "POST", headers: { "Content-Type": "application/json", Origin: server.url }, body: JSON.stringify({ token: link.token, name: "Bea Example", login: bea.login, password: bea.password }) });
  expect(accepted.status).toBe(201);
  await signIn(page, server, ada);
  await page.getByLabel("The first prompt").fill("Ada's half-written prompt");
  // Ada's sign-in ends without her signing out (it expired, or another tab ended it), and Bea signs in here.
  // Leave the page first: with its cookie gone, its own next read would send it to sign in, and
  // that could land during the next goto and abort one or the other.
  await page.goto("about:blank");
  await page.context().clearCookies();
  await signIn(page, server, bea);
  await expect(page.getByLabel("The first prompt")).toHaveValue("");
  // Ada comes back to her draft, and signing out forgets it.
  // Leave the page first: with its cookie gone, its own next read would send it to sign in, and
  // that could land during the next goto and abort one or the other.
  await page.goto("about:blank");
  await page.context().clearCookies();
  await signIn(page, server, ada);
  await expect(page.getByLabel("The first prompt")).toHaveValue("Ada's half-written prompt");
  await page.getByRole("button", { name: /Ada Lovelace/ }).click();
  await page.getByRole("menuitem", { name: "Sign out" }).click();
  await expect(page).toHaveURL(`${server.url}/sign-in`);
  expect(await page.evaluate(() => Object.keys(localStorage).filter((k) => k.startsWith("mend:new-session-draft")))).toEqual([]);
});

test("a feed the server keeps closing at once is not followed in a loop: the list is read again after a wait, longer each time", async ({ page, server, ada }) => {
  await project(server, ada);
  let reads = 0;
  page.on("request", (r) => {
    if (new URL(r.url()).pathname === "/summaries") reads += 1;
  });
  // A proxy that ends every stream as soon as it opens.
  await page.route(
    (url) => url.pathname === "/summaries/feed",
    (r) => r.fulfill({ status: 200, contentType: "text/event-stream", body: "" }),
  );
  await signIn(page, server, ada);
  const start = reads;
  // wait: what is measured is how often the list is read over a span of time.
  await page.waitForTimeout(6_000);
  // Waits of about 1, 2 and 4 seconds fit three reads or four in six seconds; a loop would be hundreds.
  expect(reads - start).toBeLessThanOrEqual(4);
  expect(reads - start).toBeGreaterThanOrEqual(1);
});
