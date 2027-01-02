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

/**
 * The first of `names` the page shows as a link, a button or a tab, tapped: what a person would
 * find. A page still loading gets a while to show one, as a person waits for it.
 */
const tap = async (page: Page, ...names: ReadonlyArray<string | RegExp>) => {
  const until = Date.now() + 15_000;
  for (;;) {
    for (const name of names) {
      for (const role of ["link", "button", "tab"] as const) {
        // A name as written, exactly; a pattern for one that carries a count ("Change · 1 file").
        const el = typeof name === "string" ? page.getByRole(role, { name, exact: true }) : page.getByRole(role, { name });
        if ((await el.count()) > 0 && (await el.first().isVisible())) {
          await el.first().click();
          return name;
        }
      }
    }
    if (Date.now() > until) throw new Error(`none of ${names.join(", ")} is on the page`);
    await page.waitForTimeout(250); // wait: a page still loading, looked at again
  }
};

/** To a new session's form by the page's own ways. */
const toNewSession = async (page: Page) => {
  for (let i = 0; i < 5; i++) {
    if ((await page.getByLabel("The first prompt").count()) > 0) return;
    await tap(page, "New session", "Back to Projects", "Back to Settings", "Back to app", "Back", "Inbox");
  }
  throw new Error("no way to a new session");
};

const signIn = async (page: Page, login: string, password: string) => {
  await page.goto(`${url}/`);
  await page.getByLabel("Login").fill(login);
  await page.getByLabel("Password", { exact: true }).fill(password);
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.waitForURL((u) => !u.pathname.startsWith("/sign-in"));
};

test("the console walked as a person, on a real node", async ({ browser }) => {
  test.setTimeout(1_200_000);
  const context = () => browser.newContext({ viewport: { width: 1280, height: 800 }, colorScheme: "light", locale: "en-GB", timezoneId: "UTC" });

  // The owner invites someone.
  const adaCtx = await context();
  const ada = await adaCtx.newPage();
  await signIn(ada, owner, ownerPassword);
  await tap(ada, "Settings");
  await tap(ada, "People");
  await tap(ada, "Invite someone");
  await ada.getByLabel("Note (for you)").fill("Bea, for the checkout app");
  await tap(ada, "Make the link");
  const link = (await ada.getByRole("group", { name: "A link shown once" }).getByText(/\/join#/).textContent())?.trim() ?? "";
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
  await tap(bea, "Go to Projects", "Projects");
  await tap(bea, "Add project…");
  await bea.getByLabel("Name").fill("checkout");
  await bea.getByLabel("Repository").fill(repo);
  await bea.getByRole("button", { name: "Add project", exact: true }).click();
  await expect(bea.getByRole("heading", { name: "checkout", level: 1 })).toBeVisible();
  await look(bea, "bea-project");

  // A session, as the page leads: Claude Code, the agent that asks.
  await toNewSession(bea);
  await bea.getByRole("button", { name: "Claude Code" }).click();
  await look(bea, "bea-new-session");
  // Its login, and a Git login for the forge, from where the page sends her.
  await tap(bea, "connect a login");
  await tap(bea, "Connect Claude Code…");
  await tap(bea, "Setup token");
  await bea.getByLabel("Setup token").fill("sk-ant-oat01-made-up-for-the-walk-0001");
  await tap(bea, "Connect login");
  await expect(bea.getByText(/A setup token ending 0001/)).toBeVisible();
  await tap(bea, "Connect GitHub…");
  await bea.getByLabel("Host (optional)").fill(forge);
  await bea.getByLabel("Personal access token").fill(token);
  await tap(bea, "Connect login");
  await expect(bea.getByText(/a token ending 0001/)).toBeVisible({ timeout: 30_000 });
  await look(bea, "bea-logins");
  await lookDark(bea, "bea-logins");

  // The session.
  await toNewSession(bea);
  await bea.getByRole("button", { name: "Claude Code" }).click();
  await bea.getByLabel("The first prompt").fill("The cart total ignores quantities. Before you fix it, ask me which colour the total should be.");
  await tap(bea, "Start session");
  await bea.waitForURL((u) => u.pathname.startsWith("/s/"));
  const session = bea.url();
  await look(bea, "bea-session-started");
  // What the agent asks, answered.
  const card = bea.getByRole("region").filter({ hasText: "Which colour?" }).first();
  await expect(bea.getByText("Which colour?").first()).toBeVisible({ timeout: 300_000 });
  await look(bea, "bea-question");
  await lookDark(bea, "bea-question");
  await card.getByText("blue", { exact: true }).first().click();
  await tap(bea, "Send answer", "Answer", "Send", "Reply");
  await expect(bea.getByText(/Completed|finished its turn/).first()).toBeVisible({ timeout: 300_000 });
  await look(bea, "bea-turn-done");

  // The change, the saves, a terminal.
  await tap(bea, /^Change\b/);
  await expect(bea.getByText("changes.txt").first()).toBeVisible({ timeout: 120_000 });
  await look(bea, "bea-change");
  await lookDark(bea, "bea-change");
  await tap(bea, "Saves");
  await look(bea, "bea-saves");
  await tap(bea, "Terminal");
  await tap(bea, "Open a terminal");
  const rows = bea.locator("iframe[title^=Terminal]:visible").contentFrame().locator(".xterm-rows");
  await rows.waitFor({ timeout: 60_000 });
  await bea.locator("iframe[title^=Terminal]:visible").contentFrame().locator(".xterm-helper-textarea").focus();
  await bea.keyboard.type("git status --short");
  await bea.keyboard.press("Enter");
  await expect(rows).toContainText("changes.txt", { timeout: 60_000 });
  await look(bea, "bea-terminal");

  // Landed on a branch, then as a pull request.
  await tap(bea, /^Change\b/);
  await bea.getByLabel("Branch").fill("cart-total");
  await tap(bea, "Land");
  await expect(bea.getByText(/mend\/cart-total/).first()).toBeVisible({ timeout: 180_000 });
  await look(bea, "bea-landing");
  // What the landing waits on, as a person finds it: the session says "Waiting on you", so the
  // conversation, and whatever it asks answered as offered.
  await tap(bea, "Conversation");
  await bea.waitForTimeout(3000); // wait: a walk, reading what comes
  await look(bea, "bea-landing-conversation");
  for (const name of ["Allow", "Use my login", "Yes", "Land it", "Approve", "Publish"]) {
    const b = bea.getByRole("button", { name, exact: true });
    if ((await b.count()) > 0 && (await b.first().isVisible())) {
      await b.first().click();
      await look(bea, "bea-landing-answered");
      break;
    }
  }
  await tap(bea, /^Change\b/);
  // The landing done: a pull request can be asked for.
  await bea.getByRole("button", { name: /^Open a pull/ }).waitFor({ timeout: 240_000 }).catch(() => {});
  await look(bea, "bea-landed");
  // A forge Mend can't name (the stand-in's host) is asked "a pull or merge request".
  await tap(bea, /^Open a pull/);
  await look(bea, "bea-pull-request-form");
  await tap(bea, "Ask for it");
  await expect(bea.getByText(/Pull request|#\d+/).first()).toBeVisible({ timeout: 180_000 });
  await look(bea, "bea-pull-request");
  await lookDark(bea, "bea-pull-request");

  // The tab closed in the middle of a turn.
  await tap(bea, "Conversation");
  await bea.getByLabel("Message to the agent").fill("Now make the total round to whole cents, and explain it in a long reply.");
  await bea.keyboard.press("Control+Enter");
  await beaCtx.close();

  // The next day, on her phone.
  const phoneCtx = await browser.newContext({ viewport: { width: 390, height: 844 }, colorScheme: "light", locale: "en-GB", timezoneId: "UTC", isMobile: true, hasTouch: true });
  const phone = await phoneCtx.newPage();
  await signIn(phone, "bea", beaPassword);
  await look(phone, "phone-home");
  // Her session, found in the inbox: a group opened first if that's the only way to it.
  const title = phone.getByRole("link", { name: /The cart total ignores quantities/ }).first();
  if (!(await title.isVisible().catch(() => false))) {
    for (const group of ["Done", "Running", "Waiting on you", "Failed", "Stopped"]) {
      const b = phone.getByRole("button", { name: new RegExp(`^${group}`) }).first();
      if ((await b.count()) > 0 && (await b.isVisible())) await b.click();
      if (await title.isVisible().catch(() => false)) break;
    }
  }
  await look(phone, "phone-inbox");
  await title.click();
  await phone.waitForURL((u) => u.pathname === new URL(session).pathname);
  await expect(phone.getByText(/Completed|finished its turn|Running/).first()).toBeVisible({ timeout: 300_000 });
  await look(phone, "phone-session");
  await tap(phone, /^Change\b/);
  await look(phone, "phone-change");
  await phoneCtx.close();
  await adaCtx.close();
});
