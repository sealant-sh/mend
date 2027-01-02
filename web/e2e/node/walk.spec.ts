import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { expect, type Page, test } from "@playwright/test";

/**
 * The web console walked as a person who has never seen the CLI (docs/blood-phase4.md, 4.2a's
 * end), on a real node: the server's owner invites them; they join, add a private project on a
 * forge by its address, connect an agent login and a Git login, start a session, answer what the
 * agent asks, look at the change, the saves and a terminal, land it on a branch and as a pull
 * request, close the tab in the middle of a turn, and come back on a phone. Only what the pages
 * offer: no address typed after the invitation's link, no command line, no docs. The Blood test
 * `console_walk_e2e_tests.blood` starts everything and names it here; a picture and the page's
 * accessibility tree of each step go to `e2e/.out/walk`. Everything in them is made up.
 */

const need = (name: string): string => {
  const v = process.env[name];
  if (v === undefined || v === "") throw new Error(`${name} is not set: this run is console_walk_e2e_tests.blood's, which starts the server, the node and the forge`);
  return v;
};
const url = need("MEND_E2E_NODE_URL");
const owner = need("MEND_E2E_WALK_OWNER");
const repo = need("MEND_E2E_WALK_REPO");
const forge = need("MEND_E2E_WALK_FORGE");
const signals = need("MEND_E2E_WALK_SIGNALS");
const ownerPassword = readFileSync(join(signals, "password"), "utf8").trim();
const token = readFileSync(join(signals, "token"), "utf8").trim();

const out = join(dirname(fileURLToPath(import.meta.url)), "..", ".out", "walk");
mkdirSync(out, { recursive: true });
let step = 0;
/** A picture and the accessibility tree of what the page shows now, named by its step. */
const look = async (page: Page, name: string) => {
  step += 1;
  const w = page.viewportSize()?.width ?? 0;
  const tag = `${String(step).padStart(2, "0")}-${name}-${w}`;
  await page.waitForFunction(() => document.getAnimations().every((a) => a.playState !== "running")).catch(() => {});
  await page.screenshot({ path: join(out, `${tag}.png`), fullPage: true });
  writeFileSync(join(out, `${tag}.aria.yml`), await page.locator("body").ariaSnapshot());
};
/** The same in the dark, then back. */
const lookDark = async (page: Page, name: string) => {
  await page.emulateMedia({ colorScheme: "dark" });
  await page.waitForFunction(() => document.documentElement.classList.contains("dark"));
  await look(page, `${name}-dark`);
  await page.emulateMedia({ colorScheme: "light" });
  await page.waitForFunction(() => !document.documentElement.classList.contains("dark"));
};

const signIn = async (page: Page, login: string, password: string) => {
  await page.goto(`${url}/`);
  await page.getByLabel("Login").fill(login);
  await page.getByLabel("Password", { exact: true }).fill(password);
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.waitForURL((u) => !u.pathname.startsWith("/sign-in"));
};

/** A first prompt as a person writes one: its first line is what the server names the session. */
const PROMPT = "Fix the cart total\n\nIt ignores quantities. Before you fix it, ask me which colour the total should be.";
const TITLE = "Fix the cart total";

test("the console walked as a person, on a real node", async ({ browser }) => {
  test.setTimeout(1_200_000);
  const context = () => browser.newContext({ viewport: { width: 1280, height: 800 }, colorScheme: "light", locale: "en-GB", timezoneId: "UTC" });

  // The owner invites someone.
  const adaCtx = await context();
  const ada = await adaCtx.newPage();
  await signIn(ada, owner, ownerPassword);
  await ada.getByRole("link", { name: "Settings", exact: true }).click();
  await ada.getByRole("link", { name: "People", exact: true }).click();
  await ada.getByRole("button", { name: "Invite someone", exact: true }).click();
  await ada.getByLabel("Note (for you)").fill("Bea, for the checkout app");
  await ada.getByRole("button", { name: "Make the link", exact: true }).click();
  const link = (await ada.getByRole("group", { name: "A link shown once" }).getByText(/\/join#/).textContent())?.trim() ?? "";
  expect(link).toMatch(/\/join#[0-9a-f]{64}$/);
  await look(ada, "owner-invited");

  // Bea joins from the link, having read nothing else.
  const beaCtx = await context();
  const bea = await beaCtx.newPage();
  await bea.goto(link);
  await bea.getByLabel("Your name").fill("Bea Example");
  await bea.getByLabel("Login").fill("bea");
  const beaPassword = "bea's own long password for the walk";
  await bea.getByLabel("Password", { exact: true }).fill(beaPassword);
  await bea.getByLabel("Confirm password").fill(beaPassword);
  await bea.getByRole("button", { name: /^Join/ }).click();
  await bea.waitForURL((u) => !u.pathname.startsWith("/join"));
  await look(bea, "bea-joined");

  // Her team's private repository, by its address.
  await bea.getByRole("link", { name: "Projects", exact: true }).click();
  await bea.getByRole("button", { name: "Add project…", exact: true }).click();
  await bea.getByLabel("Name").fill("checkout");
  await bea.getByLabel("Repository").fill(repo);
  await bea.getByRole("button", { name: "Add project", exact: true }).click();
  await expect(bea.getByRole("heading", { name: "checkout", level: 1 })).toBeVisible();
  // No Git login yet for a private repository: the page says so, with the way to one.
  await expect(bea.getByText("Mend needs a Git login to read its repository.")).toBeVisible();
  await look(bea, "bea-project");

  // A session, as the page leads: Claude Code, the agent that asks; its login first.
  await bea.getByRole("link", { name: "New session", exact: true }).click();
  await bea.getByRole("button", { name: "Claude Code", exact: true }).click();
  await look(bea, "bea-new-session");
  await bea.getByRole("link", { name: "connect a login", exact: true }).click();
  await bea.getByRole("button", { name: "Connect Claude Code…", exact: true }).click();
  await bea.getByLabel("Setup token").fill("sk-ant-oat01-made-up-for-the-walk-0001");
  await bea.getByRole("button", { name: "Connect login", exact: true }).click();
  await expect(bea.getByText(/A setup token ending 0001/)).toBeVisible();
  await bea.getByRole("button", { name: "Connect GitHub…", exact: true }).click();
  await bea.getByLabel("Host (optional)").fill(forge);
  await bea.getByLabel("Personal access token").fill(token);
  await bea.getByRole("button", { name: "Connect login", exact: true }).click();
  await expect(bea.getByText(/a token ending 0001/)).toBeVisible({ timeout: 30_000 });
  await look(bea, "bea-logins");
  await lookDark(bea, "bea-logins");

  // The session.
  await bea.getByRole("link", { name: "Back to app", exact: true }).click();
  await bea.getByRole("link", { name: "New session", exact: true }).click();
  await bea.getByRole("button", { name: "Claude Code", exact: true }).click();
  await bea.getByLabel("The first prompt").fill(PROMPT);
  await bea.getByRole("button", { name: "Start session", exact: true }).click();
  await bea.waitForURL((u) => u.pathname.startsWith("/s/"));
  const session = bea.url();
  await expect(bea.getByRole("heading", { level: 1, name: TITLE })).toBeVisible();
  await look(bea, "bea-session-started");
  // The session's own header: the one that holds its title.
  const header = bea.locator("header").filter({ has: bea.getByRole("heading", { level: 1, name: TITLE }) });
  const row = bea.locator("[data-sidebar=sidebar]").first().getByRole("link", { name: /Fix the cart total/ });
  // What the agent asks: the header and the inbox say it waits on her, within seconds.
  await expect(bea.getByText("Which colour?").first()).toBeVisible({ timeout: 300_000 });
  await expect(header.getByText("Waiting on you", { exact: true })).toBeVisible({ timeout: 10_000 });
  await expect(row).toContainText("Asks you", { timeout: 10_000 });
  await look(bea, "bea-question");
  await lookDark(bea, "bea-question");
  await bea.getByRole("radio", { name: "blue" }).check();
  await bea.getByRole("button", { name: "Send answer", exact: true }).click();
  // Answered: neither says so any more.
  await expect(header.getByText("Waiting on you", { exact: true })).toHaveCount(0, { timeout: 10_000 });
  // Running now, a group the sidebar folds: its row may not be on the page at all. No link of
  // the session's that says it asks is right either way.
  const asks = row.filter({ hasText: "Asks you" });
  await expect(asks).toHaveCount(0, { timeout: 10_000 });
  await expect(header.getByText("Completed", { exact: true })).toBeVisible({ timeout: 300_000 });
  await look(bea, "bea-turn-done");

  // The change, the saves, a terminal.
  const changeTab = bea.getByRole("tab", { name: "Change · 1 file" });
  await changeTab.click();
  await expect(bea.getByText("changes.txt").first()).toBeVisible({ timeout: 120_000 });
  await look(bea, "bea-change");
  await lookDark(bea, "bea-change");
  await bea.getByRole("tab", { name: "Saves", exact: true }).click();
  await look(bea, "bea-saves");
  await bea.getByRole("tab", { name: "Terminal", exact: true }).click();
  await bea.getByRole("button", { name: "Open a terminal", exact: true }).click();
  const frame = bea.locator("iframe[title^=Terminal]:visible").contentFrame();
  const rows = frame.locator(".xterm-rows");
  // Wait for the shell prompt so keystrokes aren't sent before the terminal WebSocket connects.
  await expect(rows).toContainText("$", { timeout: 60_000 });
  await frame.locator(".xterm-helper-textarea").focus();
  await bea.keyboard.type("git status --short");
  await bea.keyboard.press("Enter");
  await expect(rows).toContainText("changes.txt", { timeout: 60_000 });
  await look(bea, "bea-terminal");

  // Landed on a branch: while it lands, nobody is waited on, and the tab keeps its count.
  await changeTab.click();
  await bea.getByLabel("Branch").fill("cart-total");
  await bea.getByRole("button", { name: "Land", exact: true }).click();
  await expect(bea.getByText(/mend\/cart-total/).first()).toBeVisible({ timeout: 60_000 });
  await look(bea, "bea-landing");
  const landing = bea.getByText("Pushed", { exact: true }).first();
  // Each second of the landing, until it pushed: never "Waiting on you" nor "Asks you".
  const until = Date.now() + 180_000;
  while (!(await landing.isVisible())) {
    expect(Date.now(), "the landing pushed within 3 minutes").toBeLessThan(until);
    await expect(header.getByText("Waiting on you", { exact: true })).toHaveCount(0);
    await expect(asks).toHaveCount(0);
    await expect(changeTab).toBeVisible();
    await bea.waitForTimeout(1_000); // wait: each second of the landing, looked at
  }
  await look(bea, "bea-landed");

  // As a pull request. The stand-in's host is no forge Mend can name: "a pull or merge request".
  await bea.getByRole("button", { name: "Open a pull or merge request…", exact: true }).click();
  await look(bea, "bea-pull-request-form");
  await bea.getByRole("button", { name: "Ask for it", exact: true }).click();
  // Where it ends, not a state it passes: the server asks the forge at once, so "Asked of GitHub"
  // can be gone before the page is looked at. Open, under the number the forge gave it.
  const pull = bea.getByRole("listitem").filter({ has: bea.getByRole("link", { name: /^#\d+ / }) });
  await expect(pull.getByText("Open", { exact: true })).toBeVisible({ timeout: 180_000 });
  await look(bea, "bea-pull-request");
  await lookDark(bea, "bea-pull-request");

  // The tab closed in the middle of a turn.
  await bea.getByRole("tab", { name: "Conversation", exact: true }).click();
  await bea.getByLabel("Message to the agent").fill("Now make the total round to whole cents, and explain it in a long reply.");
  await bea.keyboard.press("Control+Enter");
  await expect(bea.getByRole("article", { name: "Turn 2" })).toBeVisible();
  await beaCtx.close();

  // The next day, on her phone: the session to review, and the reply to what she sent.
  const phoneCtx = await browser.newContext({ viewport: { width: 390, height: 844 }, colorScheme: "light", locale: "en-GB", timezoneId: "UTC", isMobile: true, hasTouch: true });
  const phone = await phoneCtx.newPage();
  await signIn(phone, "bea", beaPassword);
  await look(phone, "phone-home");
  const toReview = phone.getByRole("list", { name: "To review" });
  await expect(toReview.getByRole("link", { name: /Fix the cart total/ })).toBeVisible({ timeout: 60_000 });
  await look(phone, "phone-inbox");
  await toReview.getByRole("link", { name: /Fix the cart total/ }).click();
  await phone.waitForURL((u) => u.pathname === new URL(session).pathname);
  await expect(phone.getByRole("article", { name: "Turn 2" })).toContainText("round to whole cents");
  await expect(phone.getByText("Completed", { exact: true })).toBeVisible({ timeout: 300_000 });
  await look(phone, "phone-session");
  await phone.getByRole("tab", { name: /^Change/ }).click();
  await expect(phone.getByText("changes.txt").first()).toBeVisible();
  await look(phone, "phone-change");
  await phoneCtx.close();
  await adaCtx.close();
});
