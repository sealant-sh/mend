import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { expect, type FrameLocator, type Page, test } from "@playwright/test";

/**
 * The console's terminal on a real shell, in a Docker workspace on a real node: typed, its output
 * read back, coloured, resized, and a full-screen program run and left, in the light and the dark
 * and on a phone with its keyboard open. The Blood test `console_node_e2e_tests.blood` starts the
 * server, the node and the workspace, and names them here; the pictures are this test's
 * by-product, kept by CI a short while. Everything in them is made up: the person, the project, its
 * repository. Nothing of the environment is printed.
 */

const need = (name: string): string => {
  const v = process.env[name];
  if (v === undefined || v === "") throw new Error(`${name} is not set: this run is the Blood test console_node_e2e_tests.blood's, which starts the server and the node`);
  return v;
};
const url = need("MEND_E2E_NODE_URL");
const login = need("MEND_E2E_NODE_LOGIN");
const password = need("MEND_E2E_NODE_PASSWORD");
const session = need("MEND_E2E_NODE_SESSION");
/** A directory the Blood test and this run meet in: `restart` asks it to start the server again, `restarted` says it did. */
const signals = need("MEND_E2E_NODE_SIGNALS");

const shots = join(dirname(fileURLToPath(import.meta.url)), "..", ".out", "node");
mkdirSync(shots, { recursive: true });
const shot = (page: Page, name: string) => page.screenshot({ path: join(shots, `${name}.png`) });

const shown = (page: Page): FrameLocator => page.locator("iframe[title^=Terminal]:visible").contentFrame();
const rows = (page: Page) => shown(page).locator(".xterm-rows");

/** A line typed into the shell. */
const run = async (page: Page, line: string) => {
  await shown(page).locator(".xterm-helper-textarea").focus();
  await page.keyboard.type(line);
  await page.keyboard.press("Enter");
};

/** A mark the shell prints once what came before it ran: `printf '%s-%s\n' a b` prints `a-b`, which the typed line doesn't hold. */
const mark = async (page: Page, a: string, b: string) => {
  await run(page, `printf '%s-%s\\n' ${a} ${b}`);
  try {
    await expect(rows(page)).toContainText(`${a}-${b}`);
  } catch (e) {
    // It never came: whether one more Enter frees it says where the first one was lost.
    await page.keyboard.press("Enter");
    const freed = await expect(rows(page))
      .toContainText(`${a}-${b}`, { timeout: 15_000 })
      .then(() => true)
      .catch(() => false);
    throw new Error(`${a}-${b} never came after its Enter; one more Enter ${freed ? "freed it" : "did not free it"}`, { cause: e });
  }
};

/**
 * Back at the shell's prompt after a full-screen program: its screen gone, and the last line the
 * prompt. A program that gives the terminal back drops what was typed ahead (vi does), so nothing
 * is typed before.
 */
const atPrompt = async (page: Page, gone: string) => {
  await expect(rows(page)).not.toContainText(gone);
  await expect
    .poll(async () => {
      const lines = (await rows(page).locator(":scope > div").allTextContents()).map((l) => l.trimEnd()).filter((l) => l !== "");
      return lines.at(-1)?.endsWith("$") ?? false;
    })
    .toBe(true);
};

/**
 * Where the terminal's rows are drawn, and everything that could have moved them: in the frame,
 * each element scrolled, the rows', screen's and accessibility rows' boxes; in the page, the
 * iframe's box and each element scrolled.
 */
const placeOf = async (page: Page) => {
  const frame = await shown(page)
    .locator("body")
    .evaluate(() => {
      const box = (s: string) => {
        const r = document.querySelector(s)?.getBoundingClientRect();
        return r === undefined ? null : { left: r.left, right: r.right, width: r.width };
      };
      const all = [document.documentElement, document.body, ...document.querySelectorAll<HTMLElement>("body *")];
      const scrolled = all.filter((e) => e.scrollLeft !== 0 || e.scrollTop !== 0).map((e) => `${e.tagName.toLowerCase()}${e.id === "" ? "" : `#${e.id}`}.${[...e.classList].join(".")} ${e.scrollLeft},${e.scrollTop}`);
      const a11yRight = Math.max(0, ...[...document.querySelectorAll(".xterm-accessibility-tree > div")].map((d) => d.getBoundingClientRect().right));
      return {
        width: innerWidth,
        firstLeft: document.querySelector(".xterm-rows > div")?.getBoundingClientRect().left ?? -1,
        screenRight: document.querySelector(".xterm-screen")?.getBoundingClientRect().right ?? Number.POSITIVE_INFINITY,
        rows: box(".xterm-rows"),
        screen: box(".xterm-screen"),
        accessibility: box(".xterm-accessibility"),
        a11yRight,
        htmlScrollWidth: document.documentElement.scrollWidth,
        scrolled,
      };
    });
  const outer = await page.evaluate(() => {
    const f = document.querySelector("iframe[title^=Terminal]:not(.invisible)")?.getBoundingClientRect();
    const all = [document.documentElement, document.body, ...document.querySelectorAll<HTMLElement>("body *")];
    return { iframe: f === undefined ? null : { left: f.left, width: f.width }, scrolled: all.filter((e) => e.scrollLeft !== 0).map((e) => `${e.tagName.toLowerCase()}.${[...e.classList].slice(0, 3).join(".")} ${e.scrollLeft}`) };
  });
  return { frame, outer };
};

/** The terminal's columns, as the shell reads them from its PTY. */
const columns = async (page: Page, tag: string): Promise<number> => {
  await run(page, `printf '${tag}-%s-cols\\n' "$(tput cols)"`);
  const re = new RegExp(`${tag}-(\\d+)-cols`);
  await expect(rows(page)).toContainText(re);
  const m = re.exec((await rows(page).textContent()) ?? "");
  return Number(m?.[1] ?? "0");
};

/** The terminal drawn in the light or the dark: the frame's page takes the theme's background. */
const themed = async (page: Page, scheme: "light" | "dark") => {
  await page.emulateMedia({ colorScheme: scheme });
  await expect
    .poll(async () => {
      const bg = await shown(page)
        .locator("body")
        .evaluate((b) => getComputedStyle(b).backgroundColor);
      const [r = 0, g = 0, bl = 0] = (bg.match(/\d+/g) ?? []).map(Number);
      return r + g + bl > 382 ? "light" : "dark";
    })
    .toBe(scheme);
  // The console's own colours too, once their transitions end: a picture taken while they change
  // catches its controls part-way between the themes.
  await page.waitForFunction((dark) => document.documentElement.classList.contains("dark") === dark, scheme === "dark");
  await page.waitForFunction(() => document.getAnimations().every((a) => a.playState !== "running"));
};

test("the console's terminal on a real shell: typed, read back, coloured, resized, a full-screen program run and left", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.emulateMedia({ colorScheme: "light" });
  await page.goto(`${url}/sign-in`);
  await page.getByLabel("Login").fill(login);
  await page.getByLabel("Password", { exact: true }).fill(password);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByRole("link", { name: "Home" })).toBeVisible();
  await page.goto(`${url}/s/${session}`);
  await page.getByRole("tab", { name: "Terminal" }).click();
  await page.getByRole("button", { name: "Open a terminal" }).click();

  // Wait for the shell prompt so keystrokes aren't sent before the terminal WebSocket connects.
  await expect(rows(page)).toContainText("$", { timeout: 60_000 });

  // Typed, run by the shell in the repository as the agent's user, and read back.
  await mark(page, "ready", "1");
  await run(page, "pwd; id -un");
  await expect(rows(page)).toContainText("/workspace/repo");
  await expect(rows(page)).toContainText("agent");

  // Coloured output: a listing and a diff, drawn in the terminal's own colours.
  await run(page, "printf 'export const total = (items) => items.reduce((n, i) => n + i.price * i.qty, 0);\\n' > src/cart.ts");
  await run(page, "clear; ls --color=always -l src scripts; git --no-pager diff --color=always");
  await mark(page, "shown", "2");
  await expect(rows(page)).toContainText("build.sh");
  await expect(rows(page)).toContainText("+export const total");
  expect(await shown(page).locator(".xterm-rows span[class*='xterm-fg-']").count()).toBeGreaterThan(0);
  await themed(page, "light");
  await shot(page, "terminal-colours-light-1280");
  await themed(page, "dark");
  await shot(page, "terminal-colours-dark-1280");

  // Resized: the window narrower, the PTY with it.
  const wide = await columns(page, "wide");
  await page.setViewportSize({ width: 900, height: 700 });
  await expect.poll(() => columns(page, `narrow${Date.now() % 1000}`)).toBeLessThan(wide);
  const narrow = await placeOf(page);
  expect(narrow.frame.firstLeft, `900: ${JSON.stringify(narrow)}`).toBeGreaterThanOrEqual(8);
  expect(narrow.frame.screenRight, `900: ${JSON.stringify(narrow)}`).toBeLessThanOrEqual(narrow.frame.width);
  await page.setViewportSize({ width: 1280, height: 800 });
  await expect.poll(() => columns(page, `wide${Date.now() % 1000}`)).toBe(wide);
  const back = await placeOf(page);
  expect(back.frame.firstLeft, `1280 again: ${JSON.stringify(back)}`).toBeGreaterThanOrEqual(8);
  expect(back.frame.screenRight, `1280 again: ${JSON.stringify(back)}`).toBeLessThanOrEqual(back.frame.width);

  // A full-screen program the image has, run and left: top, on the alternate screen, then q.
  await run(page, "top -d 1");
  await expect(rows(page)).toContainText("load average");
  await shot(page, "terminal-top-dark-1280");
  await shown(page).locator(".xterm-helper-textarea").focus();
  await page.keyboard.press("q");
  await atPrompt(page, "load average");
  await mark(page, "after", "top");

  // And vi, in the light: a file open, then :q! back to the shell.
  await themed(page, "light");
  await run(page, "vi src/cart.ts");
  await expect(rows(page)).toContainText('"src/cart.ts"');
  await shot(page, "terminal-vi-light-1280");
  await shown(page).locator(".xterm-helper-textarea").focus();
  await page.keyboard.press("Escape");
  await page.keyboard.type(":q!");
  await page.keyboard.press("Enter");
  await atPrompt(page, '"src/cart.ts"');
  await mark(page, "after", "vi");

  // Left and come back: the session left, its terminal runs on without a window; back on the
  // session's Terminal tab, the console attaches to it again, its screen replayed, and it takes keys.
  await run(page, "clear; printf '%s-%s\\n' left here");
  await expect(rows(page)).toContainText("left-here");
  await page.getByRole("link", { name: "Home" }).click();
  await expect(page.getByRole("tab", { name: "Terminal" })).toHaveCount(0);
  await page.goto(`${url}/s/${session}`);
  await page.getByRole("tab", { name: "Terminal" }).click();
  await expect(page.getByRole("list", { name: "Terminals" }).getByRole("button", { name: /^Terminal 1/ })).toBeVisible();
  await expect(rows(page)).toContainText("left-here");
  await mark(page, "back", "again");

  // The server started again while the terminal is open (the Blood test does it when asked): the
  // line drops, comes back by itself with the screen as it was, and the same shell takes keys,
  // with no click.
  await run(page, "clear; printf '%s-%s\\n' before restart");
  await expect(rows(page)).toContainText("before-restart");
  writeFileSync(join(signals, "restart"), "\n");
  await expect.poll(() => existsSync(join(signals, "restarted")), { timeout: 120_000 }).toBe(true);
  await expect(page.getByRole("status").filter({ hasText: "Terminal 1: reconnected." })).toBeAttached({ timeout: 60_000 });
  await expect(page.getByText("Connection lost. Reconnecting…", { exact: true })).toHaveCount(0);
  await expect(rows(page)).toContainText("before-restart");
  await mark(page, "after", "restart");

  // A phone, its keyboard open: the page shortened as a keyboard shortens it, the key row above.
  await page.setViewportSize({ width: 390, height: 844 });
  await run(page, "clear; git --no-pager log --oneline --color=always -3");
  await mark(page, "phone", "3");
  await page.setViewportSize({ width: 390, height: 500 });
  await expect(page.getByRole("button", { name: "Ctrl+C" })).toBeInViewport();
  await shot(page, "terminal-phone-keyboard-390");
  // Where the rows are: the first column at or past the frame's 8 px padding, the last inside it.
  // What the frame and the page hold beside it goes in a file by the picture, to read if they move.
  const place = await placeOf(page);
  writeFileSync(join(shots, "terminal-phone-keyboard-390.txt"), `${JSON.stringify(place, null, 2)}\n`);
  expect(place.frame.firstLeft, JSON.stringify(place)).toBeGreaterThanOrEqual(8);
  expect(place.frame.screenRight, JSON.stringify(place)).toBeLessThanOrEqual(place.frame.width);

  // Ended by its ×: the shell goes, in words.
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.getByRole("button", { name: "End Terminal 1" }).click();
  await expect(page.getByRole("button", { name: "Open a terminal" })).toBeVisible();
});
