// A message to a stopped conversation (SLNT-1666). Sending it resumes the session, and the request
// that sent it answers once Mend has kept it for the agent the resume brings up, not once the
// workspace is up: a workspace whose image has to be built can take longer than the server holds a
// request open. Run it against a server built from the commit under test:
//
//   pnpm verify drive web --box --recipe message-resumes-box
//
// The drive signs in as the box's checker account. In verify-fixture it starts one Codex session,
// stops it, and changes the project's workspace image between resumes so each resume builds a new
// one: another OS family (the resume builds, then runs), a third (stopped while it builds), and a
// custom image whose base cannot be pulled (the build fails). It restores the project's image at the end and prints the session's id: stop it with the
// checker CLI if the recipe stopped short.
//
// On a build before SLNT-1666 the send waits for the whole resume: the message reads Sending… (and
// `Resuming the session…`) for as long as the image builds ("answered after"), a failed build
// comes back as the send's own error instead of a session that reads why, and a slow one past five
// minutes as "Mend didn't confirm this message arrived".
const DESKTOP = { width: 1280, height: 900 };
const PHONE = { width: 390, height: 844 };
const TURN_MS = 900_000;
/** A send answers within this; before SLNT-1666 it waited for the resume's image build. */
const ANSWER_MS = 15_000;
const STAMP = new Date().toISOString().slice(11, 19).replaceAll(":", "");
const FIRST = `Reply with the single word ready, and nothing else. (${STAMP})`;
const RESUMED = "Reply with the single word resumed, and nothing else.";
const AGAIN = "Then reply with the single word again, and nothing else.";
const STOPPED = "Reply with the single word stopped, and nothing else.";
const FAILED = "Reply with the single word failed, and nothing else.";
const RETRIED = "Reply with the single word retried, and nothing else.";
/** A base the image build cannot pull, so the resume fails before its agent starts. */
const MISSING_BASE = `mend-check.invalid/no-such-image:${STAMP.toLowerCase()}`;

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

/** The person's message bubble that holds `words`. */
const bubble = (page, words) =>
  visible(page.locator('[data-slot="user-message"]').filter({ hasText: words }));

/** The line under a bubble. */
const byline = async (page, words) =>
  (await bubble(page, words).locator('[data-slot="message-footer"]').innerText()).trim();

/** Codex's one-word reply, as the conversation shows it. */
const reply = (page, word) => visible(page.getByText(new RegExp(`^${word}\\.?$`, "i")));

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
};

export default async ({ page, web, capture, note }) => {
  const failures = [];
  const fail = (words) => {
    failures.push(words);
    note(`FAILED · ${words}`);
  };
  await page.setViewportSize(DESKTOP);
  await page.goto(`${web}/`);
  await hydrated(page);
  const projects = await client(page, "projects.list", undefined);
  const project = (Array.isArray(projects) ? projects : (projects.projects ?? [])).find(
    (each) => each.name === "verify-fixture",
  );
  if (project === undefined) throw new Error("no verify-fixture project on this box");
  const original = project.workspaceImage;
  if (original === undefined || original === null || original.mode !== "family")
    throw new Error(`verify-fixture's image is not a family image: ${JSON.stringify(original)}`);
  const setImage = (workspaceImage) =>
    client(
      page,
      "projects.setWorkspaceImage",
      { id: project.id, request: { workspaceImage } },
      "mutate",
    );
  // Other OS families than the project's own: each needs an image of its own, built at the resume.
  const [buildOs, stopOs] = ["ubuntu", "fedora", "arch"].filter((os) => os !== original.os);
  const missingBase = {
    mode: "custom",
    baseImage: MISSING_BASE,
    packages: [],
    setupCommands: [],
    services: original.services,
  };

  /** Each sessions.sendMessage answer's time, from the request leaving to its answer, in ms. */
  const sends = [];
  page.on("requestfinished", (request) => {
    if (!request.url().includes("sessions.sendMessage")) return;
    const timing = request.timing();
    sends.push(Math.round(timing.responseEnd));
  });
  page.on("requestfailed", (request) => {
    if (request.url().includes("sessions.sendMessage"))
      fail(`a sessions.sendMessage request failed: ${request.failure()?.errorText ?? "?"}`);
  });

  /** Send `words` from the session's composer; answers how long until its line left Sending…. */
  const send = async (words) => {
    const field = visible(page.getByRole("textbox", { name: "Message Codex" }));
    await field.waitFor({ timeout: 60_000 });
    await field.fill(words);
    const sentAt = Date.now();
    await page.keyboard.press("Enter");
    await bubble(page, words).waitFor({ timeout: 10_000 });
    for (;;) {
      const line = await byline(page, words).catch(() => "");
      if (!/Sending|Resuming/.test(line)) return { ms: Date.now() - sentAt, line };
      if (Date.now() - sentAt > ANSWER_MS * 40)
        return { ms: Date.now() - sentAt, line: `${line} (still, after 10 min)` };
      await page.waitForTimeout(250);
    }
  };

  // The box's per-account rate limit answers a burst of reads 429 for a moment (a page reload in a
  // long session): a read that fails is asked again after a pause.
  const detail = async (id) => {
    for (let tries = 0; ; tries += 1) {
      try {
        return await client(page, "sessions.detail", { id });
      } catch (error) {
        if (tries >= 5) throw error;
        await page.waitForTimeout(5_000);
      }
    }
  };
  const untilStatus = async (id, statuses, ms, what) => {
    const until = Date.now() + ms;
    for (;;) {
      const now = await detail(id);
      if (statuses.includes(now.session.status)) return now;
      if (Date.now() > until) throw new Error(`${what}: it still reads ${now.session.status}`);
      await page.waitForTimeout(2_000);
    }
  };
  const stop = async (id) => {
    await page.waitForTimeout(5_000);
    await client(page, "sessions.stop", { id }, "mutate");
    return untilStatus(id, ["stopped", "completed", "failed"], 300_000, "after Stop");
  };

  try {
    // 1. A Codex conversation that has run once, then stopped.
    await startFromHome(page, web, FIRST);
    await page.waitForURL(/\/sessions\/[0-9a-f-]+$/, { timeout: 120_000 });
    const id = new URL(page.url()).pathname.split("/").at(-1);
    note(`started session ${id} in verify-fixture`);
    await reply(page, "ready").waitFor({ timeout: TURN_MS });
    await stop(id);
    note("Codex replied ready; the session stopped");

    // 2. The resume builds a new image (another OS family), then runs: the send answers first.
    await setImage({ ...original, os: buildOs });
    note(`verify-fixture's image is now ${buildOs}: the resume builds it`);
    await page.goto(`${web}/sessions/${id}`);
    await hydrated(page);
    const resumesLine = await visible(page.getByText("Sending resumes the session."))
      .isVisible()
      .catch(() => false);
    note(`the composer ${resumesLine ? "reads" : "does not read"} "Sending resumes the session."`);
    const resumed = await send(RESUMED);
    for (let left = 5_000; left > 0 && !resumed.line.includes("Waits for"); left -= 250) {
      await page.waitForTimeout(250);
      resumed.line = await byline(page, RESUMED).catch(() => resumed.line);
    }
    const resumedStatus = (await detail(id)).session.status;
    note(
      `"${RESUMED}" left Sending… in ${resumed.ms} ms; its line reads "${resumed.line}"; the session reads ${resumedStatus}`,
    );
    if (resumed.ms > ANSWER_MS)
      fail(`the send to the stopped session answered after ${resumed.ms} ms, not at once`);
    if (!resumed.line.includes("Waits for Codex to start"))
      fail(`the message sent to the stopped session reads "${resumed.line}" while it resumes`);
    await capture("resume-waits-desktop-light");
    await page.setViewportSize(PHONE);
    await page.waitForTimeout(500);
    await capture("resume-waits-phone-light");
    await page.setViewportSize(DESKTOP);
    const again = await send(AGAIN);
    note(`"${AGAIN}", sent while it resumes, left Sending… in ${again.ms} ms: "${again.line}"`);
    if (again.ms > ANSWER_MS) fail(`the second send during the resume took ${again.ms} ms`);
    await reply(page, "resumed").waitFor({ timeout: TURN_MS });
    await reply(page, "again").waitFor({ timeout: TURN_MS });
    const resumedAfter = await byline(page, RESUMED);
    const againAfter = await byline(page, AGAIN);
    const counted = await page
      .locator('[data-slot="user-message"]')
      .filter({ visible: true })
      .filter({ hasText: RESUMED })
      .count();
    note(
      `Codex replied resumed, then again; their lines read "${resumedAfter}" and "${againAfter}"; the message shows ${counted} time(s); the session reads ${(await detail(id)).session.status}`,
    );
    if (/Waits for|Not sent/.test(resumedAfter + againAfter))
      fail("a message the resumed agent answered still reads waiting or not sent");
    if (counted !== 1) fail(`the resumed message shows ${counted} times`);
    await capture("resume-answered-desktop-light");

    // 3. The resume can't build its image: the session says why, the message was not sent.
    await stop(id);
    await setImage(missingBase);
    await page.goto(`${web}/sessions/${id}`);
    await hydrated(page);
    const failing = await send(FAILED);
    note(`"${FAILED}" left Sending… in ${failing.ms} ms: "${failing.line}"`);
    if (failing.ms > ANSWER_MS) fail(`the send to the failing resume took ${failing.ms} ms`);
    const failed = await untilStatus(
      id,
      ["failed", "stopped", "running"],
      TURN_MS,
      "the failing resume",
    );
    if (failed.session.status === "running") throw new Error("the resume over a missing base ran");
    await page.reload();
    await hydrated(page);
    const banner = visible(page.getByText("The session couldn't start."));
    const bannerShown = await banner
      .waitFor({ timeout: 30_000 })
      .then(() => true)
      .catch(() => false);
    const turns = JSON.stringify(
      await client(page, "sessions.historyTurns", { id, cursor: null, limit: 50 }),
    );
    note(
      `the resume failed: the session reads ${failed.session.status} · "${failed.session.summary ?? ""}"; the banner ${bannerShown ? "shows" : "does not show"}; the message ${turns.includes("The session didn't start") ? "reads" : "does not read"} "Not sent. The session didn't start."`,
    );
    if (!bannerShown) fail("the failed resume shows no couldn't-start banner");
    if (!turns.includes("The session didn't start"))
      fail("the message the failed resume never delivered does not say it was not sent");
    await capture("resume-failed-desktop-light");
    await page.setViewportSize(PHONE);
    await page.waitForTimeout(500);
    await capture("resume-failed-phone-light");
    await page.emulateMedia({ colorScheme: "dark" });
    await capture("resume-failed-phone-dark");
    await page.emulateMedia({ colorScheme: "light" });
    await page.setViewportSize(DESKTOP);

    // 4. Sent again once the image is right: the session runs and Codex answers.
    await setImage(original);
    const retried = await send(RETRIED);
    note(`"${RETRIED}" left Sending… in ${retried.ms} ms: "${retried.line}"`);
    await reply(page, "retried").waitFor({ timeout: TURN_MS });
    note(`Codex replied retried; the session reads ${(await detail(id)).session.status}`);
    await capture("resend-answered-desktop-light");
    await stop(id);

    // 5. Resume session on the stopped banner still brings it back, with no couldn't-start banner.
    await page.goto(`${web}/sessions/${id}`);
    await hydrated(page);
    await visible(page.getByRole("button", { name: "Resume session" })).click();
    const back = await untilStatus(id, ["running", "waiting", "idle"], TURN_MS, "Resume session");
    await page.reload();
    await hydrated(page);
    const stale = await visible(page.getByText("The session couldn't start."))
      .isVisible()
      .catch(() => false);
    note(
      `Resume session brought it back: it reads ${back.session.status}; the couldn't-start banner ${stale ? "still shows" : "is gone"}`,
    );
    if (stale) fail("the couldn't-start banner stays after a resume that ran");
    await capture("banner-resume-running-desktop-light");

    // 6. Stopped while its message waits: the message says the session was stopped. Last: the
    // launch the Stop cancelled stands down while its image build runs on.
    await stop(id);
    await setImage({ ...original, os: stopOs });
    await page.goto(`${web}/sessions/${id}`);
    await hydrated(page);
    const waiting = await send(STOPPED);
    note(`"${STOPPED}" left Sending… in ${waiting.ms} ms: "${waiting.line}"`);
    const stoppedAt = await detail(id);
    if (stoppedAt.session.status === "starting") {
      await client(page, "sessions.stop", { id }, "mutate");
      await untilStatus(id, ["stopped", "completed", "failed"], 300_000, "after Stop");
      let said = false;
      for (let left = 60_000; left > 0 && !said; left -= 2_000) {
        const history = JSON.stringify(
          await client(page, "sessions.historyTurns", { id, cursor: null, limit: 50 }),
        );
        said = history.includes("stopped before its agent started");
        if (!said) await page.waitForTimeout(2_000);
      }
      note(
        `stopped while it waited: the session reads ${(await detail(id)).session.status}; the message ${said ? "reads" : "does not read"} "Not sent. The session was stopped before its agent started."`,
      );
      if (!said) fail("a message waiting for a stopped resume does not say it was not sent");
      await capture("resume-stopped-desktop-light");
    } else {
      note(
        `the resume was up before the Stop could land (${stoppedAt.session.status}): the stop case was not seen`,
      );
      await stop(id);
    }

    note(`stopped ${id}`);
    note(`sessions.sendMessage answers, in ms: ${sends.join(", ")}`);
  } finally {
    await setImage(original).catch((error) =>
      note(`FAILED · verify-fixture's image was not restored: ${String(error)}`),
    );
  }
  if (failures.length > 0) throw new Error(failures.join("; "));
};
