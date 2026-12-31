import type { Page } from "@playwright/test";

import { settle, signInAs } from "./api.ts";
import { nextCheckpoint, sessionWithChange } from "./changes.ts";
import { expect, expectAccessible, test } from "./fixtures.ts";
import type { Person, Server } from "./rig.ts";

/**
 * A session's change: the files of its checkpoint and each file's diff, read by the server's own git
 * from the project's repository (`<repos>/<project>.git`). The rig runs no machine, so the test makes
 * that repository with two commits and gives the session the first as its base and a checkpoint at
 * the second, as the server's checkpoint thread would.
 */

test.use({ keepsChanges: true });

const signIn = async (page: Page, server: Server, ada: Person) => {
  await page.goto(`${server.url}/sign-in`);
  await page.getByLabel("Login").fill(ada.login);
  await page.getByLabel("Password", { exact: true }).fill(ada.password);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByRole("link", { name: "Home" })).toBeVisible();
};

test("a session's change lists its files, and a file's diff is read from the server's repository when it is opened", async ({ page, server, ada, pg, scratch }) => {
  const { sid } = await sessionWithChange(server, ada, pg, scratch);
  await signIn(page, server, ada);
  await page.goto(`${server.url}/s/${sid}`);
  await page.getByRole("tab", { name: /Change/ }).click();
  await expect(page.getByText("3 files, +5 −2")).toBeVisible();
  const cart = page.getByRole("region", { name: "src/cart.ts" });
  await expect(cart).toContainText("+2");
  await expect(page.getByRole("region", { name: "docs/notes.md" })).toBeVisible();
  await expect(page.getByRole("region", { name: "old.txt" })).toBeVisible();
  // Nothing of a file is read until it is opened.
  await expect(cart.getByRole("table")).toHaveCount(0);
  await expectAccessible(page);
  await cart.getByRole("button", { name: /src\/cart\.ts/ }).click();
  await expect(cart.getByRole("row").filter({ hasText: "const net = sum - discount;" })).toBeVisible();
  await expect(cart.getByRole("row").filter({ hasText: "return sum * tax - discount;" })).toContainText("Removed:");
  await expectAccessible(page);
  // The tabs move with the arrow keys.
  await page.getByRole("tab", { name: /Change/ }).press("ArrowLeft");
  await expect(page.getByRole("tab", { name: "Conversation" })).toHaveAttribute("aria-selected", "true");
  await expect(page.getByRole("tab", { name: "Conversation" })).toBeFocused();
});

test("a diff the server is too busy for is read again on its own, and one too large says so", async ({ page, server, ada, pg, scratch }) => {
  const { sid } = await sessionWithChange(server, ada, pg, scratch);
  let busy = 0;
  await page.route(
    (url) => url.pathname === `/sessions/${sid}/diff`,
    async (r) => {
      const path = new URL(r.request().url()).searchParams.get("path");
      if (path === "docs/notes.md") return r.fulfill({ status: 413, contentType: "application/json", body: JSON.stringify({ error: "too_large", message: "the file's diff is past 1 MiB: too large to show" }) });
      if (busy < 2) {
        busy += 1;
        return r.fulfill({ status: 503, headers: { "Retry-After": "1" }, contentType: "application/json", body: JSON.stringify({ error: "busy", message: "the server is making other diffs; try again in a moment" }) });
      }
      return r.continue();
    },
  );
  await signIn(page, server, ada);
  await page.goto(`${server.url}/s/${sid}`);
  await page.getByRole("tab", { name: /Change/ }).click();
  const cart = page.getByRole("region", { name: "src/cart.ts" });
  await cart.getByRole("button", { name: /src\/cart\.ts/ }).click();
  await expect(cart.getByText("The server is busy; reading the diff when it can…")).toBeVisible();
  await expect(cart.getByRole("row").filter({ hasText: "const net = sum - discount;" })).toBeVisible();
  expect(busy).toBe(2);
  await expect(page.getByRole("alert")).toHaveCount(0);
  const notes = page.getByRole("region", { name: "docs/notes.md" });
  await notes.getByRole("button", { name: /docs\/notes\.md/ }).click();
  await expect(notes).toContainText("Too large to show here.");
});

test("a turn that ends while a diff is open keeps the list and the open file, and reads the diff again in place", async ({ page, server, ada, pg, scratch }) => {
  const change = await sessionWithChange(server, ada, pg, scratch);
  const op = await signInAs(server, ada);
  const turn = (await op.post<{ id: string }>(`/sessions/${change.sid}/prompts`, { text: "Round the total" })).body.id;
  await signIn(page, server, ada);
  await page.goto(`${server.url}/s/${change.sid}`);
  await page.getByRole("tab", { name: /Change/ }).click();
  const cart = page.getByRole("region", { name: "src/cart.ts" });
  await cart.getByRole("button", { name: /src\/cart\.ts/ }).click();
  await expect(cart.getByRole("row").filter({ hasText: "const net = sum - discount;" })).toBeVisible();
  // From here on, the page notes it if the list is ever gone or the file closed, however briefly.
  await page.evaluate(() => {
    const w = window as unknown as { mendLost: boolean };
    w.mendLost = false;
    const look = () => {
      const open = document.querySelector('section[aria-label="src/cart.ts"] button[aria-expanded="true"]');
      if (document.querySelectorAll("section[aria-label]").length === 0 || open === null) w.mendLost = true;
    };
    new MutationObserver(look).observe(document.body, { subtree: true, childList: true, attributes: true });
  });
  const top = await cart.evaluate((el) => Math.round(el.getBoundingClientRect().top));
  nextCheckpoint(pg, server, change);
  settle(pg, server, change.sid, turn);
  // The new diff comes into the open file, in place.
  await expect(cart.getByRole("row").filter({ hasText: "const rounded = Math.round(net * tax);" })).toBeVisible();
  await expect(page.getByText("3 files, +6 −2")).toBeVisible();
  expect(await page.evaluate(() => (window as unknown as { mendLost: boolean }).mendLost)).toBe(false);
  await expect(cart.getByRole("button", { name: /src\/cart\.ts/ })).toHaveAttribute("aria-expanded", "true");
  expect(Math.abs((await cart.evaluate((el) => Math.round(el.getBoundingClientRect().top))) - top)).toBeLessThanOrEqual(1);
});

test("a list or a diff that couldn't be read can be tried again, and so can one whose waits are spent", async ({ page, server, ada, pg, scratch }) => {
  const { sid } = await sessionWithChange(server, ada, pg, scratch);
  let listDropped = false;
  await page.route(
    (url) => url.pathname === `/sessions/${sid}/change`,
    (r) => {
      if (listDropped) return r.continue();
      listDropped = true;
      return r.abort("connectionreset");
    },
  );
  let diffs = 0;
  let busy = true;
  await page.route(
    (url) => url.pathname === `/sessions/${sid}/diff`,
    (r) => {
      diffs += 1;
      if (diffs === 1) return r.abort("connectionreset");
      // Then always busy, with no wait asked for: the page's waits are soon spent.
      if (busy) return r.fulfill({ status: 503, headers: { "Retry-After": "0" }, contentType: "application/json", body: JSON.stringify({ error: "busy", message: "the server is making other diffs; try again in a moment" }) });
      return r.continue();
    },
  );
  await signIn(page, server, ada);
  await page.goto(`${server.url}/s/${sid}`);
  await page.getByRole("tab", { name: /Change/ }).click();
  await expect(page.getByText("Mend's server didn't answer.")).toBeVisible();
  await page.getByRole("button", { name: "Try again" }).click();
  await expect(page.getByText("3 files, +5 −2")).toBeVisible();
  await expect(page.getByText("Mend's server didn't answer.")).toHaveCount(0);
  const cart = page.getByRole("region", { name: "src/cart.ts" });
  const name = /src\/cart\.ts/;
  await cart.getByRole("button", { name }).click();
  await expect(cart.getByText("Mend's server didn't answer.")).toBeVisible();
  // Closed and opened again, it is read again: now the server is busy, until the page stops waiting.
  await cart.getByRole("button", { name }).click();
  await cart.getByRole("button", { name }).click();
  await expect(cart.getByText("The server is still busy.")).toBeVisible({ timeout: 30_000 });
  await expect(cart).toContainText("This page waited for it for a while and stopped.");
  await expect(cart).not.toContainText("tries again on its own");
  busy = false;
  await cart.getByRole("button", { name: "Try again" }).click();
  await expect(cart.getByRole("row").filter({ hasText: "const net = sum - discount;" })).toBeVisible();
  await expectAccessible(page);
});

test("a long added line, scrolled sideways, has its row as wide as its text", async ({ page, server, ada, pg, scratch }) => {
  const { sid } = await sessionWithChange(server, ada, pg, scratch);
  // A line far wider than the box, with a tab and wide characters, whose end is marked.
  const long = `\tconst note = "${"合計 ".repeat(20)}${"the total, before tax and after the discount; ".repeat(6)}END-OF-LINE";`;
  const diff = ["diff --git a/src/cart.ts b/src/cart.ts", "--- a/src/cart.ts", "+++ b/src/cart.ts", "@@ -1,2 +1,3 @@", " export const total = 1;", `+${long}`, " };", ""].join("\n");
  await page.route(
    (url) => url.pathname === `/sessions/${sid}/diff`,
    (r) => r.fulfill({ status: 200, contentType: "text/x-diff", body: diff }),
  );
  await signIn(page, server, ada);
  await page.goto(`${server.url}/s/${sid}`);
  await page.getByRole("tab", { name: /Change/ }).click();
  const cart = page.getByRole("region", { name: "src/cart.ts" });
  await cart.getByRole("button", { name: /src\/cart\.ts/ }).click();
  const box = cart.getByRole("group", { name: "Diff of src/cart.ts" });
  await expect(box).toContainText("END-OF-LINE");
  const at = await box.evaluate((g) => {
    g.scrollLeft = g.scrollWidth;
    const td = [...g.querySelectorAll("td")].find((d) => (d.textContent ?? "").includes("END-OF-LINE"));
    const text = td?.lastChild;
    if (td === undefined || text === null || text === undefined) return null;
    const range = document.createRange();
    range.selectNodeContents(text);
    return { text: range.getBoundingClientRect().right, row: (td.closest("tr") as HTMLElement).getBoundingClientRect().right, box: g.getBoundingClientRect().right, wider: g.scrollWidth > g.clientWidth };
  });
  expect(at).not.toBeNull();
  if (at === null) return;
  expect(at.wider).toBe(true);
  // The row's color runs under the whole line, and the line's end comes into the box.
  expect(at.row).toBeGreaterThanOrEqual(at.text - 1);
  expect(at.text).toBeLessThanOrEqual(at.box + 1);
});

test("an open file's header stays at the top while its long diff scrolls under it, and focus rings are drawn inside, where a part doesn't cut them", async ({ page, server, ada, pg, scratch }) => {
  const { sid } = await sessionWithChange(server, ada, pg, scratch);
  const rows = Array.from({ length: 400 }, (_, i) => `+export const line${i} = ${i};`);
  const diff = ["diff --git a/src/cart.ts b/src/cart.ts", "--- a/src/cart.ts", "+++ b/src/cart.ts", "@@ -0,0 +1,400 @@", ...rows, ""].join("\n");
  await page.route(
    (url) => url.pathname === `/sessions/${sid}/diff` && new URL(url).searchParams.get("path") === "src/cart.ts",
    (r) => r.fulfill({ status: 200, contentType: "text/x-diff", body: diff }),
  );
  await signIn(page, server, ada);
  await page.goto(`${server.url}/s/${sid}`);
  await page.getByRole("tab", { name: /Change/ }).click();
  const cart = page.getByRole("region", { name: "src/cart.ts" });
  await cart.getByRole("button", { name: /src\/cart\.ts/ }).click();
  await expect(cart.getByRole("row").filter({ hasText: "export const line399 = 399;" })).toBeAttached();
  // Scrolled well into the diff: the section's top is far above the panel's, and its header stays at it.
  const panel = page.locator("#panel-change");
  const at = await panel.evaluate((p) => {
    const section = p.querySelector('section[aria-label="src/cart.ts"]') as HTMLElement;
    p.scrollTop = section.offsetTop + 2_000;
    const header = section.firstElementChild as HTMLElement;
    return { panel: Math.round(p.getBoundingClientRect().top), section: Math.round(section.getBoundingClientRect().top), header: Math.round(header.getBoundingClientRect().top) };
  });
  expect(at.section).toBeLessThan(at.panel - 1_000);
  expect(Math.abs(at.header - at.panel)).toBeLessThanOrEqual(1);
  // A part paints nothing outside itself, nor does the list past its corners: a ring drawn outside
  // a file's header, or the diff's box, would be cut at a part's edge. They are drawn inside.
  await panel.evaluate((p) => p.scrollTo({ top: 0 }));
  // From the turn picker, the last control before the files, the next is the first file's header.
  await page.getByRole("combobox", { name: "Which change" }).focus();
  await page.keyboard.press("Tab");
  const header = page.getByRole("region", { name: "docs/notes.md" }).getByRole("button", { name: /docs\/notes\.md/ });
  await expect(header).toBeFocused();
  expect(await header.evaluate((el) => getComputedStyle(el).boxShadow)).toContain("inset");
  const box = cart.getByRole("group", { name: "Diff of src/cart.ts" });
  await box.focus();
  await page.keyboard.press("ArrowDown");
  expect(await box.evaluate((el) => getComputedStyle(el).boxShadow)).toContain("inset");
});

test("a session with no checkpoint yet says its change comes when its first turn ends", async ({ page, server, ada }) => {
  const op = await signInAs(server, ada);
  const project = (await op.post<{ id: string }>("/projects", { name: "checkout", repositories: ["/srv/repos/checkout"] })).body.id;
  const sid = (await op.post<{ id: string }>("/sessions", { project_id: project, title: "Nothing yet" })).body.id;
  await signIn(page, server, ada);
  await page.goto(`${server.url}/s/${sid}`);
  await page.getByRole("tab", { name: "Change" }).click();
  await expect(page.getByText("No change yet.")).toBeVisible();
  await expect(page.getByText(/the end of its first turn makes one/i)).toBeVisible();
});

test.describe("a server that keeps no saves", () => {
  test.use({ keepsChanges: false });

  test("says it keeps no saves, offers nothing to try again, and no landing", async ({ page, server, ada }) => {
    const op = await signInAs(server, ada);
    const project = (await op.post<{ id: string }>("/projects", { name: "checkout", repositories: ["/srv/repos/checkout"] })).body.id;
    const sid = (await op.post<{ id: string }>("/sessions", { project_id: project, title: "Fix the cart total" })).body.id;
    await signIn(page, server, ada);
    await page.goto(`${server.url}/s/${sid}`);
    await page.getByRole("tab", { name: "Change" }).click();
    await expect(page.getByText("This server keeps no saves.")).toBeVisible();
    await expect(page.getByText("Mend is busy.")).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Try again" })).toHaveCount(0);
    await expect(page.getByRole("form", { name: "Land this change" })).toHaveCount(0);
  });
});
