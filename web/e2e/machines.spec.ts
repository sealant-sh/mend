import type { Page, Route } from "@playwright/test";

import { personId, signInAs } from "./api.ts";
import { expect, expectAccessible, test } from "./fixtures.ts";
import type { Person, Postgres, Server } from "./rig.ts";

/**
 * The machines page. The rig runs no machine, so none is connected (a machine is connected only
 * while its channel is open): a machine is written as the server keeps one, which makes it never
 * heard from, silent or drained for real, and the page's changes to it are the real server's. A
 * connected machine, full or too old, is an answer the test serves.
 */

const signIn = async (page: Page, server: Server, who: Pick<Person, "login" | "password">) => {
  await page.goto(`${server.url}/sign-in`);
  await page.getByLabel("Login").fill(who.login);
  await page.getByLabel("Password", { exact: true }).fill(who.password);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByRole("link", { name: "Home" })).toBeVisible();
};

/** A machine as pairing leaves it, the person's own (`owner`) or the organization's; heard from `seen` ago, or never. */
const machineRow = (pg: Postgres, server: Server, m: { readonly name: string; readonly owner: string | null; readonly seen: string | null; readonly drained?: boolean }) =>
  pg.sql(
    server.db,
    `INSERT INTO nodes (name, token_sha256, organization_id, owner_id, paired_by, platform, version, slots, last_seen_at, drained_at)
     SELECT '${m.name}', decode(md5(random()::text) || md5(random()::text), 'hex'), (SELECT id FROM organizations ORDER BY created_at LIMIT 1), ${m.owner === null ? "NULL" : `'${m.owner}'`}, ${m.owner === null ? "NULL" : `'${m.owner}'`},
       'linux/amd64', '0.1.0-blood', 4, ${m.seen === null ? "NULL" : `now() - interval '${m.seen}'`}, ${m.drained === true ? "now()" : "NULL"}`,
  );

/** A session of Ada's, in a project of her own. */
const sessionOf = async (op: Awaited<ReturnType<typeof signInAs>>): Promise<string> => {
  const project = (await op.post<{ id: string }>("/projects", { name: "checkout", repositories: ["/srv/repos/checkout"] })).body.id;
  return (await op.post<{ id: string }>("/sessions", { project_id: project, title: "Fix the cart total" })).body.id;
};

/** Session `sid` placed on machine `name`, with a workspace there not removed yet, as a machine that ran it leaves one. */
const workspaceOn = (pg: Postgres, server: Server, sid: string, name: string) => {
  pg.sql(server.db, `UPDATE sessions SET node_id = (SELECT id::text FROM nodes WHERE name = '${name}') WHERE id = '${sid}'`);
  pg.sql(server.db, `INSERT INTO workspaces (session_id, node_id, name, inc) SELECT '${sid}', id::text, 'ws-${name}', 1 FROM nodes WHERE name = '${name}'`);
};

const item = (page: Page, name: string) => page.getByRole("listitem").filter({ has: page.getByRole("heading", { name, exact: true }) });

test("with no machine, the page is the way in: what a machine is for, the one command, and what happens after", async ({ page, server, ada }) => {
  await signIn(page, server, ada);
  await page.getByRole("link", { name: "Machines" }).click();
  await expect(page.getByRole("heading", { name: "No machines yet" })).toBeVisible();
  await expect(page.getByText("A machine runs your sessions")).toBeVisible();
  await expect(page.getByText(/A machine is a Linux computer with Docker, or KVM for microVMs, and Mend installed/)).toBeVisible();
  // The rig's server answers on 127.0.0.1: another computer couldn't reach it, and the page says so.
  await expect(page.getByText("This server answers on its own computer only.")).toBeVisible();
  await expect(page.getByText("On this computer, run:")).toBeVisible();
  await expect(page.getByLabel("The command to run on the machine")).toHaveText(`mend node pair ${server.url}`);
  await expect(page.getByText(/Open the link here, signed in, and approve the code/)).toBeVisible();
  await expectAccessible(page);
});

test("a machine never heard from, one gone silent and one drained each say so, and sessions wait when no other machine may take them", async ({ page, server, ada, pg }) => {
  const op = await signInAs(server, ada);
  const me = await personId(op, ada.login);
  machineRow(pg, server, { name: "big-box", owner: null, seen: null });
  machineRow(pg, server, { name: "mac-mini", owner: me, seen: "3 minutes" });
  machineRow(pg, server, { name: "laptop", owner: me, seen: "1 hour", drained: true });
  await signIn(page, server, ada);
  await page.goto(`${server.url}/m`);
  await expect(item(page, "big-box")).toContainText("Paired, but never heard from. Is mend-node running on it?");
  await expect(item(page, "big-box")).toContainText("The organization's");
  await expect(item(page, "mac-mini")).toContainText("Not heard from for 3 minutes. What it hadn't saved is only on it. Its sessions wait for it, as no other machine may take them.");
  await expect(item(page, "mac-mini")).toContainText("Yours");
  // Drained and silent: the one to act on first leads, the other follows as a fact.
  await expect(item(page, "laptop").locator("p").first()).toHaveText(/^Not heard from for an hour\./);
  await expect(item(page, "laptop")).toContainText("Drained: it takes nothing new.");
  await expectAccessible(page);
});

test("rename, drain, undrain, sessions at once, remove and forget, each on the real server", async ({ page, server, ada, pg }) => {
  const op = await signInAs(server, ada);
  const me = await personId(op, ada.login);
  machineRow(pg, server, { name: "mac-mini", owner: me, seen: "2 minutes" });
  machineRow(pg, server, { name: "old-box", owner: me, seen: "3 days" });
  await signIn(page, server, ada);
  await page.goto(`${server.url}/m`);
  const mini = item(page, "mac-mini");
  await mini.getByRole("button", { name: "Rename…" }).click();
  await mini.getByLabel("Name", { exact: true }).fill("studio");
  await mini.getByRole("button", { name: "Save" }).click();
  const studio = item(page, "studio");
  await expect(studio).toBeVisible();
  // Drain says what it does before it's pressed.
  await expect(studio.getByRole("button", { name: "Drain" })).toHaveAccessibleDescription(/it takes nothing new; each session on it is saved and stopped/);
  await studio.getByRole("button", { name: "Drain" }).click();
  await expect(studio).toContainText("Drained: it takes nothing new.");
  // Undrain took the button's place: focus is on the machine, never lost at the top of the page.
  await expect(studio).toBeFocused();
  await studio.getByRole("button", { name: "Undrain" }).click();
  await expect(studio.getByRole("button", { name: "Drain" })).toBeVisible();
  await expect(studio).toBeFocused();
  await studio.getByRole("button", { name: "Sessions at once…" }).click();
  await studio.getByLabel("Sessions it runs at once").fill("2");
  await studio.getByRole("button", { name: "Save" }).click();
  await expect(studio).toContainText("Runs 0 of the 2 sessions it runs at once.");
  // A workspace on it, not removed yet: its removal waits for it, so "Being removed" stays.
  workspaceOn(pg, server, await sessionOf(op), "studio");
  // Remove: what it does, in a dialog, and no word to type.
  await studio.getByRole("button", { name: "Remove…" }).click();
  const remove = page.getByRole("alertdialog", { name: "Remove studio?" });
  await expect(remove).toContainText("Each session on it is saved and stopped");
  await expect(remove.getByRole("textbox")).toHaveCount(0);
  await remove.getByRole("button", { name: "Remove studio" }).click();
  await expect(studio).toContainText("Being removed");
  await expect(studio).toBeFocused();
  // Forget, for a machine that won't come back: what is written off, and its word typed.
  const old = item(page, "old-box");
  await old.getByRole("button", { name: "Forget…" }).click();
  const forget = page.getByRole("alertdialog", { name: "Forget old-box?" });
  await expect(forget).toContainText("written off: nothing.");
  await expect(forget.getByRole("button", { name: "Forget old-box" })).toBeDisabled();
  await forget.getByLabel("Type forget to lose it").fill("forget");
  await forget.getByRole("button", { name: "Forget old-box" }).click();
  await expect(forget).toHaveCount(0);
  await expect(item(page, "old-box")).toHaveCount(0);
  // The machine is gone: the page says so, and focus is on the page it was on.
  await expect(page.getByRole("status").filter({ hasText: "old-box was forgotten." })).toBeVisible();
  await expect(page.locator("main")).toBeFocused();
});

test("an empty machine removed goes at once: the page says so, and focus is on the page", async ({ page, server, ada, pg }) => {
  const op = await signInAs(server, ada);
  const me = await personId(op, ada.login);
  machineRow(pg, server, { name: "spare", owner: me, seen: "2 minutes" });
  machineRow(pg, server, { name: "mac-mini", owner: me, seen: "2 minutes" });
  await signIn(page, server, ada);
  await page.goto(`${server.url}/m`);
  const spare = item(page, "spare");
  await spare.getByRole("button", { name: "Remove…" }).click();
  const remove = page.getByRole("alertdialog", { name: "Remove spare?" });
  await remove.getByRole("button", { name: "Remove spare" }).click();
  // The dialog gone, the list is the page's again (an open dialog hides it from the count below).
  await expect(remove).toHaveCount(0);
  // Nothing on it: it goes as soon as the server's next pass sees it empty, whichever read shows it.
  await expect(page.getByRole("heading", { name: "spare", exact: true })).toHaveCount(0);
  await expect(page.getByRole("status").filter({ hasText: "spare was removed." })).toBeVisible();
  await expect(page.locator("main")).toBeFocused();
  await expect(item(page, "mac-mini")).toBeVisible();
});

const json = (r: Route, body: unknown) => r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(body) });

test("machines that can't take work come first; two reasons say the first to act on; another member's machine is named, never with a pronoun", async ({ page, server, ada }) => {
  await page.route(
    (url) => url.pathname === "/machines",
    (r) =>
      json(r, {
        server_version: "0.2.0",
        machines: [
          { id: "a", name: "alpha", whose: "organization", owner: "", state: "connected", seen_secs: 4, slots: 4, sessions: 1, running: 1, free_memory_mib: 12_288, free_disk_mib: 81_920, reported_secs: 20, version: "0.2.0", platform: "linux/amd64" },
          { id: "b", name: "beta", whose: "organization", owner: "", state: "connected", seen_secs: 2, slots: 2, sessions: 2, running: 2, version: "0.1.0", version_problem: "upgrade mend-node on it to 0.2.0", platform: "linux/amd64" },
          { id: "c", name: "bea-laptop", whose: "person", owner: "Bea Example", state: "connected", seen_secs: 9, limited: true },
        ],
      }),
  );
  await signIn(page, server, ada);
  await page.goto(`${server.url}/m`);
  await expect(item(page, "beta")).toBeVisible();
  const names = await page.getByRole("heading", { level: 2 }).allTextContents();
  expect(names[0]).toBe("beta");
  // Too old and full: the version is the one to act on first; full follows as a fact.
  await expect(item(page, "beta").locator("p").first()).toHaveText("It takes no new work: it runs 0.1.0, and this server 0.2.0. Upgrade mend-node on it to 0.2.0.");
  await expect(item(page, "beta")).toContainText("Runs 2 of the 2 sessions it runs at once, 2 with a turn going.");
  await expect(item(page, "alpha")).toContainText("Connected.");
  await expect(item(page, "alpha")).toContainText("Runs 1 of the 4 sessions it runs at once, 1 with a turn going.");
  await expect(item(page, "bea-laptop")).toContainText("Bea Example's own machine. Only Bea Example manages it; you may remove it.");
  await expect(item(page, "bea-laptop").getByRole("button", { name: "Drain" })).toHaveCount(0);
  await expect(item(page, "bea-laptop").getByRole("button", { name: "Remove…" })).toBeVisible();
});

test("a machine that couldn't prepare its workspace image comes with those that can't take work and says it tries again; one preparing says so; one that hasn't said, nothing", async ({ page, server, ada }) => {
  await page.route(
    (url) => url.pathname === "/machines",
    (r) =>
      json(r, {
        server_version: "0.2.0",
        machines: [
          { id: "00000000-0000-4000-8000-0000000000a1", name: "alpha", whose: "organization", owner: "", state: "connected", seen_secs: 4, slots: 4, sessions: 0, running: 0, version: "0.2.0", platform: "linux/amd64", image: "mend-base:3f2a", image_state: "ready" },
          { id: "00000000-0000-4000-8000-0000000000a2", name: "beta", whose: "organization", owner: "", state: "connected", seen_secs: 2, slots: 4, sessions: 0, running: 0, version: "0.2.0", platform: "linux/amd64", image: "mend-base:3f2a", image_state: "preparing" },
          { id: "00000000-0000-4000-8000-0000000000a3", name: "gamma", whose: "organization", owner: "", state: "connected", seen_secs: 3, slots: 4, sessions: 0, running: 0, version: "0.2.0", platform: "linux/amd64", image: "mend-base:3f2a", image_state: "failed", image_why: "docker build: no space left on device" },
          { id: "00000000-0000-4000-8000-0000000000a4", name: "delta", whose: "organization", owner: "", state: "connected", seen_secs: 3, slots: 4, sessions: 0, running: 0, version: "0.2.0", platform: "linux/amd64" },
        ],
      }),
  );
  await signIn(page, server, ada);
  await page.goto(`${server.url}/m`);
  await expect(item(page, "gamma")).toBeVisible();
  // The one that can't take work comes first; the one preparing next, with drained and full.
  const names = await page.getByRole("heading", { level: 2 }).allTextContents();
  expect(names.slice(0, 2)).toEqual(["gamma", "beta"]);
  await expect(item(page, "gamma").locator("p").first()).toHaveText("It couldn't prepare its workspace image (mend-base:3f2a): docker build: no space left on device. It tries again by itself, and takes no new session until it has it.");
  await expect(item(page, "beta").locator("p").first()).toHaveText("Getting its workspace image (mend-base:3f2a) ready: it takes a new session once it has it.");
  await expect(item(page, "alpha")).toContainText("Workspace image mend-base:3f2a, ready.");
  // One that hasn't said anything of its image says nothing of it.
  await expect(item(page, "delta")).not.toContainText("image");
  await expectAccessible(page);
});

test("a session that waits for its machines' workspace image says so on its page, with each machine's reason", async ({ page, server, ada }) => {
  const op = await signInAs(server, ada);
  const project = (await op.post<{ id: string }>("/projects", { name: "checkout", repositories: ["/srv/repos/checkout"] })).body.id;
  const sid = (await op.post<{ id: string }>("/sessions", { project_id: project, title: "Fix the cart total" })).body.id;
  // The session waits on the image, as the server's summary says it; and its machines, as it answers.
  await page.route(
    (url) => url.pathname === "/summaries",
    async (route) => {
      const real = await route.fetch();
      const body = (await real.json()) as { sessions: Array<Record<string, unknown>> };
      await route.fulfill({ response: real, json: { ...body, sessions: body.sessions.map((x) => (x["id"] === sid ? { ...x, state: "waiting", waiting_on: "machine", waiting_reason: "image_preparing" } : x)) } });
    },
  );
  await page.route(
    (url) => url.pathname === `/sessions/${sid}/machines`,
    (r) => json(r, { said: "no machine can run it now (studio: it is getting the workspace image ready)", machines: [{ id: "00000000-0000-4000-8000-0000000000a1", name: "studio", connected: true, why_not: "it is getting the workspace image ready" }] }),
  );
  await signIn(page, server, ada);
  await page.goto(`${server.url}/s/${sid}`);
  const where = page.getByRole("region", { name: "Where it could run" });
  await expect(where).toContainText("No machine can run it now (studio: it is getting the workspace image ready).");
  await expect(where).toContainText("studio: It is getting the workspace image ready.");
});

test("a session that waits for a machine says why on its page, with the way to add one", async ({ page, server, ada }) => {
  const op = await signInAs(server, ada);
  const project = (await op.post<{ id: string }>("/projects", { name: "checkout", repositories: ["/srv/repos/checkout"] })).body.id;
  const sid = (await op.post<{ id: string }>("/sessions", { project_id: project, title: "Fix the cart total" })).body.id;
  expect((await op.post(`/sessions/${sid}/prompts`, { text: "Go on" })).status).toBe(202);
  await signIn(page, server, ada);
  await page.goto(`${server.url}/s/${sid}`);
  const where = page.getByRole("region", { name: "Where it could run" });
  await expect(where).toHaveText("No machine can run it yet. Add a machine");
  // Said once: no command for the CLI, and no second line in the conversation.
  await expect(page.getByText(/mend node pair/)).toHaveCount(0);
  await expect(page.getByText(/No machine is connected/i)).toHaveCount(0);
  await where.getByRole("link", { name: "Add a machine" }).click();
  await expect(page.getByRole("heading", { name: "No machines yet" })).toBeVisible();
});

test("a session whose machines can't be read says why it waits in the server's words, as a status", async ({ page, server, ada }) => {
  const op = await signInAs(server, ada);
  const project = (await op.post<{ id: string }>("/projects", { name: "checkout", repositories: ["/srv/repos/checkout"] })).body.id;
  const sid = (await op.post<{ id: string }>("/sessions", { project_id: project, title: "Fix the cart total" })).body.id;
  expect((await op.post(`/sessions/${sid}/prompts`, { text: "Go on" })).status).toBe(202);
  await page.route(`${server.url}/sessions/${sid}/machines`, (r) => r.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: "internal", message: "the server could not answer" }) }));
  await signIn(page, server, ada);
  await page.goto(`${server.url}/s/${sid}`);
  await expect(page.getByRole("status").filter({ hasText: "No machine is connected; the prompt waits until one is." })).toBeVisible();
  await expect(page.getByRole("region", { name: "Where it could run" })).toHaveCount(0);
  await expectAccessible(page);
});

test("draining a machine with turns going asks first, saying how many stop; with none, one press", async ({ page, server, ada }) => {
  const asked: unknown[] = [];
  await page.route(
    (url) => url.pathname === "/machines",
    (r) =>
      json(r, {
        server_version: "0.2.0",
        machines: [
          { id: "a", name: "studio", whose: "organization", owner: "", state: "connected", seen_secs: 4, slots: 4, sessions: 2, running: 2, version: "0.2.0" },
          { id: "b", name: "spare", whose: "organization", owner: "", state: "connected", seen_secs: 4, slots: 4, sessions: 0, running: 0, version: "0.2.0" },
        ],
      }),
  );
  await page.route(
    (url) => url.pathname.startsWith("/machines/"),
    (r) => {
      asked.push({ path: new URL(r.request().url()).pathname, body: r.request().postDataJSON() as unknown });
      return json(r, { machine: { id: "a", name: "studio", whose: "organization", owner: "", state: "drained", seen_secs: 4 }, said: "it takes no new session" });
    },
  );
  await signIn(page, server, ada);
  await page.goto(`${server.url}/m`);
  await item(page, "studio").getByRole("button", { name: "Drain…" }).click();
  const dialog = page.getByRole("alertdialog", { name: "Drain studio?" });
  await expect(dialog).toContainText("2 turns are going on studio. They stop now, with what they've done saved");
  await dialog.getByRole("button", { name: "Keep them going" }).click();
  expect(asked).toHaveLength(0);
  await expect(item(page, "studio").getByRole("button", { name: "Drain…" })).toBeFocused();
  await item(page, "studio").getByRole("button", { name: "Drain…" }).click();
  await page.getByRole("alertdialog").getByRole("button", { name: "Drain studio" }).click();
  await expect.poll(() => asked.length).toBe(1);
  expect(asked[0]).toEqual({ path: "/machines/a", body: { action: "drain" } });
  // No turn going: one press, no dialog.
  await item(page, "spare").getByRole("button", { name: "Drain", exact: true }).click();
  await expect(page.getByRole("alertdialog")).toHaveCount(0);
  await expect.poll(() => asked.length).toBe(2);
});

test("hot standbys: hidden when 0, shown when configured, edited via Standbys… without resetting Sessions at once", async ({ page, server, ada, pg }) => {
  const op = await signInAs(server, ada);
  const me = await personId(op, ada.login);
  machineRow(pg, server, { name: "studio", owner: me, seen: "2 minutes" });
  await signIn(page, server, ada);
  await page.goto(`${server.url}/m`);
  const studio = item(page, "studio");
  await expect(studio).not.toContainText("Standbys:");
  await studio.getByRole("button", { name: "Standbys…" }).click();
  // Out of range shows an inline problem and sends nothing.
  await studio.getByLabel("Standbys", { exact: true }).fill("20");
  await studio.getByRole("button", { name: "Save" }).click();
  await expect(studio).toContainText("Enter a whole number from 0 to 16.");
  // Setting 2 persists on the real server, and editing Sessions at once keeps standbys=2.
  await studio.getByLabel("Standbys", { exact: true }).fill("2");
  await studio.getByRole("button", { name: "Save" }).click();
  await expect(studio).toContainText("Standbys: 0 of 2 ready.");
  await studio.getByRole("button", { name: "Sessions at once…" }).click();
  await studio.getByLabel("Sessions it runs at once").fill("3");
  await studio.getByRole("button", { name: "Save" }).click();
  await expect(studio).toContainText("Runs 0 of the 3 sessions it runs at once.");
  await expect(studio).toContainText("Standbys: 0 of 2 ready.");
  // Setting 0 turns standbys off and hides the line again.
  await studio.getByRole("button", { name: "Standbys…" }).click();
  await studio.getByLabel("Standbys", { exact: true }).fill("0");
  await studio.getByRole("button", { name: "Save" }).click();
  await expect(studio).not.toContainText("Standbys:");
  await expectAccessible(page);
});
