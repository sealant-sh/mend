// Sessions across the repositories of a project (docs/adr/0032, phase 3; SLNT-1773): the composer
// of a project with two, Start from a branch only one has, a session started there, and the page
// that lists the repositories. Run the CLI batch first: it makes the project `across`
// (hello-world, default branch master, and spoon-knife, default branch main), runs sessions in it
// and leaves the worktrees `across-early` and `across-from`.
//
//   pnpm verify drive cli --recipe .agents/skills/verify/recipes/sessions-across-repositories.json
//   pnpm verify drive web --recipe sessions-across-repositories
//
// On a stack the agent runs on a fake login, so its session starts and its first call fails later;
// where each repository starts is read from the server's own answer.
const DESKTOP = { width: 1280, height: 900 };
const PHONE = { width: 390, height: 844 };

const expect = (what, ok, seen) => {
  if (!ok) throw new Error(`${what}: ${JSON.stringify(seen)}`);
};
const visible = (locator) => locator.filter({ visible: true }).first();

export default async ({ page, web, capture, note }) => {
  const button = (name) => visible(page.getByRole("button", { name }));
  const settled = () => page.waitForTimeout(500);
  const shot = async (name) => {
    for (const theme of ["light", "dark"]) {
      await page.evaluate(
        (dark) => document.documentElement.classList.toggle("dark", dark),
        theme === "dark",
      );
      await settled();
      await capture(`${name}-${theme}`);
    }
    await page.evaluate(() => document.documentElement.classList.remove("dark"));
    await settled();
  };
  const open = async (path) => {
    await page.goto(`${web}${path}`);
    await page.waitForFunction(() => window["__TSR_ROUTER__"] !== undefined);
    await page.waitForFunction(() =>
      [...document.querySelectorAll("a[href], textarea")].some((element) =>
        Object.keys(element).some((key) => key.startsWith("__reactProps")),
      ),
    );
    await settled();
  };
  const call = (route, input) =>
    page.evaluate(
      ({ route: name, input: value }) => {
        let target = window["__TSR_ROUTER__"].options.context.trpcClient;
        for (const part of name.split(".")) target = target[part];
        return target.query(value);
      },
      { route, input },
    );
  const task = () => visible(page.getByRole("textbox", { name: "Task" }));
  const starts = () => visible(page.locator('[data-slot="prompt-input-note"]'));

  await page.setViewportSize(DESKTOP);
  await open("/");
  await task().waitFor();
  // The agent with a login on a stack, whatever a drive before this one picked.
  await page.evaluate(async () => {
    const { platform } = window["__TSR_ROUTER__"].options.context.trpcClient;
    const defaults = await platform.sessionDefaults.query();
    if (defaults.harness !== "codex")
      await platform.setSessionDefaults.mutate({ ...defaults, harness: "codex" });
  });
  await open("/");
  await task().waitFor();
  await button(/^Project: /).click();
  await page.getByRole("option", { name: "across", exact: true }).click();
  await button("Project: across · 2 repositories").waitFor();

  // The composer says where each repository starts before anything is made.
  const words = async (wanted) => {
    await starts().getByText("Each repository gets a new branch of the same name.").waitFor();
    await page.waitForFunction(
      (text) =>
        [...document.querySelectorAll('[data-slot="prompt-input-note"] p')].some(
          (line) => line.textContent === text,
        ),
      wanted,
      { timeout: 20_000 },
    );
    return wanted;
  };
  note(await words("Starts from master in hello-world, and from main in spoon-knife."));
  await task().fill("Say hello in both repositories.");
  await shot("composer-desktop");

  await button(/^Worktree: /).click();
  await visible(
    page.getByText("Every worktree has a checkout of hello-world and spoon-knife."),
  ).waitFor();
  await shot("worktrees-desktop");
  await page.keyboard.press("Escape");
  // Both lists search branches under one placeholder: this one has to be gone first.
  await page.getByPlaceholder("Find a branch").waitFor({ state: "detached" });
  note("the worktree list says every worktree has a checkout of hello-world and spoon-knife");

  await button("Start from: default branches").click();
  await page.getByPlaceholder("Find a branch").waitFor();
  const branch = visible(page.getByRole("option", { name: /^test\s*hello-world$/ }));
  await branch.waitFor();
  await shot("start-from-desktop");
  await branch.click();
  note(
    await words(
      "Starts from test in hello-world, and from main in spoon-knife, which has no such branch.",
    ),
  );
  await shot("start-from-picked-desktop");

  // The session it starts, and what each of its checkouts started from.
  await task().press("Enter");
  const ID = /\/sessions\/([0-9a-f]{8}-[0-9a-f-]{27})/;
  await page.waitForURL((url) => ID.test(url.pathname), { timeout: 60_000 });
  const sessionId = ID.exec(new URL(page.url()).pathname)?.[1] ?? "";
  await page.waitForTimeout(3_000);
  await shot("session-desktop");
  const projects = await call("projects.list", undefined);
  const project = projects.find(({ name }) => name === "across");
  expect("the project is listed with its second repository", project !== undefined, projects);
  expect(
    "the list names the second repository",
    project.laterRepositories?.[0]?.name === "spoon-knife",
    project.laterRepositories,
  );
  const detail = await call("projects.detail", { id: project.id });
  const started = detail.sessions.find(({ id }) => id === sessionId);
  expect("the session starts from test", started?.baseRef === "test", started?.baseRef);
  expect(
    "it works in the folder around both repositories",
    typeof started?.rootWorktreeId === "string",
    started?.rootWorktreeId,
  );
  note(
    `started session ${sessionId.slice(0, 8)} from the composer; its first checkout is from test`,
  );

  // Settings: where sessions work.
  await open(`/projects/${project.id}/settings/repositories`);
  await visible(
    page.getByText(
      "Every new worktree in across gets a checkout of each repository, side by side. A session works in all of them, and each keeps its own branch and commits.",
    ),
  ).waitFor();
  await shot("repositories-desktop");
  note("Settings → Repositories says every worktree gets a checkout of each repository");

  // The phone's composer.
  await page.setViewportSize(PHONE);
  await open("/new");
  await task().waitFor();
  if ((await button("Project: across · 2 repositories").count()) === 0) {
    await button(/^Project: /).click();
    await page.getByRole("option", { name: "across", exact: true }).click();
  }
  await button("Start from: default branches").waitFor();
  await visible(page.getByText("Starts from master in hello-world")).waitFor();
  await shot("composer-phone");
  await button("Start from: default branches").click();
  await page.getByRole("dialog", { name: "Start from" }).waitFor();
  await shot("start-from-phone");
  await page.keyboard.press("Escape");
  note("phone: the same rows, and Start from as a sheet");
  await page.setViewportSize(DESKTOP);

  // A project of one repository keeps the composer it had.
  await open("/");
  await button(/^Project: /).click();
  await page.getByRole("option", { name: "verify-fixture", exact: true }).click();
  await button("Project: verify-fixture").waitFor();
  await page.waitForTimeout(2_000);
  expect("no Start from with one repository", (await button(/^Start from: /).count()) === 0, "");
  expect("no starts-from line with one repository", (await starts().count()) === 0, "");
  await shot("one-repository-desktop");
  note("verify-fixture, with one repository: no Start from and no line under the task");
};
