import type { Page } from "@playwright/test";

import { appendEvent } from "./api.ts";
import { expect, expectAccessible, test } from "./fixtures.ts";
import { githubSession, openPull, pushed } from "./landings.ts";
import type { Person, Server } from "./rig.ts";

/**
 * Merging a session's pull request from its Change tab, the owner alone (docs/blood-git-logins.md,
 * PR 6). The rig asks GitHub nothing: a pull request is a row as a pusher leaves it
 * (`landings.ts`), a refusal the server gives before GitHub is the real server's, and what GitHub
 * would make of a merge is an answer the test serves, with the row moved as a pusher would.
 */

test.use({ keepsChanges: true });

const HEAD = "4f1c2d9e8b7a6f5e4d3c2b1a0f9e8d7c6b5a4f3e";
const MOVED = "9a8b7c6d5e4f3a2b1c0d9e8f7a6b5c4d3e2f1a0b";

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

test("the owner chooses how among the ways allowed, confirms what is merged, and the ask carries the head they saw", async ({ page, server, ada, pg }) => {
  const { sid } = await githubSession(server, ada);
  const landing = pushed(pg, server, sid, "mend/fix-cart");
  const pull = openPull(pg, server, sid, landing, 42, { methods: "merge,squash", head: HEAD });
  const sent: Array<{ readonly body: unknown; readonly op: string | undefined }> = [];
  await page.route(
    (url) => url.pathname === `/sessions/${sid}/pull-requests/merge`,
    (r) => {
      sent.push({ body: r.request().postDataJSON() as unknown, op: r.request().headers()["mend-operation"] });
      // As the server takes it: the row is merging, and its event says so.
      pg.sql(server.db, `UPDATE pull_requests SET state = 'merging', merge_method = 'squash', merge_head = '${HEAD}', merge_asked_at = now() WHERE id = '${pull}'`);
      appendEvent(pg, server, sid, "", "pull_request.changed", { pull_request: pull, state: "merging", head: "mend/fix-cart", base: "main", number: 42, url: "https://github.com/acme/checkout/pull/42" });
      return r.fulfill({ status: 202, contentType: "application/json", body: JSON.stringify({ id: pull, landing, repository: "https://github.com/acme/checkout.git", head: "mend/fix-cart", base: "main", title: "Take the discount off before tax", body: "", state: "merging", words: "merging", asked_at: new Date().toISOString() }) });
    },
  );
  await signIn(page, server, ada);
  await changeTab(page, server, sid);
  const item = page.getByRole("listitem").filter({ has: page.getByRole("link", { name: /#42/ }) });
  const merge = item.getByRole("button", { name: "Merge #42…" });
  // Two ways allowed: none is picked for the person.
  await expect(item.getByRole("radio", { name: "With a merge commit" })).not.toBeChecked();
  await expect(item.getByRole("radio", { name: "Squashed into one commit" })).not.toBeChecked();
  await expect(merge).toBeDisabled();
  await expect(item).toContainText("Choose how first.");
  await expect(item.getByRole("radio", { name: "Rebased onto its base, with no merge commit" })).toHaveCount(0);
  await expectAccessible(page);
  await item.getByRole("radio", { name: "Squashed into one commit" }).click();
  await merge.click();
  // The confirmation names it, its base and the way, and says it can't be undone from Mend.
  const dialog = page.getByRole("alertdialog", { name: "Merge #42 into main?" });
  await expect(dialog).toContainText("“Take the discount off before tax” goes into main on GitHub, squashed into one commit, as its head 4f1c2d9 was when you looked. Mend can't undo a merge.");
  await expectAccessible(page);
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect(dialog).toHaveCount(0);
  await expect(merge).toBeFocused();
  expect(sent).toHaveLength(0);
  await merge.click();
  await page.getByRole("alertdialog").getByRole("button", { name: "Merge #42" }).click();
  await expect(item).toContainText("Merging …");
  await expect(item.getByRole("button", { name: /Merge #42/ })).toHaveCount(0);
  // Merge… is gone once it reads as merging: focus is on the landing's section.
  await expect(page.getByRole("region", { name: "Land this change" })).toBeFocused();
  expect(sent).toHaveLength(1);
  expect(sent[0]?.body).toEqual({ pull, method: "squash", head: HEAD });
  expect(sent[0]?.op).toMatch(/.+/);
});

test("a branch that moved since the person looked is read again, and the refusal says what changed", async ({ page, server, ada, pg }) => {
  const { sid } = await githubSession(server, ada);
  const landing = pushed(pg, server, sid, "mend/fix-cart");
  const pull = openPull(pg, server, sid, landing, 42, { methods: "squash", head: HEAD });
  await page.route(
    (url) => url.pathname === `/sessions/${sid}/pull-requests/merge`,
    (r) => {
      // The server's last read of GitHub saw another head: it refuses, as it would.
      pg.sql(server.db, `UPDATE pull_requests SET head_sha = '${MOVED}' WHERE id = '${pull}'`);
      return r.fulfill({ status: 409, contentType: "application/json", body: JSON.stringify({ error: "moved", message: "the branch moved since you looked: look again" }) });
    },
  );
  await signIn(page, server, ada);
  await changeTab(page, server, sid);
  const item = page.getByRole("listitem").filter({ has: page.getByRole("link", { name: /#42/ }) });
  // One way allowed: no choice to make.
  await expect(item).toContainText("Its repository allows one way: squashed into one commit.");
  await expect(item.getByRole("radio")).toHaveCount(0);
  await item.getByRole("button", { name: "Merge #42…" }).click();
  await page.getByRole("alertdialog").getByRole("button", { name: "Merge #42" }).click();
  await expect(item.getByRole("alert")).toContainText("The branch moved since you looked.");
  await expect(item.getByRole("alert")).toContainText("Its head is 9a8b7c6 now, not 4f1c2d9 as you saw it.");
  // The next confirmation names the head now read.
  await item.getByRole("button", { name: "Merge #42…" }).click();
  await expect(page.getByRole("alertdialog")).toContainText("as its head 9a8b7c6 was when you looked");
});

test("a head that moves while the confirmation is open turns its Merge off, and the ask never carries a head the person didn't see", async ({ page, server, ada, pg }) => {
  const { sid } = await githubSession(server, ada);
  const landing = pushed(pg, server, sid, "mend/fix-cart");
  const pull = openPull(pg, server, sid, landing, 42, { methods: "squash", head: HEAD });
  const sent: unknown[] = [];
  await page.route(
    (url) => url.pathname === `/sessions/${sid}/pull-requests/merge`,
    (r) => {
      sent.push(r.request().postDataJSON() as unknown);
      return r.fulfill({ status: 409, contentType: "application/json", body: JSON.stringify({ error: "git_login", message: "connect a login" }) });
    },
  );
  await signIn(page, server, ada);
  await changeTab(page, server, sid);
  const item = page.getByRole("listitem").filter({ has: page.getByRole("link", { name: /#42/ }) });
  await item.getByRole("button", { name: "Merge #42…" }).click();
  const dialog = page.getByRole("alertdialog", { name: "Merge #42 into main?" });
  await expect(dialog).toContainText("as its head 4f1c2d9 was when you looked");
  // A push lands on GitHub while the dialog is open; a read of it comes into the page.
  pg.sql(server.db, `UPDATE pull_requests SET head_sha = '${MOVED}' WHERE id = '${pull}'`);
  appendEvent(pg, server, sid, "", "pull_request.changed", { pull_request: pull, state: "open", head: "mend/fix-cart", base: "main", number: 42, url: "https://github.com/acme/checkout/pull/42" });
  await expect(dialog.getByRole("alert")).toContainText("Its head is 9a8b7c6 now, not 4f1c2d9. Close this and look again.");
  // What it showed stays as it was shown, and nothing can be merged from it.
  await expect(dialog).toContainText("as its head 4f1c2d9 was when you looked");
  await expect(dialog.getByRole("button", { name: "Merge #42" })).toBeDisabled();
  await dialog.getByRole("button", { name: "Cancel" }).click();
  expect(sent).toHaveLength(0);
  // Opened again, it shows the head now read, and that is the head sent.
  await item.getByRole("button", { name: "Merge #42…" }).click();
  await expect(page.getByRole("alertdialog")).toContainText("as its head 9a8b7c6 was when you looked");
  await page.getByRole("alertdialog").getByRole("button", { name: "Merge #42" }).click();
  await expect(item.getByRole("alert")).toContainText("Connect a Git login first.");
  expect(sent).toEqual([{ pull, method: "squash", head: MOVED }]);
});

test("a way chosen that a read of the list no longer allows counts as not chosen", async ({ page, server, ada, pg }) => {
  const { sid } = await githubSession(server, ada);
  const landing = pushed(pg, server, sid, "mend/fix-cart");
  const pull = openPull(pg, server, sid, landing, 42, { methods: "merge,squash", head: HEAD });
  await signIn(page, server, ada);
  await changeTab(page, server, sid);
  const item = page.getByRole("listitem").filter({ has: page.getByRole("link", { name: /#42/ }) });
  await item.getByRole("radio", { name: "Squashed into one commit" }).click();
  await expect(item.getByRole("button", { name: "Merge #42…" })).toBeEnabled();
  // The repository now allows merge and rebase: squash, chosen, is no longer a way.
  pg.sql(server.db, `UPDATE pull_requests SET methods = 'merge,rebase' WHERE id = '${pull}'`);
  appendEvent(pg, server, sid, "", "pull_request.changed", { pull_request: pull, state: "open", head: "mend/fix-cart", base: "main", number: 42, url: "https://github.com/acme/checkout/pull/42" });
  await expect(item.getByRole("radio", { name: "Rebased onto its base, with no merge commit" })).toBeVisible();
  await expect(item.getByRole("radio", { name: "Squashed into one commit" })).toHaveCount(0);
  await expect(item.getByRole("button", { name: "Merge #42…" })).toBeDisabled();
  await expect(item).toContainText("Choose how first.");
});

test("on the real server: one closed meanwhile isn't merged, and one merged without a Git login says to connect one", async ({ page, server, ada, pg }) => {
  const { sid } = await githubSession(server, ada);
  const landing = pushed(pg, server, sid, "mend/fix-cart");
  const pull = openPull(pg, server, sid, landing, 42, { methods: "squash", head: HEAD });
  await signIn(page, server, ada);
  await changeTab(page, server, sid);
  const item = page.getByRole("listitem").filter({ has: page.getByRole("link", { name: /#42/ }) });
  // No Git login for github.com: the server's refusal, and the way to fix it.
  await item.getByRole("button", { name: "Merge #42…" }).click();
  await page.getByRole("alertdialog").getByRole("button", { name: "Merge #42" }).click();
  await expect(item.getByRole("alert")).toContainText("Connect a Git login first.");
  // Closed on GitHub since the page read it: the server says it isn't open, and the list reads it again.
  pg.sql(server.db, `UPDATE pull_requests SET state = 'closed' WHERE id = '${pull}'`);
  await item.getByRole("button", { name: "Merge #42…" }).click();
  await page.getByRole("alertdialog").getByRole("button", { name: "Merge #42" }).click();
  await expect(item).toContainText("Closed");
  await expect(item.getByRole("button", { name: /Merge #42/ })).toHaveCount(0);
});

test("why the last merge wasn't done stays beside the state, and only the owner is offered a merge", async ({ page, server, ada, pg }) => {
  const { sid } = await githubSession(server, ada);
  const landing = pushed(pg, server, sid, "mend/fix-cart");
  openPull(pg, server, sid, landing, 42, { methods: "squash", head: HEAD, mergeWhy: 'GitHub won\'t merge it yet: Required status check "ci" is expected.' });
  await signIn(page, server, ada);
  await changeTab(page, server, sid);
  const item = page.getByRole("listitem").filter({ has: page.getByRole("link", { name: /#42/ }) });
  await expect(item).toContainText('Not merged: GitHub won\'t merge it yet: Required status check "ci" is expected.');
  await expect(item.getByRole("button", { name: "Merge #42…" })).toBeEnabled();
});

test("a GitLab merge request reads as one: its number, its forge, the ways it allows in their words; what a read met shows, and Merge stays on", async ({ page, server, ada, pg }) => {
  const { sid } = await githubSession(server, ada, false, "https://gitlab.com/acme/checkout.git");
  const landing = pushed(pg, server, sid, "mend/fix-cart");
  const pull = openPull(pg, server, sid, landing, 12, { forge: "gitlab", methods: "merge,squash", head: HEAD });
  pushed(pg, server, sid, "mend/fix-tax");
  await signIn(page, server, ada);
  await changeTab(page, server, sid);
  await expect(page.getByRole("heading", { name: "Merge requests" })).toBeVisible();
  // The project's forge is known from the one it has: the next is offered by its noun.
  await expect(page.getByRole("button", { name: "Open a merge request…" })).toBeVisible();
  const item = page.getByRole("listitem").filter({ has: page.getByRole("link", { name: /!12/ }) });
  await expect(item.getByRole("link", { name: /!12 Take the discount off before tax/ })).toHaveAccessibleName(/opens GitLab in a new tab/);
  // The ways in the server's words: on GitLab a squash makes a merge commit too.
  await expect(item.getByRole("radio", { name: "With a merge commit" })).toBeVisible();
  await item.getByRole("radio", { name: "Squashed into one commit, then a merge commit" }).click();
  await item.getByRole("button", { name: "Merge !12…" }).click();
  await expect(page.getByRole("alertdialog", { name: "Merge !12 into main?" })).toContainText("goes into main on GitLab, squashed into one commit, then a merge commit, as its head 4f1c2d9 was when you looked.");
  await page.getByRole("alertdialog").getByRole("button", { name: "Cancel" }).click();
  // What a read of GitLab met shows; Merge stays on, as the server reads it again before it merges.
  pg.sql(server.db, `UPDATE pull_requests SET why = 'the server could not reach GitLab: read again in 30 s' WHERE id = '${pull}'`);
  appendEvent(pg, server, sid, "", "pull_request.changed", { pull_request: pull, forge: "gitlab", state: "open", head: "mend/fix-cart", base: "main", number: 12, url: "https://gitlab.com/acme/checkout/-/merge_requests/12" });
  await expect(item).toContainText("The server could not reach GitLab: read again in 30 s.");
  await expect(item.getByRole("button", { name: "Merge !12…" })).toBeEnabled();
});

test("someone's push to the branch since the session's landing shows on the row and in the confirmation, and Merge stays on", async ({ page, server, ada, pg }) => {
  const { sid } = await githubSession(server, ada, false, "https://gitlab.com/acme/checkout.git");
  const landing = pushed(pg, server, sid, "mend/fix-cart");
  // Its head on GitLab isn't the commit the landing pushed: the server works out what that means each time it's shown.
  openPull(pg, server, sid, landing, 12, { forge: "gitlab", methods: "merge", head: MOVED });
  await signIn(page, server, ada);
  await changeTab(page, server, sid);
  const item = page.getByRole("listitem").filter({ has: page.getByRole("link", { name: /!12/ }) });
  await expect(item).toContainText("someone pushed to the branch since");
  await item.getByRole("button", { name: "Merge !12…" }).click();
  const dialog = page.getByRole("alertdialog", { name: "Merge !12 into main?" });
  await expect(dialog).toContainText("someone pushed to the branch since");
  await expect(dialog.getByRole("button", { name: "Merge !12" })).toBeEnabled();
});
