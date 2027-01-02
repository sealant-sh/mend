import type { Page, WebSocket, WebSocketRoute } from "@playwright/test";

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

/**
 * Every frame each page's terminal sockets sent and received, from each test's start, and where
 * the test last saw the screen as it waited for it: a miss reports what came after that.
 */
interface Line {
  readonly at: number;
  readonly way: "sent" | "received" | "closed";
  readonly what: string;
}
const lines = new WeakMap<Page, { readonly all: Line[]; mark: number }>();
const recorded = (page: Page) => {
  const had = lines.get(page);
  if (had !== undefined) return had;
  const r = { all: [] as Line[], mark: 0 };
  lines.set(page, r);
  const as = (p: string | Buffer) => (typeof p === "string" ? p : p.toString("utf8")).slice(0, 300);
  page.on("websocket", (ws) => {
    if (!ws.url().endsWith("/terminal")) return;
    ws.on("framesent", (f) => r.all.push({ at: Date.now(), way: "sent", what: as(f.payload) }));
    ws.on("framereceived", (f) => r.all.push({ at: Date.now(), way: "received", what: as(f.payload) }));
    ws.on("close", () => r.all.push({ at: Date.now(), way: "closed", what: "" }));
  });
  return r;
};
test.beforeEach(({ page }) => {
  recorded(page);
});

/**
 * `text` shown on the terminal's screen, as typed keys echo. If it never is, the failure says
 * which side lost it: the page's and the frame's active element and focus, and every frame the
 * socket sent and received since the test last saw the screen.
 */
const echoed = async (page: Page, text: string | RegExp, options: { readonly timeout?: number } = {}) => {
  const r = recorded(page);
  const rows = shownFrame(page).locator(".xterm-rows");
  try {
    await expect(rows).toContainText(text, options);
    r.mark = r.all.length;
  } catch (e) {
    const outer = await page.evaluate(() => ({ active: `${document.activeElement?.tagName.toLowerCase()}.${(document.activeElement as HTMLElement | null)?.className ?? ""}`.slice(0, 120), focus: document.hasFocus() })).catch((x: unknown) => String(x));
    const inner = await shownFrame(page)
      .locator("body")
      .evaluate(() => ({ active: `${document.activeElement?.tagName.toLowerCase()}.${(document.activeElement as HTMLElement | null)?.className ?? ""}`.slice(0, 120), focus: document.hasFocus() }))
      .catch((x: unknown) => String(x));
    const since = r.all.slice(r.mark);
    const t0 = since[0]?.at ?? Date.now();
    const said = [`waited for ${JSON.stringify(String(text))} on the terminal's screen`, `page: ${JSON.stringify(outer)}`, `frame: ${JSON.stringify(inner)}`, `the socket since the screen was last seen (${since.length}):`, ...since.map((l) => `  +${l.at - t0} ms ${l.way} ${JSON.stringify(l.what)}`)].join("\n");
    await test.info().attach("terminal-line", { body: said, contentType: "text/plain" });
    throw new Error(said, { cause: e });
  }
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

/**
 * The terminal's sockets, through the test: each passed on to the server once `hold` lets it (the
 * page's socket connects meanwhile), with the code the page closed it with.
 */
const routed = async (page: Page, server: Server) => {
  let release: () => void = () => {};
  let held: Promise<void> = Promise.resolve();
  const r = {
    sockets: [] as WebSocketRoute[],
    /** Each socket's side to the real server, as `sockets`. */
    ups: [] as WebSocketRoute[],
    closes: [] as number[],
    /** Sockets from now on wait, connecting, until `let` is called. */
    hold() {
      held = new Promise((done) => {
        release = done;
      });
    },
    let: () => release(),
    /** Each socket's first, instead of the server: closed at once, before it opened. */
    refuseNext: 0,
  };
  await page.routeWebSocket(`${server.url.replace(/^http/, "ws")}/sessions/*/terminal`, async (ws) => {
    r.sockets.push(ws);
    if (r.refuseNext > 0) {
      r.refuseNext -= 1;
      await ws.close({ code: 4004, reason: "" });
      return;
    }
    await held;
    const up = ws.connectToServer();
    r.ups.push(up);
    // Once for each socket: Playwright may say a page's close twice.
    let closed = false;
    ws.onClose((code, reason) => {
      if (!closed) r.closes.push(code ?? 1005);
      closed = true;
      void up.close(code === undefined ? {} : { code, reason: reason ?? "" });
    });
  });
  return r;
};

const openOne = async (page: Page, server: Server, sid: string) => {
  await page.goto(`${server.url}/s/${sid}`);
  await page.getByRole("tab", { name: "Terminal" }).click();
  await page.getByRole("button", { name: "Open a terminal" }).click();
  await echoed(page, "size", { timeout: 15_000 });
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

test("a terminal takes what is typed, says its size, and a phone's Ctrl+C reaches the shell", async ({ page, server, ada}) => {
  const frames = sent(page);
  const { sid } = await session(server, ada);
  await signIn(page, server, ada);
  await openOne(page, server, sid);
  await typeIn(page, "echo hi\r");
  await echoed(page, "echo hi");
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

test("a shell's end is said in words, with its status; its last screen stays, and its tab is ended", async ({ page, server, ada}) => {
  const { sid } = await session(server, ada);
  await signIn(page, server, ada);
  await openOne(page, server, sid);
  await expect(page.getByRole("button", { name: "End Terminal 1" })).toBeVisible();
  await typeIn(page, ":end exit 3\r");
  await expect(page.getByRole("tabpanel").getByText("The shell exited with status 3.", { exact: true })).toBeVisible();
  await expect(page.getByRole("list", { name: "Terminals" }).getByRole("button", { name: /Terminal 1.*ended/ })).toBeVisible();
  await expect(page.getByRole("button", { name: "Close Terminal 1" })).toBeVisible();
  await echoed(page, ":end exit 3");
  await page.getByRole("button", { name: "Open a new terminal" }).click();
  await expect(page.getByRole("list", { name: "Terminals" }).getByRole("button", { name: /^Terminal 2/ })).toHaveAttribute("aria-current", "true");
  await expectAccessible(page);
});

test("a stopped workspace offers no new terminal, only how to start it again", async ({ page, server, ada, pg}) => {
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

test("a fifth terminal is refused by New terminal, in words, and makes no tab", async ({ page, server, ada}) => {
  const { op, sid } = await session(server, ada);
  await signIn(page, server, ada);
  await openOne(page, server, sid);
  for (let i = 0; i < 3; i++) expect((await op.post(`/sessions/${sid}/terminals`, { rows: 24, cols: 80 })).status).toBe(201);
  await page.getByRole("button", { name: "New terminal", exact: true }).click();
  await expect(page.getByText("This session has 4 terminals open, the most it can.")).toBeVisible();
  await expect(page.getByRole("list", { name: "Terminals" }).getByRole("listitem")).toHaveCount(1);
  await expectAccessible(page);
});

test("output that was skipped is said apart from the shell's own", async ({ page, server, ada}) => {
  const { sid } = await session(server, ada);
  await signIn(page, server, ada);
  await openOne(page, server, sid);
  await typeIn(page, ":skip 4096\r");
  await expect(page.getByRole("tabpanel").getByRole("status").filter({ hasText: "Some output was skipped: the terminal shows the latest." })).toBeVisible();
  await expect(shownFrame(page).locator(".xterm-rows")).not.toContainText("Some output was skipped");
});

test("a copy goes to the clipboard through the console, just after the person's key in the terminal", async ({ page, server, ada}) => {
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
  const { sid } = await session(server, ada);
  await signIn(page, server, ada);
  await openOne(page, server, sid);
  await typeIn(page, "copy me\r");
  await echoed(page, "copy me");
  // Select a word with the mouse (a double-click), then copy with the terminal's own keys.
  const row = shownFrame(page).locator(".xterm-rows > div", { hasText: "copy me" }).last();
  const box = await row.boundingBox();
  await page.mouse.dblclick((box?.x ?? 0) + 12, (box?.y ?? 0) + (box?.height ?? 0) / 2);
  await page.keyboard.press("Control+Shift+C");
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe("copy");
});

test("Esc then Tab leaves the terminal for the page; Tab alone stays in the shell", async ({ page, server, ada}) => {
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

test("the terminal's frame is its own page, sandboxed with no origin, under its own policy", async ({ page, server, ada}) => {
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

test("the agent working in the workspace is said only while a turn runs there", async ({ page, server, ada, pg}) => {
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

test("a terminal runs on while another tab of the session is looked at, its screen kept", async ({ page, server, ada }) => {
  const { sid } = await session(server, ada);
  const r = await routed(page, server);
  await signIn(page, server, ada);
  await openOne(page, server, sid);
  await typeIn(page, "started\r");
  await echoed(page, "started");
  await page.getByRole("tab", { name: /^Change/ }).click();
  await expect(page.locator("iframe[title^=Terminal]")).toBeHidden();
  await page.getByRole("tab", { name: "Conversation" }).click();
  await page.getByRole("tab", { name: "Terminal" }).click();
  await echoed(page, "started");
  await typeIn(page, "still here\r");
  await echoed(page, "still here");
  expect(r.sockets).toHaveLength(1);
  expect(r.closes).toEqual([]);
});

test("a terminal's × ends its shell with 1000; leaving the session leaves it running, with another code", async ({ page, server, ada }) => {
  const { sid } = await session(server, ada);
  const r = await routed(page, server);
  await signIn(page, server, ada);
  await openOne(page, server, sid);
  await page.getByRole("button", { name: "End Terminal 1" }).click();
  await expect.poll(() => r.closes).toEqual([1000]);
  await page.getByRole("button", { name: "Open a terminal" }).click();
  await echoed(page, "size");
  await page.getByRole("link", { name: "Home" }).click();
  await expect.poll(() => r.closes).toEqual([1000, 4100]);
});

test("× while the ticket is asked for opens nothing", async ({ page, server, ada }) => {
  const { sid } = await session(server, ada);
  const r = await routed(page, server);
  await signIn(page, server, ada);
  let answer: () => void = () => {};
  const answered = new Promise<void>((done) => {
    answer = done;
  });
  await page.route(`${server.url}/sessions/*/terminals`, async (route) => {
    if (route.request().method() !== "POST") return route.continue();
    await answered;
    return route.continue();
  });
  await page.goto(`${server.url}/s/${sid}`);
  await page.getByRole("tab", { name: "Terminal" }).click();
  const asked = page.waitForRequest((q) => q.method() === "POST" && q.url().endsWith("/terminals"));
  await page.getByRole("button", { name: "Open a terminal" }).click();
  await asked;
  await page.getByRole("button", { name: "End Terminal 1" }).click();
  const came = page.waitForResponse((q) => q.request().method() === "POST" && q.url().endsWith("/terminals"));
  answer();
  await came;
  // The page's next two frames drawn: whatever followed the answer has run.
  await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
  expect(r.sockets).toHaveLength(0);
  await expect(page.getByRole("button", { name: "Open a terminal" })).toBeVisible();
  // The terminal its ticket named is closed at once, not left holding a place for the ticket's 30 s.
  const op = await signInAs(server, ada);
  await expect.poll(async () => (await op.get<{ terminals: unknown[] }>(`/sessions/${sid}/terminals`)).body.terminals.length).toBe(0);
});

test("× while the socket connects closes it with 1000 as it opens, and opens no other", async ({ page, server, ada }) => {
  const { sid } = await session(server, ada);
  const r = await routed(page, server);
  await signIn(page, server, ada);
  r.hold();
  await page.goto(`${server.url}/s/${sid}`);
  await page.getByRole("tab", { name: "Terminal" }).click();
  await page.getByRole("button", { name: "Open a terminal" }).click();
  await expect.poll(() => r.sockets.length).toBe(1);
  await page.getByRole("button", { name: "End Terminal 1" }).click();
  r.let();
  await expect.poll(() => r.closes).toEqual([1000]);
  expect(r.sockets).toHaveLength(1);
});

test("a socket that closes before it opens is tried once more, and the terminal then takes keys", async ({ page, server, ada }) => {
  const frames = sent(page);
  const { sid } = await session(server, ada);
  const r = await routed(page, server);
  r.refuseNext = 1;
  await signIn(page, server, ada);
  await openOne(page, server, sid);
  expect(r.sockets).toHaveLength(2);
  await typeIn(page, "after the retry\r");
  await echoed(page, "after the retry");
  expect(frames.join("")).toContain("after the retry\r");
});

test("the terminal's answers to old questions in a replay aren't sent, and a key after it is", async ({ page, server, ada }) => {
  const frames = sent(page);
  const { sid } = await session(server, ada);
  const r = await routed(page, server);
  await signIn(page, server, ada);
  await openOne(page, server, sid);
  const ws = r.sockets[0];
  if (ws === undefined) throw new Error("no socket");
  const before = frames.length;
  // What a reattach says: a replay holding a question to the terminal (where is the cursor?), then live.
  ws.send(JSON.stringify({ t: "replay", bytes: 20 }));
  ws.send(Buffer.from("old prompt $ \u001b[6n\u001b[c"));
  ws.send(JSON.stringify({ t: "live" }));
  await echoed(page, "old prompt $");
  await typeIn(page, "z");
  await expect.poll(() => frames.slice(before).join("")).toContain("z");
  // No answer went: a cursor report (ESC [ r ; c R) or the terminal's attributes (ESC [ ? … c).
  const after = frames.slice(before).join("");
  expect(after.includes("\u001b[")).toBe(false);
});

test("a phone's arrows follow the program: ESC [ at the prompt, ESC O once it asks for application keys", async ({ page, server, ada }) => {
  const frames = sent(page);
  const { sid } = await session(server, ada);
  await signIn(page, server, ada);
  await page.setViewportSize({ width: 390, height: 844 });
  await openOne(page, server, sid);
  await page.getByRole("button", { name: "↑ up" }).click();
  await expect.poll(() => frames.includes("\u001b[A")).toBe(true);
  // The stand-in echoes it: the terminal reads DECCKM on, as from less or htop.
  await typeIn(page, "");
  await page.keyboard.press("Escape");
  await page.keyboard.type("[?1h mode on\r");
  // Drawn after the mode's sequence in the echo: the terminal has read it.
  await echoed(page, "mode on");
  await page.getByRole("button", { name: "↑ up" }).click();
  await expect.poll(() => frames.includes("\u001bOA")).toBe(true);
});

test("a paste over 64 KiB goes whole, its bracketed paste's end too", async ({ page, server, ada }) => {
  const frames = sent(page);
  const { sid } = await session(server, ada);
  await signIn(page, server, ada);
  await openOne(page, server, sid);
  // Bracketed paste on, as a shell turns it on (echoed back by the stand-in).
  await typeIn(page, "");
  await page.keyboard.press("Escape");
  await page.keyboard.type("[?2004h paste on\r");
  // Drawn after the mode's sequence in the echo: the terminal has read it.
  await echoed(page, "paste on");
  const text = `${"a".repeat(70_000)}😀${"b".repeat(30_000)}`;
  const before = frames.length;
  await shownFrame(page)
    .locator(".xterm-helper-textarea")
    .evaluate((el, t) => {
      const data = new DataTransfer();
      data.setData("text/plain", t);
      el.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
    }, text);
  const bytes = Buffer.from(`\u001b[200~${text}\u001b[201~`).toString("latin1");
  await expect.poll(() => frames.slice(before).join("").includes(bytes)).toBe(true);
});

test("a copy works on a console whose page can't use the clipboard API, as over plain http", async ({ page, server, ada }) => {
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
  // The console's page without navigator.clipboard, as a page over plain http is; the frame untouched.
  await page.addInitScript(() => {
    if (window.top === window) Object.defineProperty(Navigator.prototype, "clipboard", { get: () => undefined });
  });
  const { sid } = await session(server, ada);
  await signIn(page, server, ada);
  await openOne(page, server, sid);
  await typeIn(page, "plain http\r");
  const row = shownFrame(page).locator(".xterm-rows > div", { hasText: "plain http" }).last();
  const box = await row.boundingBox();
  await page.mouse.dblclick((box?.x ?? 0) + 12, (box?.y ?? 0) + (box?.height ?? 0) / 2);
  await page.keyboard.press("Control+Shift+C");
  const other = await page.context().newPage();
  await other.goto(`${server.url}/sign-in`);
  await other.bringToFront();
  await expect.poll(() => other.evaluate(() => navigator.clipboard.readText())).toBe("plain");
  await expect(page.getByText("Copying needs https or localhost.")).toHaveCount(0);
});

test("too much output held leaves the terminal (4100) and attaches to it again, once the page is shown", async ({ page, server, ada }) => {
  const { sid } = await session(server, ada);
  const r = await routed(page, server);
  await signIn(page, server, ada);
  await openOne(page, server, sid);
  const ws = r.sockets[0];
  if (ws === undefined) throw new Error("no socket");
  const asked: unknown[] = [];
  page.on("request", (q) => {
    if (q.method() === "POST" && q.url().endsWith(`/sessions/${sid}/terminals`)) asked.push(q.postDataJSON());
  });
  // A tab in the background, as a chatty program left overnight finds it.
  await page.evaluate(() => Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "hidden" }));
  // 32 MiB at once: more than the frame draws before the console holds 8 MiB.
  const piece = Buffer.alloc(256 * 1024, 0x61);
  for (let i = 0; i < 128; i++) ws.send(piece);
  await expect.poll(() => r.closes).toEqual([4100]);
  await expect(page.getByRole("tabpanel").getByRole("status").filter({ hasText: "Some output was skipped: the terminal shows the latest." })).toBeVisible();
  // Hidden: it waits to attach again.
  await page.evaluate(() => new Promise((done) => setTimeout(done, 200)));
  expect(asked).toEqual([]);
  await page.evaluate(() => {
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "visible" });
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await expect.poll(() => asked.length).toBe(1);
  expect(asked[0]).toMatchObject({ attach: expect.stringMatching(/^[0-9a-f]{16}$/) });
});

test("a terminal running without a window is closed from the list: its shell stops, and the list shows it gone", async ({ page, server, ada }) => {
  const { sid } = await session(server, ada);
  // Only a node's terminal detaches (the stand-in's end with their viewer): the list is served here,
  // and the close is recorded on its way to the real server.
  const left = "0123456789abcdef";
  let listed = true;
  await page.route(`${server.url}/sessions/${sid}/terminals`, (r) =>
    r.request().method() === "GET"
      ? r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ terminals: listed ? [{ terminal: left, opened_at: new Date(Date.now() - 600_000).toISOString(), attached: false }] : [] }) })
      : r.continue(),
  );
  const closed: string[] = [];
  await page.route(`${server.url}/sessions/${sid}/terminals/*/close`, (r) => {
    closed.push(new URL(r.request().url()).pathname);
    listed = false;
    return r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ ok: true }) });
  });
  await signIn(page, server, ada);
  await openOne(page, server, sid);
  const list = page.getByRole("region", { name: "Terminals running without a window" });
  await expect(list.getByRole("listitem")).toHaveCount(1);
  await expect(list).toContainText("A terminal opened 10 minutes ago, nothing typed yet");
  await expectAccessible(page);
  const rows = shownFrame(page).locator(".xterm-rows");
  const sizes = async () => ((await rows.textContent()) ?? "").split("size ").length;
  const before = await sizes();
  await list.getByRole("button", { name: "Close, its shell stops" }).click();
  await expect(list).toHaveCount(0);
  expect(closed).toEqual([`/sessions/${sid}/terminals/${left}/close`]);
  // The list gone, the terminal has more rows, and the stand-in answers the resize with a line of
  // its own: typed before that line came, the echo would be split by it.
  await expect.poll(sizes).toBeGreaterThan(before);
  // The terminal here runs on.
  await typeIn(page, "still here\r");
  await echoed(page, "still here");
});

/**
 * A line that drops: the page's open socket closed as a lost connection (1006), its server side
 * closed too. The attach that follows is the test's to answer: a ticket served, or refused, or
 * the real server's.
 */
const dropLine = async (ws: WebSocketRoute | undefined, up?: WebSocketRoute, serverSide = 1001) => {
  if (ws === undefined) throw new Error("no socket");
  await ws.close({ code: 1006, reason: "" });
  await up?.close({ code: serverSide, reason: "" });
};

/** The attaches the console asks for (`POST …/terminals` with `attach`), answered by `answer`. */
const attaches = async (page: Page, server: Server, sid: string, answer: (n: number) => "ticket" | "down" | "server" | "not_running" | "unavailable" | "rate_limited") => {
  const asked: string[] = [];
  await page.route(`${server.url}/sessions/${sid}/terminals`, async (r) => {
    const body = r.request().method() === "POST" ? (r.request().postDataJSON() as { attach?: string }) : {};
    if (body.attach === undefined) return r.continue();
    asked.push(body.attach);
    const how = answer(asked.length);
    if (how === "down") return r.abort("connectionrefused");
    if (how === "server") return r.continue();
    if (how === "not_running") return r.fulfill({ status: 409, contentType: "application/json", body: JSON.stringify({ error: "not_running", message: "the workspace is not running" }) });
    if (how === "unavailable") return r.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ error: "unavailable", message: "the server is busy" }) });
    if (how === "rate_limited") return r.fulfill({ status: 429, contentType: "application/json", body: JSON.stringify({ error: "slowed", message: "too many requests; try again in 1 s" }) });
    return r.fulfill({ status: 201, contentType: "application/json", body: JSON.stringify({ terminal: body.attach, ticket: "ab".repeat(32), expires_in: 30 }) });
  });
  return asked;
};

/** The sockets the console opens: the first to the real server; each after it the test's own, which replays `screen` then says live. */
const lineAndReplay = async (page: Page, server: Server, screen: string) => {
  const sockets: WebSocketRoute[] = [];
  const ups: WebSocketRoute[] = [];
  const typed: string[] = [];
  await page.routeWebSocket(`${server.url.replace(/^http/, "ws")}/sessions/*/terminal`, (ws) => {
    sockets.push(ws);
    if (sockets.length === 1) {
      ups.push(ws.connectToServer());
      return;
    }
    ws.onMessage((m) => typed.push(typeof m === "string" ? m : m.toString("latin1")));
    ws.send(JSON.stringify({ t: "replay", bytes: screen.length }));
    ws.send(Buffer.from(screen));
    ws.send(JSON.stringify({ t: "live" }));
  });
  return { sockets, ups, typed };
};

test("a line that drops comes back by itself: said, the last screen kept, the replay drawn, and keys sent after it", async ({ page, server, ada }) => {
  const { sid } = await session(server, ada);
  const line = await lineAndReplay(page, server, "the screen as it is now $ ");
  const asked = await attaches(page, server, sid, () => "ticket");
  await signIn(page, server, ada);
  await openOne(page, server, sid);
  await typeIn(page, "before the drop\r");
  await echoed(page, "before the drop");
  await dropLine(line.sockets[0], line.ups[0]);
  await expect.poll(() => asked.length).toBe(1);
  await echoed(page, "the screen as it is now");
  await expect(page.getByText("Connection lost. Reconnecting…", { exact: true })).toHaveCount(0);
  await expect(page.getByRole("list", { name: "Terminals" }).getByRole("button", { name: /^Terminal 1/ })).not.toContainText("ended");
  await typeIn(page, "z");
  await expect.poll(() => line.typed.join("")).toContain("z");
});

test("a server gone a while: the console tries again after growing waits, and comes back when it answers", async ({ page, server, ada }) => {
  const { sid } = await session(server, ada);
  const line = await lineAndReplay(page, server, "back again $ ");
  const asked = await attaches(page, server, sid, (n) => (n <= 2 ? "down" : "ticket"));
  await signIn(page, server, ada);
  await openOne(page, server, sid);
  await dropLine(line.sockets[0], line.ups[0]);
  // Said while it tries, over the last screen, dimmed.
  await expect(page.getByText("Connection lost. Reconnecting…", { exact: true })).toBeVisible();
  await expect(page.locator("iframe[title^=Terminal]:visible")).toHaveClass(/opacity-70/);
  await expect.poll(() => asked.length, { timeout: 30_000 }).toBe(3);
  await echoed(page, "back again");
  await expect(page.getByText("Connection lost. Reconnecting…", { exact: true })).toHaveCount(0);
});

test("attaching again goes on through a workspace not running yet, a server busy and one asking for fewer, then comes back", async ({ page, server, ada }) => {
  const { sid } = await session(server, ada);
  const line = await lineAndReplay(page, server, "through it all $ ");
  const answers = ["not_running", "unavailable", "rate_limited"] as const;
  const asked = await attaches(page, server, sid, (n) => answers[n - 1] ?? "ticket");
  await signIn(page, server, ada);
  await openOne(page, server, sid);
  await dropLine(line.sockets[0], line.ups[0]);
  await expect(page.getByText("Connection lost. Reconnecting…", { exact: true })).toBeVisible();
  await expect.poll(() => asked.length, { timeout: 30_000 }).toBe(4);
  await echoed(page, "through it all");
  await expect(page.getByText("Connection lost. Reconnecting…", { exact: true })).toHaveCount(0);
  await expect(page.getByRole("list", { name: "Terminals" }).getByRole("button", { name: /^Terminal 1/ })).not.toContainText("ended");
});

test("a shell that ended while the line was down is said so, and nothing is tried after", async ({ page, server, ada, watched }) => {
  // An attach asked just before the server saw the shell end gets a ticket the upgrade then
  // refuses (403, which Chromium writes), and is tried again: that one is refused no_terminal.
  watched.allow(/Unexpected response code: 403/);
  const { sid } = await session(server, ada);
  const r = await routed(page, server);
  await signIn(page, server, ada);
  await openOne(page, server, sid);
  // The shell ends while the page's line is down: its server side closed with 1000 (which stops
  // it) and not passed on, then, once the server has it gone, the page's line lost. The attach
  // that follows is refused, no_terminal.
  const up = r.ups[0];
  if (up === undefined) throw new Error("no socket");
  up.onClose(() => {});
  await up.close({ code: 1000, reason: "" });
  const op = await signInAs(server, ada);
  await expect.poll(async () => (await op.get<{ terminals: unknown[] }>(`/sessions/${sid}/terminals`)).body.terminals.length).toBe(0);
  await dropLine(r.sockets[0]);
  await expect(page.getByRole("tabpanel").getByText("The shell ended while the connection was down.", { exact: true })).toBeVisible();
  await expect(page.getByRole("list", { name: "Terminals" }).getByRole("button", { name: /Terminal 1.*ended/ })).toBeVisible();
  const asked: string[] = [];
  page.on("request", (q) => {
    if (q.method() === "POST" && q.url().endsWith(`/sessions/${sid}/terminals`)) asked.push(q.url());
  });
  const sockets = r.sockets.length;
  // Longer than the first waits between tries: nothing more is asked.
  await page.evaluate(() => new Promise((done) => setTimeout(done, 5_000)));
  expect(asked).toEqual([]);
  expect(r.sockets).toHaveLength(sockets);
});

test("after a minute of tries the console gives up in words, and Try again tries once more", async ({ page, server, ada }) => {
  await page.clock.install();
  const { sid } = await session(server, ada);
  const line = await lineAndReplay(page, server, "never $ ");
  const asked = await attaches(page, server, sid, () => "down");
  await signIn(page, server, ada);
  await openOne(page, server, sid);
  await dropLine(line.sockets[0], line.ups[0]);
  await expect.poll(() => asked.length).toBe(1);
  // A made-up clock: each wait run through, a second at a time, then the try it sets off awaited.
  const gaveUp = page.getByText("Couldn't reconnect. The shell keeps running for 10 minutes.", { exact: true });
  for (let i = 0; i < 20 && (await gaveUp.count()) === 0; i++) {
    const before = asked.length;
    // A second of the page's clock at a time until its next try: the page sets its wait only once
    // the refusal reached it, and a jump made before that would run past a wait not yet set.
    await expect
      .poll(
        async () => {
          if (asked.length > before || (await gaveUp.count()) > 0) return true;
          await page.clock.runFor(1_000);
          return false;
        },
        { intervals: [50], timeout: 60_000 },
      )
      .toBe(true);
  }
  await expect(gaveUp).toBeVisible();
  const tries = asked.length;
  expect(tries).toBeGreaterThan(3);
  expect(tries).toBeLessThan(12);
  // The list leaves nothing out: the pane still holds its terminal, with a way to try again.
  await page.getByRole("button", { name: "Try again" }).click();
  await expect.poll(() => asked.length).toBe(tries + 1);
  await expect(page.getByText("Connection lost. Reconnecting…", { exact: true })).toBeVisible();
});

test("a hidden page tries nothing while hidden, and tries at once when shown", async ({ page, server, ada }) => {
  const { sid } = await session(server, ada);
  const line = await lineAndReplay(page, server, "shown again $ ");
  const asked = await attaches(page, server, sid, () => "ticket");
  await signIn(page, server, ada);
  await openOne(page, server, sid);
  await page.evaluate(() => Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "hidden" }));
  await dropLine(line.sockets[0], line.ups[0]);
  await expect(page.getByText("Connection lost. Reconnecting…", { exact: true })).toBeVisible();
  // A while hidden: not a try.
  await page.evaluate(() => new Promise((done) => setTimeout(done, 2_500)));
  expect(asked).toEqual([]);
  await page.evaluate(() => {
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "visible" });
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await expect.poll(() => asked.length).toBe(1);
  await echoed(page, "shown again");
});

/** How long each socket after the first stays up before the test's server closes it. */
const DROP_MS = 50;

/**
 * The sockets after the first, as a server behind a failing line answers: taken, then closed with
 * 1011 `DROP_MS` after each opens. The first is the real server's. `dropped` says whether the page
 * has seen every socket it opened close: until then a line is up, and the page's clock must not be
 * moved, or the seconds a line must stand pass while it does.
 */
const takenThenClosed = async (page: Page, server: Server) => {
  const sockets: WebSocketRoute[] = [];
  const ups: WebSocketRoute[] = [];
  await page.routeWebSocket(`${server.url.replace(/^http/, "ws")}/sessions/*/terminal`, (ws) => {
    sockets.push(ws);
    if (sockets.length === 1) {
      ups.push(ws.connectToServer());
      return;
    }
    setTimeout(() => void ws.close({ code: 1011, reason: "" }), DROP_MS);
  });
  await page.addInitScript(() => {
    const Base = window.WebSocket;
    window.WebSocket = class extends Base {
      constructor(url: string | URL, protocols?: string | string[]) {
        super(url, protocols);
        this.addEventListener("close", () => {
          const w = window as unknown as { socketsClosed?: number };
          w.socketsClosed = (w.socketsClosed ?? 0) + 1;
        });
      }
    };
  });
  const dropped = async () => (await page.evaluate(() => (window as unknown as { socketsClosed?: number }).socketsClosed ?? 0)) === sockets.length;
  return { sockets, ups, dropped };
};

test("a line that opens and drops at once is tried after each wait, never faster, and given up after the minute", async ({ page, server, ada }) => {
  await page.clock.install();
  const { sid } = await session(server, ada);
  const line = await takenThenClosed(page, server);
  const asked = await attaches(page, server, sid, () => "ticket");
  await signIn(page, server, ada);
  await openOne(page, server, sid);
  // From here the page's clock moves only when the test moves it: installed, it would also run on
  // with real time, and a slow runner's seconds would count toward the page's waits.
  await page.clock.pauseAt((await page.evaluate(() => Date.now())) + 1_000);
  await dropLine(line.sockets[0], line.ups[0]);
  // The first drop is tried at once; it opens, and drops again at once.
  await expect.poll(() => line.sockets.length).toBe(2);
  expect(asked).toHaveLength(1);
  // Each drop before the line stood its few seconds is a failed try: the next after its wait, no sooner.
  for (const wait of [1_000, 2_000, 4_000, 8_000, 15_000]) {
    const before = asked.length;
    const sockets = line.sockets.length;
    // The try's socket opened and dropped, as the page saw it: its clock moves only then.
    await expect.poll(line.dropped).toBe(true);
    await page.clock.runFor(wait - 200);
    expect(asked, `nothing asked before ${wait} ms`).toHaveLength(before);
    await page.clock.runFor(400);
    await expect.poll(() => asked.length).toBe(before + 1);
    await expect.poll(() => line.sockets.length).toBe(sockets + 1);
  }
  // And the minute ends it, with a way to try again.
  const gaveUp = page.getByText("Couldn't reconnect. The shell keeps running for 10 minutes.", { exact: true });
  for (let i = 0; i < 10 && (await gaveUp.count()) === 0; i++) {
    const before = asked.length;
    const sockets = line.sockets.length;
    await expect.poll(line.dropped).toBe(true);
    await page.clock.runFor(16_000);
    await expect.poll(async () => asked.length > before || (await gaveUp.count()) > 0).toBe(true);
    // A try opens a socket, which drops: the next wait is run only once it has.
    if (asked.length > before) await expect.poll(() => line.sockets.length).toBe(sockets + 1);
  }
  await expect(gaveUp).toBeVisible();
  expect(asked.length).toBeLessThan(12);
  await expect(page.getByRole("button", { name: "Try again" })).toBeVisible();
});

test("a line that stood its few seconds and drops again is tried at once, as a new drop", async ({ page, server, ada }) => {
  await page.clock.install();
  const { sid } = await session(server, ada);
  const line = await lineAndReplay(page, server, "steady $ ");
  const asked = await attaches(page, server, sid, () => "ticket");
  await signIn(page, server, ada);
  await openOne(page, server, sid);
  await dropLine(line.sockets[0], line.ups[0]);
  await expect.poll(() => asked.length).toBe(1);
  await echoed(page, "steady $");
  // Up past its few seconds: forgotten, so its next drop is a first one.
  await page.clock.runFor(5_500);
  await dropLine(line.sockets[1]);
  await expect.poll(() => asked.length).toBe(2);
});

/**
 * Where the terminal's rows are drawn in its frame: the first row's left edge and the right edge
 * of the last column.
 */
const rowsPlace = (page: Page) =>
  shownFrame(page)
    .locator("body")
    .evaluate(() => {
      const screen = document.querySelector(".xterm-screen")?.getBoundingClientRect();
      const first = document.querySelector(".xterm-rows > div")?.getBoundingClientRect();
      return { left: first?.left ?? -1, right: screen?.right ?? Number.POSITIVE_INFINITY, width: innerWidth };
    });

test("the terminal's rows stay whole in its frame through widths, phone and keyboard, and nothing scrolls them sideways", async ({ page, server, ada }) => {
  const { sid } = await session(server, ada);
  await signIn(page, server, ada);
  await page.setViewportSize({ width: 1280, height: 800 });
  await openOne(page, server, sid);
  await typeIn(page, `agent@s-${"f".repeat(32)}:/workspace/repo$ ${"q".repeat(60)}\r`);
  for (const [w, h] of [
    [900, 700],
    [1280, 800],
    [390, 844],
    [390, 500],
  ] as const) {
    const sizes = ((await shownFrame(page).locator(".xterm-rows").textContent()) ?? "").split("size ").length;
    await page.setViewportSize({ width: w, height: h });
    // The stand-in answers the resize first ("size R C"): typed after it, the line comes back whole.
    await expect.poll(async () => ((await shownFrame(page).locator(".xterm-rows").textContent()) ?? "").split("size ").length).toBeGreaterThan(sizes);
    await typeIn(page, `echo at ${w} wide\r`);
    await echoed(page, `echo at ${w} wide`);
    const at = await rowsPlace(page);
    // The frame's own padding (8 px) before the first column; the last column inside the frame.
    expect(at.left, `${w}×${h}: the first column at ${at.left}`).toBeGreaterThanOrEqual(8);
    expect(at.right, `${w}×${h}: the last column at ${at.right} of ${at.width}`).toBeLessThanOrEqual(at.width);
  }
});

test("narrowed with the cursor far right, a focus before xterm draws again shifts nothing", async ({ page, server, ada }) => {
  const { sid } = await session(server, ada);
  await signIn(page, server, ada);
  await page.setViewportSize({ width: 1280, height: 800 });
  await openOne(page, server, sid);
  // A real node's prompt, alone on the cursor's row: its cell 58 columns in, about 460 px.
  await shownFrame(page).locator(".xterm-helper-textarea").focus();
  await page.keyboard.press("Enter");
  await page.keyboard.type(`agent@s-${"f".repeat(32)}:/workspace/repo$ `);
  await echoed(page, "workspace/repo$");
  await page.setViewportSize({ width: 390, height: 844 });
  // Before xterm draws again its textarea is still where the wide screen's cursor was, past the
  // narrowed frame's edge. Focused there, the browser scrolls what holds it to bring it into view,
  // at once: read in the same turn, before a render can move it back (which, the overflow gone,
  // scrolls it back by itself; a real node's picture kept the shift).
  const at = await shownFrame(page)
    .locator("body")
    .evaluate(() => {
      const t = document.querySelector<HTMLTextAreaElement>(".xterm-helper-textarea");
      if (t === null) throw new Error("no textarea");
      t.style.left = "452px";
      t.blur();
      t.focus();
      const across = {
        html: document.documentElement.scrollLeft,
        body: document.body.scrollLeft,
        terminal: document.getElementById("terminal")?.scrollLeft ?? -1,
        first: document.querySelector(".xterm-rows > div")?.getBoundingClientRect().left ?? -1,
      };
      // And below the frame's foot, as a keyboard shortening it leaves it: nothing scrolls down.
      t.style.top = `${innerHeight + 200}px`;
      t.blur();
      t.focus();
      const down = document.documentElement.scrollTop + document.body.scrollTop + (document.getElementById("terminal")?.scrollTop ?? 0);
      return { ...across, down };
    });
  expect(at).toEqual({ html: 0, body: 0, terminal: 0, first: 8, down: 0 });
});

/** The console's one socket, the test's own: nothing said until the test says it, and what the console sends, in order. */
const heldLine = async (page: Page, server: Server) => {
  const line: { ws: WebSocketRoute | undefined; sent: string[] } = { ws: undefined, sent: [] };
  await page.routeWebSocket(`${server.url.replace(/^http/, "ws")}/sessions/*/terminal`, (ws) => {
    line.ws = ws;
    ws.onMessage((m) => {
      const s = typeof m === "string" ? m : m.toString("utf8");
      if (!s.startsWith("{")) line.sent.push(s);
    });
  });
  return line;
};

const openHeld = async (page: Page, server: Server, sid: string) => {
  await page.goto(`${server.url}/s/${sid}`);
  await page.getByRole("tab", { name: "Terminal" }).click();
  await page.getByRole("button", { name: "Open a terminal" }).click();
  await expect(page.getByRole("button", { name: "End Terminal 1" })).toBeVisible();
  await expect(page.getByText("Opening the terminal…")).toHaveCount(0);
};

test("keys typed as a line comes back go in order: text before the attach's replay, and its Enter inside it", async ({ page, server, ada }) => {
  const { sid } = await session(server, ada);
  const line = await heldLine(page, server);
  await signIn(page, server, ada);
  await openHeld(page, server, sid);
  // The socket is open, and the replay comes only once the node has dialled back.
  await typeIn(page, "abc");
  await expect.poll(() => line.sent.join("")).toBe("abc");
  line.ws?.send(JSON.stringify({ t: "replay", bytes: 11 }));
  line.ws?.send(Buffer.from("prompt $ abc"));
  await page.keyboard.press("Enter");
  line.ws?.send(JSON.stringify({ t: "live" }));
  await expect.poll(() => line.sent.join("")).toBe("abc\r");
});

test("text given by an input method during a replay is sent, as a phone's keyboard gives it", async ({ page, server, ada }) => {
  const { sid } = await session(server, ada);
  const line = await heldLine(page, server);
  await signIn(page, server, ada);
  await openHeld(page, server, sid);
  await shownFrame(page).locator(".xterm-helper-textarea").focus();
  line.ws?.send(JSON.stringify({ t: "replay", bytes: 9 }));
  line.ws?.send(Buffer.from("prompt $ "));
  // A composition, committed: xterm gives its text after the events, with none under way.
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Input.imeSetComposition", { text: "ë", selectionStart: 1, selectionEnd: 1 });
  await cdp.send("Input.insertText", { text: "ëa" });
  await expect.poll(() => line.sent.join("")).toBe("ëa");
  line.ws?.send(JSON.stringify({ t: "live" }));
});
