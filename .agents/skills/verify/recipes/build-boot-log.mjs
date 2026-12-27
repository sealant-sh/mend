// A starting session's Build and boot log (SLNT-1744): under `Getting the session ready`, a closed
// `Build and boot log` that lists each step of the session's latest launch, timed from `0:00`, and
// still opens once a start has failed, ending with `Failed` and the reason. Run the composer's CLI
// batch first (a fake Codex login and a worktree), then this recipe:
//
//   pnpm verify drive cli --recipe .agents/skills/verify/recipes/composer-setup.json
//   pnpm verify drive web --recipe build-boot-log
//
// It gives verify-fixture another OS family (so the launch builds a new workspace image) and an
// install command, starts one Codex session and reads the log while it starts, at desktop and
// 390px, light and dark: the build's steps with their instructions, what follows the last one, the
// install and the agent starting. Once the session started, the conversation holds no log and the
// Details tab does, under the session's name: it reads it there, stops the session, loads the page
// again and reads it once more. Then it gives the project a custom image whose base cannot be
// pulled, starts a second session, which fails before its agent runs, and reads that log. It puts
// the project's image and install settings back at the end.
//
// On a build without the log there is no `Build and boot log` under the starting line, or it reads
// `Nothing logged yet.` / `The log didn't load.` on a session that has launched.
const DESKTOP = { width: 1280, height: 900 };
const PHONE = { width: 390, height: 844 };
const STAMP = new Date().toISOString().slice(11, 19).replaceAll(":", "");
const MISSING_BASE = `mend-check.invalid/no-such-image:${STAMP.toLowerCase()}`;
const MADE = /\/sessions\/(?!starting-)[^/]+$/;

/** The one of a locator's matches a person sees: the desktop and phone layouts are both in the page. */
const visible = (locator) => locator.filter({ visible: true }).first();

const hydrated = (page) =>
  page.waitForFunction(
    () =>
      [...document.querySelectorAll("textarea")].some((element) =>
        Object.keys(element).some((key) => key.startsWith("__reactProps")),
      ),
    undefined,
    { timeout: 90_000 },
  );

/** Calls a tRPC procedure from the page, as the page would. */
const client = (page, path, input, kind = "query") =>
  page.evaluate(
    ([at, args, verb]) => {
      const procedure = at
        .split(".")
        .reduce((node, key) => node[key], window["__TSR_ROUTER__"].options.context.trpcClient);
      return procedure[verb](args);
    },
    [path, input, kind],
  );

/** Start a Codex session in verify-fixture with `task`, from the New session composer on `/`. */
const startFromHome = async (page, web, task) => {
  await page.goto(`${web}/`);
  await visible(page.getByRole("heading", { name: "New session", exact: true })).waitFor();
  await hydrated(page);
  const pick = (name) => visible(page.getByRole("button", { name }));
  await pick(/^Project: /).click();
  await page.getByPlaceholder("Find a project").fill("verify-fixture");
  await page
    .getByRole("option", { name: /^verify-fixture/ })
    .first()
    .click();
  await pick(/^Agent and model: /).click();
  await page.getByRole("menuitemradio", { name: /^Codex/ }).click();
  await page.keyboard.press("Escape").catch(() => undefined);
  await visible(page.getByRole("textbox", { name: "Task" })).fill(task);
  await visible(page.getByRole("button", { name: "Start session" })).click();
  await page.waitForURL(MADE, { timeout: 120_000 });
  return page.url().split("/").at(-1);
};

export default async ({ page, web, capture, note }) => {
  const settled = () => page.waitForTimeout(400);
  const setTheme = async (theme) => {
    await page.evaluate(
      (on) => document.documentElement.classList.toggle("dark", on),
      theme === "dark",
    );
    await settled();
  };
  const both = async (name) => {
    for (const theme of ["light", "dark"]) {
      await setTheme(theme);
      await capture(`${name}-${theme}`);
    }
    await setTheme("light");
  };
  const trigger = () => visible(page.getByRole("button", { name: "Build and boot log" }));
  const log = () => visible(page.getByRole("list", { name: "Build and boot log" }));
  const rows = async () =>
    (await log().getByRole("listitem").allInnerTexts()).map((row) =>
      row.replace(/\s+/g, " ").trim(),
    );

  await page.setViewportSize(DESKTOP);
  await page.goto(`${web}/`);
  await hydrated(page);
  const projects = await client(page, "projects.list", undefined);
  const project = (Array.isArray(projects) ? projects : (projects.projects ?? [])).find(
    (each) => each.name === "verify-fixture",
  );
  if (project === undefined) throw new Error("no verify-fixture project on this stack");
  const original = project.workspaceImage;
  const originalInstall = {
    command: project.installCommand ?? null,
    enabled: project.installEnabled ?? true,
  };
  const setImage = (workspaceImage) =>
    client(
      page,
      "projects.setWorkspaceImage",
      { id: project.id, request: { workspaceImage } },
      "mutate",
    );
  const setInstall = async (installCommand, installEnabled) => {
    await client(
      page,
      "projects.setInstallCommand",
      { id: project.id, request: { installCommand } },
      "mutate",
    );
    await client(
      page,
      "projects.setInstallEnabled",
      { id: project.id, request: { installEnabled } },
      "mutate",
    );
  };
  const restore = async () => {
    await setImage(original);
    await setInstall(originalInstall.command, originalInstall.enabled);
    note("verify-fixture's image and install settings put back");
  };
  try {
    // An image this stack has not built yet, so the launch builds one and reports its steps.
    if (original?.mode === "family") {
      const os = ["ubuntu", "fedora", "arch"].find((each) => each !== original.os);
      await setImage({ ...original, os });
      note(`verify-fixture's image moved from ${original.os} to ${os}, so the launch builds one`);
    } else if (original?.mode === "custom") {
      await setImage({ ...original, packages: [...original.packages, "tree"] });
      note(
        `verify-fixture's custom image (${original.baseImage}) gains the package tree, so the launch builds one`,
      );
    } else {
      note(`verify-fixture's image is ${JSON.stringify(original)}: no build forced`);
    }
    await setInstall("sleep 8 && echo installed", true);
    await drive();
  } finally {
    await page.setViewportSize(DESKTOP);
    await restore();
  }
  return undefined;

  /** The session's log in its Details tab, from a fresh load: closed, then every step it kept. */
  async function inDetails(id, status, steps) {
    await page.goto(`${web}/sessions/${id}/details`);
    await trigger().waitFor({ timeout: 60_000 });
    // The Details tab has no composer to wait on (`hydrated`): wait for the page's own buttons.
    await page.waitForFunction(
      () =>
        [...document.querySelectorAll("button")].some(
          (button) =>
            button.textContent?.trim() === "Build and boot log" &&
            Object.keys(button).some((key) => key.startsWith("__reactProps")),
        ),
      undefined,
      { timeout: 60_000 },
    );
    if ((await trigger().getAttribute("aria-expanded")) !== "false")
      throw new Error("the Details tab's Build and boot log was open before anyone opened it");
    await trigger().scrollIntoViewIfNeeded();
    await both(`details-${status}-closed-desktop`);
    await trigger().click();
    await visible(log().getByText("Launch started")).waitFor({ timeout: 30_000 });
    const read = await rows();
    note(`Details, ${status}: ${read.length} of ${steps} steps: ${JSON.stringify(read)}`);
    if (read.length !== steps) throw new Error("the Details tab's log is missing steps");
    await trigger().scrollIntoViewIfNeeded();
    await both(`details-${status}-open-desktop`);
    await page.setViewportSize(PHONE);
    await settled();
    if ((await trigger().getAttribute("aria-expanded")) === "false") await trigger().click();
    await visible(log().getByText("Launch started")).waitFor({ timeout: 30_000 });
    await trigger().scrollIntoViewIfNeeded();
    await both(`details-${status}-open-phone`);
    await page.setViewportSize(DESKTOP);
    await settled();
  }

  async function drive() {
    // 1. A session that starts: the log sits closed under the starting line, and opens on its steps.
    const first = await startFromHome(page, web, `Change nothing. Reply with done. (${STAMP})`);
    note(`started session ${first}`);
    await visible(page.getByText(/^Getting the session ready/)).waitFor({ timeout: 60_000 });
    await trigger().waitFor();
    if ((await trigger().getAttribute("aria-expanded")) !== "false")
      throw new Error("the Build and boot log was open before anyone opened it");
    await both("starting-closed-desktop");
    await trigger().click();
    await visible(log().getByText("Launch started")).waitFor({ timeout: 30_000 });
    await both("starting-open-desktop");
    note(`desktop rows while starting: ${JSON.stringify(await rows())}`);
    await page.setViewportSize(PHONE);
    await settled();
    // The phone layout has its own tile: open its log too if it starts closed.
    if ((await trigger().getAttribute("aria-expanded")) === "false") await trigger().click();
    await visible(log().getByText("Launch started")).waitFor({ timeout: 30_000 });
    await both("starting-open-phone");
    const sideways = await page.evaluate(
      () => document.documentElement.scrollWidth > document.documentElement.clientWidth,
    );
    note(`phone 390px: sideways scroll ${sideways ? "present" : "none"}`);
    await page.setViewportSize(DESKTOP);
    await settled();
    // While it starts the list grows by itself (refetched every few seconds). Capture the first
    // build step, the words after the last one, and the install as they appear.
    const seen = new Set(await rows().catch(() => []));
    const shot = new Set();
    const line = () =>
      visible(page.getByText(/^Getting the session ready/))
        .innerText()
        .catch(() => "");
    let lastLine = "";
    for (let look = 0; look < 400; look++) {
      if ((await trigger().count()) === 0) break;
      const now = await line();
      if (now !== lastLine && now !== "") note(`starting line: ${now}`);
      lastLine = now;
      for (const row of await rows().catch(() => [])) {
        if (!seen.has(row)) note(`new row while starting: ${row}`);
        seen.add(row);
      }
      for (const [name, pattern] of [
        ["building", /Step \d+ of \d+/],
        ["after-last-step", /Finishing the workspace image|Preparing the microVM disk/],
        ["installing", /Installing dependencies/],
      ]) {
        if (!shot.has(name) && [...seen].some((row) => pattern.test(row))) {
          shot.add(name);
          await both(`starting-${name}-desktop`);
        }
      }
      await page.waitForTimeout(3_000);
    }
    const startedAs = await client(page, "sessions.detail", { id: first }).catch(() => null);
    note(`first session now reads ${startedAs?.session?.status ?? "unknown"}`);
    const logged = await client(page, "sessions.launchLog", { id: first });
    note(
      `first session's log, as the API answers it: ${JSON.stringify(logged.map((entry) => [entry.seq, entry.words, entry.detail]))}`,
    );
    await both("after-start-desktop");
    if (startedAs?.session?.status !== "failed") {
      const inConversation = await page
        .getByRole("button", { name: "Build and boot log" })
        .filter({ visible: true })
        .count();
      note(`logs in the conversation once the session started: ${inConversation}`);
      if (inConversation > 0) throw new Error("the conversation still holds the log after start");
    }
    await inDetails(first, startedAs?.session?.status ?? "unknown", logged.length);
    await client(page, "sessions.stop", { id: first }, "mutate").catch(() => undefined);
    let stoppedAs = "unknown";
    for (let look = 0; look < 120; look++) {
      stoppedAs = (await client(page, "sessions.detail", { id: first })).session.status;
      if (["stopped", "completed", "failed"].includes(stoppedAs)) break;
      await page.waitForTimeout(1_000);
    }
    await inDetails(first, stoppedAs, logged.length);

    // 2. A start that fails: a custom base nobody can pull. The log still opens and ends with Failed.
    await setImage({
      mode: "custom",
      baseImage: MISSING_BASE,
      packages: [],
      setupCommands: [],
      services: original.services,
    });
    const second = await startFromHome(page, web, `Change nothing. Reply with failed. (${STAMP})`);
    note(`started session ${second} on ${MISSING_BASE}`);
    await visible(page.getByText(/didn't start$/)).waitFor({ timeout: 900_000 });
    await trigger().click();
    await visible(log().getByText("Failed", { exact: true })).waitFor({ timeout: 30_000 });
    await both("failed-open-desktop");
    note(`failed start's rows: ${JSON.stringify(await rows())}`);
    const secondLog = await client(page, "sessions.launchLog", { id: second });
    // The first session got its agent running; the second never did, so a row that says so
    // would be the first session's.
    const borrowed = secondLog.filter((entry) => entry.words === "Starting the agent");
    note(
      `second session's log: ${JSON.stringify(secondLog.map((entry) => entry.words))}; rows of the first session's in it: ${borrowed.length}`,
    );
    await page.setViewportSize(PHONE);
    await settled();
    if ((await trigger().getAttribute("aria-expanded")) === "false") await trigger().click();
    await visible(log().getByText("Failed", { exact: true })).waitFor({ timeout: 30_000 });
    await both("failed-open-phone");
  }
};
