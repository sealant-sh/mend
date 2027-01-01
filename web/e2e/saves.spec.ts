import type { Page } from "@playwright/test";

import { invite, signInAs } from "./api.ts";
import { expect, expectAccessible, test } from "./fixtures.ts";
import { machineNamed, madeUpPassword, type Person, type Postgres, type Server } from "./rig.ts";

/**
 * A session's Saves tab: whether its work is safe, first; the work left on other machines, and
 * its export as a branch. The rig runs no machine, so a workspace can't go stale here as it does
 * (a machine's word as it comes back, `store.report_stale`, which `gitexport_e2e_tests.blood` and
 * `resume_tests.blood` drive with real nodes): its row is written as the server writes it, and the
 * export is asked of the real server.
 */

const signIn = async (page: Page, server: Server, who: Pick<Person, "login" | "password">) => {
  await page.goto(`${server.url}/sign-in`);
  await page.getByLabel("Login").fill(who.login);
  await page.getByLabel("Password", { exact: true }).fill(who.password);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByRole("link", { name: "Home" })).toBeVisible();
};

const session = async (server: Server, ada: Person, shared = false) => {
  const op = await signInAs(server, ada);
  const project = await op.post<{ id: string }>("/projects", { name: "checkout", repositories: ["/srv/repos/checkout"], shared });
  expect(project.status).toBe(201);
  const made = await op.post<{ id: string }>("/sessions", { project_id: project.body.id, title: "Fix the cart total" });
  expect(made.status).toBe(201);
  return { op, sid: made.body.id };
};

/** A workspace of session `sid` on a machine named mac-mini that another took over, with work no save has, as `report_stale` writes it: by the machine's id. */
const leftOn = (pg: Postgres, server: Server, sid: string, workspace: string) =>
  pg.sql(server.db, `INSERT INTO stale_workspaces (session_id, node_id, workspace, epoch, unsaved, since) VALUES ('${sid}', '${machineNamed(pg, server.db, "mac-mini")}', '${workspace}', 1, 3, now() - interval '20 minutes')`);

const savesTab = (page: Page) => page.getByRole("tab", { name: "Saves" });

test("a session whose work isn't saved says so first, and the header's warning opens the Saves tab", async ({ page, server, ada, pg }) => {
  const { sid } = await session(server, ada);
  pg.sql(server.db, `UPDATE sessions SET save_state = 'not_saved', save_why = 'the workspace''s disk is full' WHERE id = '${sid}'`);
  await signIn(page, server, ada);
  await page.goto(`${server.url}/s/${sid}`);
  await page.getByRole("button", { name: "Work not saved" }).click();
  await expect(savesTab(page)).toHaveAttribute("aria-selected", "true");
  await expect(savesTab(page)).toBeFocused();
  const panel = page.getByRole("tabpanel", { name: "Saves" });
  // The answer to "is my work safe?", first, in the person's words.
  await expect(panel.locator("p").first()).toHaveText("Its work isn't all saved: the workspace's disk is full. The workspace is kept until it is.");
  await expect(panel).not.toContainText(/chain|capture|bulk|stale|ledger/i);
  // Not all is well: what is saved is shown, not folded away.
  await expect(panel.locator("details")).toHaveAttribute("open", "");
  await expectAccessible(page);
});

test("work left on another machine is exported as a branch on the real server, and followed till it's done", async ({ page, server, ada, pg }) => {
  const { sid } = await session(server, ada);
  leftOn(pg, server, sid, "s-left-1");
  await signIn(page, server, ada);
  await page.goto(`${server.url}/s/${sid}`);
  await savesTab(page).click();
  const left = page.getByRole("listitem").filter({ hasText: /^Work left on/ });
  const first = page.getByRole("tabpanel", { name: "Saves" }).locator("p").first();
  // Work only on another machine is part of the answer to "is my work safe?".
  await expect(first).toHaveText("Nothing is saved here yet, and earlier work is only on mac-mini.");
  await expect(left).toContainText("Work left on mac-mini");
  await expect(left).toContainText("Another workspace took this session over 20 minutes ago.");
  await expect(left).toContainText("Export puts that work on a new branch of /srv/repos/checkout, named mend/export/ and a number. Nothing on");
  await expectAccessible(page);
  await left.getByRole("button", { name: "Export as a branch" }).click();
  const branch = `mend/export/${sid.slice(0, 8)}-1`;
  await expect(left.getByRole("status")).toHaveText(`Asked: the work goes to ${branch}.`);
  await expect(left).toContainText(`Asked for ${branch} of /srv/repos/checkout: it waits for`);
  // An export on its way asks for no second one.
  await expect(left.getByRole("button", { name: "Export as a branch" })).toHaveCount(0);
  // The export ends, with no event in the record: the page, reading again while one is on its way, sees it.
  pg.sql(server.db, `UPDATE stale_workspaces SET export_state = 'exported', export_commit = '4f1c2d9e8b7a6f5e4d3c2b1a0f9e8d7c6b5a4f3e' WHERE session_id = '${sid}'`);
  await expect(left).toContainText(`Exported to ${branch} of /srv/repos/checkout, commit 4f1c2d9.`, { timeout: 15_000 });
  // Exported, it is safe on its branch: the first sentence no longer names it.
  await expect(first).toHaveText("Nothing to save yet: it saves as it goes once its workspace starts.");
});

test("the tabs go round with the arrow keys, and Home and End go to the ends", async ({ page, server, ada }) => {
  const { sid } = await session(server, ada);
  await signIn(page, server, ada);
  await page.goto(`${server.url}/s/${sid}`);
  const conversation = page.getByRole("tab", { name: "Conversation" });
  // The owner's last tab is the terminal's; before it, Saves.
  const terminal = page.getByRole("tab", { name: "Terminal" });
  await conversation.click();
  await conversation.press("ArrowLeft");
  await expect(terminal).toBeFocused();
  await expect(terminal).toHaveAttribute("aria-selected", "true");
  await terminal.press("ArrowLeft");
  await expect(savesTab(page)).toBeFocused();
  await expect(savesTab(page)).toHaveAttribute("aria-selected", "true");
  await savesTab(page).press("ArrowRight");
  await expect(terminal).toBeFocused();
  await terminal.press("ArrowRight");
  await expect(conversation).toBeFocused();
  await conversation.press("End");
  await expect(terminal).toBeFocused();
  await terminal.press("Home");
  await expect(conversation).toBeFocused();
});

test("someone else who sees the session reads the work left, without an export of their own", async ({ page, server, ada, pg }) => {
  const { op, sid } = await session(server, ada, true);
  leftOn(pg, server, sid, "s-left-1");
  const link = await invite(op);
  const bea = { login: "bea", password: madeUpPassword() };
  const accepted = await fetch(`${server.url}/invitations/accept`, { method: "POST", headers: { "Content-Type": "application/json", Origin: server.url }, body: JSON.stringify({ token: link.token, name: "Bea Example", login: bea.login, password: bea.password }) });
  expect(accepted.status).toBe(201);
  await signIn(page, server, bea);
  await page.goto(`${server.url}/s/${sid}`);
  await savesTab(page).click();
  await expect(page.getByRole("listitem").filter({ hasText: /^Work left on/ })).toBeVisible();
  await expect(page.getByRole("button", { name: "Export as a branch" })).toHaveCount(0);
});

/** A session whose saves the test answers: the first read as the server would, the rest as `then` says. */
const answered = async (page: Page, server: Server, ada: Person, then: "held" | "failed") => {
  const { sid } = await session(server, ada);
  let reads = 0;
  let release: () => void = () => undefined;
  const held = new Promise<void>((r) => {
    release = r;
  });
  await page.route(
    (url) => url.pathname === `/sessions/${sid}/saves`,
    async (r) => {
      reads += 1;
      if (reads === 1) return r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ state: "live", label: "saving as it goes", last_secs: 130, chains: [{ chain: "repo", n: 4, kind: "mark", secs: 130 }] }) });
      if (then === "failed") return r.abort("connectionrefused");
      // A read that never comes back: the store, or Mend, gone quiet.
      await held;
      return r.abort("connectionreset");
    },
  );
  return { sid, release, reads: () => reads };
};

test("the first sentence counts its age on while the tab is shown, and stops claiming when Mend stops answering", async ({ page, server, ada }) => {
  await page.clock.install();
  const { sid, release, reads } = await answered(page, server, ada, "held");
  await signIn(page, server, ada);
  await page.goto(`${server.url}/s/${sid}`);
  await savesTab(page).click();
  const first = page.getByRole("tabpanel", { name: "Saves" }).locator("p").first();
  await expect(first).toHaveText("Saved 2 minutes ago. It saves as it goes.");
  // A minute on: the page has asked again (held), and the age has counted on from its read.
  await page.clock.fastForward("01:00");
  await expect(first).toHaveText("Saved 3 minutes ago. It saves as it goes.");
  expect(reads()).toBeGreaterThan(1);
  // Another minute with no answer: it says only what was so when Mend last answered.
  await page.clock.fastForward("01:00");
  await expect(first).toHaveText("Saved 4 minutes ago, when Mend last answered.");
  await expect(page.getByRole("tabpanel", { name: "Saves" })).toContainText("Mend hasn't answered for a while.");
  release();
});

test("reads that fail turn the first sentence to what was so when Mend last answered", async ({ page, server, ada }) => {
  await page.clock.install();
  const { sid } = await answered(page, server, ada, "failed");
  await signIn(page, server, ada);
  await page.goto(`${server.url}/s/${sid}`);
  await savesTab(page).click();
  const first = page.getByRole("tabpanel", { name: "Saves" }).locator("p").first();
  await expect(first).toHaveText("Saved 2 minutes ago. It saves as it goes.");
  await page.clock.fastForward("00:31");
  await expect(first).toHaveText("Saved 3 minutes ago, when Mend last answered.");
  await expect(first).not.toContainText("It saves as it goes");
});
