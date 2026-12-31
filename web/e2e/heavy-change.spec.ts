import type { Page } from "@playwright/test";

import { signInAs } from "./api.ts";
import { expect, test } from "./fixtures.ts";
import type { Person, Server } from "./rig.ts";

/**
 * How a big change draws (the change view): a list of 10,000 files, the most the server lists, and
 * one file's diff of a mebibyte, some 20,000 lines. The server's answers are served by the test, so
 * what is measured is the page's own drawing, timed in the page on every frame, as `heavy.spec.ts`
 * does for the conversation.
 */

const FILES = 10_000;
const LINES = 20_000;

const bigList = () => ({
  checkpoint: 2,
  cut: true,
  files: Array.from({ length: FILES }, (_, i) => ({ path: `src/module-${Math.floor(i / 100)}/file-${i}.ts`, status: "modified", added: 3, removed: 1, binary: false })),
});

const bigDiff = () => {
  const rows = [`diff --git a/src/module-0/file-0.ts b/src/module-0/file-0.ts`, "index 1111111..2222222 100644", "--- a/src/module-0/file-0.ts", "+++ b/src/module-0/file-0.ts", `@@ -1,${LINES / 2} +1,${LINES / 2} @@`];
  for (let n = 0; n < LINES / 2; n += 1) {
    rows.push(`-export const value${n} = compute(${n}, "the old way of doing it, padded");`);
    rows.push(`+export const value${n} = compute(${n}, "the new way of doing it, padded");`);
  }
  return `${rows.join("\n")}\n`;
};

const bigSession = async (server: Server, ada: Person, page: Page) => {
  const op = await signInAs(server, ada);
  const project = await op.post<{ id: string }>("/projects", { name: "checkout", repositories: ["/srv/repos/checkout"] });
  const sid = (await op.post<{ id: string }>("/sessions", { project_id: project.body.id, title: "A big change" })).body.id;
  const list = JSON.stringify(bigList());
  const diff = bigDiff();
  await page.route(
    (url) => url.pathname === `/sessions/${sid}/change`,
    (r) => r.fulfill({ status: 200, contentType: "application/json", body: list }),
  );
  await page.route(
    (url) => url.pathname === `/sessions/${sid}/diff`,
    (r) => r.fulfill({ status: 200, contentType: "text/x-diff", body: diff }),
  );
  return { sid, diffBytes: diff.length };
};

const signIn = async (page: Page, server: Server, ada: Person) => {
  await page.goto(`${server.url}/sign-in`);
  await page.getByLabel("Login").fill(ada.login);
  await page.getByLabel("Password", { exact: true }).fill(ada.password);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByRole("link", { name: "Home" })).toBeVisible();
};

/**
 * Clicks the element `click` finds, and says by the page's clock when `done` first holds, and the
 * longest gap between two frames until a second after: measured in the page alone, while the test
 * asks it nothing (a locator over 30,000 elements would hold the page itself).
 */
const timed = (page: Page, click: string, done: string) =>
  page.evaluate(
    ({ c, d }) =>
      new Promise<{ readonly ms: number; readonly gap: number }>((resolve) => {
        // oxlint-disable-next-line no-new-func
        const find = new Function(`return (${c})`) as () => HTMLElement | null;
        // oxlint-disable-next-line no-new-func
        const holds = new Function(`return (${d})`) as () => boolean;
        const start = performance.now();
        let last = start;
        let gap = 0;
        let at: number | null = null;
        find()?.click();
        // Watched on for a second after it holds: what was drawn is laid out and painted after
        // the frame that first sees it.
        const look = (now: number) => {
          gap = Math.max(gap, now - last);
          last = now;
          if (at === null && holds()) at = now;
          if (at !== null && now - at >= 1_000) resolve({ ms: Math.round(at - start), gap: Math.round(gap) });
          else requestAnimationFrame(look);
        };
        requestAnimationFrame(look);
      }),
    { c: click, d: done },
  );

/** The longest gap between two frames over `ms`, with the page left alone. */
const idle = (page: Page, ms: number) =>
  page.evaluate(
    (span) =>
      new Promise<number>((resolve) => {
        const start = performance.now();
        let last = start;
        let gap = 0;
        const look = (now: number) => {
          gap = Math.max(gap, now - last);
          last = now;
          if (now - start >= span) resolve(Math.round(gap));
          else requestAnimationFrame(look);
        };
        requestAnimationFrame(look);
      }),
    ms,
  );

const report = (said: string) => {
  test.info().annotations.push({ type: "measured", description: said });
  console.log(`heavy: ${said}`);
};

test("a change of 10,000 files, and a diff of a mebibyte, draw without holding the page", async ({ page, server, ada }) => {
  test.setTimeout(240_000);
  await signIn(page, server, ada);
  const { sid, diffBytes } = await bigSession(server, ada, page);
  await page.goto(`${server.url}/s/${sid}`);
  await expect(page.getByRole("tab", { name: "Change" })).toBeVisible();
  const list = await timed(page, `document.getElementById("tab-change")`, `(document.querySelector('[role=tabpanel] p[aria-live]')?.textContent ?? "").startsWith("10000 files") && document.querySelectorAll('section[aria-label]').length > 0`);
  const drawnFiles = await page.locator("section[aria-label]").count();
  // The rest of the list, drawn a part a frame.
  const allFiles = await timed(page, `[...document.querySelectorAll("button")].find((b) => b.textContent === "Show the rest")`, `document.querySelectorAll('section[aria-label]').length === ${FILES}`);
  const filesIdle = await idle(page, 2_000);
  await page.locator("#panel-change").evaluate((el) => el.scrollTo({ top: 0 }));
  const diff = await timed(page, `document.querySelector('section[aria-label] button[aria-expanded]')`, `document.querySelectorAll('[role=group] tr').length > 0`);
  const drawnLines = await page.locator("[role=group] tr").count();
  const allLines = await timed(page, `[...document.querySelectorAll("section[aria-label] button")].find((b) => b.textContent === "Show the rest")`, `document.querySelectorAll('[role=group] tr').length === ${LINES + 1}`);
  const linesIdle = await idle(page, 2_000);
  report(
    `big change: ${FILES} files listed in ${list.ms} ms (longest frame gap ${list.gap} ms, ${drawnFiles} drawn), the rest in ${allFiles.ms} ms (gap ${allFiles.gap} ms), then idle (gap ${filesIdle} ms); ` +
      `a diff of ${Math.round(diffBytes / 1024)} KiB, ${LINES} lines, in ${diff.ms} ms (gap ${diff.gap} ms, ${drawnLines} lines drawn), the rest in ${allLines.ms} ms (gap ${allLines.gap} ms), then idle (gap ${linesIdle} ms)`,
  );
  // At first a part is drawn, and that never holds the page for long.
  expect(drawnFiles).toBe(300);
  expect(drawnLines).toBe(2_000);
  expect(list.gap).toBeLessThan(500);
  expect(diff.gap).toBeLessThan(500);
  expect(list.ms).toBeLessThan(60_000);
  expect(diff.ms).toBeLessThan(60_000);
});

test("the rest of a big list, asked for from the keyboard, is drawn and the focus stays on the page", async ({ page, server, ada }) => {
  await signIn(page, server, ada);
  const { sid } = await bigSession(server, ada, page);
  await page.goto(`${server.url}/s/${sid}`);
  await page.getByRole("tab", { name: "Change" }).click();
  await expect(page.getByText("300 of 10,000 files shown.")).toBeVisible();
  await page.getByRole("button", { name: "Show the rest" }).focus();
  await page.keyboard.press("Enter");
  // Waited for in the page: a locator polling 30,000 elements would hold the very frames that draw them.
  const focused = await page.evaluate(
    (files) =>
      new Promise<string>((resolve) => {
        const look = () => (document.querySelectorAll("section[aria-label]").length === files && document.activeElement?.tagName === "P" ? resolve(document.activeElement.textContent ?? "") : requestAnimationFrame(look));
        requestAnimationFrame(look);
      }),
    FILES,
  );
  expect(focused).toBe("All 10,000 files shown.");
});
