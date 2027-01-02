import type { Page } from "@playwright/test";

import { appendEvent, askedFor, invite, type Session, settle, signInAs } from "./api.ts";
import { BUILD_A } from "./builds.ts";
import { expect, expectAccessible, test } from "./fixtures.ts";
import { madeUpPassword, type Person, type Postgres, type Server } from "./rig.ts";

/**
 * A session's conversation: followed live from its record, and the composer that keeps a prompt
 * until the server took it. The rig runs no machine, so a prompt's turn waits; what an agent would
 * say is written to the record as the server writes it (`store.append_event`), and the page reads
 * it from the server.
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
  return { op, id: made.body.id };
};

const prompted = async (op: Session, sid: string, text: string): Promise<string> => {
  const r = await op.post<{ id: string }>(`/sessions/${sid}/prompts`, { text });
  expect(r.status).toBe(202);
  return r.body.id;
};

test("a prompt sent from the session's page is its next turn, and the turn waits in the server's words", async ({ page, server, ada }) => {
  const { id } = await session(server, ada);
  await signIn(page, server, ada);
  await page.goto(`${server.url}/s/${id}`);
  await expect(page.getByText("No prompts yet. Send the first below.")).toBeVisible();
  await expectAccessible(page);
  await page.getByRole("textbox", { name: "Message to the agent" }).fill("Add a test for the cart total");
  await page.getByRole("textbox", { name: "Message to the agent" }).press("Enter");
  const turn = page.getByRole("article", { name: "Turn 1" });
  await expect(turn).toContainText("Add a test for the cart total");
  await expect(turn).toContainText("Queued.");
  // The composer let go of the prompt once the server took it.
  await expect(page.getByRole("textbox", { name: "Message to the agent" })).toHaveValue("");
  // The rig has no machine: the session says why it waits, in the server's words.
  await expect(page.getByRole("status").filter({ hasText: /machine/i })).toBeVisible();
  await expectAccessible(page);
});

test("a turn's text and steps come in the order the agent said them, and how it ended", async ({ page, server, ada, pg }) => {
  const { op, id } = await session(server, ada);
  const turn = await prompted(op, id, "Fix the cart total");
  const append = (sid: string, t: string, kind: string, data: unknown) => appendEvent(pg, server, sid, t, kind, data);
  append(id, turn, "turn.running", { turn_id: turn });
  append(id, turn, "turn.text", { turn_id: turn, text: "Looking at the cart. " });
  append(id, turn, "turn.text", { turn_id: turn, text: "The total skips the discount." });
  append(id, turn, "turn.item", { turn_id: turn, item: { id: "i1", kind: "command", status: "finished", title: "npm test", text: "1 failed, 12 passed", failed: true } });
  append(id, turn, "turn.item", { turn_id: turn, item: { id: "i2", kind: "file_change", status: "finished", title: "src/cart.ts" } });
  append(id, turn, "turn.text", { turn_id: turn, text: "Fixed: the discount comes off before tax." });
  append(id, turn, "turn.settled", { turn_id: turn, outcome: "completed" });
  append(id, "", "checkpoint.made", { n: 1, commit: "a".repeat(40) });
  await signIn(page, server, ada);
  await page.goto(`${server.url}/s/${id}`);
  const t = page.getByRole("article", { name: "Turn 1" });
  await expect(t).toContainText("Looking at the cart. The total skips the discount.");
  await expect(t.getByText("npm test")).toBeVisible();
  await expect(t.getByText("failed")).toBeVisible();
  await expect(t.getByText("src/cart.ts")).toBeVisible();
  await expect(t).toContainText("Fixed: the discount comes off before tax.");
  // A checkpoint is routine: it stays out of the conversation.
  await expect(page.getByText("Checkpoint 1.")).toHaveCount(0);
  // A step opens to show what it said.
  await t.getByRole("button", { name: /npm test/ }).click();
  await expect(t.getByText("1 failed, 12 passed")).toBeVisible();
  await expectAccessible(page);
});

test("what the agent writes in Markdown is drawn: lists, code, bold, and links that open safely", async ({ page, server, ada, pg }) => {
  const { op, id } = await session(server, ada);
  const turn = await prompted(op, id, "Explain the fix");
  appendEvent(pg, server, id, turn, "turn.running", { turn_id: turn });
  const reply = "The total had **two** bugs:\n\n1. The discount came after tax.\n2. Rounding was per line.\n\n```ts\nconst total = round(sum - discount) * tax;\n```\n\nSee [the ticket](https://example.com/t/42), not [this](javascript:alert(1)). <b>raw</b>\n\nUse the <Button> component for it.";
  appendEvent(pg, server, id, turn, "turn.text", { turn_id: turn, text: reply });
  appendEvent(pg, server, id, turn, "turn.settled", { turn_id: turn, outcome: "completed" });
  await signIn(page, server, ada);
  await page.goto(`${server.url}/s/${id}`);
  const t = page.getByRole("article", { name: "Turn 1" });
  await expect(t.locator("strong")).toHaveText("two");
  await expect(t.getByRole("listitem")).toHaveText(["The discount came after tax.", "Rounding was per line."]);
  await expect(t.locator("pre code")).toContainText("const total = round(sum - discount) * tax;");
  const link = t.getByRole("link", { name: "the ticket" });
  await expect(link).toHaveAttribute("href", "https://example.com/t/42");
  await expect(link).toHaveAttribute("target", "_blank");
  await expect(link).toHaveAttribute("rel", "noreferrer noopener");
  // A link to script has no address, and raw HTML is never drawn.
  await expect(t.getByRole("link", { name: "this" })).toHaveCount(0);
  await expect(t.locator("b")).toHaveCount(0);
  // A tag in a sentence is shown as the text it is, not dropped.
  await expect(t).toContainText("Use the <Button> component for it.");
  await expect(t).toContainText("<b>raw</b>");
  await expect(t).not.toContainText("**");
  await expectAccessible(page);
});

test("a host the workspace's proxy refused is said in its words, with the command that helps to copy whole", async ({ page, server, ada, pg, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  const { id } = await session(server, ada);
  const command = "mend project network checkout allow pypi.org";
  appendEvent(pg, server, id, "", "network.refused", { host: "pypi.org", code: "not_listed", count: 3, words: "pypi.org is not on this project's network policy. An owner can allow it.", command });
  // One with no command that helps: its words alone.
  appendEvent(pg, server, id, "", "network.refused", { host: "169.254.169.254", code: "never_reachable", count: 1, words: "169.254.169.254 is a metadata address, which no policy opens." });
  await signIn(page, server, ada);
  await page.goto(`${server.url}/s/${id}`);
  await expect(page.getByText("pypi.org is not on this project's network policy. An owner can allow it.")).toBeVisible();
  await expect(page.getByText(command, { exact: true })).toBeVisible();
  // The count is the server's own: never said.
  await expect(page.getByText(/\b3 times\b|\(3\)/)).toHaveCount(0);
  await expect(page.getByText("169.254.169.254 is a metadata address, which no policy opens.")).toBeVisible();
  await expect(page.getByRole("button", { name: "Copy command" })).toHaveCount(1);
  await page.getByRole("button", { name: "Copy command" }).click();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(command);
  await expectAccessible(page);
});

test("a prompt still queued can be taken back before it is sent", async ({ page, server, ada }) => {
  const { op, id } = await session(server, ada);
  await prompted(op, id, "The wrong prompt");
  await signIn(page, server, ada);
  await page.goto(`${server.url}/s/${id}`);
  await expect(page.getByText("Its prompt hasn't been sent yet.")).toBeVisible();
  await page.getByRole("button", { name: "Take back prompt" }).click();
  await expect(page.getByRole("article", { name: "Turn 1" })).toContainText("Stopped before it was sent.");
  await expect(page.getByRole("button", { name: "Take back prompt" })).toHaveCount(0);
  const detail = await op.get<{ turns: Array<{ phase: string; outcome?: string | null }> }>(`/sessions/${id}`);
  expect(detail.body.turns.map((t) => `${t.phase} ${t.outcome ?? ""}`)).toEqual(["settled interrupted"]);
});

test("a workspace made again on the same machine is no move; one placed on another machine is said", async ({ page, server, ada, pg }) => {
  const { id } = await session(server, ada);
  // As the server writes placements: `inc` counts the session's workspaces on one machine.
  // A machine is named by its name, never its id (a uuid).
  const a = "0b1e2f3a-4c5d-4e6f-8a9b-0c1d2e3f4a5b";
  const b = "3f2a9c1e-7b4d-4e8a-9c2f-1a2b3c4d5e6f";
  appendEvent(pg, server, id, "", "workspace.placed", { node: a, machine: "machine-a", workspace: "w-1", inc: 1 });
  appendEvent(pg, server, id, "", "workspace.placed", { node: a, machine: "machine-a", workspace: "w-2", inc: 2 });
  appendEvent(pg, server, id, "", "workspace.placed", { node: b, machine: "machine-b", workspace: "w-3", inc: 1 });
  await signIn(page, server, ada);
  await page.goto(`${server.url}/s/${id}`);
  await expect(page.getByText("It moved to another machine, machine-b.")).toBeVisible();
  await expect(page.getByText(b)).toHaveCount(0);
  await expect(page.getByText(/It moved to another machine/)).toHaveCount(1);
});

test("a list item's second paragraph and its code stay in the item", async ({ page, server, ada, pg }) => {
  const { op, id } = await session(server, ada);
  const turn = await prompted(op, id, "Explain the steps");
  const reply = "Steps:\n\n1. Find the bug.\n\n    It was in the tax.\n\n    ```ts\n    const net = sum - discount;\n    ```\n\n2. Fix it.\n\nDone.";
  appendEvent(pg, server, id, turn, "turn.text", { turn_id: turn, text: reply });
  await signIn(page, server, ada);
  await page.goto(`${server.url}/s/${id}`);
  const t = page.getByRole("article", { name: "Turn 1" });
  await expect(t.getByRole("listitem")).toHaveCount(2);
  await expect(t.getByRole("listitem").first()).toContainText("It was in the tax.");
  await expect(t.getByRole("listitem").first().locator("pre code")).toContainText("const net = sum - discount;");
  await expect(t.locator("ol")).toHaveCount(1);
});

test("a stop whose answer was lost, and then a stop of the next turn, stop both", async ({ page, server, ada }) => {
  const { op, id } = await session(server, ada);
  await prompted(op, id, "The first wrong prompt");
  await prompted(op, id, "The second wrong prompt");
  await signIn(page, server, ada);
  await page.goto(`${server.url}/s/${id}`);
  let lost = false;
  await page.route(
    (url) => url.pathname === `/sessions/${id}/interrupt`,
    async (r) => {
      if (lost) return r.continue();
      lost = true;
      // The server takes the first stop; its answer never comes back.
      await r.fetch();
      return r.abort("connectionreset");
    },
  );
  await page.getByRole("button", { name: "Take back prompt" }).click();
  await expect(page.getByRole("article", { name: "Turn 1" })).toContainText("Stopped before it was sent.");
  // The next stop is for turn 2: its own id, so the server stops it too.
  await page.getByRole("button", { name: "Take back prompt" }).click();
  await expect(page.getByRole("article", { name: "Turn 2" })).toContainText("Stopped before it was sent.");
  const detail = await op.get<{ turns: Array<{ phase: string; outcome?: string | null }> }>(`/sessions/${id}`);
  expect(detail.body.turns.map((t) => `${t.phase} ${t.outcome ?? ""}`)).toEqual(["settled interrupted", "settled interrupted"]);
});

/** A session of `n` turns, each answered and settled, with a reply `lines` lines long. */
const settledTurns = async (server: Server, ada: Person, pg: Postgres, n: number, lines = 1) => {
  const { op, id } = await session(server, ada);
  for (let k = 1; k <= n; k += 1) {
    const turn = await prompted(op, id, `Prompt number ${k}`);
    appendEvent(pg, server, id, turn, "turn.text", { turn_id: turn, text: Array.from({ length: lines }, (_, l) => `Line ${l + 1} of reply ${k}.`).join("\n\n") });
    settle(pg, server, id, turn);
  }
  return id;
};

/** Where turn `n`'s article sits in the window, to the pixel. */
const topOf = (page: Page, n: number) => page.getByRole("article", { name: `Turn ${n}`, exact: true }).evaluate((a) => Math.round(a.getBoundingClientRect().top));

test("a long session opens with its newest turns, and reads the earlier ones when asked", async ({ page, server, ada, pg }) => {
  const id = await settledTurns(server, ada, pg, 12);
  await signIn(page, server, ada);
  await page.goto(`${server.url}/s/${id}`);
  await expect(page.getByRole("article", { name: "Turn 12", exact: true })).toBeVisible();
  await expect(page.getByRole("article", { name: "Turn 3", exact: true })).toBeVisible();
  await expect(page.getByRole("article", { name: "Turn 2", exact: true })).toHaveCount(0);
  await page.getByRole("button", { name: "Show earlier turns" }).click();
  await expect(page.getByRole("article", { name: "Turn 1", exact: true })).toContainText("Prompt number 1");
  await expect(page.getByRole("article", { name: "Turn 2", exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Show earlier turns" })).toHaveCount(0);
  // In order, oldest first.
  await expect(page.getByRole("article")).toHaveCount(12);
  await expect(page.getByRole("article").first()).toHaveAccessibleName("Turn 1");
});

test("earlier turns put in front leave the turn being read where it was, without the scroller's own anchoring", async ({ page, server, ada, pg }) => {
  const id = await settledTurns(server, ada, pg, 12, 6);
  await signIn(page, server, ada);
  await page.goto(`${server.url}/s/${id}`);
  const scroller = page.locator("[data-scroller]");
  // Safari keeps no place of its own: the page holds it, so Chrome's is off here too.
  expect(await scroller.evaluate((el) => getComputedStyle(el).overflowAnchor)).toBe("none");
  await expect(page.getByRole("article", { name: "Turn 12", exact: true })).toBeVisible();
  // Up to the top, where the button is, reading turn 3.
  await scroller.evaluate((el) => el.scrollTo({ top: 0 }));
  const before = await topOf(page, 3);
  await page.getByRole("button", { name: "Show earlier turns" }).click();
  await expect(page.getByRole("article", { name: "Turn 1", exact: true })).toBeAttached();
  expect(Math.abs((await topOf(page, 3)) - before)).toBeLessThanOrEqual(1);
});

test("earlier turns put in front of a short conversation aren't followed to its end", async ({ page, server, ada, pg }) => {
  const id = await settledTurns(server, ada, pg, 12);
  await signIn(page, server, ada);
  await page.goto(`${server.url}/s/${id}`);
  await expect(page.getByRole("article", { name: "Turn 12", exact: true })).toBeVisible();
  // A window just short of the last ten turns: read from the top, the page is still near its end,
  // where it follows the newest.
  const scroller = page.locator("[data-scroller]");
  const over = await scroller.evaluate((el) => el.scrollHeight - el.clientHeight);
  const size = page.viewportSize() ?? { width: 1280, height: 720 };
  await page.setViewportSize({ width: size.width, height: size.height + over - 80 });
  await scroller.evaluate((el) => el.scrollTo({ top: 0 }));
  expect(await scroller.evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop)).toBeLessThan(160);
  const before = await topOf(page, 3);
  await page.getByRole("button", { name: "Show earlier turns" }).click();
  await expect(page.getByRole("article", { name: "Turn 1", exact: true })).toBeAttached();
  // Wait past a frame, so a follow that ran late would have moved it.
  await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
  expect(Math.abs((await topOf(page, 3)) - before)).toBeLessThanOrEqual(1);
});

test("a turn still running behind more than ten queued prompts is on the page, with its request", async ({ page, server, ada, pg }) => {
  const { op, id } = await session(server, ada);
  const first = await prompted(op, id, "Prompt number 1");
  for (let n = 2; n <= 12; n += 1) await prompted(op, id, `Prompt number ${n}`);
  appendEvent(pg, server, id, first, "turn.running", { turn_id: first });
  askedFor(pg, server, id, first, { id: "r1", ask: "approval", kind: "command", title: "rm -rf build" });
  await signIn(page, server, ada);
  await page.goto(`${server.url}/s/${id}`);
  await expect(page.getByRole("article", { name: "Turn 1", exact: true })).toContainText("Prompt number 1");
  await expect(page.getByRole("region", { name: "The agent asks to go on" })).toContainText("rm -rf build");
  await expect(page.getByRole("article", { name: "Turn 12", exact: true })).toBeAttached();
  await expect(page.getByRole("button", { name: "Show earlier turns" })).toHaveCount(0);
});

test("a prompt the server didn't take stays in the composer, and the same text sent again makes one turn", async ({ page, server, ada }) => {
  const { op, id } = await session(server, ada);
  await signIn(page, server, ada);
  await page.goto(`${server.url}/s/${id}`);
  let refused = false;
  await page.route(
    (url) => url.pathname === `/sessions/${id}/prompts`,
    async (r) => {
      if (refused) return r.continue();
      refused = true;
      // The server takes it, and its answer is lost on the way.
      await r.fetch();
      return r.abort("connectionreset");
    },
  );
  const box = page.getByRole("textbox", { name: "Message to the agent" });
  await box.fill("Add a test for the cart total");
  await box.press("Enter");
  await expect(page.getByRole("alert").filter({ hasText: "The prompt wasn't sent." })).toBeVisible();
  await expect(box).toHaveValue("Add a test for the cart total");
  await box.press("Enter");
  await expect(box).toHaveValue("");
  const detail = await op.get<{ turns: Array<{ prompt: string }> }>(`/sessions/${id}`);
  expect(detail.body.turns.map((t) => t.prompt)).toEqual(["Add a test for the cart total"]);
});

test("someone else who sees the session reads it as it goes, and can't send to it", async ({ page, server, ada }) => {
  const { op, id } = await session(server, ada, true);
  await prompted(op, id, "Fix the cart total");
  const link = await invite(op);
  const bea = { login: "bea", password: madeUpPassword() };
  const accepted = await fetch(`${server.url}/invitations/accept`, { method: "POST", headers: { "Content-Type": "application/json", Origin: server.url }, body: JSON.stringify({ token: link.token, name: "Bea Example", login: bea.login, password: bea.password }) });
  expect(accepted.status).toBe(201);
  await signIn(page, server, bea);
  await page.goto(`${server.url}/s/${id}`);
  await expect(page.getByRole("article", { name: "Turn 1" })).toContainText("Fix the cart total");
  await expect(page.getByText(/Only Ada Lovelace can send prompts to this session/)).toBeVisible();
  await expect(page.getByRole("textbox", { name: "Message to the agent" })).toHaveCount(0);
});

test("a prompt sent from elsewhere comes into the open page as it happens, without a reload", async ({ page, server, ada }) => {
  const { op, id } = await session(server, ada);
  await signIn(page, server, ada);
  await page.goto(`${server.url}/s/${id}`);
  await expect(page.getByText("No prompts yet. Send the first below.")).toBeVisible();
  await prompted(op, id, "Sent from a terminal");
  await expect(page.getByRole("article", { name: "Turn 1" })).toContainText("Sent from a terminal");
});

test("while the server is away, a prompt that couldn't be sent stays in the composer, Reconnecting hides nothing, and it goes once the server is back", async ({ page, server, ada }) => {
  const { op, id } = await session(server, ada);
  await signIn(page, server, ada);
  await page.goto(`${server.url}/s/${id}`);
  await expect(page.getByText("No prompts yet. Send the first below.")).toBeVisible();
  await server.stop();
  await expect(page.getByRole("status").filter({ hasText: "Reconnecting. The conversation shows what it had." })).toBeVisible({ timeout: 30_000 });
  const box = page.getByRole("textbox", { name: "Message to the agent" });
  await box.fill("Sent while the server was away");
  await box.press("Enter");
  await expect(page.getByRole("alert").filter({ hasText: "The prompt wasn't sent." })).toBeVisible();
  // Nothing covers the composer, and it still holds the prompt.
  await expect(box).toBeVisible();
  await expect(box).toHaveValue("Sent while the server was away");
  await server.restart(BUILD_A);
  await expect(page.getByRole("status").filter({ hasText: "Reconnecting" })).toHaveCount(0, { timeout: 60_000 });
  await box.press("Enter");
  await expect(box).toHaveValue("");
  await expect(page.getByRole("article", { name: "Turn 1" })).toContainText("Sent while the server was away");
  const detail = await op.get<{ turns: Array<{ prompt: string }> }>(`/sessions/${id}`);
  expect(detail.body.turns.map((t) => t.prompt)).toEqual(["Sent while the server was away"]);
});

test("the owner approves what the agent asks, and the request says how it was answered; someone else reads that it waits", async ({ page, server, ada, pg }) => {
  const { op, id } = await session(server, ada, true);
  const turn = await prompted(op, id, "Clean the build and run the tests");
  appendEvent(pg, server, id, turn, "turn.running", { turn_id: turn });
  askedFor(pg, server, id, turn, { id: "r1", ask: "approval", kind: "command", title: "rm -rf build", reason: "to start from a clean build" });
  await signIn(page, server, ada);
  await page.goto(`${server.url}/s/${id}`);
  const card = page.getByRole("region", { name: "The agent asks to go on" });
  await expect(card).toContainText("rm -rf build");
  await expect(card).toContainText("To start from a clean build.");
  await expectAccessible(page);
  await card.getByRole("button", { name: "Approve once" }).click();
  await expect(card).toContainText("Approved once.");
  await expect(card.getByRole("button", { name: "Approve once" })).toHaveCount(0);
  const kept = pg.sql(server.db, `SELECT state || ' ' || decision FROM agent_requests WHERE session_id = '${id}' AND id = 'r1'`);
  expect(kept).toBe("answered accept");
});

test("an answer whose connection dropped says Mend doesn't know whether it arrived, and trying again answers once", async ({ page, server, ada, pg }) => {
  const { op, id } = await session(server, ada);
  const turn = await prompted(op, id, "Clean the build");
  appendEvent(pg, server, id, turn, "turn.running", { turn_id: turn });
  askedFor(pg, server, id, turn, { id: "r1", ask: "approval", kind: "command", title: "rm -rf build" });
  await signIn(page, server, ada);
  await page.goto(`${server.url}/s/${id}`);
  let lost = false;
  await page.route(
    (url) => url.pathname === `/sessions/${id}/answer`,
    async (r) => {
      if (lost) return r.continue();
      lost = true;
      // The connection drops: the page can't tell whether the server took the answer.
      return r.abort("connectionreset");
    },
  );
  const card = page.getByRole("region", { name: "The agent asks to go on" });
  await card.getByRole("button", { name: "Approve once" }).click();
  await expect(card.getByRole("alert")).toContainText("Mend doesn't know whether your answer arrived.");
  await expect(card).not.toContainText("Nothing ran");
  // Trying again is safe, and the server takes the answer once.
  await card.getByRole("button", { name: "Approve once" }).click();
  await expect(card).toContainText("Approved once.");
  await expect.poll(() => pg.sql(server.db, `SELECT state || ' ' || decision FROM agent_requests WHERE session_id = '${id}' AND id = 'r1'`)).toBe("answered accept");
});

test("a question is answered in the person's own words, and someone else only reads that it waits for the owner", async ({ page, server, ada, pg }) => {
  const { op, id } = await session(server, ada, true);
  const turn = await prompted(op, id, "Add the discount rule");
  appendEvent(pg, server, id, turn, "turn.running", { turn_id: turn });
  // Titled as Claude Code's adapter titles a question: with a field's name, which the card never shows.
  askedFor(pg, server, id, turn, { id: "q1", ask: "question", kind: "question", title: "questions", questions: [{ id: "which", header: "Discount", text: "Which discount comes first?", options: ["Percentage", "Fixed amount"] }] });
  const link = await invite(op);
  const bea = { login: "bea", password: madeUpPassword() };
  expect((await fetch(`${server.url}/invitations/accept`, { method: "POST", headers: { "Content-Type": "application/json", Origin: server.url }, body: JSON.stringify({ token: link.token, name: "Bea Example", login: bea.login, password: bea.password }) })).status).toBe(201);
  await signIn(page, server, bea);
  await page.goto(`${server.url}/s/${id}`);
  await expect(page.getByRole("region", { name: "The agent's question" })).toContainText("Waiting for Ada Lovelace to answer.");
  // Leave the page first: with its cookie gone, its own next read would send it to sign in, and
  // that could land during the next goto and abort one or the other.
  await page.goto("about:blank");
  await page.context().clearCookies();
  await signIn(page, server, ada);
  await page.goto(`${server.url}/s/${id}`);
  const card = page.getByRole("region", { name: "The agent's question" });
  await card.getByRole("button", { name: "Send answer" }).click();
  await expect(card.getByText("Pick an answer, or write one.")).toBeVisible();
  await card.getByText("Something else").click();
  await card.getByPlaceholder("Your answer").fill("The fixed amount, then the percentage");
  await expect(card.getByText("questions", { exact: true })).toHaveCount(0);
  await card.getByRole("button", { name: "Send answer" }).click();
  await expect(card).toContainText("Answered.");
  const kept = pg.sql(server.db, `SELECT answers::text FROM agent_requests WHERE session_id = '${id}' AND id = 'q1'`);
  expect(JSON.parse(kept)).toEqual([{ question: "which", answer: "The fixed amount, then the percentage" }]);
  // Answered, the card keeps what was asked and what was chosen: also for whoever comes back later.
  await page.reload();
  const answered = page.getByRole("region", { name: "The agent's question" });
  await expect(answered).toContainText("Discount: Which discount comes first?");
  await expect(answered).toContainText("The fixed amount, then the percentage");
  await expect(answered).toContainText("Answered.");
  await expect(answered.getByText("questions", { exact: true })).toHaveCount(0);
  await expectAccessible(page);
});

test.describe("on a server that keeps logins", () => {
  test.use({ keepsLogins: true });

  test("a session that waits for the owner's word on their Git login asks them alone, with each repository by its URL", async ({ page, server, ada, pg }) => {
    const { op, id } = await session(server, ada);
    await prompted(op, id, "Fix the cart total");
    // The engine's word on the session, as it writes it when the owner's login would read someone else's project.
    pg.sql(server.db, `UPDATE sessions SET waiting = true, waiting_code = 'git_consent' WHERE id = '${id}'`);
    await signIn(page, server, ada);
    await page.goto(`${server.url}/s/${id}`);
    const question = page.getByRole("region", { name: "May your Git login be used?" });
    await expect(question).toContainText("/srv/repos/checkout");
    await expectAccessible(page);
    await question.getByRole("button", { name: "Clone without my login" }).click();
    await expect(question.getByRole("status")).toContainText("cloning them with no login");
  });
});
