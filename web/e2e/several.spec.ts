import type { Page } from "@playwright/test";

import { appendEvent, askedToPublish, signInAs } from "./api.ts";
import { expect, expectAccessible, test } from "./fixtures.ts";
import type { Person, Server } from "./rig.ts";
import { seedPartialLanding, SEVERAL_REPOS, severalSession } from "./several.ts";

/**
 * Multi-repository console views (PR 5b, docs/blood-repositories.md): grouped Change view with
 * per-repository states, ?repository= filtering and beside files; Land form & partial landing
 * cards; per-repository pull request preview/open and grouping; multi-repository PublishCard; and
 * "api and N more" in Saves and Projects at desktop (1280) and phone (390) widths.
 */

test.use({ keepsChanges: true });

const signIn = async (page: Page, server: Server, who: Pick<Person, "login" | "password">) => {
  await page.goto(`${server.url}/sign-in`);
  await page.getByLabel("Login").fill(who.login);
  await page.getByLabel("Password", { exact: true }).fill(who.password);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByRole("link", { name: "Home" })).toBeVisible();
};

test("Change view groups files by repository, opens api's diff while web is refused, filters by repository, and names beside files", async ({ page, server, ada, pg, scratch }) => {
  const { sid } = await severalSession(server, ada, pg, scratch, {
    web: "refused",
    docs: "gone",
    beside: { names: ["scratch.txt", "notes.md"], more: 2 },
  });
  await signIn(page, server, ada);
  await page.goto(`${server.url}/s/${sid}`);
  await page.getByRole("tab", { name: /Change/ }).click();

  // Grouped under each repository's name; api displays stripped paths while web is refused and docs is gone.
  await expect(page.getByRole("heading", { name: "api" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "web" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "docs" })).toBeVisible();
  await expect(page.getByText("Checkpoint refused", { exact: true })).toBeVisible();
  await expect(page.getByText("Web has a symlink pointing outside the repository.")).toBeVisible();
  await expect(page.getByText("Removed from workspace")).toBeVisible();
  const beside = page.getByRole("region", { name: "Not in any repository" });
  await expect(beside).toBeVisible();
  await expect(beside).toContainText("scratch.txt, notes.md, and 2 more");

  // Opening api's file works even while web is refused.
  const fileBtn = page.getByRole("button", { name: /src\/total\.ts/ });
  await expect(fileBtn).toBeVisible();
  await fileBtn.click();
  const diff = page.getByRole("group", { name: "Diff of src/total.ts" });
  await expect(diff).toBeVisible();
  await expect(diff).toContainText("Math.max(0, sum - discount)");
  await expectAccessible(page);

  // Filtering to one repository sends ?repository=api and keeps the Repository selector populated.
  await page.getByLabel("Which repository").selectOption("api");
  await expect(page.getByText(/2 files in api/)).toBeVisible();
  await expect(page.getByRole("heading", { name: "web" })).toHaveCount(0);
  await page.getByLabel("Which repository").selectOption("");
  await expect(page.getByRole("heading", { name: "web" })).toBeVisible();
});

test("Land form lands all or one repository, partial landing shows per-part status, and per-part PR asks with repository", async ({ page, server, ada, pg, scratch }) => {
  const { sid, apiHead } = await severalSession(server, ada, pg, scratch, {
    web: "changed",
    docs: "unchanged",
    beside: { names: ["scratch.txt"] },
  });
  const { landing } = seedPartialLanding(pg, server, sid, apiHead);

  const landBodies: unknown[] = [];
  page.on("request", (r) => {
    if (r.method() === "POST" && new URL(r.url()).pathname === `/sessions/${sid}/land`) {
      landBodies.push(r.postDataJSON() as unknown);
    }
  });

  // Intercept PR preview and ask to verify `repository=api` is sent on both.
  const previewUrls: string[] = [];
  await page.route(
    (url) => url.pathname === `/sessions/${sid}/pull-requests/preview`,
    (r) => {
      previewUrls.push(r.request().url());
      return r.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          landing,
          head: "mend/checkout-fix",
          base: "main",
          title: "Update checkout across repos",
          body: "Clamp total at zero.",
          from: "commits",
          forge: "github",
          repository_name: "api",
          repository: SEVERAL_REPOS[0],
        }),
      });
    },
  );
  const prBodies: unknown[] = [];
  await page.route(
    (url) => url.pathname === `/sessions/${sid}/pull-requests`,
    async (r) => {
      if (r.request().method() !== "POST") return r.continue();
      prBodies.push(r.request().postDataJSON() as unknown);
      pg.sql(
        server.db,
        `INSERT INTO pull_requests (session_id, landing_id, repository, repository_name, head, base, title, body, by_id, number, url, state, read_at, not_before, forge)
         SELECT id, '${landing}', '${SEVERAL_REPOS[0]}', 'api', 'mend/checkout-fix', 'main', 'Update checkout across repos', 'Clamp total at zero.', owner_id, 19, 'https://github.com/acme/api/pull/19', 'open', now(), now() + interval '1 day', 'github'
         FROM sessions WHERE id = '${sid}'`,
      );
      return r.fulfill({
        status: 202,
        contentType: "application/json",
        body: JSON.stringify({
          id: "pr-api-19",
          forge: "github",
          landing,
          repository: SEVERAL_REPOS[0],
          repository_name: "api",
          head: "mend/checkout-fix",
          base: "main",
          title: "Update checkout across repos",
          body: "Clamp total at zero.",
          state: "asked",
          words: "asked of GitHub",
          asked_at: new Date().toISOString(),
        }),
      });
    },
  );

  await signIn(page, server, ada);
  await page.goto(`${server.url}/s/${sid}`);
  await page.getByRole("tab", { name: /Change/ }).click();

  // Land form shows repositories list + beside note.
  const landForm = page.getByRole("form", { name: "Land this change" });
  await expect(landForm).toContainText("Repositories:");
  await expect(landForm).toContainText("Unchanged repositories are skipped and need no Git login.");
  await expect(landForm).toContainText("Not landed (in no repository): scratch.txt.");

  // Partial landing card shows each part's state and explanation.
  const partsList = page.getByRole("list", { name: "Repositories in this landing" });
  await expect(partsList).toContainText("api");
  await expect(partsList).toContainText("Pushed");
  await expect(partsList).toContainText("web");
  await expect(partsList).toContainText("Failed");
  await expect(partsList).toContainText("Branch mend/checkout-fix diverged on origin.");
  await expect(partsList).toContainText("docs");
  await expect(partsList).toContainText("Nothing new");
  await expect(page.getByText("Some repositories pushed and others didn't. Land again to push only the rest.")).toBeVisible();

  // Per-part PR button is offered for pushed `api`, not failed `web` or unchanged `docs`.
  await expect(page.getByRole("button", { name: /Open a .* for api/ })).toBeVisible();
  await expect(page.getByRole("button", { name: /Open a .* for web/ })).toHaveCount(0);
  await page.getByRole("button", { name: /Open a .* for api/ }).click();
  const prForm = page.getByRole("form", { name: /for api from mend\/checkout-fix/ });
  await expect(prForm).toContainText("For api: it goes to GitHub, as a pull request.");
  await expect(prForm.getByLabel("Title")).toHaveValue("Update checkout across repos");
  expect(previewUrls.some((u) => u.includes("repository=api"))).toBe(true);
  await prForm.getByRole("button", { name: "Ask for it" }).click();
  await expect(prForm).toHaveCount(0);
  expect(prBodies).toEqual([{ landing, repository: "api", base: "main", title: "Update checkout across repos", body: "Clamp total at zero." }]);

  // PR card is grouped under `api`.
  await expect(page.getByRole("heading", { name: "api", level: 4 })).toBeVisible();
  await expect(page.getByRole("link", { name: /#19 Update checkout across repos/ })).toBeVisible();

  // Landing one named repository passes `repository: "web"` in LandDraft.
  await landForm.getByLabel("Which repositories to land").selectOption("web");
  await landForm.getByLabel("Branch").fill("web-only");
  await landForm.getByRole("button", { name: "Land" }).click();
  await expect(landForm.getByRole("status")).toContainText("Landing to mend/web-only");
  expect(landBodies).toEqual([{ name: "web-only", repository: "web" }]);
});

test("multi-repository PublishCard shows per-part warnings, skipped, beside, and accepts cleanly", async ({ page, server, ada, pg, scratch }) => {
  const { op, sid, apiHead, webHead } = await severalSession(server, ada, pg, scratch, { web: "changed", docs: "unchanged" });
  const turn = (await op.post<{ id: string }>(`/sessions/${sid}/prompts`, { text: "Push both repos." })).body.id;
  appendEvent(pg, server, sid, turn, "turn.running", { turn_id: turn });
  askedToPublish(pg, server, sid, turn, "pub-1", {
    tool: "land",
    branch: "mend/checkout-fix",
    repository: "",
    login: "",
    checkpoint: 1,
    commit: "",
    saved_at: "2027-01-01T14:02:09Z",
    files: [],
    parts: [
      {
        name: "api",
        repository: "github.com/acme/api",
        login: "ada-gh",
        commit: apiHead,
        files: [{ path: "src/total.ts", status: "modified", added: 1, removed: 1, binary: false }],
        files_count: 1,
        forge_runs: [{ path: ".github/workflows/ci.yml", status: "modified", added: 2, removed: 0, binary: false }],
        forge_runs_count: 1,
        notifies: ["@billing"],
        notifies_count: 1,
      },
      {
        name: "web",
        repository: "github.com/acme/web",
        login: "ada-gl",
        commit: webHead,
        files: [{ path: "src/cart.tsx", status: "modified", added: 1, removed: 1, binary: false }],
        files_count: 1,
      },
    ],
    skipped: ["docs (no changes)"],
    beside: ["scratch.txt"],
  });

  await signIn(page, server, ada);
  await page.goto(`${server.url}/s/${sid}`);
  const card = page.getByRole("region", { name: "The agent asks to push a branch" });
  await expect(card).toContainText("The agent wants to push mend/checkout-fix to 2 repositories");
  await expect(card).toContainText("ada-gh");
  await expect(card).toContainText("ada-gl");
  await expect(card).toContainText(".github/workflows/ci.yml");
  await expect(card).toContainText("@billing");
  await expect(card).toContainText("Unchanged or removed (not pushed): docs (no changes).");
  await expect(card).toContainText("Not landed (files in no repository): scratch.txt.");
  await expect(card.getByRole("button", { name: "Push to 2 repositories" })).toBeVisible();
  await expectAccessible(page);

  await card.getByRole("button", { name: "Don't" }).click();
  await expect(card).toContainText("Declined: nothing was pushed.");
});

test("Projects list, Project detail disambiguation, and Saves tab show 'api and 2 more' cleanly at 1280 and 390", async ({ page, server, ada, pg, scratch }) => {
  const op = await signInAs(server, ada);
  const dupId = (
    await op.post<{ id: string }>("/projects", {
      name: "monorepo",
      repositories: ["https://github.com/acme/app.git", "https://github.com/other/app.git"],
    })
  ).body.id;
  const { sid } = await severalSession(server, ada, pg, scratch);
  await page.route(
    (url) => url.pathname === `/sessions/${sid}/saves`,
    (r) =>
      r.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          state: "live",
          label: "saving as it goes",
          last_secs: 90,
          chains: [{ chain: "repo", n: 4, kind: "mark", secs: 90 }],
        }),
      }),
  );

  await signIn(page, server, ada);
  // Desktop 1280: Projects list
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto(`${server.url}/p`);
  await expect(page.getByRole("cell", { name: "api and 2 more" })).toBeVisible();
  await expectAccessible(page);

  // Phone 390: Projects list has no horizontal overflow and still shows "api and 2 more"
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.getByRole("cell", { name: /storefront.*api and 2 more/ })).toBeVisible();
  const dimsP = await page.evaluate(() => ({ sw: document.documentElement.scrollWidth, cw: document.documentElement.clientWidth }));
  expect(dimsP.sw).toBeLessThanOrEqual(dimsP.cw);
  await expectAccessible(page);

  // Project detail disambiguates duplicate basenames (`acme/app`, `other/app`)
  await page.goto(`${server.url}/p/${dupId}`);
  await expect(page.getByRole("heading", { name: "Repositories" })).toBeVisible();
  await expect(page.getByText("acme/app", { exact: true })).toBeVisible();
  await expect(page.getByText("other/app", { exact: true })).toBeVisible();

  // Saves tab at 390: shows "The code (api and 2 more)" with no horizontal overflow
  await page.goto(`${server.url}/s/${sid}`);
  await page.getByRole("tab", { name: "Saves" }).click();
  await page.getByText("What is saved").click();
  await expect(page.getByText("The code (api and 2 more)")).toBeVisible();
  const dimsS = await page.evaluate(() => ({ sw: document.documentElement.scrollWidth, cw: document.documentElement.clientWidth }));
  expect(dimsS.sw).toBeLessThanOrEqual(dimsS.cw);
  await expectAccessible(page);
});

test("Saves tab shows per-repository export_parts and partial outcome on a stale multi-repository workspace", async ({ page, server, ada, pg, scratch }) => {
  const { sid } = await severalSession(server, ada, pg, scratch);
  const exportsAsked: unknown[] = [];
  await page.route(
    (url) => url.pathname === `/sessions/${sid}/saves`,
    (r) =>
      r.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          state: "live",
          label: "saving as it goes",
          last_secs: 120,
          chains: [{ chain: "repo", n: 4, kind: "mark", secs: 120 }],
          stale: [
            {
              workspace: "s-stale-1",
              node: "7a2c4e6f-1b3d-4f5a-8c9e-0d1f2a3b4c5d",
              machine: "mac-mini",
              label: "not saved · another workspace took over · workspace kept",
              unsaved: 2,
              since_secs: 900,
              can: ["export", "discard"],
              export: "partial",
              branch: "mend/export/1a2b3c4d-1",
              export_why: "web failed",
              export_parts: [
                { repository: "api", state: "exported", commit: "4f1c2d9e8b7a" },
                { repository: "docs", state: "gone" },
                { repository: "web", state: "failed", why: "GitHub refused the push" },
              ],
            },
          ],
        }),
      }),
  );
  await page.route(
    (url) => url.pathname === `/sessions/${sid}/export`,
    (r) => {
      exportsAsked.push(r.request().postDataJSON() as unknown);
      return r.fulfill({ status: 202, contentType: "application/json", body: JSON.stringify({ ask: 2, branch: "mend/export/1a2b3c4d-2" }) });
    },
  );

  await signIn(page, server, ada);
  await page.goto(`${server.url}/s/${sid}`);
  await page.getByRole("tab", { name: "Saves" }).click();
  await expect(page.getByText("Saved 2 minutes ago, but earlier work is only on mac-mini.")).toBeVisible();
  await expect(page.getByText("Partially exported to mend/export/1a2b3c4d-1. Some repositories exported and others didn't. Exporting again tries a new branch.")).toBeVisible();
  const list = page.getByRole("list", { name: "Repositories in this export" });
  await expect(list).toContainText("api");
  await expect(list).toContainText("Exported");
  await expect(list).toContainText("4f1c2d9");
  await expect(list).toContainText("docs");
  await expect(list).toContainText("Not in the workspace");
  await expect(list).toContainText("web");
  await expect(list).toContainText("Failed");
  await expect(list).toContainText("GitHub refused the push.");
  await expect(page.getByText(/Files outside every repository aren't exported/)).toBeVisible();
  await expectAccessible(page);

  await page.getByRole("button", { name: "Export as a branch" }).click();
  await expect.poll(() => exportsAsked.length).toBe(1);
  expect(exportsAsked[0]).toEqual({ workspace: "s-stale-1" });
});

test("Add project dialog creates a multi-repository project (up to 8), validates empty and duplicate rows, and removes extras", async ({ page, server, ada }) => {
  await signIn(page, server, ada);
  await page.goto(`${server.url}/p`);
  await page.getByRole("button", { name: "Add project…" }).click();
  const dialog = page.getByRole("dialog", { name: "Add project" });
  await dialog.getByLabel("Name").fill("storefront");
  await dialog.getByLabel("Repository").fill("/srv/repos/api");

  // Add a second row, test empty and duplicate validation.
  await dialog.getByRole("button", { name: "Add another repository" }).click();
  await expect(dialog.getByLabel("Repository 2", { exact: true })).toBeFocused();
  await dialog.getByRole("button", { name: "Add project", exact: true }).click();
  await expect(dialog.getByText("Give a repository address, or remove this row.")).toBeVisible();
  await expect(dialog.getByLabel("Repository 2", { exact: true })).toBeFocused();

  await dialog.getByLabel("Repository 2", { exact: true }).fill("/srv/repos/api");
  await dialog.getByRole("button", { name: "Add project", exact: true }).click();
  await expect(dialog.getByText("This repository is already listed.")).toBeVisible();
  await expect(dialog.getByLabel("Repository 2", { exact: true })).toBeFocused();

  // Add up to 8 rows: the button disappears and explains the limit.
  for (let i = 3; i <= 8; i++) {
    await dialog.getByRole("button", { name: "Add another repository" }).click();
  }
  await expect(dialog.getByRole("button", { name: "Add another repository" })).toHaveCount(0);
  await expect(dialog.getByText("A session can use up to 8 repositories.")).toBeVisible();

  // Remove back down to 3 repositories and submit.
  for (let i = 8; i >= 4; i--) {
    await dialog.getByRole("button", { name: `Remove repository ${i}` }).click();
  }
  await expect(dialog.getByRole("button", { name: "Add another repository" })).toBeVisible();
  await dialog.getByLabel("Repository 2", { exact: true }).fill("/srv/repos/web");
  await dialog.getByLabel("Repository 3", { exact: true }).fill("/srv/repos/docs");
  await expectAccessible(page);
  await dialog.getByRole("button", { name: "Add project", exact: true }).click();

  await expect(page.getByRole("heading", { name: "storefront" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Repositories" })).toBeVisible();
  await expect(page.getByText("/srv/repos/api")).toBeVisible();
  await expect(page.getByText("/srv/repos/web")).toBeVisible();
  await expect(page.getByText("/srv/repos/docs")).toBeVisible();

  await page.getByRole("link", { name: "Projects", exact: true }).click();
  await expect(page.getByRole("cell", { name: "api and 2 more" })).toBeVisible();
});
