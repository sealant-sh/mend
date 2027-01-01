import type { Page } from "@playwright/test";

import { appendEvent, askedToPublish, invite, type PublishAskOf, signInAs, todayAt } from "./api.ts";
import { branchAt, HIDDEN_LINE, sessionWithToolLanding } from "./changes.ts";
import { expect, expectAccessible, test } from "./fixtures.ts";
import { madeUpPassword, type Person, type Server } from "./rig.ts";

/**
 * The agent asks to publish (docs/blood-git-logins.md, 8): it called `land` or `pull_request`, and
 * its person says yes to exactly what the card shows, or no.
 *
 * On a server that keeps changes, the server asks: the test starts the landing as the agent's call
 * leaves it, and the server's lander makes the ask from the checkpoint (its files, what the host
 * runs), the change and its diffs are read from the server at the checkpoint, and a yes pushes. The
 * rig runs no machine, so what only a machine says (a turn's end) is written as the server writes
 * it; so are the asks of the states the lander is slow or unable to reach here (a pull request,
 * 10,000 files), with a server that runs no lander.
 */

const signIn = async (page: Page, server: Server, who: Pick<Person, "login" | "password">) => {
  await page.goto(`${server.url}/sign-in`);
  await page.getByLabel("Login").fill(who.login);
  await page.getByLabel("Password", { exact: true }).fill(who.password);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByRole("link", { name: "Home" })).toBeVisible();
};

const decided = (pg: Parameters<typeof appendEvent>[0], server: Server, sid: string, id: string): string => pg.sql(server.db, `SELECT state || ' ' || coalesce(decision, '') FROM agent_requests WHERE session_id = '${sid}' AND id = '${id}'`);

test.describe("the server's own ask", () => {
  test.use({ keepsChanges: true });

  test("the server asks what, where, with the file the host runs and each hidden character marked; See the change reads it at its checkpoint; a yes pushes", async ({ page, server, ada, pg, scratch }) => {
    const { sid, turn, head, target } = await sessionWithToolLanding(server, ada, pg, scratch);
    appendEvent(pg, server, sid, turn, "turn.running", { turn_id: turn });
    await signIn(page, server, ada);
    await page.goto(`${server.url}/s/${sid}`);
    const card = page.getByRole("region", { name: "The agent asks to push a branch" });
    // A repository on the server's own disk takes no Git login, so none is named.
    await expect(card).toContainText(`The agent wants to push mend/fix-login to ${target}, with the change`);
    await expect(card).toContainText(`(commit ${head.slice(0, 7)}).`);
    await expect(card).not.toContainText("Git login");
    const files = card.getByRole("list", { name: "The files it changes" });
    await expect(files.getByRole("listitem")).toHaveText([".github/workflows/ci.yml", "src/login.ts", "src/⟨U+200B⟩auth.ts"]);
    const runs = card.getByRole("group", { name: "Files the host may run" });
    await expect(runs).toContainText("The repository's host may run this file as soon as it's pushed, with the repository's secrets:");
    await expect(runs.getByRole("listitem")).toHaveText([".github/workflows/ci.yml"]);
    await expect(card).toContainText("⟨U+200B⟩ marks a character that would otherwise be hidden or change how the text reads.");
    await expect(card).not.toContainText("⟨0x");
    await expect(card).toContainText("If nobody answers before the turn ends, nothing is pushed.");
    // Each publish is asked on its own: yes or no, never "always".
    await expect(card.getByRole("button")).toHaveText(["See the change", "Push it", "Don't"]);
    await expectAccessible(page);

    // The change as it was asked about, from the server, at its checkpoint, while the turn runs.
    await card.getByRole("button", { name: "See the change" }).click();
    await expect(page.getByRole("tab", { name: /^Change/ })).toHaveAttribute("aria-selected", "true");
    await expect(page.getByRole("tab", { name: /^Change/ })).toBeFocused();
    await expect(page.getByLabel("Which change")).toHaveValue("c1");
    await expect(page.getByLabel("Which change").locator("option:checked")).toHaveText("As asked to publish");
    await page.getByRole("button", { name: /auth\.ts/ }).click();
    const diff = page.getByRole("group", { name: "Diff of src/⟨U+200B⟩auth.ts" });
    await expect(diff).toBeVisible();
    // Each mark drawn in place; a tab left alone.
    await expect(diff.locator("[data-mark]")).toHaveCount(3);
    expect(await diff.locator("[data-mark]").evaluateAll((els) => els.map((e) => e.getAttribute("data-mark")))).toEqual(["⟨U+202E⟩", "⟨U+2066⟩", "⟨U+2069⟩"]);
    // A copy of the line is the code as it is, not its marks.
    const copied = await diff
      .locator("tr", { hasText: "if (role" })
      .locator("td")
      .last()
      .evaluate((td) => {
        const range = document.createRange();
        range.selectNodeContents(td);
        const sel = window.getSelection();
        sel?.removeAllRanges();
        sel?.addRange(range);
        return sel?.toString() ?? "";
      });
    expect(copied).toBe(`  ${HIDDEN_LINE}`);
    await expectAccessible(page);
    // On a phone too: the lines are drawn once scrolled to (drawn only near the screen, as a long diff is).
    await page.setViewportSize({ width: 390, height: 844 });
    await diff.scrollIntoViewIfNeeded();
    await expect.poll(() => diff.locator("tr").first().evaluate((el) => el.checkVisibility({ contentVisibilityAuto: true }))).toBe(true);
    await expect(diff.locator("[data-mark]").first()).toBeInViewport();
    await page.setViewportSize({ width: 1280, height: 800 });
    // While the ask waits, the landing says so in the console's words, with the way back to answer it.
    const landings = page.getByRole("region", { name: "Land this change" });
    await expect(landings).toContainText("Waiting for your answer: the agent wants to push this.");
    await expect(landings).toContainText("The agent is asking to push mend/fix-login. Answer it in the conversation first.");
    await landings.getByRole("button", { name: "conversation" }).click();
    await expect(page.getByRole("tab", { name: "Conversation" })).toHaveAttribute("aria-selected", "true");
    await expect(card).toBeFocused();
    await expect(card).toBeInViewport();
    // The tab chosen again shows the whole session's, and the asked one is no longer listed.
    await page.getByRole("tab", { name: /^Change/ }).click();
    await expect(page.getByLabel("Which change")).toHaveValue("");
    await page.getByRole("tab", { name: "Conversation" }).click();

    // Yes: the server takes it, its lander pushes exactly that commit, and the card says so.
    await card.getByRole("button", { name: "Push it" }).click();
    await expect(card.getByRole("button", { name: "Push it" })).toHaveCount(0);
    await expect(card).toContainText(`Pushed mend/fix-login to ${target}.`);
    await expect.poll(() => decided(pg, server, sid, `publish-${pg.sql(server.db, `SELECT id FROM landings WHERE session_id = '${sid}'`)}`)).toMatch(/^(answered|delivered) accept$/);
    expect(branchAt(target, "mend/fix-login")).toBe(head);
    // The card says how it ended: the landing's own note doesn't say it again.
    await expect(page.getByText("Landed on mend/fix-login.")).toHaveCount(0);
  });

  test("a no pushes nothing, and the landing's end says it was declined", async ({ page, server, ada, pg, scratch }) => {
    const { sid, turn, target } = await sessionWithToolLanding(server, ada, pg, scratch);
    appendEvent(pg, server, sid, turn, "turn.running", { turn_id: turn });
    await signIn(page, server, ada);
    await page.goto(`${server.url}/s/${sid}`);
    const card = page.getByRole("region", { name: "The agent asks to push a branch" });
    await card.getByRole("button", { name: "Don't" }).click();
    await expect(card).toContainText("Declined: nothing was pushed.");
    // Said once, on the card: the landing's note ("Nothing was pushed to mend/fix-login: it was declined.") isn't shown under it.
    await expect(page.getByText("Nothing was pushed to mend/fix-login")).toHaveCount(0);
    expect(branchAt(target, "mend/fix-login")).toBe("");
  });
});

const session = async (server: Server, ada: Person, shared = false) => {
  const op = await signInAs(server, ada);
  const project = await op.post<{ id: string }>("/projects", { name: "app", repositories: ["https://github.com/acme/app"], shared });
  expect(project.status).toBe(201);
  const made = await op.post<{ id: string }>("/sessions", { project_id: project.body.id, title: "Fix the login redirect" });
  expect(made.status).toBe(201);
  const turn = await op.post<{ id: string }>(`/sessions/${made.body.id}/prompts`, { text: "Fix the login redirect loop, then push it." });
  expect(turn.status).toBe(202);
  return { op, id: made.body.id, turn: turn.body.id };
};

const file = (path: string, extra: Partial<PublishAskOf["files"][number]> = {}) => ({ path, status: "modified", added: 4, removed: 1, binary: false, ...extra });

const land = (): Omit<PublishAskOf, "landing"> => ({
  tool: "land",
  branch: "mend/fix-login",
  repository: "github.com/acme/app",
  login: "ada-gh",
  checkpoint: 4,
  commit: "3f9c2e1aa0b1c2d3e4f5a6b7c8d9e0f1a2b3c4d5",
  saved_at: todayAt("14:02"),
  files: [file("src/login.ts"), file("src/session.ts"), file(".github/workflows/\u200bci.yml", { status: "added", removed: 0 }), file("a\ufffdb.txt", { path_hex: "61ff622e747874", status: "added" })],
  forge_runs: [file(".github/workflows/\u200bci.yml", { status: "added", removed: 0 })],
});

test("an ask to push on GitHub names the login and the host, marks a byte that isn't text, and says each state of its landing", async ({ page, server, ada, pg }) => {
  const { id, turn } = await session(server, ada);
  appendEvent(pg, server, id, turn, "turn.running", { turn_id: turn });
  const landing = askedToPublish(pg, server, id, turn, "r1", land());
  await signIn(page, server, ada);
  await page.goto(`${server.url}/s/${id}`);
  const card = page.getByRole("region", { name: "The agent asks to push a branch" });
  await expect(card).toContainText("The agent wants to push mend/fix-login to github.com/acme/app, under your Git login ada-gh, with the change saved at 14:02 (commit 3f9c2e1).");
  await expect(card.getByRole("list", { name: "The files it changes" }).getByRole("listitem")).toHaveText(["src/login.ts", "src/session.ts", ".github/workflows/⟨U+200B⟩ci.yml", "a⟨0xFF⟩b.txt"]);
  await expect(card.getByRole("group", { name: "Files the host may run" })).toContainText("github.com may run this file as soon as it's pushed, with the repository's secrets:");
  await expect(card).toContainText("⟨U+200B⟩ marks a character that would otherwise be hidden or change how the text reads, and ⟨0xFF⟩ a byte that isn't text.");
  await card.getByRole("button", { name: "Push it" }).click();
  await expect(card).toContainText("Accepted: pushing mend/fix-login…");
  await expect.poll(() => decided(pg, server, id, "r1")).toBe("answered accept");
  // This rig runs no lander: how the push ends is written as the lander writes it.
  appendEvent(pg, server, id, "", "landing.ended", { landing, branch: "mend/fix-login", state: "refused", reason: "github.com refused the push: mend/fix-login is protected" });
  await expect(card).toContainText("Accepted, but not pushed: github.com refused the push: mend/fix-login is protected.");
  await expectAccessible(page);
});

test("an ask that ends while it is open here takes its buttons away, and focus goes to what it came to", async ({ page, server, ada, pg }) => {
  const { id, turn } = await session(server, ada);
  appendEvent(pg, server, id, turn, "turn.running", { turn_id: turn });
  askedToPublish(pg, server, id, turn, "r1", land());
  await signIn(page, server, ada);
  await page.goto(`${server.url}/s/${id}`);
  const card = page.getByRole("region", { name: "The agent asks to push a branch" });
  await card.getByRole("button", { name: "Push it" }).focus();
  // The turn ends before anyone answers: the server closes the request, as it does when the node says the turn ended.
  pg.sql(server.db, `UPDATE agent_requests SET state = 'closed', why = 'the turn ended before anyone answered' WHERE session_id = '${id}' AND id = 'r1'`);
  appendEvent(pg, server, id, turn, "turn.request_closed", { turn_id: turn, request_id: "r1", reason: "the turn ended before anyone answered" });
  const said = card.getByText("The turn ended before anyone answered: nothing was pushed.");
  await expect(said).toBeVisible();
  await expect(card.getByRole("button", { name: "Push it" })).toHaveCount(0);
  await expect(said).toBeFocused();
  await expectAccessible(page);
});

test("two tabs answer the same ask: the second reads that it no longer waits, then what the first said", async ({ page, server, ada, pg }) => {
  const { id, turn } = await session(server, ada);
  appendEvent(pg, server, id, turn, "turn.running", { turn_id: turn });
  askedToPublish(pg, server, id, turn, "r1", land());
  await signIn(page, server, ada);
  await page.goto(`${server.url}/s/${id}`);
  const card = page.getByRole("region", { name: "The agent asks to push a branch" });
  await expect(card.getByRole("button", { name: "Don't" })).toBeVisible();
  // Another tab's yes, as the server takes it, before its event reaches this tab: both pressed at once.
  pg.sql(server.db, `UPDATE agent_requests SET state = 'answered', decision = 'accept' WHERE session_id = '${id}' AND id = 'r1'`);
  await card.getByRole("button", { name: "Don't" }).click();
  await expect(card.getByRole("alert")).toContainText("The request no longer waits.");
  // Nothing of this tab's was taken: the other's yes stands.
  expect(decided(pg, server, id, "r1")).toBe("answered accept");
  // Then the yes reaches this tab: it reads it, and its focus, on the buttons that went, goes there.
  appendEvent(pg, server, id, turn, "turn.answer", { turn_id: turn, request_id: "r1", decision: "accept", by: "owner" });
  const said = card.getByText("Accepted: pushing mend/fix-login…");
  await expect(said).toBeVisible();
  await expect(card.getByRole("alert")).toHaveCount(0);
  await expect(said).toBeFocused();
});

test("an ask of 12,345 files, cut, keeps its buttons close, counts the files the host may run, and names what earlier commits hold", async ({ page, server, ada, pg }) => {
  const { id, turn } = await session(server, ada);
  appendEvent(pg, server, id, turn, "turn.running", { turn_id: turn });
  const many = Array.from({ length: 10_000 }, (_, i) => file(`src/generated/part-${String(i).padStart(5, "0")}.ts`));
  const runs = [file(".github/workflows/ci.yml"), file(".github/workflows/release.yml"), file(".gitlab-ci.yml")];
  askedToPublish(pg, server, id, turn, "r1", { ...land(), files: many, files_count: 12_345, cut: true, forge_runs: runs, forge_runs_count: 5, forge_runs_cut: true, commits: 3, earlier: ["leak.env", "config/\u200bsecret.pem"], earlier_cut: true });
  await signIn(page, server, ada);
  await page.goto(`${server.url}/s/${id}`);
  const card = page.getByRole("region", { name: "The agent asks to push a branch" });
  await expect(card).toContainText("It changes 12,345 files:");
  // The files the host may run, though none of them is among the files drawn, and how many more.
  const host = card.getByRole("group", { name: "Files the host may run" });
  await expect(host).toContainText("github.com may run these files as soon as they're pushed, with the repository's secrets:");
  await expect(host.getByRole("listitem")).toHaveText([".github/workflows/ci.yml", ".github/workflows/release.yml", ".gitlab-ci.yml", "And 2 more."]);
  // What earlier commits hold goes too, marked.
  const earlier = card.getByRole("group", { name: "Files earlier commits hold" });
  await expect(earlier).toContainText("It pushes 3 commits. Earlier ones hold files that aren't in the change below, and they're pushed too:");
  await expect(earlier.getByRole("listitem")).toHaveText(["leak.env", "config/⟨U+200B⟩secret.pem", "And more."]);
  await expect(card.getByRole("list", { name: "The files it changes" })).toContainText("And 11,845 more: See the change lists the first 10,000.");
  // The list scrolls in its own box: the card stays short, and its buttons a screen's reach from its start.
  const box = await card.boundingBox();
  expect(box?.height ?? 0).toBeLessThan(760);
  await card.getByRole("button", { name: "Push it" }).scrollIntoViewIfNeeded();
  await expect(card.getByRole("button", { name: "Push it" })).toBeInViewport();
  await expectAccessible(page);
});

test("an ask to open a pull request shows its title and description exactly as the host gets them, whom it notifies and where its links go; someone else reads that it waits", async ({ page, server, ada, pg }) => {
  const { op, id, turn } = await session(server, ada, true);
  appendEvent(pg, server, id, turn, "turn.running", { turn_id: turn });
  askedToPublish(pg, server, id, turn, "r1", {
    ...land(),
    tool: "pull_request",
    files: [file("src/login.ts")],
    forge_runs: [],
    base: "main",
    title: "Fix the login redirect loop",
    body: "Fixes #41. The redirect now stops after the first 302.\n<!-- hidden from readers -->\nSee [the docs](https://example.com/phish) \u202etxt.exe",
    notifies: ["@alice", "@acme/security", "#41"],
    links: [{ words: "the docs", address: "https://example.com/phish" }],
  });
  const link = await invite(op);
  const bea = { login: "bea", password: madeUpPassword() };
  expect((await fetch(`${server.url}/invitations/accept`, { method: "POST", headers: { "Content-Type": "application/json", Origin: server.url }, body: JSON.stringify({ token: link.token, name: "Bea Example", login: bea.login, password: bea.password }) })).status).toBe(201);
  await signIn(page, server, bea);
  await page.goto(`${server.url}/s/${id}`);
  const theirs = page.getByRole("region", { name: "The agent asks to open a pull request" });
  await expect(theirs).toContainText("under the Git login ada-gh of Ada Lovelace");
  await expect(theirs).toContainText("Waiting for Ada Lovelace to answer. If nobody answers before the turn ends, nothing is pushed or opened.");
  await expect(theirs.getByRole("button", { name: "Open it" })).toHaveCount(0);
  await page.goto("about:blank");
  await page.context().clearCookies();
  await signIn(page, server, ada);
  await page.goto(`${server.url}/s/${id}`);
  const card = page.getByRole("region", { name: "The agent asks to open a pull request" });
  await expect(card).toContainText("The agent wants to open a pull request on github.com/acme/app, from mend/fix-login into main, under your Git login ada-gh, with the change saved at 14:02 (commit 3f9c2e1).");
  await expect(card).toContainText("Description, exactly as github.com will get it");
  await expect(card.getByLabel("The title")).toHaveText("Fix the login redirect loop");
  // Raw: the comment and the link's address are there as they will be sent, and the override marked.
  await expect(card.getByLabel("The description")).toHaveText("Fixes #41. The redirect now stops after the first 302.\n<!-- hidden from readers -->\nSee [the docs](https://example.com/phish) ⟨U+202E⟩txt.exe");
  await expect(card).toContainText("It would notify, or close: @alice, @acme/security, #41");
  await expect(card).toContainText("“the docs” → https://example.com/phish");
  await expect(card.getByRole("button")).toHaveText(["See the change", "Open it", "Don't"]);
  await expectAccessible(page);
});

test("an ask to open a pull request whose lists the server cut says how many more it would notify and how many more links there are", async ({ page, server, ada, pg }) => {
  const { id, turn } = await session(server, ada);
  appendEvent(pg, server, id, turn, "turn.running", { turn_id: turn });
  // The server keeps the first 200 it would notify and the first 100 links, and counts them all.
  askedToPublish(pg, server, id, turn, "r1", {
    ...land(),
    tool: "pull_request",
    files: [file("src/login.ts")],
    forge_runs: [],
    base: "main",
    title: "Fix the login redirect loop",
    body: "Fixes #41.",
    notifies: ["@alice", "#41"],
    notifies_count: 1_202,
    links: [{ words: "the docs", address: "https://example.com/docs" }],
    links_count: 41,
  });
  await signIn(page, server, ada);
  await page.goto(`${server.url}/s/${id}`);
  const card = page.getByRole("region", { name: "The agent asks to open a pull request" });
  await expect(card).toContainText("It would notify, or close: @alice, #41, and 1,200 more");
  await expect(card.getByRole("listitem").filter({ hasText: "and 40 more" })).toHaveText("and 40 more");
  await expectAccessible(page);
});

test("an ask to push a branch whose commits would notify more than the server kept says how many more", async ({ page, server, ada, pg }) => {
  const { id, turn } = await session(server, ada);
  appendEvent(pg, server, id, turn, "turn.running", { turn_id: turn });
  askedToPublish(pg, server, id, turn, "r1", { ...land(), files: [file("src/login.ts")], forge_runs: [], notifies: ["@bob"], notifies_count: 3 });
  await signIn(page, server, ada);
  await page.goto(`${server.url}/s/${id}`);
  const card = page.getByRole("region", { name: "The agent asks to push a branch" });
  await expect(card).toContainText("Its commits' messages would notify, or close: @bob, and 2 more");
});

test("a description of 65,536 characters, every one marked, two kinds alternating, scrolls in its box, and the card answers within a second on a CPU four times slower", async ({ page, server, ada, pg }) => {
  const { id, turn } = await session(server, ada);
  appendEvent(pg, server, id, turn, "turn.running", { turn_id: turn });
  // Two hidden characters alternating: joining runs of one would not bound this.
  askedToPublish(pg, server, id, turn, "r1", { ...land(), tool: "pull_request", files: [file("src/login.ts")], forge_runs: [], base: "main", title: "Fix the login redirect loop", body: "\u200b\u200c".repeat(32_768) });
  await signIn(page, server, ada);
  // The longest time the page doesn't react, from Chromium's own long tasks, while it draws the card.
  await page.addInitScript(() => {
    const w = window as unknown as { mendLongest: number };
    w.mendLongest = 0;
    new PerformanceObserver((l) => {
      for (const e of l.getEntries()) w.mendLongest = Math.max(w.mendLongest, e.duration);
    }).observe({ type: "longtask", buffered: true });
  });
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Emulation.setCPUThrottlingRate", { rate: 4 });
  const start = Date.now();
  await page.goto(`${server.url}/s/${id}`);
  const card = page.getByRole("region", { name: "The agent asks to open a pull request" });
  await expect(card.getByRole("button", { name: "Open it" })).toBeVisible();
  const shownIn = Date.now() - start;
  const longest = await page.evaluate(() => (window as unknown as { mendLongest: number }).mendLongest);
  await cdp.send("Emulation.setCPUThrottlingRate", { rate: 1 });
  test.info().annotations.push({ type: "at 4x", description: `shown in ${shownIn} ms, longest task ${Math.round(longest)} ms` });
  // The card, and its answer, within about a second; the page never held for one.
  expect(shownIn).toBeLessThan(2_000);
  expect(longest).toBeLessThan(1_000);
  const description = card.getByLabel("The description");
  const box = await description.boundingBox();
  expect(box?.height ?? 0).toBeLessThanOrEqual(260);
  expect(await description.evaluate((el) => el.scrollHeight > el.clientHeight)).toBe(true);
  // Every character is in the page, each spelled out; a few hundred of them are elements.
  expect(await description.evaluate((el) => (el.textContent ?? "").length)).toBe(32_768 * "⟨U+200B⟩⟨U+200C⟩".length);
  expect(await description.evaluate((el) => el.querySelectorAll("*").length)).toBeLessThan(1_000);
  // Text streams on while it is open: the card isn't worked out again for it.
  appendEvent(pg, server, id, turn, "turn.text", { turn_id: turn, text: "Waiting for your answer." });
  await expect(page.getByText("Waiting for your answer.")).toBeVisible();
  await card.getByRole("button", { name: "Don't" }).click();
  await expect.poll(() => decided(pg, server, id, "r1")).toBe("answered decline");
});

test("when the server couldn't read where the commit's links lead, the card says every file is taken as one the host may run", async ({ page, server, ada, pg }) => {
  const { id, turn } = await session(server, ada);
  appendEvent(pg, server, id, turn, "turn.running", { turn_id: turn });
  const files = [file("src/login.ts"), file("docs/notes.md")];
  askedToPublish(pg, server, id, turn, "r1", { ...land(), files, files_count: 2, forge_runs: files, forge_runs_count: 2, forge_runs_unknown: true });
  await signIn(page, server, ada);
  await page.goto(`${server.url}/s/${id}`);
  const host = page.getByRole("region", { name: "The agent asks to push a branch" }).getByRole("group", { name: "Files the host may run" });
  await expect(host).toContainText("The server couldn't read where the commit's links lead, so every file it changes is taken as one github.com may run.");
  await expect(host.getByRole("listitem")).toHaveText(["src/login.ts", "docs/notes.md"]);
  await expectAccessible(page);
});

for (const [what, eventPublish] of [["a newer shape", { tool: 5, branch: ["mend/x"] }], ["none", null]] as const) {
  test(`an ask to publish the console can't read (${what}) offers no yes, only no`, async ({ page, server, ada, pg }) => {
    const { id, turn } = await session(server, ada);
    appendEvent(pg, server, id, turn, "turn.running", { turn_id: turn });
    askedToPublish(pg, server, id, turn, "r1", land(), "asking", eventPublish);
    await signIn(page, server, ada);
    await page.goto(`${server.url}/s/${id}`);
    const card = page.getByRole("region", { name: "The agent asks to publish" });
    await expect(card).toContainText("The agent asks to publish its work. Mend can't show what this asks, so it can't be accepted here.");
    // Never the ordinary approval's buttons, whose yes would push what nobody saw.
    await expect(card.getByRole("button")).toHaveText(["Don't"]);
    await expect(page.getByRole("button", { name: /Approve|Always allow|Push it/ })).toHaveCount(0);
    await expectAccessible(page);
    await card.getByRole("button", { name: "Don't" }).click();
    await expect(card).toContainText("Declined: nothing was pushed.");
    await expect.poll(() => decided(pg, server, id, "r1")).toBe("answered decline");
  });
}

test("right-to-left words beside an address leave the address where it is: each text the agent wrote is its own isolate", async ({ page, server, ada, pg }) => {
  const { id, turn } = await session(server, ada);
  appendEvent(pg, server, id, turn, "turn.running", { turn_id: turn });
  // Hebrew words, then an address that starts with digits: without isolates, the digits join the
  // right-to-left run, and the arrow and the address are drawn before the words.
  askedToPublish(pg, server, id, turn, "r1", { ...land(), tool: "pull_request", files: [file("docs/\u05e9\u05dc\u05d5\u05dd.md")], forge_runs: [], base: "main", title: "\u05ea\u05d9\u05e7\u05d5\u05df 42", body: "See the docs.", links: [{ words: "\u05e9\u05dc\u05d5\u05dd", address: "456.example/a" }] });
  await signIn(page, server, ada);
  await page.goto(`${server.url}/s/${id}`);
  const link = page.getByRole("region", { name: "The agent asks to open a pull request" }).getByRole("listitem").filter({ hasText: "456.example/a" });
  const words = await link.locator("bdi").first().boundingBox();
  const address = await link.locator("bdi[dir=ltr]").boundingBox();
  expect(await link.locator("bdi[dir=ltr]").textContent()).toBe("456.example/a");
  // The words, then the arrow, then the address, left to right, as the line reads.
  expect((words?.x ?? 0) + (words?.width ?? 0)).toBeLessThanOrEqual(address?.x ?? 0);
  const path = page.getByRole("list", { name: "The files it changes" }).locator("bdi[dir=ltr]");
  await expect(path).toHaveText("docs/\u05e9\u05dc\u05d5\u05dd.md");
});
