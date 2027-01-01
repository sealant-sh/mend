import type { Page, Route } from "@playwright/test";

import { invite, signInAs } from "./api.ts";
import { expect, expectAccessible, test } from "./fixtures.ts";
import { machineNamed, madeUpPassword, type Person, type Server } from "./rig.ts";

/**
 * The two choices on a session's saves that lose work: discarding a workspace's unsaved work, and
 * going on after a save lost part of what it needs. The rig runs no machine and its store loses
 * nothing, so a kept workspace and a lost save can't happen here: `/saves`, `/discard` and
 * `/recover` are answered by the test as the server answers (their server side is
 * `removal_e2e_tests.blood` and `recover_e2e_tests.blood`), and what is checked is the page: the
 * server's words shown as they come, the code sent back, the typed word, and the ways out.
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
  const made = await op.post<{ id: string }>("/sessions", { project_id: project.body.id, title: "Fix the cart total" });
  return { op, sid: made.body.id };
};

const json = (r: Route, status: number, body: unknown) => r.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });

const LOST_1 = "What this workspace on mac-mini did after its last save, at 14:05 UTC, is nowhere else: discarding it loses that for good.";
const LOST_2 = "What this workspace on mac-mini did after its last save, at 14:21 UTC, is nowhere else: discarding it loses that for good.";

test("discarding a kept workspace's work shows the server's words, asks for the typed word, and reads them again when they changed", async ({ page, server, ada }) => {
  const { sid } = await session(server, ada);
  await page.route(
    (url) => url.pathname === `/sessions/${sid}/saves`,
    (r) => json(r, 200, { state: "live", label: "saving as it goes", last_secs: 60, workspaces: [{ node: "3c1e9a7b-2f4d-4b8e-9a6c-5d7e8f9a0b1c", machine: "mac-mini", workspace: "s-old-1", inc: 1, label: "kept", words: "kept: not confirmed saved", can: ["discard"] }] }),
  );
  const asked: unknown[] = [];
  // The workspace's evidence moves on once its first code is sent: that code no longer stands, and
  // the preview after says what discarding loses now, with a code of its own.
  let moved = false;
  await page.route(
    (url) => url.pathname === `/sessions/${sid}/discard`,
    (r) => {
      const body = r.request().postDataJSON() as { confirm?: string };
      asked.push(body);
      if (body.confirm === "a1b2c3") {
        moved = true;
        return json(r, 409, { error: "changed", message: "the workspace changed since its preview" });
      }
      if (body.confirm === "d4e5f6") return json(r, 200, { result: "discarded", node: "3c1e9a7b-2f4d-4b8e-9a6c-5d7e8f9a0b1c", machine: "mac-mini", workspace: "s-old-1", label: "discarded", lost: LOST_2, code: "d4e5f6" });
      return json(r, 200, { result: "preview", node: "3c1e9a7b-2f4d-4b8e-9a6c-5d7e8f9a0b1c", machine: "mac-mini", workspace: "s-old-1", label: "kept", lost: moved ? LOST_2 : LOST_1, code: moved ? "d4e5f6" : "a1b2c3" });
    },
  );
  await signIn(page, server, ada);
  await page.goto(`${server.url}/s/${sid}`);
  await page.getByRole("tab", { name: "Saves" }).click();
  // A kept workspace that may hold unsaved work is part of the answer to "is my work safe?".
  await expect(page.getByRole("tabpanel", { name: "Saves" }).locator("p").first()).toHaveText("Saved a minute ago, but a workspace kept on mac-mini may hold work that isn't saved.");
  const opener = page.getByRole("button", { name: "Discard…" });
  await opener.click();
  const dialog = page.getByRole("alertdialog", { name: "Discard the work left on mac-mini?" });
  // What is lost, in the server's words as they come: what the record keeps.
  await expect(dialog).toContainText(LOST_1);
  const discard = dialog.getByRole("button", { name: "Discard the work" });
  await expect(discard).toBeDisabled();
  await dialog.getByLabel("Type discard to lose it").fill("Discard");
  await expect(discard).toBeDisabled();
  await expectAccessible(page);
  // Kept: nothing is asked, and the focus is back.
  await dialog.getByRole("button", { name: "Keep it" }).click();
  await expect(opener).toBeFocused();
  expect(asked.filter((a) => (a as { confirm?: string }).confirm !== undefined)).toHaveLength(0);
  await opener.click();
  await page.getByRole("alertdialog").getByLabel("Type discard to lose it").fill("discard");
  await page.getByRole("alertdialog").getByRole("button", { name: "Discard the work" }).click();
  // The code no longer stands: read again, shown again, typed again.
  await expect(page.getByRole("alertdialog").getByRole("alert")).toContainText("What's on that machine changed since this opened.");
  await expect(page.getByRole("alertdialog")).toContainText(LOST_2);
  await expect(page.getByRole("alertdialog").getByLabel("Type discard to lose it")).toHaveValue("");
  await page.getByRole("alertdialog").getByLabel("Type discard to lose it").fill("discard");
  await page.getByRole("alertdialog").getByRole("button", { name: "Discard the work" }).click();
  await expect(page.getByRole("alertdialog")).toHaveCount(0);
  expect(asked).toEqual([{ workspace: "s-old-1", node: "3c1e9a7b-2f4d-4b8e-9a6c-5d7e8f9a0b1c" }, { workspace: "s-old-1", node: "3c1e9a7b-2f4d-4b8e-9a6c-5d7e8f9a0b1c" }, { workspace: "s-old-1", node: "3c1e9a7b-2f4d-4b8e-9a6c-5d7e8f9a0b1c", confirm: "a1b2c3" }, { workspace: "s-old-1", node: "3c1e9a7b-2f4d-4b8e-9a6c-5d7e8f9a0b1c" }, { workspace: "s-old-1", node: "3c1e9a7b-2f4d-4b8e-9a6c-5d7e8f9a0b1c", confirm: "d4e5f6" }]);
});

test("once a discarded workspace leaves the list, focus goes to the next one's button, then to the tab's first sentence", async ({ page, server, ada }) => {
  const { sid } = await session(server, ada);
  const A = "3c1e9a7b-2f4d-4b8e-9a6c-5d7e8f9a0b1c";
  const B = "7d2f4a6c-8e1b-4c3d-9f5a-0b1c2d3e4f5a";
  const kept = (node: string, machine: string) => ({ node, machine, workspace: "s-old-1", inc: 1, label: "kept", words: "kept: not confirmed saved", can: ["discard"] });
  // The server's list loses each workspace once it is discarded, as its row no longer offers it.
  const left = new Set([A, B]);
  await page.route(
    (url) => url.pathname === `/sessions/${sid}/saves`,
    (r) => json(r, 200, { state: "live", label: "saving as it goes", last_secs: 60, workspaces: [kept(A, "mac-mini"), kept(B, "big-box")].filter((w) => left.has(w.node)) }),
  );
  await page.route(
    (url) => url.pathname === `/sessions/${sid}/discard`,
    (r) => {
      const body = r.request().postDataJSON() as { node: string; confirm?: string };
      const machine = body.node === A ? "mac-mini" : "big-box";
      if (body.confirm === undefined) return json(r, 200, { result: "preview", node: body.node, machine, workspace: "s-old-1", label: "kept", lost: LOST_1, code: "a1b2c3" });
      left.delete(body.node);
      return json(r, 200, { result: "discarded", node: body.node, machine, workspace: "s-old-1", label: "discarded", lost: LOST_1 });
    },
  );
  await signIn(page, server, ada);
  await page.goto(`${server.url}/s/${sid}`);
  await page.getByRole("tab", { name: "Saves" }).click();
  const panel = page.getByRole("tabpanel", { name: "Saves" });
  const discardOn = async (machine: string) => {
    await panel.getByRole("listitem").filter({ hasText: `On ${machine}:` }).getByRole("button", { name: "Discard…" }).click();
    const dialog = page.getByRole("alertdialog", { name: `Discard the work left on ${machine}?` });
    await dialog.getByLabel("Type discard to lose it").fill("discard");
    await dialog.getByRole("button", { name: "Discard the work" }).click();
    await expect(page.getByRole("alertdialog")).toHaveCount(0);
  };
  // The first of two: the other's button has the focus, where the gone one was.
  await discardOn("mac-mini");
  await expect(panel.getByRole("listitem").filter({ hasText: "On mac-mini:" })).toHaveCount(0);
  await expect(panel.getByRole("listitem").filter({ hasText: "On big-box:" }).getByRole("button", { name: "Discard…" })).toBeFocused();
  // The only one left: its section goes with it, and the tab's first sentence has the focus.
  await discardOn("big-box");
  await expect(panel.getByRole("heading", { name: "Workspaces kept" })).toHaveCount(0);
  await expect(panel.locator("p").first()).toBeFocused();
});

test("work left behind on two machines, under the one name a session's workspace has, is told apart: each item and its dialog name their own machine, and its discard asks for that machine", async ({ page, server, ada }) => {
  const { sid } = await session(server, ada);
  const A = "3c1e9a7b-2f4d-4b8e-9a6c-5d7e8f9a0b1c";
  const B = "7d2f4a6c-8e1b-4c3d-9f5a-0b1c2d3e4f5a";
  const left = (node: string, machine: string) => ({ workspace: "s-left-1", node, machine, label: "not saved · another workspace took over · workspace kept", unsaved: 2, since_secs: 600, can: ["export", "discard"] });
  await page.route(
    (url) => url.pathname === `/sessions/${sid}/saves`,
    (r) => json(r, 200, { state: "live", label: "saving as it goes", last_secs: 60, stale: [left(A, "mac-mini"), left(B, "big-box")], workspaces: [] }),
  );
  const asked: Array<{ node: string }> = [];
  await page.route(
    (url) => url.pathname === `/sessions/${sid}/discard`,
    (r) => {
      const body = r.request().postDataJSON() as { node: string };
      asked.push(body);
      return json(r, 200, { result: "preview", node: body.node, machine: body.node === A ? "mac-mini" : "big-box", workspace: "s-left-1", label: "kept", lost: LOST_1, code: "a1b2c3" });
    },
  );
  await signIn(page, server, ada);
  await page.goto(`${server.url}/s/${sid}`);
  await page.getByRole("tab", { name: "Saves" }).click();
  const items = page.getByRole("listitem").filter({ hasText: /^Work left on/ });
  await expect(items).toHaveCount(2);
  await expect(items.nth(0)).toContainText("Work left on mac-mini");
  await expect(items.nth(1)).toContainText("Work left on big-box");
  await items.nth(1).getByRole("button", { name: "Discard…" }).click();
  await expect(page.getByRole("alertdialog", { name: "Discard the work left on big-box?" })).toBeVisible();
  await expect.poll(() => asked.map((a) => a.node)).toEqual([B]);
});

test("work left behind offers its export first in the discard dialog", async ({ page, server, ada, pg }) => {
  const { sid } = await session(server, ada);
  const mini = machineNamed(pg, server.db, "mac-mini");
  pg.sql(server.db, `INSERT INTO stale_workspaces (session_id, node_id, workspace, epoch, unsaved) VALUES ('${sid}', '${mini}', 's-left-1', 1, 2)`);
  await page.route(
    (url) => url.pathname === `/sessions/${sid}/discard`,
    (r) => json(r, 200, { result: "preview", node: mini, machine: "mac-mini", workspace: "s-left-1", label: "kept", lost: LOST_1, code: "a1b2c3" }),
  );
  // The server offers discard on a stale workspace later (`can`); the page reads it from `can`.
  await page.route(
    (url) => url.pathname === `/sessions/${sid}/saves`,
    async (r) => {
      const real = await r.fetch();
      const body = (await real.json()) as { stale?: Array<{ can?: string[] }> };
      for (const w of body.stale ?? []) w.can = ["export", "discard"];
      return json(r, 200, body);
    },
  );
  await signIn(page, server, ada);
  await page.goto(`${server.url}/s/${sid}`);
  await page.getByRole("tab", { name: "Saves" }).click();
  await page.getByRole("button", { name: "Discard…" }).click();
  const dialog = page.getByRole("alertdialog");
  await expect(dialog).toContainText("To keep it, export it as a branch instead.");
  // The way that keeps it comes before the way that loses it.
  const keepAt = await dialog.getByRole("button", { name: "Export as a branch" }).boundingBox();
  const loseAt = await dialog.getByRole("button", { name: "Discard the work" }).boundingBox();
  expect(keepAt !== null && loseAt !== null && keepAt.y < loseAt.y).toBe(true);
  await dialog.getByRole("button", { name: "Export as a branch" }).click();
  await expect(page.getByRole("status").filter({ hasText: "Asked: the work goes to" })).toBeVisible();
});

test("work whose export is on its way can't be discarded till it's done, and then the dialog names its branch", async ({ page, server, ada, pg }) => {
  const { sid } = await session(server, ada);
  const mini = machineNamed(pg, server.db, "mac-mini");
  pg.sql(server.db, `INSERT INTO stale_workspaces (session_id, node_id, workspace, epoch, unsaved, export_ask, export_state, export_branch) VALUES ('${sid}', '${mini}', 's-left-1', 1, 2, 1, 'asked', 'mend/export/1a2b3c4d-1')`);
  await page.route(
    (url) => url.pathname === `/sessions/${sid}/saves`,
    async (r) => {
      const real = await r.fetch();
      const body = (await real.json()) as { stale?: Array<{ can?: string[] }> };
      for (const w of body.stale ?? []) w.can = ["export", "discard"];
      return json(r, 200, body);
    },
  );
  await page.route(
    (url) => url.pathname === `/sessions/${sid}/discard`,
    (r) => json(r, 200, { result: "preview", node: mini, machine: "mac-mini", workspace: "s-left-1", label: "kept", lost: LOST_1, code: "a1b2c3" }),
  );
  await signIn(page, server, ada);
  await page.goto(`${server.url}/s/${sid}`);
  await page.getByRole("tab", { name: "Saves" }).click();
  const left = page.getByRole("listitem").filter({ hasText: /^Work left on/ });
  // Asked, not done: the work hasn't left the machine, so discarding would lose it.
  await expect(left).toContainText("An export is on its way. Discard once it's done.");
  await expect(left.getByRole("button", { name: "Discard…" })).toHaveCount(0);
  pg.sql(server.db, `UPDATE stale_workspaces SET export_state = 'exported', export_commit = '4f1c2d9e8b7a' WHERE session_id = '${sid}'`);
  await left.getByRole("button", { name: "Discard…" }).click({ timeout: 15_000 });
  await expect(page.getByRole("alertdialog")).toContainText("Its work is exported to mend/export/1a2b3c4d-1.");
});

test("a preview that comes late never lands in another choice's dialog", async ({ page, server, ada }) => {
  const { sid } = await session(server, ada);
  await page.route(
    (url) => url.pathname === `/sessions/${sid}/saves`,
    (r) => json(r, 200, LOST_SAVE),
  );
  let release: () => void = () => undefined;
  const held = new Promise<void>((r) => {
    release = r;
  });
  let earlierAnswered: () => void = () => undefined;
  const answeredEarlier = new Promise<void>((r) => {
    earlierAnswered = r;
  });
  await page.route(
    (url) => url.pathname === `/sessions/${sid}/recover`,
    async (r) => {
      const body = r.request().postDataJSON() as { choice: string };
      if (body.choice === "earlier") {
        // This one's answer comes late, after the person has moved on to the other choice.
        await held;
        await json(r, 200, { result: "preview", chain: "repo", choice: "earlier", from: 4, n: 4, lost: "EARLIER'S WORDS", code: "beef01" });
        earlierAnswered();
        return;
      }
      return json(r, 200, { result: "preview", chain: "repo", choice: "without", from: 9, lost: "WITHOUT'S WORDS", files: ["src/a.ts"], files_count: 1, code: "c0ffee" });
    },
  );
  await signIn(page, server, ada);
  await page.goto(`${server.url}/s/${sid}`);
  await page.getByRole("tab", { name: "Saves" }).click();
  await page.getByRole("button", { name: /^Go back to the code/ }).click();
  await page.getByRole("alertdialog").getByRole("button", { name: "Not now" }).click();
  await page.getByRole("button", { name: /without the files it can't bring back/ }).click();
  const dialog = page.getByRole("alertdialog", { name: "Go on without 1 file?" });
  await expect(dialog).toContainText("WITHOUT'S WORDS");
  release();
  await answeredEarlier;
  // The late answer has come, and the dialog still says what this choice loses.
  await expect(dialog).toContainText("WITHOUT'S WORDS");
  await expect(dialog).not.toContainText("EARLIER'S WORDS");
});

const LOST_SAVE = {
  state: "live",
  label: "saving as it goes",
  last_secs: 300,
  recover: [{ chain: "repo", n: 9, lost: 1, earlier: [{ chain: "repo", n: 4, kind: "auto", secs: 720 }], can: ["earlier", "without"] }],
};

test("after a lost save, going on without the files it can't bring back lists them, needs no typed word, and can tell the agent", async ({ page, server, ada }) => {
  const { sid } = await session(server, ada);
  let chosen = false;
  await page.route(
    (url) => url.pathname === `/sessions/${sid}/saves`,
    (r) => json(r, 200, chosen ? { state: "live", label: "saving as it goes", last_secs: 5 } : LOST_SAVE),
  );
  const files = Array.from({ length: 3 }, (_, i) => `src/part-${i}.ts`);
  await page.route(
    (url) => url.pathname === `/sessions/${sid}/recover`,
    (r) => {
      const body = r.request().postDataJSON() as { confirm?: string };
      if (body.confirm === "c0ffee") {
        chosen = true;
        return json(r, 200, { result: "chosen", chain: "repo", choice: "without", from: 9, lost: "14 files of the code can't be brought back.", code: "c0ffee" });
      }
      return json(r, 200, { result: "preview", chain: "repo", choice: "without", from: 9, lost: "14 files of the code can't be brought back: what they held was in the part of the store that is lost.", files, files_count: 14, code: "c0ffee" });
    },
  );
  await signIn(page, server, ada);
  await page.goto(`${server.url}/s/${sid}`);
  await page.getByRole("tab", { name: "Saves" }).click();
  const panel = page.getByRole("tabpanel", { name: "Saves" });
  await expect(panel.locator("p").first()).toHaveText("Part of its saves is lost: the store no longer has some of what the code's last save needs. Nothing runs until you choose how to go on.");
  await panel.getByRole("button", { name: "Go on from the code's latest save without the files it can't bring back" }).click();
  const dialog = page.getByRole("alertdialog", { name: "Go on without 14 files?" });
  await expect(dialog).toContainText("what they held was in the part of the store that is lost");
  await expect(dialog.getByRole("list", { name: "Files left out" })).toContainText("src/part-0.ts");
  await expect(dialog.getByRole("list", { name: "Files left out" })).toContainText("and 11 more");
  await expect(dialog).toContainText("It won't know they're gone unless you tell it.");
  // What is missing is lost already: a plain button, no typed word.
  await expect(dialog.getByRole("textbox")).toHaveCount(0);
  await expectAccessible(page);
  await dialog.getByRole("button", { name: "Go on without them" }).click();
  await expect(dialog).toHaveCount(0);
  await panel.getByRole("button", { name: "Tell it in the next prompt" }).click();
  // Into the composer, unsent.
  await expect(page.getByRole("tab", { name: "Conversation" })).toHaveAttribute("aria-selected", "true");
  await expect(page.getByLabel("Message to the agent")).toHaveValue(/couldn't be brought back and are missing now: src\/part-0\.ts, src\/part-1\.ts, src\/part-2\.ts, and 11 more\./);
});

test("going back to an earlier save says what it does, with a plain button; someone else reads that it waits for the owner", async ({ page, server, ada }) => {
  const { op, sid } = await session(server, ada, true);
  await page.route(
    (url) => url.pathname === `/sessions/${sid}/saves`,
    (r) => json(r, 200, LOST_SAVE),
  );
  await page.route(
    (url) => url.pathname === `/sessions/${sid}/recover`,
    (r) => json(r, 200, { result: "preview", chain: "repo", choice: "earlier", from: 4, n: 4, lost: "The code goes back to its save at 13:42 UTC. What was saved of it after that isn't used, and can't be gone back to.", code: "beef01" }),
  );
  await signIn(page, server, ada);
  await page.goto(`${server.url}/s/${sid}`);
  await page.getByRole("tab", { name: "Saves" }).click();
  await page.getByRole("button", { name: "Go back to the code as saved 12 minutes ago, as it went" }).click();
  const dialog = page.getByRole("alertdialog", { name: "Go back to the code as it was 12 minutes ago?" });
  await expect(dialog).toContainText("can't be gone back to");
  await expect(dialog).toContainText("The next workspace starts from that save, and the agent goes on from there.");
  await expect(dialog.getByRole("textbox")).toHaveCount(0);
  await expect(dialog.getByRole("button", { name: "Go on from then" })).toBeEnabled();
  await dialog.getByRole("button", { name: "Not now" }).click();
  // Someone else who sees it: it waits for the owner, with no choices of theirs.
  const link = await invite(op);
  const bea = { login: "bea", password: madeUpPassword() };
  expect((await fetch(`${server.url}/invitations/accept`, { method: "POST", headers: { "Content-Type": "application/json", Origin: server.url }, body: JSON.stringify({ token: link.token, name: "Bea Example", login: bea.login, password: bea.password }) })).status).toBe(201);
  await page.goto("about:blank");
  await page.context().clearCookies();
  await signIn(page, server, bea);
  await page.goto(`${server.url}/s/${sid}`);
  await page.getByRole("tab", { name: "Saves" }).click();
  await expect(page.getByRole("tabpanel", { name: "Saves" }).locator("p").first()).toHaveText("Part of its saves is lost, and nothing runs until Ada Lovelace chooses how to go on.");
  await expect(page.getByRole("button", { name: /Go back to|Go on from/ })).toHaveCount(0);
});
