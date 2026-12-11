// bb's Mend tab, read the way bb-plugin.real-bb's See line needs (SLNT-1691): the note the tab shows
// before the frame, and every request the frame sends to the copy, each without a `Cookie`.
//
//   node .agents/skills/verify/scripts/drive-web.mjs --web <copy> --out <dir> --private <dir> \
//     --cdp <bb's Chromium> --recipe .agents/skills/box-main-run/recipes/bb-mend-tab.mjs
//
// with MEND_VERIFY_OUTER_URL=<copy>, and MAIN_RUN_BB_THREAD=<the thread's URL in bb> when bb's page
// is not on that thread already. Run it after the turns, with the thread's Mend tab not open yet;
// when it is, the recipe reloads bb's page so the tab opens again under its watch.
//
// On 11 Dec neither Sol nor Opus read either part: `Opening the session…` shows only while one call
// for the link is in flight (about a second), so a poll or a screenshot after the click misses it,
// and both modules stopped first on a locator that matched a hidden copy of a label in the frame.
// So this recipe installs a MutationObserver in every frame of bb's page before the click, which
// keeps each note with the time it appeared, and reads the frame through visible elements only.
const NOTES = [
  "Looking for this thread's Mend session…",
  "Opening the session…",
  "The view ended. Opening it again…",
];

// Runs in each frame: records each note's appearance, with its time, in window.__mendTabNotes.
const watch = (notes) => {
  if (window.__mendTabNotes) return;
  const seen = [];
  window.__mendTabNotes = seen;
  const showing = new Set();
  const scan = () => {
    const text = document.body?.innerText ?? "";
    for (const words of notes) {
      if (text.includes(words)) {
        if (!showing.has(words)) seen.push({ words, at: Date.now() });
        showing.add(words);
      } else {
        showing.delete(words);
      }
    }
  };
  new MutationObserver(scan).observe(document, {
    subtree: true,
    childList: true,
    characterData: true,
  });
  scan();
};

export default async ({ page, web, captureFrame, note }) => {
  const webOrigin = new URL(web).origin;
  const expect = (holds, what) => {
    if (!holds) throw new Error(`not seen: ${what}`);
    return note(`seen · ${what}`);
  };

  // Every request from the browser to the copy, kept with the frame it came from.
  const sent = [];
  page.context().on("request", (request) => {
    if (request.url().startsWith(`${webOrigin}/`)) sent.push(request);
  });

  // The watcher in every frame: future documents through an init script, present ones now, and
  // frames that attach later as soon as they do.
  await page.addInitScript(watch, NOTES);
  const install = (frame) =>
    frame
      .evaluate(watch, NOTES)
      .catch((error) =>
        note(`watch not installed in ${frame.url()}: ${error.message.split("\n")[0]}`),
      );
  page.on("frameattached", (frame) => void frame.waitForLoadState().then(() => install(frame)));
  page.on("framenavigated", (frame) => void install(frame));

  const thread = process.env.MAIN_RUN_BB_THREAD;
  if (thread) await page.goto(thread);
  const mendFrame = page.locator('iframe[title="Mend session"]');
  const tab = page.getByRole("button", { name: /^Show this thread's mend session/ });
  if (await mendFrame.isVisible().catch(() => false)) {
    note("the Mend tab was open already: reloading bb's page so it opens again under watch");
    await page.reload();
  } else {
    await Promise.all(page.frames().map(install));
    if (!(await tab.isVisible().catch(() => false))) {
      await page.getByRole("button", { name: /^Show right panel/ }).click();
    }
  }
  const clickedAt = Date.now();
  if (!(await mendFrame.isVisible().catch(() => false))) {
    const pressed = await tab.getAttribute("aria-pressed").catch(() => null);
    if (pressed !== "true") await tab.click();
  }
  await mendFrame.waitFor({ state: "visible", timeout: 60_000 });
  const shownAt = Date.now();
  note(`the frame showed ${shownAt - clickedAt} ms after the tab was opened`);

  // The notes every frame saw, oldest first.
  const notes = (
    await Promise.all(
      page
        .frames()
        .map((frame) => frame.evaluate(() => window.__mendTabNotes ?? []).catch(() => [])),
    )
  )
    .flat()
    .sort((a, b) => a.at - b.at);
  for (const { words, at } of notes)
    note(`note · ${words} · ${at - clickedAt} ms after the tab was opened`);
  const opening = notes.find((each) => each.words === "Opening the session…" && each.at <= shownAt);
  expect(
    opening !== undefined,
    opening === undefined
      ? "the tab read `Opening the session…` before the frame"
      : `the tab read \`Opening the session…\` ${opening.at - clickedAt} ms after it was opened and ${shownAt - opening.at} ms before the frame`,
  );

  // The frame's own page. Read anything in it through visible elements only (`.filter({ visible:
  // true })`): it holds hidden copies of some labels (a truncated file name, a collapsed Change
  // label), and a plain locator on one stopped both 11 Dec runs.
  const inside = page.frameLocator('iframe[title="Mend session"]');
  await inside.locator("body").waitFor({ timeout: 30_000 });
  await captureFrame("mend-tab-frame", 'iframe[title="Mend session"]').catch(() => undefined);

  // Let the frame's first requests finish, then read each one's headers.
  await page.waitForTimeout(5_000);
  const headers = await Promise.all(
    sent.map(async (request) => ({
      path: new URL(request.url()).pathname,
      frame: request.frame()?.url() ?? "",
      cookie: Object.keys(await request.allHeaders().catch(() => ({}))).includes("cookie"),
    })),
  );
  const fromFrame = headers.filter(
    (each) => each.frame.startsWith(`${webOrigin}/embed/`) || each.path.startsWith("/embed/"),
  );
  const withCookie = fromFrame.filter((each) => each.cookie);
  for (const each of withCookie) note(`a Cookie on ${each.path}`);
  expect(
    fromFrame.length > 0 && withCookie.length === 0,
    `${fromFrame.length} requests from the frame to ${webOrigin}, ${withCookie.length} with a Cookie`,
  );
};
