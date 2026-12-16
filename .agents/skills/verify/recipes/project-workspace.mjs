// A project's Workspace settings page in the web app (route PR 53, SLNT-1171):
// `/projects/<id>/settings/workspace`, the project's own image, its dependency install and its
// ready workspaces.
//
//   pnpm verify drive web --recipe project-workspace
//
// Feature ids: workspace-images.md `image-project-override` (Edit image…: the shell, a package,
// Docker), `image-rejections` (a package Sealant can't find is named and nothing is saved),
// `image-use-default` read as "start again from a copy of the organization's starting image";
// automatic-install.md `install-detected`, `install-custom`, `install-switch`, `install-colocated`
// (said when the server runs sessions beside the store); hot-sessions.md `hot-count`, `hot-status`,
// `hot-rewarm` (what the server reports while the ready workspaces start again after a save).
//
// What is real and what is rewritten:
// - Real: a project the recipe creates (no repository); the image saved with bash and a package,
//   refused for a package Sealant can't find, and started again from the organization's image; the
//   custom command saved, cleared and kept while install is off; the ready-workspace count raised
//   and lowered, with what the server reports.
// - Rewritten: the ready workspaces' status while they start again after an image save and when
//   one fails (a stack has no session in the project this week, so it keeps none ready), the page
//   as someone who may only read it, and a status read that fails.
//
// - Real, where you ran sessions in verify-fixture (the box): its ready workspaces raised, an image
//   saved, and the server reporting them `starting`; its image and count put back exactly. When
//   you have no session there from the last 6 days, the recipe starts and stops a shell session in
//   it first, since the pool warms only for recent owners (SLNT-1421).
//
// - Real, at the end: once the project's automatic installs have ended, Remove project… on its
//   General page removes it (SLNT-1243: an install that ended during a removal's check kept its
//   workspace and held every later removal).
//
// The recipe removes and purges the project it made, so it can run again.
const DESKTOP = { width: 1280, height: 900 };
const PHONE = { width: 390, height: 844 };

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
  const heading = (name) => visible(page.getByRole("heading", { name, exact: true })).waitFor();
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
    await page.locator("vite-error-overlay").evaluateAll((all) => all.forEach((el) => el.remove()));
  };
  const navigate = (to) => page.evaluate((href) => window["__TSR_ROUTER__"].navigate({ href }), to);
  const clearCache = () =>
    page.evaluate(() => window["__TSR_ROUTER__"].options.context.queryClient.clear());
  const call = (route, input, kind = "query") =>
    page.evaluate(
      async ({ route: name, input: value, kind: verb }) => {
        let target = window["__TSR_ROUTER__"].options.context.trpcClient;
        for (const part of name.split(".")) target = target[part];
        return target[verb](value);
      },
      { route, input, kind },
    );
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
    await page.locator("vite-error-overlay").evaluateAll((all) => all.forEach((el) => el.remove()));
    await capture(name);
  };
  const paint = async (theme) => {
    await page.evaluate(
      (on) => document.documentElement.classList.toggle("dark", on),
      theme === "dark",
    );
    await settled();
  };
  const text = (words) => visible(page.getByText(words, { exact: true }));
  const button = (name) => visible(page.getByRole("button", { name, exact: true }));
  const toastSays = (words) =>
    visible(page.getByRole("region", { name: /Notifications/ }).getByText(words)).waitFor({
      timeout: 60_000,
    });
  const dialog = (name) => visible(page.getByRole("dialog", { name }));
  const reopen = async (to) => {
    await clearCache();
    await navigate("/settings/profile");
    await heading("Profile");
    await navigate(to);
  };
  const detail = (id) => call("projects.detail", { id });
  /**
   * The project's ready-workspace count once the server holds `want`, polled for up to 5 s: the
   * status line can change before the stepper's save lands (SLNT-1415).
   */
  const countHeld = async (id, want) => {
    let held;
    for (const until = Date.now() + 5_000; ; await page.waitForTimeout(200)) {
      held = (await detail(id)).project.hotSessions;
      if (held === want || Date.now() >= until) return held;
    }
  };
  /**
   * Save image, and wait until the server answers: the editor closes on a save, and stays open
   * naming the packages it refused. Resolving packages against Sealant can take a minute.
   */
  const saveImage = async (editor) => {
    await noToasts();
    await button("Save image").click();
    await page.waitForFunction(
      () =>
        document.querySelector('[aria-label="Packages Mend didn\'t save"]') !== null ||
        ![...document.querySelectorAll('[role="dialog"]')].some((element) =>
          /^Edit .*'s image/.test(element.textContent ?? ""),
        ),
      null,
      { timeout: 180_000 },
    );
    return editor.isVisible();
  };

  // tRPC answers this recipe writes, by procedure: `{ json }`, `{ error }`, or a function of the
  // real answer.
  const stubs = new Map();
  await page.route("**/trpc/**", async (route) => {
    const paths = pathsOf(route.request());
    if (!paths.some((p) => stubs.has(p))) return route.continue();
    const real = paths.every((p) => stubs.has(p) && typeof stubs.get(p) !== "function")
      ? null
      : await route.fetch();
    const list = real === null ? [] : await real.json();
    const answers = Array.isArray(list) ? list : [list];
    let status = 200;
    const out = paths.map((p, index) => {
      const stub = stubs.get(p);
      if (stub === undefined) return answers[index];
      if (typeof stub === "function") return stub(answers[index]);
      if (stub.error !== undefined) {
        status = paths.length === 1 ? 500 : 207;
        return {
          error: {
            json: {
              message: stub.error,
              code: -32603,
              data: { code: "INTERNAL_SERVER_ERROR", httpStatus: 500 },
            },
          },
        };
      }
      return { result: { data: { json: stub.json } } };
    });
    await route.fulfill({
      status,
      contentType: "application/json",
      body: JSON.stringify(route.request().url().includes("batch=1") ? out : out[0]),
    });
  });

  await page.emulateMedia({ colorScheme: "light" });
  await page.setViewportSize(DESKTOP);
  await open("/settings/profile");
  const me = await page.evaluate(async () => (await fetch("/api/organization")).json());
  const organization = me.organization.name;

  const LEFT = /^workspace-[a-z0-9]{4}$/;
  for (const left of (await call("projects.list")).filter((entry) => LEFT.test(entry.name)))
    await call("projects.remove", { id: left.id }, "mutate").catch(() => undefined);
  for (const left of (await call("projects.removed")).filter((entry) => LEFT.test(entry.name)))
    await call("projects.purge", { id: left.id, confirm: left.name }, "mutate").catch(
      () => undefined,
    );
  const name = `workspace-${Math.random().toString(36).slice(2, 6)}`;
  const project = await call("projects.createNew", { name }, "mutate");
  const home = `/projects/${project.id}/settings/workspace`;
  const startingImage = (await call("organization.settings")).organization.workspaceImage;
  note(`made ${name}; its image is a copy of ${organization}'s starting image`);

  // Whether every step ran; then a project the cleanup could not purge fails the drive, and an
  // earlier failure is never hidden behind it.
  let stepsEnded = false;
  try {
    // --- The page, from the settings sidebar ----------------------------------------------------
    await open(`/projects/${project.id}/settings/general`);
    await heading("General");
    await visible(
      page
        .locator('[data-slot="sidebar"][aria-label="Settings"]')
        .getByRole("list", { name })
        .getByRole("link", { name: "Workspace", exact: true }),
    ).click();
    await page.waitForURL((url) => url.pathname === home);
    await heading("Workspace");
    await visible(page.getByText(`${name} has its own image.`, { exact: false })).waitFor();
    await visible(page.getByRole("switch", { name: "Automatic install" })).waitFor();
    await visible(page.getByRole("status").filter({ hasText: "Off" })).waitFor();
    note(
      `the settings sidebar's ${name} → Workspace opens ${home}: the image's line, Automatic install on, ready workspaces Off`,
    );
    await shot("workspace-desktop-light");
    await paint("dark");
    await shot("workspace-desktop-dark");
    await paint("light");
    await page.setViewportSize(PHONE);
    await settled();
    await heading("Workspace");
    await shot("workspace-phone-light");
    await paint("dark");
    await shot("workspace-phone-dark");
    await paint("light");
    await page.setViewportSize(DESKTOP);
    await settled();
    for (const anchor of ["environment", "install-command", "hot-sessions"]) {
      await page.goto(`${web}/projects/${project.id}/configuration#${anchor}`);
      await page.waitForURL((url) => url.pathname === home, {
        timeout: 60_000,
      });
    }
    await hydrated();
    await heading("Workspace");
    note(
      "old /projects/<id>/configuration#environment, #install-command and #hot-sessions land here",
    );

    // --- image-rejections -----------------------------------------------------------------------
    await button("Edit image…").click();
    const editor = dialog(`Edit ${name}'s image`);
    await editor.waitFor();
    await editor.getByRole("textbox", { name: "Add package" }).fill("verify-no-such-package");
    await editor.getByRole("button", { name: "Add", exact: true }).click();
    await shot("workspace-edit-image-desktop-light");
    const refusal = visible(editor.getByRole("alert", { name: "Packages Mend didn't save" }));
    const refused = await saveImage(editor);
    if (refused) {
      expect(
        "the refusal names the package",
        (await refusal.innerText()).includes("verify-no-such-package"),
        await refusal.innerText(),
      );
      note(`image-rejections: ${(await refusal.innerText()).replace(/\s+/g, " ")}`);
      await shot("workspace-image-refused-desktop-light");
      const after = await detail(project.id);
      expect(
        "nothing saved",
        !after.project.workspaceImage.packages.includes("verify-no-such-package"),
        after.project.workspaceImage.packages,
      );
    } else {
      const held = (await detail(project.id)).project.workspaceImage.packages;
      note(
        `image-rejections: this stack's Sealant took the name (saved: ${held.includes("verify-no-such-package")}); no refusal to show`,
      );
    }

    // --- image-project-override -----------------------------------------------------------------
    if (!(await editor.isVisible())) await button("Edit image…").click();
    await editor.waitFor();
    const remove = editor.getByRole("button", {
      name: "Remove verify-no-such-package",
    });
    if (await remove.isVisible()) await remove.click();
    await visible(
      editor.getByRole("group", { name: "Shell" }).getByRole("button", { name: "bash" }),
    ).click();
    const docker = editor.getByRole("switch", {
      name: "Docker inside workspaces",
    });
    const dockerBefore = (await docker.getAttribute("aria-checked")) === "true";
    await docker.click();
    expect("the save is taken", !(await saveImage(editor)), "the editor stayed open");
    await toastSays(`Saved ${name}'s image. Mend builds it when the next session starts.`);
    const saved = (await detail(project.id)).project.workspaceImage;
    expect(
      "the server holds bash and the Docker switch",
      saved.shell === "bash" && saved.services.docker === !dockerBefore,
      saved,
    );
    await visible(page.getByText(/, bash and \d+ packages?\./)).waitFor();
    note(
      `image-project-override: saved bash and Docker ${dockerBefore ? "off" : "on"}; the server holds them; no build started (S17)`,
    );
    await shot("workspace-image-saved-desktop-light");
    await open(home);
    await visible(page.getByText(/, bash and \d+ packages?\./)).waitFor();
    note("after a reload the Current image row still reads bash");

    // --- image-use-default: start again from the organization's image ---------------------------
    await button("Edit image…").click();
    await editor.waitFor();
    await visible(
      editor.getByRole("button", {
        name: `Start again from ${organization}'s image`,
      }),
    ).click();
    await visible(editor.getByText(/The fields now hold a copy of/)).waitFor();
    await shot("workspace-start-again-desktop-light");
    expect("the save is taken", !(await saveImage(editor)), "the editor stayed open");
    await toastSays(`Saved ${name}'s image.`);
    const copied = (await detail(project.id)).project.workspaceImage;
    expect(
      "the project's image is a copy of the organization's",
      JSON.stringify(copied) === JSON.stringify(startingImage),
      { copied, startingImage },
    );
    note(`image-use-default: saved a copy of ${organization}'s starting image as it is now`);
    await noToasts();

    // --- install-custom, install-switch -----------------------------------------------------------
    const field = visible(page.getByLabel("Custom command", { exact: true }));
    await field.fill("pnpm install --frozen-lockfile && pnpm db:generate");
    await text(`New sessions in ${name} run this after you save.`).waitFor();
    await shot("workspace-unsaved-command-desktop-light");
    await button("Save").click();
    await toastSays(`Saved the custom command. New sessions in ${name} run it.`);
    expect(
      "the server holds the command",
      (await detail(project.id)).project.installCommand ===
        "pnpm install --frozen-lockfile && pnpm db:generate",
      "",
    );
    await text("Mend runs this instead of the command it found from the lockfile.").waitFor();
    note("install-custom: saved, and the line says Mend runs it instead of the detected one");
    await shot("workspace-command-saved-desktop-light");
    await open(home);
    expect(
      "the command after a reload",
      (await field.inputValue()) === "pnpm install --frozen-lockfile && pnpm db:generate",
      await field.inputValue(),
    );
    note("after a reload the custom command is still in the field");
    await visible(page.getByRole("switch", { name: "Automatic install" })).click();
    await visible(page.getByText(/Mend keeps your custom command\.$/)).waitFor();
    expect(
      "install off, command kept",
      (await detail(project.id)).project.installEnabled === false,
      "",
    );
    note("install-switch: off; the field is gone and the line says the command is kept");
    await visible(page.getByRole("switch", { name: "Automatic install" })).click();
    await field.waitFor();
    await field.fill("");
    await button("Save").click();
    await toastSays(`New sessions in ${name} run the command Mend finds from the lockfile.`);
    expect("the command cleared", (await detail(project.id)).project.installCommand === null, "");
    note("install-detected: a blank command goes back to the one Mend finds from the lockfile");
    await noToasts();

    // --- hot-count, hot-status ------------------------------------------------------------------
    await button("One more ready workspace").click();
    await visible(
      page.getByRole("status").filter({ hasText: /None ready yet|ready for you|starting/ }),
    ).waitFor();
    const raised = await countHeld(project.id, 1);
    expect("the count saved", raised === 1, raised);
    note(
      `hot-count: raised to 1; the server reports "${(await visible(page.getByRole("status").filter({ hasText: /ready|starting|failed/ })).innerText()).trim()}"`,
    );
    await shot("workspace-ready-one-desktop-light");
    await open(home);
    await visible(page.getByLabel("Ready workspaces per person", { exact: true }).getByText("1"))
      .waitFor()
      .catch(() => undefined);
    expect(
      "the count after a reload",
      (await visible(
        page.locator('span[aria-label="Ready workspaces per person"]'),
      ).innerText()) === "1",
      "",
    );
    note("after a reload the count still reads 1");

    // --- hot-rewarm and a failure (rewritten) ---------------------------------------------------
    stubs.set("projects.hotSessionsStatus", {
      json: { hotSessions: 1, ready: 1, warming: 1, failed: 0, error: null },
    });
    await reopen(home);
    await visible(
      page.getByRole("status").filter({ hasText: "1 ready for you, 1 starting" }),
    ).waitFor();
    note("hot-rewarm (rewritten status): 1 ready for you, 1 starting while the image rebuilds");
    await shot("workspace-rewarming-desktop-light");
    stubs.set("projects.hotSessionsStatus", {
      json: {
        hotSessions: 1,
        ready: 0,
        warming: 0,
        failed: 1,
        error: "sealant: image build failed at step 4/9 (pacman: target not found: htop)",
      },
    });
    await reopen(home);
    await visible(page.getByText(/^Starting one failed: sealant: image build failed/)).waitFor();
    note("hot-status (rewritten): 1 failed, with the server's words");
    await shot("workspace-ready-failed-desktop-light");
    stubs.set("projects.hotSessionsStatus", { error: "Mend is unreachable." });
    await reopen(home);
    await visible(
      page.getByRole("status").filter({ hasText: "Mend couldn't read them." }),
    ).waitFor();
    note("a ready-workspaces read that fails says so in its row; the rest of the page shows");
    stubs.delete("projects.hotSessionsStatus");
    await reopen(home);
    await heading("Workspace");
    await button("One fewer ready workspace").click();
    await visible(page.getByRole("status").filter({ hasText: "Off" })).waitFor();
    const lowered = await countHeld(project.id, 0);
    expect("the count back to 0", lowered === 0, lowered);
    note("hot-count: lowered to 0, Off");

    // --- hot-rewarm, real (the box) -------------------------------------------------------------
    // The pool keeps standbys only for people with a recent session in the project, so the recipe's
    // own project keeps none. On a server where you ran sessions in verify-fixture (the box), raise
    // its count, save an image change, and read the real status say `starting` while the server
    // rewarms; then put its image and count back exactly. A local stack usually has no such session.
    const onBox =
      process.env.MEND_VERIFY_OUTER_URL !== undefined &&
      String(web).replace(/\/$/, "") === process.env.MEND_VERIFY_OUTER_URL.replace(/\/$/, "");
    const real = (await call("projects.list")).find((entry) => entry.name === "verify-fixture");
    if (real === undefined) {
      if (onBox) throw new Error("hot-rewarm (real): the box has no verify-fixture project");
      note("hot-rewarm (real): no verify-fixture project here; not driven");
    } else {
      const before = (await detail(real.id)).project;
      const realHome = `/projects/${real.id}/settings/workspace`;
      const status = () => call("projects.hotSessionsStatus", { id: real.id });
      const poll = async (what, check, seconds, every = 2_000) => {
        for (const until = Date.now() + seconds * 1_000; Date.now() < until; ) {
          const read = await status();
          if (check(read)) return read;
          await page.waitForTimeout(every);
        }
        return null;
      };
      // The pool warms only for owners with a session in the project from the last 7 days that is
      // not a setup or an automatic install. A copy booted from a master whose last verify-fixture
      // session of yours is older keeps none for you, and the step below would fail for want of a
      // session, not for the rewarm (SLNT-1421). On the box, start and stop one shell session there
      // first unless one from the last 6 days exists (6, so it can't age out during the step). It
      // needs no agent login; the pool doesn't ask which harness a session ran.
      if (onBox) {
        const since = Date.now() - 6 * 24 * 60 * 60 * 1_000;
        // The REST read with `deadEnds=include`: an ended shell session keeps no transcript, and
        // the default read leaves those out.
        const everySession = async () =>
          (
            await page.evaluate(
              async (id) => (await fetch(`/api/projects/${id}?deadEnds=include`)).json(),
              real.id,
            )
          ).sessions;
        const recent = (await everySession()).find(
          (session) =>
            session.ownerUserId === me.userId &&
            session.purpose !== "setup" &&
            session.label !== "install · mend" &&
            Date.parse(session.createdAt) > since,
        );
        if (recent !== undefined)
          note(
            `hot-rewarm (real): your newest session in verify-fixture is from ${recent.createdAt}, inside the pool's 7 days`,
          );
        else {
          const shell = await call(
            "sessions.create",
            {
              projectId: real.id,
              session: { harness: "shell", label: "pool owner", name: null, base: null },
            },
            "mutate",
          );
          await call("sessions.launch", { id: shell.id, request: {} }, "mutate");
          let state = "";
          for (const until = Date.now() + 180_000; Date.now() < until; ) {
            state = (await everySession()).find((session) => session.id === shell.id)?.status ?? "";
            if (["running", "completed", "stopped", "failed"].includes(state)) break;
            await page.waitForTimeout(2_000);
          }
          await call("sessions.stop", { id: shell.id }, "mutate").catch(() => undefined);
          expect(
            "the shell session in verify-fixture started",
            state === "running" || state === "completed",
            state,
          );
          note(
            "hot-rewarm (real): no session of yours in verify-fixture in the last 6 days, so the pool would keep none; started and stopped a shell session there first",
          );
        }
      }
      try {
        await open(realHome);
        await heading("Workspace");
        if (before.hotSessions === 0) {
          await button("One more ready workspace").click();
          for (let tries = 0; (await detail(real.id)).project.hotSessions !== 1; tries += 1) {
            if (tries > 20) throw new Error("verify-fixture's ready count did not save");
            await page.waitForTimeout(500);
          }
        }
        // The pool holds one of yours once the server starts it: wait for it to settle first, so
        // the `starting` read after the save is the save's rewarm.
        const first = await poll(
          "a standby",
          (read) => read.ready + read.warming + read.failed > 0,
          90,
        );
        if (first === null) {
          if (onBox)
            throw new Error(
              "hot-rewarm (real): verify-fixture kept no ready workspace for you in 90 s",
            );
          note(
            "hot-rewarm (real): no recent session of yours in verify-fixture, so the pool keeps none; not seen",
          );
        } else {
          const settledRead =
            (await poll("the standby settles", (read) => read.warming === 0, 240, 3_000)) ?? first;
          note(
            `hot-rewarm (real): verify-fixture at ${Math.max(1, before.hotSessions)} keeps ${JSON.stringify({ ready: settledRead.ready, warming: settledRead.warming, failed: settledRead.failed })} before the save`,
          );
          await open(realHome);
          await heading("Workspace");
          await button("Edit image…").click();
          const realEditor = dialog("Edit verify-fixture's image");
          await realEditor.waitFor();
          const shells = ["bash", "zsh", "fish"];
          const other = shells.find((shell) => shell !== before.workspaceImage.shell) ?? "bash";
          await visible(
            realEditor.getByRole("group", { name: "Shell" }).getByRole("button", { name: other }),
          ).click();
          expect("the save is taken", !(await saveImage(realEditor)), "the editor stayed open");
          expect(
            "the server holds the new shell",
            (await detail(real.id)).project.workspaceImage.shell === other,
            (await detail(real.id)).project.workspaceImage,
          );
          const rewarm = await poll("the rewarm", (read) => read.warming > 0, 60, 500);
          if (rewarm === null)
            throw new Error(
              "hot-rewarm (real): no ready workspace read starting within 60 s of the save",
            );
          const row = visible(page.getByRole("status").filter({ hasText: /starting/ }));
          await row.waitFor({ timeout: 20_000 }).catch(() => undefined);
          const words = (await row.isVisible()) ? (await row.innerText()).trim() : null;
          note(
            `hot-rewarm (real): after saving verify-fixture's image with ${other}, the server reports ${JSON.stringify({ ready: rewarm.ready, warming: rewarm.warming, failed: rewarm.failed })}${words === null ? " (the page's 5 s refresh missed it)" : `; the page reads "${words}"`}`,
          );
          await shot("workspace-real-rewarm-desktop-light");
        }
      } finally {
        await call(
          "projects.setWorkspaceImage",
          { id: real.id, request: { workspaceImage: before.workspaceImage } },
          "mutate",
        );
        await call(
          "projects.setHotSessions",
          { id: real.id, request: { hotSessions: before.hotSessions } },
          "mutate",
        );
        const after = (await detail(real.id)).project;
        expect(
          "verify-fixture's image and count back as they were",
          JSON.stringify(after.workspaceImage) === JSON.stringify(before.workspaceImage) &&
            after.hotSessions === before.hotSessions,
          { image: after.workspaceImage, hotSessions: after.hotSessions },
        );
        note(
          `restored · verify-fixture's image and ready count (${before.hotSessions}) · read back: the same as before`,
        );
      }
      await open(home);
      await heading("Workspace");
    }

    // --- Someone who may only read it (rewritten) -----------------------------------------------
    stubs.set("projects.detail", (answer) => {
      const data = answer?.result?.data?.json;
      if (data === undefined) return answer;
      return {
        result: {
          data: {
            ...answer.result.data,
            json: {
              ...data,
              project: { ...data.project, createdByUserId: null },
              capabilities: { ...data.capabilities, manage: false },
            },
          },
        },
      };
    });
    await reopen(home);
    await visible(page.getByText(/can change these settings\. You can read them\./)).waitFor();
    expect(
      "no Edit image… for a reader",
      (await page.getByRole("button", { name: "Edit image…" }).count()) === 0,
      "",
    );
    expect(
      "no switch, no +/− and a read-only command for a reader",
      (await page.getByRole("switch").count()) === 0 &&
        (await page.getByRole("button", { name: "One more ready workspace" }).count()) === 0 &&
        (await visible(page.getByLabel("Custom command", { exact: true })).getAttribute(
          "readonly",
        )) !== null,
      "",
    );
    note(
      "as a reader (capabilities.manage false): who can change it; On instead of the switch, a read-only command, the count without +/−",
    );
    await noToasts();
    await shot("workspace-reader-desktop-light");
    stubs.delete("projects.detail");

    // --- install-then-remove: the project goes once its automatic installs have ended ------------
    // SLNT-1243: an install that ended while a removal was being checked kept its workspace, and
    // every later removal was refused as `executor not ended`. The saves above queued automatic
    // installs (none run on a stack without captured sessions); wait until each has ended, then
    // remove the project from its General page as a person would.
    const LIVE = new Set(["starting", "running", "waiting", "idle", "stopping"]);
    let quiet = 0;
    let installs = 0;
    // On the box each install ends in about 15 s. On a stack, a workspace's own Docker service
    // never comes up in the nested Docker, so each install's launch fails after about 3.5 minutes,
    // and the installs run one after another.
    const waitUntil = Date.now() + 720_000;
    while (quiet < 3) {
      expect("the automatic installs end within 12 minutes", Date.now() < waitUntil, installs);
      const read = await detail(project.id);
      installs = read.worktrees.length;
      quiet = read.sessions.some((session) => LIVE.has(session.status)) ? 0 : quiet + 1;
      await page.waitForTimeout(2_000);
    }
    note(`install-then-remove: ${installs} automatic install worktree(s), none live`);
    await open(`/projects/${project.id}/settings/general`);
    await heading("General");
    await button("Remove project…").click();
    const removeDialog = dialog(`Remove ${name}?`);
    await removeDialog.getByRole("button", { name: "Remove project", exact: true }).click();
    const removalRefused = removeDialog.locator('[data-slot="inline-alert"]');
    const removedToast = page
      .getByRole("region", { name: /Notifications/ })
      .getByText(`${name} was removed. You can restore it here.`);
    await removedToast.or(removalRefused).first().waitFor({ timeout: 60_000 });
    // A refusal that asks only to try again (a read that failed, another removal under way) is
    // what a person meets and retries once, a moment later. Any other refusal fails the flow.
    if (
      (await removalRefused.isVisible()) &&
      (await removalRefused.innerText()).endsWith("remove the project again in a moment.")
    ) {
      note(`install-then-remove: asked to try again · ${await removalRefused.innerText()}`);
      await page.waitForTimeout(5_000);
      await removeDialog.getByRole("button", { name: "Remove project", exact: true }).click();
      await removedToast.or(removalRefused).first().waitFor({ timeout: 60_000 });
      await page.waitForTimeout(1_000);
    }
    if ((await removalRefused.isVisible()) && !(await removedToast.isVisible())) {
      await shot("workspace-install-then-remove-refused");
      throw new Error(`install-then-remove: refused · ${await removalRefused.innerText()}`);
    }
    const listed = (await call("projects.list")).some((entry) => entry.id === project.id);
    const kept = (await call("projects.removed")).some((entry) => entry.id === project.id);
    expect("gone from Projects and listed under Removed projects", !listed && kept, {
      listed,
      kept,
    });
    note(
      `install-then-remove: ${name} removed from its General page; listed under Removed projects`,
    );
    await shot("workspace-install-then-remove-desktop-light");
    stepsEnded = true;
  } finally {
    stubs.clear();
    // The step above removes the project; on any earlier failure, this tidies it, and says
    // whether the server let it go instead of claiming it did. A stop partway can leave the
    // ready count raised and the saves' automatic installs live, and a live session refuses the
    // removal: lower the count, stop the project's sessions, and try the removal for up to a
    // minute while they end. Removing the project drains its ready workspaces.
    const left = (await call("projects.list")).some((entry) => entry.id === project.id);
    let removal = "already removed";
    if (left) {
      await call(
        "projects.setHotSessions",
        { id: project.id, request: { hotSessions: 0 } },
        "mutate",
      ).catch(() => undefined);
      const LIVE = new Set(["starting", "running", "waiting", "idle"]);
      for (const until = Date.now() + 60_000; ; await page.waitForTimeout(3_000)) {
        const sessions = await detail(project.id).then(
          (read) => read.sessions,
          () => [],
        );
        for (const each of sessions.filter((session) => LIVE.has(session.status)))
          await call("sessions.stop", { id: each.id }, "mutate").catch(() => undefined);
        removal = await call("projects.remove", { id: project.id }, "mutate").then(
          () => "removed",
          (error) => `not removed · ${String(error?.message ?? error).split("\n")[0]}`,
        );
        if (removal === "removed" || Date.now() >= until) break;
      }
    }
    // A purge is held for 20 minutes after the API starts, and while an upload the project
    // started may still land; the refusal names until when. Wait it out, as project.mjs does: on
    // 16 Dec this drive left its project removed but not purged on a copy booted minutes before
    // (SLNT-1723).
    let purged = "not purged";
    for (const deadline = Date.now() + 21 * 60_000; ; ) {
      purged = await call(
        "projects.purge",
        { id: project.id, confirm: project.name },
        "mutate",
      ).then(
        () => "purged",
        (error) => `not purged · ${String(error?.message ?? error).split("\n")[0]}`,
      );
      const until = /may still land until (\S+?)\. /.exec(purged)?.[1];
      if (purged === "purged" || until === undefined) break;
      if (Date.parse(until) + 5_000 > deadline) break;
      note(`cleanup · ${name}: the server holds the purge until ${until}; waiting`);
      await page.waitForTimeout(Math.max(0, Date.parse(until) - Date.now()) + 5_000);
    }
    note(`cleanup · ${name}: ${removal}; ${purged}`);
    if (stepsEnded && purged !== "purged")
      throw new Error(`${name} is left removed but not purged: ${purged}`);
  }
};
