// A project's Repositories page in the web app (SLNT-1771, docs/adr/0032 phase 2):
// `/projects/<id>/settings/repositories`.
//
//   pnpm verify drive web --recipe project-repositories
//
// Feature id: project-settings.md `settings-repositories`. Run the CLI batches
// `project-repositories-cli.json` and `project-repositories-sessions.json` first: they make the
// projects `repo-target`, `repo-source` and `repo-forced`, two unlanded changes (`repo-fix`,
// `repo-docs`) and a running session (`repo-live`) in `repo-target`'s first repository.
//
// What is real and what is rewritten:
// - Real: every add, edit and removal, over git and the store: a clone of a GitHub repository, a
//   copy of `repo-source`'s; the refusals over a live session and over unlanded changes; the changes
//   dropped by force; what the server lists after each.
// - Rewritten: the page as someone who may only read it (`capabilities` false), and a read that
//   fails (a 500), for the error screen and Try again.
//
// It stops the running session and removes the three projects, so the batches can run again.
const DESKTOP = { width: 1280, height: 900 };
const PHONE = { width: 390, height: 844 };
const REPOSITORY_URL = "https://github.com/octocat/git-consortium";

const visible = (locator) => locator.filter({ visible: true }).first();
const expect = (what, ok, seen) => {
  if (!ok) throw new Error(`${what}: saw ${String(JSON.stringify(seen)).slice(0, 400)}`);
};
const pathsOf = (request) =>
  decodeURIComponent(new URL(request.url()).pathname.replace(/^\/trpc\//, ""))
    .split(",")
    .filter((path) => path !== "");

export default async ({ page, web, capture, note }) => {
  const settled = () => page.waitForTimeout(500);
  const hydrated = async () => {
    await page.waitForFunction(() => window["__TSR_ROUTER__"] !== undefined, null, {
      timeout: 90_000,
    });
    await page.waitForFunction(
      () =>
        [...document.querySelectorAll("a[href], button")].some((element) =>
          Object.keys(element).some((key) => key.startsWith("__reactProps")),
        ),
      null,
      { timeout: 90_000 },
    );
  };
  const open = async (to) => {
    await page.goto(`${web}${to}`);
    await hydrated();
    await page.waitForTimeout(1_000);
  };
  const navigate = (to) => page.evaluate((href) => window["__TSR_ROUTER__"].navigate({ href }), to);
  const clearCache = () =>
    page.evaluate(() => window["__TSR_ROUTER__"].options.context.queryClient.clear());
  /** A tRPC call from the page, as the signed-in person. */
  const call = (route, input, kind = "query") =>
    page.evaluate(
      async ({ route: name, input: value, kind: verb }) => {
        let target = window["__TSR_ROUTER__"].options.context.trpcClient;
        for (const part of name.split(".")) target = target[part];
        return target[verb](value);
      },
      { route, input, kind },
    );
  /** The page read from the server again: the settings frame keeps the project it already read. */
  const readAgain = async (home) => {
    await navigate("/settings/profile");
    await visible(page.getByRole("heading", { name: "Profile", exact: true })).waitFor();
    await clearCache();
    await navigate(`${home}/repositories`);
  };
  const noToasts = () =>
    page
      .waitForFunction(
        () =>
          document.querySelectorAll('[aria-label^="Notifications"] [role="dialog"]').length === 0,
        null,
        { timeout: 15_000 },
      )
      .catch(() => undefined);
  const shot = async (name) => {
    await page.mouse.move(1, 1);
    await settled();
    await capture(name);
  };
  const paint = async (theme) => {
    await page.evaluate(
      (on) => document.documentElement.classList.toggle("dark", on),
      theme === "dark",
    );
    await settled();
  };
  const button = (name) => visible(page.getByRole("button", { name, exact: true }));
  const field = (name) => visible(page.getByLabel(name, { exact: true }));
  const says = (words) => visible(page.getByText(words)).waitFor();
  const toastSays = (words) =>
    visible(page.getByRole("region", { name: /Notifications/ }).getByText(words)).waitFor({
      timeout: 60_000,
    });
  const dialog = (name) => visible(page.getByRole("dialog", { name, exact: true }));
  const rows = async () => {
    const list = visible(page.getByRole("list", { name: "Repositories", exact: true }));
    await list.waitFor();
    return (await list.getByRole("listitem").allInnerTexts()).map((row) =>
      row.replace(/\s+/g, " ").trim(),
    );
  };
  const menu = async (repository, item) => {
    await button(`${repository}, actions`).click();
    if (item !== undefined) await visible(page.getByRole("menuitem", { name: item })).click();
  };

  // tRPC answers this recipe rewrites, by procedure: a function of the real answer, or `fail`.
  const stubs = new Map();
  await page.route("**/trpc/**", async (route) => {
    const paths = pathsOf(route.request());
    if (!paths.some((path) => stubs.has(path))) return route.continue();
    const real = await route.fetch();
    const body = await real.json();
    const answers = Array.isArray(body) ? body : [body];
    const out = paths.map((path, index) => {
      const stub = stubs.get(path);
      if (stub === undefined) return answers[index];
      if (stub !== "fail") return stub(answers[index]);
      return {
        error: {
          json: {
            message: "The Mend server could not read this.",
            code: -32603,
            data: { code: "INTERNAL_SERVER_ERROR", httpStatus: 500 },
          },
        },
      };
    });
    const failed = paths.some((path) => stubs.get(path) === "fail");
    await route.fulfill({
      status: failed ? (paths.length === 1 ? 500 : 207) : real.status(),
      contentType: "application/json",
      body: JSON.stringify(Array.isArray(body) ? out : out[0]),
    });
  });

  await page.emulateMedia({ colorScheme: "light" });
  await page.setViewportSize(DESKTOP);
  await open("/projects");
  const projects = await call("projects.list");
  const named = (name) => projects.find((project) => project.name === name);
  const [target, source] = ["repo-target", "repo-source"].map(named);
  expect("the batches' projects", target !== undefined && source !== undefined, projects.length);
  const home = `/projects/${target.id}/settings`;
  const listed = async (project) =>
    (await call("projects.repositories", { id: project.id })).map(({ name }) => name);
  const sourceBefore = await call("projects.repositories", { id: source.id });

  // --- The page: from General, through the sidebar ---------------------------------------------
  await open(`${home}/general`);
  const general = await visible(page.getByRole("main")).innerText();
  expect(
    "General no longer shows the repository",
    !/Default branch|^Repository$/m.test(general),
    general,
  );
  await shot("general-desktop-light");
  await visible(page.getByRole("link", { name: "Repositories", exact: true })).click();
  await visible(page.getByRole("heading", { name: "Repositories", exact: true })).waitFor();
  const crumbs = (
    await visible(page.getByRole("navigation", { name: "Breadcrumb" })).innerText()
  ).replace(/\s+/g, " ");
  expect("the breadcrumb", crumbs === "Settings / repo-target / Repositories", crumbs);
  note(`the page lists: ${(await rows()).join(" | ")}`);
  await shot("repositories-desktop-light");
  await paint("dark");
  await shot("repositories-desktop-dark");
  await paint("light");

  // --- Add from a URL --------------------------------------------------------------------------
  await button("Add repository…").click();
  await dialog("Add repository").waitFor();
  await field("Repository URL").fill("/srv/repos/web");
  await button("Add repository").click();
  await visible(page.locator('[data-slot="field-error"]')).waitFor();
  note(
    `a path is refused: ${await visible(page.locator('[data-slot="field-error"]')).innerText()}`,
  );
  await field("Repository URL").fill(REPOSITORY_URL);
  const suggested = await field("Directory name").inputValue();
  expect("the suggested name", suggested === "git-consortium", suggested);
  await field("Directory name").fill("tools");
  await shot("add-from-url-desktop-light");
  await button("Add repository").click();
  await toastSays("tools was added to repo-target.");
  note(`after adding from a URL: ${(await rows()).join(" | ")}`);
  await noToasts();
  await shot("added-from-url-desktop-light");

  // --- Add from another project ------------------------------------------------------------------
  // The CLI batch added this one already, so its name is taken and the form asks for another.
  await button("Add repository…").click();
  await button("From another project").click();
  await field("Project").selectOption({ label: "repo-source" });
  await says(/repo-source keeps its sessions, worktrees and settings/);
  await says("The project already has a repository named spoon-knife.");
  await shot("add-from-project-taken-desktop-light");
  await field("Directory name").fill("admin");
  await shot("add-from-project-desktop-light");
  await button("Add repository").click();
  await toastSays("admin was added to repo-target.");
  const sourceAfter = await call("projects.repositories", { id: source.id });
  expect(
    "the source project unchanged",
    JSON.stringify(sourceAfter) === JSON.stringify(sourceBefore),
    sourceAfter,
  );
  note(`repo-source still has ${sourceAfter.map(({ name }) => name).join(", ")}, unchanged`);

  // --- Edit ----------------------------------------------------------------------------------------
  await noToasts();
  await menu("admin", "Edit repository…");
  await dialog("Edit admin").waitFor();
  await field("Directory name").fill("back-office");
  // Its branches are read once the form opens; until then only the current one is a choice.
  await says("New worktrees start from this branch.");
  const branches = await field("Default branch").locator("option").allInnerTexts();
  const other = branches.find((branch) => branch !== "main");
  expect("a second branch to choose", other !== undefined, branches);
  await field("Default branch").selectOption({ label: other });
  await button("Your computer's key").click();
  await field("Install command").fill("make deps");
  await shot("edit-desktop-light");
  await button("Save").click();
  await toastSays("back-office was saved.");
  const edited = (await rows()).find((row) => row.startsWith("back-office"));
  expect(
    "the edited row",
    edited?.includes(`Default branch ${other} · Your computer's key · make deps`) === true,
    edited,
  );
  await open(`${home}/repositories`);
  expect("the edited row after a reload", (await rows()).includes(edited), await rows());
  note(`the edited row, after a reload too, reads: ${edited}`);

  // --- Remove one no worktree uses ------------------------------------------------------------------
  await noToasts();
  await menu("tools");
  await shot("menu-desktop-light");
  await visible(page.getByRole("menuitem", { name: "Remove repository…" })).click();
  await dialog("Remove tools?").waitFor();
  await shot("remove-unused-desktop-light");
  await button("Remove repository").click();
  await toastSays("tools was removed.");
  expect("tools gone", !(await listed(target)).includes("tools"), await listed(target));

  // --- Remove the first: refused while a session runs --------------------------------------------
  await noToasts();
  await menu("hello-world", "Remove repository…");
  await dialog("Remove hello-world?").waitFor();
  note(
    `the confirmation says: ${(await dialog("Remove hello-world?").innerText()).replace(/\s+/g, " ")}`,
  );
  await shot("remove-first-desktop-light");
  await button("Remove repository").click();
  await dialog("Not removed").waitFor({ timeout: 60_000 });
  const keeps = async () =>
    (
      await visible(page.getByRole("list", { name: "What keeps it" }))
        .getByRole("listitem")
        .allInnerTexts()
    ).map((line) => line.replace(/\s+/g, " ").trim());
  const live = await keeps();
  expect(
    "the session and both changes named",
    ["repo-live", "repo-fix", "repo-docs"].every((name) =>
      live.some((line) => line.startsWith(name)),
    ),
    live,
  );
  const forcing = page.getByRole("button", { name: /^Drop / });
  expect("no way to force a live session", (await forcing.count()) === 0, await forcing.count());
  note(`refused while a session runs: ${live.join(" | ")}`);
  await shot("refused-live-desktop-light");
  await button("Keep repository").click();

  const session = (await call("projects.detail", { id: target.id })).sessions.find((entry) =>
    ["running", "idle", "waiting", "starting"].includes(entry.status),
  );
  await call("sessions.stop", { id: session.id }, "mutate");
  for (let tries = 0; tries < 120; tries += 1) {
    const now = (await call("projects.detail", { id: target.id })).sessions.find(
      ({ id }) => id === session.id,
    );
    if (now.status === "stopped" || now.status === "completed" || now.status === "failed") break;
    await page.waitForTimeout(1_000);
  }

  // --- Then refused over its unlanded changes, which a second press drops ----------------------------
  // The stopped session's workspace may still be saving for a moment, which refuses too.
  let changes = [];
  for (let tries = 0; tries < 60; tries += 1) {
    await menu("hello-world", "Remove repository…");
    await button("Remove repository").click();
    await dialog("Not removed").waitFor({ timeout: 60_000 });
    changes = await keeps();
    if ((await forcing.count()) > 0) break;
    await button("Keep repository").click();
    await page.waitForTimeout(2_000);
  }
  expect("both changes named", changes.length === 2, changes);
  note(`refused over unlanded changes: ${changes.join(" | ")}`);
  await shot("refused-unlanded-desktop-light");
  await paint("dark");
  await shot("refused-unlanded-desktop-dark");
  await paint("light");
  await page.setViewportSize(PHONE);
  await settled();
  await shot("refused-unlanded-phone-light");
  await page.setViewportSize(DESKTOP);
  await settled();
  await button("Drop 2 changes and remove").click();
  await toastSays("hello-world was removed, with its checkout in 3 worktrees.");
  const left = await listed(target);
  expect("the next repository is first", left[0] === "spoon-knife", left);
  const after = await call("projects.detail", { id: target.id });
  expect(
    "its worktrees go on in the other repositories, with their sessions",
    after.worktrees.length === 3 && after.sessions.length === 3,
    { worktrees: after.worktrees.length, sessions: after.sessions.length },
  );
  note(`left: ${left.join(", ")}; its 3 worktrees and their sessions stay in them`);
  await noToasts();
  await shot("after-force-desktop-light");

  // --- A project's only repository ------------------------------------------------------------------
  await navigate(`/projects/${source.id}/settings/repositories`);
  await says("Sessions in repo-source work in this repository.");
  await menu("spoon-knife");
  await says("It is the only one. Remove the project instead.");
  const only = await visible(
    page.getByRole("menuitem", { name: /^Remove repository/ }),
  ).getAttribute("aria-disabled");
  expect("removing the only one is off", only === "true", only);
  await shot("only-repository-desktop-light");
  await page.keyboard.press("Escape");
  await navigate(`${home}/repositories`);

  // --- Phone, read-only, a failed read --------------------------------------------------------------
  await page.setViewportSize(PHONE);
  await settled();
  const wide = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect("no sideways scroll at 390px", wide <= 0, wide);
  await shot("repositories-phone-light");
  await button("Add repository…").click();
  await dialog("Add repository").waitFor();
  await shot("add-from-url-phone-light");
  await button("Cancel").click();
  await page.setViewportSize(DESKTOP);

  stubs.set("projects.detail", (answer) => {
    const data = answer.result.data.json;
    const json = { ...data, capabilities: { ...data.capabilities, manage: false, remove: false } };
    return { ...answer, result: { ...answer.result, data: { ...answer.result.data, json } } };
  });
  await readAgain(home);
  await says(/can change these settings\. You can read them\./);
  expect(
    "no controls for a reader",
    (await page.getByRole("button", { name: /Add repository|, actions$/ }).count()) === 0,
    "a control",
  );
  await shot("repositories-reader-desktop-light");
  stubs.clear();

  stubs.set("projects.repositories", "fail");
  await readAgain(home);
  await button("Try again").waitFor({ timeout: 60_000 });
  await shot("repositories-failed-desktop-light");
  stubs.clear();
  await button("Try again").click();
  await visible(page.getByRole("list", { name: "Repositories", exact: true })).waitFor();
  note("a failed read says so, and Try again reads the page");

  for (const name of ["repo-target", "repo-source", "repo-forced"]) {
    const project = named(name);
    if (project === undefined) continue;
    await call("projects.remove", { id: project.id }, "mutate");
    await call("projects.purge", { id: project.id, confirm: name }, "mutate").catch((error) =>
      note(`${name} stays removed, not purged yet: ${String(error).slice(0, 160)}`),
    );
  }
  note("removed repo-target, repo-source and repo-forced");
};
