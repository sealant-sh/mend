import type { Page, WebSocket } from "@playwright/test";

import { appendEvent, invite, signInAs } from "./api.ts";
import { expect, expectAccessible, test } from "./fixtures.ts";
import { madeUpPassword, type Person, type Server } from "./rig.ts";

/**
 * A session's terminal in the console (docs/blood-terminals.md, piece 5), against the server's
 * stand-in shell (`MEND_SERVER_TEST_TERMINALS`): it echoes what is typed, answers a resize with
 * `size R C`, and obeys `:emit N`, `:skip N` and `:end WHY [STATUS]`. What the console sends is read
 * off the WebSocket itself.
 */

test.use({ terminals: true });

// Until #2454 is in blood the server may send a frame after its own close, which Chromium reports.
const AFTER_CLOSE = /Data frame received after close/;

const signIn = async (page: Page, server: Server, who: Pick<Person, "login" | "password">) => {
  await page.goto(`${server.url}/sign-in`);
  await page.getByLabel("Login").fill(who.login);
  await page.getByLabel("Password", { exact: true }).fill(who.password);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByRole("link", { name: "Home" })).toBeVisible();
};

const session = async (server: Server, ada: Person, shared = false) => {
  const op = await signInAs(server, ada);
  const project = (await op.post<{ id: string }>("/projects", { name: "checkout", repositories: ["/srv/repos/checkout"], shared })).body.id;
  const sid = (await op.post<{ id: string }>("/sessions", { project_id: project, title: "Fix the cart total" })).body.id;
  return { op, sid };
};

/** The terminal's frame now shown, and its keyboard's input. */
const shownFrame = (page: Page) => page.locator("iframe[title^=Terminal]:visible").contentFrame();
const typeIn = async (page: Page, text: string) => {
  await shownFrame(page).locator(".xterm-helper-textarea").focus();
  await page.keyboard.type(text);
};

/** What the console sends on the terminal's socket, each frame as text. */
const sent = (page: Page): string[] => {
  const out: string[] = [];
  page.on("websocket", (ws: WebSocket) => {
    if (!ws.url().endsWith("/terminal")) return;
    ws.on("framesent", (f) => out.push(typeof f.payload === "string" ? f.payload : f.payload.toString("latin1")));
  });
  return out;
};

const openOne = async (page: Page, server: Server, sid: string) => {
  await page.goto(`${server.url}/s/${sid}`);
  await page.getByRole("tab", { name: "Terminal" }).click();
  await page.getByRole("button", { name: "Open a terminal" }).click();
  await expect(shownFrame(page).locator(".xterm-rows")).toContainText("size", { timeout: 15_000 });
};

test("only the session's owner is offered a terminal, and it opens in words that say what to know", async ({ page, server, ada }) => {
  const { op, sid } = await session(server, ada, true);
  const link = await invite(op);
  const bea = { login: "bea", password: madeUpPassword() };
  expect((await fetch(`${server.url}/invitations/accept`, { method: "POST", headers: { "Content-Type": "application/json", Origin: server.url }, body: JSON.stringify({ token: link.token, name: "Bea Example", login: bea.login, password: bea.password }) })).status).toBe(201);
  await signIn(page, server, bea);
  await page.goto(`${server.url}/s/${sid}`);
  await expect(page.getByRole("tab", { name: "Conversation" })).toBeVisible();
  await expect(page.getByRole("tab", { name: "Terminal" })).toHaveCount(0);
  await page.goto("about:blank");
  await page.context().clearCookies();
  await signIn(page, server, ada);
  await page.goto(`${server.url}/s/${sid}`);
  await page.getByRole("tab", { name: "Terminal" }).click();
  await expect(page.getByText("The agent runs as the same user and can read what you type here: don't type your own passwords or tokens.")).toBeVisible();
  await expect(page.getByText("Programs you start end when the workspace stops. Files you change in the repository are saved with it.")).toBeVisible();
  await expectAccessible(page);
});

test("a terminal takes what is typed, says its size, and a phone's Ctrl+C reaches the shell", async ({ page, server, ada, watched }) => {
  watched.allow(AFTER_CLOSE);
  const frames = sent(page);
  const { sid } = await session(server, ada);
  await signIn(page, server, ada);
  await openOne(page, server, sid);
  await typeIn(page, "echo hi\r");
  await expect(shownFrame(page).locator(".xterm-rows")).toContainText("echo hi");
  expect(frames.join("")).toContain("echo hi\r");
  // A narrower window: the frame's new size goes as the protocol's resize.
  await page.setViewportSize({ width: 390, height: 844 });
  await expect.poll(() => frames.some((f) => /^\{"t":"resize","rows":\d+,"cols":\d+\}$/.test(f) && JSON.parse(f).cols < 80)).toBe(true);
  // The phone's row: Ctrl+C as ETX, and a sticky Ctrl that makes the next key a control character.
  await page.getByRole("button", { name: "Ctrl+C" }).click();
  await expect.poll(() => frames.includes("\u0003")).toBe(true);
  await page.getByRole("button", { name: "for the next key" }).click();
  await expect(page.getByRole("button", { name: "for the next key" })).toHaveAttribute("aria-pressed", "true");
  await typeIn(page, "d");
  await expect.poll(() => frames.includes("\u0004")).toBe(true);
  await expect(page.getByRole("button", { name: "for the next key" })).toHaveAttribute("aria-pressed", "false");
  await expectAccessible(page);
});

test("a shell's end is said in words, with its status; its last screen stays, and its tab is ended", async ({ page, server, ada, watched }) => {
  watched.allow(AFTER_CLOSE);
  const { sid } = await session(server, ada);
  await signIn(page, server, ada);
  await openOne(page, server, sid);
  await expect(page.getByRole("button", { name: "End Terminal 1" })).toBeVisible();
  await typeIn(page, ":end exit 3\r");
  await expect(page.getByRole("tabpanel").getByText("The shell exited with status 3.", { exact: true })).toBeVisible();
  await expect(page.getByRole("list", { name: "Terminals" }).getByRole("button", { name: /Terminal 1.*ended/ })).toBeVisible();
  await expect(page.getByRole("button", { name: "Close Terminal 1" })).toBeVisible();
  await expect(shownFrame(page).locator(".xterm-rows")).toContainText(":end exit 3");
  await page.getByRole("button", { name: "Open a new terminal" }).click();
  await expect(page.getByRole("list", { name: "Terminals" }).getByRole("button", { name: /^Terminal 2/ })).toHaveAttribute("aria-current", "true");
  await expectAccessible(page);
});

test("a stopped workspace offers no new terminal, only how to start it again", async ({ page, server, ada, pg, watched }) => {
  watched.allow(AFTER_CLOSE);
  const { sid } = await session(server, ada);
  await signIn(page, server, ada);
  await openOne(page, server, sid);
  // The workspace stops: its save settles, and its terminals end.
  pg.sql(server.db, `UPDATE sessions SET save_state = 'saved' WHERE id = '${sid}'`);
  await expect(page.getByRole("button", { name: "New terminal", exact: true })).toBeDisabled();
  await typeIn(page, ":end stopped\r");
  const panel = page.getByRole("tabpanel");
  await expect(panel.getByText("The workspace stopped, so its terminals closed.", { exact: true })).toBeVisible();
  await expect(panel.getByRole("button", { name: "Open a new terminal" })).toHaveCount(0);
  await panel.getByRole("button", { name: "Go to the conversation" }).click();
  await expect(page.getByRole("tab", { name: "Conversation" })).toHaveAttribute("aria-selected", "true");
});

test("a fifth terminal is refused by New terminal, in words, and makes no tab", async ({ page, server, ada, watched }) => {
  watched.allow(AFTER_CLOSE);
  const { op, sid } = await session(server, ada);
  await signIn(page, server, ada);
  await openOne(page, server, sid);
  for (let i = 0; i < 3; i++) expect((await op.post(`/sessions/${sid}/terminals`, { rows: 24, cols: 80 })).status).toBe(201);
  await page.getByRole("button", { name: "New terminal", exact: true }).click();
  await expect(page.getByText("This session has 4 terminals open, the most it can.")).toBeVisible();
  await expect(page.getByRole("list", { name: "Terminals" }).getByRole("listitem")).toHaveCount(1);
  await expectAccessible(page);
});

test("output that was skipped is said apart from the shell's own", async ({ page, server, ada, watched }) => {
  watched.allow(AFTER_CLOSE);
  const { sid } = await session(server, ada);
  await signIn(page, server, ada);
  await openOne(page, server, sid);
  await typeIn(page, ":skip 4096\r");
  await expect(page.getByRole("tabpanel").getByRole("status").filter({ hasText: "Some output was skipped: the terminal shows the latest." })).toBeVisible();
  await expect(shownFrame(page).locator(".xterm-rows")).not.toContainText("Some output was skipped");
});

test("a copy goes to the clipboard through the console, just after the person's key in the terminal", async ({ page, server, ada, watched }) => {
  watched.allow(AFTER_CLOSE);
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
  const { sid } = await session(server, ada);
  await signIn(page, server, ada);
  await openOne(page, server, sid);
  await typeIn(page, "copy me\r");
  await expect(shownFrame(page).locator(".xterm-rows")).toContainText("copy me");
  // Select a word with the mouse (a double-click), then copy with the terminal's own keys.
  const row = shownFrame(page).locator(".xterm-rows > div", { hasText: "copy me" }).last();
  const box = await row.boundingBox();
  await page.mouse.dblclick((box?.x ?? 0) + 12, (box?.y ?? 0) + (box?.height ?? 0) / 2);
  await page.keyboard.press("Control+Shift+C");
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe("copy");
});

test("Esc then Tab leaves the terminal for the page; Tab alone stays in the shell", async ({ page, server, ada, watched }) => {
  watched.allow(AFTER_CLOSE);
  const frames = sent(page);
  const { sid } = await session(server, ada);
  await signIn(page, server, ada);
  await openOne(page, server, sid);
  await typeIn(page, "a");
  await page.keyboard.press("Tab");
  await expect.poll(() => frames.includes("\t")).toBe(true);
  await page.keyboard.press("Escape");
  await page.keyboard.press("Tab");
  await expect.poll(() => page.evaluate(() => (document.activeElement as HTMLElement | null)?.dataset["afterTerminal"] !== undefined)).toBe(true);
});

test("the terminal's frame is its own page, sandboxed with no origin, under its own policy", async ({ page, server, ada, watched }) => {
  watched.allow(AFTER_CLOSE);
  const { sid } = await session(server, ada);
  await signIn(page, server, ada);
  await openOne(page, server, sid);
  await expect(page.locator("iframe[title^=Terminal]:visible")).toHaveAttribute("sandbox", "allow-scripts");
  const frame = await fetch(`${server.url}/frame/terminal`);
  expect(frame.status).toBe(200);
  const policy = frame.headers.get("content-security-policy") ?? "";
  expect(policy).toContain("connect-src 'none'");
  expect(policy).toContain("frame-ancestors 'self'");
  expect(policy).toContain("style-src 'self' 'unsafe-inline'");
  // The console's own page frames only its own origin.
  expect((await fetch(`${server.url}/`)).headers.get("content-security-policy") ?? "").toContain("frame-src 'self'");
  // Inside the frame, nothing of the person's: no cookie, no storage.
  const inside = await shownFrame(page).locator("body").evaluate(() => {
    const r: string[] = [];
    try {
      void document.cookie;
      r.push("cookie");
    } catch {
      r.push("no cookie");
    }
    try {
      void localStorage.length;
      r.push("storage");
    } catch {
      r.push("no storage");
    }
    return r;
  });
  expect(inside).toEqual(["no cookie", "no storage"]);
});

test("the agent working in the workspace is said only while a turn runs there", async ({ page, server, ada, pg, watched }) => {
  watched.allow(AFTER_CLOSE);
  const { op, sid } = await session(server, ada);
  await signIn(page, server, ada);
  await openOne(page, server, sid);
  const working = page.getByText("The agent is working in this workspace: what you change goes into its checkpoint.");
  await expect(working).toHaveCount(0);
  const turn = (await op.post<{ id: string }>(`/sessions/${sid}/prompts`, { text: "Fix the cart total." })).body.id;
  appendEvent(pg, server, sid, turn, "turn.running", { turn_id: turn });
  pg.sql(server.db, `UPDATE turns SET phase = 'running' WHERE id = '${turn}'`);
  await expect(working).toBeVisible();
});
