// acp.paseo-panel, step 4 of recipes/paseo-panel.sh: with the daemon's mend pointed at an empty
// login, the Mend panel says so.
const press = async (page, name) => {
  const buttons = page.getByRole("button", { name, exact: true });
  const count = await buttons.count();
  for (let index = 0; index < count; index += 1)
    await buttons
      .nth(index)
      .evaluate((element) => element.click())
      .catch(() => undefined);
  if (count > 0) await page.waitForTimeout(1_000);
  return count;
};

export default async ({ page, capture, note }) => {
  const P = process.env.PASEO_URL;
  const { PASEO_SRV: srv, PASEO_AGENT: agent } = process.env;
  if (!P || !srv || !agent)
    throw new Error("set PASEO_URL, PASEO_SRV and PASEO_AGENT (paseo-panel.sh does)");
  await page.setViewportSize({ width: 1600, height: 1000 });
  await page.goto(`${P}/h/${srv}/agent/${agent}`);
  await page.waitForTimeout(3_000);
  for (const name of ["Allow", "Skip setup", "Allow"]) await press(page, name);
  await page.getByRole("button", { name: "Open the Mend session" }).last().click();
  let text = "";
  for (let tries = 0; tries < 60; tries += 1) {
    text = await page.locator("body").innerText();
    if (/Signed out of Mend/.test(text)) break;
    await page.waitForTimeout(500);
  }
  const at = text.indexOf("Signed out");
  note(
    `signed-out panel: ${JSON.stringify(at < 0 ? text.slice(-800) : text.slice(Math.max(0, at - 200), at + 500))}`,
  );
  await capture("panel-signed-out");
  if (at < 0 || !/mend login/.test(text))
    throw new Error("not seen: Signed out of Mend with mend login");
};
