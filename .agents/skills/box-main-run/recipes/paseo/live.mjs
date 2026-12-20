// acp.paseo-panel, step 3 of recipes/paseo-panel.sh: the agent `paseo run` started, at 1600 px. Open
// its Mend panel at once (the turn takes seconds) and poll it for Running, then Turn completed; read
// where Open in Mend points; then the composer's chips and Ask before acting, On then Off.
const press = async (page, name) => {
  const buttons = page.getByRole("button", { name, exact: true });
  const count = await buttons.count();
  for (let index = 0; index < count; index += 1)
    await buttons
      .nth(index)
      .evaluate((element) => element.click())
      .catch(() => undefined);
  if (count > 0) await page.waitForTimeout(800);
  return count;
};

export default async ({ page, capture, note }) => {
  const P = process.env.PASEO_URL;
  const { PASEO_SRV: srv, PASEO_AGENT: agent } = process.env;
  if (!P || !srv || !agent)
    throw new Error("set PASEO_URL, PASEO_SRV and PASEO_AGENT (paseo-panel.sh does)");
  await page.setViewportSize({ width: 1600, height: 1000 });
  await page.goto(`${P}/h/${srv}/agent/${agent}`);
  await page
    .getByRole("button", { name: /^(Allow|Skip setup|Open the Mend session)$/ })
    .first()
    .waitFor({ timeout: 30_000 })
    .catch(() => undefined);
  for (const name of ["Allow", "Skip setup", "Allow"]) await press(page, name);
  const pill = page.getByRole("button", { name: "Open the Mend session" }).last();
  await pill.waitFor({ timeout: 60_000 });
  await pill.evaluate((element) => element.click());
  let running = false;
  let completed = false;
  for (let tries = 0; tries < 480 && !completed; tries += 1) {
    const text = await page.locator("body").innerText();
    if (!running && /\bRunning\b/.test(text)) {
      running = true;
      const at = text.indexOf("Running");
      note(`running: ${JSON.stringify(text.slice(Math.max(0, at - 300), at + 500))}`);
      await capture("panel-running");
    }
    if (/Turn completed · observed/.test(text)) {
      completed = true;
      await page.waitForTimeout(1_500);
      const after = await page.locator("body").innerText();
      const at = after.indexOf("Turn completed");
      note(`completed: ${JSON.stringify(after.slice(Math.max(0, at - 500), at + 500))}`);
      await capture("panel-completed");
    }
    if (!completed) await page.waitForTimeout(250);
  }
  note(`Running seen: ${running} · Turn completed seen: ${completed}`);
  const links = await page
    .locator("a")
    .evaluateAll((all) =>
      all.filter((link) => /Open in Mend/.test(link.textContent ?? "")).map((link) => link.href),
    );
  note(`Open in Mend hrefs: ${JSON.stringify(links)}`);
  const [popup] = await Promise.all([
    page
      .context()
      .waitForEvent("page", { timeout: 15_000 })
      .catch(() => null),
    page
      .getByRole("link", { name: /Open in Mend/ })
      .last()
      .evaluate((element) => element.click())
      .catch(() => undefined),
  ]);
  await page.waitForTimeout(1_500);
  const opened = popup ? popup.url() : page.url();
  note(`Open in Mend opened: ${popup ? opened : `no new tab; this tab at ${opened}`}`);
  if (popup) await popup.close().catch(() => undefined);
  const chips = (await page.locator("body").innerText())
    .split("\n")
    .filter((line) => /Default model|Default thinking|Ask before acting/.test(line));
  note(`composer chips: ${JSON.stringify(chips.slice(0, 6))}`);
  const ask = () => page.getByRole("button", { name: /Ask before acting/ }).last();
  let asked = false;
  if ((await ask().count()) > 0) {
    await ask().evaluate((element) => element.click());
    await page.waitForTimeout(800);
    note(
      `its options: ${(await page.locator("body").ariaSnapshot())
        .split("\n")
        .filter((line) => /\b(Off|On)\b/.test(line))
        .slice(0, 8)
        .join(" | ")}`,
    );
    await page
      .getByText("On", { exact: true })
      .last()
      .evaluate((element) => element.click());
    await page.waitForTimeout(800);
    note(`after On: ${JSON.stringify(await ask().innerText())}`);
    await capture("ask-on");
    await ask().evaluate((element) => element.click());
    await page.waitForTimeout(800);
    await page
      .getByText("Off", { exact: true })
      .last()
      .evaluate((element) => element.click());
    await page.waitForTimeout(800);
    note(`after Off: ${JSON.stringify(await ask().innerText())}`);
    await capture("composer-chips");
    asked = true;
  } else note("no Ask before acting button on the agent page");
  const missing = [
    running ? null : "Running while the turn ran",
    completed ? null : "Turn completed · observed",
    // Open in Mend is a link with no readable href; what it opens is what counts.
    [...links, opened].some((href) => /\/sessions\/[0-9a-f-]{36}/.test(href))
      ? null
      : "Open in Mend linking to /sessions/<id>",
    asked ? null : "Ask before acting Off / On",
  ].filter(Boolean);
  if (missing.length > 0) throw new Error(`not seen: ${missing.join("; ")}`);
};
