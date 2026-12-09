// An image pasted into a stopped conversation (SLNT-1669). Attaching it resumes the session, and the
// upload answers once the resume has started, not once its workspace is up: Mend keeps the image
// and places it at the path the composer shows before the resumed agent takes any turn. Run it
// against a server built from the commit under test:
//
//   pnpm verify drive web --box --recipe .agents/skills/verify/recipes/image-paste-resumes-box.mjs
//
// The drive signs in as the box's checker account. In verify-fixture it starts one Codex session
// and stops it. Then it changes the project's workspace image so the resume has to build a new one
// (another OS family), attaches a red square to the stopped session and asks Codex its colour. Next
// it tries a custom image whose base cannot be pulled (the resume fails), attaches a green square,
// and sends the same words again once the image is right. Last it attaches a blue square to the
// running session. It restores the project's image at the end and prints the session's id: stop it
// with the checker CLI if the recipe stopped short.
//
// On a build before SLNT-1669 the attach waits for the whole resume: the composer reads
// `Resuming the session…` for as long as the image builds ("answered after"), and one past five
// minutes fails the attach.
const DESKTOP = { width: 1280, height: 900 };
const PHONE = { width: 390, height: 844 };
const TURN_MS = 900_000;
/** An attach answers within this; before SLNT-1669 it waited for the resume's image build. */
const ANSWER_MS = 15_000;
const STAMP = new Date().toISOString().slice(11, 19).replaceAll(":", "");
const FIRST = `Reply with the single word ready, and nothing else. (${STAMP})`;
const ASK = "What colour is this image? Reply with that one colour word, and change nothing.";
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

/** A 64×64 PNG of one colour, drawn by the page's own canvas. */
const square = async (page, colour) => {
  const dataUrl = await page.evaluate((fill) => {
    const canvas = document.createElement("canvas");
    canvas.width = 64;
    canvas.height = 64;
    const context = canvas.getContext("2d");
    if (context === null) throw new Error("no 2d canvas");
    context.fillStyle = fill;
    context.fillRect(0, 0, 64, 64);
    return canvas.toDataURL("image/png");
  }, colour);
  return {
    name: `${colour}-square.png`,
    mimeType: "image/png",
    buffer: Buffer.from(dataUrl.split(",")[1] ?? "", "base64"),
  };
};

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
  // Another OS family than the project's own: it needs an image of its own, built at the resume.
  const [buildOs] = ["ubuntu", "fedora", "arch"].filter((os) => os !== original.os);
  const missingBase = {
    mode: "custom",
    baseImage: MISSING_BASE,
    packages: [],
    setupCommands: [],
    services: original.services,
  };

  /** Each sessions.pasteImage answer's time, from the request leaving to its answer, in ms. */
  const pastes = [];
  page.on("requestfinished", (request) => {
    if (!request.url().includes("sessions.pasteImage")) return;
    pastes.push(Math.round(request.timing().responseEnd));
  });
  page.on("requestfailed", (request) => {
    if (request.url().includes("sessions.pasteImage"))
      fail(`a sessions.pasteImage request failed: ${request.failure()?.errorText ?? "?"}`);
  });

  // The box's per-account rate limit answers a burst of reads 429 for a moment: a read that fails
  // is asked again after a pause.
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

  const field = () => visible(page.getByRole("textbox", { name: "Message Codex" }));
  /**
   * Attach `colour`'s square from the composer, as its Attach button's file picker does; answers
   * how long until the composer held the image's path, and the path.
   */
  const attach = async (id, colour) => {
    await field().waitFor({ timeout: 60_000 });
    const before = await field().inputValue();
    const at = Date.now();
    await page
      .locator('input[type="file"][accept^="image/png"]')
      .first()
      .setInputFiles(await square(page, colour));
    for (;;) {
      const now = await field()
        .inputValue()
        .catch(() => before);
      const path = now.slice(before.length).trim();
      if (/\/paste\/[^ ]+\.png$/.test(path)) {
        const status = (await detail(id)).session.status;
        return { ms: Date.now() - at, path, status };
      }
      // Read only when shown: a locator's read waits for its element, 30 s when none comes.
      const refusal = visible(page.getByText(/wasn't attached|You can attach images once/));
      if (await refusal.isVisible().catch(() => false))
        return {
          ms: Date.now() - at,
          path: null,
          status: await refusal.innerText(),
        };
      if (Date.now() - at > ANSWER_MS * 40)
        return {
          ms: Date.now() - at,
          path: null,
          status: "still attaching after 10 min",
        };
      await page.waitForTimeout(250);
    }
  };
  /** Send what the composer holds, with `words` after it; answers the words the message carries. */
  const sendAfter = async (words) => {
    const sent = `${(await field().inputValue()).trim()} ${words}`;
    await field().fill(sent);
    await page.keyboard.press("Enter");
    await bubble(page, words).waitFor({ timeout: 10_000 });
    return sent;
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

    // 2. The resume builds a new image (another OS family): the attach answers first, and the
    // resumed Codex reads the image at the path the composer shows.
    await setImage({ ...original, os: buildOs });
    note(`verify-fixture's image is now ${buildOs}: the resume builds it`);
    await page.goto(`${web}/sessions/${id}`);
    await hydrated(page);
    const red = await attach(id, "red");
    note(
      `the red square, attached to the stopped session, put "${red.path}" in the composer after ${red.ms} ms; the session read ${red.status}`,
    );
    if (red.path === null)
      throw new Error(`the attach to the stopped session failed: ${red.status}`);
    if (red.ms > ANSWER_MS)
      fail(`the attach to the stopped session answered after ${red.ms} ms, not at once`);
    if (red.status !== "starting")
      fail(`the session read ${red.status} as the attach answered, not starting`);
    await capture("attach-while-resuming-desktop-light");
    const redSent = await sendAfter(ASK);
    let redLine = "";
    for (let left = 10_000; left > 0 && !redLine.includes("Waits for"); left -= 250) {
      await page.waitForTimeout(250);
      redLine = await byline(page, ASK).catch(() => redLine);
    }
    note(`the message naming it reads "${redLine}" while the session resumes`);
    await page.setViewportSize(PHONE);
    await page.waitForTimeout(500);
    await capture("attach-while-resuming-phone-light");
    await page.setViewportSize(DESKTOP);
    await reply(page, "red").waitFor({ timeout: TURN_MS });
    note(`Codex replied red; the session reads ${(await detail(id)).session.status}`);
    await capture("resumed-agent-read-image-desktop-light");

    // 3. The resume can't build its image: the attach still answers at once, the message is not
    // sent, and sending the same words again once the image is right brings the image to Codex.
    await stop(id);
    await setImage(missingBase);
    await page.goto(`${web}/sessions/${id}`);
    await hydrated(page);
    const green = await attach(id, "green");
    note(
      `the green square, attached for a resume that cannot build, put "${green.path}" in the composer after ${green.ms} ms`,
    );
    if (green.path === null)
      throw new Error(`the attach for the failing resume failed: ${green.status}`);
    if (green.ms > ANSWER_MS) fail(`the attach for the failing resume took ${green.ms} ms`);
    // The message names the image by its path, which no other message of this run carries.
    const greenWords = await sendAfter(ASK);
    const failed = await untilStatus(id, ["failed", "running"], TURN_MS, "the failing resume");
    if (failed.session.status === "running") throw new Error("the resume over a missing base ran");
    let notSent = false;
    for (let left = 60_000; left > 0 && !notSent; left -= 2_000) {
      const history = JSON.stringify(
        await client(page, "sessions.historyTurns", {
          id,
          cursor: null,
          limit: 50,
        }),
      );
      notSent = history.includes(green.path) && history.includes("The session didn't start");
      if (!notSent) await page.waitForTimeout(2_000);
    }
    note(
      `the resume failed: the session reads ${failed.session.status}; the message naming the green square ${notSent ? "reads" : "does not read"} "Not sent. The session didn't start."`,
    );
    if (!notSent)
      fail("the message the failed resume never delivered does not say it was not sent");
    await page.reload();
    await hydrated(page);
    await capture("attach-resume-failed-desktop-light");
    await setImage(original);
    await field().waitFor({ timeout: 60_000 });
    await field().fill(greenWords.replace(ASK, "").trim());
    const resent = await sendAfter(ASK);
    note(`sent again once the image was right: "${resent.slice(0, 80)}…"`);
    await reply(page, "green").waitFor({ timeout: TURN_MS });
    note(`Codex replied green; the session reads ${(await detail(id)).session.status}`);
    await capture("resend-read-image-desktop-light");

    // 4. A running session takes an image at once, as before.
    const blue = await attach(id, "blue");
    note(
      `the blue square, attached to the running session, put "${blue.path}" in the composer after ${blue.ms} ms`,
    );
    if (blue.path === null)
      throw new Error(`the attach to the running session failed: ${blue.status}`);
    await sendAfter(ASK);
    await reply(page, "blue").waitFor({ timeout: TURN_MS });
    note("Codex replied blue");
    await capture("running-attach-desktop-light");
    await page.emulateMedia({ colorScheme: "dark" });
    await capture("running-attach-desktop-dark");
    await page.emulateMedia({ colorScheme: "light" });
    await stop(id);

    note(`stopped ${id}`);
    note(`red message: "${redSent}"`);
    note(`sessions.pasteImage answers, in ms: ${pastes.join(", ")}`);
  } finally {
    await setImage(original).catch((error) =>
      note(`FAILED · verify-fixture's image was not restored: ${String(error)}`),
    );
  }
  if (failures.length > 0) throw new Error(failures.join("; "));
};
